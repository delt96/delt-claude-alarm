// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { remoteOps } from '../src/flow/remote.js';
import type { FlowRun } from '../src/flow/types.js';
import { deferred, linearDef, rejectsWith } from './helpers/flow-engine-fixture.js';
import {
  approvalOf, implementNode, jobNode, jobPause, seenIn, setupJob, solve, type JobFixture, type Seen,
} from './helpers/flow-job-fixture.js';
import { commitFile, git, restartMulti } from './helpers/flow-multi-fixture.js';

const APPROVE = { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } } as const;
const NO_MERGE = linearDef('no-merge', [implementNode(), { ...APPROVE }, jobNode('push', true)], [['approve', 'implement']]);
const NO_PUSH = linearDef('no-push', [implementNode(), jobNode('test', false), { ...APPROVE }], [['approve', 'implement']]);

const approve = (fx: JobFixture, seen?: unknown) =>
  fx.decide('approve', 'approve', { artifactVersion: approvalOf(fx.run()).artifactVersion, ...(seen !== undefined && { seen: seen as Seen }) });
const approvals = (run: FlowRun) => run.decisions.filter(({ action }) => action === 'approve');
const named = (commits: Array<{ subject: string }>) => commits.map(({ subject }) => subject);

describe('a push is approved as it was seen', { concurrency: 4 }, () => {
  test('without what was seen, or after it has changed, nothing is approved', async (t) => {
    const fx = setupJob(t);
    const { pause } = (await fx.runTo('test')).steps.approve;
    const seen = seenIn(await fx.preview());
    assert.deepEqual(seen, { be: { head: fx.head('be'), remote: fx.remoteHead('be') }, fe: { head: fx.head('fe'), remote: fx.remoteHead('fe') } });
    for (const wrong of [undefined, {}, { be: seen.be }, { ...seen, more: seen.be }, { ...seen, be: { head: seen.be.head } }, { ...seen, be: null }, []]) {
      await rejectsWith(approve(fx, wrong), 'bad_request', /본 내용/);
    }
    fx.teammate('be');
    await rejectsWith(approve(fx, seen), 'conflict', /be/);
    const now = seenIn(await fx.preview());
    fx.commit('fe', 'later.txt');
    await rejectsWith(approve(fx, now), 'conflict', /fe/);
    assert.deepEqual([fx.run().steps.approve.pause, approvals(fx.run())], [pause, []]);

    const last = seenIn(await fx.preview());
    await approve(fx, last);
    assert.deepEqual(approvals(fx.run()).map((d) => d.seen), [last]);
  });

  test('of two approvals at once one counts', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    const seen = seenIn(await fx.preview());
    const results = await Promise.allSettled([approve(fx, seen), approve(fx, seen)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    const refused = results.find((result) => result.status === 'rejected')!;
    assert.equal(refused.reason.code, 'conflict');
    assert.equal(approvals(fx.run()).length, 1);
  });

  test('a run cancelled while the remotes are read is not approved any more', async (t) => {
    const reading = deferred();
    const go = deferred();
    let held = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => {
      if (held) {
        reading.resolve();
        await go.promise;
      }
      return remoteOps.readRemote(...args);
    } } });
    await fx.runTo('test');
    const seen = seenIn(await fx.preview());
    held = true;
    const answer = rejectsWith(approve(fx, seen), 'conflict');
    await reading.promise;
    await fx.engine.cancel(fx.run().id);
    go.resolve();
    await answer;
    assert.deepEqual([fx.run().status, approvals(fx.run())], ['cancelled', []]);
  });

  test('a hub that stops while the remotes are read approves nothing', async (t) => {
    const reading = deferred();
    const go = deferred();
    let held = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => {
      if (held) {
        reading.resolve();
        await go.promise;
      }
      return remoteOps.readRemote(...args);
    } } });
    const { pause } = (await fx.runTo('test')).steps.approve;
    const seen = seenIn(await fx.preview());
    held = true;
    const answer = rejectsWith(approve(fx, seen), 'conflict');
    await reading.promise;
    const stopping = fx.engine.stop();
    go.resolve();
    await Promise.all([answer, stopping]);
    const next = restartMulti(t, fx);
    await next.engine.recover();
    const run = next.get(fx.run().id);
    assert.deepEqual([run.steps.approve.pause, approvals(run)], [pause, []]);
  });

  test('an unread remote can be approved as unread', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    await fx.runTo('test');
    const before = seenIn(await fx.preview());
    down = true;
    await rejectsWith(approve(fx, before), 'conflict');
    const preview = await fx.preview();
    assert.deepEqual(preview.repos.map(({ repoId, remote, status, error }) => [repoId, remote, status, error]), [['be', null, 'unread', 'offline'], ['fe', null, 'none', 'offline']]);
    down = false;
    await rejectsWith(approve(fx, seenIn(preview)), 'conflict');
    down = true;
    fx.acts.push = () => ({ status: 'stopped', reason: '원격이 바뀜' });
    await approve(fx, seenIn(preview));
    assert.equal(jobPause(await fx.goOn('push'), 'push').why, 'stopped');
    assert.match(fx.jobCalls().at(-1)!.brief, /\| 확인 못 함 \| 커밋 1개 \|/);
  });

  test('an approval with no push after it needs nothing seen', async (t) => {
    const fx = setupJob(t, { defs: [NO_PUSH] });
    await fx.runTo('test');
    await rejectsWith(fx.preview(), 'bad_request');
    await approve(fx);
    const run = await fx.until(fx.run().id, (r) => r.finishedAt !== undefined);
    assert.deepEqual([run.status, approvals(run).map((d) => 'seen' in d)], ['done', [false]]);
  });
});

