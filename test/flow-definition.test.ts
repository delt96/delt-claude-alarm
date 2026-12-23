import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mainPath, reviewTargetOf, validateDefinition } from '../src/flow/definition.js';
import type { DefErrorCode } from '../src/flow/definition.js';
import { isStoredNode } from '../src/flow/catalog.js';
import { FlowError } from '../src/flow/errors.js';
import { PRESETS } from '../src/flow/presets.js';
import { toStoredShape } from '../src/flow/roles.js';
import type { Edge, FlowDefinition, ImplementSetup, StepNode } from '../src/flow/types.js';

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

test('rejects a review that targets an earlier report', () => {
  const def = definition([step('implement', 'implement'), step('report', 'report'), reviewTo('report')], [reject('review', 'report')]);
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

test('a review may follow a chat or a plan and may go back to it', () => {
  for (const kind of ['chat', 'write'] as const) {
    const def = definition([step('work', kind), reviewTo('work')], [reject('review', 'work')]);
    assert.equal(validateDefinition(def, template).ok, true);
  }
});

test('a review without a step to go back to is accepted', () => {
  const def = definition([step('chat', 'chat'), step('review', 'review')]);
  assert.equal(validateDefinition(def, template).ok, true);
});

test('a blank reworkTo is still a missing target', () => {
  expectError(definition([step('chat', 'chat'), reviewTo('  ')]), 'missing_field');
});

test('what a review looks at decides what must come before it', () => {
  const looking = (target: 'artifact' | 'diff'): StepNode => ({ ...step('review', 'review'), review: { target } });
  expectError(definition([step('review', 'review'), step('chat', 'chat')]), 'review_without_work');
  expectError(definition([looking('artifact'), step('chat', 'chat')]), 'review_without_work');
  expectError(definition([step('report', 'report'), step('review', 'review')]), 'review_without_work');
  expectError(definition([step('chat', 'chat'), looking('diff')]), 'review_without_implement');
  normalized(definition([step('chat', 'chat'), looking('artifact')]));
  normalized(definition([step('implement', 'implement'), looking('artifact')]));
});

test('a review without a target reads the changes only after an implementation', () => {
  const early = definition([step('chat', 'chat'), step('review', 'review'), step('implement', 'implement')]);
  assert.equal(reviewTargetOf(early, early.nodes[1]), 'artifact');
  const late = definition([step('chat', 'chat'), step('implement', 'implement'), step('write', 'write'), step('review', 'review')]);
  assert.equal(reviewTargetOf(late, late.nodes[3]), 'diff');
  assert.equal(reviewTargetOf(late, { ...late.nodes[3], review: { target: 'artifact' } }), 'artifact');
  assert.equal(reviewTargetOf(early, { ...early.nodes[1], review: { target: 'diff' } }), 'diff');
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
    // Task review allows 0 to 10, so its out-of-range example is 11 where the review node's is 6.
    const eachMax = maxRework === 6 ? 11 : maxRework;
    const withReviewEach: StepNode = { ...implement, implement: { mode: 'sequential', reviewEach: { ai: 'codex', maxRework: eachMax } } };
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
  assert.equal(result.nodes[0].implement?.taskReview?.maxRework, 2);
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
  assert.deepEqual(normalized(def), { ...def, nodes: def.nodes.map(toStoredShape) });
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

function implementWith(implement: ImplementSetup, extra: Partial<StepNode> = {}): StepNode {
  return { ...step('implement', 'implement'), implement, ...extra };
}

function messagesOf(def: FlowDefinition, opts: Parameters<typeof validateDefinition>[1] = template): string[] {
  const result = validateDefinition(def, opts);
  return result.ok ? [] : result.errors.map(({ message }) => message);
}

test('legacy ai fields and reviewEach come out as roles and taskReview', () => {
  const implement = implementWith({ mode: 'sequential', reviewEach: { ai: 'claude', model: 'r', maxRework: 3 } }, { model: 'm', effort: 'high' });
  const approve: StepNode = { ...step('approve', 'approve'), roles: [{ ai: 'claude' }] };
  const result = normalized(definition([step('chat', 'chat'), implement, approve]));
  assert.deepEqual(result.nodes[0], { id: 'chat', kind: 'chat', label: 'chat', x: 0, y: 0, roles: [{ ai: 'codex' }] });
  assert.deepEqual(result.nodes[1].roles, [{ ai: 'codex', model: 'm', effort: 'high' }]);
  assert.deepEqual(result.nodes[1].implement, { mode: 'sequential', taskReview: { reviewers: [[{ ai: 'claude', model: 'r' }]], maxRework: 3 } });
  for (const node of result.nodes) {
    for (const key of ['ai', 'model', 'effort']) assert.equal(Object.hasOwn(node, key), false, key);
    assert.equal(Object.hasOwn(node.implement ?? {}, 'reviewEach'), false);
  }
  assert.equal(Object.hasOwn(result.nodes[2], 'roles'), false);
});

test('every role list is checked for size and combos', () => {
  const chat = (roles: StepNode['roles']): StepNode => ({ ...step('chat', 'chat'), ai: undefined, roles });
  expectMessage(definition([chat([])]), 'bad_value', 'roles must have 1 to 5 entries.');
  expectMessage(definition([chat(Array.from({ length: 6 }, () => ({ ai: 'codex' as const })))]), 'bad_value', 'roles must have 1 to 5 entries.');
  expectMessage(definition([chat(undefined)]), 'missing_field', 'roles is required.');
  expectMessage(definition([chat([{ ai: 'codex' }, { ai: 'nobody' as never }])]), 'bad_value', 'roles[1].ai is invalid.');
  normalized(definition([chat([{ ai: 'codex' }, { ai: 'claude' }, { ai: 'gemini' }])]));

  const tiers = (roles: Record<string, NonNullable<StepNode['roles']>>) => implementWith({
    mode: 'sequential', tiers: { order: ['하', '상'], rules: [], rest: '하', roles },
  }, { ai: undefined, roles: [{ ai: 'codex', model: 'ok', effort: 'high' }] });
  expectMessage(definition([tiers({ 상: [] })]), 'bad_value', 'implement.tiers.roles.상 must have 1 to 5 entries.');

  const comboAllowed = (ai: string, model: string, effort: string) => ai === 'codex' && model === 'ok' && effort === 'high';
  const opts = { ...runnable, comboAllowed };
  const bad = definition([tiers({ 상: [{ ai: 'codex', model: 'ok', effort: 'high' }, { ai: 'codex', model: 'bad', effort: 'high' }] })]);
  const result = validateDefinition(bad, opts);
  assert.equal(result.ok, false);
  assert.deepEqual(result.ok ? [] : result.errors, [{
    code: 'combo_not_allowed', nodeId: 'implement',
    message: 'implement.tiers.roles.상[1].combination is not allowed (codex, bad, high).',
  }]);
  assert.deepEqual(messagesOf(definition([tiers({ 상: [{ ai: 'codex' }] })]), opts), [
    'implement.tiers.roles.상[0].model is required.', 'implement.tiers.roles.상[0].effort is required.',
  ]);
});

test('loop mode needs a loop setup and refuses task settings', () => {
  const loop = (implement: Partial<ImplementSetup>) => definition([implementWith({ mode: 'loop', ...implement })]);
  const goal = { from: 'artifact' } as const;
  expectMessage(loop({}), 'missing_field', 'implement.loop is required for loop mode.');
  expectMessage(loop({ loop: { goal } }), 'bad_value', 'implement.loop needs a command or a judge.');
  expectMessage(loop({ loop: { goal, command: ' ' } }), 'bad_value', 'implement.loop needs a command or a judge.');
  for (const maxRounds of [0, 21, 1.5]) {
    expectMessage(loop({ loop: { goal, command: 'npm test', maxRounds } }), 'bad_value', 'implement.loop.maxRounds must be an integer from 1 to 20.');
  }
  expectMessage(loop({ loop: { goal: { text: ' \u200B' }, command: 'npm test' } }), 'bad_value', 'implement.loop.goal.text is empty.');
  const settings: Partial<ImplementSetup> = {
    maxParallel: 3,
    taskReview: { reviewers: [] },
    tiers: { order: ['상'], rules: [], rest: '상', roles: {} },
    fixAll: [{ ai: 'codex' }],
    helpers: [],
  };
  for (const [key, value] of Object.entries(settings)) {
    expectMessage(loop({ loop: { goal, command: 'npm test' }, [key]: value }), 'bad_value', `implement.${key} is not for loop mode.`);
  }
  const ok = normalized(loop({ loop: { goal, judge: [{ ai: 'claude' }] } }));
  assert.deepEqual(ok.nodes[0].implement, { mode: 'loop', loop: { goal, judge: [{ ai: 'claude' }], maxRounds: 5 } });
  assert.equal(normalized(loop({ loop: { goal: { text: 'tests pass' }, command: 'npm test', maxRounds: 20 } })).nodes[0].implement?.loop?.maxRounds, 20);
  expectMessage(definition([implementWith({ mode: 'sequential', loop: { goal, command: 'npm test' } })]), 'bad_value', 'implement.loop is only for loop mode.');
});

test('tier names must be known and conditions well formed', () => {
  const tiers = (setup: Partial<NonNullable<ImplementSetup['tiers']>>) => definition([implementWith({
    mode: 'sequential',
    tiers: {
      order: ['하', '상'],
      rules: [{ tier: '상', when: [[{ kind: 'mark', word: '종류: 화면' }], [{ kind: 'files', op: 'gte', value: 5 }, { kind: 'deps', op: 'eq', value: 0 }]] }],
      rest: '하',
      roles: { 상: [{ ai: 'claude' }] },
      ...setup,
    },
  })]);
  normalized(tiers({}));
  for (const order of [[], ['a', 'b', 'c', 'd', 'e', 'f'], ['상', '상'], [' '], ['\u200B'], ['상,하'], ['상，하']]) {
    expectMessage(tiers({ order, rest: order[0] ?? '하', rules: [], roles: {} }), 'bad_value', 'implement.tiers.order must have 1 to 5 distinct names.');
  }
  expectMessage(tiers({ rest: '중' }), 'bad_value', 'implement.tiers names an unknown tier: 중.');
  expectMessage(tiers({ rules: [{ tier: '중', when: [[{ kind: 'files', op: 'lte', value: 1 }]] }] }), 'bad_value', 'implement.tiers names an unknown tier: 중.');
  expectMessage(tiers({ roles: { 중: [{ ai: 'claude' }] } }), 'bad_value', 'implement.tiers names an unknown tier: 중.');
  for (const when of [[], [[]], [[{ kind: 'files', op: 'gte', value: 1 }], []]] as const) {
    expectMessage(tiers({ rules: [{ tier: '상', when: when as never }] }), 'bad_value', 'implement.tiers.rules[0].when is empty.');
  }
  const conditions = [
    { kind: 'mark', word: '종류: ' }, { kind: 'mark', word: '\u200B' }, { kind: 'mark', word: '화면，보안' }, { kind: 'mark', word: '화면,보안' },
    { kind: 'files', op: 'gte', value: 1000 }, { kind: 'deps', op: 'lte', value: -1 }, { kind: 'files', op: 'eq', value: 1.5 },
    { kind: 'files', op: 'gt', value: 1 }, { kind: 'size', op: 'gte', value: 1 },
  ];
  for (const condition of conditions) {
    expectMessage(tiers({ rules: [{ tier: '상', when: [[condition as never]] }] }), 'bad_value', 'implement.tiers.rules[0] has a bad condition.');
  }
  normalized(tiers({ rules: [{ tier: '상', when: [[{ kind: 'files', op: 'eq', value: 999 }, { kind: 'deps', op: 'gte', value: 0 }]] }] }));
});

test('fixRounds must end at maxRework', () => {
  const review = (taskReview: NonNullable<ImplementSetup['taskReview']>) => definition([implementWith({ mode: 'sequential', taskReview })]);
  const reviewers = [[{ ai: 'claude' as const }]];
  normalized(review({ reviewers, maxRework: 3, fixRounds: [{ upTo: 1, by: 'same' }, { upTo: 3, by: [{ ai: 'codex' }] }] }));
  assert.deepEqual(normalized(review({ reviewers, fixRounds: [{ upTo: 2, by: 'tierUp' }] })).nodes[0].implement?.taskReview,
    { reviewers, maxRework: 2, fixRounds: [{ upTo: 2, by: 'tierUp' }] });
  normalized(review({ reviewers, maxRework: 0, fixRounds: [] }));
  normalized(review({ reviewers, maxRework: 0 }));
  normalized(review({ reviewers, maxRework: 2 }));
  expectMessage(review({ reviewers, maxRework: 2, fixRounds: [] }), 'bad_value', 'implement.taskReview.fixRounds must end at maxRework.');
  expectMessage(review({ reviewers, fixRounds: [] }), 'bad_value', 'implement.taskReview.fixRounds must end at maxRework.');
  normalized(review({ reviewers: [], maxRework: 10 }));
  for (const fixRounds of [[{ upTo: 1, by: 'same' }, { upTo: 2, by: 'same' }], [{ upTo: 3, by: 'same' }, { upTo: 3, by: 'same' }],
    [{ upTo: 0, by: 'same' }, { upTo: 3, by: 'same' }], [{ upTo: 1.5, by: 'same' }, { upTo: 3, by: 'same' }], [{ upTo: 4, by: 'same' }]] as const) {
    expectMessage(review({ reviewers, maxRework: 3, fixRounds: fixRounds as never }), 'bad_value', 'implement.taskReview.fixRounds must end at maxRework.');
  }
  expectMessage(review({ reviewers, maxRework: 0, fixRounds: [{ upTo: 1, by: 'same' }] }), 'bad_value', 'implement.taskReview.fixRounds must end at maxRework.');
  for (const maxRework of [11, -1, 0.5]) {
    expectMessage(review({ reviewers, maxRework }), 'bad_value', 'implement.taskReview.maxRework must be an integer from 0 to 10.');
  }
  expectMessage(review({ reviewers: Array.from({ length: 5 }, () => [{ ai: 'claude' as const }]) }), 'bad_value',
    'implement.taskReview.reviewers must have at most 4 reviewers.');
  expectMessage(review({ reviewers: [[{ ai: 'claude' }], []] }), 'bad_value', 'implement.taskReview.reviewers[1] must have 1 to 5 entries.');
  expectMessage(review({ reviewers, recheck: [] }), 'bad_value', 'implement.taskReview.recheck must have 1 to 5 entries.');
});

test('askable names are checked', () => {
  const ask = (implement: Partial<ImplementSetup>) => definition([implementWith({ mode: 'sequential', ...implement })]);
  const entry = (name: string) => ({ name, roles: [{ ai: 'claude' as const }], about: 'security' });
  assert.equal(normalized(ask({ askable: [entry('sec-1')] })).nodes[0].implement?.askLimit, 3);
  assert.equal(normalized(ask({ askable: [entry('a'), entry('b')], askLimit: 10 })).nodes[0].implement?.askLimit, 10);
  for (const name of ['Bad', 'conductor', 'a b', '', 'x'.repeat(33)]) {
    expectMessage(ask({ askable: [entry(name)] }), 'bad_value', `implement.askable has a bad or duplicate name: ${name}.`);
  }
  expectMessage(ask({ askable: [entry('same'), entry('same')] }), 'bad_value', 'implement.askable has a bad or duplicate name: same.');
  expectMessage(ask({ askable: [{ ...entry('a'), about: ' ' }] }), 'bad_value', 'implement.askable[0].about is empty.');
  expectMessage(ask({ askable: Array.from({ length: 11 }, (_, i) => entry(`a${i}`)) }), 'bad_value', 'implement.askable must have at most 10 entries.');
  for (const askLimit of [0, 11, 2.5]) {
    expectMessage(ask({ askable: [entry('a')], askLimit }), 'bad_value', 'implement.askLimit must be an integer from 1 to 10.');
  }

  const helper = { when: [[{ kind: 'mark' as const, word: '보안' }]], roles: [{ ai: 'claude' as const }], task: 'check security' };
  normalized(ask({ helpers: [helper] }));
  expectMessage(ask({ helpers: [{ ...helper, task: '\u2060' }] }), 'bad_value', 'implement.helpers[0].task is empty.');
  expectMessage(ask({ helpers: [{ ...helper, when: [] }] }), 'bad_value', 'implement.helpers[0].when is empty.');
  expectMessage(ask({ helpers: [{ ...helper, when: [[{ kind: 'mark', word: '종류:' }]] }] }), 'bad_value', 'implement.helpers[0] has a bad condition.');
  expectMessage(ask({ helpers: Array.from({ length: 11 }, () => helper) }), 'bad_value', 'implement.helpers must have at most 10 rules.');
});

test('a conductor is checked and gets autoProceed true', () => {
  const base = definition([step('chat', 'chat')]);
  assert.deepEqual(normalized({ ...base, conductor: { roles: [{ ai: 'claude' }] } }).conductor, { roles: [{ ai: 'claude' }], autoProceed: true });
  assert.deepEqual(normalized({ ...base, conductor: { roles: [{ ai: 'claude' }], autoProceed: false } }).conductor,
    { roles: [{ ai: 'claude' }], autoProceed: false });
  assert.equal(Object.hasOwn(normalized(base), 'conductor'), false);

  const empty = validateDefinition({ ...base, conductor: { roles: [] } }, template);
  assert.deepEqual(empty.ok ? [] : empty.errors, [{ code: 'bad_value', message: 'conductor.roles must have 1 to 5 entries.' }]);
  const proceed = validateDefinition({ ...base, conductor: { roles: [{ ai: 'claude' }], autoProceed: 'yes' as never } }, template);
  assert.deepEqual(proceed.ok ? [] : proceed.errors.map(({ code, nodeId }) => [code, nodeId]), [['bad_value', undefined]]);
  const unset = validateDefinition({ ...base, nodes: [{ ...step('chat', 'chat'), model: 'ok', effort: 'high' }], conductor: { roles: [{ ai: 'claude', model: 'm' }] } }, runnable);
  assert.deepEqual(unset.ok ? [] : unset.errors.filter(({ nodeId }) => nodeId === undefined),
    [{ code: 'missing_field', message: 'conductor.roles[0].effort is required.' }]);
});

test('taskReview with reviewEach and loop with reviewEach are refused before conversion', () => {
  const reviewEach = { ai: 'codex' as const };
  assert.deepEqual(messagesOf(definition([implementWith({ mode: 'sequential', reviewEach, taskReview: { reviewers: [[{ ai: 'claude' }]] } })])),
    ['implement.reviewEach cannot be used with taskReview.']);
  assert.deepEqual(messagesOf(definition([implementWith({ mode: 'loop', reviewEach, loop: { goal: { from: 'artifact' }, command: 'npm test' } })])),
    ['implement.reviewEach is not for loop mode.']);
});

test('null nested settings fail the shape check', () => {
  const base = { id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0, roles: [{ ai: 'codex', model: 'm', effort: 'high' }] };
  const full = {
    mode: 'parallel', maxParallel: 3,
    taskReview: { reviewers: [[{ ai: 'claude' }]], maxRework: 3, fixRounds: [{ upTo: 1, by: 'same' }, { upTo: 2, by: 'tierUp' }, { upTo: 3, by: [{ ai: 'codex' }] }], recheck: [{ ai: 'codex' }] },
    tiers: { order: ['하', '상'], rules: [{ tier: '상', when: [[{ kind: 'mark', word: '화면' }, { kind: 'files', op: 'gte', value: 3 }]] }], rest: '하', roles: { 상: [{ ai: 'claude' }] } },
    fixAll: [{ ai: 'claude' }],
    helpers: [{ when: [[{ kind: 'deps', op: 'eq', value: 0 }]], roles: [{ ai: 'gemini' }], task: 'look' }],
    askable: [{ name: 'sec', roles: [{ ai: 'claude' }], about: 'security' }],
    askLimit: 3,
  };
  assert.equal(isStoredNode({ ...base, implement: full }), true);
  assert.equal(isStoredNode({ ...base, implement: { mode: 'loop', loop: { goal: { text: 'x' }, command: 'npm test', judge: [{ ai: 'claude' }], maxRounds: 5 } } }), true);
  assert.equal(isStoredNode({ ...base, implement: { mode: 'loop', loop: { goal: { from: 'artifact' } } } }), true);
  for (const key of ['taskReview', 'tiers', 'fixAll', 'helpers', 'askable', 'loop']) {
    assert.equal(isStoredNode({ ...base, implement: { ...full, [key]: null } }), false, key);
  }
  for (const roles of [null, 'x', [null], [{ ai: 1 }], [{ ai: 'codex', model: 2 }], [{ ai: 'codex', effort: null }]]) {
    assert.equal(isStoredNode({ ...base, roles }), false, JSON.stringify(roles));
  }
  const bad: Array<[string, unknown]> = [
    ['taskReview', { reviewers: [{ ai: 'claude' }] }],
    ['taskReview', { reviewers: [], fixRounds: [{ upTo: 1, by: 'other' }] }],
    ['taskReview', { reviewers: [], maxRework: '2' }],
    ['tiers', { order: '상', rules: [], rest: '상', roles: {} }],
    ['tiers', { order: ['상'], rules: [{ tier: '상', when: [{ kind: 'mark', word: 'x' }] }], rest: '상', roles: {} }],
    ['tiers', { order: ['상'], rules: [], rest: '상', roles: { 상: null } }],
    ['helpers', [{ when: [], roles: [{ ai: 'claude' }] }]],
    ['askable', [{ name: 'a', roles: [{ ai: 'claude' }] }]],
    ['askLimit', '3'],
    ['loop', { goal: null, command: 'x' }],
    ['loop', { goal: { text: 1 }, command: 'x' }],
    ['loop', { goal: { from: 'artifact' }, command: 1 }],
  ];
  for (const [key, value] of bad) {
    assert.equal(isStoredNode({ ...base, implement: { ...full, [key]: value } }), false, `${key} ${JSON.stringify(value)}`);
  }
});
