import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadDefinitions, resolveDefinition } from '../src/flow/catalog.js';
import { FLOW_WARNING_KEY, newFlowId, prepareEntry, warningsFor, type EntryInput, type StoredEntry } from '../src/flow/def-store.js';
import { validateDefinition } from '../src/flow/definition.js';
import { FlowPolicy } from '../src/flow/policy.js';
import { PRESETS } from '../src/flow/presets.js';
import { roleLists, toStoredShape } from '../src/flow/roles.js';
import type { StepNode } from '../src/flow/types.js';
import { isSafeId } from '../src/shared/control-protocol.js';

const policy = new FlowPolicy({
  combos: [
    { ai: 'claude', model: 'claude-opus-4-6', effort: 'high' },
    { ai: 'codex', model: 'gpt-5.4', effort: 'medium' },
  ],
});

function presetInput(id: string): EntryInput {
  const { preset: _preset, ...rest } = structuredClone(PRESETS.find((def) => def.id === id)!);
  return { ...rest, id: 'flow-copy0001', name: `${rest.name} copy` };
}

function implementReview(): EntryInput {
  return {
    id: 'flow-ir000001', name: 'Implement and review',
    nodes: [
      { id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0, ai: 'codex' },
      { id: 'review', kind: 'review', label: 'Review', x: 240, y: 0, ai: 'codex', review: { reworkTo: 'implement' } },
      { id: 'approve', kind: 'approve', label: 'Approve', x: 480, y: 0 },
      { id: 'report', kind: 'report', label: 'Report', x: 720, y: 0 },
    ],
    edges: [
      { from: 'implement', to: 'review', kind: 'next' },
      { from: 'review', to: 'approve', kind: 'next' },
      { from: 'approve', to: 'report', kind: 'next' },
      { from: 'review', to: 'implement', kind: 'reject' },
    ],
  };
}

function prepared(input: EntryInput): StoredEntry {
  const result = prepareEntry(input);
  assert.ok(result.ok, JSON.stringify(!result.ok && result.errors));
  return result.entry;
}

function errorsOf(input: EntryInput): Array<{ code: string; nodeId?: string }> {
  const result = prepareEntry(input);
  assert.equal(result.ok, false);
  return result.ok ? [] : result.errors.map(({ code, nodeId }) => (nodeId === undefined ? { code } : { code, nodeId }));
}

function nodeOf(entry: StoredEntry | EntryInput, id: string): Record<string, unknown> {
  return (entry.nodes as Array<Record<string, unknown>>).find((node) => node.id === id)!;
}

function roundTrip(t: TestContext, entry: StoredEntry): ReturnType<typeof loadDefinitions> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-def-prepare-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'definitions.json');
  fs.writeFileSync(file, JSON.stringify([entry], null, 2));
  return loadDefinitions(file);
}

test('a cloned preset keeps only the entered fields and no policy default model or effort', (t) => {
  for (const presetId of ['design-then-implement', 'sdd']) {
    const input = presetInput(presetId);
    const entry = prepared(input);
    assert.deepEqual(Object.keys(entry), ['id', 'name', 'nodes', 'edges']);
    assert.equal('preset' in entry, false);
    for (const { roles } of roleLists({ ...entry, preset: false })) {
      for (const role of roles) assert.deepEqual(Object.keys(role), ['ai']);
    }
    assert.deepEqual(entry.nodes, (input.nodes as StepNode[]).map(toStoredShape));
    assert.deepEqual(entry.edges, input.edges);
    assert.deepEqual(warningsFor(entry, policy), {});

    const loaded = roundTrip(t, entry);
    assert.deepEqual(loaded.errors, []);
    const expected = validateDefinition({ ...entry, preset: false }, { mode: 'template' });
    assert.ok(expected.ok);
    assert.deepEqual(loaded.defs, [expected.def]);
  }
});

