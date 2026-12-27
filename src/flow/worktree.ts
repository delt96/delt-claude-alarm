import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { FLOW_DIR } from '../shared/constants.js';
import { isSafeId } from '../shared/control-protocol.js';
import { FlowError } from './errors.js';

const execFileAsync = promisify(execFile);
const diffOptions = ['--binary', '--no-ext-diff', '--no-textconv'];
export const WORKTREE_IN_USE = 'worktree 폴더를 다른 프로세스가 쓰고 있어 지우지 못함 — 잠시 뒤 다시 정리';

// Another Git process can be in the middle of writing a file every Git reads first: Windows refuses to open .git/config
// while it is being replaced (git branch -D and -m replace it even with nothing to change), and a new entry of
// .git/worktrees has an empty commondir for a moment.
const HALF_WRITTEN = /unknown error occurred while reading the configuration files|failed to read .*commondir/;
const HALF_WRITTEN_RETRIES = 10;
const HALF_WRITTEN_WAIT_MS = 50;
const isHalfWritten = (error: unknown) => HALF_WRITTEN.test(String((error as Error).message));

async function retryHalfWritten<T>(run: () => Promise<T>): Promise<T> {
  for (let left = HALF_WRITTEN_RETRIES; ; left--) {
    try {
      return await run();
    } catch (error) {
      if (left === 0 || !isHalfWritten(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, HALF_WRITTEN_WAIT_MS));
    }
  }
}

// Blocks the process while it waits, which is safe because the file is being written by another process.
function retryHalfWrittenSync<T>(run: () => T): T {
  for (let left = HALF_WRITTEN_RETRIES; ; left--) {
    try {
      return run();
    } catch (error) {
      if (left === 0 || !isHalfWritten(error)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HALF_WRITTEN_WAIT_MS);
    }
  }
}

async function gitOnce(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

function git(cwd: string, ...args: string[]): Promise<string> {
  return retryHalfWritten(() => gitOnce(cwd, args));
}

function diffPrefix(cwd: string, args: string[], maxChars: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // Drain the streams and wait for Git to exit before the worktree can be used again.
    const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let prefix = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (prefix.length < maxChars) prefix += chunk.slice(0, maxChars - prefix.length);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0 || (code === 1 && args.includes('--no-index') && prefix && !stderr)) resolve(prefix);
      else reject(new Error(stderr.trim() || `git diff exited with code ${code}`));
    });
  });
}

async function gitDiff(cwd: string, args: string[], maxChars?: number): Promise<string> {
  if (maxChars !== undefined) return retryHalfWritten(() => diffPrefix(cwd, args, maxChars));
  try {
    return await git(cwd, ...args);
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    // A no-index diff exits with 1 when it finds changes.
    if (!args.includes('--no-index') || result.code !== 1 || result.stderr || !result.stdout) throw error;
    return result.stdout;
  }
}

function runLocation(runId: string): { worktree: string; branch: string } {
  if (!isSafeId(runId)) throw new FlowError('bad_request', 'Run id is invalid.');
  return { worktree: path.join(FLOW_DIR, 'worktrees', runId), branch: `flow/${runId}` };
}

function taskLocationOf(runId: string, taskId: string): { worktree: string; branch: string; name: string } {
  runLocation(runId);
  if (!/^T[0-9]+$/.test(taskId)) throw new FlowError('bad_request', 'Task id is invalid.');
  const name = `${runId}-${taskId}`;
  return { worktree: path.join(FLOW_DIR, 'worktrees', name), branch: `flow/${name}`, name };
}

export function taskLocation(runId: string, taskId: string): { worktree: string; branch: string } {
  const { worktree, branch } = taskLocationOf(runId, taskId);
  return { worktree, branch };
}

function commonDirKey(repoPath: string, common: string): string {
  const real = fs.realpathSync.native(path.resolve(repoPath, common.trimEnd()));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function repositoryKey(repoPath: string): string {
  return commonDirKey(repoPath, retryHalfWrittenSync(() => execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: repoPath, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })));
}

/** The same key as repositoryKey, without blocking the hub while many repositories are looked up */
export async function readRepositoryKey(repoPath: string): Promise<string> {
  return commonDirKey(repoPath, await git(repoPath, 'rev-parse', '--git-common-dir'));
}

const registryQueues = new Map<string, Promise<unknown>>();

// Every worktree command reads all entries of .git/worktrees and fails on one that another add is still writing,
// so commands that touch the entries take turns within a repository. Branch deletes and renames read them too.
async function inRegistryTurn<T>(repoPath: string, run: () => Promise<T>): Promise<T> {
  const key = await readRepositoryKey(repoPath);
  const turn = (registryQueues.get(key) ?? Promise.resolve()).then(run);
  const settled = turn.catch(() => {});
  registryQueues.set(key, settled);
  try {
    return await turn;
  } finally {
    if (registryQueues.get(key) === settled) registryQueues.delete(key);
  }
}

