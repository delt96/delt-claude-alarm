import { test, type TestContext } from 'node:test';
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
