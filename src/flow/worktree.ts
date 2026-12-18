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

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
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
  if (maxChars !== undefined) return diffPrefix(cwd, args, maxChars);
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

export function repositoryKey(repoPath: string): string {
  const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: repoPath, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
  const real = fs.realpathSync.native(path.resolve(repoPath, common));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export async function createRunWorktree(repoPath: string, runId: string): Promise<{ worktree: string; branch: string; baseCommit: string }> {
  const { worktree, branch } = runLocation(runId);
  const baseCommit = await headOf(repoPath);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  await git(repoPath, 'worktree', 'add', '-b', branch, '--', worktree, baseCommit);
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

export async function removeRunWorktree(repoPath: string, runId: string): Promise<void> {
  const { worktree, branch } = runLocation(runId);
  const list = await git(repoPath, 'worktree', 'list', '--porcelain', '-z');
  const [main, ...linked] = list.split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
  const parent = path.dirname(worktree);
  // Git can report a canonical path when the worktrees directory is itself a link.
  const canonical = fs.existsSync(parent) ? path.join(fs.realpathSync.native(parent), runId) : worktree;
  const matches = (candidate: string) =>
    path.relative(worktree, candidate) === '' || path.relative(canonical, candidate) === '';
  if (matches(main)) throw new FlowError('bad_request', 'The run path is the main worktree.');
  const registered = linked.find(matches);

  try {
    await unlinkWorktreeLinks(worktree);
    if (registered) {
      // An interrupted worktree add can leave the registration locked during initialization.
      await git(repoPath, 'worktree', 'remove', '--force', '--force', '--', registered);
    } else {
      await fs.promises.rm(worktree, { recursive: true, force: true });
    }
  } catch (error) {
    // Git drops the registration before it fails on a folder in use (a process's cwd on Windows), so the
    // branch stays and a later cleanup reaches the folder through fs.rm above.
    if (folderInUse(error)) throw new FlowError('conflict', WORKTREE_IN_USE);
    throw error;
  }
  if (registered) await git(repoPath, 'worktree', 'prune');

  const ref = `refs/heads/${branch}`;
  const refs = await git(repoPath, 'for-each-ref', '--format=%(refname)', ref);
  if (refs.split('\n').includes(ref)) await git(repoPath, 'branch', '-D', '--', branch);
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
};
