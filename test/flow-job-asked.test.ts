// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowRun, JobAnswer } from '../src/flow/types.js';
import { approvalOf, jobPause, setupJob } from './helpers/flow-job-fixture.js';

const TESTS: JobAnswer['tests'] = [{ repoId: 'be', name: 'unit', result: 'fail', note: '3 of 40' }];
const askedIn = (run: FlowRun, action: string) => run.decisions.filter((d) => d.action === action).map(({ asked }) => asked);

describe('what a stopped AI had said stays with the decision', { concurrency: 4 }, () => {
  test('with the answer, and with the approval that is taken back after it', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: (_req, nth) => (nth === 0 ? { status: 'stopped', reason: '테스트가 실패했다. 계속할까요?', tests: TESTS } : fx.pushAll()) });
    assert.equal(jobPause(fx.run(), 'push').why, 'stopped');
    fx.commit('be', 'by hand.txt');
    await fx.decide('push', 'job_answer', { comment: '고쳤다. 계속해라' });
    approvalOf(await fx.stopped());
    const asked = { reason: '테스트가 실패했다. 계속할까요?', tests: TESTS };
    assert.deepEqual([askedIn(fx.run(), 'job_answer'), askedIn(fx.run(), 'approval_lapsed')], [[asked], [asked]]);
    assert.equal(fx.run().steps.push.job, undefined);
    assert.equal((await fx.goOn('push')).status, 'done');
  });

  test('with another test, and in the words of its report when it gave no reason', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => ({ status: 'stopped', summary: '합치지 못했다', reason: ' ', tests: [] }) });
    await fx.decide('push', 'job_retest');
    approvalOf(await fx.stopped());
    assert.deepEqual(askedIn(fx.run(), 'job_retest'), [{ reason: '합치지 못했다', tests: [] }]);
    await fx.decide('approve', 'job_retest');
    approvalOf(await fx.stopped());
    assert.deepEqual(askedIn(fx.run(), 'job_retest')[1], undefined);
  });

  test('an approval that is taken back before any call has nothing of it', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    fx.atSave('after', (r) => r.steps.approve.status === 'done', () => { fx.commit('be', 'late.txt'); });
    fx.acts.push = () => fx.pushAll();
    await fx.approve(fx.run().id);
    approvalOf(await fx.stopped());
    assert.deepEqual(askedIn(fx.run(), 'approval_lapsed'), [undefined]);
  });
});
