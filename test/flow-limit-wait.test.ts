import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueWaits, mergeWaits, openWait, overrideFor, putOverride, sameRoles, servingEach, servingRoles, sinceOf, waitLists } from '../src/flow/limit-wait.js';
import type { FlowRun, LimitAuto, LimitWait, RoleList, RoleOverride, StepNode, StepState, TaskState } from '../src/flow/types.js';
import { emptyStep, linearDef } from './helpers/flow-engine-fixture.js';

const CLAUDE = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const GEMINI = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;

const wait = (over: Partial<LimitWait> = {}): LimitWait =>
  ({ kind: 'limit_wait', ai: 'codex', reason: 'codex-m high: Codex 5시간 90% 사용', threshold: '5시간 사용 80% 이상이면 차단', resetsAt: null, ...over });
const override = (roles: RoleList, over: Partial<RoleOverride> = {}): RoleOverride => ({ roles, by: 'person', at: 1, ...over });
const runOf = (...nodes: Array<Partial<StepNode> & Pick<StepNode, 'id' | 'kind'>>) => ({ definition: linearDef('flow', nodes) }) as unknown as FlowRun;

test('two lists are the same only with the same models in the same order', () => {
  assert.equal(sameRoles([CODEX, CLAUDE], [{ ...CODEX }, { ...CLAUDE }]), true);
  assert.equal(sameRoles([CODEX, CLAUDE], [CLAUDE, CODEX]), false);
  assert.equal(sameRoles([CODEX, CLAUDE], [CODEX]), false);
  assert.equal(sameRoles([CODEX], [{ ...CODEX, effort: 'low' }]), false);
  assert.equal(sameRoles([CODEX], [{ ...CODEX, model: 'other' }]), false);
});

test('the called list follows what the person picked', () => {
  const roles = [CODEX, CLAUDE];
  assert.deepEqual(servingRoles(roles), roles);
  assert.deepEqual(servingRoles(roles, override(roles, { use: GEMINI })), [GEMINI]);
  assert.deepEqual(servingRoles(roles, override(roles, { ignoreLimit: true })), [CODEX]);
  assert.deepEqual(servingRoles(roles, override(roles, { use: GEMINI, ignoreLimit: true })), [GEMINI]);
});

test('a choice for the rest of a list stands in for that rest', () => {
  const roles = [CODEX, GEMINI, CLAUDE];
  const other = { ...CLAUDE, effort: 'high' };
  const each = (...overrides: RoleOverride[]) => servingEach(roles, emptyStep('build', { overrides }));
  assert.deepEqual(servingEach(roles, undefined), roles);
  assert.deepEqual(each(override([GEMINI], { use: other })), roles);
  assert.deepEqual(each(override([GEMINI, CLAUDE], { use: other })), [CODEX, other]);
  assert.deepEqual(each(override([GEMINI, CLAUDE], { ignoreLimit: true })), [CODEX, GEMINI]);
  assert.deepEqual(each(override(roles, { use: other })), [other]);
  assert.deepEqual(each(override([CLAUDE], { use: CODEX }), override([GEMINI, CLAUDE], { use: other })), [CODEX, other, CODEX]);
});

test('a new choice takes the place of the earlier one for the same list only', () => {
  const step = emptyStep('check');
  assert.equal(overrideFor(undefined, [CODEX]), undefined);
  assert.equal(overrideFor(step, [CODEX]), undefined);
  putOverride(step, override([CODEX], { use: GEMINI, ignoreLimit: true }));
  putOverride(step, override([CLAUDE], { ignoreLimit: true, at: 2 }));
  putOverride(step, override([CODEX], { use: CLAUDE, at: 3 }));
  assert.deepEqual(overrideFor(step, [CODEX]), override([CODEX], { use: CLAUDE, at: 3 }));
  assert.deepEqual(overrideFor(step, [CLAUDE]), override([CLAUDE], { ignoreLimit: true, at: 2 }));
  assert.equal(overrideFor(step, [CODEX, CLAUDE]), undefined);
  assert.equal(step.overrides?.length, 2);
});

