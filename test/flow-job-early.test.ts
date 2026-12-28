// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import { findRepo } from '../src/flow/run-repos.js';
import type { FlowRun } from '../src/flow/types.js';
import { approvalOf, docOf, jobPause, pushed, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

/** The merge an AI makes by itself: a fast-forward where that is possible. */
function plainMerge(fx: JobFixture, repoId: string): void {
  git(fx.wt(repoId), 'fetch', '-q', 'origin');
  git(fx.wt(repoId), 'merge', '-q', '--no-edit', 'origin/main');
}

/** Goes back from a stopped push to the step before the approval, which starts over. */
function backToTest(fx: JobFixture): Promise<FlowRun> {
  fx.store.update(fx.run().id, (r) => {
    for (const id of ['test', 'approve', 'push']) {
      delete r.steps[id].job;
      delete r.steps[id].pause;
      r.steps[id].status = 'pending';
    }
    r.pauseSeq += 1;
    r.steps.test.status = 'failed';
    r.steps.test.pause = { kind: 'failure', error: '다시 테스트', visit: r.pauseSeq };
    r.status = 'failed';
    r.current = 'test';
  });
  return fx.retry('test');
}

async function sendBack(fx: JobFixture): Promise<FlowRun> {
  const { visit, artifactVersion } = approvalOf(fx.run());
  await fx.engine.decide(fx.run().id, { nodeId: 'approve', visit, artifactVersion, action: 'reject', comment: '고쳐라' });
  return fx.goOn('test');
}

describe('what is on the remote without an approval, and what is not', { concurrency: 4 }, () => {
  test('after a push in part a plain merge of the new main is no early push, in this pass and in later ones', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    jobPause(await fx.runTo('push', { job: () => fx.push('be') }), 'push');
    const theirs = fx.teammate('be');
    fx.teammate('fe');
    fx.acts.test = (_req, nth) => {
      if (nth !== 1) return;
      for (const id of ['be', 'fe']) plainMerge(fx, id);
      assert.equal(fx.head('be'), theirs);
      fx.commit('be', 'own.txt');
    };
    const run = await backToTest(fx);
    approvalOf(run);
    assert.deepEqual(pushed(run, 'test'), [['be', 'not_pushed'], ['fe', 'not_pushed']]);
    assert.equal(findRepo(run, 'be')!.pushed, theirs);

    approvalOf(await sendBack(fx));
    assert.equal(fx.jobCalls().length, 4);
  });

  test('what an earlier step has pushed is told, although it was on the remote before the call', async (t) => {
    const fx = setupJob(t);
    const jobs = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      if (role === 'implement') fx.at('after', 'commitAll', () => fx.push('be'), (folder) => folder === fx.wt('be'));
      return jobs(req, role, index);
    };
    const run = await fx.runTo('test');
    const pause = jobPause(run, 'test');
    assert.deepEqual([pause.why, pause.push!.map(({ repoId }) => repoId)], ['pushed_early', ['be']]);
    assert.equal(run.steps.test.job!.startRemotes!.be, fx.head('be'));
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
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    const theirs = fx.teammate('be');
    const run = await fx.runTo('test', { job: (_req, nth) => {
      if (nth > 0) return;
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
});
