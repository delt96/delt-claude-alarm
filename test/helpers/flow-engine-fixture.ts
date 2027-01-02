import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AgentRequest, AgentResult, AgentRunner, confirmEnded, endHandle } from '../../src/flow/agents.js';
import { FlowCatalog } from '../../src/flow/catalog.js';
import { FlowEngine, type DocsWriter } from '../../src/flow/engine.js';
import { writeContainedDoc } from '../../src/flow/paths.js';
import { PhotoStore } from '../../src/flow/photos.js';
import { FlowPolicy } from '../../src/flow/policy.js';
import { remoteOps, type RemoteOps } from '../../src/flow/remote.js';
import { PRESETS } from '../../src/flow/presets.js';
import { RunStore } from '../../src/flow/run-store.js';
import { BRIEF_HEAD } from '../../src/flow/steps.js';
import type { Ai, FlowDefinition, FlowRun, JobAnswer, LimitSnapshot, Pause } from '../../src/flow/types.js';
import type { WorktreeOps } from '../../src/flow/worktree.js';
import type { writeJsonAtomic } from '../../src/shared/json-file.js';
import type { AgentLimits } from '../../src/shared/types.js';

export const COMBOS = [
  { ai: 'claude', model: 'claude-m', effort: 'low' },
  { ai: 'codex', model: 'codex-m', effort: 'high' },
  { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' },
] as const;
export const ALL_CAPS = {
  claude: { readOnly: true, containedWrite: true, fullWrite: true },
  codex: { readOnly: true, containedWrite: true, fullWrite: true },
  gemini: { readOnly: true, containedWrite: true, fullWrite: true },
};

export const PLAN_TEXT = [
  '# 계획',
  '### T1: 첫 작업',
  '첫 작업 본문',
  '완료 조건: 첫 작업이 끝남',
  '### T2: 둘째 작업',
  '둘째 작업 본문',
  '완료 조건: 둘째 작업이 끝남',
].join('\n');

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export type Role = 'chat' | 'summary' | 'write' | 'plan' | 'implement' | 'fix' | 'review' | 'conductor' | 'helper' | 'judge' | 'loop' | 'question' | 'job';

// Each key is read once the task that adds it to BRIEF_HEAD lands; until then the lookup finds nothing.
const SIDE_ROLES = ['conductor', 'helper', 'judge', 'loop', 'question', 'job'] as const;

export function roleOf(req: AgentRequest): Role {
  const heads: Partial<Record<Role, string>> = BRIEF_HEAD;
  const side = SIDE_ROLES.find((role) => {
    const head = heads[role];
    return head !== undefined && req.brief.startsWith(head);
  });
  if (side) return side;
  if (req.outputSchema !== undefined) return 'review';
  if ([BRIEF_HEAD.fix, BRIEF_HEAD.fixRepos].some((head) => req.brief.startsWith(head))) return 'fix';
  if (req.writes) return 'implement';
  if (req.brief.startsWith(BRIEF_HEAD.summary)) return 'summary';
  if (req.brief.startsWith(BRIEF_HEAD.write)) return req.brief.includes('\n# 계획 형식\n') ? 'plan' : 'write';
  return 'chat';
}

export const ticketOf = (req: AgentRequest) => /--ticket ([0-9a-f]{48}) /.exec(req.brief)?.[1];

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type Reply = Partial<AgentResult> | undefined;
export type Script = (req: AgentRequest, role: Role, index: number) => Reply | Promise<Reply>;

export class FakeAgent {
  calls: AgentRequest[] = [];
  script: Script = () => undefined;

  readonly run: AgentRunner = async (req) => {
    const index = this.calls.length;
    this.calls.push(req);
    const role = roleOf(req);
    const reply = await this.script(req, role, index);
    return { ...defaultResult(req, role, index), ...reply };
  };

  roles(): Role[] {
    return this.calls.map(roleOf);
  }

  static untilAborted(req: AgentRequest, over: Partial<AgentResult> = {}): Promise<Partial<AgentResult>> {
    return new Promise((resolve) => {
      const done = () => resolve({ status: 'interrupted', text: null, error: 'interrupted', ...over });
      if (req.signal.aborted) done();
      else req.signal.addEventListener('abort', done, { once: true });
    });
  }
}

export const JOB_DONE: JobAnswer = { status: 'done', summary: '다 했다', reason: null, tests: [], unchecked: [], documents: [], decisions: [], remaining: [] };

function defaultResult(req: AgentRequest, role: Role, index: number): AgentResult {
  const text = role === 'plan' ? PLAN_TEXT : role === 'summary' ? '# 설계\n대화 요약' : `${role} answer ${index}`;
  const json = role === 'review' ? { verdict: 'pass', findings: [] } : role === 'judge' ? { achieved: true, remaining: [] }
    : role === 'conductor' ? conductorAnswer(req.brief) : role === 'job' ? { ...JOB_DONE } : null;
  return {
    status: 'completed',
    text: json ? JSON.stringify(json) : text,
    structured: role === 'review' || role === 'judge' || role === 'job' || (role === 'conductor' && req.ai === 'codex' && req.outputSchema) ? json : null,
    error: null,
    threadRef: { ai: req.ai, id: `thread-${index}` },
    durationMs: 1,
    terminationConfirmed: true,
    denied: [],
  };
}

function conductorAnswer(brief: string) {
  const question = /^# 물음: (.*)$/m.exec(brief)?.[1];
  if (question === '작업 브리프 보강') return { addition: '' };
  if (question?.includes('지적')) return { rulings: [], summary: '' };
  return { decision: 'person', reason: '' };
}

export class FakeWorktree {
  head = 'base0';
  commits: Array<{ hash: string; subject: string }> = [];
  dirty = false;
  uncommitted = '';
  snapshot: () => string = () => 'snap';
  createGate: Promise<void> | null = null;
  createError: Error | null = null;
  commitErrors: Error[] = []; // Each one fails the next commit.
  nothingToCommit = false;
  removed: string[] = [];
  removedFrom: string[] = [];
  diffRange = async (_wt: string, from: string, to: string) => `DIFF ${from}..${to}`;
  created: string[] = [];
  taskHeads = new Map<string, string>();
  taskCommits = new Map<string, Array<{ hash: string; subject: string }>>();
  conflicts = new Map<string, string[]>();
  emptyTasks = new Set<string>();
  refused = new Set<'headOf' | 'diffSince' | 'commitsSince'>();
  leftoverMerge = false;
  conflictLeavesMerge = false;
  headErrors = new Set<string>();
  removeGate: Promise<void> | null = null;
  headGate: Promise<void> | null = null;
  commitGate: Promise<void> | null = null;
  keepGate: Promise<void> | null = null;
  keepWaiting = false;
  headWaiting = false;
  commitWaiting = new Set<string>();
  abortedMerges = 0;
  tracked = new Set<string>();
  taskCreated: Array<{ taskId: string; worktree: string; from: string }> = [];
  merged: Array<{ taskId: string; branch: string; message: string; tip: string; commit: string }> = [];
  removedTasks: string[] = [];
  keptBranches: Array<{ taskId: string; round: number; branch: string }> = [];
  private n = 0;
  private merges = 0;
  private readonly taskAt = new Map<string, string>();

  constructor(private readonly root: string) {}

  // A task worktree left on disk by an earlier engine, as this fake would know it had it made the worktree itself.
  seedTask(runId: string, taskId: string, from: string, commits: string[] = []): void {
    const { worktree } = this.location(runId, taskId);
    fs.mkdirSync(worktree, { recursive: true });
    this.taskHeads.set(worktree, commits.at(-1) ?? from);
    this.taskCommits.set(worktree, commits.map((hash) => ({ hash, subject: `flow: ${taskId}` })));
    this.taskAt.set(worktree, taskId);
  }

  location(runId: string, taskId: string): { worktree: string; branch: string } {
    return { worktree: path.join(this.root, `wt-${runId}-${taskId}`), branch: `flow/${runId}-${taskId}` };
  }

  private refuse(name: 'headOf' | 'diffSince' | 'commitsSince'): void {
    if (this.refused.has(name)) throw new Error(`${name} must not be read here`);
  }

  private headAt(worktree: string): string {
    return this.taskHeads.get(worktree) ?? this.head;
  }

  private forget(runId: string, taskId: string): void {
    const { worktree } = this.location(runId, taskId);
    this.taskHeads.delete(worktree);
    this.taskAt.delete(worktree);
  }

  ops(): Partial<WorktreeOps> {
    return {
      repositoryKey: (repo) => {
        const real = fs.realpathSync.native(repo);
        return process.platform === 'win32' ? real.toLowerCase() : real;
      },
      createRunWorktree: async (_repo, runId) => {
        if (this.createGate) await this.createGate;
        if (this.createError) throw this.createError;
        const worktree = path.join(this.root, `wt-${runId}`);
        fs.mkdirSync(worktree, { recursive: true });
        this.created.push(runId);
        return { worktree, branch: `flow/${runId}`, baseCommit: 'base0' };
      },
      snapshotRepo: async (at) => (path.basename(at).startsWith('wt-') ? `${this.headAt(at)}:${this.dirty}:${this.uncommitted}` : this.snapshot()),
      headOf: async (wt) => {
        this.refuse('headOf');
        if (this.headGate && !this.taskHeads.has(wt)) {
          this.headWaiting = true;
          await this.headGate;
        }
        if (this.headErrors.has(wt)) throw new Error('bad object HEAD');
        return this.headAt(wt);
      },
      commitAll: async (wt, message) => {
        const taskId = this.taskAt.get(wt);
        if (taskId !== undefined && this.commitGate) {
          this.commitWaiting.add(taskId);
          await this.commitGate;
        }
        const error = this.commitErrors.shift();
        if (error) throw error;
        if (this.nothingToCommit || (taskId !== undefined && this.emptyTasks.has(taskId))) return null;
        this.n += 1;
        const hash = `c${this.n}`;
        if (taskId !== undefined) {
          this.taskHeads.set(wt, hash);
          this.taskCommits.get(wt)!.push({ hash, subject: message });
          return hash;
        }
        this.head = hash;
        this.commits.push({ hash: this.head, subject: message });
        this.dirty = false;
        return this.head;
      },
      diffRange: (...args) => this.diffRange(...args),
      diffSummary: async () => ({ stat: "git stat", files: "file-one.txt\nfile-two.txt" }),
      diffSince: async (wt, base, maxChars) => {
        this.refuse('diffSince');
        const head = this.headAt(wt);
        return `${base === head ? '' : `DIFF ${base}..${head}`}${this.dirty ? '\nUNCOMMITTED' : ''}${this.uncommitted}`.slice(0, maxChars);
      },
      commitsSince: async (wt, base) => {
        this.refuse('commitsSince');
        const own = this.taskCommits.get(wt);
        if (!own) return this.commits.map((c) => ({ ...c }));
        return own.slice(own.findIndex((c) => c.hash === base) + 1).map((c) => ({ ...c }));
      },
      diffStatSince: async () => ` ${this.commits.length} files changed`,
      removeRunWorktree: async (repo, runId) => { this.removedFrom.push(repo); this.removed.push(runId); },
      taskLocation: (runId, taskId) => this.location(runId, taskId),
      createTaskWorktree: async (_repo, runId, taskId, from) => {
        const { worktree, branch } = this.location(runId, taskId);
        if (this.taskHeads.has(worktree)) throw new Error(`task worktree already exists: ${worktree}`);
        fs.mkdirSync(worktree, { recursive: true });
        this.taskHeads.set(worktree, from);
        this.taskCommits.set(worktree, []);
        this.taskAt.set(worktree, taskId);
        this.taskCreated.push({ taskId, worktree, from });
        return { worktree, branch };
      },
      mergeTask: async (_runWorktree, branch, message) => {
        if (this.leftoverMerge) throw new Error('fatal: You have not concluded your merge (MERGE_HEAD exists).');
        const taskId = /-(T[0-9]+)$/.exec(branch)?.[1] ?? '';
        const files = this.conflicts.get(taskId);
        if (files) {
          this.conflicts.delete(taskId);
          if (this.conflictLeavesMerge) this.leftoverMerge = true;
          return { ok: false, files };
        }
        const worktree = path.join(this.root, `wt-${branch.slice('flow/'.length)}`);
        this.merges += 1;
        const commit = `m${this.merges}`;
        this.commits.push(...(this.taskCommits.get(worktree) ?? []).map((c) => ({ ...c })), { hash: commit, subject: message });
        this.head = commit;
        this.merged.push({ taskId, branch, message, tip: this.taskHeads.get(worktree) ?? '', commit });
        return { ok: true, commit };
      },
      removeTaskWorktree: async (_repo, runId, taskId) => {
        if (this.removeGate) await this.removeGate;
        this.removedTasks.push(taskId);
        this.forget(runId, taskId);
      },
      keepTaskBranch: async (_repo, runId, taskId, round) => {
        const branch = `${this.location(runId, taskId).branch}-r${round}`;
        this.keptBranches.push({ taskId, round, branch });
        this.forget(runId, taskId);
        if (this.keepGate) {
          this.keepWaiting = true;
          await this.keepGate;
        }
        return branch;
      },
      abortLeftoverMerge: async () => {
        const was = this.leftoverMerge;
        this.leftoverMerge = false;
        if (was) this.abortedMerges += 1;
        return was;
      },
      mergeOfOthers: async () => false,
      isMerging: async () => false,
      readChanges: async () => null,
      readStatus: async () => [],
      currentBranch: async (wt) => `refs/heads/flow/${path.basename(wt).slice('wt-'.length)}`,
      inHead: async (_wt, file) => this.tracked.has(file),
      // As in git, a task branch that made no commit is an ancestor too: its tip is still a commit of the run branch.
      isAncestor: async (_wt, commit) => commit === 'base0' || this.commits.some((c) => c.hash === commit) || this.merged.some((m) => m.tip === commit),
      mergeCommitOf: async (_wt, tip) => this.merged.find((m) => m.tip === tip)?.commit ?? null,
    };
  }
}

export type Fixture = ReturnType<typeof setup>;

export type SetupOptions = {
  combos?: Array<{ ai: string; model: string; effort: string }>;
  caps?: typeof ALL_CAPS;
  defs?: FlowDefinition[];
  docsWriter?: DocsWriter;
  confirmEnded?: typeof confirmEnded;
  endHandle?: typeof endHandle;
  extraRepos?: Array<{ id: string; path: string }>;
  // Takes the place of the fake worktree and of the default repository.
  worktree?: Partial<WorktreeOps>;
  remote?: Partial<RemoteOps>;
  repos?: Array<{ id: string; path: string }>;
  repoGroups?: Array<{ id: string; name: string; repoIds: string[] }>;
  storeWrite?: typeof writeJsonAtomic;
  // Runs with real worktrees share one folder of the test process, so their ids must differ between tests.
  idPrefix?: string;
  repoPath?: string;
  docDirPath?: string;
  runsDir?: string;
  root?: string;
  realCreate?: boolean;
  realRepositoryKey?: boolean;
  clock?: { value: number };
  limitsFor?: (ai: Ai, model: string) => AgentLimits | null;
  askCommand?: string[];
  helperTimeoutMs?: number;
};

// Engines that share a root (a restarted hub) are stopped before the owner removes the folder.
const enginesByRoot = new Map<string, FlowEngine[]>();

// For an engine that is made to hang as if its hub had died: stopping it would wait for calls that never end.
export function dropEngine(root: string, engine: FlowEngine): void {
  enginesByRoot.set(root, (enginesByRoot.get(root) ?? []).filter((other) => other !== engine));
}

export function setup(t: TestContext, opts: SetupOptions = {}) {
  const root = opts.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'flow-engine-'));
  const repo = opts.repoPath ?? path.join(root, 'repo');
  const docs = opts.docDirPath ?? path.join(root, 'docs');
  if (!opts.repoPath) fs.mkdirSync(repo, { recursive: true });
  if (!opts.docDirPath) fs.mkdirSync(docs, { recursive: true });
  const defsFile = path.join(root, 'definitions.json');
  if (opts.defs) fs.writeFileSync(defsFile, JSON.stringify(opts.defs));
  const config = {
    combos: (opts.combos ?? COMBOS).map((c) => ({ ...c })),
    repos: opts.repos ?? [{ id: 'repo', path: repo }, ...(opts.extraRepos ?? [])],
    ...(opts.repoGroups && { repoGroups: opts.repoGroups }),
    docDirs: [{ id: 'docs', path: docs }],
  };
  const policyBox = { current: new FlowPolicy(config) };
  const runsDir = opts.runsDir ?? path.join(root, 'runs');
  const runDir = path.join(root, 'loop');
  const store = new RunStore(runsDir, opts.storeWrite && { write: opts.storeWrite });
  const photosDir = path.join(root, 'photos');
  const photos = new PhotoStore(photosDir);
  const catalog = new FlowCatalog({ policy: () => policyBox.current, file: defsFile });
  const agent = new FakeAgent();
  const wt = new FakeWorktree(root);
  const ops = opts.worktree ?? wt.ops();
  if (opts.realCreate) delete ops.createRunWorktree;
  if (opts.realRepositoryKey) delete ops.repositoryKey;
  const limitCalls: Array<[Ai, string]> = [];
  const limitValues: Partial<Record<Ai, AgentLimits | null>> = {};
  const limitGate: { current: Promise<void> | null } = { current: null };
  // Shared by a restarted engine so times keep increasing across the restart, as Date.now() does.
  const clock = opts.clock ?? { value: 1_000 };
  const now = () => ++clock.value;
  let ids = 0;
  const newId = () => `${opts.idPrefix ?? 'id'}${++ids}`;
  let timer: { run: () => void; ms: number } | null = null;
  const confirmCalls: unknown[] = [];
  const endCalls: unknown[] = [];
  const termination = {
    confirmEnded: (opts.confirmEnded ?? (async () => 'ended' as const)) as typeof confirmEnded,
    endHandle: (opts.endHandle ?? (async () => {})) as typeof endHandle,
  };
  const engine = new FlowEngine({
    store,
    policy: () => policyBox.current,
    catalog,
    agent: agent.run,
    limits: async (ai, model): Promise<LimitSnapshot> => {
      limitCalls.push([ai, model]);
      if (limitGate.current) await limitGate.current;
      return { ai, model, readAt: now(), limits: opts.limitsFor ? opts.limitsFor(ai, model) : limitValues[ai] ?? null };
    },
    termination: {
      confirmEnded: async (h, d) => { confirmCalls.push(h); return termination.confirmEnded(h, d); },
      endHandle: async (h, d) => { endCalls.push(h); return termination.endHandle(h, d); },
    },
    caps: opts.caps ?? ALL_CAPS,
    worktree: ops,
    remote: { ...remoteOps, ...opts.remote },
    docsWriter: opts.docsWriter ?? writeContainedDoc,
    photos,
    now,
    timer: (run, ms) => {
      const set = { run, ms };
      timer = set;
      return () => { if (timer === set) timer = null; };
    },
    newId,
    runDir,
    ...(opts.askCommand && { askCommand: opts.askCommand }),
    ...(opts.helperTimeoutMs !== undefined && { helperTimeoutMs: opts.helperTimeoutMs }),
  });
  const owner = !enginesByRoot.has(root);
  if (owner) enginesByRoot.set(root, []);
  enginesByRoot.get(root)!.push(engine);
  if (owner) {
    t.after(async () => {
      for (const e of enginesByRoot.get(root) ?? []) await e.stop();
      enginesByRoot.delete(root);
      if (!opts.root) fs.rmSync(root, { recursive: true, force: true });
    });
  }

  const photoFiles = (folder: string): string[] => {
    const dir = path.join(photosDir, folder);
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  };

  const fx = {
    root, repo, docs, defsFile, runsDir, runDir, photosDir, photos, clock, store, catalog, agent, wt, engine, limitCalls, limitValues, limitGate, termination,
    confirmCalls, endCalls, policyBox, config,
    setPolicy(next: Record<string, unknown>) {
      policyBox.current = new FlowPolicy({ ...config, ...next } as ConstructorParameters<typeof FlowPolicy>[0]);
    },
    start(over: Partial<Parameters<FlowEngine['start']>[0]> = {}) {
      return engine.start({ defId: 'design-then-implement', instruction: '할 일', repoId: 'repo', docDirId: 'docs', ...over });
    },
    /** Starts a copy of a built-in routine whose design waits for the user, so that no call is made before the test says something. */
    startWaiting({ defId = 'design-then-implement', ...over }: Partial<Parameters<FlowEngine['start']>[0]> = {}) {
      const def = waitingCopy(defId);
      fs.writeFileSync(defsFile, JSON.stringify([...(opts.defs ?? []), def]));
      return fx.start({ ...over, defId: def.id });
    },
    /** Uploads a PNG as the dashboard does and gives its id; it waits in pending. */
    attach(body = 'photo'): string {
      return photos.save(Buffer.concat([Buffer.from(PNG_HEAD), Buffer.from(body)])).id;
    },
    /** The names of the files in a folder of photos: pending, or that of a run. */
    photoFiles,
    get(runId: string): FlowRun {
      const run = store.get(runId);
      if (!run) throw new Error(`run ${runId} missing`);
      return run;
    },
    until(runId: string, pred: (run: FlowRun) => boolean, ms = 30_000): Promise<FlowRun> {
      return until(store, runId, pred, ms);
    },
    pauseOf(runId: string, kind?: Pause['kind']): Promise<FlowRun> {
      return until(store, runId, (r) => {
        const step = r.current ? r.steps[r.current] : undefined;
        return !!step?.pause && (kind === undefined || step.pause.kind === kind);
      });
    },
    pause(runId: string): Pause {
      const run = fx.get(runId);
      const pause = run.current ? run.steps[run.current].pause : undefined;
      if (!pause) throw new Error(`run ${runId} has no pause at ${run.current}`);
      return pause;
    },
    async waitFor(pred: () => boolean, ms = 30_000): Promise<void> {
      const started = Date.now();
      while (!pred()) {
        if (Date.now() - started > ms) throw new Error('timed out waiting');
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
    async approve(runId: string, nodeId = 'approve'): Promise<void> {
      await fx.pauseOf(runId, 'approve');
      const pause = fx.pause(runId);
      if (pause.kind !== 'approve') throw new Error('not an approval');
      await engine.decide(runId, { nodeId, visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion });
    },
    // A second engine on the same files, as after a hub restart. The first engine must be stopped already.
    restart(over: SetupOptions = {}) {
      return setup(t, { root, repoPath: repo, docDirPath: docs, runsDir, defs: opts.defs, caps: opts.caps, clock, ...over });
    },
    async confirmChat(runId: string): Promise<void> {
      await fx.pauseOf(runId, 'chat');
      await engine.chatConfirm(runId, 'chat');
    },
    timerMs: (): number | null => timer?.ms ?? null,
    // Moves the clock and fires the timer once, however long it was set for; the engine decides what is due.
    passTime(to: number): void {
      clock.value = to;
      const set = timer;
      timer = null;
      set?.run();
    },
    readDoc(file: string): string {
      return fs.readFileSync(file, 'utf8');
    },
  };
  return fx;
}

export async function until(store: RunStore, runId: string, pred: (run: FlowRun) => boolean, ms = 30_000): Promise<FlowRun> {
  const started = Date.now();
  for (;;) {
    const run = store.get(runId);
    if (run && pred(run)) return run;
    if (Date.now() - started > ms) {
      const summary = run && { status: run.status, current: run.current, steps: Object.values(run.steps).map((s) => [s.nodeId, s.status, s.pause]) };
      throw new Error(`timed out waiting on run ${runId}: ${JSON.stringify(summary)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

export async function rejectsWith(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    const e = err as Error & { code?: string };
    if (e.code !== code) throw new Error(`expected ${code}, got ${e.code}: ${e.message}`);
    if (pattern && !pattern.test(e.message)) throw new Error(`message ${JSON.stringify(e.message)} does not match ${pattern}`);
    return e;
  }
  throw new Error(`expected rejection with ${code}`);
}

/** A built-in routine in which the AI does not speak first */
export function waitingCopy(presetId: string): FlowDefinition {
  const def = structuredClone(PRESETS.find(({ id }) => id === presetId)!);
  for (const node of def.nodes) if (node.kind === 'chat') node.chat = { aiStarts: false };
  return { ...def, id: `waiting-${presetId}`, preset: false };
}

// Template definitions for the catalog file; model and effort come from the policy defaults.
export function linearDef(id: string, nodes: Array<Partial<FlowDefinition['nodes'][number]> & { id: string; kind: FlowDefinition['nodes'][number]['kind'] }>, rejects: Array<[string, string]> = []): FlowDefinition {
  const full = nodes.map((n, i) => ({ label: n.id, x: i * 100, y: 0, ...n }));
  return {
    id, name: id, preset: false,
    nodes: full,
    edges: [
      ...full.slice(1).map((n, i) => ({ from: full[i].id, to: n.id, kind: 'next' as const })),
      ...rejects.map(([from, to]) => ({ from, to, kind: 'reject' as const })),
    ],
  };
}

export function seedRun(runsDir: string, run: FlowRun & { busy?: unknown }): void {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(path.join(runsDir, `${run.id}.json`), JSON.stringify(run, null, 2));
}

export function emptyStep(nodeId: string, over: Partial<FlowRun['steps'][string]> = {}): FlowRun['steps'][string] {
  return { nodeId, status: 'pending', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [], ...over };
}
