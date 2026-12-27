// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { GUIDE_MARK, GUIDE_RULE } from '../src/flow/guide.js';
import type { FlowDefinition, FlowRun, StepNode } from '../src/flow/types.js';
import { writeJsonAtomic } from '../src/shared/json-file.js';
import { linearDef, roleOf, seedRun, setup, type Fixture, type SetupOptions } from './helpers/flow-engine-fixture.js';
import { found, rulingsText, type Round } from './helpers/repeat-findings.js';

const MODES = ['sequential', 'parallel'] as const;
type Mode = (typeof MODES)[number];
type Implement = NonNullable<StepNode['implement']>;
type Table = Record<string, Round[]>;

const FULL: Partial<Implement> = { reviewEach: { ai: 'codex' } };
const SCOPED: Partial<Implement> = { taskReview: { reviewers: [[{ ai: 'codex' }]], recheck: [{ ai: 'codex' }] } };
const NO_MORE: Partial<Implement> = { taskReview: { reviewers: [[{ ai: 'codex' }]], maxRework: 0 } };
const EARLIER_HEAD = '# 앞선 검토';
const KEPT_HEAD = '# 이미 두기로 한 지적';

const PASSED: Round = { findings: [], rulings: [] };
const KEEP: Round = { findings: [found('둘 것')], rulings: [{ id: 'F1', action: 'keep' }] };
const ASKED_AGAIN: Round = { findings: [found('둘 것')], rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1' }] };
const FIX: Round = {
  findings: [found('고칠 것', 'important'), found('겹친 것')],
  rulings: [{ id: 'F1', action: 'fix', reason: '저장 순서를 바꾼다' }, { id: 'F2', action: 'keep', dupOf: 'F1' }],
};
const KEEP_AND_FIX: Round = {
  findings: [found('둘 것'), ...FIX.findings],
  rulings: [{ id: 'F1', action: 'keep' }, { id: 'F2', action: 'fix', reason: '저장 순서를 바꾼다' }, { id: 'F3', action: 'keep', dupOf: 'F2' }],
};

function tasksDef(mode: Mode, implement: Partial<Implement>, conducted: boolean): FlowDefinition {
  const def = linearDef('tasks', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode, ...implement } },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
    { id: 'accept', kind: 'approve', approve: { reworkTo: 'implement' } },
  ], [['approve', 'plan'], ['review', 'implement'], ['accept', 'implement']]);
  return conducted ? { ...def, conductor: { roles: [{ ai: 'claude' }] } } : def;
}

// The second task waits for the first, so that both modes rule them in the same order.
const planText = (tasks: number) => ['# 계획', ...Array.from({ length: tasks }, (_, i) => [
  `### T${i + 1}: 작업 ${i + 1}`, `T${i + 1} 본문`, `완료 조건: T${i + 1} 끝`, `의존: ${i === 0 ? '없음' : `T${i}`}`, `파일: f${i + 1}.txt`,
].join('\n'))].join('\n');

const taskOf = (brief: string) => /^# 작업 (T[0-9]+):/m.exec(brief)?.[1];

async function startTasks(t: TestContext, mode: Mode, table: Table, opts: {
  implement?: Partial<Implement>; conducted?: boolean; tasks?: number; storeWrite?: SetupOptions['storeWrite']; before?: (fx: Fixture) => void;
} = {}) {
  const fx = setup(t, { defs: [tasksDef(mode, opts.implement ?? FULL, opts.conducted ?? true)], storeWrite: opts.storeWrite });
  const seen: Record<string, number> = {};
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: planText(opts.tasks ?? 1) };
    if (role === 'review') {
      const scope = req.brief.includes('# 최종 리뷰') ? 'final' : taskOf(req.brief)!;
      seen[scope] = (seen[scope] ?? 0) + 1;
      const round = table[scope]?.[seen[scope] - 1];
      return round && { structured: { verdict: round.findings.length > 0 ? 'reject' : 'pass', findings: round.findings } };
    }
    if (role === 'conductor' && req.brief.includes('리뷰 지적 판정')) {
      const scope = taskOf(req.brief) ?? 'final';
      const round = table[scope]?.[seen[scope] - 1];
      return round && rulingsText(...round.rulings);
    }
    return undefined;
  };
  opts.before?.(fx);
  const { id } = await fx.start({ defId: 'tasks' });
  await fx.approve(id);
  return { fx, id };
}

