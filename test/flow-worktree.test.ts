import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import './isolate-home.js';
import { FlowError } from '../src/flow/errors.js';
import { FLOW_DIR } from '../src/shared/constants.js';
import {
  WORKTREE_IN_USE, commitAll, commitsSince, createRunWorktree, diffRange, diffSince, diffStatSince,
  abortLeftoverMerge, createTaskWorktree, headOf, isAncestor, keepTaskBranch, mergeCommitOf, mergeTask, removeRunWorktree,
  removeTaskWorktree, snapshotRepo, taskLocation,
  branchCommits, commitParts, commitTree, matchIndex, readChanges,
  checkOwnership, folderIdOf, makeFlowFolder, removeRunFolders, repositoryKey, runLocation, runWorktreeState, tasksFolder,
  type OwnedRepo,
} from '../src/flow/worktree.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
}

function fixture(t: TestContext): { repo: string; runId: string; worktree: string; branch: string; base: string } {
  const repo = fs.mkdtempSync(path.join(os.homedir(), 'repo-'));
  const runId = path.basename(repo);
  const worktree = path.join(FLOW_DIR, 'worktrees', runId);
  const branch = `flow/${runId}`;
  t.after(() => {
    // Both roots belong to this fixture. Node's recursive removal unlinks links.
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Flow test');
  git(repo, 'config', 'user.email', 'flow-test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base text\n');
  fs.writeFileSync(path.join(repo, 'data.bin'), Buffer.from([0, 1, 2, 3]));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return { repo, runId, worktree, branch, base: git(repo, 'rev-parse', 'HEAD').trim() };
}

test('creates the run branch and worktree at the original HEAD even when the original is dirty', async (t) => {
  const { repo, runId, worktree, branch, base } = fixture(t);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'local change\n');
  fs.writeFileSync(path.join(repo, 'local.txt'), 'local file\n');
  const original = await snapshotRepo(repo);

  assert.deepEqual(await createRunWorktree(repo, runId), { worktree, branch, baseCommit: base });
  assert.equal(await headOf(worktree), base);
  assert.equal(git(worktree, 'branch', '--show-current').trim(), branch);
  assert.equal(fs.readFileSync(path.join(worktree, 'tracked.txt'), 'utf8'), 'base text\n');
  assert.equal(fs.existsSync(path.join(worktree, 'local.txt')), false);
  assert.equal(await snapshotRepo(repo), original);
});

test('commits all changes without signing and returns null when the worktree is clean', async (t) => {
  const { repo, runId, worktree, base } = fixture(t);
  git(repo, 'worktree', 'add', '-qb', `flow/${runId}`, worktree, base);
  git(repo, 'config', 'commit.gpgsign', 'true');
  git(repo, 'config', 'gpg.program', path.join(repo, 'missing-gpg'));
  assert.equal(await commitAll(worktree, 'clean'), null);

  fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'changed text\n');
  fs.writeFileSync(path.join(worktree, 'new.txt'), 'new text\n');
  const commit = await commitAll(worktree, 'flow update');
  assert.ok(commit);
  assert.notEqual(commit, base);
  assert.equal(commit, git(worktree, 'rev-parse', 'HEAD').trim());
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  const diff = await diffSince(worktree, base);
  assert.match(diff, /^\+changed text$/m);
  assert.match(diff, /^\+new text$/m);
  assert.equal(await commitAll(worktree, 'still clean'), null);
});

test('limits a range to the requested commits and lists commits after the base', async (t) => {
  const { repo, base } = fixture(t);
  fs.writeFileSync(path.join(repo, 'first.txt'), 'first change\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'first change');
  const first = git(repo, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(repo, 'second.txt'), 'second change\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'second change');
  const second = git(repo, 'rev-parse', 'HEAD').trim();

  const diff = await diffRange(repo, base, first);
  assert.match(diff, /^\+first change$/m);
  assert.doesNotMatch(diff, /second/);
  assert.deepEqual(await commitsSince(repo, base), [
    { hash: first, subject: 'first change' },
    { hash: second, subject: 'second change' },
  ]);
  assert.deepEqual(await commitsSince(repo, second), []);
  const stat = await diffStatSince(repo, base);
  assert.match(stat, /first\.txt/);
  assert.match(stat, /second\.txt/);
  assert.match(stat, /2 files changed/);
});

test('includes staged, unstaged, and untracked changes in a worktree diff', async (t) => {
  const { repo, base } = fixture(t);
  fs.writeFileSync(path.join(repo, 'index.txt'), 'in the index\n');
  git(repo, 'add', 'index.txt');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'in the worktree\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'outside the index\n');

  const diff = await diffSince(repo, base);
  assert.match(diff, /^\+in the index$/m);
  assert.match(diff, /^\+in the worktree$/m);
  assert.match(diff, /^\+outside the index$/m);
  assert.match(git(repo, 'status', '--porcelain'), /^\?\? untracked\.txt$/m);
});

for (const { label, autocrlf, content, attributes } of [
  { label: 'core.autocrlf=true', autocrlf: 'true', content: 'untracked text\n' },
  { label: 'core.autocrlf=input', autocrlf: 'input', content: 'untracked text\r\n' },
  { label: 'eol=crlf attributes', autocrlf: 'false', content: 'untracked text\n', attributes: true },
]) {
  test(`includes untracked text in a diff with ${label}`, async (t) => {
    const { repo, base } = fixture(t);
    git(repo, 'config', 'core.autocrlf', autocrlf);
    if (attributes) {
      fs.writeFileSync(path.join(repo, '.gitattributes'), 'untracked.txt text eol=crlf\n');
      git(repo, 'add', '--', '.gitattributes');
    }
    fs.writeFileSync(path.join(repo, 'untracked.txt'), content);

    assert.match(await diffSince(repo, base), /^\+untracked text\r?$/m);
    assert.match(git(repo, 'status', '--porcelain'), /^\?\? untracked\.txt$/m);
  });
}

test('returns a stable SHA-256 snapshot for a repository without intervening changes', async (t) => {
  const { repo } = fixture(t);
  const snapshot = await snapshotRepo(repo);
  assert.match(snapshot, /^[a-f0-9]{64}$/);
  assert.equal(await snapshotRepo(repo), snapshot);
});

for (const { label, file, first, second, stage } of [
  { label: 'unstaged text', file: 'tracked.txt', first: 'first\n', second: 'other\n' },
  { label: 'staged text', file: 'tracked.txt', first: 'first\n', second: 'other\n', stage: true },
  { label: 'untracked text', file: 'untracked.txt', first: 'first\n', second: 'other\n' },
  { label: 'tracked binary', file: 'data.bin', first: Buffer.from([0, 4, 5]), second: Buffer.from([0, 7, 8]) },
  { label: 'untracked Korean path', file: '한글 폴더/한글 파일.txt', first: 'first\n', second: 'other\n' },
]) {
  test(`detects changes to ${label} with identical porcelain status`, async (t) => {
    const { repo } = fixture(t);
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, first);
    if (stage) git(repo, 'add', '--', file);
    const porcelain = git(repo, 'status', '--porcelain');
    const snapshot = await snapshotRepo(repo);
    assert.equal(await snapshotRepo(repo), snapshot);

    fs.writeFileSync(target, second);
    if (stage) git(repo, 'add', '--', file);
    assert.equal(git(repo, 'status', '--porcelain'), porcelain);
    assert.notEqual(await snapshotRepo(repo), snapshot);
  });
}

test('removes a dirty worktree and its unmerged branch while preserving the target of an ignored link', async (t) => {
  const { repo, runId, worktree, branch, base } = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.homedir(), 'outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const sentinel = path.join(outside, 'keep.txt');
  fs.writeFileSync(sentinel, 'outside the worktree\n');
  git(repo, 'worktree', 'add', '-qb', branch, worktree, base);
  fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'unmerged commit\n');
  git(worktree, 'commit', '-qam', 'unmerged change');
  fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'uncommitted change\n');
  fs.writeFileSync(path.join(worktree, '.gitignore'), '/build/\n');
  fs.mkdirSync(path.join(worktree, 'build'));
  const link = path.join(worktree, 'build', 'deps');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(git(worktree, 'check-ignore', 'build/deps').trim(), 'build/deps');

  await removeRunWorktree(repo, runId);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(git(repo, 'branch', '--list', branch), '');
  assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /branch refs\/heads\/flow\//);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside the worktree\n');
});