test('the entered maxRework is stored, not the normalized default', (t) => {
  const input = presetInput('sdd');
  const entry = prepared(input);
  assert.equal(entry.nodes.find(({ id }) => id === 'final-review')!.review!.maxRework, undefined);
  assert.equal(entry.nodes.find(({ id }) => id === 'implement')!.implement!.taskReview!.maxRework, undefined);

  const loaded = roundTrip(t, entry);
  assert.equal(loaded.defs[0].nodes.find(({ id }) => id === 'final-review')!.review!.maxRework, 2);

  (nodeOf(input, 'final-review').review as Record<string, unknown>).maxRework = 0;
  assert.equal(prepared(input).nodes.find(({ id }) => id === 'final-review')!.review!.maxRework, 0);
});

test('empty model, effort and instruction keys are removed, including on reviewEach', () => {
  const input = presetInput('sdd');
  Object.assign(nodeOf(input, 'chat'), { model: '', effort: '', instruction: '' });
  Object.assign(nodeOf(input, 'plan'), { model: 'claude-opus-4-6', instruction: 'Write it down.' });
  (nodeOf(input, 'implement').implement as { reviewEach: Record<string, unknown> }).reviewEach = { ai: 'codex', model: '', effort: '' };
  const entry = prepared(input);
  const chat = entry.nodes.find(({ id }) => id === 'chat')!;
  assert.equal('model' in chat || 'effort' in chat || 'instruction' in chat, false);
  assert.deepEqual(chat.roles, [{ ai: 'claude' }]);
  const plan = entry.nodes.find(({ id }) => id === 'plan')!;
  assert.deepEqual(plan.roles, [{ ai: 'claude', model: 'claude-opus-4-6' }]);
  assert.equal(plan.instruction, 'Write it down.');
  assert.deepEqual(entry.nodes.find(({ id }) => id === 'implement')!.implement!.taskReview, { reviewers: [[{ ai: 'codex' }]] });
});

test('a step phase must be a string', () => {
  const input = implementReview();
  nodeOf(input, 'implement').phase = 1;
  assert.deepEqual(errorsOf(input), [{ code: 'bad_value', nodeId: 'implement' }]);
});

test('phase trimming removes blank values and keeps the spaces inside a phase', () => {
  const input = implementReview();
  nodeOf(input, 'implement').phase = '\u00A0\u3000\u200B\u2060';
  nodeOf(input, 'review').phase = '\u2060\u00A0\u3000 검토 준비 \u200B';
  const entry = prepared(input);
  assert.equal(Object.hasOwn(nodeOf(entry, 'implement'), 'phase'), false);
  assert.equal(nodeOf(entry, 'review').phase, '검토 준비');
});

test('the review rework target comes from the reject edge, not from the sent reworkTo', () => {
  const input = implementReview();
  nodeOf(input, 'review').review = { reworkTo: 'report', maxRework: 3 };
  const entry = prepared(input);
  assert.deepEqual(entry.nodes.find(({ id }) => id === 'review')!.review, { reworkTo: 'implement', maxRework: 3 });

  delete nodeOf(input, 'review').review;
  assert.deepEqual(prepared(input).nodes.find(({ id }) => id === 'review')!.review, { reworkTo: 'implement' });
});

test('a review with a bad reject edge returns the template validator errors as they are', () => {
  const input = implementReview();
  (input.edges as Array<{ kind: string; to: string }>).find(({ kind }) => kind === 'reject')!.to = 'approve';
  const result = prepareEntry(input);
  assert.equal(result.ok, false);

  const expected = structuredClone(input) as unknown as StoredEntry;
  expected.nodes.find(({ id }) => id === 'review')!.review = { reworkTo: 'approve' };
  const validated = validateDefinition({ ...expected, preset: false }, { mode: 'template' });
  assert.equal(validated.ok, false);
  assert.deepEqual(result.ok ? [] : result.errors, validated.ok ? [] : validated.errors);
  assert.deepEqual(errorsOf(input), [{ code: 'bad_reject', nodeId: 'review' }]);
});

