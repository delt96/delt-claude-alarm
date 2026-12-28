// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import type { FlowRun, Pause } from '../src/flow/types.js';
import { FakeAgent, deferred, linearDef } from './helpers/flow-engine-fixture.js';
import { FAILED, approvalOf, dieIn, implementNode, jobNode, jobPause, put, setupJob, startMerge } from './helpers/flow-job-fixture.js';

const SKIPS = linearDef('skips', [
  implementNode(), jobNode('test', false, { onFail: { mode: 'skip' } }), { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
], [['approve', 'implement']]);

const UNCHECKED = '푸시 상태를 확인하지 못함';
const last = (run: FlowRun, action: string) => run.decisions.findLast((d) => d.action === action)!;
const changeOf = (run: FlowRun) => run.steps.test.pause as Extract<Pause, { kind: 'repo_changed' }>;

describe('a run that ends with a call nobody has looked at says so', { concurrency: 4 }, () => {
  for (const action of ['abort', 'cancel', 'release'] as const) {
    test(`${action} after the hub died in the call`, async (t) => {
      const fx = setupJob(t);
      const { next, id, resolve } = await dieIn(t, fx, 'test', () => fx.push('be'));
      if (action === 'abort') await resolve('abort');
      else if (action === 'cancel') await next.engine.cancel(id);
      else {
        next.store.update(id, (r) => { r.steps.test.attempts.at(-1)!.termination = 'unconfirmed'; });
        await next.engine.decide(id, { nodeId: 'test', visit: next.get(id).steps.test.pause!.visit, action: 'release' });
      }
      const run = next.get(id);
      assert.notEqual(run.finishedAt, undefined);
      assert.equal(last(run, action).detail, UNCHECKED);
    });
  }

  test('a run cancelled in the call says so, one that was looked at does not', async (t) => {
    const fx = setupJob(t);
    const called = deferred();
    const going = fx.runTo('test', { job: async (req) => {
      called.resolve();
      return { result: await FakeAgent.untilAborted(req) };
    } });
    await called.promise;
    await fx.engine.cancel(fx.run().id);
    await going;
    assert.equal(last(fx.run(), 'cancel').detail, UNCHECKED);

    await fx.runTo('test', { job: () => ({ status: 'stopped', reason: '?' }) });
    await fx.resolve('test', 'abort');
    assert.equal(last(fx.run(), 'abort').detail, undefined);
    await fx.runTo('implement', { job: undefined });
    await fx.engine.cancel(fx.run().id);
    assert.equal(last(fx.run(), 'cancel').detail, undefined);
  });

  test('a step skipped by itself over an error of the hub says so', async (t) => {
    const fx = setupJob(t, { defs: [SKIPS] });
    fx.atSave('before', (r) => r.steps.test.job?.answer !== undefined, () => { throw new Error('disk full'); });
    const run = await fx.runTo('test', { job: () => fx.push('be') });
    approvalOf(run);
    assert.equal(run.steps.test.status, 'skipped');
    assert.match(last(run, 'skip').detail!, new RegExp(`disk full.* · ${UNCHECKED}$`));
  });
});

describe('a source folder that changed hides no push', { concurrency: 4 }, () => {
  test('both are told in one stop, and each is let be by itself', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => {
      put(fx.paths.fe, 'README.md', 'changed\n');
      fx.push('be');
    } });
    const pause = changeOf(run);
    assert.equal(pause.kind, 'repo_changed');
    assert.deepEqual([pause.repos!.map(({ repoId }) => repoId), pause.pushedEarly!.map(({ repoId, remote }) => [repoId, remote])], [['fe'], [['be', fx.remoteHead('be')]]]);
    assert.deepEqual(run.steps.test.job!.push!.map(({ status }) => status), ['pushed', 'none']);
    await fx.decide('test', 'continue');
    assert.equal(jobPause(await fx.goOn('test'), 'test').why, 'pushed_early');
    await fx.decide('test', 'continue');
    approvalOf(await fx.goOn('test'));

    const other = await fx.runTo('test', { job: () => put(fx.paths.fe, 'README.md', 'again\n') });
    assert.deepEqual([changeOf(other).kind, changeOf(other).pushedEarly, other.steps.test.job!.push!.length], ['repo_changed', undefined, 2]);
  });

  test('what was read before is not shown as the present state when nothing can be read now', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test', { job: () => ({ status: 'stopped', reason: '?' }) });
    assert.equal(fx.run().steps.test.job!.push!.length, 2);
    put(fx.paths.fe, 'README.md', 'changed\n');
    fx.at('before', 'headOf', () => { throw new Error('locked'); });
    await fx.decide('test', 'job_answer', { comment: '계속' });
    const run = await fx.stopped();
    assert.deepEqual([changeOf(run).kind, changeOf(run).unread, changeOf(run).pushedEarly, run.steps.test.job!.push], ['repo_changed', undefined, undefined, undefined]);
    await fx.resolve('test', 'abort');
    assert.equal(last(fx.run(), 'abort').detail, UNCHECKED);
  });

  test('a remote that could not be read is told in the stop, and by what ends the run there', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    const act = (change: boolean) => () => {
      if (change) put(fx.paths.fe, 'README.md', `changed ${fx.run().id}\n`);
      down = true;
      return { status: 'stopped' as const, reason: '?' };
    };
    for (const [change, end] of [[true, 'abort'], [false, 'cancel']] as const) {
      down = false;
      const run = await fx.runTo('test', { job: act(change) });
      if (change) assert.deepEqual([changeOf(run).pushedEarly, changeOf(run).unread!.map(({ repoId, error }) => [repoId, error])], [undefined, [['be', 'offline']]]);
      if (end === 'abort') await fx.resolve('test', 'abort');
      else await fx.engine.cancel(run.id);
      assert.equal(last(fx.run(), end).detail, '원격을 확인하지 못함: be');
    }

    down = false;
    const failed = await fx.runTo('test', { job: () => {
      act(true)();
      return { result: { ...FAILED.result, terminationConfirmed: false } };
    } });
    const { pause } = failed.steps.test;
    assert.ok(pause?.kind === 'failure');
    assert.match(pause.error, /원래 폴더가 단계를 시작할 때와 다름\n원격을 읽지 못해, 승인 없이 올라간 커밋이 있는지 확인하지 못했다\.\n- be: offline$/);
  });

  test('a call that failed as well tells all of it, also when its end is not confirmed', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => {
      put(fx.paths.fe, 'README.md', 'changed\n');
      fx.push('be');
      return { result: { ...FAILED.result, terminationConfirmed: false } };
    } });
    const { pause } = run.steps.test;
    assert.ok(pause?.kind === 'failure');
    assert.match(pause.error, /원래 폴더가 단계를 시작할 때와 다름\n.*반영 대상 브랜치에 있음\nbe: origin main \(커밋 1개\)$/);
  });

  test('a step skipped after the hub died tells of the folder that its call changed', async (t) => {
    const fx = setupJob(t);
    const { next, resolve, goOn } = await dieIn(t, fx, 'test', () => {
      put(fx.paths.fe, 'README.md', 'changed\n');
      startMerge(fx, 'be');
    });
    const run = await resolve('skip');
    assert.equal(changeOf(run)?.kind, 'repo_changed', JSON.stringify(run.steps.test.pause));
    const after = await goOn();
    approvalOf(after);
    assert.deepEqual([after.steps.test.status, next.agent.calls.length], ['skipped', 0]);
  });
});
