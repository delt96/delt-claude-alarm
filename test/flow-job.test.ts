// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { findRepo, lastCheckpoint } from '../src/flow/run-repos.js';
import { linearDef } from './helpers/flow-engine-fixture.js';
import {
  CODEX_M, approvalOf, elsewhere, implementNode, jobNode, jobPause, pushed, put, setupJob, startMerge,
} from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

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
    assert.equal(pause.reason, '승인하기 전인데 작업 브랜치의 커밋이 반영 대상 브랜치에 있음\nbe: origin main');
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
    assert.equal(reason, '승인하기 전인데 작업 브랜치의 커밋이 반영 대상 브랜치에 있음\nfe: origin main');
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
      assert.deepEqual([job!.answer!.status, job!.push], ['stopped', undefined]);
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

  test('the merged main is recorded once the step ends', async (t) => {
    const fx = setupJob(t);
    const theirs = fx.teammate('be');
    fx.teammate('fe');
    const run = await fx.runTo('test', { job: () => { fx.merge('be'); } });
    approvalOf(run);
    assert.deepEqual([findRepo(run, 'be')!.mergedUpstream, findRepo(run, 'fe')!.mergedUpstream], [theirs, undefined]);
    assert.deepEqual(pushed(run, 'test'), [['be', 'not_pushed'], ['fe', 'none']]);
  });

  test('a push takes the main that was seen at the approval, never the one it has just made', async (t) => {
    const fx = setupJob(t);
    const theirs = fx.teammate('be');
    await fx.runTo('test');
    fx.acts.push = () => {
      fx.merge('be');
      fx.push('be');
    };
    await fx.approve(fx.run().id);
    fx.store.update(fx.run().id, (r) => {
      r.decisions.findLast(({ action }) => action === 'approve')!.seen = { be: { head: fx.head('be'), remote: theirs }, fe: { head: fx.head('fe'), remote: null } };
    });
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done');
    const be = findRepo(run, 'be')!;
    assert.deepEqual([be.mergedUpstream, be.pushed, fx.remoteHead('be')], [theirs, fx.head('be'), fx.head('be')]);
    const rows = fx.jobCalls().at(-1)!.brief.split('\n').filter((line) => line.startsWith('| '));
    assert.deepEqual(rows.slice(-2).map((line) => line.split(' | ').at(-2)), [theirs, '확인 못 함']);
  });

  test('confirmedHead follows, so a later implementation finds no stray changes', async (t) => {
    const def = linearDef('twice', [
      { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } }, implementNode(), jobNode('test', false), implementNode('again'),
      { id: 'report', kind: 'report' },
    ]);
    const fx = setupJob(t, { defs: [def] });
    fx.teammate('be');
    const plan = ['fe', 'be'].map((id, i) => `### T${i + 1}: 작업\n본문\n저장소: ${id}\n의존: 없음\n파일: a.txt\n완료 조건: 끝남`).join('\n');
    const jobs = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      if (role === 'plan') return { text: plan };
      if (role !== 'implement') return jobs(req, role, index);
      put(req.cwd, 'a.txt', `${index}\n`);
      return undefined;
    };
    const run = await fx.runTo('test', { job: () => {
      fx.merge('be');
      fx.commit('be', 'own.txt');
    } });
    assert.equal(run.status, 'done', JSON.stringify(run.steps.again.pause));
    const work = run.steps.test.attempts[0].repoWork!;
    assert.deepEqual([work.be.status, work.be.commits.length, work.fe.status], ['committed', 2, 'unchanged']);
    const later = run.steps.again.attempts.find(({ repoId }) => repoId === 'be')!;
    assert.equal(git(fx.wt('be'), 'rev-parse', `${later.checkpoint.commits[0]}^`), work.be.commits[1]);
  });

  test('in one repository the commits stay on the call, and the next fix records only its own', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    fx.teammate('be');
    const run = await fx.runTo('test', { job: () => {
      fx.merge('be');
      fx.commit('be', 'own.txt');
    } });
    const { visit, artifactVersion } = approvalOf(run);
    const made = run.steps.test.attempts[0].checkpoint.commits;
    assert.deepEqual([made.length, made[1], lastCheckpoint(run)], [2, fx.head('be'), fx.head('be')]);
    assert.ok(run.repoGit!.mergedUpstream);

    await fx.engine.decide(run.id, { nodeId: 'approve', visit, artifactVersion, action: 'reject', comment: '고쳐라' });
    const again = await fx.goOn('test');
    const fix = again.steps.implement.attempts.at(-1)!.checkpoint.commits;
    assert.deepEqual([fix.length, git(fx.wt('be'), 'rev-parse', `${fix[0]}^`)], [1, made[1]]);
  });

  test('an unread remote does not stop a step that does not push', async (t) => {
    const fx = setupJob(t, { remote: { readRemote: async () => ({ ok: false, error: 'offline' }) } });
    const run = await fx.runTo('push');
    assert.deepEqual([run.steps.test.status, pushed(run, 'test'), run.steps.test.job!.push![0].error], ['done', [['be', 'unread'], ['fe', 'none']], 'offline']);
    assert.equal(jobPause(run, 'push').why, 'not_pushed');
  });
});