test('saving a review without a reject line drops its target', (t) => {
  const input = implementReview();
  input.edges = (input.edges as Array<{ kind: string }>).filter(({ kind }) => kind !== 'reject');
  nodeOf(input, 'review').review = { reworkTo: 'gone', maxRework: 3 };
  const kept = prepared(input);
  assert.deepEqual(nodeOf(kept, 'review').review, { maxRework: 3 });
  assert.deepEqual(roundTrip(t, kept).errors, []);

  nodeOf(input, 'review').review = { reworkTo: 'gone' };
  const emptied = prepared(input);
  assert.equal('review' in nodeOf(emptied, 'review'), false);
  assert.deepEqual(roundTrip(t, emptied).errors, []);
});

test('a review that sends only maxRework, or a malformed reworkTo, takes its target from the reject edge', (t) => {
  for (const review of [{ maxRework: 3 }, { maxRework: 3, reworkTo: 7 }]) {
    const input = implementReview();
    nodeOf(input, 'review').review = review;
    const entry = prepared(input);
    assert.deepEqual(entry.nodes.find(({ id }) => id === 'review')!.review, { maxRework: 3, reworkTo: 'implement' });
    assert.deepEqual(roundTrip(t, entry).errors, []);
  }

  const approve = implementReview();
  nodeOf(approve, 'approve').approve = { reworkTo: 7 };
  assert.equal('approve' in prepared(approve).nodes.find(({ id }) => id === 'approve')!, false);
});

test('a review whose review field is not an object still fails the shape check', () => {
  const input = implementReview();
  nodeOf(input, 'review').review = 'implement';
  assert.deepEqual(errorsOf(input), [{ code: 'bad_value', nodeId: 'review' }]);
});

test('the approval rework target follows the reject edge and is removed when there is none', (t) => {
  const input = implementReview();
  nodeOf(input, 'approve').approve = { reworkTo: 'review' };
  const withoutEdge = prepared(input);
  assert.equal('approve' in withoutEdge.nodes.find(({ id }) => id === 'approve')!, false);
  assert.deepEqual(roundTrip(t, withoutEdge).errors, []);

  (input.edges as unknown[]).push({ from: 'approve', to: 'implement', kind: 'reject' });
  const withEdge = prepared(input);
  assert.deepEqual(withEdge.nodes.find(({ id }) => id === 'approve')!.approve, { reworkTo: 'implement' });
  assert.deepEqual(roundTrip(t, withEdge).errors, []);
});

test('prepareEntry does not change its input', () => {
  const input = implementReview();
  nodeOf(input, 'review').review = { reworkTo: 'report' };
  Object.assign(nodeOf(input, 'implement'), { model: '' });
  const before = structuredClone(input);
  prepared(input);
  assert.deepEqual(input, before);
});

test('keys the editor does not know are kept as they are, so an older hand-written node can still be saved', () => {
  const input = implementReview();
  Object.assign(nodeOf(input, 'implement'), { note: 'kept' });
  nodeOf(input, 'implement').implement = { mode: 'sequential', reviewEach: { ai: 'codex', times: 1 } } as never;
  const result = prepareEntry(input);
  assert.equal(result.ok, true);
  const node = result.ok ? nodeOf(result.entry, 'implement') as unknown as Record<string, unknown> : {};
  assert.equal(node.note, 'kept');
  assert.deepEqual((node.implement as { taskReview: unknown }).taskReview, { times: 1, reviewers: [[{ ai: 'codex' }]] });
});

test('malformed nodes, edges, lists and names are rejected before graph checks', () => {
  const badNode = implementReview();
  nodeOf(badNode, 'review').kind = 'deploy';
  assert.deepEqual(errorsOf(badNode), [{ code: 'bad_value', nodeId: 'review' }]);

  const badEdge = implementReview();
  (badEdge.edges as unknown[]).push({ from: 'review', to: 'report', kind: 'loop' });
  assert.deepEqual(errorsOf(badEdge), [{ code: 'bad_value' }]);

  assert.deepEqual(errorsOf({ id: 'flow-x', name: ' ', nodes: 'x', edges: null }), [
    { code: 'missing_field' }, { code: 'bad_value' }, { code: 'bad_value' },
  ]);
  assert.deepEqual(errorsOf({ ...implementReview(), nodes: [42] }), [{ code: 'bad_value' }]);
});

