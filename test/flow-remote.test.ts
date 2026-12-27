// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { aheadOf, changeBase, mergeWork, nextUpstream, pushOf, runCommits } from '../src/flow/remote.js';
import { commitFile, git } from './helpers/flow-worktree-fixture.js';
import { setupRemote } from './helpers/flow-remote-fixture.js';

const subjects = (commits: Array<{ subject: string }>) => commits.map((c) => c.subject);

test('a clean merge keeps the commits of others out of the run, also after the push', async (t) => {
  const fx = await setupRemote(t);
  fx.teammate('team.txt');
  fx.merge();
  const repo = {
    repoId: 'be', baseCommit: fx.base, mergedUpstream: await nextUpstream(fx.wt, { baseCommit: fx.base }, fx.head(), fx.remote()),
  };
  assert.equal(repo.mergedUpstream, fx.remote());
  assert.deepEqual(subjects(await runCommits(fx.wt, repo, fx.head())), ['own work']);
  const { from, exclude, mixed } = await changeBase(fx.wt, repo);
  assert.deepEqual(fx.namesChanged(from), ['own.txt']);
  assert.deepEqual(exclude, [repo.mergedUpstream]);
  assert.equal(mixed, undefined);
  assert.equal((await pushOf(fx.wt, repo, fx.head(), { ok: true, commit: fx.remote() })).status, 'not_pushed');

  fx.push();
  assert.equal(await nextUpstream(fx.wt, { ...repo, pushed: fx.head() }, fx.head(), fx.remote()), repo.mergedUpstream);
  assert.deepEqual(await pushOf(fx.wt, repo, fx.head(), { ok: true, commit: fx.remote() }), {
    repoId: 'be', status: 'pushed', head: fx.head(), remote: fx.remote(),
  });
});

test('without a merged remote the base of the run stays the base', async (t) => {
  const fx = await setupRemote(t);
  assert.equal(await nextUpstream(fx.wt, { baseCommit: fx.base }, fx.head(), fx.remote()), undefined);
  fx.teammate('team.txt');
  git(fx.wt, 'fetch', '-q', 'origin');
  assert.equal(await nextUpstream(fx.wt, { baseCommit: fx.base }, fx.head(), fx.remote()), undefined);
  assert.deepEqual(await changeBase(fx.wt, { baseCommit: fx.base }), { from: fx.base, exclude: [] });
});

test('the merged remote is found when the remote went on, and never goes back', async (t) => {
  const fx = await setupRemote(t);
  const first = fx.teammate('one.txt');
  fx.merge();
  const second = fx.teammate('two.txt');
  git(fx.wt, 'fetch', '-q', 'origin');
  assert.equal(await nextUpstream(fx.wt, { baseCommit: fx.base }, fx.head(), second), first);
  fx.merge();
  assert.equal(await nextUpstream(fx.wt, { baseCommit: fx.base, mergedUpstream: first }, fx.head(), second), second);
  assert.equal(await nextUpstream(fx.wt, { baseCommit: fx.base, mergedUpstream: second }, fx.head(), first), second);
});

test('a repository with only a merge commit has nothing to push', async (t) => {
  const fx = await setupRemote(t, { own: false });
  fx.teammate('team.txt');
  fx.merge();
  const repo = { repoId: 'be', baseCommit: fx.base, mergedUpstream: fx.remote() };
  assert.deepEqual(await pushOf(fx.wt, repo, fx.head(), { ok: false, error: 'offline' }), {
    repoId: 'be', status: 'none', head: fx.head(), remote: null,
  });
});

test('a clean merge after the push still counts as pushed', async (t) => {
  const fx = await setupRemote(t);
  fx.push();
  const pushed = fx.head();
  fx.teammate('team.txt');
  fx.merge();
  const repo = { repoId: 'be', baseCommit: fx.base, pushed };
  const mergedUpstream = await nextUpstream(fx.wt, repo, fx.head(), fx.remote());
  assert.equal(mergedUpstream, undefined, 'the remote holds the work of the run, so comparing with it would hide that work');
  const remote = { ok: true as const, commit: fx.remote() };
  assert.equal((await pushOf(fx.wt, repo, fx.head(), remote)).status, 'pushed');
  assert.equal((await pushOf(fx.wt, { ...repo, pushed: undefined }, fx.head(), remote)).status, 'not_pushed');

  fx.commit('own.txt', 'more\n', 'more own work');
  assert.equal((await pushOf(fx.wt, repo, fx.head(), remote)).status, 'not_pushed');
});

