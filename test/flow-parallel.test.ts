// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import type { Ai, ConductorSetup, FlowRun, Pause, StepNode } from '../src/flow/types.js';
import { COMBOS, FakeAgent, deferred, linearDef, rejectsWith, roleOf, settle, setup, ticketOf, type Script, type SetupOptions } from './helpers/flow-engine-fixture.js';

const REJECT = { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '고칠 것', detail: '이 부분을 고쳐라', file: null }] } };

type TaskSpec = { id: string; deps?: string; files?: string };

function planText(tasks: TaskSpec[]): string {
  return ['# 계획', ...tasks.flatMap((task) => [
    `### ${task.id}: 작업 ${task.id}`,
    `${task.id} 본문`,
    `완료 조건: ${task.id} 끝`,
    ...(task.deps ? [`의존: ${task.deps}`] : []),
    ...(task.files ? [`파일: ${task.files}`] : []),
  ])].join('\n');
}

const taskOf = (req: AgentRequest) => /^# 작업 (T[0-9]+):/m.exec(req.brief)?.[1] ?? '';
const isFinal = (req: AgentRequest) => req.brief.includes('최종 리뷰');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function parallelDef(implement: Partial<NonNullable<StepNode['implement']>> = {}, node: Partial<StepNode> = {}) {
  return linearDef('parallel', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex', ...node, implement: { mode: 'parallel', maxParallel: 3, ...implement } },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
    { id: 'report', kind: 'report' },
  ], [['approve', 'plan'], ['review', 'implement']]);
}

async function startParallel(t: TestContext, tasks: TaskSpec[], opts: {
  implement?: Partial<NonNullable<StepNode['implement']>>;
  node?: Partial<StepNode>;
  limitsFor?: SetupOptions['limitsFor'];
  script?: Script;
  before?: (fx: ReturnType<typeof setup>) => void;
  conductor?: ConductorSetup;
} = {}) {
  const def = { ...parallelDef(opts.implement, opts.node), ...(opts.conductor && { conductor: opts.conductor }) };
  const fx = setup(t, { defs: [def], limitsFor: opts.limitsFor });
  const text = planText(tasks);
  fx.agent.script = (req, role, index) => (role === 'plan' ? { text } : opts.script?.(req, role, index));
  opts.before?.(fx);
  const { id } = await fx.start({ defId: 'parallel' });
  await fx.approve(id);
  return { fx, id };
}

function concurrency() {
  const inflight = new Set<string>();
  const overlaps: Array<[string, string]> = [];
  let peak = 0;
  return {
    get peak() { return peak; },
    overlaps,
    async hold(taskId: string, ms: number) {
      for (const other of inflight) overlaps.push([other, taskId]);
      inflight.add(taskId);
      peak = Math.max(peak, inflight.size);
      await pause(ms);
      inflight.delete(taskId);
    },
  };
}

test('independent tasks run at once in their own worktrees and merge one by one', async (t) => {
  const gates: Record<string, ReturnType<typeof deferred>> = { T1: deferred(), T2: deferred() };
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
    { id: 'T3', deps: 'T1, T2', files: 'c.txt' },
  ], {
    script: async (req, role) => {
      if (role === 'implement') await gates[taskOf(req)]?.promise;
      return undefined;
    },
  });
  const implementCalls = () => fx.agent.calls.filter((c) => roleOf(c) === 'implement');
  await fx.waitFor(() => implementCalls().length === 2);
  const run = fx.get(id);
  assert.deepEqual(implementCalls().map(taskOf).sort(), ['T1', 'T2']);
  for (const call of implementCalls()) {
    assert.equal(call.cwd, path.join(fx.root, `wt-${id}-${taskOf(call)}`));
    assert.notEqual(call.cwd, run.worktree);
  }
  assert.notEqual(implementCalls()[0].cwd, implementCalls()[1].cwd);
  assert.equal(run.steps.implement.tasks?.T1.status, 'running');
  assert.equal(run.steps.implement.tasks?.T2.status, 'running');
  assert.equal(run.steps.implement.tasks?.T3.status, 'queued');

  gates.T1.resolve();
  await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'merged');
  await settle();
  assert.deepEqual(implementCalls().map(taskOf).sort(), ['T1', 'T2']);
  gates.T2.resolve();

  const done = await fx.until(id, (r) => r.status === 'done');
  const step = done.steps.implement;
  assert.deepEqual(Object.entries(step.tasks!).map(([taskId, s]) => [taskId, s.status]), [['T1', 'merged'], ['T2', 'merged'], ['T3', 'merged']]);
  assert.deepEqual(step.taskEvents!.map((e) => [e.taskId, e.kind, e.detail]), [['T1', 'merged', 'm1'], ['T2', 'merged', 'm2'], ['T3', 'merged', 'm3']]);
  assert.deepEqual(step.tasksDone, ['T1', 'T2', 'T3']);
  assert.equal(step.tasks!.T3.headBefore, 'm2');
  assert.deepEqual(fx.wt.merged.map((m) => m.message), ['Merge T1: 작업 T1', 'Merge T2: 작업 T2', 'Merge T3: 작업 T3']);
  assert.deepEqual(fx.wt.removedTasks, ['T1', 'T2', 'T3']);
  assert.match(implementCalls()[0].brief, /# 작업 폴더/);
  assert.match(implementCalls()[0].brief, /a\.txt/);
  const summary = done.artifacts.find((a) => a.nodeId === 'implement')!;
  assert.match(fx.readDoc(summary.file), /- T1 작업 T1: 합침\(커밋 c1, 합친 커밋 m1\)/);
  assert.deepEqual(done.steps.review.status, 'done');
});

test('maxParallel caps the calls in flight', async (t) => {
  const seen = concurrency();
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
    { id: 'T3', deps: '없음', files: 'c.txt' },
    { id: 'T4', deps: '없음', files: 'd.txt' },
  ], {
    implement: { maxParallel: 2 },
    script: async (req, role) => {
      if (role === 'implement') await seen.hold(taskOf(req), 15);
      return undefined;
    },
  });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(seen.peak, 2);
  assert.deepEqual(run.steps.implement.tasksDone.toSorted(), ['T1', 'T2', 'T3', 'T4']);
});

test('a task without 파일 runs alone', async (t) => {
  const seen = concurrency();
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음' },
    { id: 'T3', deps: '없음', files: 'c.txt' },
  ], {
    script: async (req, role) => {
      if (role === 'implement') await seen.hold(taskOf(req), 15);
      return undefined;
    },
  });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.ok(seen.overlaps.some(([a, b]) => [a, b].sort().join() === 'T1,T3'));
  assert.deepEqual(seen.overlaps.filter((pair) => pair.includes('T2')), []);
  assert.deepEqual(run.steps.implement.tasksDone.toSorted(), ['T1', 'T2', 'T3']);
});

test('a task that changes nothing is merged as empty', async (t) => {
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
  ], { before: (fx) => fx.wt.emptyTasks.add('T2') });
  const run = await fx.until(id, (r) => r.status === 'done');
  const tasks = run.steps.implement.tasks!;
  assert.equal(tasks.T2.status, 'merged');
  assert.equal(tasks.T2.empty, true);
  assert.equal(tasks.T2.mergeCommit, undefined);
  assert.equal(tasks.T1.empty, undefined);
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T1']);
  assert.ok(fx.wt.removedTasks.includes('T2'));
  assert.deepEqual(run.steps.implement.taskEvents!.map((e) => [e.taskId, e.kind]).toSorted(), [['T1', 'merged'], ['T2', 'merged_empty']]);
  const summary = run.artifacts.find((a) => a.nodeId === 'implement')!;
  assert.match(fx.readDoc(summary.file), /- T2 작업 T2: 합침\(변경 없음\)/);
});

test('per-task review runs in the task worktree on the task diff', async (t) => {
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
  ], { implement: { reviewEach: { ai: 'codex' } } });
  const run = await fx.until(id, (r) => r.status === 'done');
  const reviews = fx.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c));
  assert.deepEqual(reviews.map(taskOf).sort(), ['T1', 'T2']);
  for (const review of reviews) {
    const taskId = taskOf(review);
    assert.equal(review.cwd, path.join(fx.root, `wt-${id}-${taskId}`));
    const work = run.steps.implement.attempts.find((a) => a.lane === taskId && a.checkpoint.headBefore !== undefined)!;
    assert.equal(work.checkpoint.headBefore, 'base0');
    assert.match(review.brief, new RegExp(`DIFF base0\\.\\.${work.checkpoint.commits[0]}`));
    assert.doesNotMatch(review.brief, new RegExp(`# 작업 ${taskId === 'T1' ? 'T2' : 'T1'}:`));
  }
  assert.ok(run.steps.implement.attempts.filter((a) => a.ai === 'codex' && !a.checkpoint.headBefore && a.taskId).every((a) => a.lane === a.taskId));
});

test('a failed task call is retried alone up to onFail.retry and each task merges once', async (t) => {
  const fx = setup(t, { defs: [{ ...parallelDef(), nodes: parallelDef().nodes.map((n) => (n.id === 'implement' ? { ...n, onFail: { mode: 'retry' as const, times: 1 } } : n)) }] });
  const text = planText([{ id: 'T1', deps: '없음', files: 'a.txt' }, { id: 'T2', deps: '없음', files: 'b.txt' }]);
  let failures = 0;
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text };
    if (role === 'implement' && taskOf(req) === 'T1' && ++failures === 1) return { status: 'failed', text: null, error: 'boom' };
    return undefined;
  };
  const { id } = await fx.start({ defId: 'parallel' });
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf).toSorted(), ['T1', 'T1', 'T2']);
  assert.equal(run.steps.implement.tasks!.T1.failures, 1);
  assert.equal(run.steps.implement.tasks!.T2.failures, 0);
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId).toSorted(), ['T1', 'T2']);
  assert.deepEqual(run.steps.implement.taskEvents!.map((e) => [e.taskId, e.kind]).toSorted(), [['T1', 'merged'], ['T2', 'merged']]);
});

test('cancel aborts every running task call and late results write nothing', async (t) => {
  const gate = deferred();
  const signals: AbortSignal[] = [];
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
  ], {
    script: async (req, role) => {
      if (role !== 'implement') return undefined;
      signals.push(req.signal);
      await gate.promise;
      return undefined;
    },
  });
  await fx.waitFor(() => signals.length === 2);
  await fx.engine.cancel(id);
  assert.deepEqual(signals.map((s) => s.aborted), [true, true]);
  gate.resolve();
  await fx.until(id, (r) => r.steps.implement.attempts.every((a) => a.endedAt !== undefined));
  await settle();
  const run = fx.get(id);
  assert.equal(run.status, 'cancelled');
  assert.deepEqual(run.steps.implement.attempts.map((a) => [a.lane, a.outcome, a.checkpoint.commits]), [['T1', 'stale', []], ['T2', 'stale', []]]);
  assert.deepEqual([...fx.wt.taskCommits.values()].flat(), []);
  assert.deepEqual(fx.wt.merged, []);
  assert.deepEqual(run.steps.implement.taskEvents ?? [], []);
  assert.deepEqual(run.artifacts.map((a) => a.nodeId), ['plan']);
});

test('a stopped engine merges no further queued task and starts no dependent one', async (t) => {
  const removal = deferred();
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
    { id: 'T3', deps: 'T1, T2', files: 'c.txt' },
  ], { before: (fx) => { fx.wt.removeGate = removal.promise; } });
  await fx.until(id, (r) => {
    const tasks = r.steps.implement.tasks;
    return fx.wt.merged.length === 1 && Object.values(tasks ?? {}).some((s) => s.status === 'merge_wait');
  });
  const stopping = fx.engine.stop();
  removal.resolve();
  await stopping;
  await settle();
  await pause(20);
  assert.equal(fx.wt.merged.length, 1);
  assert.deepEqual(fx.wt.taskCreated.map((c) => c.taskId).toSorted(), ['T1', 'T2']);
});

test('a task whose limit read outlives a cancel gets no worktree', async (t) => {
  const fx = setup(t, { defs: [parallelDef()] });
  const text = planText([{ id: 'T1', deps: '없음', files: 'a.txt' }]);
  fx.agent.script = (_req, role) => (role === 'plan' ? { text } : undefined);
  const { id } = await fx.start({ defId: 'parallel' });
  await fx.pauseOf(id, 'approve');
  const gate = deferred();
  fx.limitGate.current = gate.promise;
  const reads = fx.limitCalls.length;
  await fx.approve(id);
  await fx.waitFor(() => fx.limitCalls.length > reads);
  await fx.engine.cancel(id);
  gate.resolve();
  await settle();
  await pause(20);
  assert.deepEqual(fx.wt.taskCreated, []);
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'implement').length, 0);
});

test('an error in the parallel loop aborts the running task calls before the step fails', async (t) => {
  const signals = new Map<string, AbortSignal>();
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
  ], {
    script: async (req, role) => {
      if (role !== 'implement') return undefined;
      signals.set(taskOf(req), req.signal);
      if (taskOf(req) === 'T1') {
        await fx.waitFor(() => signals.has('T2'));
        return { status: 'failed', text: null, error: 'boom' };
      }
      return FakeAgent.untilAborted(req);
    },
    before: (fx) => {
      const update = fx.store.update.bind(fx.store);
      let thrown = false;
      fx.store.update = (runId, mutate) => {
        if (!thrown) {
          const probe = fx.store.get(runId)!;
          mutate(probe);
          if (probe.steps.implement?.tasks?.T1?.status === 'failed') {
            thrown = true;
            throw new Error('disk full');
          }
        }
        return update(runId, mutate);
      };
    },
  });
  const run = await fx.pauseOf(id, 'failure');
  assert.equal(signals.get('T2')?.aborted, true);
  const p = fx.pause(id);
  assert.ok(p.kind === 'failure' && /disk full/.test(p.error));
  assert.equal(run.steps.implement.status, 'failed');
  assert.equal(run.steps.implement.attempts.find((a) => a.lane === 'T2')?.outcome, 'stale');
  assert.notEqual(run.steps.implement.tasks?.T2.status, 'failed');
});

