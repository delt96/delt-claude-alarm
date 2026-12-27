// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FlowError } from '../src/flow/errors.js';
import { EXECUTORS, type StepContext } from '../src/flow/steps.js';
import type { FlowDefinition, FlowRun, StepNode } from '../src/flow/types.js';
import { WORKTREE_IN_USE, folderIdOf, repositoryKey, runLocation, tasksFolder } from '../src/flow/worktree.js';
import { FLOW_DIR } from '../src/shared/constants.js';
import { deferred, emptyStep, linearDef, rejectsWith, seedRun, settle } from './helpers/flow-engine-fixture.js';
import { commitFile, git, makeRepo, restartMulti, setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const BOTH = ['backend', 'frontend'];

const runFiles = (fx: MultiFixture) => (fs.existsSync(fx.runsDir) ? fs.readdirSync(fx.runsDir) : []);
const flowBranches = (repo: string) => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/');
const readyIn = (run: FlowRun) => run.repos!.filter(({ state }) => state === 'ready').length;

function assertNothingMade(fx: MultiFixture): void {
  assert.deepEqual(runFiles(fx), []);
  for (const repo of Object.values(fx.paths)) if (fs.existsSync(path.join(repo, '.git'))) assert.equal(flowBranches(repo), '');
  assert.equal(fx.calls.some(({ op }) => op === 'makeFlowFolder' || op === 'createRunWorktree'), false);
}

function assertGone(fx: MultiFixture, runId: string, repoIds = fx.repoIds): void {
  for (const repoId of repoIds) {
    const { folder, registered, branches } = fx.look(runId, repoId);
    assert.deepEqual({ folder, registered, branches }, { folder: false, registered: false, branches: [] }, repoId);
  }
}

function assertTakenApart(fx: MultiFixture, runId: string): void {
  assertGone(fx, runId);
  assert.equal(fs.existsSync(runLocation(runId).worktree), false);
  const run = fx.get(runId);
  assert.deepEqual(run.repos!.map(({ state, worktree, branch }) => [state, worktree, branch]), run.repos!.map(() => ['cleaned', undefined, undefined]));
  assert.deepEqual([run.worktree, run.branch, run.folderIds, run.leftovers], [undefined, undefined, undefined, undefined]);
}

const loopDef = linearDef('late-loop', [
  { id: 'chat', kind: 'chat', roles: [{ ...CLAUDE_M }] },
  { id: 'loop', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'loop', loop: { goal: { text: '끝까지' }, judge: [{ ...CLAUDE_M }] } } },
  { id: 'write', kind: 'write', roles: [{ ...CLAUDE_M }] },
  { id: 'report', kind: 'report' },
]);

const implementDef: FlowDefinition = linearDef('implement-only', [
  { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }] }, { id: 'report', kind: 'report' },
]);

async function stopped(fx: MultiFixture, runId: string): Promise<string> {
  await fx.pauseOf(runId, 'failure');
  const pause = fx.pause(runId);
  assert.ok(pause.kind === 'failure' && pause.permission);
  return pause.error;
}

