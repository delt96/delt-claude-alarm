// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { findRepo, lastCheckpoint } from '../src/flow/run-repos.js';
import { linearDef } from './helpers/flow-engine-fixture.js';
import { CODEX_M, approvalOf, implementNode, jobNode, pushed, put, setupJob } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

describe('what an AI task made and merged is recorded in the run', { concurrency: 4 }, () => {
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
});
