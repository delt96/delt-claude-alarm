import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixAssignee, nodeRoles, reviewersOf, roleLabel, roleLists, taskReviewOf, toStoredShape } from '../src/flow/roles.js';
import type { ConductorSetup, FlowDefinition, RoleList, StepNode, TaskReview } from '../src/flow/types.js';

function definition(node: StepNode): FlowDefinition {
  return { id: 'flow', name: 'Test flow', preset: false, nodes: [node], edges: [] };
}

test('a legacy node reads as a one-entry role list and roles win over ai', () => {
  assert.deepEqual(nodeRoles({ ai: 'codex', model: 'm', effort: 'high' }), [
    { ai: 'codex', model: 'm', effort: 'high' },
  ]);
  const roles: RoleList = [{ ai: 'claude' }];
  assert.equal(nodeRoles({ ai: 'codex', roles }), roles);
  assert.deepEqual(nodeRoles({ ai: 'codex', roles: [] }), []);
  const approve: StepNode = { id: 'approve', kind: 'approve', label: 'Approve', x: 0, y: 0 };
  assert.deepEqual(nodeRoles(approve), []);
});

test('reviewEach reads as one reviewer with the same max rework and no rounds', () => {
  assert.deepEqual(taskReviewOf({
    mode: 'sequential', reviewEach: { ai: 'codex', model: 'm', effort: 'high', maxRework: 0 },
  }), {
    reviewers: [[{ ai: 'codex', model: 'm', effort: 'high' }]], maxRework: 0,
  });
  assert.deepEqual(taskReviewOf({ mode: 'sequential', reviewEach: { ai: 'claude' } }), {
    reviewers: [[{ ai: 'claude' }]],
  });
  assert.equal(taskReviewOf({ mode: 'sequential' }), undefined);
  assert.equal(taskReviewOf(undefined), undefined);
});

test('an empty reviewer list turns task review off', () => {
  assert.equal(taskReviewOf({
    mode: 'sequential', taskReview: { reviewers: [] }, reviewEach: { ai: 'codex' },
  }), undefined);
});

test('toStoredShape moves legacy fields and is idempotent', () => {
  const reviewEach = { ai: 'codex', times: 1 } as const;
  const node = {
    id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0,
    ai: 'codex', model: 'm', effort: 'high', nodeExtra: 'keep',
    implement: { mode: 'sequential', reviewEach, implementExtra: 'keep' },
  } as const;
  const stored = toStoredShape(node);
  assert.notEqual(stored, node);
  assert.deepEqual(stored, {
    id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0,
    roles: [{ ai: 'codex', model: 'm', effort: 'high' }], nodeExtra: 'keep',
    implement: {
      mode: 'sequential', implementExtra: 'keep',
      taskReview: { reviewers: [[{ ai: 'codex' }]], times: 1 },
    },
  });
  assert.deepEqual(toStoredShape(stored), stored);
  assert.equal(node.ai, 'codex');
  assert.equal(node.implement.reviewEach, reviewEach);

  const taskReview = { reviewers: [] };
  const both = { ...node, roles: [], implement: { ...node.implement, taskReview } };
  const storedBoth = toStoredShape(both);
  assert.equal(storedBoth.roles, both.roles);
  assert.equal('ai' in storedBoth, false);
  assert.equal('model' in storedBoth, false);
  assert.equal('effort' in storedBoth, false);
  assert.equal(storedBoth.implement?.taskReview, taskReview);
  assert.equal(storedBoth.implement?.reviewEach, reviewEach);
});

