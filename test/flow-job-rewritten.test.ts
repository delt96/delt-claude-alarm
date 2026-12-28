// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowRun } from '../src/flow/types.js';
import { approvalOf, elsewhere, jobDocOf, jobPause, reportOf, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';
import { commitFile, git } from './helpers/flow-multi-fixture.js';

const force = (fx: JobFixture, repoId: string, commit = 'HEAD') => git(fx.wt(repoId), 'push', '-q', '--force', 'origin', commit + ':refs/heads/main');
const lostIn = (run: FlowRun, nodeId: string) => jobPause(run, nodeId).lost?.map(({ repoId, count, commits }) => [repoId, count, commits.map(({ hash }) => hash)]);

describe('commits that are gone from the remote', { concurrency: 4 }, () => {
  test('a forced push stops until they are back, or a person goes on', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    const theirs = fx.teammate('be');
    fx.acts.push = () => { force(fx, 'be'); };
    await fx.goOn('push');
    const { why, reason, push } = jobPause(fx.run(), 'push');
    assert.deepEqual([why, push!.map(({ repoId, status }) => [repoId, status]), lostIn(fx.run(), 'push')], ['rewritten', [['be', 'pushed']], [['be', 1, [theirs]]]]);
    assert.equal(reason, '원격에서 사라진 커밋이 있음\nbe: origin main (커밋 1개)');
    assert.deepEqual(fx.jobCalls().map(({ brief }) => brief.includes('강제 푸시는 하지 않는다.')), [true, true], 'both kinds of steps are told');

    await fx.resolve('push', 'recheck');
    await fx.stopped();
    assert.deepEqual([jobPause(fx.run(), 'push').why, lostIn(fx.run(), 'push')], ['rewritten', [['be', 1, [theirs]]]]);
    force(fx, 'be', theirs);
    await fx.resolve('push', 'recheck');
    await fx.stopped();
    assert.equal(jobPause(fx.run(), 'push').why, 'not_pushed');
    await assert.rejects(fx.decide('push', 'continue'), /할 수 없는 선택/);
  });

  test('going on over them is not asked again, and the document, the report and the decision keep them', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    const theirs = fx.teammate('be');
    fx.acts.push = () => { force(fx, 'be'); };
    await fx.goOn('push');
    await assert.rejects(fx.resolve('push', 'skip'), /할 수 없는 선택/);
    await assert.rejects(fx.resolve('push', 'retry'), /할 수 없는 선택/);
    await fx.decide('push', 'continue');
    const run = await fx.goOn('push');
    assert.deepEqual([run.status, fx.jobCalls().length], ['done', 2], JSON.stringify(run.steps.push.pause));
    const short = theirs.slice(0, 12);
    assert.equal(run.decisions.find(({ action }) => action === 'continue')!.detail, '원격에서 사라진 커밋을 두고 진행: be(origin main, 커밋 1개: ' + short + ')');
    assert.ok(jobDocOf(fx, run, 'push').includes('- be: origin main에서 1개, 지금도 원격에 없음\n  - ' + short + ' team: team.txt'), jobDocOf(fx, run, 'push'));
    assert.match(reportOf(fx, run), /### 원격에서 사라진 커밋\n[^#]*- be: origin main에서 1개, 지금도 원격에 없음\n {2}- [0-9a-f]{12} team: team\.txt/);
  });

  test('in a step that does not push, before commits that went up without an approval', async (t) => {
    const fx = setupJob(t);
    fx.teammate('fe', 'one.txt');
    const second = fx.teammate('fe', 'two.txt');
    await fx.runTo('test', { job: () => {
      git(fx.wt('fe'), 'fetch', '-q', 'origin');
      force(fx, 'fe', second + '~1');
      force(fx, 'be');
    } });
    const { why, reason, push } = jobPause(fx.run(), 'test');
    assert.deepEqual([why, push!.map(({ repoId }) => repoId), lostIn(fx.run(), 'test')], ['rewritten', ['fe'], [['fe', 1, [second]]]]);
    assert.match(reason!, /\n승인하지 않은 커밋이 반영 대상 브랜치에 있음\nbe: origin main \(커밋 1개\)$/);
    await fx.decide('test', 'continue');
    await fx.stopped();
    assert.deepEqual([jobPause(fx.run(), 'test').why, jobPause(fx.run(), 'test').push!.map(({ repoId }) => repoId)], ['pushed_early', ['be']]);
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.equal(fx.jobCalls().length, 1);
    assert.match(jobDocOf(fx, run), /## 원격에서 사라진 커밋\n.*\n- fe: origin main에서 1개, 지금도 원격에 없음\n {2}- [0-9a-f]{12} team: two\.txt/);
  });

  test('commits that came up during the step count as well, and an abort names them', async (t) => {
    const fx = setupJob(t);
    let theirs = '';
    await fx.runTo('push', { job: (_req, nth) => {
      if (nth === 0) return { status: 'stopped', reason: '계속할까요?' };
      force(fx, 'be');
      return undefined;
    } });
    theirs = fx.teammate('be');
    await fx.decide('push', 'job_answer', { comment: '계속' });
    await fx.stopped();
    assert.deepEqual([jobPause(fx.run(), 'push').why, lostIn(fx.run(), 'push')], ['rewritten', [['be', 1, [theirs]]]]);
    await fx.resolve('push', 'abort');
    const run = await fx.stopped();
    assert.equal(run.status, 'aborted');
    assert.equal(run.decisions.at(-1)!.detail, '원격에서 사라진 커밋: be(origin main, 커밋 1개: ' + theirs.slice(0, 12) + ')');
  });

  test('told together with a source folder that has changed', async (t) => {
    const fx = setupJob(t);
    const theirs = fx.teammate('fe');
    commitFile(fx.paths.be, 'mine.txt', 'mine\n', 'not pushed yet');
    await fx.runTo('test', { job: () => {
      git(fx.wt('fe'), 'fetch', '-q', 'origin');
      force(fx, 'fe', theirs + '~1');
      elsewhere(fx.paths.be);
    } });
    const { pause } = fx.run().steps.test;
    assert.ok(pause?.kind === 'repo_changed', JSON.stringify(pause));
    assert.deepEqual([pause.pushedEarly, pause.lost?.map(({ repoId, count }) => [repoId, count])], [undefined, [['fe', 1]]]);
    await fx.decide('test', 'continue');
    await fx.stopped();
    assert.equal(jobPause(fx.run(), 'test').why, 'rewritten');
  });
});
