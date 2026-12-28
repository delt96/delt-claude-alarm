import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { FlowEngine, StartInput } from '../../src/flow/engine.js';
import type { FlowRun, RunRepo } from '../../src/flow/types.js';
import * as worktreeOps from '../../src/flow/worktree.js';
import type { WorktreeOps } from '../../src/flow/worktree.js';
import { writeJsonAtomic } from '../../src/shared/json-file.js';
import { deferred, dropEngine, setup, type SetupOptions } from './flow-engine-fixture.js';

type Op = keyof WorktreeOps;
type When = 'before' | 'after';
type Act = () => unknown;
type Moment = { when: When; act: Act } & ({ op: Op; match: (...args: any[]) => boolean } | { save: (run: FlowRun) => boolean });

// The engine calls these without waiting, so whatever is done at such a moment must be synchronous.
const SYNC_OPS = new Set<Op>(['repositoryKey', 'runLocation', 'tasksFolder', 'taskLocation', 'makeFlowFolder']);
const NEVER = new Promise<never>(() => {});

export type MultiOptions = Omit<SetupOptions, 'repos' | 'worktree' | 'storeWrite' | 'extraRepos' | 'repoPath'> & {
  repoIds?: string[];
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trimEnd();
}

let template: string | undefined;

// Copied for every repository: Git starts slowly on Windows, and a test makes several of them.
function emptyRepo(): string {
  if (template !== undefined) return template;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-template-'));
  git(folder, 'init', '-q');
  fs.appendFileSync(path.join(folder, '.git', 'config'),
    '[user]\n\tname = Flow test\n\temail = flow-test@example.invalid\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n');
  fs.writeFileSync(path.join(folder, 'README.md'), 'base\n');
  git(folder, 'add', '-A');
  return (template = folder);
}

/** The first commit differs by folder, so a hash used in the wrong repository is never found there. */
export function makeRepo(folder: string, commit = true): string {
  fs.cpSync(emptyRepo(), folder, { recursive: true });
  if (commit) git(folder, 'commit', '-qm', `base of ${folder}`);
  return folder;
}

export function commitFile(folder: string, file: string, text: string, message = `add ${file}`): string {
  fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  fs.writeFileSync(path.join(folder, file), text);
  git(folder, 'add', '-A');
  git(folder, 'commit', '-qm', message);
  return git(folder, 'rev-parse', 'HEAD');
}

// Engines that may still have a Git process in the folders of a root when its test ends; dead ones never finish.
const openEngines = new Map<string, Set<FlowEngine>>();

