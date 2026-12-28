// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import { findRepo } from '../src/flow/run-repos.js';
import {
  REVIEWED, approvalOf, docOf, jobPause, playMergeReviews, pushed, reviewed, sendBack, setupJob, solve, type JobFixture,
} from './helpers/flow-job-fixture.js';

const whyOf = (fx: JobFixture, nodeId: string) => jobPause(fx.run(), nodeId).why;

describe('going on after an early push', { concurrency: 4 }, () => {
  test('going on after an early push records it', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    const { reviews } = playMergeReviews(fx);
    const theirs = fx.teammate('be', 'be.txt', 'theirs\n');
    await fx.runTo('test', { job: (_req, nth) => {
      if (nth > 0) return;
      solve(fx, 'be');
      fx.push('be');
    } });
    assert.equal(whyOf(fx, 'test'), 'pushed_early');
    assert.equal(findRepo(fx.run(), 'be')!.pushed, undefined);
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    const { pushed: sent, mergedUpstream, mergedPastPush } = findRepo(run, 'be')!;
    assert.deepEqual([sent, mergedUpstream, mergedPastPush], [fx.head('be'), theirs, undefined]);
    assert.equal(findRepo(run, 'fe')!.pushed, undefined);
    assert.equal(run.decisions.find(({ action }) => action === 'continue')!.detail, `승인 없이 올라간 커밋을 두고 진행: be(origin main ${fx.remoteHead('be').slice(0, 12)})`);
    // What it merged is still told apart, so the conflict it solved is reviewed.
    assert.deepEqual([fx.jobCalls().length, reviews.length, docOf(run, 'test').job!.merges[0].conflicts], [1, 1, 1]);
    assert.deepEqual((await fx.preview()).repos.map(({ status, commits }) => [status, commits.length]), [['pushed', 0], ['none', 0]]);

    fx.teammate('be', 'later.txt');
    fx.acts.test = () => { fx.merge('be'); };
    approvalOf(await sendBack(fx));
    assert.doesNotMatch(reviewed(fx), /^- [0-9a-f]{12} team:/m);
  });

  test('a part that went up is recorded without what stands on it, and another early push stops again', async (t) => {
    const fx = setupJob(t);
    let sent = '';
    await fx.runTo('test', { job: (_req, nth) => {
      if (nth === 0) {
        sent = fx.head('be');
        fx.push('be');
        fx.commit('be', 'more.txt');
        return { status: 'stopped', reason: '계속할까요?' };
      }
      fx.commit('be', 'third.txt');
      fx.push('be');
      return undefined;
    } });
    await fx.decide('test', 'continue');
    await fx.goOn('test');
    assert.deepEqual([whyOf(fx, 'test'), findRepo(fx.run(), 'be')!.pushed], ['stopped', sent]);
    await fx.decide('test', 'job_answer', { comment: '계속' });
    await fx.goOn('test');
    assert.deepEqual([whyOf(fx, 'test'), findRepo(fx.run(), 'be')!.pushed], ['pushed_early', sent]);
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.deepEqual([findRepo(run, 'be')!.pushed, fx.jobCalls().length], [fx.head('be'), 2]);
  });

  test('a repository that the run has not changed took over the commits of others', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    const { reviews } = playMergeReviews(fx);
    let theirs = '';
    await fx.runTo('test', { job: () => {
      theirs = fx.teammate('fe');
      fx.forward('fe');
    } });
    assert.deepEqual([whyOf(fx, 'test'), jobPause(fx.run(), 'test').push!.map(({ repoId }) => repoId)], ['pushed_early', ['fe']]);
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    const { pushed: sent, mergedUpstream } = findRepo(run, 'fe')!;
    assert.deepEqual([sent, mergedUpstream, pushed(run, 'test')[1], reviews.length], [undefined, theirs, ['fe', 'none'], 0]);
  });

  test('a push found with the remote unread at the end is let be as it was at the start', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    fx.atSave('after', (r) => r.steps.implement.status === 'done', () => fx.push('be'));
    await fx.runTo('test', { job: () => { down = true; } });
    assert.equal(whyOf(fx, 'test'), 'pushed_early');
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.equal(findRepo(run, 'be')!.pushed, fx.head('be'));
  });

  test('commits of others on top of an early push are not taken for the main it merged', async (t) => {
    const fx = setupJob(t);
    fx.atSave('after', (r) => r.steps.implement.status === 'done', () => {
      fx.push('be');
      fx.teammate('be');
    });
    await fx.runTo('test', { job: () => { fx.forward('be'); } });
    assert.equal(whyOf(fx, 'test'), 'pushed_early');
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    const { pushed: sent, mergedUpstream, mergedPastPush } = findRepo(run, 'be')!;
    assert.deepEqual([sent, mergedUpstream, mergedPastPush, pushed(run, 'test')[0]], [fx.head('be'), undefined, true, ['be', 'pushed']]);
  });
});