test('rejects cleanup before touching links if the run path is the main worktree', async (t) => {
  const { runId, worktree, repo } = fixture(t);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  fs.renameSync(repo, worktree);
  const link = path.join(worktree, 'deps');
  fs.symlinkSync(os.homedir(), link, process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(removeRunWorktree(worktree, runId));
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});

test('a worktree folder held by another process is a conflict that keeps the branch until a later cleanup', {
  skip: process.platform !== 'win32' && 'only Windows refuses to delete a process working directory',
}, async (t) => {
  const { repo, runId, worktree, branch } = fixture(t);
  await createRunWorktree(repo, runId);
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: worktree, stdio: 'ignore', windowsHide: true });
  try {
    await once(holder, 'spawn');
    const inUse = (err: unknown) => err instanceof FlowError && err.code === 'conflict' && err.message === WORKTREE_IN_USE;
    await assert.rejects(removeRunWorktree(repo, runId), inUse);
    assert.equal(git(repo, 'branch', '--list', branch).trim(), branch);
    // Git already dropped the registration, so the next attempt takes the plain folder removal.
    assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /branch refs\/heads\/flow\//);
    assert.equal(fs.existsSync(worktree), true);
    await assert.rejects(removeRunWorktree(repo, runId), inUse);
    assert.equal(git(repo, 'branch', '--list', branch).trim(), branch);
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      holder.kill();
      await once(holder, 'exit');
    }
  }

  await removeRunWorktree(repo, runId);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(git(repo, 'branch', '--list', branch), '');
});

test('a removal failure other than a folder in use is not reported as a conflict', async (t) => {
  const { repo, runId } = fixture(t);
  await createRunWorktree(repo, runId);
  await assert.rejects(removeRunWorktree(path.join(repo, 'moved-away'), runId), (err) => !(err instanceof FlowError));
});

test('cleans up a partial run with a worktree locked during initialization', async (t) => {
  const { repo, runId, worktree, branch } = fixture(t);
  await createRunWorktree(repo, runId);
  const registration = git(worktree, 'rev-parse', '--absolute-git-dir').trim();
  fs.writeFileSync(path.join(registration, 'locked'), 'initializing\n');
  assert.match(git(repo, 'worktree', 'list', '--porcelain'), /^locked initializing$/m);

  await removeRunWorktree(repo, runId);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(fs.existsSync(registration), false);
  assert.equal(git(repo, 'branch', '--list', branch), '');
});

for (const partial of ['folder only', 'branch only', 'neither', 'registration without a folder']) {
  test(`cleans up a partial run with ${partial}`, async (t) => {
    const { repo, runId, worktree, branch, base } = fixture(t);
    if (partial === 'folder only') {
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(worktree, 'leftover.txt'), 'partial checkout\n');
    }
    if (partial === 'branch only') git(repo, 'branch', branch, base);
    if (partial === 'registration without a folder') {
      git(repo, 'worktree', 'add', '-qb', branch, worktree, base);
      fs.rmSync(worktree, { recursive: true });
    }

    await removeRunWorktree(repo, runId);
    assert.equal(fs.existsSync(worktree), false);
    assert.equal(git(repo, 'branch', '--list', branch), '');
    assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /branch refs\/heads\/flow\//);
  });
}

test('cleanup yields to a timer while walking worktree files', async (t) => {
  const { repo, runId, worktree } = fixture(t);
  await createRunWorktree(repo, runId);
  const folder = path.join(worktree, 'many-files');
  fs.mkdirSync(folder);
  for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(folder, String(i)), '');
  const lstat = fs.promises.lstat.bind(fs.promises);
  let timerStarted = false;
  let timerFiredDuringWalk = false;
  t.mock.method(fs.promises, 'lstat', (target: string) => {
    if (!timerStarted && target.startsWith(folder + path.sep)) {
      timerStarted = true;
      setTimeout(() => { timerFiredDuringWalk = fs.existsSync(folder); }, 1);
    }
    return lstat(target);
  });
  await removeRunWorktree(repo, runId);
  assert.equal(timerStarted, true);
  assert.equal(timerFiredDuringWalk, true);
  assert.equal(fs.existsSync(worktree), false);
});

test('review diff reads can cap a large tracked or untracked patch while retaining a prefix', async (t) => {
  const { repo, runId, base } = fixture(t);
  const { worktree } = await createRunWorktree(repo, runId);
  const large = 'large review change\n'.repeat(20_000);
  fs.writeFileSync(path.join(worktree, 'untracked.txt'), large);
  const cap = 2049;
  const workingPatch = await diffSince(worktree, base, cap);
  assert.equal(workingPatch.length, cap);
  assert.match(workingPatch, /untracked\.txt/);
  const head = await commitAll(worktree, 'large change');
  assert.ok(head);
  assert.equal(await diffRange(worktree, base, head, cap), workingPatch);
});

async function taskFixture(t: TestContext) {
  const f = fixture(t);
  await createRunWorktree(f.repo, f.runId);
  t.after(() => {
    for (const id of ['T1', 'T2', 'T3']) fs.rmSync(path.join(FLOW_DIR, 'worktrees', `${f.runId}-${id}`), { recursive: true, force: true });
  });
  return f;
}

function commitFile(cwd: string, name: string, text: string, message: string): string {
  fs.writeFileSync(path.join(cwd, name), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD').trim();
}

test('a task worktree branches off the given commit as a sibling of the run branch', async (t) => {
  const { repo, runId, worktree, base } = await taskFixture(t);
  const made = await createTaskWorktree(repo, runId, 'T1', base);
  assert.deepEqual(made, taskLocation(runId, 'T1'));
  assert.equal(made.branch, `flow/${runId}-T1`);
  assert.equal(made.worktree, path.join(path.dirname(worktree), `${runId}-T1`));
  assert.equal(await headOf(made.worktree), base);
  assert.equal(git(made.worktree, 'branch', '--show-current').trim(), made.branch);
  assert.throws(() => taskLocation(runId, 'T1x'), (err) => err instanceof FlowError && err.code === 'bad_request');
  assert.throws(() => taskLocation(runId, '../T1'), (err) => err instanceof FlowError && err.code === 'bad_request');
});

test('mergeTask makes a no-ff merge commit with the given message', async (t) => {
  const { repo, runId, worktree, base } = await taskFixture(t);
  const task = await createTaskWorktree(repo, runId, 'T1', base);
  const tip = commitFile(task.worktree, 'one.txt', 'one\n', 'task work');
  git(repo, 'config', 'commit.gpgsign', 'true');
  git(repo, 'config', 'gpg.program', path.join(repo, 'missing-gpg'));
  const result = await mergeTask(worktree, task.branch, 'Merge T1: 제목');
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.commit, git(worktree, 'rev-parse', 'HEAD').trim());
  assert.equal(git(worktree, 'log', '-1', '--format=%s').trim(), 'Merge T1: 제목');
  assert.equal(git(worktree, 'log', '-1', '--format=%P').trim().split(' ').length, 2);
  assert.equal(await isAncestor(worktree, tip, 'HEAD'), true);
  assert.equal(await isAncestor(worktree, 'HEAD', tip), false);
  assert.equal(await mergeCommitOf(worktree, tip, base), result.ok ? result.commit : null);
  assert.equal(await mergeCommitOf(worktree, base, base), null);
});

