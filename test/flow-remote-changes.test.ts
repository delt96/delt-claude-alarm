// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readRemote, readTarget, remoteChanges, revivedCommits } from '../src/flow/remote.js';
import { commitFile, git } from './helpers/flow-worktree-fixture.js';
import { refusingServer, setupRemote } from './helpers/flow-remote-fixture.js';

const subjects = (commits: Array<{ subject: string }>) => commits.map(({ subject }) => subject);

test('commits from before the run that went up are told, unless they were approved or there before', async (t) => {
  const fx = await setupRemote(t, { own: false, before: (source) => { commitFile(source, 'mine.txt', 'mine\n', 'not pushed yet'); } });
  const before = fx.remote();
  const at = { start: fx.head(), head: fx.head(), own: [], approved: [] };
  assert.deepEqual((await remoteChanges(fx.wt, { ...at, before, now: before })).unapproved, []);
  fx.push();
  const now = fx.remote();
  assert.deepEqual((await remoteChanges(fx.wt, { ...at, before, now })).unapproved, [{ hash: fx.head(), subject: 'not pushed yet' }]);
  assert.deepEqual((await remoteChanges(fx.wt, { ...at, approved: [fx.head()], before, now })).unapproved, []);
  assert.deepEqual((await remoteChanges(fx.wt, { ...at, before: now, now })).unapproved, []);
  // Nobody knows whether they were there before.
  assert.deepEqual((await remoteChanges(fx.wt, { ...at, now })).unapproved, []);
});

test('commits of others that were merged are not told as going up without an approval', async (t) => {
  const fx = await setupRemote(t);
  const before = fx.remote();
  const start = fx.head();
  fx.teammate('team.txt');
  fx.merge();
  assert.deepEqual(await remoteChanges(fx.wt, { start, head: fx.head(), own: [], approved: [], before, held: before, now: fx.remote() }), { unapproved: [], lost: [] });
});

test('commits that the remote had and has no more are lost', async (t) => {
  const fx = await setupRemote(t);
  const at = { start: fx.head(), head: fx.head(), own: [], approved: [fx.head()], before: fx.remote() };
  const theirs = fx.teammate('team.txt');
  assert.equal((await readRemote(fx.wt, fx.target)).ok, true);
  assert.deepEqual((await remoteChanges(fx.wt, { ...at, held: at.before, now: theirs })).lost, []);
  git(fx.wt, 'push', '-q', '--force', 'origin', 'HEAD:refs/heads/main');
  assert.deepEqual((await remoteChanges(fx.wt, { ...at, held: theirs, now: fx.remote() })).lost, [{ hash: theirs, subject: 'team: team.txt' }]);
  assert.deepEqual((await remoteChanges(fx.wt, { ...at, held: theirs })).lost, []);
});

test('the commits that would come back are told from where the remote once was, as far as that is still known', async (t) => {
  const fx = await setupRemote(t);
  const [base, once] = [fx.base, fx.commit('more.txt', 'more\n', 'more work')];
  fx.commit('last.txt', 'last\n', 'last work');
  const revived = async (there: string[], former: string[]) => subjects(await revivedCommits(fx.wt, fx.head(), there, former));
  assert.deepEqual(await revived([base], [base, once, 'f'.repeat(40)]), ['own work', 'more work']);
  assert.deepEqual([await revived([base], [base]), await revived([once], [once]), await revived([fx.head()], [once])], [[], [], []]);
});

test('what a step has made after the approval is told apart from what it took over', async (t) => {
  const fx = await setupRemote(t);
  const start = fx.head();
  const before = fx.teammate('team.txt');
  assert.equal((await readRemote(fx.wt, fx.target)).ok, true);
  const made = async () => (await remoteChanges(fx.wt, { start, head: fx.head(), own: [], approved: [start], approval: true, before, now: before })).made!;
  assert.deepEqual(await made(), { commits: [], conflicts: 0, edited: false });
  fx.merge();
  assert.deepEqual(await made(), { commits: [], conflicts: 0, edited: false });
  fx.commit('more.txt', 'more\n', 'more work');
  assert.deepEqual([subjects((await made()).commits), (await made()).edited], [['more work'], false]);

  fx.teammate('later.txt');
  const merge = fx.merge(() => { fs.writeFileSync(path.join(fx.wt, 'own.txt'), 'written anew\n'); });
  const found = await made();
  assert.deepEqual([found.commits.map(({ hash }) => hash).includes(merge), subjects(found.commits), found.conflicts, found.edited],
    [true, ['more work', 'merge the remote'], 0, true]);
});

test('a conflict that was solved is made by the step, and no edit beside the merge', async (t) => {
  const fx = await setupRemote(t);
  const start = fx.head();
  const before = fx.teammate('own.txt', 'theirs\n');
  fx.merge(() => { fs.writeFileSync(path.join(fx.wt, 'own.txt'), 'both\n'); });
  const { made } = await remoteChanges(fx.wt, { start, head: fx.head(), own: [], approved: [start], approval: true, before, now: before });
  assert.deepEqual([subjects(made!.commits), made!.conflicts, made!.edited], [['merge the remote'], 1, false]);
});

test('no login of a URL is in the reason why a remote could not be read', async (t) => {
  const fx = await setupRemote(t);
  const { host } = await refusingServer(t);
  git(fx.source, 'config', 'credential.helper', '');
  for (const login of ['ghp_secret0', 'someone:ghp_secret0', 'some%40one:ghp_secret0', 'a@b:ghp_secret0']) {
    const read = await readRemote(fx.wt, { remote: `http://${login}@${host}/x.git`, branch: 'main' }, { tries: 1 });
    assert.ok(!read.ok);
    assert.doesNotMatch(read.error, /ghp_secret0|one@|some%40|a@b/, login);
    assert.ok(read.error.includes(host), read.error);
  }
  // An @ in a folder is no login.
  const folder = await readRemote(fx.wt, { remote: `file:///${fx.dir.replaceAll('\\', '/').replace(/^\//, '')}/a@b/x.git`, branch: 'main' }, { tries: 1 });
  assert.ok(!folder.ok && folder.error.includes('/a@b/x.git'), JSON.stringify(folder));
});

test('an upstream that is a URL and no named remote is refused without showing it', async (t) => {
  const fx = await setupRemote(t);
  const url = 'https://ghp_secret0@example.invalid/x.git';
  git(fx.source, 'config', 'branch.main.remote', url);
  await assert.rejects(readTarget(fx.source), (error: Error) => {
    assert.match(error.message, /브랜치 main.*git remote/);
    assert.doesNotMatch(error.message, /ghp_secret0|example/);
    return true;
  });
  git(fx.source, 'config', 'branch.main.remote', path.join(fx.dir, 'remote.git'));
  await assert.rejects(readTarget(fx.source), /git remote/);
});