function failStoreOnce(fx: ReturnType<typeof setup>, when: (run: ReturnType<typeof fx.get>) => boolean): { thrown: boolean } {
  const state = { thrown: false };
  const update = fx.store.update.bind(fx.store);
  fx.store.update = (runId, mutate) => {
    if (!state.thrown) {
      const probe = fx.store.get(runId)!;
      mutate(probe);
      if (when(probe)) {
        state.thrown = true;
        throw new Error('disk full');
      }
    }
    return update(runId, mutate);
  };
  return state;
}

test('a task between calls when the loop fails starts no new call and makes no worktree', async (t) => {
  const commit = deferred();
  let store: { thrown: boolean } = { thrown: false };
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
  ], {
    implement: { reviewEach: { ai: 'codex' } },
    script: async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T1') {
        await fx.waitFor(() => fx.wt.commitWaiting.has('T2'));
        return { status: 'failed', text: null, error: 'boom' };
      }
      return undefined;
    },
    before: (fx) => {
      fx.wt.commitGate = commit.promise;
      store = failStoreOnce(fx, (r) => r.steps.implement?.tasks?.T1?.status === 'failed');
    },
  });
  await fx.waitFor(() => store.thrown);
  commit.resolve();
  const run = await fx.pauseOf(id, 'failure');
  const p = fx.pause(id);
  assert.ok(p.kind === 'failure' && /disk full/.test(p.error));
  assert.equal(run.steps.implement.status, 'failed');
  await settle();
  assert.deepEqual(fx.agent.calls.filter((c) => roleOf(c) === 'review'), []);
  assert.deepEqual(fx.wt.taskCreated.map((c) => c.taskId).toSorted(), ['T1', 'T2']);
  assert.deepEqual(fx.wt.merged, []);
});

test('a context that dies while the task start reads HEAD makes no task worktree', async (t) => {
  const fx = setup(t, { defs: [parallelDef()] });
  const text = planText([{ id: 'T1', deps: '없음', files: 'a.txt' }]);
  fx.agent.script = (_req, role) => (role === 'plan' ? { text } : undefined);
  const { id } = await fx.start({ defId: 'parallel' });
  await fx.pauseOf(id, 'approve');
  const gate = deferred();
  fx.wt.headGate = gate.promise;
  await fx.approve(id);
  await fx.waitFor(() => fx.wt.headWaiting);
  await fx.engine.cancel(id);
  gate.resolve();
  await settle();
  await pause(20);
  assert.deepEqual(fx.wt.taskCreated, []);
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'implement').length, 0);
});

test('a final review rejection after parallel work is fixed once on the run worktree', async (t) => {
  let finals = 0;
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
  ], { script: (req, role) => (role === 'review' && isFinal(req) && ++finals === 1 ? REJECT : undefined) });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'implement').length, 2);
  const fixes = fx.agent.calls.filter((c) => roleOf(c) === 'fix');
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0].cwd, run.worktree);
  const fix = run.steps.implement.attempts.find((a) => a.taskId === undefined)!;
  assert.equal(fix.lane, undefined);
  assert.equal(fix.checkpoint.base, 'm2');
  assert.deepEqual(fix.checkpoint.commits, ['c3']);
  assert.equal(fx.wt.commits.at(-1)?.subject, 'fix: review round 1');
  assert.equal(fx.wt.merged.length, 2);
});

const T1_T2 = [{ id: 'T1', deps: '없음', files: 'a.txt' }, { id: 'T2', deps: '없음', files: 'b.txt' }];
const conflictOnT1 = (fx: ReturnType<typeof setup>) => { fx.wt.conflicts.set('T1', ['same.txt']); };
const taskPause = (run: FlowRun, taskId: string) => run.steps.implement.tasks![taskId].pause!;

test('a merge conflict pauses only that task while the others run and merge', async (t) => {
  const gate = deferred();
  const { fx, id } = await startParallel(t, T1_T2, {
    script: async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') await gate.promise;
      return undefined;
    },
    before: conflictOnT1,
  });
  const paused = await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'awaiting');
  assert.equal(paused.status, 'running');
  assert.equal(paused.steps.implement.status, 'running');
  assert.equal(paused.steps.implement.tasks!.T2.status, 'running');
  const { since, ...conflict } = taskPause(paused, 'T1');
  assert.equal(typeof since, 'number');
  assert.deepEqual(conflict, { kind: 'merge_conflict', files: ['same.txt'], visit: paused.pauseSeq });
  gate.resolve();
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  assert.equal(waiting.status, 'awaiting');
  assert.equal(waiting.steps.implement.pause, undefined);
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');
  assert.equal(taskPause(waiting, 'T1').kind, 'merge_conflict');
  assert.deepEqual(waiting.steps.implement.taskEvents!.map((e) => [e.taskId, e.kind, e.detail]), [['T1', 'conflict', 'same.txt'], ['T2', 'merged', 'm1']]);
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T2']);
});

test('rework_task keeps the old branch and redoes the task on a new thread with the conflict context', async (t) => {
  const gate = deferred();
  const { fx, id } = await startParallel(t, T1_T2, {
    implement: { reviewEach: { ai: 'codex' } },
    script: async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') await gate.promise;
      return undefined;
    },
    before: conflictOnT1,
  });
  await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'awaiting');
  gate.resolve();
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  assert.ok(waiting.steps.implement.tasks!.T1.threadRef);
  const visit = taskPause(waiting, 'T1').visit;
  await fx.engine.decide(id, { nodeId: 'implement', visit, action: 'rework_task', taskId: 'T1' });

  const done = await fx.until(id, (r) => r.status === 'done');
  const kept = `flow/${id}-T1-r1`;
  assert.deepEqual(fx.wt.keptBranches, [{ taskId: 'T1', round: 1, branch: kept }]);
  const t1 = fx.agent.calls.filter((c) => roleOf(c) === 'implement' && taskOf(c) === 'T1');
  assert.equal(t1.length, 2);
  assert.equal(t1[1].threadRef, undefined);
  assert.equal(t1[1].cwd, path.join(fx.root, `wt-${id}-T1`));
  assert.match(t1[1].brief, /# 합치기 충돌 뒤 다시 하기/);
  assert.match(t1[1].brief, /same\.txt/);
  assert.ok(t1[1].brief.includes(kept));
  assert.ok(t1[1].brief.includes(`git diff base0..${kept}`));
  assert.ok(t1[1].brief.includes(`DIFF base0..${kept}`));
  assert.match(t1[1].brief, /이미 합쳐진 다른 작업 위에서 이 작업을 다시 한다/);
  assert.doesNotMatch(t1[0].brief, /# 합치기 충돌 뒤 다시 하기/);
  assert.deepEqual(fx.wt.taskCreated.filter((c) => c.taskId === 'T1').map((c) => c.from), ['base0', 'm1']);
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c) && taskOf(c) === 'T1').length, 2);

  const task = done.steps.implement.tasks!.T1;
  assert.equal(task.status, 'merged');
  assert.equal(task.mergeCommit, 'm2');
  assert.equal(task.conflictRounds, 1);
  assert.deepEqual(task.keptBranches, [kept]);
  assert.deepEqual(task.rework, { files: ['same.txt'], keptBranch: kept, keptBase: 'base0' });
  assert.deepEqual(done.steps.implement.taskEvents!.map((e) => [e.taskId, e.kind]), [['T1', 'conflict'], ['T2', 'merged'], ['T1', 'rework'], ['T1', 'merged']]);
  const decision = done.decisions.find((d) => d.action === 'rework_task')!;
  assert.deepEqual([decision.nodeId, decision.visit, decision.taskId], ['implement', visit, 'T1']);

  const summary = done.artifacts.find((a) => a.nodeId === 'implement')!;
  assert.ok(fx.readDoc(summary.file).includes(`- 합치지 않고 남긴 커밋: ${kept}`));
  const report = fx.readDoc(done.artifacts.find((a) => a.kind === 'report')!.file);
  assert.match(report, /## 작업: implement/);
  assert.match(report, /\| 작업 \| 상태 \| 합친 커밋 \| 남긴 브랜치 \|/);
  assert.ok(report.includes(`| T1 | 합침 | m2 | ${kept} |`));
  assert.ok(report.includes('| T2 | 합침 | m1 | - |'));
});

test('a task done again after a conflict shows the report of the new work', async (t) => {
  let built = 0;
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    implement: { reviewEach: { ai: 'codex' } },
    script: (_req, role) => (role === 'implement' ? { text: ++built === 1 ? '처음 보고' : '다시 한 보고' } : undefined),
    before: conflictOnT1,
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  await fx.engine.decide(id, { nodeId: 'implement', visit: taskPause(waiting, 'T1').visit, action: 'rework_task', taskId: 'T1' });
  const done = await fx.until(id, (r) => r.status === 'done');
  const review = fx.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c)).at(-1)!;
  for (const text of [review.brief, fx.readDoc(done.artifacts.find((a) => a.nodeId === 'implement')!.file)]) {
    assert.match(text, /다시 한 보고/);
    assert.doesNotMatch(text, /처음 보고/);
  }
});

test('a task whose context dies right after its old branch is kept still starts again', async (t) => {
  const gates = { T2: deferred(), keep: deferred() };
  let t2Calls = 0;
  let store: { thrown: boolean } = { thrown: false };
  const { fx, id } = await startParallel(t, T1_T2, {
    script: async (req, role) => {
      if (role !== 'implement' || taskOf(req) !== 'T2' || ++t2Calls > 1) return undefined;
      await gates.T2.promise;
      return { status: 'failed', text: null, error: 'boom' };
    },
    before: (fx) => {
      conflictOnT1(fx);
      fx.wt.keepGate = gates.keep.promise;
      store = failStoreOnce(fx, (r) => r.steps.implement?.tasks?.T2?.status === 'failed');
    },
  });
  const paused = await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'awaiting');
  await fx.engine.decide(id, { nodeId: 'implement', visit: taskPause(paused, 'T1').visit, action: 'rework_task', taskId: 'T1' });
  await fx.waitFor(() => fx.wt.keepWaiting);
  gates.T2.resolve();
  await fx.waitFor(() => store.thrown);
  gates.keep.resolve();
  const failed = await fx.pauseOf(id, 'failure');
  const kept = `flow/${id}-T1-r1`;
  assert.equal(failed.steps.implement.tasks!.T1.rework?.keptBranch, undefined);
  assert.deepEqual(failed.steps.implement.tasks!.T1.keptBranches, []);

  await fx.engine.resolve(id, 'implement', 'retry');
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.wt.keptBranches.map((k) => k.branch), [kept, kept]);
  const task = done.steps.implement.tasks!.T1;
  assert.equal(task.status, 'merged');
  assert.deepEqual(task.keptBranches, [kept]);
  assert.equal(task.rework?.keptBranch, kept);
  const t1 = fx.agent.calls.filter((c) => roleOf(c) === 'implement' && taskOf(c) === 'T1');
  assert.equal(t1.length, 2);
  assert.ok(t1[1].brief.includes(kept));
});

test('a stale visit or a missing taskId visit is refused', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], { before: conflictOnT1 });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  const visit = taskPause(waiting, 'T1').visit;
  const rework = { nodeId: 'implement', visit, action: 'rework_task' as const, taskId: 'T1' };
  await rejectsWith(fx.engine.decide(id, { ...rework, visit: visit - 1 }), 'conflict', /정지가 바뀌었음/);
  await rejectsWith(fx.engine.decide(id, { ...rework, taskId: 'T9' }), 'conflict');
  await rejectsWith(fx.engine.decide(id, { ...rework, taskId: undefined }), 'conflict', /기다리는 결정이 없음/);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'abort', { taskId: 'T1' }), 'bad_request', /visit/);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'abort', { visit }), 'conflict', /정지가 바뀌었음/);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'abort', { taskId: 'T1', visit: visit + 1 }), 'conflict', /정지가 바뀌었음/);
  assert.equal(fx.get(id).rev, waiting.rev);

  await fx.engine.decide(id, rework);
  await rejectsWith(fx.engine.decide(id, rework), 'conflict');
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.tasks!.T1.status, 'merged');
});

test('abort on a task pause ends the run and cancels running tasks', async (t) => {
  const signals = new Map<string, AbortSignal>();
  const { fx, id } = await startParallel(t, T1_T2, {
    script: async (req, role) => {
      if (role !== 'implement') return undefined;
      signals.set(taskOf(req), req.signal);
      return taskOf(req) === 'T2' ? FakeAgent.untilAborted(req) : undefined;
    },
    before: conflictOnT1,
  });
  const paused = await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'awaiting' && signals.has('T2'));
  const visit = taskPause(paused, 'T1').visit;
  await fx.engine.resolve(id, 'implement', 'abort', { taskId: 'T1', visit });
  assert.equal(signals.get('T2')?.aborted, true);
  await fx.until(id, (r) => r.steps.implement.attempts.every((a) => a.endedAt !== undefined));
  await settle();
  const run = fx.get(id);
  assert.equal(run.status, 'aborted');
  assert.ok(run.finishedAt);
  assert.equal(run.steps.implement.status, 'aborted');
  assert.equal(run.steps.implement.tasks!.T1.pause, undefined);
  assert.equal(run.steps.implement.tasks!.T2.status, 'queued');
  assert.equal(run.steps.implement.attempts.find((a) => a.lane === 'T2')?.outcome, 'stale');
  assert.deepEqual(fx.wt.merged, []);
  const decision = run.decisions.at(-1)!;
  assert.deepEqual([decision.action, decision.visit, decision.taskId], ['abort', visit, 'T1']);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit }), 'conflict', /이미 끝난 실행/);
});

