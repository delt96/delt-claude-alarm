// Must stay the first import: it redirects the home directory before any src module reads it.
import '../isolate-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AgentRequest, AgentResult } from '../../src/flow/agents.js';
import { mainPath } from '../../src/flow/definition.js';
import type { DecisionInput, ResolveAction, StartInput } from '../../src/flow/engine.js';
import { pushJobAfter } from '../../src/flow/job-rules.js';
import { decisionsAt } from '../../src/flow/push-decisions.js';
import type { PushPreview } from '../../src/flow/push-preview.js';
import { findRepo } from '../../src/flow/run-repos.js';
import type { FlowDefinition, FlowRun, JobAnswer, JobDecision, Pause, StepNode } from '../../src/flow/types.js';
import { FLOW_DIR } from '../../src/shared/constants.js';
import { FakeAgent, JOB_DONE, deferred, linearDef, roleOf } from './flow-engine-fixture.js';
import { commitFile, git, restartMulti, setupMulti, type MultiFixture, type MultiOptions } from './flow-multi-fixture.js';
import { rulingsText, type Round } from './repeat-findings.js';

export const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
export const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
export type JobPause = Extract<Pause, { kind: 'job' }>;
export type Seen = NonNullable<DecisionInput['seen']>;
/** What the screen sends back with an approval */
export const seenIn = ({ repos }: PushPreview): Seen => Object.fromEntries(repos.map(({ repoId, head, remote }) => [repoId, { head, remote }]));

export const jobNode = (id: string, push: boolean, over: Partial<StepNode> = {}) =>
  ({ id, kind: 'job' as const, roles: [{ ...CLAUDE_M }], instruction: `${id} 단계에서 할 일`, job: { push }, ...over });
export const implementNode = (id = 'implement') => ({ id, kind: 'implement' as const, roles: [{ ...CODEX_M }] });
const approve = { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } } as const;
const report = { id: 'report', kind: 'report' } as const;

export const FINISH = linearDef('finish', [
  implementNode(), jobNode('test', false), { ...approve }, jobNode('push', true), { ...report },
], [['approve', 'implement']]);
export const REVIEWED = linearDef('reviewed', [
  implementNode(), { id: 'review', kind: 'review', roles: [{ ...CODEX_M }] }, jobNode('test', false), { ...approve }, jobNode('push', true), { ...report },
], [['approve', 'implement']]);

/** Gives a repository the branch main and a bare remote that it follows. */
export function trackRemote(fx: Pick<MultiFixture, 'root' | 'paths'>, repoId: string): string {
  const repo = fx.paths[repoId];
  const bare = path.join(fx.root, 'remotes', `${repoId}.git`);
  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(repo, 'branch', '-M', 'main');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-qu', 'origin', 'main');
  return bare;
}

/** A decision as the AI sends it, before the hub has numbered it */
export type SaidDecision = Omit<JobDecision, 'id' | 'ref' | 'ruled'> & { ref: string | null };

/** What the fake Claude answers: fields of a finished answer to change, or the result of the call itself. */
type JobReply = Partial<Omit<JobAnswer, 'decisions'>> & { decisions?: SaidDecision[] } | { result: Partial<AgentResult> } | void;
/** Does the work with real Git. nth counts the calls of its step from 0. */
export type JobAct = (req: AgentRequest, nth: number) => JobReply | Promise<JobReply>;
export type JobOptions = MultiOptions & {
  // The repositories the implementation changes.
  changed?: string[];
};
export type JobFixture = ReturnType<typeof setupJob>;

/**
 * Runs with AI tasks over real repositories, each with a bare remote and a teammate. The fake implementation writes one file in
 * every changed repository, and the fake Claude of an AI task does what the test gives it.
 */
