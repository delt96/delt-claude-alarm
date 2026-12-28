// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { flowCard } from '../src/flow/card.js';
import type { FlowRun } from '../src/flow/types.js';
import { FlowNotices } from '../src/hub/flow-notices.js';
import { linearDef, rejectsWith } from './helpers/flow-engine-fixture.js';
import {
  CODEX_M, FAILED, approvalOf, dieIn, implementNode, jobNode, put, sendBack, setupJob, startMerge, type JobFixture,
} from './helpers/flow-job-fixture.js';
import { git, restartMulti } from './helpers/flow-multi-fixture.js';

const short = (hash: string) => hash.slice(0, 12);
const of = (run: FlowRun, action: string) => run.decisions.filter((d) => d.action === action);
const pushCalls = (fx: JobFixture) => fx.jobCalls().filter(({ brief }) => brief.includes('push 단계에서 할 일')).length;
/** Does something the moment the approval is saved, before the step that pushes begins. */
const onApproval = (fx: JobFixture, act: () => unknown) => fx.atSave('after', (r) => r.steps.approve.status === 'done', act);

function assertLapsed(fx: JobFixture, run: FlowRun, visit: number, detail: RegExp): void {
  assert.ok(approvalOf(run).visit > visit);
  const [lapsed] = of(run, 'approval_lapsed');
  assert.deepEqual([lapsed.by, lapsed.nodeId, lapsed.visit, lapsed.active], ['auto', 'approve', visit, true]);
  assert.match(lapsed.detail!, detail);
  assert.deepEqual(of(run, 'approve').map(({ active }) => active), [false]);
  assert.deepEqual([pushCalls(fx), run.steps.push.status, run.steps.push.job], [0, 'pending', undefined]);
}

