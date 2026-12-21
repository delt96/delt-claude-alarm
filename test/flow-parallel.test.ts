// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import type { FlowRun, StepNode } from '../src/flow/types.js';
import { FakeAgent, deferred, linearDef, rejectsWith, roleOf, settle, setup, type Script } from './helpers/flow-engine-fixture.js';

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

function parallelDef(implement: Partial<NonNullable<StepNode['implement']>> = {}) {
  return linearDef('parallel', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'parallel', maxParallel: 3, ...implement } },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
    { id: 'report', kind: 'report' },
  ], [['approve', 'plan'], ['review', 'implement']]);
}

async function startParallel(t: TestContext, tasks: TaskSpec[], opts: {
  implement?: Partial<NonNullable<StepNode['implement']>>;
  script?: Script;
  before?: (fx: ReturnType<typeof setup>) => void;
} = {}) {
  const fx = setup(t, { defs: [parallelDef(opts.implement)] });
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
  assert.deepEqual(taskPause(paused, 'T1'), { kind: 'merge_conflict', files: ['same.txt'], visit: paused.pauseSeq });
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
  await rejectsWith(fx.engine.resolve(id, 'implement', 'abort', { visit }), 'bad_request', /visit은 taskId와 함께만 보냄/);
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
  assert.equal(waiting.steps.implement.tasks!.T2.status, 'merged');

  fx.setPolicy({ combos: [] });
  await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: task.pause.visit });
  const denied = fx.get(id);
  const again = taskPause(denied, 'T1');
  assert.ok(again.kind === 'failure' && again.permission === true && again.visit > task.pause.visit);
  assert.equal(denied.steps.implement.tasks!.T1.status, 'failed');
  assert.equal(denied.steps.implement.status, 'awaiting');
  fx.setPolicy({});
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: task.pause.visit }), 'conflict', /정지가 바뀌었음/);
  await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: again.visit });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.tasks!.T1.status, 'merged');
  assert.equal(done.steps.implement.tasks!.T1.failures, 0);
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
