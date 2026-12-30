// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJob } from '../src/flow/job.js';
import { findRepo } from '../src/flow/run-repos.js';
import { approvalOf, elsewhere, jobPause, pushed, put, setupJob, startMerge } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const ONE = { repoId: 'be', title: '다른 요청이 허용될 수 있음', impact: '갱신 직전에 누르면 생김', recommend: 'fix', why: '의도하지 않은 명령이 실행됨', ref: null };
const OLD = { status: 'done', summary: 's', reason: null, tests: [], unchecked: [], documents: [] };

test('an answer without the new fields has none, and a wrong shape is refused', () => {
  assert.deepEqual([parseJob(OLD)!.decisions, parseJob(OLD)!.remaining], [[], []]);
  assert.equal(parseJob({ ...OLD, decisions: [ONE] })!.decisions!.length, 1);
  for (const wrong of [{ decisions: null }, { decisions: [{ ...ONE, recommend: 'later' }] }, { decisions: [{ ...ONE, ref: 3 }] },
    { remaining: [{ repoId: 'be', kind: 'publish', label: 'npm', detail: '' }] }]) assert.equal(parseJob({ ...OLD, ...wrong }), null);
});

test('what only the hub may say of a decision is not taken from the AI', () => {
  const { ref: _ref, ...said } = ONE;
  const remaining = [{ repoId: 'be', kind: 'deploy', label: 'npm 배포', detail: '병합한 뒤' }];
  const answer = parseJob({ ...OLD, decisions: [{ ...ONE, id: 'D7', ruled: { by: '사람' } }, { ...ONE, ref: 'R1' }], remaining })!;
  assert.deepEqual([answer.decisions, answer.remaining], [[said, { ...said, ref: 'R1' }], remaining]);
});

describe('what an AI task did is checked after its call', { concurrency: 4 }, () => {
  test('a push is done once every changed repository is on the remote', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('push', { job: () => fx.pushAll() });
    assert.equal(run.status, 'done');
    assert.deepEqual(pushed(run, 'push'), [['be', 'pushed'], ['fe', 'none']]);
    assert.deepEqual([findRepo(run, 'be')!.pushed, findRepo(run, 'fe')!.pushed], [fx.head('be'), undefined]);
  });

  test('done is not believed while a changed repository is not on the remote', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    const run = await fx.runTo('push', { job: () => fx.push('be') });
    const pause = jobPause(run, 'push');
    assert.equal(pause.why, 'not_pushed');
    assert.deepEqual(pause.push!.map(({ repoId, status }) => [repoId, status]), [['be', 'pushed'], ['fe', 'not_pushed']]);
    assert.deepEqual([findRepo(run, 'be')!.pushed, findRepo(run, 'fe')!.pushed], [fx.head('be'), undefined]);
    assert.equal(run.artifacts.some(({ nodeId }) => nodeId === 'push'), false);
  });

  test('a push before the approval is told', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => fx.pushAll() });
    const pause = jobPause(run, 'test');
    assert.equal(pause.why, 'pushed_early');
    assert.deepEqual(pause.push!.map(({ repoId }) => repoId), ['be']);
    assert.equal(pause.reason, '승인하지 않은 커밋이 반영 대상 브랜치에 있음\nbe: origin main (커밋 1개)');
    assert.deepEqual([findRepo(run, 'be')!.pushed, findRepo(run, 'be')!.mergedUpstream], [undefined, undefined]);
  });

  test('an ordinary merge of the main branch is no early push, a push after it or of something new is', async (t) => {
    const fx = setupJob(t);
    fx.teammate('be');
    const run = await fx.runTo('test', { job: () => {
      fx.merge('be');
      fx.commit('be', 'more.txt');
    } });
    approvalOf(run);
    assert.deepEqual(pushed(run, 'test'), [['be', 'not_pushed'], ['fe', 'none']]);

    const early = await fx.runTo('test', { job: () => {
      fx.merge('be');
      fx.push('be');
      fx.commit('fe', 'new.txt');
      fx.push('fe');
      fx.commit('fe', 'later.txt');
      return { status: 'stopped', reason: '이대로 둘까요?' };
    } });
    const pause = jobPause(early, 'test');
    assert.equal(pause.why, 'pushed_early');
    assert.deepEqual(pause.push!.map(({ repoId, status }) => [repoId, status]), [['be', 'pushed'], ['fe', 'not_pushed']]);
  });

  // From the commits alone this cannot be told from a push, so the reason says only what was seen.
  test('an untouched repository moved forward to a commit that came during the call stops the step, without a word of who pushed', async (t) => {
    const fx = setupJob(t);
    let theirs = '';
    const run = await fx.runTo('test', { job: () => {
      theirs = fx.teammate('fe');
      git(fx.wt('fe'), 'fetch', '-q', 'origin');
      git(fx.wt('fe'), 'merge', '-q', '--ff-only', 'origin/main');
    } });
    const { why, reason, push } = jobPause(run, 'test');
    assert.deepEqual([why, push!.map(({ repoId, head }) => [repoId, head])], ['pushed_early', [['fe', theirs]]]);
    assert.equal(reason, '승인하지 않은 커밋이 반영 대상 브랜치에 있음\nfe: origin main (커밋 1개)');
  });

  test('a source folder that changed is told before anything else', async (t) => {
    for (const repoIds of [['be', 'fe'], ['be']]) {
      const fx = setupJob(t, { repoIds });
      const run = await fx.runTo('test', { job: () => {
        put(fx.paths.be, 'README.md', 'changed\n');
        fx.pushAll();
        elsewhere(fx.wt('be'));
        put(fx.wt('be'), 'left.txt');
        return { status: 'stopped', reason: '무엇을 할까요?' };
      } });
      const { pause, job } = run.steps.test;
      assert.ok(pause?.kind === 'repo_changed', JSON.stringify(pause));
      assert.deepEqual(pause.repos?.map(({ repoId }) => repoId), repoIds.length > 1 ? ['be'] : undefined);
      const early = pause.pushedEarly!.map(({ repoId }) => repoId);
      assert.deepEqual([job!.answer!.status, early, job!.push!.length], ['stopped', ['be'], repoIds.length]);
    }
  });

  test('stopped with a merge half done shows the question, not the merge', async (t) => {
    const fx = setupJob(t);
    fx.teammate('be', 'be.txt', 'theirs\n');
    const run = await fx.runTo('test', { job: () => {
      startMerge(fx, 'be');
      return { status: 'stopped', reason: '어느 쪽이 맞나요?' };
    } });
    const pause = jobPause(run, 'test');
    assert.deepEqual([pause.why, pause.reason], ['stopped', '어느 쪽이 맞나요?']);
    assert.deepEqual(pause.push!.map(({ repoId, status }) => [repoId, status]), [['be', 'not_pushed'], ['fe', 'none']]);
    assert.match(git(fx.wt('be'), 'status'), /unmerged paths/i);
    assert.deepEqual([findRepo(run, 'be')!.mergedUpstream, findRepo(run, 'be')!.confirmedHead], [undefined, fx.head('be')]);
  });

  test('an unread remote does not stop a step that does not push', async (t) => {
    const fx = setupJob(t, { remote: { readRemote: async () => ({ ok: false, error: 'offline' }) } });
    const run = await fx.runTo('push');
    assert.deepEqual([run.steps.test.status, pushed(run, 'test'), run.steps.test.job!.push![0].error], ['done', [['be', 'unread'], ['fe', 'none']], 'offline']);
    assert.equal(jobPause(run, 'push').why, 'not_pushed');
  });
});