describe('what an approval before a push is about', { concurrency: 4 }, () => {
  test('the preview opens when the merge step was skipped or is not there', async (t) => {
    const none = setupJob(t, { defs: [NO_MERGE] });
    await none.runTo('implement');
    const without = await none.preview();
    assert.deepEqual([without.pushStep, without.retest, without.result], ['push', null, null]);
    assert.deepEqual(without.repos.map(({ repoId, status, commits }) => [repoId, status, commits.length]), [['be', 'not_pushed', 1], ['fe', 'none', 0]]);

    const skipped = setupJob(t);
    await skipped.runTo('test', { job: () => ({ status: 'stopped', reason: '모르겠음' }) });
    await skipped.resolve('test', 'skip');
    approvalOf(await skipped.goOn('test'));
    const { retest, result, repos } = await skipped.preview();
    assert.deepEqual([retest, result, repos[0].commits.length], ['test', null, 1]);
  });

  test('it has the result of the merge, what goes up, and what came to the remote since', async (t) => {
    const fx = setupJob(t);
    fx.teammate('be', 'be.txt', 'theirs\n');
    const run = await fx.runTo('test', { job: () => {
      solve(fx, 'be');
      return { tests: [{ repoId: 'be', name: '단위', result: 'fail', note: '1건' }] };
    } });
    approvalOf(run);
    fx.teammate('be', 'later.txt');
    fx.teammate('fe', 'other.txt');
    const { pushStep, retest, result, repos: [be, fe] } = await fx.preview();
    assert.deepEqual([pushStep, retest, result], ['push', 'test', run.artifacts.find(({ job }) => job)!.job]);
    assert.deepEqual([result!.merges[0].conflicts, result!.answer.tests[0].result], [1, 'fail']);
    assert.deepEqual([be.target, be.head, be.remote, be.status], [{ remote: 'origin', branch: 'main' }, fx.head('be'), fx.remoteHead('be'), 'not_pushed']);
    assert.deepEqual([be.commits.length, be.commits.at(-1)!.subject, named(be.before), named(be.newUpstream)], [2, 'merge main', [], ['team: later.txt']]);
    assert.deepEqual([fe.status, fe.commits, fe.before, named(fe.newUpstream)], ['none', [], [], ['team: other.txt']]);
  });

  test('commits from before the run are counted apart, and not at all where nothing goes up', async (t) => {
    const fx = setupJob(t, { defs: [NO_MERGE] });
    for (const repoId of ['be', 'fe']) commitFile(fx.paths[repoId], 'before.txt', 'x\n', `before in ${repoId}`);
    await fx.runTo('implement');
    const [be, fe] = (await fx.preview()).repos;
    assert.deepEqual([be.commits.length, named(be.before)], [1, ['before in be']]);
    assert.doesNotMatch(named(be.commits).join(), /before/);
    assert.deepEqual([fe.status, fe.commits, fe.before], ['none', [], []]);
  });

  test('with the remote unread, what goes up is counted from where it was read last', async (t) => {
    let down = false;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    commitFile(fx.paths.be, 'before.txt', 'x\n', 'before');
    fx.teammate('be');
    await fx.runTo('test', { job: () => { fx.merge('be'); } });
    down = true;
    const [be] = (await fx.preview()).repos;
    assert.deepEqual([be.commits.length, named(be.before), be.newUpstream], [2, ['before'], []]);
    assert.doesNotMatch(named(be.commits).join(), /team:/);

    // Nothing of the run has read it: what the user has fetched is the last there is.
    const other = setupJob(t, { defs: [NO_MERGE], remote: { readRemote: async () => ({ ok: false, error: 'offline' }) } });
    commitFile(other.paths.be, 'before.txt', 'x\n', 'before');
    await other.runTo('implement');
    const [first] = (await other.preview()).repos;
    assert.deepEqual([first.commits.length, named(first.before)], [1, ['before']]);
  });

  test('it is read only for a step that waits, and only in the folders of the run', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    await rejectsWith(fx.preview('push'), 'conflict');
    await rejectsWith(fx.preview('nothing'), 'bad_request');
    const branch = git(fx.wt('fe'), 'branch', '--show-current');
    git(fx.wt('fe'), 'checkout', '-q', '-b', 'elsewhere');
    await rejectsWith(fx.preview(), 'conflict', /fe/);
    git(fx.wt('fe'), 'checkout', '-q', branch);
    fx.acts.push = () => ({ status: 'stopped', reason: '물어볼 것' });
    await fx.approve(fx.run().id);
    jobPause(await fx.goOn('push'), 'push');
    const { pushStep, repos } = await fx.preview('push');
    assert.deepEqual([pushStep, repos.map(({ status }) => status)], ['push', ['not_pushed', 'none']]);
    await fx.engine.cancel(fx.run().id);
    await rejectsWith(fx.preview(), 'conflict');
  });
});