export function setupJob(t: TestContext, opts: JobOptions = {}) {
  const { repoIds = ['be', 'fe'], changed = ['be'], defs = [FINISH], ...rest } = opts;
  const base = setupMulti(t, { repoIds, defs, ...rest });
  base.setPolicy({ allowAiWork: true });
  const bares = Object.fromEntries(repoIds.map((id) => [id, trackRemote(base, id)]));
  const acts: Record<string, JobAct> = {};
  let runId = '';
  let built = 0;

  const run = () => base.get(runId);
  const wt = (repoId: string) => findRepo(run(), repoId)!.worktree!;
  const head = (repoId: string) => git(wt(repoId), 'rev-parse', 'HEAD');
  const push = (repoId: string) => { git(wt(repoId), 'push', '-q', 'origin', 'HEAD:refs/heads/main'); };

  base.agent.script = async (req, role) => {
    if (role === 'implement' || role === 'fix') {
      built += 1;
      for (const repoId of changed) fs.writeFileSync(path.join(wt(repoId), `${repoId}.txt`), `work ${built}\n`);
    }
    if (role !== 'job') return undefined;
    const nodeId = run().current!;
    const nth = base.agent.calls.filter((call) => roleOf(call) === 'job' && call.brief.includes(`${nodeId} 단계에서 할 일`)).length - 1;
    const reply = await acts[nodeId]?.(req, nth);
    if (reply && 'result' in reply) return reply.result;
    return { structured: { ...JOB_DONE, ...reply } };
  };

  const fx = {
    ...base,
    acts,
    run,
    wt,
    head,
    push,
    pushAll: () => changed.forEach(push),
    preview: (nodeId = 'approve') => base.engine.pushPreview(runId, nodeId),
    /** Approves a step. Before a push it does so with what is there right now, as the screen does, and lets every open problem be. */
    async approve(id: string, nodeId = 'approve'): Promise<void> {
      const { definition, steps } = await base.pauseOf(id, 'approve');
      const pause = steps[nodeId].pause as Extract<Pause, { kind: 'approve' }>;
      const seen = pushJobAfter(definition, nodeId) === null ? undefined : seenIn(await fx.preview(nodeId));
      const choices = Object.fromEntries((decisionsAt(run(), nodeId)?.items ?? []).map((item) => [item.id, 'keep' as const]));
      await base.engine.decide(id, { nodeId, visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion, seen, choices });
    },
    /** Answers the stop of a step, whatever it is. */
    decide(nodeId: string, action: DecisionInput['action'], over: Partial<DecisionInput> = {}): Promise<void> {
      return base.engine.decide(runId, { nodeId, visit: run().steps[nodeId].pause!.visit, action, ...over });
    },
    resolve(nodeId: string, action: ResolveAction): Promise<void> {
      return base.engine.resolve(runId, nodeId, action, { visit: run().steps[nodeId].pause!.visit });
    },
    remoteHead: (repoId: string) => git(bares[repoId], 'rev-parse', 'refs/heads/main'),
    commit: (repoId: string, file: string, text = 'text\n', message?: string) => commitFile(wt(repoId), file, text, message),
    /** Merges the remote branch in, always with a merge commit. */
    merge(repoId: string): string {
      git(wt(repoId), 'fetch', '-q', 'origin');
      git(wt(repoId), 'merge', '-q', '--no-ff', '--no-edit', 'origin/main');
      return head(repoId);
    },
    /** Moves the run branch forward to the remote branch, without a commit of its own. */
    forward(repoId: string): string {
      git(wt(repoId), 'fetch', '-q', 'origin');
      git(wt(repoId), 'merge', '-q', '--ff-only', 'origin/main');
      return head(repoId);
    },
    /** A commit of someone else on the remote branch */
    teammate(repoId: string, file = 'team.txt', text = 'team\n'): string {
      const mate = path.join(base.root, 'mates', repoId);
      if (!fs.existsSync(mate)) {
        git(base.root, 'clone', '-q', '-c', 'core.autocrlf=false', bares[repoId], mate);
        for (const [key, value] of [['user.name', 'Mate'], ['user.email', 'mate@example.invalid'], ['commit.gpgsign', 'false']]) {
          git(mate, 'config', key, value);
        }
      }
      git(mate, 'pull', '-q', '--ff-only');
      const commit = commitFile(mate, file, text, `team: ${file}`);
      git(mate, 'push', '-q', 'origin', 'main');
      return commit;
    },
    /** The calls of an AI task so far */
    jobCalls: () => base.agent.calls.filter((_req, i) => base.agent.roles()[i] === 'job'),
    /** The run once it has ended or stopped */
    stopped: () => base.until(runId, isStopped, 120_000),
    /** Goes on until the run ends or stops, giving every approval before the step. */
    async goOn(nodeId: string): Promise<FlowRun> {
      const order = mainPath(run().definition);
      for (;;) {
        const now = await fx.stopped();
        const at = now.current;
        if (now.finishedAt !== undefined || at === null) return now;
        if (now.steps[at].pause!.kind !== 'approve' || order.indexOf(at) > order.indexOf(nodeId)) return now;
        await fx.approve(runId, at);
      }
    },
    /** Starts a run whose AI task at the step does job, and goes on as far as it gets. */
    async runTo(nodeId: string, { job, ...over }: { job?: JobAct } & Partial<StartInput> = {}): Promise<FlowRun> {
      if (job) acts[nodeId] = job;
      ({ id: runId } = await base.start({ defId: (defs as FlowDefinition[])[0].id, ...over }));
      return fx.goOn(nodeId);
    },
    /** Tries a stopped step again and goes on. */
    async retry(nodeId: string): Promise<FlowRun> {
      await fx.resolve(nodeId, 'retry');
      return fx.goOn(nodeId);
    },
  };
  return fx;
}