test('roleLists lists every list with its path and writes flag', () => {
  const node = {
    id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0,
    roles: [{ ai: 'codex' }],
    implement: {
      mode: 'loop',
      tiers: { order: ['하', '상'], rules: [], rest: '하', roles: { 하: [{ ai: 'claude' }], 상: [{ ai: 'codex' }] } },
      fixAll: [{ ai: 'gemini' }],
      taskReview: {
        reviewers: [[{ ai: 'claude' }], [{ ai: 'gemini' }]],
        recheck: [{ ai: 'codex' }],
        fixRounds: [{ upTo: 3, by: 'same' }, { upTo: 5, by: [{ ai: 'claude' }] }],
      },
      helpers: [{ when: [], roles: [{ ai: 'claude' }], task: 'Help' }],
      askable: [{ name: 'expert', roles: [{ ai: 'gemini' }], about: 'Review' }],
      loop: { goal: { from: 'artifact' }, judge: [{ ai: 'codex' }] },
    },
  } satisfies StepNode;
  const def = definition(node);
  const conductor: ConductorSetup = { roles: [{ ai: 'claude' }] };
  def.conductor = conductor;
  const lists = roleLists(def);
  const { tiers, fixAll, taskReview, helpers, askable, loop } = node.implement;
  const expected = [
    { path: 'roles', roles: node.roles },
    { path: 'implement.tiers.roles.하', roles: tiers.roles.하 },
    { path: 'implement.tiers.roles.상', roles: tiers.roles.상 },
    { path: 'implement.fixAll', roles: fixAll },
    { path: 'implement.taskReview.reviewers[0]', roles: taskReview.reviewers[0] },
    { path: 'implement.taskReview.reviewers[1]', roles: taskReview.reviewers[1] },
    { path: 'implement.taskReview.recheck', roles: taskReview.recheck },
    { path: 'implement.taskReview.fixRounds[1]', roles: taskReview.fixRounds[1].by },
    { path: 'implement.helpers[0].roles', roles: helpers[0].roles },
    { path: 'implement.askable[0].roles', roles: askable[0].roles },
    { path: 'implement.loop.judge', roles: loop.judge },
    { path: 'conductor.roles', roles: conductor.roles },
  ];
  assert.deepEqual(lists.map(({ path }) => path), expected.map(({ path }) => path));
  assert.deepEqual(lists.filter(({ writes }) => writes).map(({ path }) => path), [
    'roles', 'implement.tiers.roles.하', 'implement.tiers.roles.상', 'implement.fixAll', 'implement.taskReview.fixRounds[1]',
  ]);
  for (const [index, list] of lists.entries()) {
    assert.equal(list.roles, expected[index].roles);
    assert.equal(list.nodeId, list.path === 'conductor.roles' ? undefined : node.id);
  }
});

test('a review node lists its first reviewer and then the others', () => {
  const more: RoleList[] = [[{ ai: 'claude' }], [{ ai: 'gemini' }]];
  const node: StepNode = { id: 'review', kind: 'review', label: 'Review', x: 0, y: 0, ai: 'codex', review: { more } };
  assert.deepEqual(reviewersOf(node), [[{ ai: 'codex' }], ...more]);
  assert.deepEqual(reviewersOf({ ...node, review: undefined }), [[{ ai: 'codex' }]]);
  assert.deepEqual(roleLists(definition(node)), [
    { nodeId: 'review', path: 'roles', roles: [{ ai: 'codex' }], writes: false },
    { nodeId: 'review', path: 'review.more[0]', roles: more[0], writes: false },
    { nodeId: 'review', path: 'review.more[1]', roles: more[1], writes: false },
  ]);
});

test('the models of a job are marked as writing for a job', () => {
  const node: StepNode = { id: 'job', kind: 'job', label: 'Job', x: 0, y: 0, roles: [{ ai: 'claude' }], instruction: 'Test it', job: { push: false } };
  assert.deepEqual(roleLists(definition(node)), [{ nodeId: 'job', path: 'roles', roles: node.roles, writes: true, job: true }]);
});

test('reviewers left on a node that is not a review are not listed', () => {
  const node: StepNode = { id: 'plan', kind: 'write', label: 'Plan', x: 0, y: 0, roles: [{ ai: 'codex' }], review: { more: [[{ ai: 'claude' }]] } };
  assert.deepEqual(roleLists(definition(node)).map(({ path }) => path), ['roles']);
});

test('roleLists reads a legacy node with the same paths', () => {
  const def = definition({
    id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0,
    ai: 'codex', implement: { mode: 'sequential', reviewEach: { ai: 'claude' } },
  });
  assert.deepEqual(roleLists(def), [
    { nodeId: 'implement', path: 'roles', roles: [{ ai: 'codex' }], writes: true },
    { nodeId: 'implement', path: 'implement.taskReview.reviewers[0]', roles: [{ ai: 'claude' }], writes: false },
  ]);
});

test('fixAssignee picks the range of the round and the last range for extra rounds', () => {
  const review: TaskReview = {
    reviewers: [], fixRounds: [{ upTo: 3, by: 'same' }, { upTo: 5, by: 'tierUp' }],
  };
  assert.equal(fixAssignee(review, 1), 'same');
  assert.equal(fixAssignee(review, 3), 'same');
  assert.equal(fixAssignee(review, 4), 'tierUp');
  assert.equal(fixAssignee(review, 7), 'tierUp');
  assert.equal(fixAssignee({ reviewers: [] }, 1), 'same');
  const disabled = { reviewers: [], fixRounds: [], maxRework: 0 };
  assert.equal(fixAssignee(disabled, 1), 'same');
  assert.equal(fixAssignee(disabled, 2), 'same');
});

test('roleLabel does not repeat an effort that is part of a gemini model name', () => {
  assert.equal(roleLabel({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' }), 'gemini-4-neon-high');
  assert.equal(roleLabel({ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }), 'gpt-6.2-sol high');
  assert.equal(roleLabel({ ai: 'claude' }), 'claude');
});
