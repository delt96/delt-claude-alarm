// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { FlowError } from '../src/flow/errors.js';
import { remoteOps } from '../src/flow/remote.js';
import type { FlowRun } from '../src/flow/types.js';
import { deferred, linearDef, rejectsWith } from './helpers/flow-engine-fixture.js';
import {
  approvalOf, elsewhere, implementNode, jobNode, jobPause, put, seenIn, setupJob, solve, type JobFixture, type Seen,
} from './helpers/flow-job-fixture.js';
import { commitFile, git, restartMulti } from './helpers/flow-multi-fixture.js';

const APPROVE = { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } } as const;
const NO_MERGE = linearDef('no-merge', [implementNode(), { ...APPROVE }, jobNode('push', true)], [['approve', 'implement']]);
const NO_PUSH = linearDef('no-push', [implementNode(), jobNode('test', false), { ...APPROVE }], [['approve', 'implement']]);

const approve = (fx: JobFixture, seen?: unknown, via?: 'telegram') =>
  fx.decide('approve', 'approve', { artifactVersion: approvalOf(fx.run()).artifactVersion, ...(seen !== undefined && { seen: seen as Seen }), via });
/** What Telegram sends back with an approval */
const seenWithTarget = async (fx: JobFixture): Promise<Seen> =>
  Object.fromEntries((await fx.preview()).repos.map(({ repoId, head, remote, targetId }) => [repoId, { head, remote, targetId: targetId! }]));
const refusal = async (...args: Parameters<typeof rejectsWith>) => (await rejectsWith(...args) as FlowError).reason;
/** Another bare remote of be, at the same commits */
function twinOf(fx: JobFixture): string {
  const twin = path.join(fx.root, 'remotes', 'twin.git');
  git(fx.root, 'clone', '-q', '--bare', git(fx.wt('be'), 'remote', 'get-url', 'origin'), twin);
  return twin;
}
const approvals = (run: FlowRun) => run.decisions.filter(({ action }) => action === 'approve');
const named = (commits: Array<{ subject: string }>) => commits.map(({ subject }) => subject);