test('a conflict solved after the push does not', async (t) => {
  const fx = await setupRemote(t);
  fx.push();
  const repo = { repoId: 'be', baseCommit: fx.base, pushed: fx.head() };
  const status = async () => (await pushOf(fx.wt, repo, fx.head(), { ok: true, commit: fx.remote() })).status;
  fx.teammate('team.txt');
  fx.merge(() => fs.writeFileSync(path.join(fx.wt, 'shared.txt'), 'slipped in\n'));
  assert.equal(await status(), 'not_pushed', 'nor does a merge that holds an edit of its own');

  git(fx.wt, 'reset', '-q', '--hard', repo.pushed);
  fx.teammate('own.txt', 'team\n');
  fx.commit('own.txt', 'again\n', 'again');
  fx.merge(() => fs.writeFileSync(path.join(fx.wt, 'own.txt'), 'both\n'));
  assert.equal(await status(), 'not_pushed');
});

test('work that was dropped from the remote no longer counts as pushed', async (t) => {
  const fx = await setupRemote(t);
  const pushed = fx.head();
  fx.teammate('team.txt');
  fx.merge();
  const repo = { repoId: 'be', baseCommit: fx.base, pushed };
  assert.equal((await pushOf(fx.wt, repo, fx.head(), { ok: true, commit: fx.remote() })).status, 'not_pushed');
});

test('commits left unpushed before the run are kept out of its changes', async (t) => {
  const fx = await setupRemote(t, { before: (source) => { commitFile(source, 'early.txt', 'early\n', 'early'); } });
  fx.teammate('team.txt');
  fx.merge();
  const repo = { baseCommit: fx.base, mergedUpstream: fx.remote() };
  const { from, mixed } = await changeBase(fx.wt, repo);
  assert.equal(git(fx.wt, 'cat-file', '-t', from).trim(), 'tree');
  assert.equal(mixed, undefined);
  assert.deepEqual(fx.namesChanged(from), ['own.txt']);
  assert.deepEqual(subjects(await runCommits(fx.wt, repo, fx.head())), ['own work']);
  assert.deepEqual(subjects(await aheadOf(fx.wt, fx.base, [fx.remote()])), ['early']);
});

test('commits that clash with the merged main fall back to it and say so', async (t) => {
  const fx = await setupRemote(t, { before: (source) => { commitFile(source, 'shared.txt', 'early\n', 'early'); } });
  fx.teammate('shared.txt', 'team\n');
  fx.merge(() => fs.writeFileSync(path.join(fx.wt, 'shared.txt'), 'both\n'));
  const mergedUpstream = fx.remote();
  assert.deepEqual(await changeBase(fx.wt, { baseCommit: fx.base, mergedUpstream }), {
    from: mergedUpstream, exclude: [mergedUpstream], mixed: true,
  });
});

test('a solved conflict is found, a clean merge is not', async (t) => {
  const fx = await setupRemote(t);
  const start = fx.head();
  fx.teammate('team.txt');
  const clean = fx.merge();
  assert.deepEqual(await mergeWork(fx.wt, start, clean, fx.remote()), { conflicts: 0, merged: true, edits: [] });

  fx.teammate('own.txt', 'team\n');
  const solved = fx.merge(() => fs.writeFileSync(path.join(fx.wt, 'own.txt'), 'both\n'));
  const work = await mergeWork(fx.wt, start, solved, fx.remote());
  assert.equal(work.conflicts, 1);
  assert.equal(work.merged, true);
  assert.deepEqual(work.edits.map(({ hash, subject, merge }) => ({ hash, subject, merge })), [
    { hash: solved, subject: 'merge the remote', merge: true },
  ]);
  assert.match(work.edits[0].diff, /^\+both$/m);
});

test('an edit slipped into a clean merge is found', async (t) => {
  const fx = await setupRemote(t);
  const start = fx.head();
  fx.teammate('team.txt');
  const merge = fx.merge(() => fs.writeFileSync(path.join(fx.wt, 'shared.txt'), 'slipped in\n'));
  const { conflicts, edits } = await mergeWork(fx.wt, start, merge, fx.remote());
  assert.equal(conflicts, 0);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].merge, true);
  assert.match(edits[0].diff, /^\+slipped in$/m);
});

test('new commits beside the merge are edits, and merging nothing is no merge', async (t) => {
  const fx = await setupRemote(t);
  const start = fx.head();
  assert.deepEqual(await mergeWork(fx.wt, start, start, undefined), { conflicts: 0, merged: false, edits: [] });
  const fix = fx.commit('own.txt', 'fixed\n', 'fix a test');
  const { merged, edits } = await mergeWork(fx.wt, start, fix, undefined);
  assert.equal(merged, false);
  assert.deepEqual(edits.map(({ hash, subject, merge }) => ({ hash, subject, merge })), [{ hash: fix, subject: 'fix a test', merge: false }]);
  assert.match(edits[0].diff, /^\+fixed$/m);
});

test('a fast-forward to the remote counts as merged', async (t) => {
  const fx = await setupRemote(t, { own: false });
  const start = fx.head();
  fx.teammate('team.txt');
  git(fx.wt, 'pull', '-q', '--ff-only', 'origin', 'main');
  assert.deepEqual(await mergeWork(fx.wt, start, fx.head(), fx.remote()), { conflicts: 0, merged: true, edits: [] });
});