test('graph errors from the template validator are returned as they are', () => {
  const input = implementReview();
  (input.edges as unknown[]).push({ from: 'report', to: 'implement', kind: 'next' });
  assert.ok(errorsOf(input).some(({ code }) => code === 'cycle'));
});

test('a combination outside the policy is only a warning and the entry is still prepared', (t) => {
  const input = implementReview();
  Object.assign(nodeOf(input, 'implement'), { model: 'gpt-unknown', effort: 'low' });
  const entry = prepared(input);
  assert.equal(entry.nodes.find(({ id }) => id === 'implement')!.roles![0].model, 'gpt-unknown');
  assert.deepEqual(roundTrip(t, entry).errors, []);

  const warnings = warningsFor(entry, policy);
  assert.deepEqual(Object.keys(warnings), ['implement']);
  assert.deepEqual(warnings.implement.map(({ code }) => code), ['combo_not_allowed']);

  const resolved = resolveDefinition({ ...entry, preset: false }, policy);
  assert.equal(resolved.ok, false);
  assert.deepEqual(warnings.implement.map(({ message }) => message), resolved.ok ? [] : resolved.reasons);
});

test('warnings group by node id and keep issues without a node under the flow key', () => {
  const entry = prepared(implementReview());
  const noCombos = new FlowPolicy({});
  const warnings = warningsFor(entry, noCombos);
  assert.deepEqual(Object.keys(warnings).sort(), ['implement', 'review']);
  assert.deepEqual(warnings.implement.map(({ code, nodeId }) => [code, nodeId]), [['combo_not_allowed', 'implement']]);
  assert.equal(FLOW_WARNING_KEY, '_flow');
});

test('newFlowId makes a safe flow- id that avoids taken ids ignoring case', () => {
  const id = newFlowId([]);
  assert.match(id, /^flow-[a-z0-9]{8}$/);
  assert.ok(isSafeId(id));

  const sequences = [new Uint8Array(8).fill(0), new Uint8Array(8).fill(1)];
  let call = 0;
  const random = (size: number): Uint8Array => {
    assert.equal(size, 8);
    return sequences[Math.min(call++, sequences.length - 1)];
  };
  assert.equal(newFlowId(['FLOW-AAAAAAAA'], random), 'flow-bbbbbbbb');
  assert.equal(call, 2);

  assert.throws(() => newFlowId(['flow-aaaaaaaa'], () => new Uint8Array(8)), /unique flow id/);
});

test('warnings keep node ids that are Object.prototype names as their own keys', () => {
  for (const nodeId of ['constructor', '__proto__', 'toString']) {
    const entry = prepared({
      id: 'flow-proto001', name: 'Proto',
      nodes: [{ id: nodeId, kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'claude', model: 'unlisted', effort: 'high' }],
      edges: [],
    });
    const warnings = warningsFor(entry, policy);
    assert.deepEqual(Object.keys(warnings), [nodeId]);
    assert.ok(Object.hasOwn(warnings, nodeId));
    assert.deepEqual(warnings[nodeId].map(({ code }) => code), ['combo_not_allowed']);
    assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(warnings))), [nodeId]);
  }
});

test('whitespace-only model, effort and instruction are kept as entered', () => {
  const input = implementReview();
  Object.assign(nodeOf(input, 'implement'), { model: ' ', effort: ' ', instruction: '  ' });
  const implement = prepared(input).nodes.find(({ id }) => id === 'implement')!;
  assert.deepEqual([implement.roles![0].model, implement.roles![0].effort, implement.instruction], [' ', ' ', '  ']);
});

test('a flow id the loader would reject fails as bad_value without a node id', () => {
  for (const id of ['bad/id', '', 'sdd', 'design-then-implement']) {
    assert.deepEqual(errorsOf({ ...implementReview(), id }), [{ code: 'bad_value' }], id);
  }
});

test('a preset id in other case is accepted like the loader accepts it', (t) => {
  for (const id of ['SDD', 'Design-Then-Implement']) {
    const entry = prepared({ ...implementReview(), id });
    const loaded = roundTrip(t, entry);
    assert.deepEqual(loaded.errors, []);
    assert.deepEqual(loaded.defs.map((def) => def.id), [id]);
  }
});