describe('a push goes only by what was approved', { concurrency: 4 }, () => {
  for (const [name, act, detail] of [
    ['a commit', (fx: JobFixture) => fx.commit('fe', 'sneak.txt'), /^fe: HEAD가 승인한 [0-9a-f]{12}에서 [0-9a-f]{12}로 바뀜$/],
    ['a file', (fx: JobFixture) => put(fx.wt('be'), 'left.txt'), /^be: 커밋하지 않은 변경이 있음: left\.txt$/],
    ['a merge', (fx: JobFixture) => {
      fx.teammate('be', 'be.txt', 'theirs\n');
      startMerge(fx, 'be');
    }, /^be: 끝나지 않은 병합이 있음$/],
  ] as const) {
    test(`${name} after the approval has it asked for again`, async (t) => {
      const fx = setupJob(t);
      const { visit } = approvalOf(await fx.runTo('test'));
      const theirs = fx.remoteHead('fe');
      onApproval(fx, () => act(fx));
      await fx.approve(fx.run().id);
      assertLapsed(fx, await fx.stopped(), visit, detail);
      assert.equal(fx.remoteHead('fe'), theirs);
      if (name !== 'a commit') return;

      fx.acts.push = () => ['be', 'fe'].forEach(fx.push);
      const run = await fx.goOn('push');
      assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
      assert.deepEqual([of(run, 'approve').map(({ active }) => active), pushCalls(fx)], [[false, true], 1]);
    });
  }

  test('also after a wait for the limit, and when what was seen is not recorded', async (t) => {
    let busy = false;
    const fx = setupJob(t, { limitsFor: (ai) => (busy && ai === 'claude' ? { fiveHour: { usedPercent: 99, resetsAt: null }, updatedAt: 0 } : null) });
    const { visit } = approvalOf(await fx.runTo('test'));
    busy = true;
    await fx.approve(fx.run().id);
    assert.equal((await fx.stopped()).steps.push.pause?.kind, 'limit_wait');
    fx.commit('be', 'later.txt');
    busy = false;
    await fx.resolve('push', 'recheck');
    const run = await fx.stopped();
    assertLapsed(fx, run, visit, new RegExp(`^be: HEAD가 승인한 [0-9a-f]{12}에서 ${short(fx.head('be'))}로 바뀜$`));

    busy = true;
    await fx.approve(run.id);
    await fx.stopped();
    fx.store.update(run.id, (r) => { delete r.decisions.findLast(({ action }) => action === 'approve')!.seen; });
    busy = false;
    await fx.resolve('push', 'recheck');
    const again = await fx.stopped();
    approvalOf(again);
    assert.deepEqual([of(again, 'approval_lapsed').map(({ active }) => active), pushCalls(fx)], [[false, true], 0]);
    assert.match(of(again, 'approval_lapsed')[1].detail!, /본 내용/);
  });

  test('also after a permission stop', async (t) => {
    const fx = setupJob(t);
    const { visit } = approvalOf(await fx.runTo('test'));
    onApproval(fx, () => fx.setPolicy({ allowAiWork: false }));
    await fx.approve(fx.run().id);
    const { pause } = (await fx.stopped()).steps.push;
    assert.ok(pause?.kind === 'failure' && pause.permission, JSON.stringify(pause));
    fx.commit('be', 'later.txt');
    fx.setPolicy({ allowAiWork: true });
    await fx.resolve('push', 'retry');
    assertLapsed(fx, await fx.stopped(), visit, /^be: HEAD/);
  });

  test('also after a restart of the hub', async (t) => {
    const fx = setupJob(t);
    const { visit } = approvalOf(await fx.runTo('test'));
    let stopping: Promise<void> | undefined;
    onApproval(fx, () => { stopping = fx.engine.stop(); });
    await fx.approve(fx.run().id);
    await stopping;
    fx.commit('be', 'later.txt');
    const { id } = fx.run();
    const next = restartMulti(t, fx);
    next.setPolicy({ allowAiWork: true });
    await next.engine.recover();
    const { current, steps } = next.get(id);
    await next.engine.resolve(id, current!, 'retry', { visit: steps[current!].pause!.visit });
    const run = await next.until(id, (r) => r.steps.approve.pause !== undefined, 120_000);
    assertLapsed(fx, run, visit, /^be: HEAD/);
    assert.equal(next.agent.calls.length, 0);
  });

  test('what a call of the step has done itself takes no approval back', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: (_req, nth) => {
      if (nth > 0) return fx.pushAll();
      fx.commit('be', 'half.txt');
      put(fx.wt('be'), 'left.txt');
      return FAILED;
    } });
    fs.rmSync(path.join(fx.wt('be'), 'left.txt'));
    const run = await fx.retry('push');
    assert.deepEqual([run.status, of(run, 'approval_lapsed'), pushCalls(fx)], ['done', [], 2]);
    const died = setupJob(t);
    const { next, resolve } = await dieIn(t, died, 'push', () => died.commit('be', 'half.txt'));
    next.agent.script = () => {
      died.pushAll();
      return undefined;
    };
    const after = await resolve('retry');
    assert.deepEqual([after.status, of(after, 'approval_lapsed'), next.agent.calls.length], ['done', [], 1]);
  });

  test('a review in between is made again, a notice goes out each time, and nothing goes round without the person', async (t) => {
    const def = linearDef('between', [
      implementNode(), { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } }, { id: 'look', kind: 'review', roles: [{ ...CODEX_M }], review: {} },
      jobNode('push', true),
    ], [['approve', 'implement']]);
    const fx = setupJob(t, { defs: [def] });
    const told: string[] = [];
    const notices = new FlowNotices(path.join(fx.root, 'notices.json'), ({ kind, step }) => told.push(`${kind} ${step}`));
    notices.start([]);
    fx.engine.on('run', (run: FlowRun) => notices.observe(flowCard(run)));
    await fx.runTo('implement');
    const reviews = () => fx.agent.roles().filter((role) => role === 'review').length;
    for (const nth of [1, 2]) {
      fx.atSave('after', (r) => r.steps.look.status === 'done', () => fx.commit('be', `late ${nth}.txt`));
      await fx.approve(fx.run().id);
      const run = await fx.stopped();
      approvalOf(run);
      assert.deepEqual([reviews(), of(run, 'approval_lapsed').length, pushCalls(fx)], [nth, nth, 0]);
      assert.deepEqual(told, Array.from({ length: nth + 1 }, () => 'approve approve'));
      assert.equal(run.artifacts.some(({ nodeId, active }) => nodeId === 'look' && active), false);
    }
    await fx.waitFor(() => !fx.engine.hasLiveWork());
    assert.equal(of(fx.run(), 'approval_lapsed').length, 2);
  });
});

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