test('a failed task pauses alone; retry with its visit runs it again', async (t) => {
  let failures = 0;
  const { fx, id } = await startParallel(t, T1_T2, {
    script: (req, role) => (role === 'implement' && taskOf(req) === 'T1' && ++failures === 1 ? { status: 'failed', text: null, error: 'boom' } : undefined),
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  assert.equal(waiting.status, 'awaiting');
  assert.equal(waiting.steps.implement.pause, undefined);
  const task = waiting.steps.implement.tasks!.T1;
  assert.equal(task.status, 'failed');
  assert.ok(task.pause?.kind === 'failure' && /boom/.test(task.pause.error));
  assert.equal(typeof task.pause.since, 'number');
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');

  fx.setPolicy({ combos: [] });
  await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: task.pause.visit });
  const denied = fx.get(id);
  const again = taskPause(denied, 'T1');
  assert.ok(again.kind === 'failure' && again.permission === true && again.visit > task.pause.visit && again.since! > task.pause.since!);
  assert.equal(denied.steps.implement.tasks!.T1.status, 'failed');
  assert.equal(denied.steps.implement.status, 'awaiting');
  fx.setPolicy({});
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: task.pause.visit }), 'conflict', /정지가 바뀌었음/);
  await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: again.visit });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.tasks!.T1.status, 'merged');
  assert.equal(done.steps.implement.tasks!.T1.failures, 0);
  assert.deepEqual(done.decisions.filter((d) => d.taskId).map((d) => [d.action, d.taskId, d.visit, d.by]),
    [['retry', 'T1', task.pause.visit, undefined], ['retry', 'T1', again.visit, undefined]]);
  assert.deepEqual(fx.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf).toSorted(), ['T1', 'T1', 'T2']);
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T2', 'T1']);
});

test('per-task review exhaustion: proceed merges, extra_rework fixes once more', async (t) => {
  const reviews: Record<string, number> = {};
  const { fx, id } = await startParallel(t, T1_T2, {
    implement: { reviewEach: { ai: 'codex', maxRework: 0 } },
    script: (req, role) => {
      if (role !== 'review' || isFinal(req)) return undefined;
      const n = (reviews[taskOf(req)] = (reviews[taskOf(req)] ?? 0) + 1);
      return taskOf(req) === 'T1' || n === 1 ? REJECT : undefined;
    },
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  for (const taskId of ['T1', 'T2']) {
    const p = taskPause(waiting, taskId);
    assert.equal(waiting.steps.implement.tasks![taskId].status, 'awaiting');
    assert.ok(p.kind === 'review_exhausted' && p.reworkCount === 0 && p.maxRework === 0 && p.findings.length === 1);
  }

  await fx.engine.decide(id, { nodeId: 'implement', visit: taskPause(waiting, 'T1').visit, action: 'proceed', taskId: 'T1' });
  const proceeded = await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'merged' && r.steps.implement.status === 'awaiting');
  assert.equal(reviews.T1, 1);
  assert.equal(proceeded.steps.implement.taskRework.T1?.pendingFix, undefined);

  await fx.engine.decide(id, { nodeId: 'implement', visit: taskPause(waiting, 'T2').visit, action: 'extra_rework', taskId: 'T2' });
  const done = await fx.until(id, (r) => r.status === 'done');
  const fixes = fx.agent.calls.filter((c) => roleOf(c) === 'fix');
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0].cwd, path.join(fx.root, `wt-${id}-T2`));
  assert.deepEqual(done.steps.implement.attempts.filter((a) => a.lane === 'T2').map((a) => a.role), ['implement', 'review', 'fix', 'review']);
  assert.match(fixes[0].brief, /고칠 것/);
  assert.equal(reviews.T2, 2);
  assert.deepEqual(done.steps.implement.taskRework.T2, { count: 1, extra: 1 });
  assert.equal(done.steps.implement.tasks!.T2.status, 'merged');
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T1', 'T2']);
  assert.deepEqual(done.decisions.filter((d) => d.taskId).map((d) => [d.action, d.taskId]), [['proceed', 'T1'], ['extra_rework', 'T2']]);
});

test('skip and release are refused on a task pause', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], { before: conflictOnT1 });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  const visit = taskPause(waiting, 'T1').visit;
  await rejectsWith(fx.engine.resolve(id, 'implement', 'skip', { taskId: 'T1', visit }), 'bad_request', /동시에 구현의 작업은 건너뛸 수 없음/);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit, action: 'release', taskId: 'T1' }), 'bad_request', /해제는 실행 전체에서만 할 수 있음/);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit, action: 'proceed', taskId: 'T1' }), 'bad_request', /이 작업 정지에서 할 수 없는 결정/);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit }), 'bad_request');
  const after = fx.get(id);
  assert.equal(after.rev, waiting.rev);
  assert.deepEqual(taskPause(after, 'T1'), taskPause(waiting, 'T1'));
});

const BUSY_CODEX = { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 0 };

test('parallel tasks check the limit of their own tier list before making a worktree', async (t) => {
  const { fx, id } = await startParallel(t, [
    { id: 'T1', deps: '없음', files: 'a.txt, b.txt' },
    { id: 'T2', deps: '없음', files: 'c.txt' },
  ], {
    node: { ai: 'gemini' },
    implement: {
      tiers: {
        order: ['하', '상'],
        rules: [{ tier: '상', when: [[{ kind: 'files', op: 'gte', value: 2 }]] }],
        rest: '하',
        roles: { 상: [{ ai: 'codex' }], 하: [{ ai: 'claude' }] },
      },
    },
    before: (fx) => { fx.limitValues.codex = BUSY_CODEX; },
  });
  const waiting = await fx.until(id, (r) => ['limit_wait', 'done'].includes(r.steps.implement.status));
  const { T1, T2 } = waiting.steps.implement.tasks!;
  assert.equal(T1.status, 'limit_wait');
  assert.ok(T1.pause?.kind === 'limit_wait' && T1.pause.ai === 'codex');
  assert.equal(T1.worktree, undefined);
  assert.equal(T2.status, 'merged');
  assert.deepEqual(fx.wt.taskCreated.map((c) => c.taskId), ['T2']);
  const calls = () => fx.agent.calls.filter((c) => roleOf(c) === 'implement').map((c) => [taskOf(c), c.model]);
  assert.deepEqual(calls(), [['T2', 'claude-m']]);

  fx.limitValues.codex = null;
  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: T1.pause.visit });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(calls(), [['T2', 'claude-m'], ['T1', 'codex-m']]);
  assert.deepEqual(done.steps.implement.attempts.map((a) => [a.taskId, a.tier]), [['T2', '하'], ['T1', '상']]);
});

test('a limit hit in one task review pauses that task while the others go on', async (t) => {
  const t2Reviewing = deferred();
  const t2Review = deferred();
  let fx!: ReturnType<typeof setup>;
  const { id } = await startParallel(t, T1_T2, {
    implement: { reviewEach: { ai: 'codex' } },
    before: (f) => { fx = f; },
    script: async (req, role) => {
      if (role === 'review' && !isFinal(req) && taskOf(req) === 'T2') {
        t2Reviewing.resolve();
        await t2Review.promise;
      }
      if (role === 'implement' && taskOf(req) === 'T1') {
        await t2Reviewing.promise;
        fx.limitValues.codex = BUSY_CODEX;
      }
      return undefined;
    },
  });
  await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'limit_wait');
  t2Review.resolve();
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'limit_wait');
  const step = waiting.steps.implement;
  assert.equal(step.tasks!.T2.status, 'merged');
  const t1 = step.tasks!.T1;
  assert.equal(t1.status, 'limit_wait');
  assert.equal(t1.stage, 'review');
  assert.ok(t1.worktree);
  assert.ok(t1.pause?.kind === 'limit_wait' && /Codex/.test(t1.pause.reason));
  assert.equal(step.pause, undefined);
  assert.equal(waiting.status, 'awaiting');
  const reviewsOf = (taskId: string) => fx.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c) && taskOf(c) === taskId).length;
  assert.equal(reviewsOf('T1'), 0);

  fx.limitValues.codex = null;
  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: t1.pause.visit });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.tasks!.T1.status, 'merged');
  assert.deepEqual(fx.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf).toSorted(), ['T1', 'T2']);
  assert.equal(reviewsOf('T1'), 1);
  assert.deepEqual(fx.wt.taskCreated.map((c) => c.taskId).toSorted(), ['T1', 'T2']);
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T2', 'T1']);
});

const limitWaiting = (fx: ReturnType<typeof setup>, id: string) => fx.until(id, (r) => r.steps.implement.status === 'limit_wait');

test('when only limited tasks remain the step waits as limit_wait and a task recheck restarts that task', async (t) => {
  const { fx, id } = await startParallel(t, T1_T2, { before: (fx) => { fx.limitValues.codex = BUSY_CODEX; } });
  const first = await limitWaiting(fx, id);
  assert.equal(first.status, 'awaiting');
  assert.equal(first.steps.implement.pause, undefined);
  for (const taskId of ['T1', 'T2']) {
    assert.equal(first.steps.implement.tasks![taskId].status, 'limit_wait');
    assert.equal(taskPause(first, taskId).kind, 'limit_wait');
  }
  const { visit } = taskPause(first, 'T1');

  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit });
  const again = await fx.until(id, (r) => r.steps.implement.status === 'limit_wait' && taskPause(r, 'T1').visit > visit);
  assert.deepEqual(taskPause(again, 'T2'), taskPause(first, 'T2'));
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'implement').length, 0);

  fx.limitValues.codex = null;
  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: taskPause(again, 'T1').visit });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(Object.values(done.steps.implement.tasks!).map((s) => [s.status, s.pause]), [['merged', undefined], ['merged', undefined]]);
  assert.deepEqual(fx.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf).toSorted(), ['T1', 'T2']);
});

test('a task blocked by the limit at start gets no worktree', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], { before: (fx) => { fx.limitValues.codex = BUSY_CODEX; } });
  const run = await limitWaiting(fx, id);
  const task = run.steps.implement.tasks!.T1;
  assert.equal(task.status, 'limit_wait');
  assert.equal(task.worktree, undefined);
  assert.equal(task.branch, undefined);
  assert.equal(task.stage, undefined);
  assert.deepEqual(fx.wt.taskCreated, []);
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'implement').length, 0);
});

// Every task's implement call hangs until the engine stops, as when the hub goes down mid-step.
async function stoppedMidStep(t: TestContext, tasks: TaskSpec[], opts: { implement?: Partial<NonNullable<StepNode['implement']>>; script?: Script } = {}) {
  const { fx, id } = await startParallel(t, tasks, {
    implement: { maxParallel: 5, ...opts.implement },
    script: (req, role, index) => opts.script?.(req, role, index) ?? (role === 'implement' ? FakeAgent.untilAborted(req) : undefined),
  });
  await fx.until(id, (r) => tasks.every((task) => r.steps.implement.attempts.some((a) => a.lane === task.id)));
  await fx.engine.stop();
  return { fx, id };
}

function restarted(fx: ReturnType<typeof setup>, over: Parameters<ReturnType<typeof setup>['restart']>[0] = {}) {
  const fx2 = fx.restart(over);
  fx2.agent.script = () => undefined;
  return fx2;
}

test('after a restart each task resumes by its state', async (t) => {
  const tasks = ['T1', 'T2', 'T3', 'T4', 'T5'].map((taskId, i) => ({ id: taskId, deps: '없음', files: `${'abcde'[i]}.txt` }));
  const { fx, id } = await stoppedMidStep(t, tasks, { implement: { reviewEach: { ai: 'codex' } } });
  fx.store.update(id, (r) => {
    const s = r.steps.implement;
    const ts = s.tasks!;
    ts.T2.status = 'reviewing';
    ts.T2.stage = 'review';
    ts.T3.status = 'merge_wait';
    delete ts.T3.stage;
    r.pauseSeq += 1;
    ts.T4.status = 'awaiting';
    delete ts.T4.stage;
    ts.T4.pause = { kind: 'merge_conflict', files: ['d.txt'], visit: r.pauseSeq };
    const t5 = s.attempts.find((a) => a.lane === 'T5')!;
    t5.pendingCommit = 'flow: T5 작업 T5';
    delete t5.outcome;
  });
  const fx2 = restarted(fx);
  fx2.wt.seedTask(id, 'T1', 'base0');
  fx2.wt.seedTask(id, 'T2', 'base0', ['s2']);
  fx2.wt.seedTask(id, 'T3', 'base0', ['s3']);
  fx2.wt.seedTask(id, 'T4', 'base0', ['s4']);
  fx2.wt.seedTask(id, 'T5', 'base0');
  await fx2.engine.recover();
  const recovering = fx2.get(id);
  assert.equal(recovering.steps.implement.pause?.kind, 'recovery');
  const t4Pause = taskPause(recovering, 'T4');

  await fx2.engine.resolve(id, 'implement', 'retry');
  const waiting = await fx2.until(id, (r) => r.steps.implement.status === 'awaiting');
  const step = waiting.steps.implement;
  assert.deepEqual(Object.entries(step.tasks!).map(([taskId, s]) => [taskId, s.status]),
    [['T1', 'merged'], ['T2', 'merged'], ['T3', 'merged'], ['T4', 'awaiting'], ['T5', 'merged']]);
  assert.deepEqual(taskPause(waiting, 'T4'), t4Pause);
  assert.equal(fx2.wt.removedTasks[0], 'T1');
  assert.deepEqual(fx2.wt.taskCreated.map((c) => c.taskId), ['T1']);
  assert.deepEqual(fx2.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf), ['T1']);
  assert.deepEqual(fx2.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c)).map(taskOf).toSorted(), ['T1', 'T2', 'T5']);
  assert.deepEqual(fx2.wt.merged.map((m) => m.taskId).toSorted(), ['T1', 'T2', 'T3', 'T5']);
  const t5 = step.attempts.find((a) => a.lane === 'T5' && a.checkpoint.headBefore !== undefined)!;
  assert.equal(t5.pendingCommit, undefined);
  assert.equal(t5.outcome, 'completed');
  assert.equal(t5.checkpoint.commits.length, 1);
  assert.equal(fx2.wt.merged.find((m) => m.taskId === 'T5')?.tip, t5.checkpoint.commits[0]);
});

