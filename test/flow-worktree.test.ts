// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowError } from '../src/flow/errors.js';
import {
  CommitRefused, WORKTREE_IN_USE, branchCommits, commitAll, commitParts, commitTree, commitsSince, createRunWorktree, diffRange, diffSince,
  diffStatSince, headOf, matchIndex, readChanges, removeRunWorktree, snapshotRepo,
} from '../src/flow/worktree.js';
import { fixture, git } from './helpers/flow-worktree-fixture.js';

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

test('a commit a hook refuses is told apart', async (t) => {
  const { repo } = fixture(t);
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho "lint failed" >&2\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new text\n');
  await assert.rejects(commitAll(repo, 'refused'), (err: Error) => err instanceof CommitRefused && err.message === 'lint failed');
  assert.equal(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'new text\n');
  assert.equal(git(repo, 'log', '--format=%s').trim(), 'base');

  fs.writeFileSync(path.join(repo, '.git', 'index.lock'), '');
  await assert.rejects(commitAll(repo, 'not added'), (err: Error) => !(err instanceof CommitRefused) && /index\.lock/.test(err.message));
});

test('a commit without an identity is a failure and not a refusal', async (t) => {
  const { repo } = fixture(t);
  git(repo, 'config', 'user.name', '');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new text\n');
  await assert.rejects(commitAll(repo, 'nobody'), (err: Error) => !(err instanceof CommitRefused) && /ident/.test(err.message));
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
  assert.deepEqual(await commitsSince(repo, base, [first]), [{ hash: second, subject: 'second change' }]);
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
  const { mtimeMs } = fs.statSync(index);
  const temporary = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('claude-alarm-index-'));
  const left = temporary();

  const found = await readChanges(repo, base);
  assert.ok(found);
  assert.deepEqual(found.files, [
    { change: 'added', path: '.gitignore' }, { change: 'deleted', path: 'data.bin' }, { change: 'changed', path: 'tracked.txt' }, { change: 'added', path: '새 폴더/a b.txt' },
  ]);
  assert.deepEqual(found.stagedOnly, ['tracked.txt']);
  assert.equal(git(repo, 'show', `${found.tree}:tracked.txt`), 'in the worktree\n');
  assert.equal(fs.statSync(index).mtimeMs, mtimeMs, 'the index was not written');
  assert.deepEqual([fs.readFileSync(index), git(repo, 'status', '--porcelain', '-uall')], before);
  assert.deepEqual(temporary(), left);

  // Only the index differs: what is staged is in no commit and no file.
  git(repo, 'reset', '-q', '--hard');
  git(repo, 'clean', '-fdxq');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'staged\n');
  git(repo, 'add', 'tracked.txt');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base text\n');
  const { files, stagedOnly } = (await readChanges(repo, base))!;
  assert.deepEqual([files, stagedOnly], [[], ['tracked.txt']]);
  await assert.rejects(matchIndex(repo, base, base), /tracked\.txt/);
  assert.equal(git(repo, 'show', ':tracked.txt'), 'staged\n');

  // Taken out of the index only, or staged as the file is now: nothing would be lost.
  git(repo, 'reset', '-q', '--hard');
  git(repo, 'rm', '-q', '--cached', 'tracked.txt');
  assert.equal(await readChanges(repo, base), null);
  git(repo, 'reset', '-q', '--hard');
  fs.writeFileSync(path.join(repo, '한글 이름.txt'), 'staged\n');
  git(repo, 'add', '-A');
  assert.deepEqual((await readChanges(repo, base))!.stagedOnly, []);
  fs.rmSync(path.join(repo, '한글 이름.txt'));
  assert.deepEqual((await readChanges(repo, base))!.stagedOnly, ['한글 이름.txt']);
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