function registryGit(repoPath: string, ...args: string[]): Promise<string> {
  return inRegistryTurn(repoPath, () => git(repoPath, ...args));
}

async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  return (await git(repoPath, 'for-each-ref', '--format=%(refname)', ref)).split('\n').includes(ref);
}

function addWorktree(repoPath: string, worktree: string, branch: string, from: string): Promise<void> {
  return inRegistryTurn(repoPath, async () => {
    const existed = await branchExists(repoPath, branch);
    await retryHalfWritten(async () => {
      try {
        await gitOnce(repoPath, ['worktree', 'add', '-b', branch, '--', worktree, from]);
      } catch (error) {
        // Git makes the branch before it fills the worktree and leaves it when that fails, which would refuse every
        // later add. A branch from before this call can hold commits and stays, as does one a finished worktree uses.
        // git branch -D would fail on the same half-written entry; update-ref does not read the entries.
        if (!existed && !fs.existsSync(path.join(worktree, '.git'))) {
          await git(repoPath, 'update-ref', '-d', `refs/heads/${branch}`, from).catch(() => {});
        }
        throw error;
      }
    });
  });
}

export async function repositoryRoot(dir: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
    // Callers tell the failures apart by Git's messages, which are translated in other locales.
    cwd: dir, windowsHide: true, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
  });
  const root = stdout.replace(/\r?\n$/, '');
  // Git before 2.25 prints nothing and exits with 0 here, and resolving that would give the hub's own folder.
  if (!root) throw new Error('fatal: this operation must be run in a work tree');
  return path.resolve(root);
}

export async function createRunWorktree(repoPath: string, runId: string): Promise<{ worktree: string; branch: string; baseCommit: string }> {
  const { worktree, branch } = runLocation(runId);
  const baseCommit = await headOf(repoPath);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  await addWorktree(repoPath, worktree, branch, baseCommit);
  return { worktree, branch, baseCommit };
}

export async function snapshotRepo(repoPath: string): Promise<string> {
  const repoRoot = (await git(repoPath, 'rev-parse', '--show-toplevel')).slice(0, -1);
  const head = await headOf(repoRoot);
  const status = await git(repoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
  const unstaged = await git(repoRoot, 'diff', ...diffOptions);
  const staged = await git(repoRoot, 'diff', ...diffOptions, '--cached');
  const snapshot = createHash('sha256').update(JSON.stringify([head, status, unstaged, staged]));

  const entries = status.split('\0');
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (/[RC]/.test(entry.slice(0, 2))) {
      // A rename or copy has a second path in its own NUL-delimited field.
      index++;
    } else if (entry.startsWith('?? ') && !entry.endsWith('/')) {
      const file = path.join(repoRoot, entry.slice(3));
      const stat = await fs.promises.lstat(file);
      const content = stat.isSymbolicLink()
        ? await fs.promises.readlink(file, { encoding: 'buffer' })
        : await fs.promises.readFile(file);
      snapshot.update(createHash('sha256').update(content).digest());
    }
  }
  return snapshot.digest('hex');
}

export async function headOf(worktree: string): Promise<string> {
  return (await git(worktree, 'rev-parse', 'HEAD')).trim();
}

export async function commitAll(worktree: string, message: string): Promise<string | null> {
  await git(worktree, 'add', '-A');
  if (!(await git(worktree, 'diff', '--cached', '--name-only', '-z'))) return null;
  await git(worktree, '-c', 'commit.gpgsign=false', 'commit', '-m', message);
  return headOf(worktree);
}

export function diffRange(worktree: string, from: string, to: string, maxChars?: number): Promise<string> {
  return gitDiff(worktree, ['diff', ...diffOptions, from, to, '--'], maxChars);
}

export async function diffSince(worktree: string, baseCommit: string, maxChars?: number): Promise<string> {
  let diff = await gitDiff(worktree, ['diff', ...diffOptions, baseCommit, '--'], maxChars);
  if (maxChars !== undefined && diff.length >= maxChars) return diff;
  const untracked = await git(worktree, 'ls-files', '--others', '--exclude-standard', '-z');
  for (const file of untracked.split('\0').filter((name) => name && !name.endsWith('/'))) {
    const remaining = maxChars === undefined ? undefined : maxChars - diff.length;
    diff += await gitDiff(worktree, ['-c', 'core.safecrlf=false', 'diff', '--no-index', ...diffOptions, '--', '/dev/null', file], remaining);
    if (maxChars !== undefined && diff.length >= maxChars) break;
  }
  return diff;
}