test('a task worktree made but not recorded before a restart is removed and made again', async (t) => {
  const { fx, id } = await stoppedMidStep(t, T1_T2);
  fx.store.update(id, (r) => {
    const t1 = r.steps.implement.tasks!.T1;
    delete t1.worktree;
    delete t1.branch;
    delete t1.headBefore;
    delete t1.stage;
  });
  const fx2 = restarted(fx);
  fx2.wt.seedTask(id, 'T1', 'base0');
  await fx2.engine.recover();
  await fx2.engine.resolve(id, 'implement', 'retry');
  const done = await fx2.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.tasks!.T1.status, 'merged');
  assert.ok(fx2.wt.removedTasks.indexOf('T1') < fx2.wt.removedTasks.lastIndexOf('T1'));
  assert.deepEqual(fx2.wt.taskCreated.map((c) => c.taskId).toSorted(), ['T1', 'T2']);
});

test('an unconfirmed task attempt blocks only that task', async (t) => {
  const pids: Record<string, number> = { T1: 11, T2: 12 };
  const { fx, id } = await stoppedMidStep(t, T1_T2, {
    script: (req, role) => {
      if (role !== 'implement') return undefined;
      req.onHandle({ kind: 'process', pid: pids[taskOf(req)], parentPid: 1, creationTime: 'x' });
      return FakeAgent.untilAborted(req, taskOf(req) === 'T1' ? { terminationConfirmed: false } : {});
    },
  });
  const fx2 = restarted(fx, { confirmEnded: async (h) => (h.kind === 'process' && h.pid === 11 ? 'unknown' : 'ended') });
  await fx2.engine.recover();
  const recovering = fx2.get(id);
  assert.equal(recovering.steps.implement.pause?.kind, 'recovery');
  assert.equal(recovering.steps.implement.retryBlockedReason, undefined);
  assert.match(recovering.steps.implement.tasks!.T1.retryBlockedReason ?? '', /확인할 수 없음/);
  assert.equal(recovering.steps.implement.tasks!.T2.retryBlockedReason, undefined);

  await fx2.engine.resolve(id, 'implement', 'retry');
  const waiting = await fx2.until(id, (r) => r.steps.implement.status === 'awaiting');
  const t1 = waiting.steps.implement.tasks!.T1;
  assert.equal(t1.status, 'failed');
  assert.ok(t1.pause?.kind === 'failure' && /종료를 확인하지 못함/.test(t1.pause.error));
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');
  assert.deepEqual(fx2.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf), ['T2']);
  await rejectsWith(fx2.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: t1.pause.visit }), 'conflict', /종료/);

  fx2.termination.confirmEnded = async () => 'ended';
  await fx2.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: t1.pause.visit });
  const checked = fx2.get(id);
  assert.equal(checked.steps.implement.tasks!.T1.retryBlockedReason, undefined);
  assert.equal(checked.steps.implement.attempts.find((a) => a.lane === 'T1')?.termination, 'confirmed');
  assert.deepEqual(taskPause(checked, 'T1'), t1.pause);

  fx2.wt.seedTask(id, 'T1', 'base0');
  await fx2.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: t1.pause.visit });
  const done = await fx2.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.tasks!.T1.status, 'merged');
});

test('an index.lock left in a task worktree blocks only that task until a recheck finds it gone', async (t) => {
  const { fx, id } = await stoppedMidStep(t, T1_T2);
  const fx2 = restarted(fx);
  fx2.wt.seedTask(id, 'T1', 'base0');
  const gitDir = path.join(fx2.root, 'gitdir-T1');
  fs.mkdirSync(gitDir);
  fs.writeFileSync(path.join(fx2.root, `wt-${id}-T1`, '.git'), `gitdir: ${gitDir}\n`);
  fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
  await fx2.engine.recover();
  const recovering = fx2.get(id);
  assert.match(recovering.steps.implement.tasks!.T1.retryBlockedReason ?? '', /index\.lock/);
  assert.equal(recovering.steps.implement.tasks!.T2.retryBlockedReason, undefined);
  assert.equal(recovering.steps.implement.retryBlockedReason, undefined);

  await fx2.engine.resolve(id, 'implement', 'retry');
  const waiting = await fx2.until(id, (r) => r.steps.implement.status === 'awaiting');
  const t1 = waiting.steps.implement.tasks!.T1;
  assert.ok(t1.status === 'failed' && t1.pause?.kind === 'failure' && /index\.lock/.test(t1.pause.error));
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');
  await rejectsWith(fx2.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: t1.pause.visit }), 'conflict', /index\.lock/);

  fs.rmSync(path.join(gitDir, 'index.lock'));
  await fx2.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: t1.pause.visit });
  assert.equal(fx2.get(id).steps.implement.tasks!.T1.retryBlockedReason, undefined);
  await fx2.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: t1.pause.visit });
  const done = await fx2.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.tasks!.T1.status, 'merged');
});

test('a merge left by a restart is aborted and an already merged task is recorded', async (t) => {
  const { fx, id } = await stoppedMidStep(t, T1_T2);
  fx.store.update(id, (r) => {
    for (const taskId of ['T1', 'T2']) {
      const task = r.steps.implement.tasks![taskId];
      task.status = 'merge_wait';
      delete task.stage;
    }
  });
  const fx2 = restarted(fx);
  fx2.wt.leftoverMerge = true;
  fx2.wt.seedTask(id, 'T1', 'base0', ['s1']);
  fx2.wt.seedTask(id, 'T2', 'base0', ['s2']);
  fx2.wt.merged.push({ taskId: 'T1', branch: `flow/${id}-T1`, message: 'Merge T1: 작업 T1', tip: 's1', commit: 'm7' });
  await fx2.engine.recover();
  await fx2.engine.resolve(id, 'implement', 'retry');
  const done = await fx2.until(id, (r) => r.status === 'done');
  assert.equal(fx2.wt.abortedMerges, 1);
  const step = done.steps.implement;
  assert.equal(step.tasks!.T1.status, 'merged');
  assert.equal(step.tasks!.T1.mergeCommit, 'm7');
  assert.equal(step.tasks!.T1.worktree, undefined);
  assert.equal(step.tasks!.T2.status, 'merged');
  assert.deepEqual(fx2.wt.merged.map((m) => m.taskId), ['T1', 'T2']);
  assert.ok(fx2.wt.removedTasks.includes('T1'));
  assert.deepEqual(step.taskEvents!.map((e) => [e.taskId, e.kind, e.detail]), [['T1', 'merged', 'm7'], ['T2', 'merged', 'm1']]);
  assert.equal(fx2.agent.calls.filter((c) => roleOf(c) === 'implement').length, 0);
});

test('a task call that failed with its end unconfirmed is not retried by onFail', async (t) => {
  const fx = setup(t, { defs: [{ ...parallelDef({ reviewEach: { ai: 'codex' } }), nodes: parallelDef({ reviewEach: { ai: 'codex' } }).nodes.map((n) => (n.id === 'implement' ? { ...n, onFail: { mode: 'retry' as const, times: 2 } } : n)) }] });
  const text = planText(T1_T2);
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text };
    if (role === 'review' && !isFinal(req) && taskOf(req) === 'T1') return { status: 'failed', text: null, error: 'gone', terminationConfirmed: false };
    return undefined;
  };
  const { id } = await fx.start({ defId: 'parallel' });
  await fx.approve(id);
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  const t1 = waiting.steps.implement.tasks!.T1;
  assert.equal(t1.status, 'failed');
  assert.ok(t1.pause?.kind === 'failure' && /종료를 확인하지 못함/.test(t1.pause.error));
  assert.equal(t1.failures, 0);
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c) && taskOf(c) === 'T1').length, 1);
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'implement' && taskOf(c) === 'T1').length, 1);
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');
});

test('a task that committed before a restart keeps its commits', async (t) => {
  const { fx, id } = await stoppedMidStep(t, T1_T2, { implement: { reviewEach: { ai: 'codex' } } });
  fx.store.update(id, (r) => {
    const t1 = r.steps.implement.attempts.find((a) => a.lane === 'T1')!;
    t1.outcome = 'completed';
    t1.checkpoint.commits = ['s1'];
  });
  const fx2 = restarted(fx);
  fx2.wt.seedTask(id, 'T1', 'base0', ['s1']);
  fx2.wt.seedTask(id, 'T2', 'base0', ['s2']);
  await fx2.engine.recover();
  await fx2.engine.resolve(id, 'implement', 'retry');
  const done = await fx2.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx2.wt.taskCreated, []);
  assert.deepEqual(fx2.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf), ['T2']);
  assert.deepEqual(fx2.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c)).map(taskOf).toSorted(), ['T1', 'T2']);
  assert.equal(fx2.wt.merged.find((m) => m.taskId === 'T1')?.tip, 's1');
  assert.ok(fx2.wt.commits.some((c) => c.hash === 's2'));
  assert.deepEqual(Object.values(done.steps.implement.tasks!).map((s) => s.status), ['merged', 'merged']);
});

test('a parallel implement step cannot be skipped from a step pause', async (t) => {
  const fx = setup(t, { defs: [linearDef('parallel', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'parallel', maxParallel: 3 } },
    { id: 'report', kind: 'report' },
  ], [['approve', 'plan']])] });
  const text = planText(T1_T2);
  fx.agent.script = (req, role) => (role === 'plan' ? { text } : role === 'implement' ? FakeAgent.untilAborted(req) : undefined);
  const { id } = await fx.start({ defId: 'parallel' });
  await fx.approve(id);
  await fx.until(id, (r) => ['T1', 'T2'].every((taskId) => r.steps.implement.attempts.some((a) => a.lane === taskId)));
  await fx.engine.stop();
  const fx2 = restarted(fx);
  await fx2.engine.recover();
  const recovering = fx2.get(id);
  assert.equal(recovering.steps.implement.pause?.kind, 'recovery');
  await rejectsWith(fx2.engine.resolve(id, 'implement', 'skip'), 'bad_request', /동시에 구현 단계는 건너뛸 수 없음/);
  assert.equal(fx2.get(id).rev, recovering.rev);
});

test('a task whose worktree HEAD cannot be read after a restart keeps its worktree and pauses alone', async (t) => {
  const { fx, id } = await stoppedMidStep(t, T1_T2);
  const fx2 = restarted(fx);
  fx2.wt.seedTask(id, 'T1', 'base0', ['s1']);
  fx2.wt.seedTask(id, 'T2', 'base0');
  fx2.wt.headErrors.add(fx2.wt.location(id, 'T1').worktree);
  await fx2.engine.recover();
  await fx2.engine.resolve(id, 'implement', 'retry');
  const waiting = await fx2.until(id, (r) => r.steps.implement.status === 'awaiting');
  const t1 = waiting.steps.implement.tasks!.T1;
  assert.equal(t1.status, 'failed');
  assert.ok(t1.pause?.kind === 'failure' && /bad object HEAD/.test(t1.pause.error));
  assert.equal(t1.worktree, fx2.wt.location(id, 'T1').worktree);
  assert.equal(fx2.wt.removedTasks.includes('T1'), false);
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');
});

test('a merge left by a failed abort is undone before the next merge', async (t) => {
  let fx!: ReturnType<typeof setup>;
  const { id } = await startParallel(t, T1_T2, {
    before: (f) => { fx = f; conflictOnT1(f); f.wt.conflictLeavesMerge = true; },
    script: async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') while (!fx.wt.leftoverMerge) await pause(5);
      return undefined;
    },
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  assert.equal(taskPause(waiting, 'T1').kind, 'merge_conflict');
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');
  assert.equal(fx.wt.abortedMerges, 1);
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T2']);
});

test('the sdd preset still implements tasks one by one', async (t) => {
  const fx = setup(t);
  const seen = concurrency();
  const text = planText([
    { id: 'T1', deps: '없음', files: 'a.txt' },
    { id: 'T2', deps: '없음', files: 'b.txt' },
    { id: 'T3', deps: '없음', files: 'c.txt' },
  ]);
  fx.agent.script = async (req, role) => {
    if (role === 'plan') return { text };
    if (role === 'implement') await seen.hold(taskOf(req), 10);
    return undefined;
  };
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(seen.peak, 1);
  assert.deepEqual(run.steps.implement.tasksDone, ['T1', 'T2', 'T3']);
  assert.equal(run.steps.implement.tasks, undefined);
  assert.deepEqual(fx.wt.merged, []);
});

test('a limit recheck after a policy change stops the task on permissions', async (t) => {
  const { fx, id } = await startParallel(t, T1_T2, { before: (fx) => { fx.limitValues.codex = BUSY_CODEX; } });
  const waiting = await limitWaiting(fx, id);
  const visit = taskPause(waiting, 'T1').visit;
  fx.setPolicy({ combos: COMBOS.filter((c) => c.ai !== 'codex').map((c) => ({ ...c })) });
  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit });
  const run = fx.get(id);
  const pause = taskPause(run, 'T1');
  assert.ok(pause.kind === 'failure' && pause.permission === true && pause.visit > visit, JSON.stringify(pause));
  assert.match(pause.error, /codex/);
  assert.equal(run.steps.implement.tasks!.T1.status, 'failed');
  await settle();
  assert.deepEqual(fx.wt.taskCreated, []);
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'implement').length, 0);
});

test('a single task stopped on permissions by a limit recheck leaves the step awaiting, not waiting on the limit', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], { before: (fx) => { fx.limitValues.codex = BUSY_CODEX; } });
  const waiting = await limitWaiting(fx, id);
  const visit = taskPause(waiting, 'T1').visit;
  fx.setPolicy({ combos: COMBOS.filter((c) => c.ai !== 'codex').map((c) => ({ ...c })) });
  fx.limitValues.codex = null;
  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit });
  const pause = taskPause(fx.get(id), 'T1');
  assert.ok(pause.kind === 'failure' && pause.permission === true && pause.visit > visit, JSON.stringify(pause));
  const run = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  assert.equal(run.steps.implement.pause, undefined);
  assert.equal(run.status, 'awaiting');
  assert.equal(run.steps.implement.tasks!.T1.status, 'failed');
  assert.deepEqual(fx.wt.taskCreated, []);
});

