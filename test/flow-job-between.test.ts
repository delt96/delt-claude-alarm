// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findRepo } from '../src/flow/run-repos.js';
import type { FlowRun } from '../src/flow/types.js';
import { FakeAgent, deferred } from './helpers/flow-engine-fixture.js';
import {
  FAILED, approvalOf, asked, failureOf, jobPause, put, setupJob, startMerge, type JobAct, type JobFixture,
} from './helpers/flow-job-fixture.js';
import { git, restartMulti } from './helpers/flow-multi-fixture.js';

const lapses = (run: FlowRun) => run.decisions.filter((d) => d.action === 'approval_lapsed');
const pushCalls = (fx: JobFixture) => fx.jobCalls().filter(({ brief }) => brief.includes('push 단계에서 할 일')).length;

/** Stages the text for a file whose working content is another one, always the same. */
function stage(fx: JobFixture, text: string): void {
  put(fx.wt('be'), 'be.txt', text);
  git(fx.wt('be'), 'add', 'be.txt');
  put(fx.wt('be'), 'be.txt', 'working\n');
}

function assertLapsed(fx: JobFixture, run: FlowRun, detail: RegExp): void {
  approvalOf(run);
  assert.deepEqual([lapses(run).length, pushCalls(fx), run.steps.push.status, run.steps.push.job], [1, 1, 'pending', undefined]);
  assert.match(lapses(run)[0].detail!, detail);
}