test('a conflicting merge reports the files and leaves the run worktree clean', async (t) => {
  const { repo, runId, worktree, base } = await taskFixture(t);
  const one = await createTaskWorktree(repo, runId, 'T1', base);
  const two = await createTaskWorktree(repo, runId, 'T2', base);
  commitFile(one.worktree, 'same.txt', 'from one\n', 'one');
  commitFile(two.worktree, 'same.txt', 'from two\n', 'two');
  assert.equal((await mergeTask(worktree, one.branch, 'Merge T1: a')).ok, true);
  const before = await headOf(worktree);
  assert.deepEqual(await mergeTask(worktree, two.branch, 'Merge T2: b'), { ok: false, files: ['same.txt'] });
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  assert.equal(await headOf(worktree), before);
  assert.equal(await abortLeftoverMerge(worktree), false);
});

test('abortLeftoverMerge throws when Git cannot tell whether a merge is in progress', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-repo-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  await assert.rejects(abortLeftoverMerge(folder));
});

test('a merge failing without conflicts is thrown', async (t) => {
  const { repo, runId, worktree } = await taskFixture(t);
  await assert.rejects(mergeTask(worktree, `flow/${runId}-T9`, 'Merge T9: none'));
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('removeTaskWorktree keeps the target of an ignored link', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const outside = fs.mkdtempSync(path.join(os.homedir(), 'outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const sentinel = path.join(outside, 'keep.txt');
  fs.writeFileSync(sentinel, 'outside the worktree\n');
  const task = await createTaskWorktree(repo, runId, 'T1', base);
  commitFile(task.worktree, '.gitignore', '/build/\n', 'ignore build');
  fs.mkdirSync(path.join(task.worktree, 'build'));
  fs.symlinkSync(outside, path.join(task.worktree, 'build', 'deps'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(git(task.worktree, 'check-ignore', 'build/deps').trim(), 'build/deps');

  await removeTaskWorktree(repo, runId, 'T1');
  assert.equal(fs.existsSync(task.worktree), false);
  assert.equal(git(repo, 'branch', '--list', task.branch), '');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside the worktree\n');
});

test('removeTaskWorktree can keep the branch', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const task = await createTaskWorktree(repo, runId, 'T1', base);
  await removeTaskWorktree(repo, runId, 'T1', { keepBranch: true });
  assert.equal(fs.existsSync(task.worktree), false);
  assert.equal(git(repo, 'branch', '--list', task.branch).trim(), task.branch);
});

test('a task worktree folder held by another process is a conflict', {
  skip: process.platform !== 'win32' && 'only Windows refuses to delete a process working directory',
}, async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const task = await createTaskWorktree(repo, runId, 'T1', base);
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: task.worktree, stdio: 'ignore', windowsHide: true });
  try {
    await once(holder, 'spawn');
    await assert.rejects(removeTaskWorktree(repo, runId, 'T1'),
      (err) => err instanceof FlowError && err.code === 'conflict' && err.message === WORKTREE_IN_USE);
  } finally {
    holder.kill();
    await once(holder, 'exit');
  }
  await removeTaskWorktree(repo, runId, 'T1');
  assert.equal(fs.existsSync(task.worktree), false);
});

test('keepTaskBranch leaves the commits under -r<round>', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const task = await createTaskWorktree(repo, runId, 'T2', base);
  const tip = commitFile(task.worktree, 'two.txt', 'two\n', 'two');
  const kept = await keepTaskBranch(repo, runId, 'T2', 1);
  assert.equal(kept, `flow/${runId}-T2-r1`);
  assert.equal(git(repo, 'rev-parse', kept).trim(), tip);
  assert.equal(git(repo, 'branch', '--list', task.branch), '');
  assert.equal(fs.existsSync(task.worktree), false);
});

test('keepTaskBranch called again for the same round returns the kept branch', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const task = await createTaskWorktree(repo, runId, 'T2', base);
  const tip = commitFile(task.worktree, 'two.txt', 'two\n', 'two');
  const kept = await keepTaskBranch(repo, runId, 'T2', 1);
  assert.equal(await keepTaskBranch(repo, runId, 'T2', 1), kept);
  assert.equal(git(repo, 'rev-parse', kept).trim(), tip);
  assert.equal(git(repo, 'branch', '--list', task.branch), '');
  assert.equal(fs.existsSync(task.worktree), false);
});

test('keepTaskBranch takes the next free round when a branch of that round is left from an earlier pass', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const first = await createTaskWorktree(repo, runId, 'T2', base);
  const firstTip = commitFile(first.worktree, 'two.txt', 'one\n', 'first pass');
  assert.equal(await keepTaskBranch(repo, runId, 'T2', 1), `flow/${runId}-T2-r1`);
  const second = await createTaskWorktree(repo, runId, 'T2', base);
  const tip = commitFile(second.worktree, 'two.txt', 'two\n', 'second pass');
  const kept = await keepTaskBranch(repo, runId, 'T2', 1);
  assert.equal(kept, `flow/${runId}-T2-r2`);
  assert.equal(git(repo, 'rev-parse', kept).trim(), tip);
  assert.equal(git(repo, 'rev-parse', `flow/${runId}-T2-r1`).trim(), firstTip);
  assert.equal(git(repo, 'branch', '--list', second.branch), '');
  assert.equal(await keepTaskBranch(repo, runId, 'T2', 1), kept, 'a repeated call returns the branch it moved to');
});

test('abortLeftoverMerge undoes a merge left in progress', async (t) => {
  const { repo, runId, worktree, base } = await taskFixture(t);
  const task = await createTaskWorktree(repo, runId, 'T1', base);
  commitFile(task.worktree, 'same.txt', 'from task\n', 'task');
  commitFile(worktree, 'same.txt', 'from run\n', 'run');
  assert.throws(() => git(worktree, 'merge', '--no-ff', '--no-edit', task.branch));
  assert.match(git(worktree, 'status', '--porcelain'), /same\.txt/);
  assert.equal(await abortLeftoverMerge(worktree), true);
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  assert.equal(await abortLeftoverMerge(worktree), false);
});

test('removeRunWorktree also removes task branches and worktrees of that run only', async (t) => {
  const { repo, runId, worktree, base } = await taskFixture(t);
  const other = `${runId}x`;
  const otherTree = path.join(FLOW_DIR, 'worktrees', `${other}-T1`);
  t.after(() => fs.rmSync(otherTree, { recursive: true, force: true }));
  const one = await createTaskWorktree(repo, runId, 'T1', base);
  await createTaskWorktree(repo, runId, 'T2', base);
  await keepTaskBranch(repo, runId, 'T2', 1);
  git(repo, 'worktree', 'add', '-qb', `flow/${other}-T1`, otherTree, base);

  await removeRunWorktree(repo, runId);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(fs.existsSync(one.worktree), false);
  assert.equal(git(repo, 'branch', '--list', `flow/${runId}`, `flow/${runId}-T*`), '');
  assert.equal(git(repo, 'branch', '--list', `flow/${other}-T1`).trim(), `+ flow/${other}-T1`);
  assert.equal(fs.existsSync(otherTree), true);
  git(repo, 'worktree', 'remove', '--force', otherTree);
});

// The hook runs inside git worktree add, so its lines show how long that command held the repository.
function slowWorktreeAdd(repo: string): () => string[] {
  const log = path.join(repo, '.git', 'add.log');
  const target = log.replaceAll('\\', '/');
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'),
    `#!/bin/sh\necho start >> "${target}"\nsleep 1\necho end >> "${target}"\n`, { mode: 0o755 });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
}

