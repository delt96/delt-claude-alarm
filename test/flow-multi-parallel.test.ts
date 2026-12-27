// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { taskLocation, tasksFolder } from '../src/flow/worktree.js';
import { deferred, ticketOf } from './helpers/flow-engine-fixture.js';
import { commitFile, git, setupMulti } from './helpers/flow-multi-fixture.js';
import {
  CODEX_M, GEMINI_M, REVIEWED, defOf, type Spec, taskOf, callsOf, script, start, done, taskIn,
  firstRun, wtOf, mergesOf, isMergeOf, strayOf, recheck, commitChanges, cleansUp,
} from './helpers/flow-multi-parallel-fixture.js';

describe('parallel implementation over several repositories', { concurrency: 4 }, () => {
  test('tasks on the same path of two repositories overlap, and a later one reads what was merged before it', async (t) => {
    const fx = setupMulti(t, {
      defs: [defOf({
        ...REVIEWED,
        helpers: [{ when: [[{ kind: 'files', op: 'gte', value: 1 }]], roles: [{ ...GEMINI_M }], task: '살펴보기' }],
        askable: [{ name: 'design', roles: [{ ...CODEX_M }], about: '설계' }],
      })],
    });
    const specs: Spec[] = [['backend'], ['frontend'], ['frontend', 'T1, T2']];
    const both = { T1: deferred(), T2: deferred() };
    let seen: string | undefined;
    fx.agent.script = script(specs, async (req, role) => {
      if (role !== 'implement') return undefined;
      const taskId = taskOf(req)!;
      if (taskId === 'T1' || taskId === 'T2') {
        both[taskId].resolve();
        await both[taskId === 'T1' ? 'T2' : 'T1'].promise;
        return undefined;
      }
      seen = fs.readFileSync(path.join(/^- backend: (.+)$/m.exec(req.brief)![1], 'src/a.ts'), 'utf8');
      assert.equal(fs.existsSync(path.join(req.cwd, 'T2.txt')), true);
      assert.equal((await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '이름은?' }, new AbortController().signal)).ok, true);
      return undefined;
    });
    const { id } = await start(fx);
    const run = await done(fx, id);
    assert.equal(seen, 'T1\n');
    const [backend, frontend] = ['backend', 'frontend'].map((repoId) => fx.look(id, repoId));
    assert.deepEqual([backend.commits.toSorted(), frontend.commits.toSorted()], [
      ['Merge T1: 작업 1', 'flow: T1 작업 1'], ['Merge T2: 작업 2', 'Merge T3: 작업 3', 'flow: T2 작업 2', 'flow: T3 작업 3'],
    ]);
    assert.deepEqual([backend.status, frontend.status], [[], []]);
    assert.deepEqual([fx.repo(id, 'backend').confirmedHead, fx.repo(id, 'frontend').confirmedHead], [backend.head, frontend.head]);
    assert.deepEqual([taskIn(run, 'T1').mergeCommit, taskIn(run, 'T3').mergeCommit], [backend.head, frontend.head]);
    assert.equal(taskIn(run, 'T3').headBefore, taskIn(run, 'T2').mergeCommit);
    for (const repoId of fx.repoIds) assert.equal(git(fx.paths[repoId], 'status', '--porcelain'), '');

    for (const a of run.steps.implement.attempts) {
      const repoId = a.taskId === 'T1' ? 'backend' : 'frontend';
      assert.equal(a.repoId, repoId);
      if (a.role === 'implement') assert.deepEqual([a.checkpoint.base, a.checkpoint.commits.length], [taskIn(run, a.taskId!).headBefore, 1]);
    }
    for (const role of ['implement', 'review', 'helper'] as const) {
      for (const req of callsOf(fx, role)) {
        const taskId = taskOf(req) ?? 'T3'; // The brief of an ask names no task.
        const repoId = taskId === 'T1' ? 'backend' : 'frontend';
        assert.equal(req.cwd, taskLocation(id, taskId, repoId).worktree);
        assert.deepEqual(req.readDirs.slice(1), role === 'implement' ? [] : [run.worktree]);
        const mine = (other: string) => (other === repoId ? ' (이 작업의 저장소)' : '');
        assert.ok(req.brief.includes(`- backend: ${backend.worktree}${mine('backend')}\n- frontend: ${frontend.worktree}${mine('frontend')}\n`), req.brief);
        assert.ok(req.brief.includes(`실행 worktree는 ${repoId}의 것도 읽기만 한다`));
      }
    }
    // Only the folders around the task worktrees are left for the cleanup.
    const left = Object.keys(run.folderIds!).filter((folder) => folder.startsWith(tasksFolder(id)));
    assert.deepEqual(left.toSorted(), [tasksFolder(id), tasksFolder(id, 'backend'), tasksFolder(id, 'frontend')]);
    await cleansUp(fx, id);
  });

  test('a conflict is done again in its own repository while the other goes on', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const specs: Spec[] = [['backend', '없음', 'a.txt'], ['backend', '없음', 'b.txt'], ['frontend'], ['frontend', 'T3']];
    const ready = deferred();
    const gate = deferred();
    fx.agent.script = script(specs, async (req, role) => {
      if (role !== 'implement' || req.brief.includes('# 합치기 충돌 뒤 다시 하기')) return undefined;
      if (taskOf(req) === 'T2') {
        ready.resolve();
        await gate.promise;
      } else if (taskOf(req) === 'T1') await ready.promise;
      return undefined;
    });
    const { id } = await start(fx);
    await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'merged', 60_000);
    const backend = fx.look(id, 'backend').head;
    gate.resolve();
    const run = await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
    assert.deepEqual(['T1', 'T2', 'T3', 'T4'].map((taskId) => taskIn(run, taskId).status), ['merged', 'awaiting', 'merged', 'merged']);
    const pause = taskIn(run, 'T2').pause!;
    assert.ok(pause.kind === 'merge_conflict');
    assert.deepEqual([pause.files, fx.look(id, 'backend').head, fx.repo(id, 'backend').confirmedHead], [['src/a.ts'], backend, backend]);
    const frontend = fx.look(id, 'frontend');

    const old = run.folderIds![taskLocation(id, 'T2', 'backend').worktree];
    fx.at('before', 'mergeTask', () => assert.notEqual(fx.get(id).folderIds![taskLocation(id, 'T2', 'backend').worktree], old), isMergeOf('T2'));
    await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'rework_task', taskId: 'T2' });
    const ended = await done(fx, id);
    assert.deepEqual([taskIn(ended, 'T2').headBefore, taskIn(ended, 'T2').keptBranches], [backend, [`flow/${id}-T2-r1`]]);
    assert.match(callsOf(fx, 'implement').at(-1)!.brief, /## 앞선 변경\n[^]*\+T2/);
    assert.deepEqual([fx.look(id, 'frontend').head, fx.look(id, 'frontend').branches], [frontend.head, frontend.branches]);
    assert.equal(fx.repo(id, 'backend').confirmedHead, fx.look(id, 'backend').head);
    assert.equal(fs.readFileSync(path.join(wtOf(fx, 'backend'), 'src/a.ts'), 'utf8'), 'T2\n');
    await cleansUp(fx, id);
  });

  test('a commit that got under a merge is not confirmed, and the task merges once it is gone', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['backend'], ['frontend'], ['frontend', 'T2']]);
    let stray = '';
    fx.at('before', 'mergeTask', () => { stray = commitFile(wtOf(fx, 'backend'), 'stray.txt', 'stray\n'); }, isMergeOf('T1'));
    const { id } = await start(fx);
    const first = await strayOf(fx, id, 'T1');
    const { baseCommit } = fx.repo(id, 'backend');
    const merge = fx.look(id, 'backend').head!;
    assert.deepEqual(git(wtOf(fx, 'backend'), 'log', '-1', '--format=%P').split(' ')[0], stray);
    const [found] = first.repos;
    assert.deepEqual([first.repos.length, found.repoId, found.confirmed, found.head, found.fileCount], [1, 'backend', baseCommit, merge, 0]);
    assert.deepEqual(found.commits, [{ hash: stray, subject: 'add stray.txt' }, { hash: merge, subject: 'Merge T1: 작업 1', merge: 'T1' }]);
    const stopped = await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
    assert.deepEqual([taskIn(stopped, 'T1').mergeCommit, taskIn(stopped, 'T3').status], [undefined, 'merged']);
    assert.equal(fx.repo(id, 'backend').confirmedHead, baseCommit);

    await recheck(fx, id, 'T1');
    assert.deepEqual((await strayOf(fx, id, 'T1', first.visit)).repos, first.repos);
    assert.deepEqual([mergesOf(fx, 'T1'), fx.look(id, 'backend').head], [1, merge]);

    git(wtOf(fx, 'backend'), 'reset', '-q', '--hard', baseCommit!);
    await recheck(fx, id, 'T1');
    const run = await done(fx, id);
    const { head, commits } = fx.look(id, 'backend');
    assert.deepEqual([commits.toSorted(), taskIn(run, 'T1').mergeCommit, fx.repo(id, 'backend').confirmedHead], [['Merge T1: 작업 1', 'flow: T1 작업 1'], head, head]);
    assert.equal(callsOf(fx, 'implement').length, 3);
    await cleansUp(fx, id);
  });

  test('a merge within the approved commits is recorded without another one', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['backend'], ['frontend']]);
    fx.at('before', 'mergeTask', () => commitFile(wtOf(fx, 'backend'), 'stray.txt', 'stray\n'), isMergeOf('T1'));
    const { id } = await start(fx);
    const { visit } = await strayOf(fx, id, 'T1');
    const merge = fx.look(id, 'backend').head!;
    const later = commitFile(wtOf(fx, 'backend'), 'later.txt', 'later\n');
    await commitChanges(fx, id, 'T1');
    assert.deepEqual((await strayOf(fx, id, 'T1', visit)).repos[0].commits.map(({ hash, merge: of }) => [hash, of]).slice(1), [[merge, 'T1'], [later, undefined]]);
    assert.equal(fx.repo(id, 'backend').confirmedHead, fx.repo(id, 'backend').baseCommit);
    await commitChanges(fx, id, 'T1');
    const run = await done(fx, id);
    assert.deepEqual([taskIn(run, 'T1').mergeCommit, taskIn(run, 'T1').empty, fx.repo(id, 'backend').confirmedHead], [merge, undefined, later]);
    assert.deepEqual([fx.look(id, 'backend').head, mergesOf(fx, 'T1')], [later, 1]);
  });

  test('task commits put on the run branch without a merge are merged only as far as they are approved', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['backend'], ['frontend']]);
    fx.at('before', 'mergeTask', () => { git(wtOf(fx, 'backend'), 'merge', '-q', '--ff-only', `flow/${firstRun(fx)}-T1`); }, isMergeOf('T1'));
    const { id } = await start(fx);
    const tip = (await strayOf(fx, id, 'T1')).repos[0].head!;
    await commitChanges(fx, id, 'T1');
    const run = await done(fx, id);
    assert.deepEqual([taskIn(run, 'T1').mergeCommit, taskIn(run, 'T1').empty, fx.look(id, 'backend').head], [undefined, undefined, tip]);
    assert.deepEqual(run.steps.implement.taskEvents!.filter(({ taskId }) => taskId === 'T1').map(({ kind, detail }) => [kind, detail]), [['merged', tip.slice(0, 12)]]);
  });

  test('unconfirmed commits are told before the conflict they cause, and refuse a merge that has not begun', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const gate = deferred();
    fx.agent.script = script([['backend'], ['frontend']], async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') await gate.promise;
      return undefined;
    });
    fx.at('before', 'mergeTask', () => commitFile(wtOf(fx, 'backend'), 'src/a.ts', 'other\n'), isMergeOf('T1'));
    const { id } = await start(fx);
    const [inBackend] = (await strayOf(fx, id, 'T1')).repos;
    assert.deepEqual(inBackend.commits.map(({ subject, merge }) => [subject, merge]), [['add src/a.ts', undefined]]);
    commitFile(wtOf(fx, 'frontend'), 'stray.txt', 'stray\n');
    gate.resolve();
    assert.deepEqual((await strayOf(fx, id, 'T2')).repos.map(({ repoId }) => repoId), ['frontend']);
    assert.equal(mergesOf(fx, 'T2'), 0);
    for (const repoId of fx.repoIds) {
      assert.equal(fx.repo(id, repoId).confirmedHead, fx.repo(id, repoId).baseCommit);
      assert.deepEqual(fx.look(id, repoId).status, []);
    }
  });

  test('a new task branches off from the confirmed commit, not from what else is on the run branch', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['frontend'], ['backend', 'T1']]);
    fx.at('after', 'mergeTask', () => commitFile(wtOf(fx, 'backend'), 'stray.txt', 'stray\n'), isMergeOf('T1'));
    const { id } = await start(fx);
    await strayOf(fx, id, 'T2');
    const { headBefore, worktree } = taskIn(fx.get(id), 'T2');
    assert.deepEqual([headBefore, fs.existsSync(path.join(worktree!, 'stray.txt'))], [fx.repo(id, 'backend').baseCommit, false]);
  });
});
