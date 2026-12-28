// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import { approvalOf, jobDocOf, jobPause, reportOf, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';
import { commitFile, git } from './helpers/flow-multi-fixture.js';

const force = (fx: JobFixture, repoId: string, commit: string) => git(fx.wt(repoId), 'push', '-q', '--force', 'origin', commit + ':refs/heads/main');
const named = (commits: Array<{ subject: string }> = []) => commits.map(({ subject }) => subject);
const shown = async (fx: JobFixture) => (await fx.preview()).repos.map(({ repoId, revived, before, commits }) => [repoId, named(revived), named(before), commits.length]);

/** A commit that the user had pushed to be before the run, beside one that was never pushed */
function publish(fx: JobFixture): string {
  const commit = commitFile(fx.paths.be, 'public.txt', 'x\n', 'was on the remote');
  git(fx.paths.be, 'push', '-q', 'origin', 'main');
  commitFile(fx.paths.be, 'mine.txt', 'x\n', 'never pushed');
  return commit;
}

describe('commits that were gone from the remote and are still in HEAD', { concurrency: 4 }, () => {
  test('the approval lists them apart, the push is told, and the report says that they are back', async (t) => {
    const fx = setupJob(t);
    const commit = publish(fx);
    await fx.runTo('test', { job: () => { force(fx, 'be', commit + '~1'); } });
    assert.equal(jobPause(fx.run(), 'test').why, 'rewritten');
    await fx.decide('test', 'continue');
    approvalOf(await fx.goOn('test'));
    assert.deepEqual(await shown(fx), [['be', ['was on the remote'], ['never pushed'], 1], ['fe', [], [], 0]]);
    assert.equal('revived' in (await fx.preview()).repos[1], false);
    assert.match(jobDocOf(fx, fx.run()), /## 원격에서 사라진 커밋\n.*\n- be: origin main에서 1개, 지금도 원격에 없음\n {2}- [0-9a-f]{12} was on the remote/);

    fx.acts.push = () => fx.pushAll();
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    const [first, last] = fx.jobCalls().map(({ brief }) => brief);
    assert.doesNotMatch(first, /다시 올라갈 커밋/);
    assert.match(last, /# 푸시하면 다시 올라갈 커밋\n.*\n- be: origin main에 1개\n {2}- [0-9a-f]{12} was on the remote\n\n/);
    assert.match(reportOf(fx, run), /### 원격에서 사라진 커밋\n[^#]*- be: origin main에서 1개, 모두 다시 원격에 있음\n {2}- [0-9a-f]{12} was on the remote/);
  });

  test('they are still known after another test, and while the remote cannot be read', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    const commit = publish(fx);
    await fx.runTo('test', { job: (_req, nth) => { if (nth === 0) force(fx, 'be', commit + '~1'); } });
    await fx.decide('test', 'continue');
    await fx.goOn('test');
    const listed = [['be', ['was on the remote'], ['never pushed'], 1], ['fe', [], [], 0]];
    down = true;
    assert.deepEqual(await shown(fx), listed);
    down = false;
    await fx.decide('approve', 'job_retest');
    approvalOf(await fx.goOn('test'));
    assert.doesNotMatch(jobDocOf(fx, fx.run()), /사라진 커밋/);
    assert.deepEqual(await shown(fx), listed);
    fx.acts.push = () => ({ status: 'stopped', reason: '계속할까요?' });
    await fx.goOn('push');
    down = true;
    await fx.resolve('push', 'skip');
    const run = await fx.goOn('push');
    assert.match(reportOf(fx, run), /- be: origin main에서 1개, 지금 원격에 있는지 확인하지 못함\n/);
  });

  test('so are those that went without a stop, after the test had ended', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    const theirs = fx.teammate('be');
    fx.acts.test = () => { fx.merge('be'); };
    await fx.decide('approve', 'job_retest');
    approvalOf(await fx.goOn('test'));
    assert.deepEqual((await shown(fx))[0], ['be', [], [], 2]);
    force(fx, 'be', theirs + '~1');
    assert.deepEqual((await shown(fx))[0], ['be', ['team: team.txt'], [], 2]);
  });

  test('the report tells those that are back from those that are not', async (t) => {
    const fx = setupJob(t);
    const [one, two] = [fx.teammate('fe', 'one.txt'), fx.teammate('fe', 'two.txt')];
    await fx.runTo('test', { job: () => {
      git(fx.wt('fe'), 'fetch', '-q', 'origin');
      force(fx, 'fe', one + '~1');
    } });
    await fx.decide('test', 'continue');
    await fx.goOn('test');
    force(fx, 'fe', one);
    fx.acts.push = () => fx.pushAll();
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.ok(reportOf(fx, run).includes('- fe: origin main에서 2개, 일부는 다시 원격에 있음\n  - ' + one.slice(0, 12) + ' team: one.txt (다시 원격에 있음)\n  - ' + two.slice(0, 12) + ' team: two.txt\n'), reportOf(fx, run));
  });
});

describe('commits that came to the remote after the test had ended', { concurrency: 4 }, () => {
  test('the push is told which, and that the record before it is not wrong', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    fx.teammate('be', 'early.txt');
    await fx.runTo('test', { job: () => { fx.merge('be'); } });
    const end = fx.remoteHead('fe').slice(0, 12);
    fx.teammate('fe', 'late.txt');
    fx.acts.push = () => ({ status: 'stopped', reason: '새 커밋이 있음' });
    await fx.goOn('push');
    const [first, last] = fx.jobCalls().map(({ brief }) => brief);
    assert.ok(last.includes('# "test" 단계가 끝난 뒤 원격에 올라온 커밋\n'), last);
    assert.match(last, new RegExp('\n- fe: origin main에 1개\\(단계가 끝났을 때의 원격은 ' + end + '\\)\n {2}- [0-9a-f]{12} team: late\\.txt\n\n'));
    assert.match(last, /그 뒤에 올라온 커밋이 기록에 없다고 해서 기록이 틀린 것은 아니다/);
    assert.doesNotMatch(last, /team: early/);
    assert.doesNotMatch(first, /올라온 커밋이 기록에|단계가 끝난 뒤/);
  });

  test('nothing is said of it where none came', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => fx.pushAll() });
    assert.doesNotMatch(fx.jobCalls()[1].brief, /단계가 끝난 뒤 원격에|다시 올라갈/);
  });
});
