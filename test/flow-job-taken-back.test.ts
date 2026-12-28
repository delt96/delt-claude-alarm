// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findRepo, recordedCommits } from '../src/flow/run-repos.js';
import type { FlowRun } from '../src/flow/types.js';
import { FAILED, approvalOf, jobPause, put, reportOf, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const lapses = (run: FlowRun) => run.decisions.filter((d) => d.action === 'approval_lapsed').length;
const pushCalls = (fx: JobFixture) => fx.jobCalls().filter(({ brief }) => brief.includes('push 단계에서 할 일'));
const answered = (comment: string) => new RegExp(`## 사용자의 답\\n${comment}\\n`);

describe('an approval that is taken back loses nothing', { concurrency: 4 }, () => {
  test('the answer of the person is in the brief once the push is approved again', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    await fx.runTo('push', { job: (_req, nth) => (nth === 0 ? { status: 'stopped', reason: 'fe도 올릴까요?' } : fx.push('be')) });
    fx.commit('be', 'by hand.txt');
    const photo = fx.attach();
    await fx.decide('push', 'job_answer', { comment: 'fe는 올리지 마라', photos: [photo] });
    const run = await fx.stopped();
    approvalOf(run);
    assert.deepEqual([lapses(run), run.steps.push.unheard?.reason, run.steps.push.unheard?.comment], [1, 'fe도 올릴까요?', 'fe는 올리지 마라']);

    await fx.approve(run.id);
    assert.equal(jobPause(await fx.stopped(), 'push').why, 'not_pushed');
    const [first, second] = pushCalls(fx);
    assert.equal(second.threadRef?.id, `thread-${fx.agent.calls.indexOf(first)}`);
    assert.match(second.brief, /# 앞 호출의 물음과 사용자의 답\n[^#]*## 멈춘 이유\nfe도 올릴까요\?\n\n## 사용자의 답\nfe는 올리지 마라\n/);
    assert.ok(second.brief.includes(photo));
    assert.equal(fx.run().steps.push.unheard, undefined);
  });

  test('the answer is kept until a call has had it, and a later one takes its place', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: (_req, nth) => {
      if (nth === 1) return FAILED;
      return nth === 4 ? fx.pushAll() : { status: 'stopped', reason: `물음 ${nth}` };
    } });
    fx.commit('be', 'one.txt');
    await fx.decide('push', 'job_answer', { comment: '첫 답' });
    approvalOf(await fx.stopped());
    // Taken back once more before any call.
    fx.atSave('after', (r) => r.steps.approve.status === 'done', () => fx.commit('be', 'two.txt'));
    await fx.approve(fx.run().id);
    assert.equal(lapses(await fx.stopped()), 2);
    approvalOf(fx.run());
    assert.equal(fx.run().steps.push.unheard?.comment, '첫 답');

    await fx.approve(fx.run().id);
    await fx.stopped();
    await fx.resolve('push', 'retry');
    assert.equal(jobPause(await fx.stopped(), 'push').reason, '물음 2');
    await fx.decide('push', 'job_answer', { comment: '둘째 답' });
    assert.equal(jobPause(await fx.stopped(), 'push').reason, '물음 3');
    fx.commit('be', 'three.txt');
    await fx.decide('push', 'job_answer', { comment: '셋째 답' });
    approvalOf(await fx.stopped());
    await fx.approve(fx.run().id);
    const done = await fx.stopped();
    assert.equal(done.status, 'done', JSON.stringify(done.steps.push.pause));

    const briefs = pushCalls(fx).map(({ brief }) => brief);
    const told = briefs.map((brief) => ['첫 답', '둘째 답', '셋째 답'].filter((comment) => answered(comment).test(brief)));
    assert.deepEqual(told, [[], ['첫 답'], ['첫 답'], ['둘째 답'], ['셋째 답']]);
    assert.match(briefs[4], /## 멈춘 이유\n물음 3\n/);
  });

  for (const repoIds of [['be'], ['be', 'fe']]) test(`what the call has committed is recorded as work of the run (${repoIds.length})`, async (t) => {
    const fx = setupJob(t, { repoIds });
    let own = '';
    await fx.runTo('push', { job: (_req, nth) => {
      if (nth > 0) return fx.pushAll();
      own = fx.commit('be', 'own.txt');
      put(fx.wt('be'), 'left.txt');
      return { status: 'stopped', reason: '?' };
    } });
    fs.rmSync(path.join(fx.wt('be'), 'left.txt'));
    await fx.decide('push', 'job_answer', { comment: '계속' });
    const run = await fx.stopped();
    approvalOf(run);
    assert.deepEqual([lapses(run), recordedCommits(run, 'be').has(own)], [1, true]);
    if (repoIds.length > 1) assert.equal(findRepo(run, 'be')!.confirmedHead, own);

    const done = await fx.goOn('push');
    assert.equal(done.status, 'done', JSON.stringify(done.steps.push.pause));
    const report = reportOf(fx, done);
    assert.match(report, /\| be \| origin main \| 올라감 \| 2개 \|/);
    assert.doesNotMatch(report, /기록하지 않은 커밋|섞여 있을 수 있음/);
  });

  test('a commit of the call that the person has thrown away holds nothing up', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: (_req, nth) => {
      if (nth > 0) return fx.pushAll();
      fx.commit('be', 'own.txt');
      return { status: 'stopped', reason: '?' };
    } });
    git(fx.wt('be'), 'reset', '-q', '--hard', 'HEAD~1');
    await fx.decide('push', 'job_answer', { comment: '계속' });
    const run = await fx.stopped();
    approvalOf(run);
    assert.equal(findRepo(run, 'be')!.confirmedHead, fx.head('be'));
    assert.equal((await fx.goOn('push')).status, 'done');
  });
});