const briefsOf = (fx: Fixture, role: string) => fx.agent.calls.filter((c) => roleOf(c) === role).map((c) => c.brief);
const taskReviews = (fx: Fixture, taskId = 'T1') => briefsOf(fx, 'review').filter((b) => !b.includes('# 최종 리뷰') && taskOf(b) === taskId);
const finalReviews = (fx: Fixture) => briefsOf(fx, 'review').filter((b) => b.includes('# 최종 리뷰'));
const questionsOf = (fx: Fixture, scope?: string) => briefsOf(fx, 'conductor')
  .filter((b) => b.includes('리뷰 지적 판정') && (scope === undefined || (taskOf(b) ?? 'final') === scope));
const reached = (node: string) => (r: FlowRun) => r.steps[node].pause !== undefined;

// Parallel tasks stop by themselves, a task done in order stops the step.
const stopOf = (run: FlowRun, mode: Mode, taskId: string) =>
  (mode === 'parallel' ? run.steps.implement.tasks?.[taskId]?.pause : run.steps.implement.pause);

async function decideOnTask(
  fx: Fixture, id: string, mode: Mode, taskId: string, decision: { action: 'extra_rework' | 'rework_task' | 'rule_findings'; rulings?: Record<string, 'fix' | 'keep'> },
) {
  const run = await fx.until(id, (r) => stopOf(r, mode, taskId) !== undefined);
  await fx.engine.decide(id, { nodeId: 'implement', visit: stopOf(run, mode, taskId)!.visit, ...(mode === 'parallel' && { taskId }), ...decision });
}

test('the rulings of a task review hold for its next round', async (t) => {
  for (const mode of MODES) {
    const { fx, id } = await startTasks(t, mode, { T1: [KEEP_AND_FIX, ASKED_AGAIN] }, { implement: SCOPED });
    const run = await fx.until(id, reached('accept'));
    assert.deepEqual(run.steps.implement.taskRuled!.T1.map((r) => [r.id, r.action, r.rounds]), [['K1', 'keep', [1, 2]]], mode);
    assert.equal(run.decisions.some(({ action }) => action === 'rule_findings'), false, mode);
    const [fix] = briefsOf(fx, 'fix');
    assert.ok(fix.includes(`${GUIDE_MARK}저장 순서를 바꾼다`), fix);
    assert.equal(fix.split(GUIDE_RULE).length, 2, fix);
    const [, recheck] = taskReviews(fx);
    assert.ok(recheck.includes('# 재검토'), recheck);
    assert.ok(recheck.includes('고치는 방향이 적혀 있으면 그 방향대로 고쳤는지도 본다.'), recheck);
    assert.ok(recheck.includes(`${GUIDE_MARK}저장 순서를 바꾼다`), recheck);
    assert.match(recheck, / \/ 같은 문제를 적은 다른 지적: F3 \[minor\] 겹친 것/);
    const [first, second] = questionsOf(fx, 'T1');
    assert.ok(!first.includes(KEPT_HEAD), mode);
    assert.ok(second.includes(`${KEPT_HEAD}\n- K1 [minor] 둘 것`), second);
    assert.match(second, /# 지난번에 고치기로 한 지적\n- \[important\] 고칠 것/);
  }
});

test('what one task let be is asked again in another task and in the final review', async (t) => {
  for (const mode of MODES) {
    const { fx, id } = await startTasks(t, mode, { T1: [KEEP], T2: [ASKED_AGAIN], final: [ASKED_AGAIN] }, { tasks: 2 });
    const stopped = await fx.until(id, (r) => stopOf(r, mode, 'T2') !== undefined);
    const stop = stopOf(stopped, mode, 'T2')!;
    assert.ok(stop.kind === 'conductor_ask', mode);
    assert.deepEqual(stop.rulings.map((r) => [r.action, r.sameAs]), [['ask', undefined]], mode);
    assert.ok(!questionsOf(fx, 'T2')[0].includes(KEPT_HEAD), mode);
    await decideOnTask(fx, id, mode, 'T2', { action: 'rule_findings', rulings: { F1: 'keep' } });
    await fx.until(id, reached('review'));
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'conductor_ask', mode);
    assert.deepEqual(pause.rulings.map((r) => [r.action, r.sameAs]), [['ask', undefined]], mode);
    assert.ok(!questionsOf(fx, 'final')[0].includes(KEPT_HEAD), mode);
    assert.ok(!finalReviews(fx)[0].includes(EARLIER_HEAD), mode);
  }
});