test('waits merge into one with every blocked list and the earliest known reset', () => {
  const merged = mergeWaits([
    wait({ resetsAt: 9_000, blocked: [{ roles: [CODEX], writes: false }] }),
    wait({
      ai: 'gemini', reason: 'gemini-4-neon-low: Gemini 5시간 90% 사용 (그룹 한도) / codex-m high: Codex 5시간 90% 사용',
      threshold: '5시간 사용 85% 이상이면 차단', resetsAt: 5_000, blocked: [{ roles: [GEMINI, CODEX], writes: false }, { roles: [CODEX], writes: true }],
    }),
    wait({ blocked: [{ roles: [CODEX], writes: false }] }),
  ]);
  assert.deepEqual(merged, {
    kind: 'limit_wait', ai: 'codex',
    reason: 'codex-m high: Codex 5시간 90% 사용 / gemini-4-neon-low: Gemini 5시간 90% 사용 (그룹 한도)',
    threshold: '5시간 사용 80% 이상이면 차단 / 5시간 사용 85% 이상이면 차단',
    resetsAt: 5_000,
    blocked: [{ roles: [CODEX], writes: true }, { roles: [GEMINI, CODEX], writes: false }],
  });
  assert.equal(mergeWaits([wait(), wait()]).resetsAt, null);
  assert.equal(mergeWaits([wait(), wait({ resetsAt: 7_000 })]).resetsAt, 7_000);
});

test('the lists of a wait are the saved ones, or the only list of the step', () => {
  const blocked = [{ roles: [CLAUDE], writes: false }];
  const review = runOf({ id: 'check', kind: 'review', roles: [CODEX], review: { more: [[CLAUDE]] } });
  assert.deepEqual(waitLists(review, 'check', wait({ blocked })), blocked);
  assert.equal(waitLists(review, 'check', wait()), null);

  const same = runOf({ id: 'check', kind: 'review', roles: [CODEX], review: { more: [[{ ...CODEX }]] } }, { id: 'implement', kind: 'implement', roles: [CLAUDE] });
  assert.deepEqual(waitLists(same, 'check', wait()), [{ roles: [CODEX], writes: false }]);

  const implement = runOf({
    id: 'implement', kind: 'implement', roles: [CODEX],
    implement: {
      mode: 'sequential', taskReview: { reviewers: [[CODEX]] },
      helpers: [{ when: [[{ kind: 'mark', word: '화면' }]], roles: [GEMINI], task: '검토' }], askable: [{ name: 'design', roles: [CLAUDE], about: '디자인' }],
    },
  });
  assert.deepEqual(waitLists(implement, 'implement', wait()), [{ roles: [CODEX], writes: true }]);
});

test('a new wait goes on by itself until three checks in a row went without an answer', () => {
  const opened = (limitAuto?: LimitAuto) => {
    const spot = limitAuto ? { limitAuto } : {};
    return [openWait(spot, wait()).autoResume, spot];
  };
  assert.deepEqual(opened(), [true, {}]);
  assert.deepEqual(opened({ checks: 2, lastAt: 7 }), [true, { limitAuto: { checks: 2, lastAt: 7 } }]);
  assert.deepEqual(opened({ checks: 3, lastAt: 7 }), [false, { limitAuto: { checks: 3, lastAt: 7, off: true } }]);
  assert.deepEqual(opened({ checks: 0, off: true }), [false, { limitAuto: { checks: 0, off: true } }]);
});

test('a limit wait keeps its start until another kind of stop', () => {
  const spot: { limitSince?: number } = {};
  assert.deepEqual([sinceOf(spot, 'limit_wait', 5), sinceOf(spot, 'limit_wait', 9)], [5, 5]);
  assert.equal(sinceOf(spot, 'failure', 12), 12);
  assert.equal('limitSince' in spot, false);
  assert.equal(sinceOf(spot, 'limit_wait', 20), 20);
});

