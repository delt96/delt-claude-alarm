// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { rejectsWith } from './helpers/flow-engine-fixture.js';
import { approvalOf, jobPause, put, seenIn, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

/** Takes the file of the run out of the index only: it stands in the folder as before. */
const unstage = (fx: JobFixture) => git(fx.wt('be'), 'rm', '-q', '--cached', 'be.txt');
const detailOf = (fx: JobFixture, action: string) => fx.run().decisions.findLast((d) => d.action === action)?.detail;

describe('a deletion that is only staged', { concurrency: 4 }, () => {
  test('it holds the approval back', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    unstage(fx);
    const preview = await fx.preview();
    assert.deepEqual(preview.repos.map(({ unfinished }) => unfinished), [{ merging: false, files: ['be.txt'], fileCount: 1 }, undefined]);
    const { artifactVersion } = approvalOf(fx.run());
    await rejectsWith(fx.decide('approve', 'approve', { artifactVersion, seen: seenIn(preview) }), 'conflict', /be: 커밋하지 않은 변경이 있음: be\.txt/);
  });

  test('it takes the approval back between two calls', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: (_req, nth) => {
      if (nth === 0) return { status: 'stopped', reason: '계속할까요?' };
      git(fx.wt('be'), 'commit', '-qm', 'whatever is staged');
      fx.pushAll();
      return undefined;
    } });
    const before = fx.remoteHead('be');
    unstage(fx);
    await fx.decide('push', 'job_answer', { comment: '계속' });
    approvalOf(await fx.stopped());
    assert.match(detailOf(fx, 'approval_lapsed')!, /^be: 앞 호출이 끝난 뒤 작업 폴더가 바뀜\(커밋하지 않은 변경이 있음: be\.txt\)$/);
    assert.equal(fx.remoteHead('be'), before);
  });

  test('a call that leaves one is not done', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => { unstage(fx); } });
    const { pause } = run.steps.test;
    assert.ok(pause?.kind === 'failure' && /커밋하지 않은 변경이 있음: be\.txt/.test(pause.error), JSON.stringify(pause));
  });
});

describe('an AI task that is left out after it threw work of the run away', { concurrency: 4 }, () => {
  test('the reason says so', async (t) => {
    const fx = setupJob(t);
    let start = '';
    await fx.runTo('test', { job: () => {
      start = fx.head('be');
      git(fx.wt('be'), 'reset', '-q', '--hard', 'HEAD~1');
      return { status: 'stopped', reason: '다시 만들까요?' };
    } });
    assert.equal(jobPause(fx.run(), 'test').why, 'stopped');
    await fx.resolve('test', 'skip');
    approvalOf(await fx.goOn('test'));
    assert.equal(detailOf(fx, 'skip'), 'AI 작업이 멈춘 뒤 건너뜀(다시 만들까요?) · 단계를 시작할 때의 커밋이 지금 HEAD에 없음: be(' + start.slice(0, 12) + ')');

    const other = setupJob(t);
    await other.runTo('test', { job: () => { put(other.wt('be'), 'left.txt'); return { status: 'stopped', reason: '다시 만들까요?' }; } });
    await other.resolve('test', 'skip');
    approvalOf(await other.goOn('test'));
    assert.equal(detailOf(other, 'skip'), 'AI 작업이 멈춘 뒤 건너뜀(다시 만들까요?)');
  });
});