test('a task whose models are all limited waits alone and the others merge', async (t) => {
  let codexReads = 0;
  let t2Called = false;
  const { fx, id } = await startParallel(t, T1_T2, {
    node: { roles: [{ ai: 'codex', model: 'codex-m', effort: 'high' }, { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' }] },
    // T1 starts first and takes the first codex read; it reads again after T2 finishes, by when T2 was called. Only T1 reaches gemini.
    limitsFor: (ai) => {
      if (ai === 'claude') return null;
      if (ai === 'gemini') return BUSY_CODEX;
      codexReads += 1;
      return codexReads === 1 || t2Called ? BUSY_CODEX : null;
    },
    script: (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') t2Called = true;
      return undefined;
    },
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'limit_wait');
  const { T1, T2 } = waiting.steps.implement.tasks!;
  assert.equal(T2.status, 'merged');
  assert.equal(T1.status, 'limit_wait');
  assert.equal(T1.worktree, undefined);
  assert.ok(T1.pause?.kind === 'limit_wait');
  assert.match(T1.pause.reason, /^codex-m high: Codex 5시간 90% 사용 \/ gemini-4-neon-low: Gemini 5시간 90% 사용/);
  assert.deepEqual(fx.wt.taskCreated.map((c) => c.taskId), ['T2']);
  assert.deepEqual(fx.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf), ['T2']);
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T2']);
});


test('a task over its limit is not started again while the end of its helper is not confirmed', async (t) => {
  const used = { codex: 90 };
  const t2 = deferred();
  let engine!: ReturnType<typeof setup>;
  const { fx, id } = await startParallel(t, T1_T2, {
    implement: { askable: [{ name: 'design', roles: [{ ai: 'claude' }], about: '디자인' }] },
    before: (f) => { engine = f; },
    limitsFor: (ai) => {
      if (ai !== 'codex') return null;
      engine.store.update(engine.store.list()[0].id, (r) => {
        r.steps.implement.overrides ??= [{ roles: [{ ai: 'codex', model: 'codex-m', effort: 'high' }], ignoreLimit: true, by: 'person', at: 1 }];
      });
      return { fiveHour: { usedPercent: used.codex, resetsAt: null }, updatedAt: 0 };
    },
    script: async (req, role) => {
      if (role === 'helper') return { terminationConfirmed: false };
      if (role !== 'implement' || used.codex < 90) return undefined;
      if (taskOf(req) === 'T2') {
        await t2.promise;
        return undefined;
      }
      await engine.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '질문' }, new AbortController().signal);
      used.codex = 100;
      return { status: 'failed', text: null, error: 'usage limit reached' };
    },
  });
  const built = () => fx.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf);
  await fx.until(id, (r) => r.steps.implement.tasks?.T1?.pause !== undefined);
  // Low again before T2 ends, so nothing but the unconfirmed helper keeps T1 from being called.
  used.codex = 10;
  t2.resolve();
  await fx.until(id, (r) => r.steps.implement.tasks!.T2.status === 'merged' && r.steps.implement.status !== 'running');
  const step = fx.get(id).steps.implement;
  const stop = step.tasks!.T1.pause;
  assert.deepEqual([step.status, step.tasks!.T1.status], ['awaiting', 'failed']);
  assert.ok(stop?.kind === 'failure' && /^codex-m high: Codex 5시간 100% 사용\n작업 T1의 이전 AI 호출 종료를 확인하지 못함\(호출 \d\)/.test(stop.error), JSON.stringify(stop));
  assert.deepEqual(built().toSorted(), ['T1', 'T2']);

  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: stop.visit });
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: stop.visit }), 'conflict', /종료를 확인하지 못함/);
  assert.deepEqual(built().toSorted(), ['T1', 'T2']);
});

const CLAUDE_ROLE = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const GEMINI_ROLE = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;
const useFirst = (role: typeof CLAUDE_ROLE | typeof GEMINI_ROLE) => ({ action: 'use' as const, picks: [{ list: 0, role: { ...role } }] });
const implementAttempts = (run: FlowRun) => run.steps.implement.attempts.filter((a) => a.role === 'implement');
const allMerged = (run: FlowRun) => Object.values(run.steps.implement.tasks!).every((s) => s.status === 'merged');

// T1 names two files and T2 one, so the first list is T1's and the second T2's.
const TIERED = [{ id: 'T1', deps: '없음', files: 'a.txt, b.txt' }, { id: 'T2', deps: '없음', files: 'c.txt' }];
const tiered = (first: Ai, second: Ai) => ({
  tiers: {
    order: ['하', '상'], rules: [{ tier: '상', when: [[{ kind: 'files' as const, op: 'gte' as const, value: 2 }]] }], rest: '하',
    roles: { 상: [{ ai: first }], 하: [{ ai: second }] },
  },
});

test('a choice on one waiting task also frees the tasks that wait on the same list', async (t) => {
  const building = deferred();
  const { fx, id } = await startParallel(t, T1_T2, {
    before: (f) => { f.limitValues.codex = BUSY_CODEX; },
    script: async (_req, role) => {
      if (role === 'implement') await building.promise;
      return undefined;
    },
  });
  const waiting = await limitWaiting(fx, id);
  assert.equal(waiting.status, 'awaiting');
  assert.equal(waiting.steps.implement.pause, undefined);
  const { visit } = taskPause(waiting, 'T1');
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit, ...useFirst(CLAUDE_ROLE) });
  // Both are called before either ends: a task that ends has the waiting ones checked again anyway.
  await fx.until(id, (r) => implementAttempts(r).length === 2);
  building.resolve();
  const done = await fx.until(id, allMerged);
  assert.deepEqual(implementAttempts(done).map((a) => [a.model, a.insteadOf?.model]), [['claude-m', 'codex-m'], ['claude-m', 'codex-m']]);
  assert.deepEqual(done.decisions.filter((d) => d.nodeId === 'implement').map((d) => [d.action, d.taskId, d.visit, d.detail]),
    [['use_model', 'T1', visit, 'codex-m high → claude-m low']]);
  assert.equal(done.steps.implement.overrides?.length, 1);
});

test('a task that waits on another list stays', async (t) => {
  const building = deferred();
  const { fx, id } = await startParallel(t, TIERED, {
    implement: tiered('codex', 'gemini'),
    before: (f) => { Object.assign(f.limitValues, { codex: BUSY_CODEX, gemini: BUSY_CODEX }); },
    script: async (_req, role) => {
      if (role === 'implement') await building.promise;
      return undefined;
    },
  });
  const waiting = await limitWaiting(fx, id);
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit, ...useFirst(CLAUDE_ROLE) });
  const running = await fx.until(id, (r) => implementAttempts(r).length === 1);
  assert.equal(running.steps.implement.tasks!.T1.status, 'running');
  assert.equal(running.steps.implement.tasks!.T2.status, 'limit_wait');
  assert.deepEqual(taskPause(running, 'T2'), taskPause(waiting, 'T2'));

  building.resolve();
  const later = await limitWaiting(fx, id);
  assert.equal(later.steps.implement.tasks!.T1.status, 'merged');
  assert.equal(later.steps.implement.tasks!.T2.status, 'limit_wait');
  assert.deepEqual(implementAttempts(later).map((a) => [a.lane, a.model]), [['T1', 'claude-m']]);
});

test('a choice made while another task is still being reviewed counts for that task too', async (t) => {
  for (const terminationConfirmed of [true, false]) {
    const answering = deferred();
    const { fx, id } = await startParallel(t, T1_T2, {
      node: { ai: 'claude' },
      implement: { taskReview: { reviewers: [[{ ai: 'codex' }], [{ ai: 'gemini' }]] } },
      before: (f) => { f.limitValues.codex = BUSY_CODEX; },
      script: async (req, role) => {
        if (role !== 'review' || req.ai !== 'gemini' || taskOf(req) !== 'T2') return undefined;
        await answering.promise;
        return { terminationConfirmed };
      },
    });
    const waiting = await fx.until(id, (r) => r.steps.implement.tasks?.T1?.status === 'limit_wait'
      && r.steps.implement.attempts.some((a) => a.lane === 'T2' && a.ai === 'gemini'));
    assert.equal(waiting.steps.implement.tasks!.T2.status, 'reviewing');
    await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit, ...useFirst(CLAUDE_ROLE) });
    await fx.until(id, (r) => r.steps.implement.tasks!.T1.status === 'merged');
    answering.resolve();
    const ended = await fx.until(id, (r) => allMerged(r) || r.status === 'awaiting');
    const { T2 } = ended.steps.implement.tasks!;
    const reviews = ended.steps.implement.attempts.filter((a) => a.lane === 'T2' && a.role === 'review').map((a) => [a.reviewer, a.model, a.insteadOf?.model]);
    if (terminationConfirmed) {
      assert.equal(T2.status, 'merged', JSON.stringify(T2.pause));
      assert.deepEqual(reviews, [[1, 'gemini-4-neon-low', undefined], [0, 'claude-m', 'codex-m']]);
    } else {
      assert.ok(T2.pause?.kind === 'failure' && /종료를 확인하지 못함/.test(T2.pause.error), JSON.stringify(T2.pause));
      assert.deepEqual(reviews, [[1, 'gemini-4-neon-low', undefined]]);
    }
  }
});

test('a task that ran out past its limit waits for a person', async (t) => {
  let used = 90;
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    limitsFor: (ai) => {
      if (ai !== 'codex') return null;
      const usedPercent = used;
      // Low right after it is read as used up, so a call made without asking would go through.
      if (used === 100) used = 10;
      return { fiveHour: { usedPercent, resetsAt: null }, updatedAt: 0 };
    },
    script: (_req, role) => {
      if (role !== 'implement') return undefined;
      used = 100;
      return { status: 'failed', text: null, error: 'usage limit reached' };
    },
  });
  const { visit } = taskPause(await limitWaiting(fx, id), 'T1');
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit, action: 'ignore' });
  const run = await fx.until(id, (r) => r.status === 'awaiting' && taskPause(r, 'T1').visit > visit);
  assert.equal(taskPause(run, 'T1').kind, 'limit_wait');
  assert.deepEqual(run.steps.implement.overrides, []);
  assert.equal(implementAttempts(run).length, 1);
});

test('a retried task looks at the limit again after a failure past it', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    before: (f) => { f.limitValues.codex = BUSY_CODEX; },
    script: (req, role) => (role === 'implement' && req.ai === 'codex' ? { status: 'failed', text: null, error: 'boom' } : undefined),
  });
  const { visit } = taskPause(await limitWaiting(fx, id), 'T1');
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit, action: 'ignore' });
  const failed = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  const stop = taskPause(failed, 'T1');
  assert.deepEqual(stop, { visit: stop.visit, since: stop.since, kind: 'failure', person: true, error: '한도를 무시하고 부른 호출이 실패함: boom' });
  assert.deepEqual(failed.steps.implement.overrides, []);

  await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: stop.visit });
  const waiting = await limitWaiting(fx, id);
  assert.equal(implementAttempts(waiting).length, 1);
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit, ...useFirst(CLAUDE_ROLE) });
  const done = await fx.until(id, allMerged);
  assert.deepEqual(implementAttempts(done).map((a) => [a.model, a.ignoredLimit]), [['codex-m', true], ['claude-m', undefined]]);
});

test('a task merged by a decision has the waiting tasks checked again', async (t) => {
  // A task that changed nothing is found merged already when the step is entered again, so it never reaches the merge queue.
  for (const empty of [false, true]) {
    const { fx, id } = await startParallel(t, TIERED, {
      implement: { ...tiered('claude', 'gemini'), reviewEach: { ai: 'claude', maxRework: 0 } },
      before: (f) => {
        f.limitValues.gemini = BUSY_CODEX;
        if (empty) f.wt.emptyTasks.add('T1');
      },
      script: (req, role) => (role === 'review' && !isFinal(req) && taskOf(req) === 'T1' ? REJECT : undefined),
    });
    const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
    assert.equal(taskPause(waiting, 'T1').kind, 'review_exhausted');
    assert.equal(taskPause(waiting, 'T2').kind, 'limit_wait');
    fx.limitValues.gemini = null;
    await fx.engine.decide(id, { nodeId: 'implement', visit: taskPause(waiting, 'T1').visit, action: 'proceed', taskId: 'T1' });
    const done = await fx.until(id, (r) => r.status === 'done');
    assert.equal(done.steps.implement.tasks!.T1.empty, empty ? true : undefined);
    assert.deepEqual(fx.wt.merged.map((m) => m.taskId), empty ? ['T2'] : ['T1', 'T2']);
  }
});

test('a choice on a task in a running step leaves the step running', async (t) => {
  const building = deferred();
  let signal: AbortSignal | undefined;
  const { fx, id } = await startParallel(t, TIERED, {
    implement: tiered('codex', 'claude'),
    before: (f) => { f.limitValues.codex = BUSY_CODEX; },
    script: async (req, role) => {
      if (role !== 'implement' || taskOf(req) !== 'T2') return undefined;
      signal = req.signal;
      await building.promise;
      return undefined;
    },
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.tasks?.T1?.status === 'limit_wait' && implementAttempts(r).length === 1);
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit, ...useFirst(GEMINI_ROLE) });
  const built = await fx.until(id, (r) => r.steps.implement.tasks!.T1.status === 'merged');
  assert.equal(signal?.aborted, false);
  assert.deepEqual([built.status, built.steps.implement.status, built.steps.implement.tasks!.T2.status], ['running', 'running', 'running']);
  building.resolve();
  const done = await fx.until(id, allMerged);
  assert.deepEqual(implementAttempts(done).map((a) => [a.lane, a.model, a.outcome]), [['T2', 'claude-m', 'completed'], ['T1', 'gemini-4-neon-low', 'completed']]);
});