test('a full review after a fix is told what was ruled, a recheck is not', async (t) => {
  for (const mode of MODES) {
    for (const conducted of [true, false]) {
      for (const [implement, full] of [[FULL, true], [SCOPED, false]] as const) {
        const what = `${mode} conducted:${conducted} full:${full}`;
        const { fx, id } = await startTasks(t, mode, { T1: [FIX, PASSED] }, { implement, conducted });
        const run = await fx.until(id, reached('accept'));
        const [first, second] = taskReviews(fx);
        assert.ok(!first.includes(EARLIER_HEAD), what);
        assert.equal(second.includes(`${EARLIER_HEAD}\n이 작업은 아래 지적을 받고 고친 것이다.`), full, what);
        assert.equal(second.includes('## 고치기로 한 지적'), full, what);
        if (full) assert.ok(second.indexOf(EARLIER_HEAD) < second.indexOf('\n# 변경'), second);
        assert.deepEqual(run.steps.implement.taskRuled!.T1, [], what);
        assert.ok(!finalReviews(fx)[0].includes(EARLIER_HEAD), what);
      }
    }
  }
});

test('the rulings of a task are saved with its next fix', async (t) => {
  for (const mode of MODES) {
    for (const [end, implement, round] of [['fix', FULL, KEEP_AND_FIX], ['stop', NO_MORE, KEEP_AND_FIX], ['done', FULL, KEEP]] as const) {
      const saves: FlowRun[] = [];
      const storeWrite: typeof writeJsonAtomic = (file, value, ...rest) => {
        saves.push(structuredClone(value) as FlowRun);
        writeJsonAtomic(file, value, ...rest);
      };
      const what = `${mode} ${end}`;
      const { fx, id } = await startTasks(t, mode, { T1: [round, PASSED] }, { implement, storeWrite });
      await fx.until(id, end === 'stop' ? (r) => stopOf(r, mode, 'T1') !== undefined : reached('accept'));
      const at = saves.findIndex((r) => r.steps.implement.taskRuled?.T1 !== undefined);
      assert.ok(at > 0, what);
      const [before, saved] = [saves[at - 1].steps.implement, saves[at].steps.implement];
      if (end === 'fix') {
        assert.equal(before.taskRework.T1?.pendingFix, undefined, what);
        assert.ok(saved.taskRework.T1?.pendingFix, what);
      } else if (end === 'stop') {
        assert.equal(stopOf(saves[at - 1], mode, 'T1'), undefined, what);
        assert.equal(stopOf(saves[at], mode, 'T1')?.kind, 'review_exhausted', what);
      } else {
        assert.ok(before.reviewRounds?.T1, what);
        assert.equal(saved.reviewRounds?.T1, undefined, what);
      }
    }
  }
});

test('one more round keeps the way to fix', async (t) => {
  for (const mode of MODES) {
    const { fx, id } = await startTasks(t, mode, { T1: [FIX, PASSED] }, { implement: NO_MORE });
    await decideOnTask(fx, id, mode, 'T1', { action: 'extra_rework' });
    await fx.until(id, reached('accept'));
    const [fix] = briefsOf(fx, 'fix');
    assert.ok(fix.includes(`${GUIDE_MARK}저장 순서를 바꾼다 / 같은 문제를 적은 다른 지적: F2 [minor] 겹친 것`), fix);
    assert.equal(fix.split(GUIDE_RULE).length, 2, fix);
  }
});