async function removeRoot(root: string): Promise<void> {
  const until = Date.now() + 10_000;
  for (const engine of openEngines.get(root) ?? []) {
    while (engine.hasLiveWork() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  openEngines.delete(root);
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

const lines = (text: string) => text.split('\n').filter(Boolean);
const samePath = (a: string, b: string) => path.relative(a, b) === '';

export type MultiFixture = ReturnType<typeof setupMulti>;

/**
 * An engine over real Git repositories with a fake AI. at() and atSave() act once at a chosen moment: a test makes the hub die
 * there with die(), or lets someone else change the repositories.
 */
export function setupMulti(t: TestContext, opts: MultiOptions = {}) {
  const { repoIds = ['backend', 'frontend'], ...rest } = opts;
  const root = opts.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'flow-multi-'));
  const paths = Object.fromEntries(repoIds.map((id) => [id, path.join(root, 'sources', id)]));
  if (!opts.root) for (const folder of Object.values(paths)) makeRepo(folder);

  const moments: Moment[] = [];
  const died = deferred();
  let dead = false;
  const take = (fits: (moment: Moment) => boolean): Act | undefined => {
    const at = moments.findIndex(fits);
    return at < 0 ? undefined : moments.splice(at, 1)[0].act;
  };
  const calls: Array<{ op: Op; args: unknown[] }> = [];
  const atOp = (op: Op, when: When, args: unknown[]) => take((m) => 'op' in m && m.op === op && m.when === when && m.match(...args));
  const halt = () => { if (dead) throw new Error('the hub is dead'); };

  const wrap = (op: Op) => {
    const real = worktreeOps[op] as (...args: unknown[]) => unknown;
    if (SYNC_OPS.has(op)) {
      return (...args: unknown[]) => {
        halt();
        calls.push({ op, args });
        atOp(op, 'before', args)?.();
        halt();
        const result = real(...args);
        atOp(op, 'after', args)?.();
        halt();
        return result;
      };
    }
    // A dead hub neither goes on nor sees a failure it could clean up after.
    return async (...args: unknown[]) => {
      if (dead) return NEVER;
      calls.push({ op, args });
      await atOp(op, 'before', args)?.();
      if (dead) return NEVER;
      const result = await real(...args);
      await atOp(op, 'after', args)?.();
      return dead ? NEVER : result;
    };
  };
  const ops: Op[] = [
    'repositoryKey', 'readRepositoryKey', 'runLocation', 'tasksFolder', 'makeFlowFolder', 'checkOwnership', 'runWorktreeState', 'createRunWorktree',
    'snapshotRepo', 'headOf', 'commitAll', 'diffRange', 'diffSince', 'commitsSince', 'diffStatSince', 'diffSummary', 'writeDiff', 'removeRunWorktree',
    'removeRunFolders', 'taskLocation', 'createTaskWorktree', 'mergeTask', 'removeTaskWorktree', 'keepTaskBranch', 'abortLeftoverMerge', 'mergeOfOthers',
    'isAncestor', 'mergeCommitOf', 'findMerge', 'readChanges', 'readStatus', 'commitParts', 'branchCommits', 'commitTree', 'matchIndex', 'currentBranch', 'isMerging',
  ];
  const storeWrite: typeof writeJsonAtomic = (file, value, ...more) => {
    halt();
    const atSave = (when: When) => take((m) => 'save' in m && m.when === when && m.save(value as FlowRun));
    atSave('before')?.();
    halt();
    const result = writeJsonAtomic(file, value, ...more);
    atSave('after')?.();
    halt();
    return result;
  };

  const base = setup(t, {
    ...rest,
    root,
    idPrefix: `m${randomBytes(4).toString('hex')}-`,
    repos: repoIds.map((id) => ({ id, path: paths[id] })),
    worktree: Object.fromEntries(ops.map((op) => [op, wrap(op)])) as Partial<WorktreeOps>,
    storeWrite,
  });
  if (!opts.root) {
    openEngines.set(root, new Set());
    t.after(() => removeRoot(root));
  }
  openEngines.get(root)!.add(base.engine);

  const fx = {
    ...base,
    restart: undefined, // It would bring back the fake worktree: use restartMulti.
    opts,
    repoIds,
    paths,
    /** Every worktree operation so far, in order */
    calls,
    start(over: Partial<StartInput> = {}): ReturnType<FlowEngine['start']> {
      return base.engine.start({ defId: 'design-then-implement', instruction: '할 일', repoIds, docDirId: 'docs', ...over });
    },
    /** Acts once at the next matching call of a worktree operation. Several moments of one call fire one per call. */
    at(when: When, op: Op, act: Act, match: (...args: any[]) => boolean = () => true): void {
      moments.push({ when, op, act, match });
    },
    /** Acts once before or after the next matching save of the run file. The act must be synchronous. */
    atSave(when: When, save: (run: FlowRun) => boolean, act: Act): void {
      moments.push({ when, save, act });
    },
    /** From here on this hub does nothing any more: it writes no run file and finishes no worktree operation. */
    die(): void {
      dead = true;
      dropEngine(root, base.engine);
      openEngines.get(root)!.delete(base.engine);
      died.resolve();
    },
    /** Starts a run that is expected to die on the way, and gives the run as its file has it then. */
    async startAndDie(over: Partial<StartInput> = {}): Promise<FlowRun> {
      const files = () => (fs.existsSync(base.runsDir) ? fs.readdirSync(base.runsDir).filter((name) => name.endsWith('.json')) : []);
      const before = files();
      const start = fx.start(over).then(() => 'went on', (err) => `failed: ${err}`);
      const end = await Promise.race([died.promise.then(() => 'died'), start.then((how) => (dead ? 'died' : how))]);
      if (end !== 'died') throw new Error(`the hub did not die: the start ${end}`);
      const file = files().find((name) => !before.includes(name));
      if (!file) throw new Error('the hub died before it saved the run');
      return JSON.parse(fs.readFileSync(path.join(base.runsDir, file), 'utf8')) as FlowRun;
    },
    location: (runId: string, repoId?: string) => worktreeOps.runLocation(runId, repoId),
    repo(runId: string, repoId: string): RunRepo {
      const found = base.get(runId).repos?.find((repo) => repo.repoId === repoId);
      if (!found) throw new Error(`run ${runId} has no repository ${repoId}`);
      return found;
    },
    /** What is on disk and in Git for one repository of a run, whatever its file says */
    look(runId: string, repoId: string) {
      const repo = paths[repoId];
      const { worktree, branch } = worktreeOps.runLocation(runId, repoId);
      const from = base.store.get(runId)?.repos?.find((entry) => entry.repoId === repoId)?.baseCommit ?? 'HEAD';
      const branches = lines(git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/'))
        .filter((name) => name === branch || name.startsWith(`${branch}-T`));
      const folder = fs.existsSync(worktree);
      const linked = folder && fs.existsSync(path.join(worktree, '.git'));
      return {
        worktree,
        folder,
        registered: lines(git(repo, 'worktree', 'list', '--porcelain'))
          .some((line) => line.startsWith('worktree ') && samePath(line.slice('worktree '.length), worktree)),
        branches,
        head: linked ? git(worktree, 'rev-parse', 'HEAD') : undefined,
        commits: branches.includes(branch) ? lines(git(repo, 'log', '--reverse', '--format=%s', `${from}..${branch}`)) : [],
        status: linked ? lines(git(worktree, 'status', '--porcelain')) : [],
      };
    },
  };
  return fx;
}

/** A new hub over the same files. The old one must be dead or stopped; recover() is left to the test. */
export function restartMulti(t: TestContext, old: MultiFixture, over: MultiOptions = {}): MultiFixture {
  return setupMulti(t, { ...old.opts, root: old.root, clock: old.clock, ...over });
}