const isStopped = (r: FlowRun) => r.finishedAt !== undefined || (r.current !== null && r.steps[r.current].pause !== undefined);

/** Starts a run whose hub dies in the first call of a step, after act, and gives the hub that comes after it. */
export async function dieIn(t: TestContext, fx: JobFixture, nodeId: string, act: () => void, over: MultiOptions = {}) {
  const called = deferred();
  fx.acts[nodeId] = async (req) => {
    act();
    called.resolve();
    return { result: await FakeAgent.untilAborted(req) };
  };
  const going = fx.runTo(nodeId);
  await called.promise;
  await fx.engine.stop();
  await going;
  const next = restartMulti(t, fx, over);
  next.setPolicy({ allowAiWork: true });
  await next.engine.recover();
  const { id } = fx.run();
  const visit = () => next.get(id).steps[nodeId].pause!.visit;
  return {
    next,
    id,
    async resolve(action: 'skip' | 'retry' | 'abort') {
      await next.engine.resolve(id, nodeId, action, { visit: visit() });
      return next.until(id, isStopped, 120_000);
    },
    async goOn() {
      await next.engine.decide(id, { nodeId, visit: visit(), action: 'continue' });
      return next.until(id, isStopped, 120_000);
    },
  };
}

export function jobPause(run: FlowRun, nodeId: string): JobPause {
  const { pause } = run.steps[nodeId];
  assert.ok(pause?.kind === 'job', JSON.stringify(run.steps[nodeId]));
  return pause;
}

export function failureOf(run: FlowRun, nodeId: string): Extract<Pause, { kind: 'failure' }> {
  const { pause } = run.steps[nodeId];
  assert.ok(pause?.kind === 'failure', JSON.stringify(run.steps[nodeId]));
  return pause;
}

export const FAILED = { result: { status: 'failed', text: null, structured: null, error: '연결이 끊김' } } as const;

export const elsewhere = (folder: string) => git(folder, 'checkout', '-q', '-b', 'elsewhere');

export function startMerge(fx: JobFixture, repoId: string): void {
  git(fx.wt(repoId), 'fetch', '-q', 'origin');
  try {
    git(fx.wt(repoId), 'merge', '-q', '--no-ff', '--no-commit', 'origin/main');
  } catch { /* It conflicts. */ }
}

/** Merges the remote branch into the run, settling what conflicts in the file of the repository. */
export function solve(fx: JobFixture, repoId: string, text = 'both\n'): string {
  startMerge(fx, repoId);
  put(fx.wt(repoId), `${repoId}.txt`, text);
  git(fx.wt(repoId), 'add', '-A');
  git(fx.wt(repoId), 'commit', '-qm', 'merge main');
  return fx.head(repoId);
}

/** The reviewers of the merge step answer round by round, and pass past the last one. The conductor rules on the round reviewed last. */
export function playMergeReviews(fx: JobFixture, rounds: Round[] = []) {
  const reviews: AgentRequest[] = [];
  const questions: string[] = [];
  const work = fx.agent.script;
  fx.agent.script = (req, role, index) => {
    if (fx.run().current !== 'test' || (role !== 'review' && role !== 'conductor')) return work(req, role, index);
    if (role === 'review') {
      const round = rounds[reviews.push(req) - 1];
      return round && { structured: { verdict: round.findings.length > 0 ? 'reject' : 'pass', findings: round.findings } };
    }
    questions.push(req.brief);
    const round = rounds[reviews.length - 1];
    return round && rulingsText(...round.rulings);
  };
  return { reviews, questions };
}

export function approvalOf(run: FlowRun): Extract<Pause, { kind: 'approve' }> {
  const { pause } = run.steps.approve;
  assert.ok(pause?.kind === 'approve', JSON.stringify(run.steps[run.current!]));
  return pause;
}