// Every test has its own repositories and run ids, and most of the time goes into waiting for Git.
describe('starting over several repositories', { concurrency: 4 }, () => {
  test('a start over two repositories makes one worktree each and saves them one by one, the last with the complete start', async (t) => {
    const fx = setupMulti(t);
    const saves: FlowRun[] = [];
    fx.engine.on('run', (run: FlowRun) => saves.push(run));
    const run = await fx.start();

    const root = path.join(FLOW_DIR, 'worktrees', run.id);
    assert.equal(run.worktree, root);
    assert.equal(run.branch, `flow/${run.id}`);
    assert.deepEqual([run.baseCommit, run.lastCommit, run.repoGroupName, run.leftovers], [undefined, undefined, undefined, undefined]);
    assert.deepEqual([run.repoId, run.repoKey, run.repoPath], [run.repos![0].repoId, run.repos![0].repoKey, run.repos![0].repoPath]);
    for (const [at, repoId] of BOTH.entries()) {
      const base = git(fx.paths[repoId], 'rev-parse', 'HEAD');
      const worktree = path.join(root, repoId);
      const { repoKey, repoPath, ...repo } = run.repos![at];
      assert.deepEqual(repo, { repoId, state: 'ready', worktree, branch: `flow/${run.id}`, baseCommit: base, confirmedHead: base });
      assert.equal(repoPath, fs.realpathSync.native(fx.paths[repoId]));
      assert.equal(repoKey, repositoryKey(repoPath));
      const { registered, branches, head, commits, status } = fx.look(run.id, repoId);
      assert.deepEqual({ registered, branches, head, commits, status }, { registered: true, branches: [`flow/${run.id}`], head: base, commits: [], status: [] });
      assert.equal(git(worktree, 'branch', '--show-current'), `flow/${run.id}`);
    }
    assert.deepEqual(run.folderIds, Object.fromEntries([root, ...BOTH.map((id) => path.join(root, id))].map((folder) => [folder, folderIdOf(folder)])));

    assert.deepEqual([saves[0].repos!.map(({ state }) => state), saves[0].branch], [['planned', 'planned'], run.branch]);
    assert.ok(saves[0].repos!.every(({ worktree, branch, baseCommit, confirmedHead }) => worktree && branch && baseCommit && !confirmedHead));
    assert.ok(saves.every((saved) => (saved.worktree !== undefined) === (readyIn(saved) === 2)), 'the worktree path comes with the last ready');
    assert.ok(saves.some((saved) => readyIn(saved) === 1));
    await fx.pauseOf(run.id, 'chat');
  });

  test('a list of one repository starts the same run as naming it', async (t) => {
    const fx = setupMulti(t, { repoGroups: [{ id: 'one', name: '하나', repoIds: ['backend'] }] });
    const named = await fx.start({ repoIds: undefined, repoId: 'backend' });
    const listed = await fx.start({ repoIds: ['backend'], repoGroupName: '하나' });
    assert.deepEqual(Object.keys(listed).sort(), Object.keys(named).sort());
    assert.equal(listed.repos, undefined);
    assert.equal(listed.worktree, path.join(FLOW_DIR, 'worktrees', listed.id));
    assert.equal(git(listed.worktree!, 'rev-parse', 'HEAD'), listed.baseCommit);
  });

  test('a set of repositories that cannot run together is refused before anything is made', async (t) => {
    const plain = setupMulti(t, { defs: [loopDef] });
    const refused = async (pattern: RegExp, over: Parameters<MultiFixture['start']>[0], prepare?: (fx: MultiFixture) => void) => {
      const fx = prepare ? setupMulti(t) : plain;
      prepare?.(fx);
      await rejectsWith(fx.start(over), 'bad_request', pattern);
      assertNothingMade(fx);
    };
    await refused(/함께 쓸 수 없음/, { repoId: 'backend' });
    await refused(/id가 올바르지 않음/, { repoIds: [] });
    await refused(/id가 올바르지 않음/, { repoIds: ['backend', '../x'] });
    await refused(/묶음 이름/, { repoGroupName: 3 as unknown as string });
    await refused(/허용 목록에 없음: other/, { repoIds: ['backend', 'other'] });
    await refused(/두 번 이상 고름: backend/, { repoIds: ['backend', 'backend'] });
    await refused(/예약 이름이라.*aux/, { repoIds: ['backend', 'aux'] });
    await refused(/대소문자만 다른.*BACKEND, backend/, { repoIds: ['BACKEND', 'backend'] }, (fx) => {
      fx.setPolicy({ repos: [{ id: 'BACKEND', path: fx.paths.frontend }, { id: 'backend', path: fx.paths.backend }] });
    });
    await refused(/반복 구현은 저장소 하나로만/, { defId: 'late-loop' });
    await refused(/반복 구현은 저장소 하나로만/, { defId: 'late-loop', startKind: 'write', priorArtifact: '설계' });
    await refused(/git 저장소로 읽지 못함: frontend/, {}, (fx) => fs.rmSync(path.join(fx.paths.frontend, '.git'), { recursive: true }));
    await refused(/커밋이 하나도 없으면.*frontend/, {}, (fx) => {
      fs.rmSync(fx.paths.frontend, { recursive: true });
      makeRepo(fx.paths.frontend, false);
    });
    await refused(/같은 git 저장소라 함께 쓸 수 없음: backend, frontend/, {}, (fx) => {
      const inside = path.join(fx.paths.backend, 'packages');
      fs.mkdirSync(inside);
      fx.setPolicy({ repos: [{ id: 'backend', path: fx.paths.backend }, { id: 'frontend', path: inside }] });
    });
  });

  test('a loop does not stop a start in one repository', async (t) => {
    const fx = setupMulti(t, { defs: [loopDef] });
    assert.ok((await fx.start({ defId: 'late-loop', repoIds: ['backend'] })).worktree);
  });

  test('a group name is kept only for a saved group with that name and exactly those repositories', async (t) => {
    const fx = setupMulti(t, {
      repoIds: ['backend', 'frontend', 'portal'],
      repoGroups: [
        { id: 'g1', name: '내부', repoIds: ['backend', 'portal'] },
        { id: 'g2', name: '내부', repoIds: ['frontend', 'backend'] },
        { id: 'g3', name: '전체', repoIds: ['backend', 'frontend', 'portal'] },
      ],
    });
    assert.equal((await fx.start({ repoIds: BOTH, repoGroupName: '내부' })).repoGroupName, '내부');
    assert.equal((await fx.start({ repoIds: BOTH, repoGroupName: '전체' })).repoGroupName, undefined);
    assert.equal((await fx.start({ repoIds: BOTH, repoGroupName: '없는 묶음' })).repoGroupName, undefined);
    assert.equal((await fx.start({ repoIds: BOTH })).repoGroupName, undefined);
  });

  test('nothing is made when the engine stops or the settings change while the repositories are read', async (t) => {
    const stopped = setupMulti(t);
    stopped.at('before', 'headOf', () => stopped.engine.stop());
    await rejectsWith(stopped.start(), 'conflict', /멈춰 있음/);
    assertNothingMade(stopped);

    const changed = setupMulti(t);
    changed.at('before', 'headOf', () => changed.setPolicy({ repos: [{ id: 'backend', path: changed.paths.backend }] }));
    await rejectsWith(changed.start(), 'bad_request', /허용 목록에 없음: frontend/);
    assertNothingMade(changed);
  });

  test('a worktree Git cannot make undoes the ones already there and closes the run', async (t) => {
    const fx = setupMulti(t);
    fs.writeFileSync(path.join(fx.paths.frontend, '.git', 'info', 'attributes'), '*.md filter=broken\n');
    git(fx.paths.frontend, 'config', 'filter.broken.smudge', 'exit 1');
    git(fx.paths.frontend, 'config', 'filter.broken.required', 'true');
    await rejectsWith(fx.start(), 'conflict', /저장소 frontend의 worktree를 만들지 못함/);
    const [run] = fx.store.list();
    assert.deepEqual([run.status, run.finishedAt !== undefined, run.card], ['aborted', true, 'closed']);
    assertTakenApart(fx, run.id);
    assert.equal(fx.engine.hasLiveWork(), false);
  });

  test('a folder Git removed and the retry made again is recorded with its new identity', async (t) => {
    const fx = setupMulti(t);
    const repo = fx.paths.frontend;
    const marker = path.join(repo, '.git', 'smudged').replaceAll('\\', '/');
    fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '*.md filter=once\n');
    // Fails the first checkout with the message of a half-written file, which is retried.
    git(repo, 'config', 'filter.once.smudge',
      `if [ -e "${marker}" ]; then cat; else : > "${marker}"; echo "unknown error occurred while reading the configuration files" >&2; exit 1; fi`);
    git(repo, 'config', 'filter.once.required', 'true');
    const { id, folderIds } = await fx.start();
    assert.equal(fs.existsSync(marker), true);
    const { worktree } = runLocation(id, 'frontend');
    assert.equal(folderIds![worktree], folderIdOf(worktree));
  });

  test('a run file with misshapen leftovers is reported and does not stop the others', async (t) => {
    const fx = setupMulti(t);
    const { id } = await fx.start();
    await fx.pauseOf(id, 'chat');
    await fx.engine.stop();
    seedRun(fx.runsDir, { ...fx.get(id), id: 'kept', leftovers: [{ repoId: 'backend', folders: [], reason: '이유' }] });
    seedRun(fx.runsDir, { ...fx.get(id), id: 'broken', leftovers: [{ repoId: 'backend', reason: '이유' }] as unknown as FlowRun['leftovers'] });
    const next = restartMulti(t, fx);
    assert.deepEqual(next.store.list().map((run) => run.id).sort(), [id, 'kept'].sort());
    assert.equal(next.store.problems().length, 1);
  });

  test('a prior document that cannot be saved undoes the start', async (t) => {
    const fx = setupMulti(t, { docsWriter: () => { throw new Error('disk full'); } });
    await rejectsWith(fx.start({ startKind: 'implement', priorArtifact: '설계' }), 'bad_request', /disk full/);
    assertTakenApart(fx, fx.store.list()[0].id);
  });

  test('a completed start holds the skipped steps and the prior document in the save that completes it', async (t) => {
    const fx = setupMulti(t);
    const saves: FlowRun[] = [];
    fx.engine.on('run', (run: FlowRun) => saves.push(run));
    const { id } = await fx.start({ startKind: 'implement', priorArtifact: '# 앞 설계' });
    const first = saves.find((run) => run.worktree !== undefined)!;
    assert.equal(first.steps.chat.status, 'skipped');
    assert.deepEqual(first.artifacts.map(({ kind, file }) => [kind, fx.readDoc(file)]), [['prior', '# 앞 설계']]);
    await fx.until(id, (r) => r.steps.implement.status === 'done', 60_000);
  });

  test('overlapping multi-repository starts cannot use the same pending photo', async (t) => {
    const fx = setupMulti(t);
    const photo = fx.attach();
    const reached = deferred();
    const gate = deferred();
    fx.at('before', 'createRunWorktree', () => { reached.resolve(); return gate.promise; });
    const first = fx.start({ photos: [photo] });
    await reached.promise;
    try {
      await rejectsWith(fx.start({ photos: [photo] }), 'conflict', /다른 실행에서 사용 중인 사진/);
    } finally {
      gate.resolve();
      await first;
    }
    const { id } = await first;
    assert.deepEqual(fx.store.list().map((run) => run.id), [id]);
    assert.deepEqual(fs.readdirSync(fx.photosDir).filter((name) => name !== 'pending'), [id]);
    assert.deepEqual([fx.photoFiles(id), fx.photoFiles('pending')], [[`${photo}.png`], []]);
  });

  test('photos leave pending only once every worktree is made', async (t) => {
    const fx = setupMulti(t);
    const photos = [fx.attach()];
    const files = photos.map((id) => `${id}.png`);
    fx.at('before', 'createRunWorktree', () => { throw new Error('no space left'); }, (_repo, _run, into) => into.repoId === 'frontend');
    await rejectsWith(fx.start({ photos }), 'conflict', /frontend.*no space left/);
    const [failed] = fx.store.list();
    assert.equal(failed.status, 'aborted');
    assertTakenApart(fx, failed.id);
    assert.deepEqual(failed.instructionPhotos!.map(({ id }) => id), photos);
    assert.deepEqual([fx.photoFiles('pending'), fx.photoFiles(failed.id)], [files, files]);

    fx.at('after', 'createRunWorktree', () => fx.engine.cancel(fx.store.list().find(({ finishedAt }) => !finishedAt)!.id));
    const cancelled = await fx.start({ photos });
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual([fx.photoFiles('pending'), fx.photoFiles(cancelled.id)], [files, files]);

    const waiting: string[][] = [];
    fx.at('after', 'createRunWorktree', () => waiting.push(fx.photoFiles('pending')), (_repo, _run, into) => into.repoId === 'frontend');
    const run = await fx.start({ photos });
    assert.deepEqual(run.instructionPhotos!.map(({ id }) => id), photos);
    assert.deepEqual([waiting, fx.photoFiles('pending'), fx.photoFiles(run.id)], [[files], [], files]);
  });

  test('a start the engine stops on the way keeps its photos in pending', async (t) => {
    const fx = setupMulti(t);
    const photo = fx.attach();
    let stop: Promise<void> | undefined;
    fx.at('after', 'createRunWorktree', () => { stop = fx.engine.stop(); });
    const run = await fx.start({ photos: [photo] });
    await stop;
    assert.equal(run.status, 'aborted');
    assert.deepEqual([fx.photoFiles('pending'), fx.photoFiles(run.id)], [[`${photo}.png`], [`${photo}.png`]]);
  });

  test('a photo that goes while the repositories are read refuses the start', async (t) => {
    const fx = setupMulti(t);
    const photos = [fx.attach(), fx.attach()];
    fx.at('before', 'headOf', () => fs.rmSync(path.join(fx.photosDir, 'pending', `${photos[1]}.png`)));
    await rejectsWith(fx.start({ photos }), 'bad_request', /사진을 다시 붙여야 함/);
    assertNothingMade(fx);
    assert.deepEqual(fs.readdirSync(fx.photosDir), ['pending']);
    assert.deepEqual(fx.photoFiles('pending'), [`${photos[0]}.png`]);
    assert.equal(fx.engine.hasLiveWork(), false);
  });

  for (const which of BOTH) {
    test(`a cancel while the worktree of ${which} is made takes everything apart and makes no other`, async (t) => {
      const fx = setupMulti(t);
      fx.at('after', 'createRunWorktree', () => fx.engine.cancel(fx.store.list()[0].id), (_repo, _run, into) => into.repoId === which);
      const run = await fx.start();
      assert.equal(run.status, 'cancelled');
      assertTakenApart(fx, run.id);
      assert.equal(fx.calls.filter(({ op }) => op === 'createRunWorktree').length, BOTH.indexOf(which) + 1);
      assert.equal(fx.agent.calls.length, 0);
    });
  }

  test('stop() waits for a start to be taken apart', async (t) => {
    const fx = setupMulti(t);
    const reached = deferred();
    const gate = deferred();
    fx.at('after', 'createRunWorktree', () => { reached.resolve(); return gate.promise; });
    const start = fx.start();
    await reached.promise;
    const [{ id }] = fx.store.list();
    assert.equal(fx.engine.hasLiveWork(), true);
    await rejectsWith(fx.engine.cleanup(id), 'conflict', /생성 중/);
    let ended = false;
    const stop = fx.engine.stop().then(() => { ended = true; });
    await settle();
    assert.equal(ended, false);
    gate.resolve();
    assert.ok((await start).finishedAt);
    assertTakenApart(fx, id);
    await stop;
  });

  test('what someone else committed on a run branch is kept with its worktree, and goes once the branch is back', async (t) => {
    const fx = setupMulti(t);
    let hash = '';
    fx.at('before', 'createRunWorktree', () => {
      hash = commitFile(runLocation(fx.store.list()[0].id, 'backend').worktree, 'theirs.txt', 'theirs\n');
      throw new Error('no space left');
    }, (_repo, _run, into) => into.repoId === 'frontend');
    await rejectsWith(fx.start(), 'conflict', /frontend.*no space left/);
    const run = fx.store.list()[0];
    const { worktree } = fx.look(run.id, 'backend');
    assert.equal(fx.look(run.id, 'backend').head, hash);
    assertGone(fx, run.id, ['frontend']);
    assert.ok(run.finishedAt);
    assert.deepEqual(run.repos!.map(({ state }) => state), ['ready', 'cleaned']);
    assert.deepEqual([run.branch, run.worktree], [`flow/${run.id}`, undefined]);
    assert.deepEqual(run.leftovers!.map(({ repoId, folders }) => [repoId, folders]), [['backend', [worktree]]]);
    assert.ok(run.leftovers![0].reason.includes(worktree) && run.leftovers![0].reason.includes('기준 커밋에서 움직여'));

    await fx.engine.stop();
    const again = restartMulti(t, fx);
    await again.engine.recover();
    assert.equal(again.look(run.id, 'backend').head, hash, 'a finished run is looked at again and still keeps the commit');
    await again.engine.stop();
    git(worktree, 'reset', '-q', '--hard', run.repos![0].baseCommit!);
    const last = restartMulti(t, again);
    await last.engine.recover();
    assertTakenApart(last, run.id);
    assert.equal(last.get(run.id).finishedAt, run.finishedAt);
  });

  // After a restart: a start that did not complete waits for a person, who can only end it.
  async function assertOnlyAbort(fx: MultiFixture, runId: string): Promise<void> {
    const run = fx.get(runId);
    assert.equal(run.status, 'aborted');
    assert.equal(run.finishedAt, undefined);
    const pause = fx.pause(runId);
    assert.ok(pause.kind === 'recovery' && /worktree 생성 중/.test(pause.reason));
    await rejectsWith(fx.engine.resolve(runId, run.current!, 'retry'), 'bad_request', /worktree/);
    await rejectsWith(fx.engine.resolve(runId, run.current!, 'skip'), 'bad_request', /worktree/);
    await fx.engine.resolve(runId, run.current!, 'abort');
    assert.ok(fx.get(runId).finishedAt);
    assert.equal(fx.agent.calls.length, 0);
  }

  const of = (repoId: string) => (folder: string) => path.basename(folder) === repoId;
  const into = (repoId: string) => (_repo: string, _run: string, claimed: { repoId: string }) => claimed.repoId === repoId;

  const deaths: Array<{ name: string; set: (fx: MultiFixture) => void; over?: Parameters<MultiFixture['start']>[0] }> = [
    { name: 'right after the run was first saved', set: (fx) => fx.atSave('after', (r) => r.folderIds === undefined, fx.die) },
    { name: 'after the run folder was recorded', set: (fx) => fx.atSave('after', (r) => r.folderIds !== undefined, fx.die) },
    { name: 'after the first repository folder was recorded', set: (fx) => fx.at('before', 'createRunWorktree', fx.die, into('backend')) },
    {
      name: 'in the middle of git worktree add',
      set: (fx) => fx.at('after', 'createRunWorktree', () => {
        // As an add that was cut leaves it: the registration still locked and the files not checked out.
        const { worktree } = runLocation(fx.store.list()[0].id, 'frontend');
        git(fx.paths.frontend, 'worktree', 'lock', '--reason', 'initializing', worktree);
        fs.rmSync(path.join(worktree, 'README.md'));
        fx.die();
      }, into('frontend')),
    },
    { name: 'after git worktree add and before its save', set: (fx) => fx.at('after', 'createRunWorktree', fx.die, into('backend')) },
    { name: 'after the first repository was saved as ready', set: (fx) => fx.atSave('after', (r) => readyIn(r) === 1, fx.die) },
    { name: 'right before the save that completes the start', set: (fx) => fx.atSave('before', (r) => readyIn(r) === 2, fx.die) },
    {
      name: 'right before the completing save of a start with a prior document',
      set: (fx) => fx.atSave('before', (r) => r.artifacts.length > 0, fx.die), over: { startKind: 'implement', priorArtifact: '설계' },
    },
    {
      name: 'while a failed start was taken apart',
      set: (fx) => {
        fx.at('after', 'createRunWorktree', () => { throw new Error('cut'); }, into('frontend'));
        fx.at('after', 'removeRunWorktree', fx.die);
      },
    },
  ];

  for (const { name, set, over } of deaths) {
    test(`a hub that died ${name} takes the start apart after a restart`, async (t) => {
      const fx = setupMulti(t);
      set(fx);
      const { id } = await fx.startAndDie(over);
      const next = restartMulti(t, fx);
      await next.engine.recover();
      assertTakenApart(next, id);
      await assertOnlyAbort(next, id);
    });
  }

  test('a start that was completed before the hub died goes on after a restart, without Git in the run folder', async (t) => {
    const fx = setupMulti(t);
    fx.atSave('after', (r) => r.worktree !== undefined, fx.die);
    const { id } = await fx.startAndDie();
    const next = restartMulti(t, fx);
    await next.engine.recover();
    const root = runLocation(id).worktree;
    assert.deepEqual(BOTH.map((repoId) => next.look(id, repoId).registered), [true, true]);
    const pause = next.pause(id);
    assert.ok(pause.kind === 'recovery' && /단계 사이/.test(pause.reason) && !pause.reason.includes('\n'), JSON.stringify(pause));
    assert.equal(next.calls.some(({ args }) => args[0] === root), false);
    await next.engine.resolve(id, 'chat', 'retry');
    await next.pauseOf(id, 'chat');
  });

  test('a run whose repositories are all ready but whose start is not complete is taken apart too', async (t) => {
    const fx = setupMulti(t);
    const { id } = await fx.start();
    await fx.pauseOf(id, 'chat');
    await fx.engine.stop();
    const run = fx.get(id);
    delete run.worktree;
    seedRun(fx.runsDir, { ...run, status: 'running', steps: Object.fromEntries(Object.keys(run.steps).map((nodeId) => [nodeId, emptyStep(nodeId)])) });
    const next = restartMulti(t, fx);
    await next.engine.recover();
    assertTakenApart(next, id);
    await assertOnlyAbort(next, id);
  });

  for (const { what, match, repoId, folder } of [
    { what: 'run folder', match: (made: string) => !BOTH.includes(path.basename(made)), repoId: undefined, folder: (id: string) => runLocation(id).worktree },
    { what: 'folder of a repository', match: of('frontend'), repoId: 'frontend', folder: (id: string) => runLocation(id, 'frontend').worktree },
  ]) {
    test(`a ${what} whose identity was not saved stays, is recorded with its path, and the rest goes`, async (t) => {
      const fx = setupMulti(t);
      fx.at('after', 'makeFlowFolder', fx.die, match);
      const { id } = await fx.startAndDie();
      const next = restartMulti(t, fx);
      await next.engine.recover();
      const run = next.get(id);
      assert.equal(fs.existsSync(folder(id)), true);
      assert.deepEqual(run.leftovers!.map((left) => [left.repoId, left.folders]), [[repoId, [folder(id)]]]);
      assert.ok(run.leftovers![0].reason.includes(folder(id)), run.leftovers![0].reason);
      assert.equal(run.branch, `flow/${id}`);
      assertGone(next, id, repoId ? ['backend'] : BOTH);
      assert.deepEqual(run.repos!.map(({ state }) => state), repoId ? ['cleaned', 'planned'] : ['cleaned', 'cleaned']);
      await assertOnlyAbort(next, id);

      await next.engine.stop();
      fs.rmdirSync(folder(id));
      const last = restartMulti(t, next);
      await last.engine.recover();
      assertTakenApart(last, id);
    });
  }

  test('a repository that cannot be read does not keep the recovery from the others or from another run', async (t) => {
    const fx = setupMulti(t, { repoIds: ['gone', 'backend', 'frontend'] });
    fx.atSave('before', (r) => readyIn(r) === 3, fx.die);
    const first = await fx.startAndDie();
    const middle = restartMulti(t, fx);
    middle.atSave('before', (r) => readyIn(r) === 2, middle.die);
    const second = await middle.startAndDie({ repoIds: BOTH });
    fs.renameSync(fx.paths.gone, `${fx.paths.gone}-away`);

    const next = restartMulti(t, middle);
    await next.engine.recover();
    const run = next.get(first.id);
    assertGone(next, first.id, BOTH);
    assert.deepEqual(run.repos!.map(({ state }) => state), ['ready', 'cleaned', 'cleaned']);
    assert.deepEqual(run.leftovers!.map(({ repoId, folders }) => [repoId, folders]), [['gone', [run.repos![0].worktree]]]);
    assert.equal(fs.existsSync(run.repos![0].worktree!), true);
    assertTakenApart({ ...next, repoIds: BOTH }, second.id);

    await next.engine.stop();
    fs.renameSync(`${fx.paths.gone}-away`, fx.paths.gone);
    const last = restartMulti(t, next);
    await last.engine.recover();
    assertTakenApart(last, first.id);
  });

  test('a folder in use is recorded with its path, which the reason does not name', async (t) => {
    const fx = setupMulti(t);
    const inUse = () => { throw new FlowError('conflict', WORKTREE_IN_USE); };
    fx.at('after', 'createRunWorktree', () => { throw new Error('cut'); }, into('frontend'));
    fx.at('before', 'removeRunWorktree', inUse);
    const failure = await fx.start().then(() => assert.fail('the start succeeded'), (err: unknown) => err as FlowError);
    const [{ id, leftovers }] = fx.store.list();
    assert.equal(failure.code, 'conflict');
    assert.match(failure.message, /frontend.*cut\n.*지난 실행/);
    assert.ok(failure.message.endsWith(`\n- backend: ${WORKTREE_IN_USE} (${runLocation(id, 'backend').worktree})`), failure.message);
    assert.deepEqual(leftovers, [{ repoId: 'backend', folders: [runLocation(id, 'backend').worktree], reason: WORKTREE_IN_USE }]);

    await fx.engine.stop();
    const next = restartMulti(t, fx);
    next.at('before', 'removeRunFolders', inUse);
    await next.engine.recover();
    assert.deepEqual(next.get(id).leftovers, [{ folders: [runLocation(id).worktree], reason: WORKTREE_IN_USE }]);
  });

  test('a recovery cut by stop() finishes the start it is taking apart and leaves the next one to the next engine', async (t) => {
    const fx = setupMulti(t);
    fx.atSave('before', (r) => readyIn(r) === 2, fx.die);
    const first = await fx.startAndDie();
    const middle = restartMulti(t, fx);
    middle.atSave('before', (r) => readyIn(r) === 2, middle.die);
    const second = await middle.startAndDie();

    const next = restartMulti(t, middle);
    let stop: Promise<void> | undefined;
    next.at('before', 'removeRunWorktree', () => { stop = next.engine.stop(); });
    await next.engine.recover();
    await stop;
    const [done, left] = next.get(first.id).branch === undefined ? [first.id, second.id] : [second.id, first.id];
    assertTakenApart(next, done);
    assert.deepEqual(BOTH.map((repoId) => next.look(left, repoId).registered), [true, true]);
    assert.equal(next.calls.some(({ op, args }) => op === 'removeRunWorktree' && args[1] === left), false);

    const last = restartMulti(t, next);
    await last.engine.recover();
    assertTakenApart(last, left);
  });

  test('a writing step does not begin while a worktree is not the one the hub made, and names the repository', async (t) => {
    const fx = setupMulti(t, { defs: [implementDef] });
    fx.atSave('after', (r) => r.worktree !== undefined, () => git(runLocation(fx.store.list()[0].id, 'frontend').worktree, 'checkout', '-q', '-b', 'elsewhere'));
    const { id } = await fx.start({ defId: 'implement-only' });
    const error = await stopped(fx, id);
    assert.match(error, /저장소 frontend: 다른 브랜치를 쓰고 있음/);
    assert.doesNotMatch(error, /backend/);
    assert.equal(fx.agent.calls.length, 0);

    git(runLocation(id, 'frontend').worktree, 'checkout', '-q', `flow/${id}`);
    await fx.engine.resolve(id, 'implement', 'retry');
    await fx.until(id, (r) => r.steps.implement.status === 'done', 60_000);
    assert.equal(fx.agent.calls.length, 1);
  });

  test('a repository that left the settings, moved or was replaced stops the run by its name', async (t) => {
    const fx = setupMulti(t);
    const { id } = await fx.start();
    await fx.pauseOf(id, 'chat');
    fx.setPolicy({ repos: [{ id: 'backend', path: fx.paths.backend }] });
    await fx.engine.chatSend(id, 'chat', '안녕');
    assert.match(await stopped(fx, id), /허용 목록에 없음: frontend/);

    const elsewhere = makeRepo(path.join(fx.root, 'elsewhere'));
    fx.setPolicy({ repos: [{ id: 'backend', path: fx.paths.backend }, { id: 'frontend', path: elsewhere }] });
    await fx.engine.resolve(id, 'chat', 'retry');
    assert.match(await stopped(fx, id), /경로가 바뀌었거나 없음: frontend/);

    fx.setPolicy({});
    fs.renameSync(fx.paths.frontend, `${fx.paths.frontend}-away`);
    makeRepo(fx.paths.frontend);
    fs.renameSync(path.join(fx.paths.frontend, '.git'), path.join(fx.root, 'other.git'));
    fs.writeFileSync(path.join(fx.paths.frontend, '.git'), `gitdir: ${path.join(fx.root, 'other.git')}\n`);
    await fx.engine.resolve(id, 'chat', 'retry');
    assert.match(await stopped(fx, id), /저장소 frontend: 원본 경로의 git 저장소가 시작할 때와 다름/);
  });

  test('a cancel while the repositories are checked ends the step without a call', async (t) => {
    const fx = setupMulti(t);
    fx.atSave('after', (r) => r.worktree !== undefined, () => {
      fx.at('before', 'readRepositoryKey', () => fx.engine.cancel(fx.store.list()[0].id));
    });
    const { id } = await fx.start();
    await fx.until(id, (r) => r.status === 'cancelled');
    await fx.waitFor(() => !fx.engine.hasLiveWork());
    assert.equal(fx.get(id).status, 'cancelled');
    assert.equal(fx.agent.calls.length, 0);
  });

  test('a finished run answers questions although a cleaned repository left the settings', async (t) => {
    const fx = setupMulti(t);
    const { id } = await fx.start();
    await fx.pauseOf(id, 'chat');
    await fx.engine.cancel(id);
    fx.store.update(id, (r) => {
      const repo = r.repos![1];
      repo.state = 'cleaned';
      delete repo.worktree;
      delete repo.branch;
    });
    fx.setPolicy({ repos: [{ id: 'backend', path: fx.paths.backend }] });
    await fx.engine.askRun(id, { text: '무엇을 했나', ai: 'claude', model: 'claude-m', effort: 'low' });
    const run = await fx.until(id, (r) => r.questions?.[0].status === 'done');
    assert.equal(run.questions![0].read.code, 'worktree');
  });

  test('two runs over the same repositories start side by side', async (t) => {
    const fx = setupMulti(t);
    const [one, two] = await Promise.all([fx.start(), fx.start({ repoIds: [...BOTH].reverse() })]);
    for (const { id } of [one, two]) for (const repoId of BOTH) assert.equal(fx.look(id, repoId).registered, true);
    assert.equal(two.repoId, 'frontend');
    assert.equal(fs.existsSync(tasksFolder(one.id)), false);
  });
});

