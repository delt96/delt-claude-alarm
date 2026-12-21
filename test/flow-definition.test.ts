import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mainPath, validateDefinition } from '../src/flow/definition.js';
import type { DefErrorCode } from '../src/flow/definition.js';
import { FlowError } from '../src/flow/errors.js';
import { PRESETS } from '../src/flow/presets.js';
import type { Edge, FlowDefinition, StepNode } from '../src/flow/types.js';

function step(id: string, kind: StepNode['kind']): StepNode {
  return { id, kind, label: id, x: 0, y: 0, ai: 'codex' };
}

function reject(from: string, to: string): Edge {
  return { from, to, kind: 'reject' };
}

function definition(nodes: StepNode[], rejects: Edge[] = []): FlowDefinition {
  const next: Edge[] = nodes.slice(1).map((node, index) => ({
    from: nodes[index].id, to: node.id, kind: 'next',
  }));
  return { id: 'test-flow', name: 'Test flow', preset: false, nodes, edges: [...next, ...rejects] };
}

const template = { mode: 'template' } as const;
const runnable = { mode: 'runnable' } as const;

function expectError(def: FlowDefinition, code: DefErrorCode, opts: Parameters<typeof validateDefinition>[1] = template) {
  const result = validateDefinition(def, opts);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === code), JSON.stringify(result.errors));
}

function normalized(def: FlowDefinition, opts: Parameters<typeof validateDefinition>[1] = template): FlowDefinition {
  const result = validateDefinition(def, opts);
  if (!result.ok) assert.fail(JSON.stringify(result.errors));
  return result.def;
}

function reviewTo(reworkTo: string): StepNode {
  return { ...step('review', 'review'), review: { reworkTo } };
}

test('rejects duplicate node ids', () => {
  expectError(definition([step('same', 'chat'), step('same', 'report')]), 'duplicate_id');
});

test('rejects edges with an unknown endpoint', () => {
  const def = definition([step('chat', 'chat'), step('report', 'report')]);
  def.edges.push({ from: 'report', to: 'missing', kind: 'next' });
  expectError(def, 'unknown_endpoint');
});

for (const code of ['no_start', 'no_end', 'cycle'] as const) {
  test(`a closed next loop reports ${code}`, () => {
    const def = definition([step('chat', 'chat'), step('report', 'report')]);
    def.edges.push({ from: 'report', to: 'chat', kind: 'next' });
    expectError(def, code);
  });
}

for (const code of ['multiple_start', 'multiple_end', 'orphan'] as const) {
  test(`an isolated node alongside a path reports ${code}`, () => {
    const def = definition([step('chat', 'chat'), step('report', 'report')]);
    def.nodes.push(step('isolated', 'chat'));
    expectError(def, code);
  });
}

test('rejects a disconnected next cycle even when the main path has one start and end', () => {
  const def = definition([step('chat', 'chat'), step('report', 'report')]);
  def.nodes.push(step('a', 'chat'), step('b', 'chat'));
  def.edges.push({ from: 'a', to: 'b', kind: 'next' }, { from: 'b', to: 'a', kind: 'next' });
  expectError(def, 'cycle');
  expectError(def, 'orphan');
});

for (const code of ['branch', 'merge'] as const) {
  test(`a next edge bypassing an existing step reports ${code}`, () => {
    const def = definition([step('chat', 'chat'), step('write', 'write'), step('report', 'report')]);
    def.edges.push({ from: 'chat', to: 'report', kind: 'next' });
    expectError(def, code);
  });
}

test('reject edges may only leave review and approval steps', () => {
  expectError(definition([step('chat', 'chat'), step('write', 'write')], [reject('write', 'chat')]), 'reject_not_allowed');
});

test('rejects two reject edges from one review', () => {
  const def = definition([step('first', 'implement'), step('second', 'implement'), reviewTo('second')], [
    reject('review', 'first'), reject('review', 'second'),
  ]);
  expectError(def, 'bad_reject');
});

test('rejects a forward reject edge even when its target is an implementation', () => {
  const def = definition([step('first', 'implement'), reviewTo('second'), step('second', 'implement')], [
    reject('review', 'second'),
  ]);
  expectError(def, 'bad_reject');
});

