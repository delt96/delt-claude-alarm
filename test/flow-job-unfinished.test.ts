// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowRun } from '../src/flow/types.js';
import { rejectsWith } from './helpers/flow-engine-fixture.js';
import { approvalOf, put, sendBack, setupJob, startMerge, type JobFixture } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const of = (run: FlowRun, action: string) => run.decisions.filter((d) => d.action === action);

describe('what is not committed is seen at the approval', { concurrency: 4 }, () => {
  const approveNow = async (fx: JobFixture) => {
    const { repos } = await fx.preview();
    const seen = Object.fromEntries(repos.map(({ repoId, head, remote }) => [repoId, { head, remote }]));
    return fx.decide('approve', 'approve', { artifactVersion: approvalOf(fx.run()).artifactVersion, seen });
  };

  test('a merge that was left half done holds the approval back, and another test leads out', async (t) => {
    const fx = setupJob(t);
    fx.teammate('be', 'be.txt', 'theirs\n');
    await fx.runTo('test', { job: (_req, nth) => {
      if (nth === 0) {
        startMerge(fx, 'be');
        return { status: 'stopped', reason: '어느 쪽인가요?' };
      }
      put(fx.wt('be'), 'be.txt', 'both\n');
      git(fx.wt('be'), 'add', '-A');
      git(fx.wt('be'), 'commit', '-qm', 'merge main');
      return undefined;
    } });
    await fx.resolve('test', 'skip');
    const { pause } = (await fx.goOn('test')).steps.approve;
    const [be, fe] = (await fx.preview()).repos;
    assert.deepEqual([be.unfinished, fe.unfinished], [{ merging: true, files: ['be.txt'], fileCount: 1 }, undefined]);
    await rejectsWith(approveNow(fx), 'conflict', /be: 끝나지 않은 병합이 있음/);
    assert.deepEqual([fx.run().steps.approve.pause, of(fx.run(), 'approve')], [pause, []]);

    await fx.decide('approve', 'job_retest');
    approvalOf(await fx.goOn('test'));
    assert.equal((await fx.preview()).repos[0].unfinished, undefined);
    fx.acts.push = () => fx.pushAll();
    assert.equal((await fx.goOn('push')).status, 'done');
  });

  test('files that were left hold it back as well, and a rejection leads out', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test', { job: (_req, nth) => {
      if (nth === 0) for (let i = 10; i < 35; i++) put(fx.wt('be'), `left ${i}.txt`);
    } });
    await fx.resolve('test', 'skip');
    approvalOf(await fx.goOn('test'));
    const { unfinished } = (await fx.preview()).repos[0];
    assert.deepEqual([unfinished!.merging, unfinished!.fileCount, unfinished!.files.length, unfinished!.files[0]], [false, 25, 20, 'left 10.txt']);
    await rejectsWith(approveNow(fx), 'conflict', /be: 커밋하지 않은 변경이 있음: left 10\.txt.* 외 20개/);
    approvalOf(await sendBack(fx));
    await approveNow(fx);
    assert.equal(of(fx.run(), 'approve').filter(({ active }) => active).length, 1);
  });
});
