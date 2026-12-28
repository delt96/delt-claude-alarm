// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import { findRepo } from '../src/flow/run-repos.js';
import {
  approvalOf, asked, backToTest, jobPause, reportOf, setupJob,
} from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const UNREAD = /합친 다른 사람의 변경이 섞여 있을 수 있음: 어느 커밋까지 합쳤는지 원격에서 확인하지 못했다/;
const PAST_PUSH = /푸시한 뒤 합친 다른 사람의 변경이 섞여 있을 수 있음/;

describe('commits of others in what a run pushed', { concurrency: 4 }, () => {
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
      const report = reportOf(fx, run);
      assert.match(report, /\| 원격에서 확인한 커밋 \|\n/);
      // After a fast-forward the commit of the teammate stands among those the run recorded.
      const mixed = '다른 사람의 커밋이 섞여 있을 수 있음';
      assert.ok(report.includes(`| be | origin main | 올라감 | ${forward ? 2 : 1}개 (${mixed}) | ${fx.head('be').slice(0, 12)} |`), report);
      assert.ok(report.includes('| fe | origin main | 올라감 | 1개 |'), report);
      const sent = report.split('### be에서 올라간 커밋\n\n')[1].split('\n## ')[0].split('### ')[0];
      assert.match(sent, new RegExp(`^${mixed}\n\n- ${own} `));
      assert.equal(sent.includes('team: team.txt'), forward);
      assert.equal(/이 실행이 기록하지 않은 커밋 1개는 뺐다/.test(sent), !forward);
      assert.match(await asked(fx), PAST_PUSH);
    });
  }

  test('the last column names a commit that was seen on the remote, not a HEAD', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    jobPause(await fx.runTo('push', { job: () => fx.push('be') }), 'push');
    const theirs = fx.teammate('be');
    fx.acts.test = (_req, nth) => { if (nth === 1) fx.merge('be'); };
    approvalOf(await backToTest(fx));
    fx.acts.push = () => fx.push('fe');
    // The merge itself is nobody's work, so what was pushed before counts as all there is.
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.ok(reportOf(fx, run).includes(`| ${theirs.slice(0, 12)} (확인할 때의 HEAD는 ${fx.head('be').slice(0, 12)}) |`), reportOf(fx, run));
    assert.doesNotMatch(reportOf(fx, run), /원격에서 확인한 HEAD/);
  });

  test('a run whose merge was never told apart says so after its push', async (t) => {
    let down = true;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    fx.teammate('be');
    fx.acts.test = () => { fx.merge('be'); };
    const run = await fx.runTo('push', { job: () => {
      fx.pushAll();
      down = false;
    } });
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    const report = reportOf(fx, run);
    assert.match(report, UNREAD);
    assert.match(report, /\| be \| origin main \| 올라감 \| 1개 \(다른 사람의 커밋이 섞여 있을 수 있음\) \|/);
    assert.match(await asked(fx), UNREAD);
  });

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