export async function commitsSince(worktree: string, baseCommit: string): Promise<Array<{ hash: string; subject: string }>> {
  const log = await git(worktree, 'log', '--reverse', '-z', '--format=%H%x00%s', `${baseCommit}..HEAD`, '--');
  const fields = log.split('\0');
  const commits: Array<{ hash: string; subject: string }> = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    commits.push({ hash: fields[index], subject: fields[index + 1] });
  }
  return commits;
}

export function diffStatSince(worktree: string, baseCommit: string): Promise<string> {
  return git(worktree, 'diff', '--stat', baseCommit, '--');
}

export async function diffSummary(worktree: string, from: string, to?: string): Promise<{ stat: string; files: string }> {
  const range = to ? [from, to] : [from];
  const [stat, names, untracked] = await Promise.all([
    git(worktree, 'diff', '--stat', '--stat-width=1000', ...range, '--'),
    git(worktree, 'diff', '--name-only', '-z', ...range, '--'),
    to ? '' : git(worktree, 'ls-files', '--others', '--exclude-standard', '-z'),
  ]);
  const extraFiles = untracked.split('\0').filter((name) => name && !name.endsWith('/'));
  return {
    stat: stat + (extraFiles.length ? `추적되지 않은 파일 ${extraFiles.length}개\n` : ''),
    files: [...names.split('\0').filter(Boolean), ...extraFiles].map((name) => JSON.stringify(name)).join('\n'),
  };
}

async function unlinkWorktreeLinks(target: string): Promise<void> {
  const stat = await fs.promises.lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (stat?.isSymbolicLink()) {
    try {
      await fs.promises.unlink(target);
    } catch {
      // Some Windows directory links can only be removed with rmdir.
      await fs.promises.rmdir(target);
    }
  } else if (stat?.isDirectory()) {
    for (const name of await fs.promises.readdir(target)) await unlinkWorktreeLinks(path.join(target, name));
  }
}

function folderInUse(error: unknown): boolean {
  const { code, stderr } = error as { code?: unknown; stderr?: unknown };
  if (code === 'EBUSY' || code === 'EPERM') return true;
  return typeof stderr === 'string' && /failed to delete|Permission denied/.test(stderr);
}

async function removeWorktreeAt(
  repoPath: string, worktree: string, branch: string | null, opts: { mainCheck?: boolean } = {},
): Promise<void> {
  const name = path.basename(worktree);
  const list = await registryGit(repoPath, 'worktree', 'list', '--porcelain', '-z');
  const [main, ...linked] = list.split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
  const parent = path.dirname(worktree);
  // Git can report a canonical path when the worktrees directory is itself a link.
  const canonical = fs.existsSync(parent) ? path.join(fs.realpathSync.native(parent), name) : worktree;
  const matches = (candidate: string) =>
    path.relative(worktree, candidate) === '' || path.relative(canonical, candidate) === '';
  if (matches(main)) throw new FlowError('bad_request', opts.mainCheck === false ? 'The task path is the main worktree.' : 'The run path is the main worktree.');
  const registered = linked.find(matches);

  try {
    await unlinkWorktreeLinks(worktree);
    if (registered) {
      // An interrupted worktree add can leave the registration locked during initialization.
      await registryGit(repoPath, 'worktree', 'remove', '--force', '--force', '--', registered);
    } else {
      await fs.promises.rm(worktree, { recursive: true, force: true });
    }
  } catch (error) {
    // Git drops the registration before it fails on a folder in use (a process's cwd on Windows), so the
    // branch stays and a later cleanup reaches the folder through fs.rm above.
    if (folderInUse(error)) throw new FlowError('conflict', WORKTREE_IN_USE);
    throw error;
  }
  if (registered) await registryGit(repoPath, 'worktree', 'prune');

  if (branch !== null) await deleteBranch(repoPath, branch);
}

