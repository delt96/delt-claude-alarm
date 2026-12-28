// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import { findRepo } from '../src/flow/run-repos.js';
import type { FlowRun } from '../src/flow/types.js';
import { FakeAgent, deferred, linearDef, type SetupOptions } from './helpers/flow-engine-fixture.js';
import {
  CODEX_M, FAILED, FINISH, approvalOf, failureOf, implementNode, jobNode, jobPause, put, sendBack, setupJob, startMerge, type JobFixture,
} from './helpers/flow-job-fixture.js';
import { git, restartMulti } from './helpers/flow-multi-fixture.js';

const APPROVE = { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } } as const;
const SKIPS = linearDef('skips', [implementNode(), jobNode('test', false, { onFail: { mode: 'skip' } }), { ...APPROVE }], [['approve', 'implement']]);

const detailOf = (run: FlowRun, nodeId: string) => run.decisions.findLast(({ action, nodeId: at }) => action === 'skip' && at === nodeId)?.detail;
function shaky() {
  const net = { down: false };
  const remote: SetupOptions['remote'] = { readRemote: async (...args) => (net.down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) };
  return { net, remote };
}

/** Starts a run whose hub dies in the first call of a step, after act, and gives the hub that comes after it. */
async function dieIn(t: TestContext, fx: JobFixture, nodeId: string, act: () => void, over: SetupOptions = {}) {
  const called = deferred();
  fx.acts[nodeId] = async (req) => {
    act();
    called.resolve();
    return { result: await FakeAgent.untilAborted(req) };
  };
  const going = fx.runTo(nodeId);
  await called.promise;
  await fx.engine.stop();
  await going;
  const next = restartMulti(t, fx, over);
  next.setPolicy({ allowAiWork: true });
  await next.engine.recover();
  const { id } = fx.run();
  const stopped = (r: FlowRun) => r.finishedAt !== undefined || (r.current !== null && r.steps[r.current].pause !== undefined);
  return {
    next,
    id,
    async resolve(action: 'skip' | 'retry') {
      await next.engine.resolve(id, nodeId, action, { visit: next.get(id).steps[nodeId].pause!.visit });
      return next.until(id, stopped, 120_000);
    },
    async goOn() {
      await next.engine.decide(id, { nodeId, visit: next.get(id).steps[nodeId].pause!.visit, action: 'continue' });
      return next.until(id, stopped, 120_000);
    },
  };
}

describe('an AI task that is left out', { concurrency: 4 }, () => {
  test('skipping a push shows what is left out', async (t) => {
    const { net, remote } = shaky();
    const fx = setupJob(t, { changed: ['be', 'fe'], remote });
    await fx.runTo('push', { job: () => fx.push('be') });
    assert.deepEqual(jobPause(fx.run(), 'push').push!.map(({ repoId, status }) => [repoId, status]), [['be', 'pushed'], ['fe', 'not_pushed']]);
    const calls = fx.agent.calls.length;
    await fx.resolve('push', 'skip');
    const run = await fx.goOn('push');
    assert.deepEqual([run.status, run.steps.push.status, fx.agent.calls.length], ['done', 'skipped', calls]);
    assert.match(detailOf(run, 'push')!, /올라가지 않음: fe$/);
    assert.equal(findRepo(run, 'be')!.pushed, fx.head('be'));

    net.down = true;
    const other = setupJob(t, { remote });
    await other.runTo('push', { job: () => ({ status: 'stopped', reason: '원격에 닿지 않음\n다음 줄' }) });
    await other.resolve('push', 'skip');
    assert.match(detailOf(await other.goOn('push'), 'push')!, /원격에 닿지 않음.*원격을 확인하지 못함: be$/);
  });

  test('skipped after the hub died in the call, a push of that call is told first', async (t) => {
    const fx = setupJob(t);
    const { next, id, resolve, goOn } = await dieIn(t, fx, 'test', () => fx.push('be'));
    assert.deepEqual([next.get(id).steps.test.pause?.kind, next.get(id).steps.test.job!.push], ['recovery', undefined]);
    assert.equal(jobPause(await resolve('skip'), 'test').why, 'pushed_early');
    const run = await goOn();
    approvalOf(run);
    assert.deepEqual([run.steps.test.status, next.agent.calls.length, findRepo(run, 'be')!.pushed], ['skipped', 0, fx.head('be')]);
    assert.match(detailOf(run, 'test')!, /^중단된 뒤 건너뜀/);
  });

  test('so is one of a failed call that was seen only later, and the try after a refused skip calls again', async (t) => {
    const { net, remote } = shaky();
    const fx = setupJob(t, { remote });
    await fx.runTo('test', { job: (_req, nth) => {
      if (nth > 0) return undefined;
      net.down = true;
      fx.push('be');
      return FAILED;
    } });
    failureOf(fx.run(), 'test');
    net.down = false;
    await fx.resolve('test', 'skip');
    assert.equal(jobPause(await fx.goOn('test'), 'test').why, 'pushed_early');
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.deepEqual([run.steps.test.status, fx.jobCalls().length], ['skipped', 1]);

    const other = setupJob(t);
    await other.runTo('test', { job: (_req, nth) => (nth === 0 ? FAILED : undefined) });
    other.atSave('after', (r) => r.steps.test.job?.skip !== undefined, () => other.engine.stop());
    await other.resolve('test', 'skip');
    const next = restartMulti(t, other);
    next.setPolicy({ allowAiWork: true });
    await next.engine.recover();
    const { id } = other.run();
    await next.engine.resolve(id, 'test', 'retry');
    const done = await next.until(id, (r) => r.steps.approve.pause !== undefined, 120_000);
    assert.deepEqual([done.steps.test.status, next.agent.calls.length], ['done', 1]);
  });

  test('that the remote could not be read is told with the skip, also with one the hub made by itself', async (t) => {
    const { net, remote } = shaky();
    const fx = setupJob(t, { remote });
    const down = await dieIn(t, fx, 'test', () => { net.down = true; }, { remote });
    const run = await down.resolve('skip');
    approvalOf(run);
    assert.match(detailOf(run, 'test')!, /원격을 확인하지 못함: be$/);

    net.down = false;
    const auto = setupJob(t, { defs: [SKIPS], remote });
    const skipped = await auto.runTo('test', { job: () => {
      net.down = true;
      return FAILED;
    } });
    approvalOf(skipped);
    assert.match(detailOf(skipped, 'test')!, /^실패해 자동으로 건너뜀\(.*연결이 끊김\).*원격을 확인하지 못함: be$/);
  });
});