test('rejects a review that targets an earlier chat', () => {
  const def = definition([step('chat', 'chat'), step('implement', 'implement'), reviewTo('chat')], [reject('review', 'chat')]);
  expectError(def, 'bad_reject');
});

test('rejects an approval that targets an earlier report', () => {
  const approve = { ...step('approve', 'approve'), approve: { reworkTo: 'report' } };
  expectError(definition([step('report', 'report'), approve], [reject('approve', 'report')]), 'bad_reject');
});

test('rejects when review reworkTo and its edge target different implementations', () => {
  const def = definition([step('first', 'implement'), step('second', 'implement'), reviewTo('first')], [
    reject('review', 'second'),
  ]);
  expectError(def, 'reject_mismatch');
});

test('rejects when review has reworkTo without an edge', () => {
  expectError(definition([step('implement', 'implement'), reviewTo('implement')]), 'reject_mismatch');
});

test('rejects when review has an edge without reworkTo', () => {
  const def = definition([step('implement', 'implement'), step('review', 'review')], [reject('review', 'implement')]);
  expectError(def, 'reject_mismatch');
  expectError(def, 'missing_field');
});

test('a review without reworkTo or a reject edge still needs reworkTo', () => {
  expectError(definition([step('implement', 'implement'), step('review', 'review')]), 'missing_field');
});

test('review must follow an implementation', () => {
  const def = definition([reviewTo('implement'), step('implement', 'implement')], [reject('review', 'implement')]);
  expectError(def, 'review_without_implement');
});

test('a plan-writing step needs a later implementation', () => {
  const plan = { ...step('plan', 'write'), write: { plan: true } };
  expectError(definition([step('implement', 'implement'), plan, step('report', 'report')]), 'plan_without_implement');
});

for (const maxRework of [6, -1, 1.5]) {
  test(`rejects maxRework ${maxRework} for review and reviewEach`, () => {
    const implement = step('implement', 'implement');
    const review = { ...reviewTo('implement'), review: { reworkTo: 'implement', maxRework } };
    expectError(definition([implement, review], [reject('review', 'implement')]), 'bad_value');
    const withReviewEach: StepNode = { ...implement, implement: { mode: 'sequential', reviewEach: { ai: 'codex', maxRework } } };
    expectError(definition([withReviewEach]), 'bad_value');
  });
}

function parallelImplement(extra: Partial<StepNode> = {}, implement: NonNullable<StepNode['implement']> = { mode: 'parallel' }): StepNode {
  return { ...step('implement', 'implement'), implement, ...extra };
}

function expectMessage(def: FlowDefinition, code: DefErrorCode, message: string) {
  const result = validateDefinition(def, template);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === code && error.message === message), JSON.stringify(result.errors));
}

test('a parallel implementation gets maxParallel 3 and refuses values outside 2 to 5', () => {
  const result = normalized(definition([parallelImplement()]));
  assert.equal(result.nodes[0].implement?.maxParallel, 3);
  assert.equal(normalized(definition([parallelImplement({}, { mode: 'parallel', maxParallel: 5 })])).nodes[0].implement?.maxParallel, 5);
  for (const maxParallel of [1, 6, 2.5]) {
    expectMessage(definition([parallelImplement({}, { mode: 'parallel', maxParallel })]), 'bad_value',
      'implement.maxParallel must be an integer from 2 to 5.');
  }
});

test('maxParallel on a sequential implementation is refused', () => {
  expectMessage(definition([parallelImplement({}, { mode: 'sequential', maxParallel: 3 })]), 'bad_value',
    'implement.maxParallel is only for parallel mode.');
});

test('an unknown implement mode is refused', () => {
  const bad = { mode: 'both' } as unknown as NonNullable<StepNode['implement']>;
  expectMessage(definition([parallelImplement({}, bad)]), 'bad_value', 'implement.mode is invalid.');
});