test('worktrees of one repository are added one at a time, whatever path names it', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const inner = path.join(repo, 'inner');
  fs.mkdirSync(inner);
  const lines = slowWorktreeAdd(repo);
  await Promise.all([
    createTaskWorktree(repo, runId, 'T1', base),
    createTaskWorktree(inner, runId, 'T2', base),
    createTaskWorktree(repo, runId, 'T3', base),
  ]);
  assert.deepEqual(lines(), ['start', 'end', 'start', 'end', 'start', 'end']);
});

test('a task worktree is removed only after a running add ends', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  await createTaskWorktree(repo, runId, 'T1', base);
  const lines = slowWorktreeAdd(repo);
  const adding = createTaskWorktree(repo, runId, 'T2', base);
  let ended = false;
  const settled = adding.finally(() => { ended = true; });
  while (lines().length === 0 && !ended) await new Promise((resolve) => setTimeout(resolve, 10));
  await removeTaskWorktree(repo, runId, 'T1');
  const atRemoval = lines();
  await settled;
  assert.deepEqual(atRemoval, ['start', 'end']);
});

test('a failed add does not hold back the next one', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const [bad, good] = await Promise.allSettled([
    createTaskWorktree(repo, runId, 'T1', 'no-such-commit'),
    createTaskWorktree(repo, runId, 'T2', base),
  ]);
  assert.equal(bad.status, 'rejected');
  assert.equal(good.status, 'fulfilled');
});

// A folder in place of the file makes Git fail with the message it gives while the file is being replaced on Windows.
function unreadableConfig(repo: string): () => void {
  const config = path.join(repo, '.git', 'config');
  fs.renameSync(config, `${config}.saved`);
  fs.mkdirSync(config);
  return () => {
    fs.rmdirSync(config);
    fs.renameSync(`${config}.saved`, config);
  };
}

test('a Git call waits out a config file that is being replaced', async (t) => {
  const { repo, base } = fixture(t);
  const restore = unreadableConfig(repo);
  const reads = Promise.all([headOf(repo), diffRange(repo, base, base, 100)]);
  setTimeout(restore, 200);
  assert.deepEqual(await reads, [base, '']);
});

test('a config file that stays unreadable is still an error', async (t) => {
  const { repo } = fixture(t);
  unreadableConfig(repo);
  await assert.rejects(headOf(repo), /reading the configuration files/);
});

