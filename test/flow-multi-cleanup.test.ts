// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FlowError } from '../src/flow/errors.js';
import type { FlowRun } from '../src/flow/types.js';
import { WORKTREE_IN_USE, createTaskWorktree, makeFlowFolder, runLocation, taskLocation, tasksFolder } from '../src/flow/worktree.js';
import { deferred, rejectsWith } from './helpers/flow-engine-fixture.js';
import { commitFile, git, makeRepo, restartMulti, setupMulti, type MultiFixture, type MultiOptions } from './helpers/flow-multi-fixture.js';

const inUse = () => { throw new FlowError('conflict', WORKTREE_IN_USE); };
const forRepo = (repoId: string) => (_repo: string, _run: string, owned: { repoId: string }) => owned.repoId === repoId;
const states = (run: FlowRun) => run.repos!.map(({ state }) => state);
const folderOf = (runId: string, repoId: string) => runLocation(runId, repoId).worktree;
const conflict = (fx: MultiFixture, runId: string, repoId?: string) => rejectsWith(fx.engine.cleanup(runId, repoId), 'conflict');

/** A finished run with one commit in every repository but the last */
async function finished(t: TestContext, opts: MultiOptions = {}) {
  const fx = setupMulti(t, opts);
  const { id } = await fx.start();
  await fx.pauseOf(id, 'chat');
  await fx.engine.cancel(id);
  const tips = Object.fromEntries(fx.repoIds.map((repoId, at) => [repoId, at < fx.repoIds.length - 1
    ? commitFile(folderOf(id, repoId), 'work.txt', `${repoId}\n`) : fx.repo(id, repoId).baseCommit!]));
  return { fx, id, tips };
}

// As parallel tasks leave their worktrees behind, with the identities the engine saves for them.
async function addTask(fx: MultiFixture, runId: string, repoId: string, taskId: string): Promise<string> {
  const ids = { ...fx.get(runId).folderIds };
  const { worktree } = taskLocation(runId, taskId, repoId);
  for (const folder of [tasksFolder(runId), tasksFolder(runId, repoId), worktree]) ids[folder] = makeFlowFolder(folder, ids[folder]);
  await createTaskWorktree(fx.paths[repoId], runId, taskId, fx.look(runId, repoId).head!, {
    repoId, folderId: ids[worktree], onRemade: (folderId) => { ids[worktree] = folderId; },
  });
  fx.store.update(runId, (r) => { r.folderIds = ids; });
  return worktree;
}

function assertCleaned(fx: MultiFixture, runId: string, repoId: string, lastCommit?: string): void {
  const { folder, registered, branches } = fx.look(runId, repoId);
  assert.deepEqual({ folder, registered, branches }, { folder: false, registered: false, branches: [] }, repoId);
  const repo = fx.repo(runId, repoId);
  assert.deepEqual([repo.state, repo.worktree, repo.branch, repo.lastCommit], ['cleaned', undefined, undefined, lastCommit], repoId);
}

function assertAllGone(fx: MultiFixture, runId: string, tips: Record<string, string>): void {
  for (const repoId of fx.repoIds) assertCleaned(fx, runId, repoId, tips[repoId]);
  assert.deepEqual([runLocation(runId).worktree, tasksFolder(runId)].map((folder) => fs.existsSync(folder)), [false, false]);
  const run = fx.get(runId);
  assert.deepEqual([run.worktree, run.branch, run.folderIds, run.leftovers, run.lastCommit], [undefined, undefined, undefined, undefined, undefined]);
}

