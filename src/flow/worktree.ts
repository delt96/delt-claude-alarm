import { execFile } from 'node:child_process';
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

function runLocation(runId: string): { worktree: string; branch: string } {
  if (!isSafeId(runId)) throw new FlowError('bad_request', 'Run id is invalid.');
  return { worktree: path.join(FLOW_DIR, 'worktrees', runId), branch: `flow/${runId}` };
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

export function diffRange(worktree: string, from: string, to: string): Promise<string> {
  return git(worktree, 'diff', ...diffOptions, from, to, '--');
}

export async function diffSince(worktree: string, baseCommit: string): Promise<string> {
  const diffs = [await git(worktree, 'diff', ...diffOptions, baseCommit, '--')];
  const untracked = await git(worktree, 'ls-files', '--others', '--exclude-standard', '-z');
  for (const file of untracked.split('\0').filter((name) => name && !name.endsWith('/'))) {
    try {
      diffs.push(await git(worktree, '-c', 'core.safecrlf=false', 'diff', '--no-index', ...diffOptions, '--', '/dev/null', file));
    } catch (error) {
      const result = error as { code?: number; stdout?: string; stderr?: string };
      // --no-index exits with 1 when it successfully finds differences.
      if (result.code !== 1 || result.stderr || !result.stdout) throw error;
      diffs.push(result.stdout);
    }
  }
  return diffs.join('');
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

function unlinkWorktreeLinks(target: string): void {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    try {
      fs.unlinkSync(target);
    } catch {
      // Some Windows directory links can only be removed with rmdir.
      fs.rmdirSync(target);
    }
  } else if (stat?.isDirectory()) {
    for (const name of fs.readdirSync(target)) unlinkWorktreeLinks(path.join(target, name));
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

  unlinkWorktreeLinks(worktree);
  try {
    if (registered) {
      // An interrupted worktree add can leave the registration locked during initialization.
      await git(repoPath, 'worktree', 'remove', '--force', '--force', '--', registered);
    } else {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  } catch (error) {
    // Git drops the registration before it fails on a folder in use (a process's cwd on Windows), so the
    // branch stays and a later cleanup reaches the folder through rmSync above.
    if (folderInUse(error)) throw new FlowError('conflict', WORKTREE_IN_USE);
    throw error;
  }
  if (registered) await git(repoPath, 'worktree', 'prune');

  const ref = `refs/heads/${branch}`;
  const refs = await git(repoPath, 'for-each-ref', '--format=%(refname)', ref);
  if (refs.split('\n').includes(ref)) await git(repoPath, 'branch', '-D', '--', branch);
}

export type WorktreeOps = {
  createRunWorktree: typeof createRunWorktree;
  snapshotRepo: typeof snapshotRepo;
  headOf: typeof headOf;
  commitAll: typeof commitAll;
  diffRange: typeof diffRange;
  diffSince: typeof diffSince;
  commitsSince: typeof commitsSince;
  diffStatSince: typeof diffStatSince;
  removeRunWorktree: typeof removeRunWorktree;
};