test('an add cut off after making its branch starts over without that branch', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const config = path.join(repo, '.git', 'config');
  const dotGit = path.join(repo, '.git').replaceAll('\\', '/');
  // Makes the config unreadable once, after the branch exists and before Git fills the worktree.
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh
if [ "$1" = committed ] && [ ! -e "${dotGit}/cut" ] && grep -q -- '-T1$'; then
  echo cut > "${dotGit}/cut"
  mv "${dotGit}/config" "${dotGit}/config.saved" && mkdir "${dotGit}/config"
fi
exit 0
`, { mode: 0o755 });
  let ended = false;
  const adding = createTaskWorktree(repo, runId, 'T1', base);
  const settled = adding.catch(() => {}).finally(() => { ended = true; });
  while (!ended && !(fs.existsSync(`${config}.saved`) && fs.existsSync(config))) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 200));
  fs.rmdirSync(config);
  fs.renameSync(`${config}.saved`, config);
  await settled;
  assert.equal(await headOf((await adding).worktree), base);
});

test('a failed add leaves no branch it made, and keeps one that was there', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const { branch } = taskLocation(runId, 'T1');
  // Fails the add once its branch exists.
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '*.txt filter=broken\n');
  git(repo, 'config', 'filter.broken.smudge', 'exit 1');
  git(repo, 'config', 'filter.broken.required', 'true');
  await assert.rejects(createTaskWorktree(repo, runId, 'T1', base));
  assert.equal(git(repo, 'branch', '--list', branch), '');
  git(repo, 'branch', branch, base);
  await assert.rejects(createTaskWorktree(repo, runId, 'T1', base));
  assert.match(git(repo, 'branch', '--list', branch), /-T1/);
});

test('a worktree entry another process is still writing is waited out', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  await createTaskWorktree(repo, runId, 'T1', base);
  const commondir = path.join(repo, '.git', 'worktrees', `${runId}-T1`, 'commondir');
  const content = fs.readFileSync(commondir);
  fs.writeFileSync(commondir, '');
  setTimeout(() => fs.writeFileSync(commondir, content), 200);
  const made = await createTaskWorktree(repo, runId, 'T2', base);
  assert.equal(await headOf(made.worktree), base);
});

test('an add stopped by a broken entry shows that error and works once the entry is gone', async (t) => {
  const { repo, runId, base } = await taskFixture(t);
  const broken = path.join(repo, '.git', 'worktrees', 'broken');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'gitdir'), `${path.join(repo, 'gone', '.git')}\n`);
  fs.writeFileSync(path.join(broken, 'HEAD'), `${base}\n`);
  fs.writeFileSync(path.join(broken, 'commondir'), '');
  await assert.rejects(createTaskWorktree(repo, runId, 'T1', base), /failed to read .*commondir/);
  fs.rmSync(broken, { recursive: true });
  assert.equal(await headOf((await createTaskWorktree(repo, runId, 'T1', base)).worktree), base);
});

type Member = { repoId: string; repo: string; base: string; key: string; worktree: string; owned: OwnedRepo };

/** A run over two repositories, laid out the way the engine does it: each folder is made and recorded before Git fills it */
async function multiFixture(t: TestContext) {
  const one = fixture(t);
  const two = fixture(t);
  const runId = one.runId;
  const branch = `flow/${runId}`;
  const root = runLocation(runId).worktree;
  const tasks = tasksFolder(runId);
  t.after(() => fs.rmSync(tasks, { recursive: true, force: true }));
  const folderIds: Record<string, string> = {};
  const make = (folder: string) => (folderIds[folder] = makeFlowFolder(folder, folderIds[folder]));
  const claim = (repoId: string, folder: string) => ({
    repoId, folderId: make(folder), onRemade: (id: string) => { folderIds[folder] = id; },
  });
  make(root);
  const members: Member[] = [];
  for (const [repoId, f] of [['backend', one], ['frontend', two]] as const) {
    const { worktree } = runLocation(runId, repoId);
    await createRunWorktree(f.repo, runId, { ...claim(repoId, worktree), baseCommit: f.base });
    const key = repositoryKey(f.repo);
    members.push({ repoId, repo: f.repo, base: f.base, key, worktree, owned: { repoId, repoKey: key, folderIds } });
  }
  const addTask = async (member: Member, taskId: string) => {
    make(tasks);
    make(tasksFolder(runId, member.repoId));
    const { worktree } = taskLocation(runId, taskId, member.repoId);
    return createTaskWorktree(member.repo, runId, taskId, member.base, claim(member.repoId, worktree));
  };
  const [a, b] = members;
  return { runId, branch, root, tasks, folderIds, make, claim, addTask, a, b };
}

function outsideFolder(t: TestContext): string {
  const folder = fs.mkdtempSync(path.join(os.homedir(), 'outside-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function flowBranches(repo: string): string[] {
  return git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/').split('\n').filter(Boolean);
}

/** Registered worktrees of a repository besides the main one, as folder paths */
function registrations(repo: string): string[] {
  return git(repo, 'worktree', 'list', '--porcelain').split('\n')
    .filter((line) => line.startsWith('worktree ')).slice(1)
    .map((line) => path.resolve(line.slice('worktree '.length)).toLowerCase());
}

const registered = (repo: string, folder: string) => registrations(repo).includes(path.resolve(folder).toLowerCase());

function keptFolder(folder: string, reason: string, branch?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof FlowError, String(error));
    assert.equal(error.code, 'conflict');
    assert.deepEqual(error.details?.kept, [{ folder, reason, ...(branch && { branch }) }]);
    assert.ok(error.message.includes(folder), error.message);
    return true;
  };
}

// Each test has its own repositories and run id; side by side they stay well inside the time limit of this file.
describe('a run over several repositories', { concurrency: 8 }, () => {
  test('a run over two repositories lays out one folder per repository under the run folder', async (t) => {
    const { runId, branch, root, tasks, folderIds, addTask, a, b } = await multiFixture(t);
    assert.equal(root, path.join(FLOW_DIR, 'worktrees', runId));
    assert.equal(a.worktree, path.join(root, 'backend'));
    assert.equal(b.worktree, path.join(root, 'frontend'));
    for (const member of [a, b]) {
      assert.equal(git(member.worktree, 'branch', '--show-current').trim(), branch);
      assert.equal(await headOf(member.worktree), member.base);
      assert.equal(folderIdOf(member.worktree), folderIds[member.worktree], 'git worktree add keeps the folder');
    }

    const task = await addTask(a, 'T1');
    assert.equal(tasks, path.join(FLOW_DIR, 'worktrees', `${runId}-tasks`));
    assert.deepEqual(task, { worktree: path.join(tasks, 'backend', 'T1'), branch: `flow/${runId}-T1` });
    assert.deepEqual(taskLocation(runId, 'T1', 'backend'), task);
    assert.equal(folderIdOf(task.worktree), folderIds[task.worktree]);
    assert.throws(() => runLocation(runId, '../x'), (err) => err instanceof FlowError && err.code === 'bad_request');
    assert.throws(() => taskLocation(runId, 'T1', 'a/b'), (err) => err instanceof FlowError && err.code === 'bad_request');
  });

  test('a folder that is already there is taken up only with the identity saved for it', async (t) => {
    const { runId, root, folderIds } = await multiFixture(t);
    assert.equal(makeFlowFolder(root, folderIds[root]), folderIds[root]);
    assert.throws(() => makeFlowFolder(root), (err) => err instanceof FlowError && err.code === 'conflict');
    assert.throws(() => makeFlowFolder(root, 'another'), (err) => err instanceof FlowError && err.code === 'conflict');
    const deep = tasksFolder(runId, 'backend');
    assert.throws(() => makeFlowFolder(deep), 'a missing parent is not made on the way');
    assert.equal(folderIdOf(deep), undefined);
  });

  test('a folder has a new identity when it is made again or copied, and keeps it when moved', async (t) => {
    const home = outsideFolder(t);
    const folder = path.join(home, 'folder');
    fs.mkdirSync(folder);
    const id = folderIdOf(folder);
    assert.ok(id);
    fs.writeFileSync(path.join(folder, 'file'), 'content');
    assert.equal(folderIdOf(folder), id);
    const moved = path.join(home, 'moved');
    fs.renameSync(folder, moved);
    assert.equal(folderIdOf(moved), id);
    fs.cpSync(moved, folder, { recursive: true });
    assert.notEqual(folderIdOf(folder), id);
    fs.rmSync(folder, { recursive: true });
    fs.mkdirSync(folder);
    // ext4 hands a freed inode number straight to the next folder, and Linux birth times are not relied on.
    if (process.platform !== 'linux') assert.notEqual(folderIdOf(folder), id);
    fs.rmSync(folder, { recursive: true });
    fs.symlinkSync(moved, folder, process.platform === 'win32' ? 'junction' : 'dir');
    assert.notEqual(folderIdOf(folder), id, 'a link is not the folder it leads to');
  });

  test('a claimed folder that is no longer the empty one that was made gets no worktree and no branch', async (t) => {
    const f = fixture(t);
    const root = runLocation(f.runId).worktree;
    makeFlowFolder(root);
    const { worktree } = runLocation(f.runId, 'backend');
    const folderId = makeFlowFolder(worktree);
    const into = { repoId: 'backend', folderId, baseCommit: f.base, onRemade: () => assert.fail('nothing was removed') };
    const conflict = (err: unknown) => err instanceof FlowError && err.code === 'conflict';

    fs.writeFileSync(path.join(worktree, 'mine.txt'), 'mine\n');
    await assert.rejects(createRunWorktree(f.repo, f.runId, into), conflict);
    fs.rmSync(path.join(worktree, 'mine.txt'));
    await assert.rejects(createRunWorktree(f.repo, f.runId, { ...into, folderId: 'another' }), conflict);
    assert.deepEqual(flowBranches(f.repo), []);
    assert.equal(fs.existsSync(worktree), true);
  });

  test('a retry after Git removed the claimed folder makes it again and hands over its identity first', async (t) => {
    const f = fixture(t);
    makeFlowFolder(runLocation(f.runId).worktree);
    const { worktree } = runLocation(f.runId, 'backend');
    const folderId = makeFlowFolder(worktree);
    const marker = path.join(f.repo, '.git', 'smudged').replaceAll('\\', '/');
    fs.writeFileSync(path.join(f.repo, '.git', 'info', 'attributes'), '*.txt filter=once\n');
    // Fails the first checkout with the message of a half-written file, so Git removes the folder and the add is retried.
    git(f.repo, 'config', 'filter.once.smudge',
      `if [ -e "${marker}" ]; then cat; else : > "${marker}"; echo "unknown error occurred while reading the configuration files" >&2; exit 1; fi`);
    git(f.repo, 'config', 'filter.once.required', 'true');
    const remade: Array<{ id: string; filled: boolean }> = [];

    await createRunWorktree(f.repo, f.runId, {
      repoId: 'backend', folderId, baseCommit: f.base,
      onRemade: async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        remade.push({ id, filled: fs.readdirSync(worktree).length > 0 });
      },
    });
    assert.equal(fs.existsSync(marker), true);
    assert.deepEqual(remade, [{ id: folderIdOf(worktree)!, filled: false }]);
    // As in the test above, ext4 can give the folder that is made again the inode Git just freed.
    if (process.platform !== 'linux') assert.notEqual(remade[0].id, folderId);
    assert.equal(await headOf(worktree), f.base);
  });

  test('ownership tells a sound worktree from another folder, a lost link, another repository or branch and a detached HEAD', async (t) => {
    const { branch, root, folderIds, a, b } = await multiFixture(t);
    const id = folderIds[a.worktree];
    const check = (folderId: string | undefined = id, key = a.key) => checkOwnership(a.worktree, folderId, key, branch);
    assert.equal(await check(), 'ok');
    if (process.platform === 'win32') {
      assert.equal(await checkOwnership(a.worktree.toUpperCase(), id, a.key, branch), 'ok');
    }
    assert.equal(await check('another'), 'other_folder');
    assert.equal(await checkOwnership(a.worktree, undefined, a.key, branch), 'other_folder');
    assert.equal(await checkOwnership(path.join(root, 'gone'), id, a.key, branch), 'other_folder');
    assert.equal(await check(id, b.key), 'other_repo');
    git(a.worktree, 'checkout', '-qb', 'elsewhere');
    assert.equal(await check(), 'other_branch');
    git(a.worktree, 'checkout', '-q', '--detach');
    assert.equal(await check(), 'detached');
    git(a.worktree, 'checkout', '-q', branch);

    const restore = unreadableConfig(a.repo);
    await assert.rejects(check(), /configuration files/, 'a Git failure is not taken for a lost link');
    restore();

    const link = path.join(a.worktree, '.git');
    const pointer = fs.readFileSync(link);
    // Git hides the file on Windows, and a hidden file cannot be opened for overwriting.
    const relink = (content: string | Buffer) => {
      fs.rmSync(link, { force: true });
      fs.writeFileSync(link, content);
    };
    relink('');
    assert.equal(await check(), 'disconnected');
    relink('gitdir: nowhere\n');
    assert.equal(await check(), 'disconnected');
    fs.rmSync(link);
    assert.equal(await check(), 'disconnected');
    // Git walks up from a folder without .git and would answer for a repository around it.
    git(root, 'init', '-q');
    assert.equal(await check(), 'disconnected');
    relink(pointer);
    assert.equal(await check(), 'ok');
  });

  test('the state of a run worktree reports its folder, registration and branch separately', async (t) => {
    const { runId, branch, a } = await multiFixture(t);
    const at = { worktree: a.worktree, branch };
    assert.deepEqual(await runWorktreeState(a.repo, runId, a.repoId), { ...at, folder: true, registered: true, branchHead: a.base });
    fs.rmSync(a.worktree, { recursive: true });
    assert.deepEqual(await runWorktreeState(a.repo, runId, a.repoId), { ...at, folder: false, registered: true, branchHead: a.base });
    git(a.repo, 'worktree', 'remove', '--force', a.worktree);
    assert.deepEqual(await runWorktreeState(a.repo, runId, a.repoId), { ...at, folder: false, registered: false, branchHead: a.base });
    git(a.repo, 'branch', '-qD', branch);
    assert.deepEqual(await runWorktreeState(a.repo, runId, a.repoId), { ...at, folder: false, registered: false });
  });

  test('cleaning one repository leaves the folders, branches and registrations of the other', async (t) => {
    const { runId, branch, root, tasks, folderIds, addTask, a, b } = await multiFixture(t);
    const aTask = await addTask(a, 'T1');
    const bTask = await addTask(b, 'T1');
    await addTask(a, 'T2');
    await keepTaskBranch(a.repo, runId, 'T2', 1, a.owned);
    await addTask(b, 'T2');
    await keepTaskBranch(b.repo, runId, 'T2', 1, b.owned);
    commitFile(a.worktree, 'unmerged.txt', 'unmerged\n', 'unmerged');
    fs.writeFileSync(path.join(aTask.worktree, 'dirty.txt'), 'uncommitted\n');
    const outside = outsideFolder(t);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside\n');
    fs.symlinkSync(outside, path.join(a.worktree, 'deps'), process.platform === 'win32' ? 'junction' : 'dir');

    await removeRunWorktree(a.repo, runId, a.owned);
    assert.equal(fs.existsSync(a.worktree), false);
    assert.equal(fs.existsSync(tasksFolder(runId, a.repoId)), false);
    assert.deepEqual(flowBranches(a.repo), []);
    assert.deepEqual(registrations(a.repo), []);
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside\n');
    assert.equal(await checkOwnership(b.worktree, folderIds[b.worktree], b.key, branch), 'ok');
    assert.equal(await checkOwnership(bTask.worktree, folderIds[bTask.worktree], b.key, bTask.branch), 'ok');
    assert.deepEqual(flowBranches(b.repo), [branch, bTask.branch, `${branch}-T2-r1`]);
    assert.equal(registrations(b.repo).length, 2);
    assert.equal(fs.existsSync(tasks), true);

    await assert.rejects(removeRunFolders(runId, ['backend', 'frontend'], folderIds),
      (err) => err instanceof FlowError && err.code === 'conflict' && err.message.includes(root) && err.message.includes(tasks));
    assert.equal(fs.existsSync(b.worktree), true);

    await removeRunWorktree(b.repo, runId, b.owned);
    assert.deepEqual(flowBranches(b.repo), []);
    await removeRunWorktree(a.repo, runId, a.owned);
    await removeRunFolders(runId, ['backend', 'frontend'], folderIds);
    assert.equal(fs.existsSync(tasks), false);
    assert.equal(fs.existsSync(root), false);
    await removeRunFolders(runId, ['backend', 'frontend'], folderIds);
  });

  for (const impostor of ['a plain folder', 'an empty folder', 'a copy with the .git link']) {
    test(`${impostor} where the worktree was moved from is left alone with the moved one and the branch`, async (t) => {
      const { runId, branch, a } = await multiFixture(t);
      const moved = path.join(outsideFolder(t), 'moved');
      fs.renameSync(a.worktree, moved);
      if (impostor === 'a copy with the .git link') fs.cpSync(moved, a.worktree, { recursive: true });
      else fs.mkdirSync(a.worktree);
      if (impostor === 'a plain folder') fs.writeFileSync(path.join(a.worktree, 'mine.txt'), 'mine\n');
      const before = fs.readdirSync(a.worktree).sort();

      await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(a.worktree, 'other_folder', branch));
      assert.deepEqual(fs.readdirSync(a.worktree).sort(), before);
      assert.equal(fs.readFileSync(path.join(moved, 'tracked.txt'), 'utf8'), 'base text\n');
      assert.deepEqual(flowBranches(a.repo), [branch]);
      assert.equal(registered(a.repo, a.worktree), true);

      fs.rmSync(a.worktree, { recursive: true });
      await removeRunWorktree(a.repo, runId, a.owned);
      assert.deepEqual(flowBranches(a.repo), []);
      assert.deepEqual(registrations(a.repo), []);
      assert.equal(fs.existsSync(moved), true);
    });
  }

  test('a folder without a saved identity stays even when its Git link is sound', async (t) => {
    const { runId, branch, folderIds, a } = await multiFixture(t);
    delete folderIds[a.worktree];
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(a.worktree, 'other_folder', branch));
    assert.equal(await headOf(a.worktree), a.base);
    assert.deepEqual(flowBranches(a.repo), [branch]);
  });

  for (const [reason, change] of [
    ['other_branch', ['checkout', '-qb', 'elsewhere']],
    ['detached', ['checkout', '-q', '--detach']],
  ] as const) {
    test(`a task worktree left as ${reason} keeps its folder, registration and branch while the rest goes`, async (t) => {
      const { runId, addTask, a } = await multiFixture(t);
      const task = await addTask(a, 'T1');
      await addTask(a, 'T2');
      git(task.worktree, ...change);

      await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(task.worktree, reason, task.branch));
      assert.equal(fs.existsSync(task.worktree), true);
      assert.equal(registered(a.repo, task.worktree), true);
      assert.deepEqual(flowBranches(a.repo), [task.branch]);
      assert.equal(fs.existsSync(a.worktree), false);
      assert.equal(fs.existsSync(taskLocation(runId, 'T2', a.repoId).worktree), false);
      await assert.rejects(removeTaskWorktree(a.repo, runId, 'T1', { owned: a.owned }), keptFolder(task.worktree, reason, task.branch));
    });
  }

  test('a worktree of another repository put into the folder stays', async (t) => {
    const { runId, branch, folderIds, a, b } = await multiFixture(t);
    const link = path.join(a.worktree, '.git');
    fs.rmSync(link);
    fs.writeFileSync(link, fs.readFileSync(path.join(b.worktree, '.git')));
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(a.worktree, 'other_repo', branch));
    assert.equal(folderIdOf(a.worktree), folderIds[a.worktree]);
  });

  test('an original folder that only lost its Git link is removed', async (t) => {
    const { runId, root, a } = await multiFixture(t);
    fs.rmSync(path.join(a.worktree, '.git'));
    git(root, 'init', '-q');
    await removeRunWorktree(a.repo, runId, a.owned);
    assert.equal(fs.existsSync(a.worktree), false);
    assert.deepEqual(flowBranches(a.repo), []);
    assert.deepEqual(registrations(a.repo), []);
  });

  test('missing folders lose only their own registrations, even with the folders above them gone', async (t) => {
    const { runId, tasks, addTask, a } = await multiFixture(t);
    const task = await addTask(a, 'T1');
    const other = path.join(FLOW_DIR, 'worktrees', `${runId}x-T1`);
    git(a.repo, 'worktree', 'add', '-qb', `flow/${runId}x-T1`, other, a.base);
    const away = path.join(outsideFolder(t), 'away');
    fs.renameSync(other, away);
    fs.rmSync(tasks, { recursive: true });
    fs.rmSync(a.worktree, { recursive: true });
    assert.equal(registered(a.repo, task.worktree), true);

    await removeRunWorktree(a.repo, runId, a.owned);
    assert.deepEqual(registrations(a.repo), [path.resolve(other).toLowerCase()]);
    assert.deepEqual(flowBranches(a.repo), [`flow/${runId}x-T1`]);
  });

  test('only the branches named after the run are deleted', async (t) => {
    const { runId, branch, a } = await multiFixture(t);
    const others = [`${branch}-T1-r1x`, `${branch}-T1x`, `${branch}x`];
    for (const name of [...others, `${branch}-T1`, `${branch}-T1-r2`]) git(a.repo, 'branch', name, a.base);
    await removeRunWorktree(a.repo, runId, a.owned);
    assert.deepEqual(flowBranches(a.repo), others);
  });

  test('a run branch that another worktree has checked out is kept and reported', async (t) => {
    const { runId, branch, a } = await multiFixture(t);
    const moved = path.join(outsideFolder(t), 'moved');
    git(a.repo, 'worktree', 'move', a.worktree, moved);
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), (err) => {
      assert.ok(err instanceof FlowError && err.code === 'conflict', String(err));
      assert.ok(err.message.includes(branch), err.message);
      const [entry] = err.details?.kept as Array<{ folder: string; reason: string; branch: string }>;
      assert.deepEqual([path.basename(entry.folder), entry.reason, entry.branch], ['moved', 'branch_in_use', branch]);
      return true;
    });
    assert.deepEqual(flowBranches(a.repo), [branch]);
    assert.equal(fs.existsSync(moved), true);
  });

  test('a kept branch that the original repository has checked out asks to switch it, not to remove the folder', async (t) => {
    const { runId, addTask, a } = await multiFixture(t);
    await addTask(a, 'T1');
    const kept = await keepTaskBranch(a.repo, runId, 'T1', 1, a.owned);
    git(a.repo, 'checkout', '-q', kept);

    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), (err) => {
      assert.ok(err instanceof FlowError && err.code === 'conflict', String(err));
      assert.ok(err.message.includes(kept) && err.message.includes('다른 브랜치로 바꾼 뒤'), err.message);
      assert.doesNotMatch(err.message, /남긴 폴더|직접 치운/);
      return true;
    });
    assert.deepEqual(flowBranches(a.repo), [kept]);

    git(a.repo, 'checkout', '-q', '-');
    await removeRunWorktree(a.repo, runId, a.owned);
    assert.deepEqual(flowBranches(a.repo), []);
  });

  test('an intermediate task folder the hub cannot confirm is reported and stays', async (t) => {
    const { runId, folderIds, addTask, a } = await multiFixture(t);
    await addTask(a, 'T1');
    const middle = tasksFolder(runId, a.repoId);
    delete folderIds[middle];
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(middle, 'other_folder'));
    assert.equal(fs.existsSync(middle), true);
    assert.deepEqual(flowBranches(a.repo), []);
  });

  test('the run folders go with leftover files, but not with a repository or an unconfirmed identity', async (t) => {
    const { runId, root, folderIds, a, b } = await multiFixture(t);
    await removeRunWorktree(a.repo, runId, a.owned);
    await removeRunWorktree(b.repo, runId, b.owned);
    const outside = outsideFolder(t);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside\n');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'left by a call\n');
    git(outside, 'init', '-q');
    fs.symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(path.join(root, 'left', 'over'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'left', 'over', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const repos = [a.repoId, b.repoId];

    fs.mkdirSync(path.join(root, 'clone'));
    git(path.join(root, 'clone'), 'init', '-q');
    await assert.rejects(removeRunFolders(runId, repos, folderIds), keptFolder(root, 'occupied'));
    fs.rmSync(path.join(root, 'clone'), { recursive: true, force: true });
    await assert.rejects(removeRunFolders(runId, repos, { ...folderIds, [root]: 'another' }), keptFolder(root, 'other_folder'));
    assert.equal(fs.existsSync(path.join(root, 'notes.txt')), true);

    await removeRunFolders(runId, repos, folderIds);
    assert.equal(fs.existsSync(root), false);
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside\n');
  });

  test('a path that now names another repository gets no registration or branch of it removed', async (t) => {
    const { runId, branch, addTask, a, b } = await multiFixture(t);
    await addTask(b, 'T1');
    await keepTaskBranch(b.repo, runId, 'T1', 1, b.owned);
    fs.rmSync(a.worktree, { recursive: true });
    const branches = flowBranches(b.repo);
    const entries = registrations(b.repo);
    const refused = (err: unknown) => err instanceof FlowError && err.code === 'conflict' && err.message.includes(b.repo);

    await assert.rejects(removeRunWorktree(b.repo, runId, a.owned), refused);
    await assert.rejects(removeTaskWorktree(b.repo, runId, 'T1', { owned: a.owned }), refused);
    await assert.rejects(keepTaskBranch(b.repo, runId, 'T1', 1, a.owned), refused);
    assert.deepEqual(flowBranches(b.repo), branches);
    assert.deepEqual(branches, [branch, `${branch}-T1-r1`]);
    assert.deepEqual(registrations(b.repo), entries);
    assert.equal(fs.existsSync(b.worktree), true);
  });

  test('a task folder moved aside inside the tasks folder keeps the run folders from being removed', async (t) => {
    const { runId, tasks, folderIds, addTask, a, b } = await multiFixture(t);
    const task = await addTask(a, 'T1');
    fs.writeFileSync(path.join(task.worktree, 'dirty.txt'), 'uncommitted\n');
    const aside = path.join(tasks, 'backend-old');
    fs.renameSync(tasksFolder(runId, a.repoId), aside);
    await removeRunWorktree(a.repo, runId, a.owned);
    await removeRunWorktree(b.repo, runId, b.owned);

    await assert.rejects(removeRunFolders(runId, [a.repoId, b.repoId], folderIds), keptFolder(tasks, 'occupied'));
    assert.equal(fs.readFileSync(path.join(aside, 'T1', 'dirty.txt'), 'utf8'), 'uncommitted\n');
    fs.rmSync(aside, { recursive: true });
    await removeRunFolders(runId, [a.repoId, b.repoId], folderIds);
    assert.equal(fs.existsSync(tasks), false);
  });

  for (const link of ['with its .git', 'without its .git']) {
    test(`a repository folder moved deeper into the run folder ${link} stays`, async (t) => {
      const { runId, root, folderIds, a, b } = await multiFixture(t);
      const aside = path.join(root, 'old', 'deeper');
      fs.mkdirSync(path.dirname(aside));
      fs.renameSync(a.worktree, aside);
      if (link === 'without its .git') fs.rmSync(path.join(aside, '.git'));
      await removeRunWorktree(a.repo, runId, a.owned);
      await removeRunWorktree(b.repo, runId, b.owned);

      await assert.rejects(removeRunFolders(runId, [a.repoId, b.repoId], folderIds), (err) => {
        assert.ok(keptFolder(root, 'occupied')(err));
        assert.ok((err as Error).message.includes(aside), (err as Error).message);
        return true;
      });
      assert.equal(fs.readFileSync(path.join(aside, 'tracked.txt'), 'utf8'), 'base text\n');
    });
  }

  test('a task folder moved below another folder of its repository keeps that folder', async (t) => {
    const { runId, addTask, a } = await multiFixture(t);
    const task = await addTask(a, 'T1');
    const middle = tasksFolder(runId, a.repoId);
    fs.mkdirSync(path.join(middle, 'old'));
    fs.renameSync(task.worktree, path.join(middle, 'old', 'T1'));
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(middle, 'occupied'));
    assert.equal(fs.existsSync(path.join(middle, 'old', 'T1', 'tracked.txt')), true);
  });

  test('a repository worktree or run folder held by another process is a conflict until it is free', {
    skip: process.platform !== 'win32' && 'only Windows refuses to delete a process working directory',
  }, async (t) => {
    const { runId, branch, root, folderIds, a, b } = await multiFixture(t);
    const inUse = (err: unknown) => err instanceof FlowError && err.code === 'conflict' && err.message === WORKTREE_IN_USE;
    const holding = async (cwd: string, run: () => Promise<void>) => {
      const holder = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'],
        { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      try {
        // Windows opens the folder handle while the child starts up, after the spawn event.
        await once(holder.stdout!, 'data');
        await run();
      } finally {
        holder.kill();
        await once(holder, 'exit');
      }
    };

    await holding(a.worktree, async () => {
      await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), inUse);
      await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), inUse);
      assert.deepEqual(flowBranches(a.repo), [branch]);
    });
    await removeRunWorktree(a.repo, runId, a.owned);
    await removeRunWorktree(b.repo, runId, b.owned);
    assert.deepEqual(flowBranches(a.repo), []);
    await holding(root, async () => {
      await assert.rejects(removeRunFolders(runId, [a.repoId, b.repoId], folderIds), inUse);
    });
    await removeRunFolders(runId, [a.repoId, b.repoId], folderIds);
    assert.equal(fs.existsSync(root), false);
  });

  test('a single repository of a run over several can drop or keep its task branches', async (t) => {
    const { runId, addTask, a } = await multiFixture(t);
    const task = await addTask(a, 'T1');
    await removeTaskWorktree(a.repo, runId, 'T1', { keepBranch: true, owned: a.owned });
    assert.equal(fs.existsSync(task.worktree), false);
    assert.equal(registered(a.repo, task.worktree), false);
    assert.ok(flowBranches(a.repo).includes(task.branch));
    await removeTaskWorktree(a.repo, runId, 'T1', { owned: a.owned });
    assert.ok(!flowBranches(a.repo).includes(task.branch));

    await addTask(a, 'T2');
    const tip = commitFile(taskLocation(runId, 'T2', a.repoId).worktree, 'two.txt', 'two\n', 'two');
    const kept = await keepTaskBranch(a.repo, runId, 'T2', 1, a.owned);
    assert.equal(kept, `flow/${runId}-T2-r1`);
    assert.equal(git(a.repo, 'rev-parse', kept).trim(), tip);
  });

  test('two runs over one repository make and remove their worktrees at the same time', async (t) => {
    const f = fixture(t);
    const runs = [`${f.runId}a`, `${f.runId}b`];
    const folderIds: Record<string, string> = {};
    const make = (folder: string) => (folderIds[folder] = makeFlowFolder(folder, folderIds[folder]));
    const claim = (folder: string) => ({ repoId: 'backend', folderId: make(folder), onRemade: (id: string) => { folderIds[folder] = id; } });
    t.after(() => {
      for (const runId of runs) {
        for (const folder of [runLocation(runId).worktree, tasksFolder(runId)]) fs.rmSync(folder, { recursive: true, force: true });
      }
    });
    const owned = { repoId: 'backend', repoKey: repositoryKey(f.repo), folderIds };

    await Promise.all(runs.map(async (runId) => {
      make(runLocation(runId).worktree);
      await createRunWorktree(f.repo, runId, { ...claim(runLocation(runId, 'backend').worktree), baseCommit: f.base });
      make(tasksFolder(runId));
      make(tasksFolder(runId, 'backend'));
      await Promise.all(['T1', 'T2'].map((taskId) =>
        createTaskWorktree(f.repo, runId, taskId, f.base, claim(taskLocation(runId, taskId, 'backend').worktree))));
    }));
    assert.equal(registrations(f.repo).length, 6);
    await Promise.all(runs.map(async (runId) => {
      await removeRunWorktree(f.repo, runId, owned);
      await removeRunFolders(runId, ['backend'], folderIds);
    }));
    assert.deepEqual(flowBranches(f.repo), []);
    assert.deepEqual(registrations(f.repo), []);
  });
});

test('reads the working files as a tree without a change to the shared index', async (t) => {
  const { repo, base } = fixture(t);
  assert.equal(await readChanges(repo, base), null);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(repo, 'ignored.txt'), 'ignored\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'staged\n');
  git(repo, 'add', 'tracked.txt');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'in the worktree\n');
  fs.rmSync(path.join(repo, 'data.bin'));
  fs.mkdirSync(path.join(repo, '새 폴더'));
  fs.writeFileSync(path.join(repo, '새 폴더', 'a b.txt'), 'new\n');
  const index = path.join(repo, '.git', 'index');
  const before = [fs.readFileSync(index), git(repo, 'status', '--porcelain', '-uall')];
  fs.writeFileSync(index, before[0]);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(index, old, old);
  const temporary = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('claude-alarm-index-'));
  const left = temporary();

  const found = await readChanges(repo, base);
  assert.ok(found);
  assert.deepEqual(found.files, [
    { change: 'added', path: '.gitignore' }, { change: 'deleted', path: 'data.bin' }, { change: 'changed', path: 'tracked.txt' }, { change: 'added', path: '새 폴더/a b.txt' },
  ]);
  assert.equal(git(repo, 'show', `${found.tree}:tracked.txt`), 'in the worktree\n');
  assert.equal(fs.statSync(index).mtimeMs, old.getTime(), 'the index was not written');
  assert.deepEqual([fs.readFileSync(index), git(repo, 'status', '--porcelain', '-uall')], before);
  assert.deepEqual(temporary(), left);

  // Only the index differs: the working files are what counts.
  git(repo, 'reset', '-q', '--hard');
  git(repo, 'clean', '-fdxq');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'staged\n');
  git(repo, 'add', 'tracked.txt');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base text\n');
  assert.equal(await readChanges(repo, base), null);
});

test('commits a tree only while the branch is where it was, without hooks, and leaves the working files', async (t) => {
  const { repo, base } = fixture(t);
  const branch = git(repo, 'branch', '--show-current').trim();
  for (const hook of ['pre-commit', 'commit-msg']) fs.writeFileSync(path.join(repo, '.git', 'hooks', hook), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'approved\n');
  const { tree } = (await readChanges(repo, base))!;
  fs.writeFileSync(path.join(repo, 'later.txt'), 'later\n');
  git(repo, 'add', '-A');
  const commit = await commitTree(repo, branch, { head: base, tree }, '확인한 변경');
  assert.ok(commit);
  assert.equal(await headOf(repo), commit);
  assert.deepEqual(await commitParts(repo, commit), { tree, parents: [base] });
  await matchIndex(repo, commit);
  assert.equal(git(repo, 'status', '--porcelain'), '?? later.txt\n');
  assert.equal(await commitTree(repo, branch, { head: base, tree }, 'again'), null);
  assert.equal(await headOf(repo), commit);

  // An index with a conflict in it is matched as well.
  git(repo, 'checkout', '-q', '-b', 'side', base);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'side\n');
  git(repo, 'commit', '-qam', 'side', '--no-verify');
  assert.throws(() => git(repo, 'merge', '-q', branch));
  await matchIndex(repo, 'HEAD');
  assert.equal(git(repo, 'ls-files', '-u'), '');
  assert.match(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), /<<<<<<< HEAD/);
});

test('lists the commits of a branch without those that a merge brought in', async (t) => {
  const { repo, base } = fixture(t);
  const branch = git(repo, 'branch', '--show-current').trim();
  git(repo, 'checkout', '-q', '-b', 'side');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'of the side');
  const side = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'checkout', '-q', branch);
  git(repo, 'commit', '-q', '--allow-empty', '-m', '첫 커밋');
  const first = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merged', 'side');
  const merge = git(repo, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(await branchCommits(repo, base, merge), [
    { hash: first, subject: '첫 커밋', parents: [base] }, { hash: merge, subject: 'merged', parents: [first, side] },
  ]);
  assert.deepEqual(await branchCommits(repo, merge, merge), []);
});