describe('what changes between two calls of a push is approved anew', { concurrency: 4 }, () => {
  test('a commit made after a failed call, and it is told in the questions about the run', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: (_req, nth) => (nth === 0 ? FAILED : fx.pushAll()) });
    failureOf(fx.run(), 'push');
    const before = fx.remoteHead('be');
    fx.commit('be', 'by hand.txt');
    await fx.resolve('push', 'retry');
    assertLapsed(fx, await fx.stopped(), /^be: HEAD가 앞 호출이 끝났을 때의 [0-9a-f]{12}에서 [0-9a-f]{12}로 바뀜$/);
    assert.equal(fx.remoteHead('be'), before);

    const run = await fx.goOn('push');
    assert.deepEqual([run.status, lapses(run).length, pushCalls(fx), fx.remoteHead('be')], ['done', 1, 2, fx.head('be')]);
    const brief = await asked(fx);
    assert.match(brief, /허브: 승인한 뒤 저장소가 바뀌어 승인을 거둠 · be: HEAD가 앞 호출이/);
    assert.doesNotMatch(brief, /사람: 승인한 뒤/);
  });

  test('a commit made before an answer, with what the call had merged kept', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    const theirs = fx.teammate('be');
    fx.acts.push = () => {
      fx.merge('be');
      return { status: 'stopped', reason: '계속할까요?' };
    };
    await fx.goOn('push');
    assert.equal(jobPause(fx.run(), 'push').why, 'stopped');
    assert.equal(findRepo(fx.run(), 'be')!.mergedUpstream, undefined);
    fx.commit('be', 'by hand.txt');
    await fx.decide('push', 'job_answer', { comment: '계속' });
    const run = await fx.stopped();
    assertLapsed(fx, run, /^be: HEAD/);
    assert.equal(findRepo(run, 'be')!.mergedUpstream, theirs);
  });

  test('a commit made before the remote was looked at again', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push');
    fx.commit('be', 'by hand.txt');
    await fx.resolve('push', 'recheck');
    await fx.stopped();
    const { why, push } = jobPause(fx.run(), 'push');
    assert.deepEqual([why, push![0].head], ['not_pushed', fx.head('be')]);
    await fx.resolve('push', 'retry');
    assertLapsed(fx, await fx.stopped(), /^be: HEAD/);
  });

  for (const [name, act, detail] of [
    ['a file', (fx: JobFixture) => put(fx.wt('fe'), 'left.txt'), /^fe: 앞 호출이 끝난 뒤 작업 폴더가 바뀜\(커밋하지 않은 변경이 있음: left\.txt\)$/],
    ['a merge', (fx: JobFixture) => {
      fx.teammate('be', 'be.txt', 'theirs\n');
      startMerge(fx, 'be');
    }, /^be: 앞 호출이 끝난 뒤 작업 폴더가 바뀜\(끝나지 않은 병합이 있음\)$/],
    // The call has left the same files changed, with other content staged.
    ['a staged content', (fx: JobFixture) => stage(fx, 'by hand\n'), /^be: 앞 호출이 끝난 뒤 작업 폴더가 바뀜\(커밋하지 않은 변경이 있음: be\.txt\)$/],
  ] as const) test(`${name} that is not committed`, async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => {
      if (name === 'a staged content') stage(fx, 'by the call\n');
      return FAILED;
    } });
    act(fx);
    await fx.resolve('push', 'retry');
    assertLapsed(fx, await fx.stopped(), detail);
  });

  test('also when the hub was started again meanwhile', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => FAILED });
    await fx.engine.stop();
    fx.commit('be', 'by hand.txt');
    const { id } = fx.run();
    const next = restartMulti(t, fx);
    next.setPolicy({ allowAiWork: true });
    await next.engine.recover();
    await next.engine.resolve(id, 'push', 'retry', { visit: next.get(id).steps.push.pause!.visit });
    assertLapsed(fx, await next.until(id, (r) => r.steps.approve.pause !== undefined, 120_000), /^be: HEAD/);
    assert.equal(next.agent.calls.length, 0);
  });

  test('also when nobody could see how the call left the folders', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => {
      fx.at('before', 'headOf', () => { throw new Error('locked'); });
      return FAILED;
    } });
    failureOf(fx.run(), 'push');
    await fx.resolve('push', 'retry');
    assertLapsed(fx, await fx.stopped(), /^be: 앞 호출이 끝났을 때의 상태를 읽지 못함 · fe: /);
  });

  test('but not what a later call did when the hub died in it', async (t) => {
    const fx = setupJob(t);
    const called = deferred();
    await fx.runTo('push', { job: async (req, nth) => {
      if (nth === 0) return FAILED;
      fx.commit('be', 'half.txt');
      called.resolve();
      return { result: await FakeAgent.untilAborted(req) };
    } });
    await fx.resolve('push', 'retry');
    await called.promise;
    await fx.engine.stop();
    const { id } = fx.run();
    const next = restartMulti(t, fx);
    next.setPolicy({ allowAiWork: true });
    await next.engine.recover();
    next.agent.script = () => {
      fx.pushAll();
      return undefined;
    };
    await next.engine.resolve(id, 'push', 'retry', { visit: next.get(id).steps.push.pause!.visit });
    const run = await next.until(id, (r) => r.finishedAt !== undefined || r.steps[r.current!].pause !== undefined, 120_000);
    assert.deepEqual([run.status, lapses(run)], ['done', []], JSON.stringify(run.steps.push.pause));
  });

  test('but not what the call itself has left', async (t) => {
    const fx = setupJob(t);
    fx.teammate('be', 'be.txt', 'theirs\n');
    const left: JobAct = (_req, nth) => {
      if (nth === 0) {
        fx.commit('fe', 'own.txt');
        put(fx.wt('fe'), 'left.txt');
        startMerge(fx, 'be');
        return FAILED;
      }
      if (nth === 1) return { status: 'stopped', reason: '어느 쪽인가요?' };
      fs.rmSync(path.join(fx.wt('fe'), 'left.txt'));
      put(fx.wt('be'), 'be.txt', 'both\n');
      git(fx.wt('be'), 'add', '-A');
      git(fx.wt('be'), 'commit', '-qm', 'merge main');
      for (const repoId of ['be', 'fe']) fx.push(repoId);
      return undefined;
    };
    await fx.runTo('push', { job: left });
    await fx.retry('push');
    await fx.decide('push', 'job_answer', { comment: '둘 다' });
    const run = await fx.goOn('push');
    assert.deepEqual([run.status, lapses(run), pushCalls(fx)], ['done', [], 3], JSON.stringify(run.steps.push.pause));
  });
});
