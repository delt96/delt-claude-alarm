// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { jobDocOf, jobPause, put, reportOf, setupJob, startMerge, type JobFixture } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const madeOf = (fx: JobFixture) => fx.run().steps.push.job!.merges!.map(({ repoId, made }) => [repoId, made && [made.commits.map(({ subject }) => subject), made.count, made.edited]]);

describe('what a push made itself after the approval', { concurrency: 4 }, () => {
  test('a commit of its own is told in the document and the report', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('push', { job: () => {
      fx.commit('be', 'sneaky.txt', 'x\n', 'one more thing');
      fx.pushAll();
    } });
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.deepEqual(madeOf(fx), [['be', [['one more thing'], 1, false]], ['fe', undefined]]);
    assert.match(jobDocOf(fx, run, 'push'), /## 승인한 뒤 이 단계에서 만들거나 고친 커밋\n.*\n- be: 1개\n {2}- [0-9a-f]{12} one more thing/);
    assert.match(reportOf(fx, run), /### 승인한 뒤 푸시 단계에서 만들거나 고친 커밋\n[^#]*- be: 1개\n {2}- [0-9a-f]{12} one more thing/);
  });

  test('so is a merge without a conflict that changed more than Git would have', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    fx.teammate('be');
    fx.acts.push = () => {
      startMerge(fx, 'be');
      put(fx.wt('be'), 'be.txt', 'written anew\n');
      git(fx.wt('be'), 'add', '-A');
      git(fx.wt('be'), 'commit', '-qm', 'merge main');
      fx.pushAll();
    };
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.deepEqual(madeOf(fx)[0], ['be', [['merge main'], 1, true]]);
    assert.match(jobDocOf(fx, run, 'push'), /- be: 1개, 병합하면서 충돌이 없던 파일도 고침\n {2}- [0-9a-f]{12} merge main/);
  });

  test('a plain merge is not', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    fx.teammate('be');
    fx.acts.push = () => { fx.merge('be'); fx.pushAll(); };
    const run = await fx.goOn('push');
    assert.deepEqual([run.status, madeOf(fx)[0]], ['done', ['be', undefined]]);
    assert.doesNotMatch(jobDocOf(fx, run, 'push') + reportOf(fx, run), /만들거나 고친 커밋/);
  });

  test('it is told as well when the step is left out', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => {
      fx.commit('be', 'sneaky.txt', 'x\n', 'one more thing');
      fx.pushAll();
      return { status: 'stopped', reason: '문서는 어디에 쓸까요?' };
    } });
    assert.equal(jobPause(fx.run(), 'push').why, 'stopped');
    await fx.resolve('push', 'skip');
    const run = await fx.goOn('push');
    assert.equal(run.steps.push.status, 'skipped');
    assert.match(reportOf(fx, run), /만들거나 고친 커밋\n[^#]*- be: 1개\n {2}- [0-9a-f]{12} one more thing/);
  });

  test('a push that was left out after a failed check has its table, with nothing taken for checked', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    await fx.runTo('push', { job: () => {
      fx.pushAll();
      return { status: 'stopped', reason: '계속할까요?' };
    } });
    fx.atSave('after', (r) => r.steps.push.job?.skip !== undefined, () => fx.at('before', 'headOf', () => { throw new Error('locked'); }));
    await fx.resolve('push', 'skip');
    const run = await fx.goOn('push');
    assert.equal(run.steps.push.status, 'skipped');
    assert.match(run.decisions.findLast(({ action }) => action === 'skip')!.detail!, /푸시 상태를 확인하지 못함/);
    assert.match(reportOf(fx, run), /## 푸시\n[^#]*\| be \| origin main \| 확인 안 함 \|[^\n]*\n\| fe \| origin main \| 확인 안 함 \|/);
  });
});
