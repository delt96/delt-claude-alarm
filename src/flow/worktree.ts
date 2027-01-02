import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { FLOW_DIR } from '../shared/constants.js';
import { isSafeId } from '../shared/control-protocol.js';
import { FlowError } from './errors.js';
import type { StrayFile } from './types.js';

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
// Git 2.56 has the last wording for a .git that leads nowhere.
const LOST_LINK = /not a git repository|invalid gitfile format|must be run in a work tree|does not point to a valid repository/;
export const isLostLink = (error: unknown) => LOST_LINK.test(String((error as Error).message));
const TASK_ID = /^T[0-9]+$/;

/** The empty folder made for one repository of a run over several, with the identity the caller has saved for it */
export type ClaimedRepo = { repoId: string; folderId: string; onRemade: (folderId: string) => void | Promise<void> };

/** What tells the folders of one repository of a run over several apart from anything else found at their paths */
export type OwnedRepo = { repoId: string; repoKey: string; folderIds: Record<string, string> };

export type Ownership = 'ok' | 'other_folder' | 'disconnected' | 'other_repo' | 'other_branch' | 'detached';

type KeptReason = Exclude<Ownership, 'ok' | 'disconnected'> | 'occupied' | 'branch_in_use';
type Kept = { folder: string; reason: KeptReason; branch?: string; holds?: string };

export const OWNERSHIP_PROBLEM: Record<Exclude<Ownership, 'ok'>, string> = {
  other_folder: '이 실행이 만든 폴더인지 확인하지 못함',
  disconnected: 'git 연결이 끊김',
  other_repo: '다른 저장소에 연결됨',
  other_branch: '다른 브랜치를 쓰고 있음',
  detached: '브랜치에 붙어 있지 않음',
};

const KEPT_BECAUSE: Record<Exclude<KeptReason, 'branch_in_use'>, string> = {
  ...OWNERSHIP_PROBLEM,
  occupied: '안에 저장소 폴더가 남아 있음',
};

export async function retryHalfWritten<T>(run: () => Promise<T>): Promise<T> {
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

export async function gitOnce(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(env && { env: { ...process.env, ...env } }),
  });
  return stdout;
}

export function git(cwd: string, ...args: string[]): Promise<string> {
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

export function runLocation(runId: string, repoId?: string): { worktree: string; branch: string } {
  if (!isSafeId(runId)) throw new FlowError('bad_request', 'Run id is invalid.');
  if (repoId !== undefined && !isSafeId(repoId)) throw new FlowError('bad_request', 'Repository id is invalid.');
  const folder = path.join(FLOW_DIR, 'worktrees', runId);
  return { worktree: repoId === undefined ? folder : path.join(folder, repoId), branch: `flow/${runId}` };
}

/** Where a run over several repositories keeps its task worktrees: outside the run folder, one folder per repository */
export function tasksFolder(runId: string, repoId?: string): string {
  runLocation(runId, repoId);
  const folder = path.join(FLOW_DIR, 'worktrees', `${runId}-tasks`);
  return repoId === undefined ? folder : path.join(folder, repoId);
}

export function taskLocation(runId: string, taskId: string, repoId?: string): { worktree: string; branch: string } {
  runLocation(runId, repoId);
  if (!TASK_ID.test(taskId)) throw new FlowError('bad_request', 'Task id is invalid.');
  const name = `${runId}-${taskId}`;
  const worktree = repoId === undefined ? path.join(FLOW_DIR, 'worktrees', name) : path.join(tasksFolder(runId, repoId), taskId);
  return { worktree, branch: `flow/${name}` };
}

function realKey(base: string, target: string): string {
  const real = fs.realpathSync.native(path.resolve(base, target.trimEnd()));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function repositoryKey(repoPath: string): string {
  return realKey(repoPath, retryHalfWrittenSync(() => execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: repoPath, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })));
}