async function holding(cwd: string, work: () => Promise<void>): Promise<void> {
  const holder = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'],
    { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  try {
    // Windows opens the folder handle while the child starts up, after the spawn event.
    await once(holder.stdout!, 'data');
    await work();
  } finally {
    holder.kill();
    await once(holder, 'exit');
  }
}

describe('cleaning up a run over several repositories', { concurrency: 4 }, () => {
  test('cleaning one repository leaves the other whole, and the last one takes the folders around them', async (t) => {
    const { fx, id, tips } = await finished(t);
    await addTask(fx, id, 'backend', 'T1');
    const kept = await addTask(fx, id, 'frontend', 'T1');
    const before = { look: fx.look(id, 'frontend'), repo: fx.repo(id, 'frontend') };

    await fx.engine.cleanup(id, 'backend');
    assertCleaned(fx, id, 'backend', tips.backend);
    assert.deepEqual({ look: fx.look(id, 'frontend'), repo: fx.repo(id, 'frontend') }, before);
    assert.equal(git(kept, 'branch', '--show-current'), `flow/${id}-T1`);
    assert.equal(fs.existsSync(tasksFolder(id, 'backend')), false);
    const run = fx.get(id);
    assert.deepEqual([run.worktree, run.branch, run.leftovers], [runLocation(id).worktree, `flow/${id}`, undefined]);
    assert.deepEqual(Object.keys(run.folderIds!).sort(),
      [runLocation(id).worktree, folderOf(id, 'frontend'), tasksFolder(id), tasksFolder(id, 'frontend'), kept].sort());

    const calls = fx.calls.length;
    await fx.engine.cleanup(id, 'backend');
    assert.equal(fx.calls.length, calls, 'a cleaned repository is left alone');

    await fx.engine.cleanup(id, 'frontend');
    assertAllGone(fx, id, tips);
    const done = fx.get(id);
    await fx.engine.cleanup(id);
    await fx.engine.cleanup(id, 'frontend');
    assert.deepEqual(fx.get(id), done, 'nothing is left to do');
  });

  test('an unchanged repository stays when the run ends, and all go at once', async (t) => {
    const { fx, id, tips } = await finished(t);
    assert.deepEqual(fx.repoIds.map((repoId) => fx.look(id, repoId).registered), [true, true]);
    assert.deepEqual(states(fx.get(id)), ['ready', 'ready']);
    await fx.engine.cleanup(id);
    assertAllGone(fx, id, tips);
  });

  test('a repository that fails does not keep the others, and the next cleanup only takes what is left', async (t) => {
    const { fx, id, tips } = await finished(t, { repoIds: ['backend', 'frontend', 'portal'] });
    fx.at('before', 'removeRunWorktree', inUse, forRepo('backend'));
    fx.at('before', 'removeRunWorktree', () => { throw new Error('odd failure'); }, forRepo('portal'));
    const { message } = await conflict(fx, id);
    assert.deepEqual(states(fx.get(id)), ['ready', 'cleaned', 'ready']);
    assertCleaned(fx, id, 'frontend', tips.frontend);
    assert.ok(message.includes(`backend: ${WORKTREE_IN_USE} (남은 폴더: ${folderOf(id, 'backend')})`), message);
    assert.match(message, /portal: odd failure/);
    assert.doesNotMatch(message, /frontend/);
    assert.deepEqual(fx.get(id).leftovers, [
      { repoId: 'backend', folders: [folderOf(id, 'backend')], reason: WORKTREE_IN_USE },
      { repoId: 'portal', folders: [folderOf(id, 'portal')], reason: 'odd failure' },
    ]);
    assert.equal(fx.look(id, 'backend').head, tips.backend);
    assert.equal(fx.calls.some(({ op }) => op === 'removeRunFolders'), false);

    // The commit saved by the first attempt is kept, whatever the branch does afterwards.
    commitFile(folderOf(id, 'backend'), 'late.txt', 'late\n');
    const from = fx.calls.length;
    await fx.engine.cleanup(id);
    assert.deepEqual(fx.calls.slice(from).filter(({ op }) => op === 'removeRunWorktree').map(({ args }) => (args[2] as { repoId: string }).repoId), ['backend', 'portal']);
    assertAllGone(fx, id, tips);
  });

  test('folders held by a process stay with their paths in the error until they are free', {
    skip: process.platform !== 'win32' && 'only Windows refuses to delete a process working directory',
  }, async (t) => {
    const { fx, id, tips } = await finished(t);
    await holding(folderOf(id, 'backend'), async () => {
      const { message } = await conflict(fx, id);
      assert.ok(message.includes(folderOf(id, 'backend')), message);
      assert.deepEqual(states(fx.get(id)), ['ready', 'cleaned']);
      assert.equal(fx.repo(id, 'backend').lastCommit, tips.backend);
    });
    const root = runLocation(id).worktree;
    await holding(root, async () => {
      const { message } = await conflict(fx, id, 'backend');
      assert.ok(message.includes(`실행 폴더: ${WORKTREE_IN_USE} (남은 폴더: ${root})`), message);
      const run = fx.get(id);
      assertCleaned(fx, id, 'backend', tips.backend);
      assert.deepEqual([run.worktree, run.branch], [root, `flow/${id}`]);
      assert.deepEqual(run.leftovers, [{ folders: [root], reason: WORKTREE_IN_USE }]);
    });
    // Neither the sources nor Git are needed for the folders that are left.
    for (const repo of Object.values(fx.paths)) fs.renameSync(repo, `${repo}-away`);
    const from = fx.calls.length;
    await fx.engine.cleanup(id);
    assert.deepEqual([...new Set(fx.calls.slice(from).map(({ op }) => op))].filter((op) => op !== 'runLocation' && op !== 'tasksFolder'), ['removeRunFolders']);
    for (const repo of Object.values(fx.paths)) fs.renameSync(`${repo}-away`, repo);
    assertAllGone(fx, id, tips);
  });

  test('a run folder that is not the one the hub made stays until it is moved away', async (t) => {
    const { fx, id, tips } = await finished(t);
    const root = runLocation(id).worktree;
    fx.at('before', 'removeRunFolders', () => {
      fs.renameSync(root, path.join(fx.root, 'moved'));
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root, 'theirs.txt'), 'theirs\n');
    });
    const { message } = await conflict(fx, id);
    assert.equal(message.split(root).length, 2, `the path is named once: ${message}`);
    assert.deepEqual(states(fx.get(id)), ['cleaned', 'cleaned']);
    assert.equal(fs.readFileSync(path.join(root, 'theirs.txt'), 'utf8'), 'theirs\n');
    await conflict(fx, id);
    fs.renameSync(root, path.join(fx.root, 'theirs'));
    await fx.engine.cleanup(id);
    assertAllGone(fx, id, tips);
  });

  const swaps: Array<{ name: string; reason: RegExp; swap: (fx: MultiFixture, folder: string, away: string) => void }> = [
    {
      name: 'a copy still linked to Git', reason: /이 실행이 만든 폴더인지 확인하지 못함/,
      swap: (_fx, folder, away) => { fs.renameSync(folder, away); fs.cpSync(away, folder, { recursive: true }); },
    },
    {
      name: 'an empty folder', reason: /이 실행이 만든 폴더인지 확인하지 못함/,
      swap: (_fx, folder, away) => { fs.renameSync(folder, away); fs.mkdirSync(folder); },
    },
    {
      name: 'a worktree of another repository', reason: /다른 저장소에 연결됨/,
      swap: (fx, folder) => {
        const other = path.join(fx.root, 'linked');
        git(fx.paths.frontend, 'worktree', 'add', '-q', '--detach', other);
        fs.copyFileSync(path.join(other, '.git'), path.join(folder, '.git'));
      },
    },
    { name: 'a worktree on another branch', reason: /다른 브랜치를 쓰고 있음/, swap: (_fx, folder) => { git(folder, 'checkout', '-q', '-b', 'elsewhere'); } },
    { name: 'a worktree on no branch', reason: /브랜치에 붙어 있지 않음/, swap: (_fx, folder) => { git(folder, 'checkout', '-q', '--detach'); } },
  ];
  for (const { name, reason, swap } of swaps) {
    test(`${name} is not removed and no last commit is saved, until the folder is moved away`, async (t) => {
      const { fx, id, tips } = await finished(t);
      const folder = folderOf(id, 'backend');
      swap(fx, folder, path.join(fx.root, 'away'));
      const { message } = await conflict(fx, id);
      assert.match(message, reason);
      assert.equal(message.split(folder).length, 2, `the path is named once: ${message}`);
      assert.equal(fs.existsSync(folder), true);
      assert.deepEqual(fx.look(id, 'backend').branches, [`flow/${id}`]);
      assert.deepEqual([fx.repo(id, 'backend').state, fx.repo(id, 'backend').lastCommit], ['ready', undefined]);
      assertCleaned(fx, id, 'frontend', tips.frontend);

      // Something new on the branch meanwhile: the commit to remember is the one it has when the removal begins.
      const next = git(fx.paths.backend, 'commit-tree', '-p', tips.backend, '-m', 'late', `${tips.backend}^{tree}`);
      git(fx.paths.backend, 'update-ref', `refs/heads/flow/${id}`, next);
      fs.renameSync(folder, path.join(fx.root, 'put-aside'));
      await fx.engine.cleanup(id);
      assertAllGone(fx, id, { ...tips, backend: next });
      assert.equal(fs.existsSync(path.join(fx.root, 'put-aside')), true);
    });
  }

  test('a worktree that lost its link to Git goes, with the tip of its branch as the last commit', async (t) => {
    const { fx, id, tips } = await finished(t);
    fs.rmSync(path.join(folderOf(id, 'backend'), '.git'));
    await fx.engine.cleanup(id);
    assertAllGone(fx, id, tips);
  });

  test('a repository whose branch is gone too is cleaned without a last commit', async (t) => {
    const { fx, id, tips } = await finished(t);
    fs.rmSync(folderOf(id, 'backend'), { recursive: true });
    git(fx.paths.backend, 'worktree', 'prune');
    git(fx.paths.backend, 'branch', '-D', `flow/${id}`);
    await fx.engine.cleanup(id);
    assertCleaned(fx, id, 'backend');
    assertAllGone(fx, id, { frontend: tips.frontend });
  });

  test('another repository at the source path is not touched, and its commits are not saved', async (t) => {
    const { fx, id, tips } = await finished(t);
    const { backend } = fx.paths;
    fs.renameSync(path.join(backend, '.git'), path.join(fx.root, 'backend.git'));
    const other = makeRepo(path.join(fx.root, 'other'));
    git(other, 'branch', `flow/${id}`);
    fs.writeFileSync(path.join(backend, '.git'), `gitdir: ${path.join(other, '.git')}\n`);
    assert.match((await conflict(fx, id)).message, /backend: 원본 저장소가 바뀌어/);
    assert.equal(fx.repo(id, 'backend').lastCommit, undefined);
    assert.equal(git(other, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/'), `flow/${id}`);
    assertCleaned(fx, id, 'frontend', tips.frontend);

    fs.rmSync(path.join(backend, '.git'));
    fs.renameSync(backend, `${backend}-away`);
    assert.match((await conflict(fx, id, 'backend')).message, /저장소 경로를 확인할 수 없음: backend/);
    fs.renameSync(`${backend}-away`, backend);
    fs.renameSync(path.join(fx.root, 'backend.git'), path.join(backend, '.git'));
    await fx.engine.cleanup(id, 'backend');
    assertAllGone(fx, id, tips);
  });

  test('a repository that left the settings can still be cleaned up', async (t) => {
    const { fx, id, tips } = await finished(t);
    fx.setPolicy({ repos: [{ id: 'backend', path: fx.paths.backend }] });
    await fx.engine.cleanup(id);
    assertAllGone(fx, id, tips);
  });

  test('a cleanup is refused for a repository outside the run and while the run goes on', async (t) => {
    const fx = setupMulti(t);
    const { id } = await fx.start();
    await fx.pauseOf(id, 'chat');
    await rejectsWith(fx.engine.cleanup(id, 'backend'), 'conflict', /끝나지 않은 실행/);
    await fx.engine.cancel(id);
    await rejectsWith(fx.engine.cleanup(id, 'portal'), 'bad_request', /참여하지 않는 저장소: portal/);
    assert.deepEqual(states(fx.get(id)), ['ready', 'ready']);

    const single = await fx.start({ repoIds: ['backend'] });
    await fx.pauseOf(single.id, 'chat');
    await fx.engine.cancel(single.id);
    await rejectsWith(fx.engine.cleanup(single.id, 'frontend'), 'bad_request', /참여하지 않는 저장소: frontend/);
    await fx.engine.cleanup(single.id, 'backend');
    assert.deepEqual([fx.get(single.id).worktree, fx.get(single.id).lastCommit, fs.existsSync(single.worktree!)], [undefined, single.baseCommit, false]);
  });

  test('a start that did not complete and could not be undone is cleaned up, commits of others included', async (t) => {
    const fx = setupMulti(t);
    let theirs = '';
    fx.at('before', 'createRunWorktree', () => {
      theirs = commitFile(folderOf(fx.store.list()[0].id, 'backend'), 'theirs.txt', 'theirs\n');
      throw new Error('no space left');
    }, forRepo('frontend'));
    await rejectsWith(fx.start(), 'conflict', /no space left/);
    const [{ id, worktree, leftovers }] = fx.store.list();
    assert.deepEqual([worktree, leftovers?.length], [undefined, 1]);
    await fx.engine.cleanup(id);
    assertAllGone(fx, id, { backend: theirs });
  });

  /** A run whose start was cut by the death of its hub, closed by a person and seen by a new hub */
  async function cutStart(t: TestContext) {
    const fx = setupMulti(t);
    fx.atSave('before', (r) => r.repos!.every(({ state }) => state === 'ready'), fx.die);
    const { id, repos } = await fx.startAndDie();
    const next = restartMulti(t, fx);
    next.store.update(id, (r) => { r.finishedAt = r.updatedAt; r.status = 'aborted'; });
    return { next, id, tips: Object.fromEntries(repos!.map(({ repoId, baseCommit }) => [repoId, baseCommit!])) };
  }
  const removals = (fx: MultiFixture) => fx.calls.filter(({ op }) => op === 'removeRunWorktree').map(({ args }) => (args[2] as { repoId: string }).repoId);

  test('a recovery that begins during the cleanup of a start that was cut leaves the folders to it', async (t) => {
    const { next, id, tips } = await cutStart(t);
    const recovered = deferred();
    next.at('before', 'removeRunWorktree', async () => {
      await next.engine.recover();
      recovered.resolve();
    }, forRepo('backend'));
    await next.engine.cleanup(id);
    await recovered.promise;
    assert.deepEqual(removals(next), ['backend', 'frontend']);
    assertAllGone(next, id, tips);
  });

  test('a cleanup during the recovery of a start that was cut is refused', async (t) => {
    const { next, id } = await cutStart(t);
    let refused: Promise<Error> | undefined;
    next.at('before', 'removeRunWorktree', async () => { await (refused = conflict(next, id)); }, forRepo('backend'));
    await next.engine.recover();
    assert.match((await refused!).message, /worktree 생성 중/);
    assert.deepEqual(removals(next), ['backend', 'frontend']);
    // What the recovery takes apart has no last commit: no call had worked there.
    assertAllGone(next, id, {});
  });

  const deaths: Array<{ name: string; set: (fx: MultiFixture, id: string) => void }> = [
    { name: 'after the last commit was saved', set: (fx) => fx.atSave('after', (r) => r.repos![0].lastCommit !== undefined, fx.die) },
    { name: 'after a repository was removed and before its save', set: (fx) => fx.at('after', 'removeRunWorktree', fx.die) },
    {
      name: 'halfway through a folder',
      set: (fx, id) => fx.at('before', 'removeRunWorktree', () => {
        fs.rmSync(path.join(folderOf(id, 'backend'), '.git'));
        fx.die();
      }),
    },
    { name: 'between two repositories', set: (fx) => fx.atSave('after', (r) => r.repos![0].state === 'cleaned', fx.die) },
    { name: 'after the last repository was saved', set: (fx) => fx.atSave('after', (r) => states(r).every((state) => state === 'cleaned'), fx.die) },
    { name: 'after the run folder was removed and before its save', set: (fx) => fx.at('after', 'removeRunFolders', fx.die) },
  ];
  for (const { name, set } of deaths) {
    test(`a cleanup cut by the death of the hub ${name} is finished by the next one`, async (t) => {
      const { fx, id, tips } = await finished(t);
      const died = deferred();
      set({ ...fx, die: () => { fx.die(); died.resolve(); } }, id);
      const cleaning = fx.engine.cleanup(id).then(() => 'went on', () => died.promise);
      assert.equal(await Promise.race([died.promise, cleaning]), undefined);

      const next = restartMulti(t, fx);
      await next.engine.recover();
      await next.engine.cleanup(id);
      assertAllGone(next, id, tips);
    });
  }

  test('stop() waits for the repository being removed and leaves the others to the next engine', async (t) => {
    const { fx, id, tips } = await finished(t);
    let stop: Promise<void> | undefined;
    fx.at('before', 'removeRunWorktree', () => { stop = fx.engine.stop(); });
    await rejectsWith(fx.engine.cleanup(id), 'conflict', /멈춰 있음/);
    await stop;
    assert.deepEqual(states(fx.get(id)), ['cleaned', 'ready']);
    assert.equal(fx.look(id, 'frontend').registered, true);
    const next = restartMulti(t, fx);
    await next.engine.cleanup(id);
    assertAllGone(next, id, tips);
  });
});
