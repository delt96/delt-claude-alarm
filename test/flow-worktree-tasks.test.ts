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
  WORKTREE_IN_USE, abortLeftoverMerge, createTaskWorktree, diffRange, headOf, isAncestor, keepTaskBranch, mergeCommitOf, mergeOfOthers, mergeTask,
  removeRunWorktree, removeTaskWorktree, taskLocation,
} from '../src/flow/worktree.js';
import { FLOW_DIR } from '../src/shared/constants.js';
import { commitFile, fixture, git, taskFixture, unreadableConfig } from './helpers/flow-worktree-fixture.js';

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
  assert.throws(() => git(worktree, 'merge', '--no-ff', '--no-edit', '-m', 'Merge T1: 제목', task.branch));
  assert.match(git(worktree, 'status', '--porcelain'), /same\.txt/);
  assert.equal(await mergeOfOthers(worktree), false);
  assert.equal(await abortLeftoverMerge(worktree), true);
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  assert.equal(await abortLeftoverMerge(worktree), false);
});

test('a merge that someone else is making is neither undone nor merged into', async (t) => {
  const { repo, runId, worktree, base } = await taskFixture(t);
  const task = await createTaskWorktree(repo, runId, 'T1', base);
  commitFile(task.worktree, 'same.txt', 'from task\n', 'task');
  commitFile(worktree, 'same.txt', 'from run\n', 'run');
  assert.equal(await mergeOfOthers(worktree), false);
  assert.throws(() => git(worktree, 'merge', '--no-ff', '--no-edit', task.branch));
  fs.writeFileSync(path.join(worktree, 'same.txt'), 'solved by hand\n');
  assert.equal(await mergeOfOthers(worktree), true);
  await assert.rejects(abortLeftoverMerge(worktree), /직접 하던 합치기/);
  await assert.rejects(mergeTask(worktree, task.branch, 'Merge T1: 제목'), /직접 하던 합치기/);
  assert.equal(fs.readFileSync(path.join(worktree, 'same.txt'), 'utf8'), 'solved by hand\n');
  assert.ok(git(worktree, 'rev-parse', '--verify', 'MERGE_HEAD'));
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
