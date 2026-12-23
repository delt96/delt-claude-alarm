import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeWaits, overrideFor, putOverride, sameRoles, servingRoles, waitLists } from '../src/flow/limit-wait.js';
import type { FlowRun, LimitWait, RoleList, RoleOverride, StepNode } from '../src/flow/types.js';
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
