// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findRepo } from '../src/flow/run-repos.js';
import { FakeAgent, deferred } from './helpers/flow-engine-fixture.js';
import { approvalOf, asked, failureOf, jobPause, put, reportOf, setupJob, showsOwn } from './helpers/flow-job-fixture.js';

const MAY_BE_MIXED = /합친 다른 사람의 변경이 섞여 있을 수 있음/;

describe('what an AI task merged is known although its work was not recorded', { concurrency: 4 }, () => {
  test('after a stop with a question, for a run that is cancelled', async (t) => {
    const fx = setupJob(t);
    const theirs = fx.teammate('be');
    await fx.runTo('test', { job: () => {
      fx.merge('be');
      return { status: 'stopped', reason: '계속할까요?' };
    } });
    assert.deepEqual([jobPause(fx.run(), 'test').why, findRepo(fx.run(), 'be')!.mergedUpstream], ['stopped', undefined]);
    await fx.engine.cancel(fx.run().id);
    assert.equal(findRepo(fx.run(), 'be')!.mergedUpstream, theirs);
    const brief = await asked(fx);
    showsOwn(brief, 'cancelled');
    assert.doesNotMatch(brief, MAY_BE_MIXED);
  });

  test('after a folder that was not finished, for a step that is skipped', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    const theirs = fx.teammate('be');
    await fx.runTo('test', { job: () => {
      fx.merge('be');
      put(fx.wt('be'), 'left.txt');
    } });
    assert.match(failureOf(fx.run(), 'test').error, /left\.txt/);
    await fx.resolve('test', 'skip');
    const skipped = await fx.goOn('test');
    approvalOf(skipped);
    assert.deepEqual([skipped.steps.test.status, findRepo(skipped, 'be')!.mergedUpstream], ['skipped', theirs]);
    fx.acts.push = () => {
      fs.rmSync(path.join(fx.wt('be'), 'left.txt'));
      fx.pushAll();
    };
    const run = await fx.goOn('report');
    assert.equal(run.status, 'done', JSON.stringify(run.steps[run.current ?? 'push'].pause));
    showsOwn(reportOf(fx, run), 'report');
  });

  test('after an early push, for a run that is ended there', async (t) => {
    const fx = setupJob(t);
    const theirs = fx.teammate('be');
    await fx.runTo('test', { job: () => {
      fx.merge('be');
      fx.push('be');
    } });
    assert.equal(jobPause(fx.run(), 'test').why, 'pushed_early');
    await fx.resolve('test', 'abort');
    const { mergedUpstream, pushed } = findRepo(fx.run(), 'be')!;
    assert.deepEqual([mergedUpstream, pushed], [theirs, undefined]);
    showsOwn(await asked(fx), 'ended');
  });

  test('a run cancelled in the call says that the changes of others may be among its own', async (t) => {
    const fx = setupJob(t);
    fx.teammate('be');
    const merged = deferred();
    const going = fx.runTo('test', { job: async (req) => {
      fx.merge('be');
      merged.resolve();
      return { result: await FakeAgent.untilAborted(req) };
    } });
    await merged.promise;
    await fx.engine.cancel(fx.run().id);
    await going;
    await fx.waitFor(() => !fx.engine.hasLiveWork());
    assert.match(await asked(fx), MAY_BE_MIXED);
  });
});