test('non-finite numbers inside arrays in unchecked fields are rejected on the node', (t) => {
  const input = implementReview();
  nodeOf(input, 'review').onFail = JSON.parse('{"mode":"ask","times":[1e400]}');
  assert.deepEqual(errorsOf(input), [{ code: 'bad_value', nodeId: 'review' }]);

  nodeOf(input, 'review').onFail = { mode: 'ask', times: [1] };
  const entry = prepared(input);
  assert.deepEqual(roundTrip(t, entry).defs[0].nodes.find(({ id }) => id === 'review')!.onFail, { mode: 'ask', times: [1] });
});

test('non-finite numbers that JSON would turn into null are rejected on the node', (t) => {
  const reviewOnChat = implementReview();
  nodeOf(reviewOnChat, 'implement').review = { reworkTo: 'x', maxRework: Infinity };
  assert.deepEqual(errorsOf(reviewOnChat), [{ code: 'bad_value', nodeId: 'implement' }]);

  const retry = implementReview();
  nodeOf(retry, 'review').onFail = { mode: 'retry', times: Number.NaN };
  assert.deepEqual(errorsOf(retry), [{ code: 'bad_value', nodeId: 'review' }]);

  const reviewEach = implementReview();
  nodeOf(reviewEach, 'implement').implement = { mode: 'sequential', reviewEach: { ai: 'codex', maxRework: -Infinity } };
  assert.deepEqual(errorsOf(reviewEach), [{ code: 'bad_value', nodeId: 'implement' }]);

  const finite = implementReview();
  nodeOf(finite, 'implement').review = { reworkTo: 'x', maxRework: 1 };
  assert.deepEqual(roundTrip(t, prepared(finite)).errors, []);
});

test('more reviewers, the target and aiStarts survive a save', (t) => {
  const input = implementReview();
  (input.nodes as StepNode[]).unshift({ id: 'design', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude', chat: { aiStarts: false } });
  (input.edges as unknown[]).push({ from: 'design', to: 'implement', kind: 'next' });
  nodeOf(input, 'review').review = { target: 'artifact', more: [[{ ai: 'claude', model: '' }], [{ ai: 'gemini' }]] };
  const entry = prepared(input);
  assert.deepEqual(nodeOf(entry, 'review').review, {
    reworkTo: 'implement', target: 'artifact', more: [[{ ai: 'claude' }], [{ ai: 'gemini' }]],
  });
  assert.deepEqual(nodeOf(entry, 'design').chat, { aiStarts: false });

  const { defs, errors } = roundTrip(t, entry);
  assert.deepEqual(errors, []);
  assert.deepEqual(defs[0].nodes.find(({ id }) => id === 'review')!.review, { ...nodeOf(entry, 'review').review as object, maxRework: 2 });
  assert.deepEqual(defs[0].nodes.find(({ id }) => id === 'design')!.chat, { aiStarts: false });
});

function refusedShape(t: TestContext, id: 'implement' | 'review', field: object): void {
  const input = implementReview();
  Object.assign(nodeOf(input, id), field);
  assert.deepEqual(errorsOf(input), [{ code: 'bad_value', nodeId: id }], JSON.stringify(field));
  const { defs, errors } = roundTrip(t, input as unknown as StoredEntry);
  assert.deepEqual([defs.length, errors], [0, ['Definition "flow-ir000001" has invalid fields.']], JSON.stringify(field));
}

test('a wrong target or aiStarts is refused', (t) => {
  refusedShape(t, 'review', { review: { reworkTo: 'implement', target: 'code' } });
  refusedShape(t, 'review', { review: { reworkTo: 'implement', target: null } });
  refusedShape(t, 'implement', { chat: { aiStarts: 'yes' } });
});

test('a malformed review or chat is refused before it is read', (t) => {
  for (const review of [null, { more: {} }, { more: [null] }, { more: [[null]] }]) refusedShape(t, 'review', { review });
  for (const chat of [[], null]) refusedShape(t, 'implement', { chat });
});