describe('a merge that an AI task left half done', { concurrency: 4 }, () => {
  const planned = (mode: 'sequential' | 'parallel') => linearDef(`planned-${mode}`, [
    { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } }, { ...implementNode(), implement: { mode } },
    jobNode('test', false), { ...APPROVE }, jobNode('push', true),
  ], [['approve', 'implement']]);
  const PLAN = '### T1: 작업\n본문\n저장소: be\n의존: 없음\n파일: be.txt\n완료 조건: 끝남';

  for (const [name, repoIds, def] of [
    ['one repository', ['be'], FINISH], ['two', ['be', 'fe'], FINISH], ['two with tasks in order', ['be', 'fe'], planned('sequential')],
    ['two with tasks side by side', ['be', 'fe'], planned('parallel')], ['one with tasks side by side', ['be'], planned('parallel')],
  ] as const) {
    test(`it is kept when the run goes back to the implementation, which waits for the person (${name})`, async (t) => {
      const fx = setupJob(t, { repoIds: [...repoIds], defs: [def] });
      const work = fx.agent.script;
      fx.agent.script = (req, role, index) => {
        if (role === 'plan') return { text: repoIds.length > 1 ? PLAN : PLAN.replace('저장소: be\n', '') };
        if (role !== 'implement') return work(req, role, index);
        // A task side by side has a worktree of its own.
        put(def === FINISH ? fx.wt('be') : req.cwd, 'be.txt', 'work\n');
        return undefined;
      };
      await fx.runTo('test', { job: (_req, nth) => {
        if (nth > 0) return undefined;
        fx.teammate('be', 'be.txt', 'theirs\n');
        startMerge(fx, 'be');
        return { status: 'stopped', reason: '어느 쪽인가요?' };
      } });
      const head = fx.head('be');
      await fx.resolve('test', 'skip');
      approvalOf(await fx.goOn('test'));
      const calls = fx.agent.calls.length;
      const { person, error } = failureOf(await sendBack(fx), 'implement');
      assert.equal(person, true);
      assert.ok(error.includes('끝나지 않은 병합') && error.includes(fx.wt('be')), error);
      assert.deepEqual([fx.agent.calls.length, fx.head('be')], [calls, head]);
      assert.match(git(fx.wt('be'), 'status'), /unmerged paths/i);

      git(fx.wt('be'), 'merge', '--abort');
      await fx.resolve('implement', 'retry');
      const run = await fx.goOn('test');
      approvalOf(run);
      assert.equal(run.steps.test.status, 'done');
      assert.ok(fx.agent.calls.length > calls);
    });
  }
});