async function deleteBranch(repoPath: string, branch: string): Promise<void> {
  if (await branchExists(repoPath, branch)) await registryGit(repoPath, 'branch', '-D', '--', branch);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function removeRunWorktree(repoPath: string, runId: string): Promise<void> {
  const { worktree, branch } = runLocation(runId);
  await removeWorktreeAt(repoPath, worktree, branch);

  const taskName = new RegExp(`^${escapeRegExp(runId)}-T[0-9]+$`);
  const taskBranch = new RegExp(`^flow/${escapeRegExp(runId)}-T[0-9]+(-r[0-9]+)?$`);
  const parent = path.dirname(worktree);
  const folders = fs.existsSync(parent) ? fs.readdirSync(parent).filter((entry) => taskName.test(entry)) : [];
  const registered = (await registryGit(repoPath, 'worktree', 'list', '--porcelain', '-z')).split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => path.basename(field.slice('worktree '.length)))
    .filter((entry) => taskName.test(entry));
  for (const entry of new Set([...folders, ...registered])) {
    await removeWorktreeAt(repoPath, path.join(parent, entry), null, { mainCheck: false });
  }
  const heads = await git(repoPath, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/');
  for (const head of heads.split('\n').filter((name) => taskBranch.test(name))) await deleteBranch(repoPath, head);
}

export async function createTaskWorktree(
  repoPath: string, runId: string, taskId: string, from: string,
): Promise<{ worktree: string; branch: string }> {
  const { worktree, branch } = taskLocation(runId, taskId);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  await addWorktree(repoPath, worktree, branch, from);
  return { worktree, branch };
}

export async function removeTaskWorktree(
  repoPath: string, runId: string, taskId: string, opts: { keepBranch?: boolean } = {},
): Promise<void> {
  const { worktree, branch } = taskLocation(runId, taskId);
  await removeWorktreeAt(repoPath, worktree, opts.keepBranch ? null : branch, { mainCheck: false });
}

export async function keepTaskBranch(repoPath: string, runId: string, taskId: string, round: number): Promise<string> {
  if (!Number.isInteger(round) || round < 1) throw new FlowError('bad_request', 'Round is invalid.');
  const { branch } = taskLocation(runId, taskId);
  await removeTaskWorktree(repoPath, runId, taskId, { keepBranch: true });
  const heads = (await git(repoPath, 'for-each-ref', '--format=%(refname:short)', `refs/heads/${branch}`, `refs/heads/${branch}-r*`))
    .split('\n').filter(Boolean);
  const taken = heads.map((name) => (name.startsWith(`${branch}-r`) ? Number(name.slice(branch.length + 2)) : NaN))
    .filter((n) => Number.isInteger(n) && n >= round);
  // A caller that died after an earlier rename calls again; the move is done and the latest one is the highest round.
  if (!heads.includes(branch) && taken.length > 0) return `${branch}-r${Math.max(...taken)}`;
  // A re-plan in the same run starts the rounds over while the branches kept by the earlier pass remain.
  let n = round;
  while (taken.includes(n)) n += 1;
  const kept = `${branch}-r${n}`;
  await registryGit(repoPath, 'branch', '-m', '--', branch, kept);
  return kept;
}

export async function mergeTask(
  runWorktree: string, branch: string, message: string,
): Promise<{ ok: true; commit: string } | { ok: false; files: string[] }> {
  try {
    await git(runWorktree, '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', '-m', message, '--', branch);
  } catch (error) {
    const files = (await git(runWorktree, 'diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean);
    if (!files.length) throw error;
    await git(runWorktree, 'merge', '--abort');
    return { ok: false, files };
  }
  return { ok: true, commit: await headOf(runWorktree) };
}

export async function abortLeftoverMerge(worktree: string): Promise<boolean> {
  try {
    await git(worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
  } catch (error) {
    // Exit 1 is the only answer meaning "no MERGE_HEAD"; anything else leaves the question open.
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
  await git(worktree, 'merge', '--abort');
  return true;
}

export async function isAncestor(worktree: string, commit: string, of: string): Promise<boolean> {
  try {
    await git(worktree, 'merge-base', '--is-ancestor', commit, of);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

export async function mergeCommitOf(runWorktree: string, tip: string, since: string): Promise<string | null> {
  const full = (await git(runWorktree, 'rev-parse', '--verify', `${tip}^{commit}`)).trim();
  const log = await git(runWorktree, 'log', '--merges', '--format=%H %P', `${since}..HEAD`, '--');
  for (const line of log.split('\n').filter(Boolean)) {
    const [hash, ...parents] = line.split(' ');
    if (parents[1] === full) return hash;
  }
  return null;
}

export type WorktreeOps = {
  repositoryKey: typeof repositoryKey;
  createRunWorktree: typeof createRunWorktree;
  snapshotRepo: typeof snapshotRepo;
  headOf: typeof headOf;
  commitAll: typeof commitAll;
  diffRange: typeof diffRange;
  diffSince: typeof diffSince;
  commitsSince: typeof commitsSince;
  diffStatSince: typeof diffStatSince;
  diffSummary: typeof diffSummary;
  removeRunWorktree: typeof removeRunWorktree;
  taskLocation: typeof taskLocation;
  createTaskWorktree: typeof createTaskWorktree;
  mergeTask: typeof mergeTask;
  removeTaskWorktree: typeof removeTaskWorktree;
  keepTaskBranch: typeof keepTaskBranch;
  abortLeftoverMerge: typeof abortLeftoverMerge;
  isAncestor: typeof isAncestor;
  mergeCommitOf: typeof mergeCommitOf;
};