test('a parallel implementation cannot skip on failure', () => {
  expectMessage(definition([parallelImplement({ onFail: { mode: 'skip' } })]), 'skip_not_allowed',
    'A parallel implementation cannot be skipped on failure.');
});

for (const times of [0, 6, 1.5]) {
  test(`rejects retry.times ${times}`, () => {
    expectError(definition([{ ...step('chat', 'chat'), onFail: { mode: 'retry', times } }]), 'bad_value');
  });
}

test('approval cannot be skipped on failure', () => {
  const approve: StepNode = { ...step('approve', 'approve'), onFail: { mode: 'skip' } };
  expectError(definition([step('write', 'write'), approve]), 'skip_not_allowed');
});

test('an AI step requires an AI in template mode', () => {
  expectError(definition([{ ...step('chat', 'chat'), ai: undefined }]), 'missing_field');
});

for (const missing of ['model', 'effort'] as const) {
  test(`runnable mode requires ${missing} for a step and for reviewEach`, () => {
    const combo = { ai: 'codex', model: 'model', effort: 'high' } as const;
    const incomplete = { ...combo, [missing]: undefined };
    expectError(definition([{ ...step('chat', 'chat'), ...incomplete }]), 'missing_field', runnable);
    const implement: StepNode = { ...step('implement', 'implement'), ...combo,
      implement: { mode: 'sequential', reviewEach: incomplete } };
    expectError(definition([implement]), 'missing_field', runnable);
  });
}

test('runnable mode rejects both complete combinations without an allow list', () => {
  const implement: StepNode = {
    ...step('implement', 'implement'), model: 'step-model', effort: 'high',
    implement: { mode: 'sequential', reviewEach: { ai: 'codex', model: 'review-model', effort: 'high' } },
  };
  const result = validateDefinition(definition([implement]), runnable);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(({ code }) => code), ['combo_not_allowed', 'combo_not_allowed']);
  assert.ok(result.errors.some(({ message }) => message.includes('step-model')));
  assert.ok(result.errors.some(({ message }) => message.includes('review-model')));
});

test('runnable mode checks step and reviewEach combinations against the policy', () => {
  const comboAllowed = (ai: string, model: string, effort: string) => ai === 'codex' && model === 'allowed' && effort === 'high';
  const opts = { ...runnable, comboAllowed };
  const implement: StepNode = { ...step('implement', 'implement'), model: 'allowed', effort: 'high' };
  const reviewEach = { ai: 'codex', model: 'allowed', effort: 'low' } as const;
  expectError(definition([{ ...implement, model: 'other' }]), 'combo_not_allowed', opts);
  expectError(definition([{ ...implement, implement: { mode: 'sequential', reviewEach } }]), 'combo_not_allowed', opts);
  normalized(definition([{ ...implement, implement: { mode: 'sequential', reviewEach: { ...reviewEach, effort: 'high' } } }]), opts);
});

for (const id of ['..\\x', 'a b', '']) {
  test(`rejects unsafe node id ${JSON.stringify(id)}`, () => {
    expectError(definition([step(id, 'chat')]), 'bad_value');
  });
}

for (const kind of ['write', 'implement'] as const) {
  test(`approval defaults to the nearest preceding ${kind} and adds the reject edge`, () => {
    const def = definition([step('older-write', 'write'), step(kind, kind), step('chat', 'chat'), step('approve', 'approve')]);
    const before = structuredClone(def);
    const result = normalized(def);
    assert.deepEqual(result.nodes[3].approve, { reworkTo: kind });
    assert.deepEqual(result.edges.filter((edge) => edge.kind === 'reject'), [reject('approve', kind)]);
    assert.deepEqual(def, before);
    assert.deepEqual(normalized(result), result);
  });
}

test('approval requires an eligible preceding step for an implicit reject', () => {
  expectError(definition([step('chat', 'chat'), step('approve', 'approve'), step('write', 'write')]), 'missing_field');
});

