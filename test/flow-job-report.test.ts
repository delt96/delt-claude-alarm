// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { findRepo } from '../src/flow/run-repos.js';
import {
  approvalOf, asked, backToTest, jobPause, reportOf, setupJob, showsOwn,
} from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const PAST_PUSH = /푸시한 뒤 합친 다른 사람의 변경이 섞여 있을 수 있음/;

describe('a pushed run in its report and in questions', { concurrency: 4 }, () => {
  for (const repoIds of [['be', 'fe'], ['be']]) {
    test(`the report and questions of a pushed run still show its changes (${repoIds.length})`, async (t) => {
      const fx = setupJob(t, { repoIds });
      const theirs = fx.teammate('be');
      fx.acts.test = () => { fx.merge('be'); };
      const run = await fx.runTo('push', { job: () => fx.pushAll() });
      assert.equal(run.status, 'done', JSON.stringify(run.steps[run.current ?? 'push']));
      assert.deepEqual([findRepo(run, 'be')!.mergedUpstream, findRepo(run, 'be')!.pushed], [theirs, fx.remoteHead('be')]);
      const report = reportOf(fx, run);
      showsOwn(report, 'report');
      assert.match(report, /be\.txt +\| 1 \+/);
      assert.doesNotMatch(report, PAST_PUSH);
      const live = await asked(fx);
      showsOwn(live, 'worktree');
      assert.match(live, /^\+work 1$/m);

      await fx.engine.cleanup(run.id);
      showsOwn(await asked(fx), 'cleaned up');
      fx.store.update(run.id, (r) => {
        for (const at of [r, ...(r.repos ?? [])]) delete at.lastCommit;
        for (const repo of r.repos ?? []) repo.confirmedHead = repo.baseCommit;
        for (const step of Object.values(r.steps)) for (const attempt of step.attempts) attempt.checkpoint.commits = [];
      });
      const recorded = await asked(fx);
      showsOwn(recorded, 'known by the push only');
      assert.match(recorded, /^\+work 1$/m);
    });
  }

  test('a push that then stopped keeps what it had merged before', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    const theirs = fx.teammate('be');
    await fx.runTo('test');
    fx.acts.push = () => {
      fx.merge('be');
      fx.push('be');
      return { status: 'stopped', reason: '나머지는 어떻게 할까요?' };
    };
    const { id } = fx.run();
    await fx.approve(id);
    fx.store.update(id, (r) => {
      r.decisions.findLast(({ action }) => action === 'approve')!.seen = { be: { head: fx.head('be'), remote: theirs }, fe: { head: fx.head('fe'), remote: null } };
    });
    assert.equal(jobPause(await fx.goOn('push'), 'push').why, 'stopped');
    const { mergedUpstream, pushed } = findRepo(fx.run(), 'be')!;
    assert.deepEqual([mergedUpstream, pushed], [theirs, fx.head('be')]);
    await fx.engine.cancel(id);
    showsOwn(await asked(fx), 'cancelled');
  });

  test('the report lists what was pushed where', async (t) => {
    const fx = setupJob(t, { changed: ['be'] });
    fx.teammate('be');
    fx.acts.test = () => {
      fx.merge('be');
      fx.commit('be', 'more.txt', 'more\n', 'more work');
    };
    const run = await fx.runTo('push', { job: () => fx.pushAll() });
    const report = reportOf(fx, run);
    const head = fx.head('be').slice(0, 12);
    assert.ok(report.includes(`| be | origin main | 올라감 | 2개 | ${head} |\n| fe | origin main | 푸시 안 함 | 0개 | - |`), report);
    const listed = report.split('### be에서 올라간 커밋\n\n')[1].split('\n\n')[0].split('\n');
    assert.equal(listed.length, 2);
    assert.match(listed[1], /more work$/);
  });

  test('a push that was left out is told as not there', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    const run = await fx.runTo('push', { job: () => fx.push('be') });
    jobPause(run, 'push');
    fx.store.update(run.id, (r) => {
      r.pauseSeq += 1;
      r.steps.push.pause = { kind: 'failure', error: '건너뛰기', visit: r.pauseSeq };
      r.steps.push.status = 'failed';
      r.status = 'failed';
    });
    await fx.engine.resolve(run.id, 'push', 'skip', { visit: fx.run().steps.push.pause!.visit });
    const report = reportOf(fx, await fx.until(run.id, (r) => r.finishedAt !== undefined));
    assert.match(report, /\| be \| origin main \| 올라감 \| 1개 \| [0-9a-f]{12} \|\n\| fe \| origin main \| 올라가지 않음 \| 0개 \| - \|/);
  });

  for (const forward of [false, true]) {
    test(`what others added after a push in part is said to be in there${forward ? ', also after a fast-forward' : ''}`, async (t) => {
      const fx = setupJob(t, { changed: ['be', 'fe'] });
      jobPause(await fx.runTo('push', { job: () => fx.push('be') }), 'push');
      const own = fx.remoteHead('be').slice(0, 12);
      assert.equal(findRepo(fx.run(), 'be')!.mergedPastPush, undefined);
      const theirs = fx.teammate('be');
      fx.acts.test = (_req, nth) => {
        if (nth !== 1) return;
        if (forward) {
          git(fx.wt('be'), 'fetch', '-q', 'origin');
          git(fx.wt('be'), 'merge', '-q', '--ff-only', 'origin/main');
        } else fx.merge('be');
      };
      fx.acts.push = () => ['be', 'fe'].forEach(fx.push);
      approvalOf(await backToTest(fx));
      assert.deepEqual([findRepo(fx.run(), 'be')!.pushed, findRepo(fx.run(), 'be')!.mergedPastPush, findRepo(fx.run(), 'fe')!.mergedPastPush], [theirs, true, undefined]);
      const run = await fx.goOn('push');
      assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
      const [be, fe] = reportOf(fx, run).split(/^## 저장소: /m).slice(1);
      assert.match(be, PAST_PUSH);
      assert.doesNotMatch(fe, PAST_PUSH);
      assert.match(reportOf(fx, run), new RegExp(`### be에서 올라간 커밋\n\n푸시한 뒤 합친 [^]*- ${own} `));
      assert.match(await asked(fx), PAST_PUSH);
    });
  }

  test('what the run adds itself after a push in part is no work of others', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    jobPause(await fx.runTo('push', { job: () => fx.push('be') }), 'push');
    fx.acts.test = () => { fx.commit('be', 'more.txt'); };
    fx.acts.push = () => ['be', 'fe'].forEach(fx.push);
    approvalOf(await backToTest(fx));
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.doesNotMatch(reportOf(fx, run), PAST_PUSH);
  });
});