test('a fix goes on with the model that was picked for the implementation', async (t) => {
  let rejected = false;
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    implement: { reviewEach: { ai: 'gemini' } },
    before: (f) => { f.limitValues.codex = BUSY_CODEX; },
    script: (_req, role) => {
      if (role !== 'review' || rejected) return undefined;
      rejected = true;
      return REJECT;
    },
  });
  const waiting = await limitWaiting(fx, id);
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit, ...useFirst(CLAUDE_ROLE) });
  const done = await fx.until(id, allMerged);
  assert.deepEqual(done.steps.implement.attempts.map((a) => [a.role, a.model, a.insteadOf?.model]), [
    ['implement', 'claude-m', 'codex-m'], ['review', 'gemini-4-neon-low', undefined], ['fix', 'claude-m', 'codex-m'], ['review', 'gemini-4-neon-low', undefined],
  ]);
  const built = fx.agent.calls.findIndex((c) => roleOf(c) === 'implement');
  assert.equal(fx.agent.calls.find((c) => roleOf(c) === 'fix')!.threadRef?.id, `thread-${built}`);
});

test('a choice holds for the limit check before the task worktree is made', async (t) => {
  for (const [choice, made] of [
    [useFirst(CLAUDE_ROLE), ['claude-m', 'codex-m', undefined]], [{ action: 'ignore' as const }, ['codex-m', undefined, true]],
  ] as const) {
    const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], { before: (f) => { f.limitValues.codex = BUSY_CODEX; } });
    const waiting = await limitWaiting(fx, id);
    assert.deepEqual(fx.wt.taskCreated, []);
    await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit, ...choice });
    const done = await fx.until(id, allMerged);
    assert.deepEqual(implementAttempts(done).map((a) => [a.model, a.insteadOf?.model, a.ignoredLimit]), [made]);
    assert.equal(fx.wt.taskCreated.length, 1);
  }
});

test('a wait copied to the step by 1.20.0 does not get in the way', async (t) => {
  for (const going of ['use', 'recheck', 'step recheck'] as const) {
    const { fx, id } = await startParallel(t, T1_T2, { before: (f) => { f.limitValues.codex = BUSY_CODEX; } });
    await limitWaiting(fx, id);
    fx.store.update(id, (r) => {
      const s = r.steps.implement;
      for (const task of Object.values(s.tasks!)) if (task.pause?.kind === 'limit_wait') delete task.pause.blocked;
      r.pauseSeq += 1;
      s.pause = { ...s.tasks!.T1.pause!, visit: r.pauseSeq } as Pause;
    });
    const { visit } = taskPause(fx.get(id), 'T1');
    if (going === 'use') await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit, ...useFirst(CLAUDE_ROLE) });
    else {
      fx.limitValues.codex = null;
      await fx.engine.resolve(id, 'implement', 'recheck', going === 'recheck' ? { taskId: 'T1', visit } : undefined);
    }
    const done = await fx.until(id, allMerged);
    assert.equal(done.steps.implement.pause, undefined);
    assert.deepEqual(implementAttempts(done).map((a) => a.model), Array(2).fill(going === 'use' ? 'claude-m' : 'codex-m'));
  }
});

test('a permission problem after a choice stops only the task it was made for', async (t) => {
  const { fx, id } = await startParallel(t, T1_T2, { before: (f) => { f.limitValues.codex = BUSY_CODEX; } });
  const waiting = await limitWaiting(fx, id);
  const { visit } = taskPause(waiting, 'T1');
  fx.setPolicy({ combos: COMBOS.filter((c) => c.ai !== 'codex').map((c) => ({ ...c })) });
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit, ...useFirst(CLAUDE_ROLE) });
  const run = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  const stop = taskPause(run, 'T1');
  assert.ok(stop.kind === 'failure' && stop.permission === true && stop.visit > visit, JSON.stringify(stop));
  // The implementation no longer calls codex; only the final review does.
  assert.match(stop.error, /^단계 "review"[^\n]*$/);
  assert.equal(run.steps.implement.tasks!.T1.status, 'failed');
  assert.equal(run.steps.implement.tasks!.T2.status, 'limit_wait');
  assert.deepEqual(taskPause(run, 'T2'), taskPause(waiting, 'T2'));
  assert.deepEqual(implementAttempts(run), []);
});

test('a stale or impossible choice for a task changes nothing', async (t) => {
  const { fx, id } = await startParallel(t, TIERED, {
    implement: tiered('codex', 'gemini'),
    before: (f) => {
      conflictOnT1(f);
      f.limitValues.gemini = BUSY_CODEX;
    },
  });
  const run = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  const conflicted = taskPause(run, 'T1');
  const { visit } = taskPause(run, 'T2');
  const choose = (taskId: string, at: number) => fx.engine.chooseLimit(id, 'implement', { taskId, visit: at, action: 'ignore' });
  assert.equal(conflicted.kind, 'merge_conflict');
  await rejectsWith(choose('T1', conflicted.visit), 'bad_request', /한도 대기 정지가 아님/);
  await rejectsWith(choose('T2', visit - 1), 'conflict', /정지가 바뀌었음/);
  await rejectsWith(choose('T3', visit), 'conflict', /이 작업에는 기다리는 결정이 없음/);
  await rejectsWith(choose('../T2', visit), 'bad_request', /작업 id가 올바르지 않음/);
  await rejectsWith(fx.engine.chooseLimit(id, 'implement', { visit, action: 'ignore' }), 'conflict', /정지가 바뀌었음/);
  assert.deepEqual(fx.get(id), run);
});

test('a limited reviewer waits and a recheck reruns only that reviewer', async (t) => {
  let started = false;
  let geminiBusy = true;
  let rejected = false;
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    implement: {
      taskReview: {
        reviewers: [
          [{ ai: 'claude', model: 'claude-m', effort: 'low' }, { ai: 'codex', model: 'codex-m', effort: 'high' }],
          [{ ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' }],
        ],
      },
    },
    // The plan runs on claude, so the first reviewer falls back only once the implementation has started.
    limitsFor: (ai) => ((ai === 'claude' && started) || (ai === 'gemini' && geminiBusy) ? BUSY_CODEX : null),
    script: (req, role) => {
      if (role === 'implement') started = true;
      if (role !== 'review' || isFinal(req) || rejected) return undefined;
      rejected = true;
      return REJECT;
    },
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'limit_wait');
  const step = waiting.steps.implement;
  const t1 = step.tasks!.T1;
  assert.equal(t1.status, 'limit_wait');
  assert.ok(t1.pause?.kind === 'limit_wait');
  const taskReviews = () => fx.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c) && taskOf(c) === 'T1');
  assert.deepEqual(taskReviews().map((c) => c.model), ['codex-m']);
  assert.deepEqual(step.reviewRounds?.T1.results, [
    { verdict: 'reject', findings: [{ severity: 'important', title: '고칠 것', detail: '이 부분을 고쳐라' }], by: 'codex-m high' },
    null,
  ]);

  geminiBusy = false;
  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: t1.pause.visit });
  const done = await fx.until(id, (r) => r.status === 'done');
  const attempts = done.steps.implement.attempts.filter((a) => a.lane === 'T1');
  assert.deepEqual(attempts.slice(0, 4).map((a) => [a.role, a.reviewer, a.model]), [
    ['implement', undefined, 'codex-m'], ['review', 0, 'codex-m'], ['review', 1, 'gemini-4-neon-low'], ['fix', undefined, 'codex-m'],
  ]);
  const fix = fx.agent.calls.find((c) => roleOf(c) === 'fix')!;
  assert.match(fix.brief, /- F1 \[important\] 고칠 것 — codex-m high: 이 부분을 고쳐라/);
  assert.equal(done.steps.implement.tasks!.T1.status, 'merged');
});

test('a task fix on a new thread carries the run input, the task folder and the task range', async (t) => {
  let rejected = false;
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    implement: { taskReview: { reviewers: [[{ ai: 'codex' }]], maxRework: 1, fixRounds: [{ upTo: 1, by: [{ ai: 'claude' }] }] } },
    script: (req, role) => {
      if (role !== 'review' || isFinal(req) || rejected) return undefined;
      rejected = true;
      return REJECT;
    },
  });
  const done = await fx.until(id, (r) => r.status === 'done');
  const [fix] = fx.agent.calls.filter((c) => roleOf(c) === 'fix');
  assert.equal(fix.threadRef, undefined);
  assert.equal(fix.model, 'claude-m');
  const headBefore = done.steps.implement.attempts.find((a) => a.role === 'implement' && a.lane === 'T1')!.checkpoint.headBefore!;
  assert.match(fix.brief, /# 작업 지시\n할 일/);
  assert.match(fix.brief, /# 작업 폴더\n지금 폴더는 이 작업만을 위한 worktree다.[^\n]*\n이 작업의 파일: a\.txt/);
  assert.ok(fix.brief.includes(`# 이 작업의 변경\n이 작업의 커밋은 ${headBefore}..HEAD 범위다.`), fix.brief);
});

test('a task\'s fallback fix keeps the implementer\'s lane thread for the next same-thread round', async (t) => {
  let claudeBusy = false;
  let reviews = 0;
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    node: { ai: undefined, roles: [{ ai: 'claude', model: 'claude-m', effort: 'low' }, { ai: 'codex', model: 'codex-m', effort: 'high' }] },
    implement: { taskReview: { reviewers: [[{ ai: 'gemini' }]], maxRework: 2, fixRounds: [{ upTo: 2, by: 'same' }] } },
    limitsFor: (ai) => (ai === 'claude' && claudeBusy ? BUSY_CODEX : null),
    script: (req, role) => {
      if (role === 'review' && !isFinal(req)) {
        reviews += 1;
        if (reviews === 1) claudeBusy = true;
        return reviews <= 2 ? REJECT : undefined;
      }
      if (role === 'fix') claudeBusy = false;
      return req.threadRef ? { threadRef: req.threadRef } : undefined;
    },
  });
  await fx.until(id, (r) => r.status === 'done');
  const implement = fx.agent.calls.find((c) => roleOf(c) === 'implement')!;
  const fixes = fx.agent.calls.filter((c) => roleOf(c) === 'fix');
  assert.deepEqual(fixes.map((c) => [c.model, c.threadRef?.id]), [['codex-m', undefined], ['claude-m', `thread-${fx.agent.calls.indexOf(implement)}`]]);
});

const JUDGE = '# 물음: 리뷰 지적 판정';
const isJudge = (req: AgentRequest, role: string) => role === 'conductor' && req.brief.includes(JUDGE);
const askAll = { text: JSON.stringify({ rulings: [{ id: 'F1', action: 'ask', reason: '사람이 볼 것', dupOf: '' }], summary: '판정 요약' }) };
const CONDUCTOR = { roles: [{ ai: 'claude' as const, model: 'claude-m', effort: 'low' }] };

const isNext = (req: AgentRequest, role: string) => role === 'conductor' && req.brief.includes('# 물음: 다음 수');
const nextAnswer = (decision: string) => ({ text: JSON.stringify({ decision, reason: '다음 수의 이유' }) });

test('the conductor sends a conflicting task back for rework', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    before: conflictOnT1,
    conductor: CONDUCTOR,
    script: (req, role) => isNext(req, role) ? nextAnswer('rework_task') : undefined,
  });
  const done = await fx.until(id, (r) => r.status === 'done');
  const branch = `flow/${id}-T1-r1`;
  assert.deepEqual(fx.wt.keptBranches, [{ taskId: 'T1', round: 1, branch }]);
  assert.equal(done.steps.implement.tasks?.T1.status, 'merged');
  assert.deepEqual(done.decisions.filter((d) => d.taskId).map((d) => [d.taskId, d.action, d.by]), [['T1', 'rework_task', 'conductor']]);
  assert.deepEqual(done.conductor?.log.filter((e) => e.kind === 'merge_conflict').map((e) => [e.taskId, e.decision, e.applied]), [['T1', 'rework_task', 'auto']]);
  const question = fx.agent.calls.find((req) => isNext(req, roleOf(req)))!.brief;
  assert.match(question, /merge_conflict/);
  assert.ok(question.includes('same.txt'));
  assert.match(question, /rework_task: 이미 합쳐진 작업 위에서 AI가 다시 함/);
});

test('review exhaustion of a task: the conductor proceeds', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    implement: { taskReview: { reviewers: [[{ ai: 'codex' }]], maxRework: 0 } },
    conductor: CONDUCTOR,
    script: (req, role) => {
      if (isNext(req, role)) return nextAnswer('proceed');
      if (isJudge(req, role)) return { text: JSON.stringify({ rulings: [{ id: 'F1', action: 'fix', reason: '', dupOf: '' }], summary: '' }) };
      if (role === 'review' && !isFinal(req)) return REJECT;
    },
  });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T1']);
  assert.equal(fx.agent.calls.filter((req) => roleOf(req) === 'fix').length, 0);
  assert.deepEqual(done.decisions.filter((d) => d.taskId).map((d) => [d.taskId, d.action, d.by]), [['T1', 'proceed', 'conductor']]);
  assert.deepEqual(done.conductor?.log.filter((e) => e.kind === 'review_exhausted').map((e) => [e.taskId, e.decision, e.applied]), [['T1', 'proceed', 'auto']]);
  const question = fx.agent.calls.find((req) => isNext(req, roleOf(req)))!.brief;
  assert.match(question, /review_exhausted/);
  assert.match(question, /고칠 것/);
});

