// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import { jobDocOf, jobPause, pushed, reportOf, setupJob, approvalOf, type JobFixture } from './helpers/flow-job-fixture.js';
import { commitFile, git } from './helpers/flow-multi-fixture.js';

/** A commit of the user in the source folder of fe, which the run does not change, not pushed before the run starts */
const mine = (fx: JobFixture) => commitFile(fx.paths.fe, 'mine.txt', 'mine\n', 'not pushed yet');
const actions = (fx: JobFixture, action: string) => fx.run().decisions.filter((d) => d.action === action);

describe('commits that nobody approved on the remote', { concurrency: 4 }, () => {
  test('the push of a repository that the run has not changed', async (t) => {
    const fx = setupJob(t);
    const commit = mine(fx);
    await fx.runTo('push', { job: () => { fx.push('be'); fx.push('fe'); } });
    const { why, reason, push } = jobPause(fx.run(), 'push');
    assert.deepEqual([why, push], ['pushed_early', [
      { repoId: 'fe', status: 'none', head: commit, remote: commit, unapproved: [{ hash: commit, subject: 'not pushed yet' }] },
    ]]);
    assert.equal(reason, '승인하지 않은 커밋이 반영 대상 브랜치에 있음\nfe: origin main (커밋 1개)');
    assert.deepEqual(fx.run().steps.push.job!.push![1].unapproved, push![0].unapproved);

    await fx.decide('push', 'continue');
    const run = await fx.goOn('push');
    assert.deepEqual([run.status, actions(fx, 'continue').length, fx.jobCalls().length], ['done', 1, 2], JSON.stringify(run.steps.push.pause));
    const row = '- ' + 'fe: 승인하지 않은 커밋 1개가 올라가 있음 (HEAD ' + commit.slice(0, 12);
    const doc = jobDocOf(fx, run, 'push');
    assert.ok(doc.includes(row), doc);
    assert.match(doc, /## 승인하지 않고 올라간 커밋\n.*\n- fe: origin main에 1개\n {2}- [0-9a-f]{12} not pushed yet/);
    const report = reportOf(fx, run);
    assert.match(report, /\| be \| origin main \| 올라감 \|/);
    assert.match(report, /\| fe \| origin main \| 승인하지 않은 커밋 1개가 올라가 있음 \|/);
    assert.match(report, /### 승인하지 않고 올라간 커밋\n[^#]*- fe: origin main에 1개\n {2}- [0-9a-f]{12} not pushed yet/);
    assert.doesNotMatch(doc + report, /fe[^\n]*푸시 안 함/);
    assert.match(report, /## 어디까지 됐나\n\n원격 push까지 완료 · 승인하지 않은 커밋이 올라가 있음\n/);
    assert.match(report, /\n {2}- fe: 승인하지 않은 커밋 1개가 올라가 있음 \(origin main\)\n/);
  });

  test('the same in the step that merges, once and in its document', async (t) => {
    const fx = setupJob(t);
    const commit = mine(fx);
    await fx.runTo('test', { job: () => fx.push('fe') });
    const { why, push } = jobPause(fx.run(), 'test');
    assert.deepEqual([why, push!.map(({ repoId, unapproved }) => [repoId, unapproved!.map(({ hash }) => hash)])], ['pushed_early', [['fe', [commit]]]]);
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.equal(fx.jobCalls().length, 1);
    assert.match(jobDocOf(fx, run), /## 승인하지 않고 올라간 커밋\n.*\n- fe: origin main에 1개\n/);
    // The next step starts from a remote that has them.
    fx.acts.push = () => fx.push('be');
    const done = await fx.goOn('push');
    assert.deepEqual([done.status, pushed(done, 'push')], ['done', [['be', 'pushed'], ['fe', 'none']]]);
    assert.match(reportOf(fx, done), /### 승인하지 않고 올라간 커밋\n[^#]*- fe: origin main에 1개/);
    assert.match(reportOf(fx, done), /## 어디까지 됐나\n\n원격 push까지 완료 · 승인하지 않은 커밋이 올라가 있음\n/);
  });

  test('those shown at the approval, and those that the user pushed before the step, are no stop', async (t) => {
    const fx = setupJob(t);
    commitFile(fx.paths.be, 'before.txt', 'before\n', 'shown at the approval');
    mine(fx);
    await fx.runTo('test');
    git(fx.paths.fe, 'push', '-q', 'origin', 'main');
    fx.acts.push = () => fx.push('be');
    const run = await fx.goOn('push');
    assert.deepEqual([run.status, run.steps.push.job!.push!.map(({ unapproved }) => unapproved)], ['done', [undefined, undefined]], JSON.stringify(run.steps.push.pause));
    assert.doesNotMatch(jobDocOf(fx, run, 'push') + reportOf(fx, run), /승인하지 않/);
  });

  test('with the remote unread at the approval, what the merge step had read last is what was there', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    const commit = mine(fx);
    await fx.runTo('test');
    down = true;
    fx.acts.push = () => {
      down = false;
      fx.push('be');
      fx.push('fe');
    };
    await fx.approve(fx.run().id);
    await fx.stopped();
    const { why, push } = jobPause(fx.run(), 'push');
    assert.deepEqual([why, push!.map(({ repoId, unapproved }) => [repoId, unapproved!.map(({ hash }) => hash)])], ['pushed_early', [['fe', [commit]]]]);
  });

  test('a merge that the step made in a repository without work of the run and pushed', async (t) => {
    const fx = setupJob(t);
    let merge = '';
    await fx.runTo('test', { job: () => {
      fx.teammate('fe');
      merge = fx.merge('fe');
      fx.push('fe');
    } });
    const { why, push } = jobPause(fx.run(), 'test');
    assert.deepEqual([why, push!.map(({ repoId, unapproved }) => [repoId, unapproved!.map(({ hash }) => hash)])], ['pushed_early', [['fe', [merge]]]]);
  });
});