test('approval accepts an explicit reject to chat but rejects one-sided configuration', () => {
  const chat = step('chat', 'chat');
  const approve = step('approve', 'approve');
  const explicit = { ...approve, approve: { reworkTo: 'chat' } };
  assert.deepEqual(normalized(definition([chat, explicit], [reject('approve', 'chat')])).nodes[1].approve, explicit.approve);
  expectError(definition([chat, explicit]), 'reject_mismatch');
  expectError(definition([chat, approve], [reject('approve', 'chat')]), 'reject_mismatch');
});

test('normalizes omitted review limits to 2 and strips approval and report AI fields', () => {
  const implement: StepNode = { ...step('implement', 'implement'), implement: { mode: 'sequential', reviewEach: { ai: 'codex' } } };
  const aiFields = { ai: 'codex', model: 'unused', effort: 'unused' } as const;
  const approve = { ...step('approve', 'approve'), ...aiFields };
  const report = { ...step('report', 'report'), ...aiFields };
  const result = normalized(definition([implement, reviewTo('implement'), approve, report], [reject('review', 'implement')]));
  assert.equal(result.nodes[0].implement?.reviewEach?.maxRework, 2);
  assert.equal(result.nodes[1].review?.maxRework, 2);
  for (const node of result.nodes.slice(2)) {
    for (const field of Object.keys(aiFields)) assert.equal(Object.hasOwn(node, field), false);
  }
});

test('preserves inclusive limit values for retry and rework', () => {
  const implement: StepNode = { ...step('implement', 'implement'), onFail: { mode: 'retry', times: 1 },
    implement: { mode: 'sequential', reviewEach: { ai: 'codex', maxRework: 0 } } };
  const review: StepNode = { ...reviewTo('implement'), onFail: { mode: 'retry', times: 5 },
    review: { reworkTo: 'implement', maxRework: 5 } };
  const def = definition([implement, review], [reject('review', 'implement')]);
  assert.deepEqual(normalized(def), def);
});

test('mainPath follows only next edges regardless of node or edge order', () => {
  const def = definition([step('implement', 'implement'), reviewTo('implement'), step('report', 'report')], [reject('review', 'implement')]);
  def.nodes.reverse();
  def.edges.reverse();
  assert.deepEqual(mainPath(def), ['implement', 'review', 'report']);
});

test('both presets validate as templates and supply only AI choices', () => {
  assert.deepEqual(PRESETS.map((preset) => preset.id), ['design-then-implement', 'sdd', 'flow']);
  const [design, sdd] = PRESETS;
  assert.deepEqual(mainPath(normalized(design)), ['chat', 'implement', 'review', 'report']);
  assert.deepEqual(mainPath(normalized(sdd)), ['chat', 'plan', 'approve', 'implement', 'final-review', 'report']);
  assert.deepEqual(design.nodes.map(({ kind, ai }) => [kind, ai]), [
    ['chat', 'claude'], ['implement', 'codex'], ['review', 'codex'], ['report', undefined],
  ]);
  assert.deepEqual(sdd.nodes.map(({ kind, ai }) => [kind, ai]), [
    ['chat', 'claude'], ['write', 'claude'], ['approve', undefined], ['implement', 'codex'],
    ['review', 'codex'], ['report', undefined],
  ]);
  assert.deepEqual(sdd.nodes.find((node) => node.id === 'plan')?.write, { plan: true });
  assert.deepEqual(sdd.nodes.find((node) => node.id === 'approve')?.approve, { reworkTo: 'plan' });
  assert.deepEqual(sdd.nodes.find((node) => node.id === 'implement')?.implement?.reviewEach, { ai: 'codex' });
  for (const preset of PRESETS) {
    assert.equal(preset.preset, true);
    assert.equal(preset.nodes.find((node) => node.kind === 'review')?.review?.reworkTo, 'implement');
    assert.ok(preset.nodes.every((node) => !Object.hasOwn(node, 'model') && !Object.hasOwn(node, 'effort')));
  }
});

test('FlowError carries a code and message as an Error', () => {
  const error = new FlowError('conflict', 'The flow is already running.');
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'conflict');
  assert.equal(error.message, 'The flow is already running.');
});

test('definition rejects node ids that differ only in case', () => {
  expectError(definition([step('Design', 'chat'), step('design', 'report')]), 'duplicate_id');
});
