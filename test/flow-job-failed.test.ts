// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import { linearDef } from './helpers/flow-engine-fixture.js';
import { FAILED, approvalOf, failureOf, implementNode, jobNode, jobPause, put, setupJob } from './helpers/flow-job-fixture.js';

const SKIPS = linearDef('skips', [
  implementNode(), jobNode('test', false, { onFail: { mode: 'skip' } }), { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
], [['approve', 'implement']]);

describe('a call that ended without an answer is looked at before anything else', { concurrency: 4 }, () => {
  test('a push is told although a failure would skip the step, and without one it is skipped', async (t) => {
    const fx = setupJob(t, { defs: [SKIPS] });
    const run = await fx.runTo('test', { job: () => FAILED });
    approvalOf(run);
    assert.equal(run.steps.test.status, 'skipped');

    const early = await fx.runTo('test', { job: () => {
      fx.push('be');
      return FAILED;
    } });
    assert.equal(jobPause(early, 'test').why, 'pushed_early');
    assert.match(early.steps.test.attempts[0].error!, /연결이 끊김/);
  });

  test('so is a push of a call whose answer has another shape, and a changed source folder', async (t) => {
    const fx = setupJob(t, { defs: [SKIPS] });
    const run = await fx.runTo('test', { job: () => {
      fx.push('be');
      return { result: { structured: { status: 'done' } } };
    } });
    assert.equal(jobPause(run, 'test').why, 'pushed_early');
    assert.equal(run.steps.test.attempts[0].outcome, 'failed');

    const changed = await fx.runTo('test', { job: () => {
      put(fx.paths.fe, 'README.md', 'changed\n');
      return FAILED;
    } });
    assert.equal(changed.steps.test.pause?.kind, 'repo_changed');
  });

  test('a check of the hub that fails is not skipped over', async (t) => {
    const fx = setupJob(t, { defs: [SKIPS] });
    const run = await fx.runTo('test', { job: () => {
      fx.push('be');
      fx.at('before', 'snapshotRepo', () => { throw new Error('locked'); });
      return undefined;
    } });
    assert.match(failureOf(run, 'test').error, /locked/);
    assert.equal(jobPause(await fx.retry('test'), 'test').why, 'pushed_early');
    assert.equal(fx.jobCalls().length, 1);

    const other = await fx.runTo('test', { job: () => {
      fx.at('before', 'readStatus', () => { throw new Error('unreadable'); });
    } });
    assert.match(failureOf(other, 'test').error, /unreadable/);
  });

  test('a push is told before a wait for the limit that the call ran into', async (t) => {
    let used = 90;
    const fx = setupJob(t, { limitsFor: (ai) => (ai === 'claude' ? { fiveHour: { usedPercent: used, resetsAt: null }, updatedAt: 0 } : null) });
    const act = (push: boolean) => () => {
      if (push) fx.push('be');
      used = 100;
      return FAILED;
    };
    for (const push of [true, false]) {
      used = 90;
      const waiting = await fx.runTo('test', { job: act(push) });
      const { visit, kind } = waiting.steps.test.pause!;
      assert.equal(kind, 'limit_wait');
      await fx.engine.chooseLimit(waiting.id, 'test', { visit, action: 'ignore' });
      const run = await fx.goOn('test');
      assert.deepEqual([run.steps.test.attempts.length, run.steps.test.pause?.kind], [1, push ? 'job' : 'limit_wait']);
    }
  });

  test('a call whose end is not confirmed stays the stop, and the push is told with it', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => {
      fx.push('be');
      return { result: { ...FAILED.result, terminationConfirmed: false } };
    } });
    const { error } = failureOf(run, 'test');
    assert.match(error, /종료를 확인하지 못함\n[^]*be: origin main \(커밋 1개\)$/);
    assert.ok(run.steps.test.retryBlockedReason);
  });

  test('a remote that could not be read after it is told below the failure', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    const run = await fx.runTo('test', { job: () => {
      down = true;
      return FAILED;
    } });
    assert.deepEqual(failureOf(run, 'test').error.split('\n'), [
      'AI 호출 실패: 연결이 끊김', '원격을 읽지 못해, 승인 없이 올라간 커밋이 있는지 확인하지 못했다.', '- be: offline',
    ]);
    down = false;
    assert.equal(failureOf(await fx.retry('test'), 'test').error.split('\n').length, 3);
  });

  test('in a step that pushes it is told as not knowing whether the commits went up', async (t) => {
    const fx = setupJob(t, { remote: { readRemote: async () => ({ ok: false, error: 'offline' }) } });
    const run = await fx.runTo('push', { job: () => FAILED });
    assert.deepEqual(failureOf(run, 'push').error.split('\n'), [
      'AI 호출 실패: 연결이 끊김', '원격을 읽지 못해, 커밋이 올라갔는지 확인하지 못했다.', '- be: offline',
    ]);
  });
});
