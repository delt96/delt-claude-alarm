// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import { findRepo } from '../src/flow/run-repos.js';
import type { FlowDefinition } from '../src/flow/types.js';
import { FakeAgent, deferred, rejectsWith } from './helpers/flow-engine-fixture.js';
import { FAILED, FINISH, approvalOf, docOf, failureOf, jobPause, pushed, put, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';
import { restartMulti } from './helpers/flow-multi-fixture.js';

const CONDUCTED: FlowDefinition = { ...FINISH, conductor: { roles: [{ ai: 'claude' }], autoProceed: true } };
const threadOf = (fx: JobFixture, nth: number) => `thread-${fx.agent.calls.indexOf(fx.jobCalls()[nth])}`;
const whyOf = (fx: JobFixture, nodeId: string) => jobPause(fx.run(), nodeId).why;

describe('a stopped AI task goes on as the person chose', { concurrency: 4 }, () => {
  test('an answer goes on in the same session', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test', { job: (_req, nth) => (nth === 0 ? { status: 'stopped', reason: '어느 쪽인가요?' } : { summary: '왼쪽으로 함' }) });
    for (const comment of [undefined, ' \n']) await rejectsWith(fx.decide('test', 'job_answer', { comment }), 'bad_request');
    await fx.decide('test', 'job_answer', { comment: '왼쪽', photos: [fx.attach()] });
    const run = await fx.goOn('test');
    approvalOf(run);
    const [first, second] = fx.jobCalls();
    assert.deepEqual([first.threadRef, second.threadRef?.id, fx.jobCalls().length], [undefined, threadOf(fx, 0), 2]);
    assert.match(second.brief, /## 멈춘 이유\n어느 쪽인가요\?\n\n## 사용자의 답\n왼쪽\n/);
    assert.match(second.brief, /# 붙인 사진\n[^]*물음에 대한 답: 왼쪽\n- 사진 1: /);
    const { comment, photos } = run.decisions.find(({ action }) => action === 'job_answer')!;
    assert.deepEqual([comment, photos!.length, docOf(run, 'test').job!.answer.summary], ['왼쪽', 1, '왼쪽으로 함']);
  });

  test('retest goes back to the merge step, also with one repository pushed', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    fx.acts.test = () => { for (const repoId of ['be', 'fe']) fx.merge(repoId); };
    const theirs = fx.teammate('be');
    await fx.runTo('push', { job: (_req, nth) => {
      if (nth > 0) return fx.pushAll();
      fx.push('be');
      return { status: 'stopped', reason: 'fe에 새 커밋이 있음' };
    } });
    assert.deepEqual([whyOf(fx, 'push'), pushed(fx.run(), 'push')], ['stopped', [['be', 'pushed'], ['fe', 'not_pushed']]]);
    fx.teammate('be', 'late.txt');
    fx.teammate('fe');

    await fx.decide('push', 'job_retest');
    await fx.pauseOf(fx.run().id, 'approve');
    const again = fx.run();
    assert.equal(again.steps.test.attempts.length, 2);
    assert.deepEqual(again.decisions.filter(({ action, active }) => action === 'approve' && active), []);
    assert.deepEqual(again.decisions.filter(({ action }) => action === 'job_retest').map(({ nodeId, reworkTo }) => [nodeId, reworkTo]), [['push', 'test']]);
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps[run.current ?? 'push'].pause));
    assert.deepEqual([fx.remoteHead('be'), fx.remoteHead('fe')], [fx.head('be'), fx.head('fe')]);
    assert.equal(findRepo(run, 'be')!.mergedUpstream, theirs);
  });

  test('retest is offered at the approval as well, and only where a merge step comes before', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test', { job: (_req, nth) => (nth === 0 ? { status: 'stopped', reason: '?' } : undefined) });
    await rejectsWith(fx.decide('test', 'job_retest'), 'bad_request');
    await fx.decide('test', 'job_answer', { comment: '계속' });
    approvalOf(await fx.goOn('test'));
    fx.teammate('be');
    await fx.decide('approve', 'job_retest');
    approvalOf(await fx.goOn('test'));
    assert.deepEqual([fx.jobCalls().length, fx.run().steps.implement.attempts.length], [3, 1]);
    assert.doesNotMatch(fx.jobCalls()[2].brief, /# 이어서 하기/);
  });

  test('only the remote is read again', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    await fx.runTo('push', { job: () => {
      fx.pushAll();
      down = true;
    } });
    assert.equal(whyOf(fx, 'push'), 'not_pushed');
    const calls = fx.agent.calls.length;
    await fx.resolve('push', 'recheck');
    await fx.goOn('push');
    assert.equal(whyOf(fx, 'push'), 'not_pushed');
    down = false;
    await fx.resolve('push', 'recheck');
    const run = await fx.goOn('push');
    assert.deepEqual([run.status, fx.agent.calls.length, pushed(run, 'push')[0]], ['done', calls, ['be', 'pushed']]);
  });

  test('another try pushes what is left in the same session', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    await fx.runTo('push', { job: (_req, nth) => fx.push(nth === 0 ? 'be' : 'fe') });
    assert.equal(whyOf(fx, 'push'), 'not_pushed');
    const run = await fx.retry('push');
    const [, first, second] = fx.jobCalls();
    assert.deepEqual([run.status, second.threadRef?.id], ['done', threadOf(fx, 1)]);
    assert.match(second.brief, /# 이어서 하기\n[^]*- be: 올라감 [^]*- fe: 올라가지 않음 /);
    assert.doesNotMatch(first.brief, /# 이어서 하기/);
  });

  test('going on from a changed source still checks the push', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => put(fx.paths.fe, 'README.md', 'mine\n') });
    assert.equal(fx.run().steps.push.pause?.kind, 'repo_changed');
    await fx.decide('push', 'continue');
    await fx.goOn('push');
    assert.equal(whyOf(fx, 'push'), 'not_pushed');
    assert.equal(fx.jobCalls().length, 2);

    // Only what was there then is accepted.
    fx.acts.push = () => {
      put(fx.paths.fe, 'README.md', 'again\n');
      fx.pushAll();
    };
    const again = await fx.retry('push');
    assert.equal(again.steps.push.pause?.kind, 'repo_changed');
    await fx.decide('push', 'continue');
    assert.equal((await fx.goOn('push')).status, 'done');
  });

  test('a stop takes only what the person can choose there', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => ({ status: 'stopped', reason: '?' }) });
    const refused = async (choices: string[]) => {
      const before = fx.run().steps.push.pause;
      for (const choice of choices) {
        const answer = ['recheck', 'retry', 'skip'].includes(choice) ? fx.resolve('push', choice as 'skip') : fx.decide('push', choice as 'continue', { comment: 'x' });
        await rejectsWith(answer, 'bad_request');
      }
      assert.deepEqual(fx.run().steps.push.pause, before);
    };
    await refused(['recheck', 'retry', 'continue', 'proceed', 'approve']);
    fx.acts.push = () => undefined;
    await fx.decide('push', 'job_answer', { comment: '계속' });
    await fx.goOn('push');
    assert.equal(whyOf(fx, 'push'), 'not_pushed');
    await refused(['job_answer', 'job_retest', 'continue']);
    await fx.resolve('push', 'abort');
    assert.equal(fx.run().status, 'aborted');

    const early = setupJob(t);
    await early.runTo('test', { job: () => early.push('be') });
    const { pause } = early.run().steps.test;
    for (const choice of ['recheck', 'retry', 'skip'] as const) await rejectsWith(early.resolve('test', choice), 'bad_request');
    for (const choice of ['job_answer', 'job_retest'] as const) await rejectsWith(early.decide('test', choice, { comment: 'x' }), 'bad_request');
    assert.deepEqual(early.run().steps.test.pause, pause);
  });

  test('the conductor is never asked about these stops', async (t) => {
    const fx = setupJob(t, { defs: [CONDUCTED] });
    const asked = () => fx.agent.calls.filter(({ brief }) => brief.includes('# 물음: ') && !brief.includes('# 물음: 작업 브리프 보강')).length;
    await fx.runTo('push', { job: (_req, nth) => (nth === 0 ? { status: 'stopped', reason: '?' } : nth === 1 ? FAILED : undefined) });
    assert.equal(whyOf(fx, 'push'), 'stopped');
    await fx.decide('push', 'job_answer', { comment: '계속' });
    assert.equal(failureOf(await fx.goOn('push'), 'push').person, true);
    await fx.retry('push');
    assert.equal(whyOf(fx, 'push'), 'not_pushed');
    await fx.waitFor(() => !fx.engine.hasLiveWork());
    assert.deepEqual([asked(), fx.run().steps.push.pause!.opinion], [0, undefined]);
    // Nor can the AI ask the conductor by itself: its questions are for the person.
    for (const { brief } of fx.jobCalls()) assert.doesNotMatch(brief, /# 다른 모델에게 묻기|flow ask/);
  });

  test('a hub that died in the call reads the remote before the next one', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    const called = deferred();
    await fx.runTo('test');
    fx.acts.push = async (req) => {
      fx.push('be');
      called.resolve();
      return { result: await FakeAgent.untilAborted(req) };
    };
    await fx.approve(fx.run().id);
    await called.promise;
    await fx.engine.stop();

    const { id } = fx.run();
    const next = restartMulti(t, fx);
    next.setPolicy({ allowAiWork: true });
    await next.engine.recover();
    const { pause, job } = next.get(id).steps.push;
    assert.deepEqual([pause?.kind, job!.push], ['recovery', undefined]);
    next.agent.script = (req) => {
      assert.match(req.brief, /- be: 올라감 [^]*- fe: 올라가지 않음 /);
      fx.push('fe');
      return undefined;
    };
    await next.engine.resolve(id, 'push', 'retry');
    const done = await next.until(id, (r) => r.finishedAt !== undefined || r.steps.push.pause !== undefined, 120_000);
    assert.deepEqual([done.status, next.agent.calls.length], ['done', 1]);
  });
});

test('an AI task can be the place to go back to, but never over a push', async (t) => {
  const fx = setupJob(t);
  const { artifactVersion } = approvalOf(await fx.runTo('test'));
  await rejectsWith(fx.decide('approve', 'reject', { artifactVersion, comment: '다시', reworkTo: 'push' }), 'bad_request');
  await fx.decide('approve', 'reject', { artifactVersion, comment: '테스트를 더 돌려라', reworkTo: 'test' });
  approvalOf(await fx.goOn('test'));
  assert.deepEqual([fx.run().steps.implement.attempts.length, fx.jobCalls().length], [1, 2]);
  assert.match(fx.jobCalls()[1].brief, /테스트를 더 돌려라/);
});
