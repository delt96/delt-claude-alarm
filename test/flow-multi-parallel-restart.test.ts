// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { FlowRun } from '../src/flow/types.js';
import { taskLocation, tasksFolder } from '../src/flow/worktree.js';
import { deferred } from './helpers/flow-engine-fixture.js';
import { commitFile, git, restartMulti, setupMulti } from './helpers/flow-multi-fixture.js';
import {
  CODEX_M, REVIEWED, defOf, type Spec, put, taskOf, callsOf, REJECT, script, start, done, taskIn,
  firstRun, wtOf, mergesOf, isMergeOf, taskError, strayOf, recheck, commitChanges, retry, cleansUp,
} from './helpers/flow-multi-parallel-fixture.js';

describe('restarts and broken worktrees in a parallel implementation over several repositories', { concurrency: 4 }, () => {
  for (const stray of [false, true]) {
    test(`a hub that died right after a merge ${stray ? 'on top of an unconfirmed commit does not take it' : 'records it, up to the merge only'}`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf()] });
      const specs: Spec[] = [['backend'], ['frontend', 'T1'], ['backend', 'T2']];
      fx.agent.script = script(specs);
      if (stray) fx.at('before', 'mergeTask', () => commitFile(wtOf(fx, 'backend'), 'stray.txt', 'stray\n'));
      let merge = '';
      let died = false;
      fx.at('after', 'mergeTask', () => {
        merge = git(wtOf(fx, 'backend'), 'rev-parse', 'HEAD');
        if (!stray) commitFile(wtOf(fx, 'backend'), 'after.txt', 'after\n');
        fx.die();
        died = true;
      });
      const { id } = await start(fx);
      await fx.waitFor(() => died, 60_000);
      const frontend = fx.look(id, 'frontend').head;

      const next = restartMulti(t, fx);
      next.agent.script = script(specs);
      await next.engine.recover();
      await next.engine.resolve(id, 'implement', 'retry');
      const { baseCommit } = next.repo(id, 'backend');
      if (stray) {
        assert.deepEqual((await strayOf(next, id, 'T1')).repos[0].commits.at(-1), { hash: merge, subject: 'Merge T1: 작업 1', merge: 'T1' });
        assert.equal(next.repo(id, 'backend').confirmedHead, baseCommit);
        assert.deepEqual([next.look(id, 'backend').head, next.look(id, 'frontend').head], [merge, frontend]);
        assert.equal(next.agent.calls.length, 0);
      } else {
        // The commit on top of the merge stays unconfirmed: the next task that is done asks about it, and not about the merge.
        const [found] = (await strayOf(next, id, 'T2')).repos;
        assert.deepEqual([found.confirmed, found.commits.map(({ subject }) => subject)], [merge, ['add after.txt']]);
        const run = next.get(id);
        assert.deepEqual([taskIn(run, 'T1').mergeCommit, next.repo(id, 'backend').confirmedHead, taskIn(run, 'T3').status], [merge, merge, 'queued']);
        assert.deepEqual(callsOf(next, 'implement').map(taskOf), ['T2']);
      }
      assert.equal(mergesOf(next, 'T1'), 0);
    });
  }

  test('a restart takes the merge of a later task for its own, not for an unconfirmed commit under an earlier one', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const gate = deferred();
    fx.agent.script = script([['backend', '없음', 'a.txt'], ['backend', '없음', 'b.txt']], async (req, role) => {
      if (role !== 'implement') return undefined;
      fs.rmSync(path.join(req.cwd, 'src'), { recursive: true }); // The two must not conflict.
      if (taskOf(req) === 'T1') await gate.promise;
      return undefined;
    });
    fx.at('before', 'mergeTask', async () => {
      gate.resolve();
      await fx.until(firstRun(fx), (r) => taskIn(r, 'T1').status === 'merge_wait', 60_000);
    }, isMergeOf('T2'));
    let merge = '';
    fx.at('after', 'mergeTask', () => {
      merge = git(wtOf(fx, 'backend'), 'rev-parse', 'HEAD');
      fx.die();
    }, isMergeOf('T2'));
    const { id } = await start(fx);
    await fx.waitFor(() => merge !== '', 60_000);

    const next = restartMulti(t, fx);
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await next.until(id, (r) => r.status === 'done' || r.steps.implement.tasks!.T1.pause !== undefined, 60_000);
    assert.equal(taskIn(run, 'T1').pause, undefined);
    const { head } = next.look(id, 'backend');
    assert.deepEqual([taskIn(run, 'T1').mergeCommit, taskIn(run, 'T2').mergeCommit, next.repo(id, 'backend').confirmedHead], [head, merge, head]);
    assert.deepEqual([next.agent.calls.length, mergesOf(next, 'T1'), mergesOf(next, 'T2')], [0, 1, 0]);
  });

  test('a merge left half done in one repository is undone there, and the task is merged again', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const specs: Spec[] = [['backend'], ['frontend']];
    fx.agent.script = script(specs);
    let died = false;
    fx.at('before', 'mergeTask', (() => {
      git(wtOf(fx, 'backend'), 'merge', '-q', '--no-ff', '--no-commit', '-m', 'Merge T1: 작업 1', `flow/${firstRun(fx)}-T1`);
      fx.die();
      died = true;
    }), isMergeOf('T1'));
    const { id } = await start(fx);
    await fx.waitFor(() => died, 60_000);
    const next = restartMulti(t, fx);
    next.agent.script = script(specs);
    // The dead hub saved no handle of a call that may still have been running.
    next.store.update(id, (r) => { for (const a of r.steps.implement.attempts) a.termination = 'confirmed'; });
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await done(next, id);
    const { head, status, commits } = next.look(id, 'backend');
    assert.deepEqual([commits.toSorted(), status, taskIn(run, 'T1').mergeCommit], [['Merge T1: 작업 1', 'flow: T1 작업 1'], [], head]);
    await cleansUp(next, id);
  });

  test('a merge that a person is making is still there after the step goes on, and the step asks to finish it', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const specs: Spec[] = [['backend'], ['frontend']];
    fx.agent.script = script(specs);
    let died = false;
    fx.at('before', 'mergeTask', () => { fx.die(); died = true; }, isMergeOf('T1'));
    const { id } = await start(fx);
    await fx.waitFor(() => died, 60_000);
    const backend = wtOf(fx, 'backend');
    git(backend, 'checkout', '-q', '-b', 'side');
    commitFile(backend, 'side.txt', 'side\n');
    git(backend, 'checkout', '-q', `flow/${id}`);
    git(backend, 'merge', '-q', '--no-ff', '--no-commit', 'side');

    const next = restartMulti(t, fx);
    next.agent.script = script(specs);
    next.store.update(id, (r) => { for (const a of r.steps.implement.attempts) a.termination = 'confirmed'; });
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const stop = await strayOf(next, id, 'T1');
    assert.match(stop.repos[0].blocked!, /저장소 backend: 직접 하던 합치기/);
    assert.equal(git(backend, 'rev-parse', 'MERGE_HEAD'), git(backend, 'rev-parse', 'side'));

    git(backend, 'commit', '-qm', 'merged by hand');
    await recheck(next, id, 'T1');
    await strayOf(next, id, 'T1', stop.visit);
    await commitChanges(next, id, 'T1');
    await done(next, id);
    assert.ok(next.look(id, 'backend').commits.includes('merged by hand'));
  });

  test('nothing is merged into a run worktree that is not as the hub made it', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const gate = deferred();
    fx.agent.script = script([['backend'], ['frontend']], async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') await gate.promise;
      if (role === 'implement' && taskOf(req) === 'T1') git(wtOf(fx, 'backend'), 'checkout', '-q', '-b', 'elsewhere');
      return undefined;
    });
    const { id } = await start(fx);
    const [found] = (await strayOf(fx, id, 'T1')).repos;
    assert.match(found.blocked!, /^저장소 backend: 다른 브랜치를 쓰고 있음/);
    assert.deepEqual([found.head, found.tree], [undefined, undefined]);
    await assert.rejects(commitChanges(fx, id, 'T1'), /다른 브랜치를 쓰고 있음/);
    const { baseCommit } = fx.repo(id, 'backend');
    assert.deepEqual([mergesOf(fx, 'T1'), git(wtOf(fx, 'backend'), 'rev-parse', 'elsewhere')], [0, baseCommit]);
    gate.resolve();
    await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
    assert.equal(taskIn(fx.get(id), 'T2').status, 'merged');
    git(wtOf(fx, 'backend'), 'checkout', '-q', `flow/${id}`);
    await recheck(fx, id, 'T1');
    await done(fx, id);
    assert.equal(callsOf(fx, 'implement').length, 2);
  });

  for (const restarted of [false, true]) {
    test(`a task worktree on another branch is not committed to; the AI is not called again${restarted ? ' after a restart' : ''}`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf(REVIEWED, { onFail: { mode: 'retry', times: 2 } })] });
      const specs: Spec[] = [['backend'], ['frontend']];
      fx.agent.script = script(specs, (req, role) => {
        if (role === 'implement' && taskOf(req) === 'T1') git(req.cwd, 'checkout', '-q', '-b', 'elsewhere');
        return undefined;
      });
      const { id } = await start(fx);
      assert.match(await taskError(fx, id, 'T1'), /저장소 backend: 다른 브랜치를 쓰고 있음/);
      const stopped = await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
      const attempt = stopped.steps.implement.attempts.find((a) => a.taskId === 'T1')!;
      assert.deepEqual([attempt.pendingCommit, attempt.checkpoint.commits], ['flow: T1 작업 1', []]);
      assert.equal(taskIn(stopped, 'T2').status, 'merged');
      git(taskLocation(id, 'T1', 'backend').worktree, 'checkout', '-q', `flow/${id}-T1`);

      let on = fx;
      if (restarted) {
        await fx.engine.stop();
        on = restartMulti(t, fx);
        on.agent.script = script(specs);
        await on.engine.recover();
      }
      await retry(on, id, 'T1');
      const run = await done(on, id);
      assert.equal(callsOf(fx, 'implement').length + (restarted ? callsOf(on, 'implement').length : 0), 2);
      const ended = run.steps.implement.attempts.find((a) => a.taskId === 'T1' && a.role === 'implement')!;
      assert.deepEqual([ended.pendingCommit, ended.outcome, ended.checkpoint.commits.length], [undefined, 'completed', 1]);
      assert.ok(callsOf(on, 'review').some((req) => taskOf(req) === 'T1'));
      assert.deepEqual(on.look(id, 'backend').commits.toSorted(), ['Merge T1: 작업 1', 'flow: T1 작업 1']);
    });
  }

  test('a hub that died between a call and its commit commits in the task worktree, and confirmedHead waits for the merge', async (t) => {
    const fx = setupMulti(t, { defs: [defOf({ taskReview: { reviewers: [[{ ...CODEX_M }]], fixRounds: [{ upTo: 2, by: 'same' }], maxRework: 2 } })] });
    const specs: Spec[] = [['backend']];
    fx.agent.script = script(specs);
    let died = false;
    fx.at('before', 'commitAll', () => { fx.die(); died = true; });
    const { id } = await start(fx);
    await fx.waitFor(() => died, 60_000);
    const next = restartMulti(t, fx);
    let reviews = 0;
    const confirmed: Array<string | undefined> = [];
    next.agent.script = script(specs, (req, role) => {
      confirmed.push(next.repo(id, 'backend').confirmedHead);
      if (role === 'fix') put(req.cwd, 'fixed.txt', 'fixed\n');
      return role === 'review' && ++reviews === 1 ? REJECT : undefined;
    });
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await done(next, id);
    const { baseCommit } = next.repo(id, 'backend');
    assert.deepEqual([next.agent.roles(), confirmed], [['review', 'fix', 'review'], [baseCommit, baseCommit, baseCommit]]);
    const [built, fixed] = ['implement', 'fix'].map((role) => run.steps.implement.attempts.find((a) => a.role === role)!);
    assert.deepEqual([built.checkpoint.commits.length, fixed.checkpoint.base, fixed.checkpoint.commits.length], [1, built.checkpoint.commits[0], 1]);
    const again = callsOf(next, 'review').at(-1)!;
    assert.ok(again.brief.includes('fixed.txt') && !again.brief.includes('T1.txt'), again.brief);
    assert.equal(next.repo(id, 'backend').confirmedHead, next.look(id, 'backend').head);
  });

  for (const moved of [false, true]) {
    test(`a task worktree made but not recorded is ${moved ? 'kept when someone has committed there' : 'made again'}`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf()] });
      const specs: Spec[] = [['backend']];
      fx.agent.script = script(specs);
      let died = false;
      fx.at('after', 'createTaskWorktree', () => { fx.die(); died = true; });
      const { id } = await start(fx);
      await fx.waitFor(() => died, 60_000);
      const { worktree } = taskLocation(id, 'T1', 'backend');
      const saved = JSON.parse(fs.readFileSync(path.join(fx.runsDir, `${id}.json`), 'utf8')) as FlowRun;
      assert.deepEqual([taskIn(saved, 'T1').worktree, taskIn(saved, 'T1').headBefore], [undefined, saved.repos![0].baseCommit]);
      for (const folder of [tasksFolder(id), tasksFolder(id, 'backend'), worktree]) assert.ok(saved.folderIds![folder], folder);
      if (moved) commitFile(worktree, 'own.txt', 'own\n', 'own commit');

      const next = restartMulti(t, fx);
      let failed = !moved;
      next.agent.script = script(specs, (_req, role) => {
        if (role !== 'implement' || failed) return undefined;
        failed = true;
        return { status: 'failed', text: null, error: '끊김' };
      });
      await next.engine.recover();
      await next.engine.resolve(id, 'implement', 'retry');
      if (moved) {
        assert.match(await taskError(next, id, 'T1', false), /끊김/);
        await retry(next, id, 'T1'); // Calls the AI again: what is on the branch is not the task's work.
      }
      await done(next, id);
      assert.equal(callsOf(next, 'implement').length, moved ? 2 : 1);
      assert.deepEqual(next.look(id, 'backend').commits.toSorted(), ['Merge T1: 작업 1', 'flow: T1 작업 1', ...(moved ? ['own commit'] : [])]);
      assert.equal(next.calls.filter(({ op }) => op === 'createTaskWorktree').length, moved ? 0 : 1);
      await cleansUp(next, id);
    });
  }

  test('a task that changed nothing is not merged, and a folder that could not be removed is left to the cleanup', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['backend'], ['frontend']], (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T1') {
        fs.rmSync(path.join(req.cwd, 'src'), { recursive: true });
        fs.rmSync(path.join(req.cwd, 'T1.txt'));
      }
      return undefined;
    });
    fx.at('before', 'removeTaskWorktree', () => { throw new Error('사용 중'); }, (_repo, _run, taskId) => taskId === 'T2');
    const { id } = await start(fx);
    const run = await done(fx, id);
    assert.deepEqual([taskIn(run, 'T1').empty, mergesOf(fx, 'T1'), fx.look(id, 'backend').commits], [true, 0, []]);
    const left = taskLocation(id, 'T2', 'frontend').worktree;
    assert.deepEqual([fs.existsSync(left), run.folderIds![left] !== undefined], [true, true]);
    await cleansUp(fx, id);
  });
});