export const put = (folder: string, file: string, text = 'left\n') => fs.writeFileSync(path.join(folder, file), text);
export const docOf = (run: FlowRun, nodeId: string) => run.artifacts.findLast((a) => a.nodeId === nodeId)!;
export const pushed = (run: FlowRun, nodeId: string) => run.steps[nodeId].job!.push!.map(({ repoId, status }) => [repoId, status]);

/** The text of the last document of an AI task itself, not of a copy beside it */
export const jobDocOf = (fx: JobFixture, run: FlowRun, nodeId = 'test') => fx.readDoc(run.artifacts.findLast((a) => a.nodeId === nodeId && a.job)!.file);

/** Goes back from a stopped push to the step before the approval, which starts over. */
export function backToTest(fx: JobFixture): Promise<FlowRun> {
  fx.store.update(fx.run().id, (r) => {
    for (const id of ['test', 'approve', 'push']) {
      delete r.steps[id].job;
      delete r.steps[id].pause;
      r.steps[id].status = 'pending';
    }
    r.pauseSeq += 1;
    r.steps.test.status = 'failed';
    r.steps.test.pause = { kind: 'failure', error: '다시 테스트', visit: r.pauseSeq };
    r.status = 'failed';
    r.current = 'test';
  });
  return fx.retry('test');
}

/** Rejects at the approval, which goes back to the implementation, and goes on past the test step. */
export async function sendBack(fx: JobFixture): Promise<FlowRun> {
  const { artifactVersion } = approvalOf(fx.run());
  await fx.decide('approve', 'reject', { artifactVersion, comment: '고쳐라' });
  return fx.goOn('test');
}

export const reportOf = (fx: JobFixture, run: FlowRun) => fx.readDoc(docOf(run, 'report').file);

/** Asks the finished run, and gives the brief of the call. */
export async function asked(fx: JobFixture): Promise<string> {
  const { id } = fx.run();
  await fx.engine.askRun(id, { ...CLAUDE_M, text: '무엇이 바뀌었나요?' });
  const run = await fx.until(id, (r) => r.questions?.at(-1)?.status !== 'running');
  assert.equal(run.questions!.at(-1)!.status, 'done');
  return fx.agent.calls.at(-1)!.brief;
}

/** What the last final review was given to look at */
export function reviewed(fx: JobFixture): string {
  return fx.agent.calls.findLast((_req, i) => fx.agent.roles()[i] === 'review')!.brief;
}

const PLAIN = linearDef('plain', [
  implementNode(), { id: 'review', kind: 'review', roles: [{ ...CODEX_M }] }, { ...approve }, { ...report },
], [['approve', 'implement']]);

/** The briefs and the report of a run without an AI task that was sent back once, with what differs from run to run named */
export async function plainTexts(t: TestContext, repoIds: string[]): Promise<Record<'fix' | 'review' | 'report' | 'question', string>> {
  const fx = setupJob(t, { repoIds, defs: [PLAIN] });
  await fx.runTo('review');
  await sendBack(fx);
  const run = await fx.goOn('report');
  assert.equal(run.status, 'done');
  const fix = fx.agent.calls.findLast((_req, i) => fx.agent.roles()[i] === 'fix')!.brief;
  // Without the first paragraph, which tells the kind of call and is the same for every run.
  const body = (brief: string) => brief.slice(brief.indexOf('\n\n') + 2);
  const texts = { fix: body(fix), review: body(reviewed(fx)), report: reportOf(fx, run), question: body(await asked(fx)) };
  const hashes = new Map<string, string>();
  const nameOf = (hash: string) => {
    const key = hash.slice(0, 12);
    if (!hashes.has(key)) hashes.set(key, `<commit ${hashes.size + 1}>`);
    return hashes.get(key)!;
  };
  const plain = (text: string) => [fs.realpathSync.native(fx.root), fx.root, FLOW_DIR].reduce((now, folder) => now.replaceAll(folder, '<root>'), text)
    .replaceAll(run.id, '<run>').replace(/<root>\S*/g, (file) => file.replaceAll('\\', '/'))
    .replace(/\b(?:[0-9a-f]{40}|[0-9a-f]{12})\b/g, nameOf).replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, '<time>');
  return Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, plain(text)])) as typeof texts;
}

/** The text names the file of the run, and neither that of the teammate nor that from before the run. */
export function showsOwn(text: string, what: string): void {
  assert.match(text, /be\.txt/, what);
  assert.doesNotMatch(text, /team\.txt|before\.txt/, `${what}\n${text}`);
}