test('a conductor_ask pauses only its task', async (t) => {
  const gate = deferred();
  let rejected = false;
  const { fx, id } = await startParallel(t, T1_T2, {
    implement: { taskReview: { reviewers: [[{ ai: 'codex' }]] } },
    conductor: CONDUCTOR,
    script: async (req, role) => {
      if (isJudge(req, role)) return askAll;
      if (role === 'implement' && taskOf(req) === 'T2') await gate.promise;
      if (role !== 'review' || isFinal(req) || taskOf(req) !== 'T1' || rejected) return undefined;
      rejected = true;
      return REJECT;
    },
  });
  try {
    const paused = await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'awaiting');
    assert.equal(paused.steps.implement.status, 'running');
    assert.equal(paused.steps.implement.tasks!.T2.status, 'running');
    const p = taskPause(paused, 'T1');
    assert.ok(p.kind === 'conductor_ask');
    assert.equal('taskId' in p, false);
    assert.deepEqual(p.rulings, [{ id: 'F1', action: 'ask', reason: '사람이 볼 것' }]);
    assert.equal(p.summary, '판정 요약');
    assert.deepEqual(p.findings.map((f) => [f.id, f.title, f.by]), [['F1', '고칠 것', 'codex-m high']]);
  } finally {
    gate.resolve();
  }
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T2']);

  await fx.engine.decide(id, { nodeId: 'implement', visit: taskPause(waiting, 'T1').visit, action: 'rule_findings', rulings: { F1: 'keep' }, taskId: 'T1' });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T2', 'T1']);
  assert.equal(fx.agent.calls.filter((c) => roleOf(c) === 'fix').length, 0);
  assert.deepEqual(done.decisions.filter((d) => d.taskId).map((d) => [d.action, d.taskId, d.rulings]), [['rule_findings', 'T1', { F1: 'keep' }]]);
  assert.deepEqual(done.conductor?.log.filter((e) => e.kind === 'findings').map((e) => [e.taskId, e.applied]), [['T1', 'auto'], ['T1', 'person']]);
});

test('a ruling for a task that a permission check stopped is refused', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1' }], {
    implement: { taskReview: { reviewers: [[{ ai: 'codex' }]] } },
    conductor: CONDUCTOR,
    script: (req, role) => (isJudge(req, role) ? askAll : role === 'review' && !isFinal(req) ? REJECT : undefined),
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  fx.setPolicy({ allowFullAccessImplement: false });
  const ruling = { nodeId: 'implement', visit: taskPause(waiting, 'T1').visit, action: 'rule_findings', rulings: { F1: 'fix' }, taskId: 'T1' } as const;
  await rejectsWith(fx.engine.decide(id, ruling), 'conflict', /답을 적용하지 못함/);
  const stop = taskPause(fx.get(id), 'T1');
  assert.ok(stop.kind === 'failure' && stop.permission === true);
  assert.equal(fx.get(id).decisions.some(({ action }) => action === 'rule_findings'), false);
});

test('a ruling made after the other tasks drained wakes the step', async (t) => {
  let rejected = false;
  const { fx, id } = await startParallel(t, T1_T2, {
    implement: { taskReview: { reviewers: [[{ ai: 'codex' }]] } },
    conductor: CONDUCTOR,
    script: (req, role) => {
      if (isJudge(req, role)) return askAll;
      if (role !== 'review' || isFinal(req) || taskOf(req) !== 'T1' || rejected) return undefined;
      rejected = true;
      return REJECT;
    },
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  assert.equal(waiting.status, 'awaiting');
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');
  assert.equal(taskPause(waiting, 'T1').kind, 'conductor_ask');

  await fx.engine.decide(id, { nodeId: 'implement', visit: taskPause(waiting, 'T1').visit, action: 'rule_findings', rulings: { F1: 'fix' }, taskId: 'T1' });
  const done = await fx.until(id, (r) => r.status === 'done');
  const fixes = fx.agent.calls.filter((c) => roleOf(c) === 'fix');
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0].cwd, path.join(fx.root, `wt-${id}-T1`));
  assert.match(fixes[0].brief, /- F1 \[important\] 고칠 것 — codex-m high/);
  assert.deepEqual(done.steps.implement.attempts.filter((a) => a.lane === 'T1' && !a.side).map((a) => a.role), ['implement', 'review', 'fix', 'review']);
  assert.deepEqual(fx.wt.merged.map((m) => m.taskId), ['T2', 'T1']);
  assert.deepEqual(done.steps.implement.taskRework.T1, { count: 1, extra: 0 });
  assert.equal(done.steps.implement.status, 'done');
});


test('a cut ask does not keep the failed parent from retrying', async (t) => {
  const helping = deferred();
  const builds: AgentRequest[] = [];
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    implement: { askable: [{ name: 'design', roles: [{ ai: 'claude' }], about: '디자인' }] },
    node: { onFail: { mode: 'retry', times: 1 } },
    script: async (req, role) => {
      if (role === 'helper') {
        helping.resolve();
        return FakeAgent.untilAborted(req);
      }
      if (role !== 'implement') return undefined;
      builds.push(req);
      if (builds.length > 1) return undefined;
      await helping.promise;
      return { status: 'failed', text: null, error: '구현 실패' };
    },
  });
  await fx.waitFor(() => builds.length === 1);
  const answer = await fx.engine.ask({ ticket: ticketOf(builds[0])!, helper: 'design', brief: '질문' }, new AbortController().signal);
  assert.deepEqual(answer, { ok: false, error: '묻던 호출이 끝나 끊김' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(builds.length, 2);
  assert.equal(run.steps.implement.tasks!.T1.failures, 1);
  const [first, helper] = run.steps.implement.attempts;
  assert.deepEqual([first.role, first.outcome], ['implement', 'failed']);
  assert.deepEqual([helper.role, helper.lane, helper.parent, helper.termination], ['helper', 'T1', first.id, 'confirmed']);
  const [call] = fx.agent.calls.filter((req) => roleOf(req) === 'helper');
  assert.equal(call.cwd, path.join(fx.root, `wt-${id}-T1`));
});

test('cancel during a helper A call leaves no note', async (t) => {
  const helpers: AgentRequest[] = [];
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], {
    implement: { helpers: [{ when: [[{ kind: 'files', op: 'gte', value: 1 }]], roles: [{ ai: 'claude' }], task: '살펴보기' }] },
    script: (req, role) => {
      if (role !== 'helper') return undefined;
      helpers.push(req);
      return FakeAgent.untilAborted(req);
    },
  });
  await fx.waitFor(() => helpers.length === 1);
  assert.equal(helpers[0].cwd, path.join(fx.root, `wt-${id}-T1`));
  await fx.engine.cancel(id);
  assert.equal(helpers[0].signal.aborted, true);
  await fx.until(id, (r) => r.steps.implement.attempts.every((a) => a.endedAt !== undefined));
  await settle();
  const run = fx.get(id);
  assert.equal(run.status, 'cancelled');
  assert.equal(run.steps.implement.helperNotes?.T1, undefined);
  assert.deepEqual(run.steps.implement.attempts.map((a) => [a.role, a.lane, a.side, a.outcome]), [['helper', 'T1', true, 'stale']]);
  assert.equal(fx.agent.calls.filter((req) => roleOf(req) === 'implement').length, 0);
});

const RESET = 5_000_000;
const until5M = { fiveHour: { usedPercent: 90, resetsAt: RESET }, updatedAt: 0 };
const autoResumes = (run: FlowRun) => run.decisions.filter((d) => d.action === 'auto_resume').map((d) => [d.taskId, d.visit, d.by]);
const builtTasks = (fx: ReturnType<typeof setup>) => fx.agent.calls.filter((c) => roleOf(c) === 'implement').map(taskOf);

// An earlier helper call of the task whose end nobody could confirm.
function loseHelper(run: FlowRun, taskId: string): void {
  const s = run.steps.implement;
  s.attempts.push({
    no: s.attempts.length + 1, id: `lost-${taskId}`, lane: taskId, side: true, startedAt: 1, handles: [{ kind: 'process', pid: 7, parentPid: 1, creationTime: 'c' }],
    termination: 'unconfirmed', checkpoint: { commits: [], artifactIds: [] },
  });
}
const heldBack = (taskId: string) => new RegExp(`^codex-m high: Codex 5시간 90% 사용\\n작업 ${taskId}의 이전 AI 호출 종료를 확인하지 못함\\(호출 \\d+\\)$`);

test('waiting tasks go on by themselves after the reset', async (t) => {
  const { fx, id } = await startParallel(t, T1_T2, { before: (f) => { f.limitValues.codex = until5M; } });
  const waiting = await limitWaiting(fx, id);
  assert.equal(fx.timerMs(), 60_000);
  fx.passTime(RESET + 60_000);
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(autoResumes(done), ['T1', 'T2'].map((taskId) => [taskId, taskPause(waiting, taskId).visit, 'auto']));
  assert.deepEqual(builtTasks(fx).toSorted(), ['T1', 'T2']);
  assert.deepEqual(Object.values(done.steps.implement.tasks!).map((s) => s.limitAuto), [undefined, undefined]);
  assert.equal(fx.timerMs(), null);
});

test('a due task goes on while the step waits on a failed task', async (t) => {
  const { fx, id } = await startParallel(t, TIERED, {
    implement: tiered('claude', 'codex'),
    before: (f) => { f.limitValues.codex = until5M; },
    script: (req, role) => (role === 'implement' && taskOf(req) === 'T1' ? { status: 'failed', text: null, error: 'boom' } : undefined),
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  assert.deepEqual([taskPause(waiting, 'T1').kind, taskPause(waiting, 'T2').kind], ['failure', 'limit_wait']);
  fx.passTime(RESET + 60_000);
  const later = await fx.until(id, (r) => r.steps.implement.tasks!.T2.status === 'merged' && r.steps.implement.status === 'awaiting');
  assert.deepEqual(taskPause(later, 'T1'), taskPause(waiting, 'T1'));
  assert.deepEqual(autoResumes(later), [['T2', taskPause(waiting, 'T2').visit, 'auto']]);
  assert.deepEqual(builtTasks(fx), ['T1', 'T2']);
});

test('a due task goes on beside a task that still runs', async (t) => {
  const building = deferred();
  const { fx, id } = await startParallel(t, TIERED, {
    implement: tiered('claude', 'codex'),
    before: (f) => { f.limitValues.codex = until5M; },
    script: async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T1') await building.promise;
      return undefined;
    },
  });
  await fx.until(id, (r) => r.steps.implement.tasks?.T2?.status === 'limit_wait' && implementAttempts(r).length === 1);
  fx.passTime(RESET + 60_000);
  const built = await fx.until(id, (r) => r.steps.implement.tasks!.T2.status === 'merged');
  assert.equal(built.steps.implement.tasks!.T1.status, 'running');
  building.resolve();
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(builtTasks(fx), ['T1', 'T2']);
});

test('a due task stays while the step is in recovery', async (t) => {
  const { fx, id } = await startParallel(t, TIERED, {
    implement: tiered('claude', 'codex'),
    before: (f) => { f.limitValues.codex = until5M; },
    script: (req, role) => (role === 'implement' ? FakeAgent.untilAborted(req) : undefined),
  });
  await fx.until(id, (r) => r.steps.implement.tasks?.T2?.status === 'limit_wait' && implementAttempts(r).length === 1);
  await fx.engine.stop();
  const fx2 = restarted(fx, { clock: { value: RESET + 3_600_000 } });
  await fx2.engine.recover();
  const recovering = fx2.get(id);
  assert.equal(recovering.steps.implement.pause?.kind, 'recovery');
  assert.equal(fx2.timerMs(), null);
  fx2.passTime(RESET + 7_200_000);
  await settle();
  assert.deepEqual(fx2.get(id), recovering);

  fx2.wt.seedTask(id, 'T1', 'base0');
  await fx2.engine.resolve(id, 'implement', 'retry');
  const done = await fx2.until(id, (r) => r.status === 'done');
  assert.deepEqual(builtTasks(fx2).toSorted(), ['T1', 'T2']);
  assert.deepEqual(autoResumes(done), []);
});

test('retrying the step starts only the waiting tasks that go on by themselves', async (t) => {
  const tasks = ['T1', 'T2', 'T3', 'T4'].map((taskId, i) => ({ id: taskId, deps: '없음', files: taskId === 'T1' ? 'a.txt, b.txt' : `${'cdef'[i]}.txt` }));
  const { fx, id } = await startParallel(t, tasks, {
    implement: { maxParallel: 4, ...tiered('claude', 'codex') },
    before: (f) => { f.limitValues.codex = until5M; },
    script: (req, role) => (role === 'implement' ? FakeAgent.untilAborted(req) : undefined),
  });
  const running = await fx.until(id, (r) => ['T2', 'T3', 'T4'].every((taskId) => r.steps.implement.tasks?.[taskId]?.status === 'limit_wait') && implementAttempts(r).length === 1);
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T3', visit: taskPause(running, 'T3').visit, action: 'auto', on: false });
  assert.deepEqual(fx.get(id).steps.implement.tasks!.T3.limitAuto, { checks: 0, off: true });
  await fx.engine.stop();
  fx.store.update(id, (r) => {
    const pause = r.steps.implement.tasks!.T4.pause!;
    if (pause.kind === 'limit_wait') delete pause.autoResume;
  });
  const fx2 = restarted(fx);
  await fx2.engine.recover();
  fx2.wt.seedTask(id, 'T1', 'base0');
  const before = fx2.get(id);
  await fx2.engine.resolve(id, 'implement', 'retry');
  const waiting = await limitWaiting(fx2, id);
  assert.deepEqual(Object.values(waiting.steps.implement.tasks!).map((s) => s.status), ['merged', 'merged', 'limit_wait', 'limit_wait']);
  for (const taskId of ['T3', 'T4']) assert.deepEqual(taskPause(waiting, taskId), taskPause(before, taskId));
});

test('a task that was turned off is not started when another finishes', async (t) => {
  const building = deferred();
  const { fx, id } = await startParallel(t, TIERED, {
    implement: tiered('claude', 'codex'),
    before: (f) => { f.limitValues.codex = until5M; },
    script: async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T1') await building.promise;
      return undefined;
    },
  });
  const running = await fx.until(id, (r) => r.steps.implement.tasks?.T2?.status === 'limit_wait' && implementAttempts(r).length === 1);
  const { visit } = taskPause(running, 'T2');
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T2', visit, action: 'auto', on: false });
  assert.equal(fx.timerMs(), null);
  fx.limitValues.codex = null;
  building.resolve();
  const waiting = await limitWaiting(fx, id);
  assert.equal(waiting.steps.implement.tasks!.T1.status, 'merged');
  assert.deepEqual(taskPause(waiting, 'T2'), { ...taskPause(running, 'T2'), autoResume: false });

  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T2', visit, action: 'auto', on: true });
  assert.equal(fx.get(id).steps.implement.status, 'limit_wait');
  fx.passTime(RESET + 60_000);
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(builtTasks(fx), ['T1', 'T2']);
});