const RESET = 5_000_000;
const auto = (over: Partial<LimitWait> = {}) => ({ visit: 4, ...wait({ resetsAt: RESET, autoResume: true, blocked: [{ roles: [CODEX], writes: true }], ...over }) });
const waitingTask = (over: Partial<TaskState> = {}): TaskState => ({ status: 'limit_wait', failures: 0, conflictRounds: 0, keptBranches: [], pause: { ...auto(), visit: 9 }, ...over });
const merged: TaskState = { status: 'merged', failures: 0, conflictRounds: 0, keptBranches: [] };
const runAt = (step: Partial<StepState>, over: Partial<FlowRun> = {}) =>
  ({ current: 'build', steps: { build: emptyStep('build', step), later: emptyStep('later', { status: 'limit_wait', pause: auto() }) }, ...over }) as unknown as FlowRun;

test('a step wait is due a minute after its reset and five minutes after the last check', () => {
  const step = { status: 'limit_wait', pause: auto() } as const;
  assert.deepEqual(dueWaits(runAt(step)), [{ nodeId: 'build', visit: 4, dueAt: RESET + 60_000 }]);
  assert.equal(dueWaits(runAt({ ...step, limitAuto: { checks: 1, lastAt: RESET } }))[0].dueAt, RESET + 300_000);
  assert.equal(dueWaits(runAt({ ...step, limitAuto: { checks: 1, lastAt: RESET - 400_000 } }))[0].dueAt, RESET + 60_000);
  for (const [name, run] of Object.entries({
    finished: runAt(step, { finishedAt: 1 }),
    'no current step': runAt(step, { current: null }),
    off: runAt({ ...step, pause: auto({ autoResume: false }) }),
    'saved by 1.20.0': runAt({ ...step, pause: { visit: 4, ...wait({ resetsAt: RESET }) } }),
    'unknown reset': runAt({ ...step, pause: auto({ resetsAt: null }) }),
    'another pause': runAt({ status: 'awaiting', pause: { visit: 4, kind: 'chat' } }),
    'no pause': runAt({ status: 'running' }),
  })) assert.deepEqual(dueWaits(run), [], name);
});

test('task waits are due only while nothing but a copied wait stops the step', () => {
  const tasks = { T1: waitingTask(), T2: merged, T3: waitingTask({ limitAuto: { checks: 1, lastAt: RESET } }) };
  const due = [{ nodeId: 'build', taskId: 'T1', visit: 9, dueAt: RESET + 60_000 }, { nodeId: 'build', taskId: 'T3', visit: 9, dueAt: RESET + 300_000 }];
  const copy = { visit: 4, ...wait({ resetsAt: RESET, autoResume: true }) };
  for (const status of ['running', 'awaiting', 'limit_wait'] as const) assert.deepEqual(dueWaits(runAt({ status, tasks })), due, status);
  assert.deepEqual(dueWaits(runAt({ status: 'limit_wait', tasks, pause: copy })), due);
  for (const pause of [{ kind: 'recovery', reason: 'r' }, { kind: 'failure', error: 'e' }] as const) {
    assert.deepEqual(dueWaits(runAt({ status: pause.kind === 'recovery' ? 'aborted' : 'failed', tasks, pause: { visit: 4, ...pause } })), [], pause.kind);
  }
  assert.deepEqual(dueWaits(runAt({ status: 'aborted', tasks })), []);

  // The fix of the whole work waits on the step itself, after every task is merged; 1.20.0 saved that one without its lists too.
  for (const pause of [auto(), copy]) {
    assert.deepEqual(dueWaits(runAt({ status: 'limit_wait', tasks: { T1: merged }, pause })), [{ nodeId: 'build', visit: 4, dueAt: RESET + 60_000 }]);
  }
});