test('a passed task review saves its rulings with completion and is skipped on recovery', async (t) => {
  for (const mode of MODES) {
    await t.test(mode, async (t) => {
      const saves: FlowRun[] = [];
      const storeWrite: typeof writeJsonAtomic = (file, value, ...rest) => {
        saves.push(structuredClone(value) as FlowRun);
        writeJsonAtomic(file, value, ...rest);
      };
      const { fx, id } = await startTasks(t, mode, { T1: [FIX, KEEP] }, {
        implement: SCOPED, storeWrite,
        before: (fx) => { if (mode === 'parallel') fx.wt.conflicts.set('T1', ['sample.txt']); },
      });
      const later = await fx.until(id, mode === 'parallel'
        ? (r) => stopOf(r, mode, 'T1')?.kind === 'merge_conflict'
        : reached('accept'));
      const at = saves.findIndex((r) => r.steps.implement.taskRuled?.T1?.some(({ action }) => action === 'keep'));
      assert.ok(at > 0);
      const saved = saves[at];
      assert.ok(saves[at - 1].steps.implement.taskRework.T1.recheckOf);
      const step = saved.steps.implement;
      if (mode === 'sequential') assert.ok(step.tasksDone.includes('T1'), 'rulings saved before tasksDone');
      else {
        assert.equal(step.tasks?.T1.status, 'merge_wait');
        assert.equal(step.tasks?.T1.stage, undefined);
      }
      assert.equal(step.reviewRounds?.T1, undefined);
      assert.equal(step.taskRework.T1?.recheckOf, undefined);

      await fx.engine.stop();
      for (const artifact of later.artifacts) {
        if (!saved.artifacts.some(({ id }) => id === artifact.id)) fs.rmSync(artifact.file);
      }
      fx.wt.conflicts.delete('T1');
      seedRun(fx.runsDir, saved);
      const again = fx.restart({ worktree: fx.wt.ops() });
      await again.engine.recover();
      await again.engine.resolve(id, 'implement', 'retry');
      await again.until(id, reached('accept'));
      assert.equal(taskReviews(again).length, 0);
    });
  }
});

test('a task made again after a merge conflict starts without rulings', async (t) => {
  const { fx, id } = await startTasks(t, 'parallel', { T1: [KEEP, ASKED_AGAIN] }, { before: (fx) => { fx.wt.conflicts.set('T1', ['same.txt']); } });
  await fx.until(id, (r) => stopOf(r, 'parallel', 'T1')?.kind === 'merge_conflict');
  assert.equal(fx.get(id).steps.implement.taskRuled!.T1.length, 1);
  await decideOnTask(fx, id, 'parallel', 'T1', { action: 'rework_task' });
  const run = await fx.until(id, (r) => stopOf(r, 'parallel', 'T1')?.kind === 'conductor_ask');
  assert.equal(run.steps.implement.taskRuled?.T1, undefined);
  assert.ok(!questionsOf(fx, 'T1')[1].includes(KEPT_HEAD));
  assert.ok(!taskReviews(fx)[1].includes(EARLIER_HEAD));
});

test('an implementation that starts over forgets the rulings of its tasks', async (t) => {
  for (const mode of MODES) {
    const { fx, id } = await startTasks(t, mode, { T1: [KEEP] });
    const reject = async (reworkTo: string) => {
      await fx.until(id, reached('accept'));
      await fx.engine.decide(id, { nodeId: 'accept', visit: fx.pause(id).visit, action: 'reject', comment: '다시', reworkTo });
    };
    await reject('implement');
    assert.equal(fx.get(id).steps.implement.taskRuled?.T1.length, 1, mode);
    await reject('plan');
    assert.equal(fx.get(id).steps.implement.taskRuled, undefined, mode);
  }
});