test('three checks in a row without an answer turn a waiting task off', async (t) => {
  let reset = RESET;
  const { fx, id } = await startParallel(t, T1_T2, { limitsFor: (ai) => (ai === 'codex' ? { fiveHour: { usedPercent: 90, resetsAt: reset }, updatedAt: 0 } : null) });
  let run = await limitWaiting(fx, id);
  let at = RESET + 60_000;
  for (const checks of [1, 2, 3]) {
    reset = at + 10_000;
    const { pauseSeq } = run;
    fx.passTime(at);
    run = await fx.until(id, (r) => r.steps.implement.status === 'limit_wait' && ['T1', 'T2'].every((taskId) => (r.steps.implement.tasks![taskId].pause?.visit ?? 0) > pauseSeq));
    for (const taskId of ['T1', 'T2']) {
      const { limitAuto } = run.steps.implement.tasks![taskId];
      const stop = taskPause(run, taskId);
      assert.deepEqual([limitAuto?.checks, limitAuto?.off, stop.kind === 'limit_wait' && stop.autoResume], [checks, checks === 3 ? true : undefined, checks < 3], taskId);
    }
    at += 301_000;
  }
  assert.equal(fx.timerMs(), null);
  assert.equal(autoResumes(run).length, 6);
  assert.deepEqual(builtTasks(fx), []);
});

test('a task whose check keeps breaking off is turned off after three', async (t) => {
  const { fx, id } = await startParallel(t, [{ id: 'T1', deps: '없음', files: 'a.txt' }], { before: (f) => { f.limitValues.codex = until5M; } });
  const waiting = taskPause(await limitWaiting(fx, id), 'T1');
  t.mock.method(fx.policyBox.current, 'repoPath', () => { throw new Error('policy broken'); });
  for (let n = 0, at = RESET + 60_000; n < 4; n++, at += 301_000) fx.passTime(at);
  const run = fx.get(id);
  assert.deepEqual(taskPause(run, 'T1'), { ...waiting, autoResume: false });
  const { limitAuto } = run.steps.implement.tasks!.T1;
  assert.deepEqual([limitAuto?.checks, limitAuto?.off, autoResumes(run).length, fx.timerMs()], [3, true, 3, null]);
});

test('a task that was turned off stays off when a recheck is blocked again', async (t) => {
  const { fx, id } = await startParallel(t, T1_T2, { before: (f) => { f.limitValues.codex = until5M; } });
  const waiting = await limitWaiting(fx, id);
  const { visit } = taskPause(waiting, 'T1');
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit, action: 'auto', on: false });
  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit });
  const again = await fx.until(id, (r) => r.steps.implement.status === 'limit_wait' && taskPause(r, 'T1').visit > visit);
  const [T1, T2] = ['T1', 'T2'].map((taskId) => taskPause(again, taskId));
  assert.ok(T1.kind === 'limit_wait' && T1.autoResume === false, JSON.stringify(T1));
  assert.equal(T1.since, taskPause(waiting, 'T1').since);
  assert.deepEqual(again.decisions.filter((d) => d.taskId).map((d) => [d.action, d.taskId, d.visit]), [['recheck', 'T1', visit]]);
  assert.ok(T2.kind === 'limit_wait' && T2.autoResume === true, JSON.stringify(T2));

  fx.passTime(RESET + 60_000);
  const later = await fx.until(id, (r) => r.steps.implement.status === 'limit_wait' && r.steps.implement.tasks!.T2.status === 'merged');
  assert.deepEqual(taskPause(later, 'T1'), T1);
  assert.deepEqual(builtTasks(fx), ['T2']);
});

test('an unknown reset is retried when another task finishes', async (t) => {
  for (const freed of [true, false]) {
    const building = deferred();
    const { fx, id } = await startParallel(t, TIERED, {
      implement: tiered('claude', 'codex'),
      before: (f) => { f.limitValues.codex = BUSY_CODEX; },
      script: async (req, role) => {
        if (role === 'implement' && taskOf(req) === 'T1') await building.promise;
        return undefined;
      },
    });
    const running = await fx.until(id, (r) => r.steps.implement.tasks?.T2?.status === 'limit_wait' && implementAttempts(r).length === 1);
    assert.equal(fx.timerMs(), null);
    if (freed) fx.limitValues.codex = null;
    building.resolve();
    const ended = await fx.until(id, (r) => r.status === 'done' || r.steps.implement.status === 'limit_wait');
    assert.equal(ended.status, freed ? 'done' : 'awaiting');
    assert.deepEqual(autoResumes(ended), []);
    assert.deepEqual(builtTasks(fx), freed ? ['T1', 'T2'] : ['T1']);
    const { T2 } = ended.steps.implement.tasks!;
    assert.equal(T2.limitAuto, undefined, 'such a retry is not counted');
    if (!freed) assert.ok(T2.pause?.kind === 'limit_wait' && T2.pause.autoResume === true && T2.pause.visit > taskPause(running, 'T2').visit);
  }
});

test('another request in progress only delays it', async (t) => {
  const gate = deferred<'ended'>();
  const { fx, id } = await startParallel(t, TIERED, {
    implement: tiered('claude', 'codex'),
    before: (f) => {
      f.limitValues.codex = until5M;
      f.termination.confirmEnded = async () => gate.promise;
    },
    script: (req, role) => {
      if (role !== 'implement' || taskOf(req) !== 'T1') return undefined;
      req.onHandle({ kind: 'process', pid: 7, parentPid: 1, creationTime: 'c' });
      return { status: 'failed', text: null, error: 'lost', terminationConfirmed: false };
    },
  });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  const rechecking = fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit });
  await fx.waitFor(() => fx.confirmCalls.length === 1);
  const checking = fx.get(id);
  fx.passTime(RESET + 60_000);
  assert.deepEqual(fx.get(id), checking);
  assert.ok(fx.timerMs()! > 4_900 && fx.timerMs()! <= 5_000, String(fx.timerMs()));
  gate.resolve('ended');
  await rechecking;
  fx.passTime(RESET + 65_100);
  const later = await fx.until(id, (r) => r.steps.implement.tasks!.T2.status === 'merged');
  assert.deepEqual(autoResumes(later), [['T2', taskPause(waiting, 'T2').visit, 'auto']]);
  assert.deepEqual(builtTasks(fx), ['T1', 'T2']);
});

test('the fix of the whole work goes on by itself on the step', async (t) => {
  let rejected = false;
  const { fx, id } = await startParallel(t, T1_T2, {
    node: { ai: 'claude' },
    implement: { fixAll: [{ ai: 'gemini' }] },
    script: (req, role) => {
      if (role !== 'review' || !isFinal(req) || rejected) return undefined;
      rejected = true;
      fx.limitValues.gemini = until5M;
      return REJECT;
    },
  });
  const waiting = await limitWaiting(fx, id);
  const pause = waiting.steps.implement.pause!;
  assert.ok(pause.kind === 'limit_wait' && pause.blocked?.length === 1 && pause.autoResume === true, JSON.stringify(pause));
  fx.passTime(RESET + 60_000);
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(autoResumes(done), [[undefined, pause.visit, 'auto']]);
  assert.equal(fx.agent.roles().filter((role) => role === 'fix').length, 1);
});

// Every task waits, saved as 1.20.0 did: no lists, no autoResume, and a copy on the step.
async function copiedWaits(t: TestContext) {
  const { fx, id } = await startParallel(t, T1_T2, { before: (f) => { f.limitValues.codex = until5M; } });
  await limitWaiting(fx, id);
  const old = fx.store.update(id, (r) => {
    const s = r.steps.implement;
    for (const { pause } of Object.values(s.tasks!)) {
      if (pause?.kind !== 'limit_wait') continue;
      delete pause.blocked;
      delete pause.autoResume;
    }
    r.pauseSeq += 1;
    s.pause = { ...s.tasks!.T1.pause!, visit: r.pauseSeq } as Pause;
  });
  return { fx, id, old };
}

test('a recheck of the step ends every wait that 1.20.0 copied to it', async (t) => {
  const { fx, id } = await copiedWaits(t);
  fx.limitValues.codex = null;
  await fx.engine.resolve(id, 'implement', 'recheck');
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(builtTasks(fx).toSorted(), ['T1', 'T2']);
});

test('a wait copied to the step by 1.20.0 is switched task by task', async (t) => {
  const { fx, id, old } = await copiedWaits(t);
  const copy = old.steps.implement.pause!;
  await rejectsWith(fx.engine.chooseLimit(id, 'implement', { visit: copy.visit, action: 'auto', on: true }), 'bad_request', /작업마다/);
  assert.deepEqual(fx.get(id), old);
  const { visit } = taskPause(old, 'T1');
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit, action: 'auto', on: true });
  fx.passTime(RESET + 60_000);
  const later = await fx.until(id, (r) => r.steps.implement.tasks!.T1.status === 'merged' && r.steps.implement.status === 'limit_wait');
  assert.deepEqual(autoResumes(later), [['T1', visit, 'auto']]);
  assert.equal(later.steps.implement.pause, undefined);
  assert.deepEqual(taskPause(later, 'T2'), taskPause(old, 'T2'));
  assert.deepEqual(builtTasks(fx), ['T1']);
});

test('a waiting task whose earlier call may still run is stopped for a person, not started', async (t) => {
  for (const going of ['recheck', 'use', 'timer', 'step recheck'] as const) {
    const { fx, id } = await startParallel(t, T1_T2, { before: (f) => { f.limitValues.codex = until5M; } });
    const waiting = await limitWaiting(fx, id);
    fx.store.update(id, (r) => {
      loseHelper(r, 'T2');
      if (going !== 'step recheck') return;
      const s = r.steps.implement;
      for (const { pause } of Object.values(s.tasks!)) if (pause?.kind === 'limit_wait') delete pause.blocked;
      r.pauseSeq += 1;
      s.pause = { ...s.tasks!.T1.pause!, visit: r.pauseSeq } as Pause;
    });
    const { visit } = taskPause(waiting, 'T2');
    if (going === 'timer') fx.passTime(RESET + 60_000);
    else {
      if (going !== 'use') fx.limitValues.codex = null;
      if (going === 'recheck') await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T2', visit });
      else if (going === 'step recheck') await fx.engine.resolve(id, 'implement', 'recheck');
      // Chosen for T1: T2 waits on the same list and would be freed with it.
      else await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit, ...useFirst(CLAUDE_ROLE) });
    }
    const run = await fx.until(id, (r) => ['awaiting', 'limit_wait'].includes(r.steps.implement.status) && r.steps.implement.tasks!.T2.status === 'failed');
    const stop = taskPause(run, 'T2');
    assert.ok(stop.kind === 'failure' && heldBack('T2').test(stop.error) && stop.visit > visit, `${going}: ${JSON.stringify(stop)}`);
    assert.deepEqual(builtTasks(fx), going === 'recheck' ? [] : ['T1'], going);
    await rejectsWith(fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T2', visit: stop.visit }), 'conflict', /종료를 확인하지 못함/);

    await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T2', visit: stop.visit });
    fx.limitValues.codex = null;
    await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T2', visit: stop.visit });
    await fx.until(id, (r) => r.steps.implement.tasks!.T2.status === 'merged');
  }
});

test('a choice on a task whose earlier call may still run is kept and frees the others', async (t) => {
  const { fx, id } = await startParallel(t, T1_T2, { before: (f) => { f.limitValues.codex = until5M; } });
  const waiting = await limitWaiting(fx, id);
  fx.store.update(id, (r) => { loseHelper(r, 'T1'); });
  await fx.engine.chooseLimit(id, 'implement', { taskId: 'T1', visit: taskPause(waiting, 'T1').visit, ...useFirst(CLAUDE_ROLE) });
  const run = await fx.until(id, (r) => r.steps.implement.status === 'awaiting');
  const stop = taskPause(run, 'T1');
  assert.ok(stop.kind === 'failure' && heldBack('T1').test(stop.error), JSON.stringify(stop));
  assert.equal(run.steps.implement.tasks!.T2.status, 'merged');
  await fx.engine.resolve(id, 'implement', 'recheck', { taskId: 'T1', visit: stop.visit });
  await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: stop.visit });
  const done = await fx.until(id, allMerged);
  assert.deepEqual(implementAttempts(done).map((a) => [a.lane, a.model, a.insteadOf?.model]), [['T2', 'claude-m', 'codex-m'], ['T1', 'claude-m', 'codex-m']]);
});

test('a waiting task that may not start again when another ends gives its turn to the next', async (t) => {
  const building = deferred();
  // All share a file: T1 is looked at again only once T2 is merged, and T3 cannot be picked together with it.
  const tasks = [{ id: 'T1', deps: '없음', files: 'a.txt' }, { id: 'T2', deps: '없음', files: 'a.txt, b.txt' }, { id: 'T3', deps: 'T2', files: 'a.txt, c.txt' }];
  const { fx, id } = await startParallel(t, tasks, {
    implement: tiered('claude', 'codex'),
    before: (f) => { f.limitValues.codex = until5M; },
    script: async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') await building.promise;
      return undefined;
    },
  });
  const running = await fx.until(id, (r) => r.steps.implement.tasks?.T1?.status === 'limit_wait' && implementAttempts(r).length === 1);
  assert.deepEqual(Object.values(running.steps.implement.tasks!).map((s) => s.status), ['limit_wait', 'running', 'queued']);
  fx.store.update(id, (r) => { loseHelper(r, 'T1'); });
  fx.limitValues.codex = null;
  building.resolve();
  const run = await fx.until(id, (r) => r.steps.implement.status !== 'running');
  assert.equal(run.steps.implement.status, 'awaiting', JSON.stringify(run.steps.implement.pause));
  assert.deepEqual(Object.values(run.steps.implement.tasks!).map((s) => s.status), ['failed', 'merged', 'merged']);
  const stop = taskPause(run, 'T1');
  assert.ok(stop.kind === 'failure' && heldBack('T1').test(stop.error), JSON.stringify(stop));
  assert.deepEqual(builtTasks(fx), ['T2', 'T3']);
});