// These two put a stand-in where every engine of the process looks its steps up, so they run by themselves.
function captureContext(t: TestContext, kind: StepNode['kind']): Promise<StepContext> {
  const real = EXECUTORS[kind];
  t.after(() => { EXECUTORS[kind] = real; });
  return new Promise((resolve) => {
    EXECUTORS[kind] = async (ctx) => {
      resolve(ctx);
      return { type: 'pause', pause: { kind: 'chat' } };
    };
  });
}

test('a step gets the worktree, original and base commit of every repository, and no base commit for the run', async (t) => {
  const captured = captureContext(t, 'chat');
  const fx = setupMulti(t);
  const run = await fx.start();
  const ctx = await captured;
  assert.deepEqual(ctx.repos, run.repos!.map(({ repoId, worktree, repoPath, baseCommit }) => ({ repoId, worktree, repoPath, baseCommit })));
  assert.equal(ctx.worktree, run.worktree);
  assert.throws(() => ctx.baseCommit, /기준 커밋/);
});

test('a step of a run in one repository gets that repository in the same form', async (t) => {
  const captured = captureContext(t, 'chat');
  const fx = setupMulti(t);
  const run = await fx.start({ repoIds: ['frontend'] });
  const ctx = await captured;
  assert.deepEqual(ctx.repos, [{ repoId: 'frontend', worktree: run.worktree, repoPath: run.repoPath, baseCommit: run.baseCommit }]);
  assert.equal(ctx.baseCommit, run.baseCommit);
});
