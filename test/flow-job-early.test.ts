// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps, type RemoteOps } from '../src/flow/remote.js';
import { findRepo } from '../src/flow/run-repos.js';
import { approvalOf, backToTest, docOf, failureOf, jobPause, pushed, sendBack, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

/** The merge an AI makes by itself: a fast-forward where that is possible. */
function plainMerge(fx: JobFixture, repoId: string): void {
  git(fx.wt(repoId), 'fetch', '-q', 'origin');
  git(fx.wt(repoId), 'merge', '-q', '--no-edit', 'origin/main');
}

/** The real remote while down gives false, and one that cannot be read otherwise */
const readUnless = (down: () => boolean): Pick<RemoteOps, 'readRemote'> =>
  ({ readRemote: async (...args) => (down() ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) });

describe('what is on the remote without an approval, and what is not', { concurrency: 4 }, () => {
  for (const unread of [false, true]) {
    test(`after a push in part a plain merge of the new main is no early push, in this pass and in later ones${unread ? ', with the remote unread at its end' : ''}`, async (t) => {
      let down = false;
      const fx = setupJob(t, { changed: ['be', 'fe'], remote: readUnless(() => down) });
      jobPause(await fx.runTo('push', { job: () => fx.push('be') }), 'push');
      const theirs = fx.teammate('be');
      fx.teammate('fe');
      fx.acts.test = (_req, nth) => {
        if (nth !== 1) return;
        for (const id of ['be', 'fe']) plainMerge(fx, id);
        assert.equal(fx.head('be'), theirs);
        fx.commit('be', 'own.txt');
        down = unread;
      };
      const run = await backToTest(fx);
      approvalOf(run);
      const status = unread ? 'unread' : 'not_pushed';
      assert.deepEqual(pushed(run, 'test'), [['be', status], ['fe', status]]);
      assert.equal(findRepo(run, 'be')!.pushed, theirs);

      down = false;
      approvalOf(await sendBack(fx));
      assert.equal(fx.jobCalls().length, 4);
    });
  }

  test('a rebase pushed in part is told once the lost commit is back, and never taken for an approved push', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    jobPause(await fx.runTo('push', { job: () => fx.push('be') }), 'push');
    fx.commit('be', 'own1.txt');
    const start = fx.head('be');
    const theirs = fx.teammate('be');
    fx.acts.test = (_req, nth) => {
      if (nth > 1) {
        git(fx.wt('be'), 'merge', '-q', '--no-edit', start);
        return;
      }
      git(fx.wt('be'), 'fetch', '-q', 'origin');
      git(fx.wt('be'), 'rebase', '-q', 'origin/main');
      fx.push('be');
      fx.commit('be', 'own2.txt');
    };
    const run = await backToTest(fx);
    assert.match(failureOf(run, 'test').error, /시작할 때의 커밋/);
    assert.equal(findRepo(run, 'be')!.pushed, theirs);
    const { why, push } = jobPause(await fx.retry('test'), 'test');
    assert.deepEqual([why, push!.map(({ repoId }) => repoId)], ['pushed_early', ['be']]);
  });

  for (const unread of [false, true]) test(`what an earlier step has pushed is told, although it was on the remote before the call${unread ? ' and that cannot be read any more' : ''}`, async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: readUnless(() => down) });
    const jobs = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      if (role === 'implement') fx.at('after', 'commitAll', () => fx.push('be'), (folder) => folder === fx.wt('be'));
      return jobs(req, role, index);
    };
    const run = await fx.runTo('test', { job: () => { down = unread; } });
    const pause = jobPause(run, 'test');
    assert.deepEqual([pause.why, pause.push!.map(({ repoId }) => repoId)], ['pushed_early', ['be']]);
    assert.equal(run.steps.test.job!.startRemotes!.be, fx.head('be'));
    assert.deepEqual([findRepo(run, 'be')!.pushed, findRepo(run, 'be')!.mergedUpstream], [undefined, undefined]);
  });

  test('commits of others that were there before the call are left out, but not when the remote could not be read then', async (t) => {
    let reads = 0;
    let down = 0;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => {
      reads += 1;
      return reads <= down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args);
    } } });
    const theirs = fx.teammate('fe');
    const run = await fx.runTo('test', { job: () => plainMerge(fx, 'fe') });
    approvalOf(run);
    assert.deepEqual([fx.head('fe'), findRepo(run, 'fe')!.mergedUpstream, pushed(run, 'test')[1]], [theirs, theirs, ['fe', 'none']]);

    [reads, down] = [0, 2];
    const unsure = await fx.runTo('test', { job: () => plainMerge(fx, 'fe') });
    assert.deepEqual([jobPause(unsure, 'test').why, unsure.steps.test.job!.startRemotes], ['pushed_early', {}]);
  });

  test('a remote that could not be read is told in the document, and a merge made then is no early push later', async (t) => {
    let down = false;
    let theirs = '';
    const fx = setupJob(t, { remote: readUnless(() => down) });
    const run = await fx.runTo('test', { job: (_req, nth) => {
      if (nth > 0) return;
      theirs = fx.teammate('be');
      fx.merge('be');
      down = true;
    } });
    approvalOf(run);
    assert.equal(findRepo(run, 'be')!.mergedUpstream, undefined);
    assert.match(fx.readDoc(docOf(run, 'test').file), /## 확인하지 못한 원격\n[^#]*- be: offline$/);

    down = false;
    const again = await sendBack(fx);
    approvalOf(again);
    assert.equal(findRepo(again, 'be')!.mergedUpstream, theirs);
    assert.doesNotMatch(fx.readDoc(docOf(again, 'test').file), /확인하지 못한 원격/);
  });

  test('a remote unread at the end is taken as it was before the call', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: readUnless(() => down) });
    const theirs = fx.teammate('fe');
    const run = await fx.runTo('test', { job: (_req, nth) => {
      if (nth > 0) return;
      plainMerge(fx, 'fe');
      down = true;
    } });
    approvalOf(run);
    assert.deepEqual([findRepo(run, 'fe')!.mergedUpstream, pushed(run, 'test')], [theirs, [['be', 'unread'], ['fe', 'none']]]);
    down = false;
    approvalOf(await sendBack(fx));
  });
});