describe('a push is approved as it was seen', { concurrency: 4 }, () => {
  test('without what was seen, or after it has changed, nothing is approved', async (t) => {
    const fx = setupJob(t);
    const { pause } = (await fx.runTo('test')).steps.approve;
    const seen = seenIn(await fx.preview());
    assert.deepEqual(seen, { be: { head: fx.head('be'), remote: fx.remoteHead('be') }, fe: { head: fx.head('fe'), remote: fx.remoteHead('fe') } });
    for (const wrong of [undefined, {}, { be: seen.be }, { ...seen, more: seen.be }, { ...seen, be: { head: seen.be.head } }, { ...seen, be: null }, { ...seen, be: { ...seen.be, targetId: null } }, []]) {
      assert.equal(await refusal(approve(fx, wrong), 'bad_request', /본 내용/), undefined);
    }
    fx.teammate('be');
    assert.equal(await refusal(approve(fx, seen), 'conflict', /be/), 'changed');
    const now = seenIn(await fx.preview());
    fx.commit('fe', 'later.txt');
    assert.equal(await refusal(approve(fx, now), 'conflict', /fe/), 'changed');
    assert.deepEqual([fx.run().steps.approve.pause, approvals(fx.run())], [pause, []]);

    const last = seenIn(await fx.preview());
    await approve(fx, last);
    assert.deepEqual(approvals(fx.run()).map((d) => [d.seen, 'via' in d]), [[last, false]]);
  });

  test('of two approvals at once one counts', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    const seen = seenIn(await fx.preview());
    const results = await Promise.allSettled([approve(fx, seen), approve(fx, seen)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    const refused = results.find((result) => result.status === 'rejected')!;
    assert.deepEqual([refused.reason.code, refused.reason.reason, refused.reason.details], ['conflict', 'busy', undefined]);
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
    const answer = refusal(approve(fx, seen), 'conflict');
    await reading.promise;
    const stopping = fx.engine.stop();
    go.resolve();
    assert.deepEqual([await answer, await refusal(approve(fx, seen), 'conflict')], ['busy', 'busy']);
    await stopping;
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

  for (const [what, option] of [['the address of a remote', []], ['only the address for pushes', ['--push']]] as const) {
    test(`once ${what} is another one, an approval that names the target is refused`, async (t) => {
      const fx = setupJob(t, { repoIds: ['be'] });
      const { pause } = (await fx.runTo('test')).steps.approve;
      const seen = await seenWithTarget(fx);
      assert.ok(Object.values(seen).every(({ targetId }) => typeof targetId === 'string'));
      git(fx.wt('be'), 'remote', 'set-url', ...option, 'origin', twinOf(fx));
      assert.equal(await refusal(approve(fx, seen), 'conflict', /바뀌어 승인하지 않음: be\./), 'changed');
      assert.deepEqual([fx.run().steps.approve.pause, approvals(fx.run())], [pause, []]);

      // The dashboard names no target.
      const plain = seenIn(await fx.preview());
      await approve(fx, plain);
      assert.deepEqual(approvals(fx.run()).map((d) => d.seen), [plain]);
    });
  }

  test('an approval that names the target is recorded without it', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    await approve(fx, await seenWithTarget(fx));
    assert.deepEqual(Object.values(approvals(fx.run())[0].seen!).map((one) => Object.keys(one)), [['head', 'remote'], ['head', 'remote']]);
  });

  test('a remote that is pushed to elsewhere has no target to name', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    const twin = twinOf(fx);
    git(fx.wt('be'), 'remote', 'set-url', '--push', 'origin', twin);
    const targets = async () => (await fx.preview()).repos.map(({ repoId, status, targetId }) => [repoId, status, targetId === null]);
    assert.deepEqual(await targets(), [['be', 'not_pushed', true], ['fe', 'none', false]]);
    git(fx.wt('be'), 'remote', 'set-url', '--push', '--add', 'origin', fx.paths.be);
    assert.deepEqual(await targets(), [['be', 'not_pushed', true], ['fe', 'none', false]], 'two of them');
    git(fx.wt('be'), 'config', '--unset-all', 'remote.origin.pushurl');
    git(fx.wt('be'), 'remote', 'set-url', '--push', 'origin', twin);

    const plain = seenIn(await fx.preview());
    git(fx.wt('be'), 'push', '-q', twin, 'HEAD:refs/heads/main');
    for (const targetId of ['', 'any', (await seenWithTarget(fx)).fe.targetId!]) {
      assert.equal(await refusal(approve(fx, { ...plain, be: { ...plain.be, targetId } }), 'conflict', /be/), 'changed');
    }
    await approve(fx, plain);
    assert.deepEqual(approvals(fx.run()).map((d) => d.seen), [plain]);
  });

  test('an address that changes while the remote is read leaves the preview without a target', async (t) => {
    let during = () => {};
    const fx = setupJob(t, { repoIds: ['be'], remote: { readRemote: async (...args) => {
      const read = await remoteOps.readRemote(...args);
      during();
      return read;
    } } });
    await fx.runTo('test');
    const twin = twinOf(fx);
    during = () => { git(fx.wt('be'), 'remote', 'set-url', 'origin', twin); };
    const [be] = (await fx.preview()).repos;
    assert.deepEqual([be.targetId, be.remote], [null, fx.remoteHead('be')]);
    assert.notEqual((await fx.preview()).repos[0].targetId, null);
  });

  test('the preview opens without an address to read', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('test');
    git(fx.wt('be'), 'config', '--unset-all', 'remote.origin.url');
    const { repos: [be, fe] } = await fx.preview();
    assert.deepEqual([be.targetId, be.remote, be.status, be.commits.length], [null, null, 'unread', 1]);
    assert.notEqual(fe.targetId, null);
  });

  test('changes left in the folder and a folder on another branch refuse as changed, the preview gives no reason', async (t) => {
    const fx = setupJob(t);
    const { pause } = (await fx.runTo('test')).steps.approve;
    const seen = seenIn(await fx.preview());
    put(fx.wt('be'), 'left.txt');
    assert.equal(await refusal(approve(fx, seen), 'conflict', /커밋하지 않은 변경이 있음: left\.txt/), 'changed');
    git(fx.wt('be'), 'clean', '-qf');
    elsewhere(fx.wt('fe'));
    const refused = await rejectsWith(approve(fx, seen), 'conflict') as FlowError;
    const unread = await rejectsWith(fx.preview(), 'conflict') as FlowError;
    assert.deepEqual([refused.reason, refused.details, unread.reason], ['changed', undefined, undefined]);
    assert.equal(refused.message, unread.message);
    assert.deepEqual([fx.run().steps.approve.pause, approvals(fx.run())], [pause, []]);
  });

  test('an approval that cannot be saved gives no reason, and can be given again', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    const { pause } = (await fx.runTo('test')).steps.approve;
    const seen = await seenWithTarget(fx);
    const broken = t.mock.method(fx.store, 'update', () => { throw new Error('disk full'); });
    await assert.rejects(approve(fx, seen), (err: FlowError) => err.message === 'disk full' && err.reason === undefined);
    broken.mock.restore();
    assert.deepEqual([fx.run().steps.approve.pause, approvals(fx.run())], [pause, []]);
    await approve(fx, seen);
    assert.equal(approvals(fx.run()).length, 1);
  });

  test('only what came over Telegram is recorded so', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    approvalOf(await fx.runTo('test'));
    await fx.decide('approve', 'job_retest');
    const { artifactVersion } = approvalOf(await fx.goOn('test'));
    await fx.decide('approve', 'reject', { artifactVersion, comment: '고쳐라', via: 'telegram' });
    approvalOf(await fx.goOn('test'));
    fx.acts.push = () => ({ status: 'stopped', reason: '물어볼 것' });
    await approve(fx, await seenWithTarget(fx), 'telegram');
    jobPause(await fx.goOn('push'), 'push');
    await fx.decide('push', 'job_retest', { via: 'telegram' });
    assert.deepEqual(fx.run().decisions.map((d) => [d.action, 'via' in d ? d.via : 'none']),
      [['job_retest', 'none'], ['reject', 'telegram'], ['approve', 'telegram'], ['job_retest', 'telegram']]);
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