/** The same key as repositoryKey, without blocking the hub while many repositories are looked up */
export async function readRepositoryKey(repoPath: string): Promise<string> {
  return realKey(repoPath, await git(repoPath, 'rev-parse', '--git-common-dir'));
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

/** Stays with a folder that is moved, and differs for one made again or copied to the same path */
export function folderIdOf(folder: string): string | undefined {
  let stat: fs.BigIntStats;
  try {
    // lstat, so that a link put where the folder was does not pass for the folder it leads to.
    stat = fs.lstatSync(folder, { bigint: true });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  // Only Windows is sure to keep the birth time: Linux can report the last status change in its place.
  const born = process.platform === 'win32' ? `:${stat.birthtimeNs}` : '';
  return `${stat.dev}:${stat.ino}${born}`;
}

/** Makes an empty folder, or takes up one that is already there only when it has the saved identity. */
export function makeFlowFolder(folder: string, savedId?: string): string {
  const found = folderIdOf(folder);
  if (found !== undefined) {
    if (found === savedId) return found;
    throw new FlowError('conflict', `이미 있는 폴더라 쓰지 않음: ${folder}`);
  }
  fs.mkdirSync(path.join(FLOW_DIR, 'worktrees'), { recursive: true });
  // Not recursive below that: every folder of a run needs its own saved identity.
  fs.mkdirSync(folder);
  return folderIdOf(folder)!;
}

function addWorktree(repoPath: string, worktree: string, branch: string, from: string, claimed?: ClaimedRepo): Promise<void> {
  return inRegistryTurn(repoPath, async () => {
    const existed = await branchExists(repoPath, branch);
    let folderId = claimed?.folderId;
    await retryHalfWritten(async () => {
      if (claimed) {
        // Git removes the folder of an add that fails, and would make the next one before the caller could record it.
        if (folderIdOf(worktree) === undefined) {
          folderId = makeFlowFolder(worktree);
          await claimed.onRemade(folderId);
        }
        if (folderIdOf(worktree) !== folderId || fs.readdirSync(worktree).length > 0) {
          throw new FlowError('conflict', `만들어 둔 빈 폴더가 아니라 쓰지 않음: ${worktree}`);
        }
      }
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

export async function createRunWorktree(
  repoPath: string, runId: string, into?: ClaimedRepo & { baseCommit: string },
): Promise<{ worktree: string; branch: string; baseCommit: string }> {
  const { worktree, branch } = runLocation(runId, into?.repoId);
  const baseCommit = into?.baseCommit ?? await headOf(repoPath);
  if (!into) fs.mkdirSync(path.dirname(worktree), { recursive: true });
  await addWorktree(repoPath, worktree, branch, baseCommit, into);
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

export async function inHead(worktree: string, file: string): Promise<boolean> {
  return (await git(worktree, '--literal-pathspecs', 'ls-tree', '-z', '--name-only', 'HEAD', '--', file)) !== '';
}

/** git commit itself ended with an error, as it does when a hook of the repository refuses the changes. They stay in the worktree. */
export class CommitRefused extends Error {}

export async function commitAll(worktree: string, message: string): Promise<string | null> {
  await git(worktree, 'add', '-A');
  if (!(await git(worktree, 'diff', '--cached', '--name-only', '-z'))) return null;
  try {
    await git(worktree, '-c', 'commit.gpgsign=false', 'commit', '-m', message);
  } catch (error) {
    const { code, stderr = '', stdout = '', message: failure } = error as Error & { code?: unknown; stderr?: string; stdout?: string };
    // Anything else than an exit code is of a process that did not start or was ended from outside.
    if (typeof code !== 'number') throw error;
    throw new CommitRefused(stderr.trim() || stdout.trim() || failure);
  }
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

function gitToFile(cwd: string, args: string[], fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', fd, 'pipe'] });
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      // A no-index diff exits with 1 when it finds changes, and also when it cannot read the file.
      if (code === 0 || (code === 1 && args.includes('--no-index') && !stderr)) resolve();
      else reject(new Error(stderr.trim() || `git diff exited with code ${code}`));
    });
  });
}

/**
 * The whole diff in a new file, for a reader without Git: straight from Git, so its size has no limit. A binary file is only
 * named as changed. Without to, it runs to the working files, the untracked ones included.
 */
export async function writeDiff(worktree: string, file: string, from: string, to?: string): Promise<void> {
  const options = ['--no-color', '--no-ext-diff', '--no-textconv'];
  const untracked = to ? '' : await git(worktree, 'ls-files', '--others', '--exclude-standard', '-z');
  const diffs = [
    ['diff', ...options, from, ...(to ? [to] : []), '--'],
    ...untracked.split('\0').filter((name) => name && !name.endsWith('/'))
      .map((name) => ['-c', 'core.safecrlf=false', 'diff', '--no-index', ...options, '--', '/dev/null', name]),
  ];
  await retryHalfWritten(async () => {
    const out = await fs.promises.open(file, 'w');
    try {
      for (const args of diffs) await gitToFile(worktree, args, out.fd);
    } finally {
      await out.close();
    }
  });
}

export type CommitLine = { hash: string; subject: string };

/** Oldest first: the commits in head that are in none of exclude */
export async function listCommits(worktree: string, head: string, exclude: string[], ...options: string[]): Promise<CommitLine[]> {
  const log = await git(worktree, 'log', '--reverse', '--no-show-signature', '-z', '--format=%H%x00%s', ...options,
    head, ...exclude.map((commit) => `^${commit}`), '--');
  const fields = log.split('\0');
  const commits: CommitLine[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    commits.push({ hash: fields[index], subject: fields[index + 1] });
  }
  return commits;
}

export function commitsSince(worktree: string, baseCommit: string, exclude: string[] = []): Promise<CommitLine[]> {
  return listCommits(worktree, 'HEAD', [baseCommit, ...exclude]);
}

export function diffStatSince(worktree: string, baseCommit: string): Promise<string> {
  return git(worktree, 'diff', '--stat', baseCommit, '--');
}

// graphWidth: the longest bar of + and - after a file. Without it a bar can take hundreds of characters.
export async function diffSummary(worktree: string, from: string, to?: string, graphWidth?: number): Promise<{ stat: string; files: string }> {
  const range = to ? [from, to] : [from];
  const [stat, names, untracked] = await Promise.all([
    git(worktree, 'diff', '--stat', '--stat-width=1000', ...(graphWidth === undefined ? [] : [`--stat-graph-width=${graphWidth}`]), ...range, '--'),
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

/**
 * Git can report a canonical path when a folder above is a link. The folder itself is not resolved: a link may have
 * taken its place.
 */
function sameFolderAs(folder: string): (candidate: string) => boolean {
  let above = path.dirname(folder);
  const below = [path.basename(folder)];
  while (!fs.existsSync(above) && path.dirname(above) !== above) {
    below.unshift(path.basename(above));
    above = path.dirname(above);
  }
  const canonical = path.join(fs.existsSync(above) ? fs.realpathSync.native(above) : above, ...below);
  return (candidate) => path.relative(folder, candidate) === '' || path.relative(canonical, candidate) === '';
}

/** The main worktree comes first */
async function listWorktrees(repoPath: string): Promise<Array<{ folder: string; branch?: string }>> {
  const entries: Array<{ folder: string; branch?: string }> = [];
  for (const field of (await registryGit(repoPath, 'worktree', 'list', '--porcelain', '-z')).split('\0')) {
    if (field.startsWith('worktree ')) entries.push({ folder: field.slice('worktree '.length) });
    else if (field.startsWith('branch refs/heads/')) entries[entries.length - 1].branch = field.slice('branch refs/heads/'.length);
  }
  return entries;
}

async function registrationOf(repoPath: string, folder: string): Promise<string | undefined> {
  const matches = sameFolderAs(folder);
  return (await listWorktrees(repoPath)).slice(1).find((entry) => matches(entry.folder))?.folder;
}

/** The checked-out branch as a full ref, or null when HEAD is detached */
export async function currentBranch(worktree: string): Promise<string | null> {
  try {
    return (await git(worktree, 'symbolic-ref', '-q', 'HEAD')).trim();
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return null;
    throw error;
  }
}

/** Whether the folder is still the worktree the hub made there. A missing folder counts as another one. */
export async function checkOwnership(
  folder: string, savedId: string | undefined, repoKey: string, branch: string,
): Promise<Ownership> {
  if (savedId === undefined || folderIdOf(folder) !== savedId) return 'other_folder';
  let found: string;
  try {
    found = await retryHalfWritten(async () => (await execFileAsync('git', ['rev-parse', '--show-toplevel', '--git-common-dir'], {
      cwd: folder, windowsHide: true, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
    })).stdout);
  } catch (error) {
    if (isLostLink(error)) return 'disconnected';
    throw error;
  }
  const [top, common] = found.split('\n');
  // Without its .git, Git answers for whatever repository surrounds the folder.
  if (realKey(folder, top) !== realKey(folder, '.')) return 'disconnected';
  if (realKey(folder, common) !== repoKey) return 'other_repo';
  const head = await currentBranch(folder);
  if (head === null) return 'detached';
  return head === `refs/heads/${branch}` ? 'ok' : 'other_branch';
}

/** What is actually there for a run worktree, for a hub that stopped while making it */
export async function runWorktreeState(
  repoPath: string, runId: string, repoId?: string,
): Promise<{ worktree: string; branch: string; folder: boolean; registered: boolean; branchHead?: string }> {
  const { worktree, branch } = runLocation(runId, repoId);
  const ref = `refs/heads/${branch}`;
  const [branchHead] = (await git(repoPath, 'for-each-ref', '--format=%(refname) %(objectname)', ref)).split('\n')
    .filter((line) => line.startsWith(`${ref} `))
    .map((line) => line.slice(ref.length + 1));
  return {
    worktree, branch,
    folder: folderIdOf(worktree) !== undefined,
    registered: await registrationOf(repoPath, worktree) !== undefined,
    ...(branchHead && { branchHead }),
  };
}

async function deleteFolder(folder: string): Promise<void> {
  try {
    await unlinkWorktreeLinks(folder);
    await fs.promises.rm(folder, { recursive: true, force: true });
  } catch (error) {
    if (folderInUse(error)) throw new FlowError('conflict', WORKTREE_IN_USE);
    throw error;
  }
}

function keptError(kept: Kept[]): FlowError {
  const folders: string[] = [];
  const branches: string[] = [];
  for (const { folder, reason, branch, holds } of kept) {
    // The folder that uses a branch can be the original repository, so it must not be listed as one to remove.
    if (reason === 'branch_in_use') branches.push(`${branch} (${folder}에서 쓰는 중)`);
    else folders.push(`${folder} (${holds ? `${KEPT_BECAUSE[reason]}: ${holds}` : KEPT_BECAUSE[reason]})`);
  }
  const notes = [
    folders.length && `지우지 않고 남긴 폴더가 있음: ${folders.join(', ')}. 원인을 바로잡거나 폴더를 직접 치운 뒤 다시 정리`,
    branches.length && `사용 중이라 남긴 브랜치가 있음: ${branches.join(', ')}. 그 폴더에서 다른 브랜치로 바꾼 뒤 다시 정리`,
  ].filter(Boolean);
  return new FlowError('conflict', notes.join('. '),
    { kept: kept.map(({ folder, reason, branch }) => ({ folder, reason, ...(branch && { branch }) })) });
}

// The ownership checks compare what a folder links to, so a path that now names another repository would pass them
// with the folder gone, and its registrations and branches would be taken for the run's.
async function requireRepository(repoPath: string, repoKey: string): Promise<void> {
  if (await readRepositoryKey(repoPath) !== repoKey) {
    throw new FlowError('conflict', `원본 저장소가 바뀌어 정리하지 않음: ${repoPath}`);
  }
}

/** Removes the worktree and its registration, or returns why both have to stay. The branch is left to the caller. */
async function removeOwnedFolder(
  repoPath: string, at: { worktree: string; branch: string }, owned: OwnedRepo,
): Promise<KeptReason | undefined> {
  if (folderIdOf(at.worktree) !== undefined) {
    const found = await checkOwnership(at.worktree, owned.folderIds[at.worktree], owned.repoKey, at.branch);
    if (found !== 'ok' && found !== 'disconnected') return found;
    // git worktree remove refuses a folder that lost its .git, so the folder goes first.
    await deleteFolder(at.worktree);
  }
  // Not git worktree prune, which also drops the entries of other worktrees whose folders were moved away.
  const registered = await registrationOf(repoPath, at.worktree);
  if (registered) await registryGit(repoPath, 'worktree', 'remove', '--force', '--force', '--', registered);
  return undefined;
}

/** A worktree at any depth, moved ones included: it still has its .git, or the identity of a folder the hub made */
async function worktreeBelow(folder: string, ids: Set<string>): Promise<string | undefined> {
  for (const entry of await fs.promises.readdir(folder, { withFileTypes: true })) {
    // Links, junctions included, are not directories here: what they lead to is not removed with the folder.
    if (!entry.isDirectory()) continue;
    const child = path.join(folder, entry.name);
    const id = folderIdOf(child);
    if (fs.existsSync(path.join(child, '.git')) || (id !== undefined && ids.has(id))) return child;
    const deeper = await worktreeBelow(child, ids);
    if (deeper) return deeper;
  }
  return undefined;
}

/** Removes a folder that only holds worktrees, together with whatever AI calls left in it */
async function removeHubFolder(
  folder: string, folderIds: Record<string, string>, repoIds: string[],
): Promise<Kept | undefined> {
  const found = folderIdOf(folder);
  if (found === undefined) return undefined;
  if (found !== folderIds[folder]) return { folder, reason: 'other_folder' };
  const names = repoIds.map((repoId) => repoId.toLowerCase());
  const repoFolder = (await fs.promises.readdir(folder)).find((name) => names.includes(name.toLowerCase()));
  const holds = repoFolder ? path.join(folder, repoFolder) : await worktreeBelow(folder, new Set(Object.values(folderIds)));
  if (holds) return { folder, reason: 'occupied', holds };
  await deleteFolder(folder);
  return undefined;
}

/** The two folders around the repositories of a run over several, once those are cleaned */
export async function removeRunFolders(runId: string, repoIds: string[], folderIds: Record<string, string>): Promise<void> {
  const kept: Kept[] = [];
  for (const folder of [tasksFolder(runId), runLocation(runId).worktree]) {
    const left = await removeHubFolder(folder, folderIds, repoIds);
    if (left) kept.push(left);
  }
  if (kept.length) throw keptError(kept);
}

async function removeOwnedRun(repoPath: string, runId: string, owned: OwnedRepo): Promise<void> {
  await requireRepository(repoPath, owned.repoKey);
  const tasks = tasksFolder(runId, owned.repoId);
  const isTasks = sameFolderAs(tasks);
  const onDisk = fs.existsSync(tasks) ? fs.readdirSync(tasks) : [];
  const registered = (await listWorktrees(repoPath)).slice(1)
    .filter((entry) => isTasks(path.dirname(entry.folder)))
    .map((entry) => path.basename(entry.folder));
  const taskIds = new Set([...onDisk, ...registered].filter((name) => TASK_ID.test(name)));

  const kept: Kept[] = [];
  const places = [runLocation(runId, owned.repoId), ...[...taskIds].map((id) => taskLocation(runId, id, owned.repoId))];
  for (const at of places) {
    const reason = await removeOwnedFolder(repoPath, at, owned);
    if (reason) kept.push({ folder: at.worktree, reason, branch: at.branch });
  }
  if (!kept.some((entry) => path.dirname(entry.folder) === tasks)) {
    const left = await removeHubFolder(tasks, owned.folderIds, []);
    if (left) kept.push(left);
  }

  const ofRun = new RegExp(`^flow/${escapeRegExp(runId)}(-T[0-9]+(-r[0-9]+)?)?$`);
  const heads = (await git(repoPath, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/')).split('\n')
    .filter((name) => ofRun.test(name) && !kept.some((entry) => entry.branch === name));
  const worktrees = await listWorktrees(repoPath);
  for (const branch of heads) {
    const user = worktrees.find((entry) => entry.branch === branch);
    if (user) kept.push({ folder: path.resolve(user.folder), reason: 'branch_in_use', branch });
    else await deleteBranch(repoPath, branch);
  }
  if (kept.length) throw keptError(kept);
}

export async function removeRunWorktree(repoPath: string, runId: string, owned?: OwnedRepo): Promise<void> {
  if (owned) return removeOwnedRun(repoPath, runId, owned);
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
  repoPath: string, runId: string, taskId: string, from: string, into?: ClaimedRepo,
): Promise<{ worktree: string; branch: string }> {
  const { worktree, branch } = taskLocation(runId, taskId, into?.repoId);
  if (!into) fs.mkdirSync(path.dirname(worktree), { recursive: true });
  await addWorktree(repoPath, worktree, branch, from, into);
  return { worktree, branch };
}

export async function removeTaskWorktree(
  repoPath: string, runId: string, taskId: string, opts: { keepBranch?: boolean; owned?: OwnedRepo } = {},
): Promise<void> {
  const at = taskLocation(runId, taskId, opts.owned?.repoId);
  if (!opts.owned) {
    await removeWorktreeAt(repoPath, at.worktree, opts.keepBranch ? null : at.branch, { mainCheck: false });
    return;
  }
  await requireRepository(repoPath, opts.owned.repoKey);
  const reason = await removeOwnedFolder(repoPath, at, opts.owned);
  if (reason) throw keptError([{ folder: at.worktree, reason, branch: at.branch }]);
  if (!opts.keepBranch) await deleteBranch(repoPath, at.branch);
}

export async function keepTaskBranch(
  repoPath: string, runId: string, taskId: string, round: number, owned?: OwnedRepo,
): Promise<string> {
  if (!Number.isInteger(round) || round < 1) throw new FlowError('bad_request', 'Round is invalid.');
  const { branch } = taskLocation(runId, taskId);
  await removeTaskWorktree(repoPath, runId, taskId, { keepBranch: true, owned });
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
    // Git refuses to start beside a merge of someone else, whose conflicts are then the ones listed here.
    await abortLeftoverMerge(runWorktree);
    return { ok: false, files };
  }
  return { ok: true, commit: await headOf(runWorktree) };
}

export const OTHERS_MERGE = '직접 하던 합치기가 worktree에 남아 있음. 커밋해서 끝내거나 git merge --abort로 취소한 뒤 다시 확인하거나 다시 시도';

// Git keeps the message of a merge until it is committed. A merge of a task branch by hand has another one, so the branch does not tell.
const HUB_MERGE = /^Merge T[0-9]+: /;

async function mergeInProgress(worktree: string): Promise<'hub' | 'others' | null> {
  try {
    await git(worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
  } catch (error) {
    // Exit 1 is the only answer meaning "no MERGE_HEAD"; anything else leaves the question open.
    if ((error as { code?: unknown }).code === 1) return null;
    throw error;
  }
  const file = path.resolve(worktree, (await git(worktree, 'rev-parse', '--git-path', 'MERGE_MSG')).replace(/\r?\n$/, ''));
  const message = await fs.promises.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  return HUB_MERGE.test(message) ? 'hub' : 'others';
}

export async function isMerging(worktree: string): Promise<boolean> {
  return await mergeInProgress(worktree) !== null;
}

export async function mergeOfOthers(worktree: string): Promise<boolean> {
  return await mergeInProgress(worktree) === 'others';
}

/** Undoes a merge of a task that the hub left half done. Throws at one that someone else is making. */
export async function abortLeftoverMerge(worktree: string): Promise<boolean> {
  const merge = await mergeInProgress(worktree);
  if (merge === null) return false;
  if (merge === 'others') throw new FlowError('conflict', OTHERS_MERGE);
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
  return (await findMerge(runWorktree, tip, since))?.commit ?? null;
}

/** The merge commit between since and head whose second parent is tip, with onto, the commit it was made on */
export async function findMerge(
  runWorktree: string, tip: string, since: string, head = 'HEAD',
): Promise<{ commit: string; onto: string } | null> {
  const full = (await git(runWorktree, 'rev-parse', '--verify', `${tip}^{commit}`)).trim();
  const log = await git(runWorktree, 'log', '--merges', '--format=%H %P', `${since}..${head}`, '--');
  for (const line of log.split('\n').filter(Boolean)) {
    const [commit, onto, second] = line.split(' ');
    if (second === full) return { commit, onto };
  }
  return null;
}

// The working files as a tree, untracked ones included, through a copy of the index: the shared one stays as it is.
async function workingTree(worktree: string): Promise<string> {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'claude-alarm-index-'));
  try {
    const copy = path.join(folder, 'index');
    const index = path.resolve(worktree, (await git(worktree, 'rev-parse', '--git-path', 'index')).replace(/\r?\n$/, ''));
    const stat = await fs.promises.stat(index).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat) {
      await fs.promises.copyFile(index, copy);
      // Git reads a file again only when it is as new as the index, so the copy must not look newer than the original.
      const time = Math.floor(stat.mtimeMs / 1000);
      await fs.promises.utimes(copy, time, time);
    }
    const env = { GIT_INDEX_FILE: copy };
    await retryHalfWritten(() => gitOnce(worktree, ['-c', 'core.safecrlf=false', 'add', '-A'], env));
    return (await retryHalfWritten(() => gitOnce(worktree, ['write-tree'], env))).trim();
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

// The paths whose staged content is in none of these trees or commits, with its blob: a new index would lose it for good.
async function stagedOutside(worktree: string, trees: string[]): Promise<Map<string, string>> {
  let left: Map<string, string> | undefined;
  for (const tree of trees) {
    const fields = (await git(worktree, 'diff-index', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', tree, '--')).split('\0');
    const differs = new Map<string, string>();
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [, , from, to] = fields[index].split(' ');
      // All zeros: taken out of the index, or in conflict there.
      if (from !== to && !/^0+$/.test(to)) differs.set(fields[index + 1], to);
    }
    left = left ? new Map([...left].filter(([name]) => differs.has(name))) : differs;
    if (left.size === 0) break;
  }
  return left ?? new Map();
}

const STAGED_LISTED_MAX = 10;

export function stagedProblem(files: string[]): string {
  const more = files.length > STAGED_LISTED_MAX ? ` 외 ${files.length - STAGED_LISTED_MAX}개` : '';
  return `스테이징한 내용이 지금 파일과 달라, 계속하면 스테이징한 내용이 사라짐: ${files.slice(0, STAGED_LISTED_MAX).join(', ')}${more}. worktree에서 스테이징한 내용을 커밋하거나, 필요 없으면 git add -A로 지금 파일에 맞춘 뒤 다시 확인하거나 다시 시도`;
}

/** Every path that differs from HEAD in the index or the folder, with how. Unlike readChanges it also has what is only taken out of the index. */
export async function readStatus(worktree: string): Promise<Array<{ state: string; path: string }>> {
  // A submodule with changes inside it has nothing to commit here.
  const status = await git(worktree, '--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty');
  return status.split('\0').filter(Boolean).map((entry) => ({ state: entry.slice(0, 2), path: entry.slice(3) }));
}

const CHANGE: Record<string, StrayFile['change']> = { A: 'added', D: 'deleted' };

/**
 * The working files as a tree when they differ from head, and what differs. stagedOnly: files staged with content that is in neither,
 * and stagedBlobs that content.
 */
export async function readChanges(
  worktree: string, head: string,
): Promise<{ tree: string; files: StrayFile[]; stagedOnly: string[]; stagedBlobs: string[] } | null> {
  // Without the option, status writes the shared index anew.
  if (!(await git(worktree, '--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all'))) return null;
  const tree = await workingTree(worktree);
  const fields = (await git(worktree, 'diff-tree', '-r', '--no-renames', '--name-status', '-z', head, tree, '--')).split('\0');
  const files: StrayFile[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) files.push({ change: CHANGE[fields[index]] ?? 'changed', path: fields[index + 1] });
  const staged = await stagedOutside(worktree, [head, tree]);
  return files.length > 0 || staged.size > 0 ? { tree, files, stagedOnly: [...staged.keys()], stagedBlobs: [...staged.values()] } : null;
}

export async function commitParts(worktree: string, commit: string): Promise<{ tree: string; parents: string[] }> {
  const [tree, ...parents] = (await git(worktree, 'log', '-1', '--no-show-signature', '--format=%T %P', commit, '--')).trim().split(' ');
  return { tree, parents };
}

/** Oldest first. What a merge brought in is not listed by itself: parents tells of it. */
export async function branchCommits(
  worktree: string, from: string, to: string,
): Promise<Array<{ hash: string; subject: string; parents: string[] }>> {
  const log = await git(worktree, 'log', '--first-parent', '--reverse', '--no-show-signature', '-z', '--format=%H%x00%P%x00%s', `${from}..${to}`, '--');
  const fields = log.split('\0');
  const commits: Array<{ hash: string; subject: string; parents: string[] }> = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    commits.push({ hash: fields[index], parents: fields[index + 1].split(' '), subject: fields[index + 2] });
  }
  return commits;
}

/**
 * Commits exactly this tree on top of head, and only while the branch is still there: null when it has moved. Not git commit,
 * which would take what someone has staged meanwhile and run hooks that can change the files.
 */
export async function commitTree(
  worktree: string, branch: string, { head, tree }: { head: string; tree: string }, message: string,
): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const commit = (await git(worktree, 'commit-tree', tree, '-p', head, '-m', message)).trim();
  try {
    await git(worktree, 'update-ref', '-m', message, ref, commit, head);
  } catch (error) {
    if ((await git(worktree, 'rev-parse', '--verify', ref)).trim() !== head) return null;
    throw error;
  }
  return commit;
}

/**
 * Makes the shared index read as the commit does. The working files stay, so whatever differs shows as uncommitted. With from, the
 * commit the index was at, it throws instead of dropping staged content that is nowhere else.
 */
export async function matchIndex(worktree: string, commit: string, from?: string): Promise<void> {
  if (from !== undefined) {
    const lost = await stagedOutside(worktree, [from, commit]);
    const files = lost.size > 0 ? [...(await stagedOutside(worktree, [from, commit, await workingTree(worktree)])).keys()] : [];
    if (files.length > 0) throw new FlowError('conflict', stagedProblem(files));
  }
  await git(worktree, 'read-tree', '--reset', commit);
}

export type WorktreeOps = {
  repositoryKey: typeof repositoryKey;
  readRepositoryKey: typeof readRepositoryKey;
  runLocation: typeof runLocation;
  tasksFolder: typeof tasksFolder;
  makeFlowFolder: typeof makeFlowFolder;
  checkOwnership: typeof checkOwnership;
  runWorktreeState: typeof runWorktreeState;
  createRunWorktree: typeof createRunWorktree;
  snapshotRepo: typeof snapshotRepo;
  headOf: typeof headOf;
  inHead: typeof inHead;
  commitAll: typeof commitAll;
  diffRange: typeof diffRange;
  diffSince: typeof diffSince;
  commitsSince: typeof commitsSince;
  diffStatSince: typeof diffStatSince;
  diffSummary: typeof diffSummary;
  writeDiff: typeof writeDiff;
  removeRunWorktree: typeof removeRunWorktree;
  removeRunFolders: typeof removeRunFolders;
  taskLocation: typeof taskLocation;
  createTaskWorktree: typeof createTaskWorktree;
  mergeTask: typeof mergeTask;
  removeTaskWorktree: typeof removeTaskWorktree;
  keepTaskBranch: typeof keepTaskBranch;
  abortLeftoverMerge: typeof abortLeftoverMerge;
  mergeOfOthers: typeof mergeOfOthers;
  isAncestor: typeof isAncestor;
  mergeCommitOf: typeof mergeCommitOf;
  findMerge: typeof findMerge;
  readChanges: typeof readChanges;
  readStatus: typeof readStatus;
  commitParts: typeof commitParts;
  branchCommits: typeof branchCommits;
  commitTree: typeof commitTree;
  matchIndex: typeof matchIndex;
  currentBranch: typeof currentBranch;
  isMerging: typeof isMerging;
};
