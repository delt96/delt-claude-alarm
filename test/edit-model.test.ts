import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { prepareEntry, warningsFor, type EntryInput } from '../src/flow/def-store.js';
import { FlowPolicy } from '../src/flow/policy.js';
import { PRESETS } from '../src/flow/presets.js';
import { nameKey } from '../src/flow/text.js';
import {
  nextNodeId, newNode, lanesOf, insertStep, moveStep, shiftStep, removeStep, splitLane, renameLane, withLineRework,
  reworkTargets, setRework, reworkProblem, reworkNote, editSnapshot, isDirty, nodeErrorMap, issueRows,
  reservedNodes, toEditShape, startEdit, editSaveBody, applyConductor, editSelection, flowListRows, newFlowSource,
  nameProblem, reopenPlan, leaveCheck,
  // @ts-expect-error plain browser module without types
} from '../src/dashboard/js/edit-model.js';
// @ts-expect-error plain browser module without types
import { setLanguageSetting } from '../src/dashboard/js/i18n.js';
// @ts-expect-error plain browser module without types
import { STRINGS } from '../src/dashboard/js/strings.js';

const DEFINITION_TS = fs.readFileSync(new URL('../src/flow/definition.ts', import.meta.url), 'utf8');

beforeEach(() => setLanguageSetting('ko'));

// What the hub gets and stores: plain data without empty keys.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

function chain(...steps: [id: string, phase?: string][]) {
  return {
    id: 'test-flow', name: 'Test flow', preset: false,
    nodes: steps.map(([id, phase], i) => ({
      id, phase, kind: 'chat', label: id, x: i * 240, y: 0, roles: [{ ai: 'claude' }],
    })),
    edges: steps.slice(1).map(([to], i) => ({ from: steps[i][0], to, kind: 'next' })),
  };
}

function reviewChain() {
  const def = chain(['chat'], ['implement'], ['review'], ['report']);
  def.nodes[1].kind = 'implement';
  def.nodes[2].kind = 'review';
  def.nodes[3].kind = 'report';
  def.nodes[3].roles = [];
  def.edges.push({ from: 'review', to: 'implement', kind: 'reject' });
  return def;
}

function sddInput(): EntryInput {
  const { preset: _preset, ...rest } = structuredClone(PRESETS.find((p) => p.id === 'sdd')!);
  return { ...rest, id: 'flow-copy0001', name: 'SDD 복사본' };
}

// The hub's 400 body carries prepareEntry's errors as is; feed the same shape the screen gets.
function refused(input: EntryInput) {
  const result = prepareEntry(input);
  assert.equal(result.ok, false, 'the hub must refuse this definition');
  return plain((result as { errors: unknown[] }).errors);
}

function myFlow() {
  return { ...builtIn(), id: 'mine', name: '내 흐름' };
}

function builtIn() {
  return structuredClone(PRESETS.find((p) => p.id === 'sdd')!);
}

const flowDefs = () => ({ hash: 'h1', presets: [builtIn()], defs: [myFlow()], problems: [], allowFullAccess: true });

test('steps next to each other with the same phase share a row', () => {
  const def = chain(['a', '설계'], ['b', '설계'], ['c', '구현'], ['d', '설계']);
  assert.deepEqual(plain(lanesOf(def)), [
    { name: '설계', ids: ['a', 'b'] }, { name: '구현', ids: ['c'] }, { name: '설계', ids: ['d'] }]);
  assert.deepEqual(plain(lanesOf(PRESETS[0])), [{ name: '', ids: ['chat', 'implement', 'review', 'report'] }]);
  assert.deepEqual(plain(lanesOf(chain(['a'], ['b', '\u00a0\u200b'], ['c', '']))), [{ name: '', ids: ['a', 'b', 'c'] }]);
});

test('flow list rows put the unsaved flow first, then own flows, then built-ins', () => {
  const defs = flowDefs();
  const edit = startEdit(myFlow(), { name: '초안', origin: 'new', hash: defs.hash });
  assert.deepEqual(plain(flowListRows(defs, edit)), [
    { id: null, name: '초안', preset: false, steps: myFlow().nodes.length, selected: true, dirty: true },
    { id: 'mine', name: '내 흐름', preset: false, steps: myFlow().nodes.length, selected: false, dirty: false },
    { id: 'sdd', name: 'SDD', preset: true, steps: builtIn().nodes.length, selected: false, dirty: false },
  ]);
});

test('moving a step rebuilds the next lines and takes the row it lands in', () => {
  const edit = chain(['a', '설계'], ['b', '설계'], ['c', '구현']);
  const moved = plain(moveStep(edit, 'a', { endOf: 1 }));
  assert.deepEqual(moved.nodes.map((n: any) => [n.id, n.phase]), [['b', '설계'], ['c', '구현'], ['a', '구현']]);
  assert.deepEqual(moved.edges, [{ from: 'b', to: 'c', kind: 'next' }, { from: 'c', to: 'a', kind: 'next' }]);
  assert.deepEqual(plain(edit.nodes.map((n: any) => n.id)), ['a', 'b', 'c']);
  const single = moveStep(chain(['a', '설계'], ['b', '구현']), 'a', { endOf: 1 });
  assert.deepEqual(plain(lanesOf(single)), [{ name: '구현', ids: ['b', 'a'] }]);
});

test('an old flow opens clean and keeps its meaning when saved', () => {
  const def = reviewChain();
  const source = def.nodes.map((node, i) => ({
    ...node, x: 177 - i * 71, y: i * 52, instruction: node.id + ' instructions',
    ...(node.kind === 'review' && { review: { reworkTo: 'implement', maxRework: 2 } }),
  }));
  const edit = startEdit({ ...def, nodes: [...source].reverse() }, { id: def.id, name: def.name });
  assert.equal(isDirty(edit), false);
  assert.deepEqual(plain(edit.nodes.map((n: any) => n.x)), source.map((n) => n.x));
  const body = editSaveBody(edit);
  assert.deepEqual(plain(body.nodes.map((n: any) => [n.x, n.y])), [[0, 0], [240, 0], [480, 0], [720, 0]]);
  const saved = prepareEntry({ ...body, id: def.id });
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual(saved.entry.nodes.map(({ id, roles, instruction, review }) => ({ id, roles, instruction, review })),
    source.map(({ id, roles, instruction, review }) => ({ id, roles, instruction, review })));
  assert.deepEqual(saved.entry.edges, def.edges);
  Object.assign(edit, moveStep(edit, 'implement', { before: 'report' }));
  assert.equal(isDirty(edit), true);
  Object.assign(edit, moveStep(edit, 'implement', { before: 'review' }));
  assert.equal(isDirty(edit), false);
});

test('a rework target moved behind its review stays and is explained', () => {
  const def = reviewChain();
  const moved = { ...def, ...moveStep(def, 'implement', { before: 'report' }) };
  assert.deepEqual(plain(moved.edges.at(-1)), { from: 'review', to: 'implement', kind: 'reject' });
  assert.equal(reworkProblem(moved, moved.nodes[1]), '되돌릴 단계가 이 단계보다 뒤에 있습니다');
  const saved = prepareEntry(moved);
  assert.equal(saved.ok, false);
  assert.ok(!saved.ok && saved.errors.some((e) => e.code === 'bad_reject' && e.nodeId === 'review'));
  const restored = moveStep(moved, 'implement', { before: 'review' });
  assert.equal(reworkProblem(restored, restored.nodes[2]), '');
});

test('removing the step a review goes back to keeps asking until one is picked', () => {
  const source = reviewChain();
  const edit = startEdit(source, { id: source.id, name: source.name });
  const problem = () => reworkProblem(edit, edit.nodes.find((n: any) => n.kind === 'review'));
  const save = () => prepareEntry({ ...plain(editSaveBody(edit)), id: source.id });
  const codes = (result: ReturnType<typeof save>) => (result.ok ? [] : result.errors.map((e) => e.code));

  Object.assign(edit, removeStep(edit, 'implement'));
  assert.deepEqual(plain(edit.edges.at(-1)), { from: 'review', to: 'implement', kind: 'reject' });
  assert.equal(problem(), '되돌릴 단계를 고르세요');
  assert.deepEqual(codes(save()), ['unknown_endpoint']);

  const again = newNode('implement', reservedNodes(edit), {});
  assert.equal(again.id, 'implement-2', 'a new step must not be picked up by the broken line');
  Object.assign(edit, insertStep(edit, again, 'chat'));
  assert.equal(problem(), '되돌릴 단계를 고르세요');
  Object.assign(edit, moveStep(edit, 'review', { before: 'report' }));
  assert.equal(problem(), '되돌릴 단계를 고르세요', 'moving steps keeps the broken line');
  assert.deepEqual(codes(save()), ['unknown_endpoint']);

  const picked = { ...edit, edges: setRework(edit.edges, 'review', again.id) };
  assert.equal(reworkProblem(picked, edit.nodes.find((n: any) => n.kind === 'review')), '');
  edit.edges = setRework(edit.edges, 'review', null);
  assert.equal(problem(), '');
  const saved = save();
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.equal(saved.entry.nodes.find((n) => n.id === 'review')!.review?.reworkTo, undefined);

  const checked = chain(['chat'], ['write'], ['approve']);
  checked.nodes[1].kind = 'write';
  checked.nodes[2].kind = 'approve';
  checked.edges.push({ from: 'approve', to: 'chat', kind: 'reject' });
  assert.equal(removeStep(checked, 'chat').edges.some((e: any) => e.kind === 'reject'), false, 'a person check falls back to the work before it');
});

test('a flow keeps at least one step', () => {
  const only = chain(['last']);
  assert.deepEqual(plain(removeStep(only, 'last')), { nodes: plain(only.nodes), edges: only.edges });
});

test('a person check with nothing to go back to asks for a step before the save', () => {
  const ask = '되돌릴 단계를 고르세요';
  const problemOf = (def: any) => reworkProblem(def, def.nodes.find((n: any) => n.kind === 'approve'));
  const chatOnly = chain(['chat'], ['approve']);
  chatOnly.nodes[1].kind = 'approve';
  chatOnly.nodes[1].roles = [];
  assert.equal(problemOf(chatOnly), ask);
  const chosen = { ...chatOnly, edges: setRework(chatOnly.edges, 'approve', 'chat') };
  assert.equal(problemOf(chosen), '');
  const saved = prepareEntry(chosen);
  assert.ok(saved.ok, JSON.stringify(saved));

  for (const kind of ['write', 'implement']) {
    const work = { ...chatOnly, ...insertStep(chatOnly, newNode(kind, chatOnly.nodes, {}), 'chat') };
    assert.equal(problemOf(work), '');
    assert.equal(problemOf(moveStep(work, 'approve', { before: kind })), ask);
    assert.equal(problemOf(removeStep(work, kind)), ask);
  }
});

test('shifting past the end of a row changes only the row', () => {
  const def = chain(['a', '설계'], ['b', '설계'], ['c', '구현']);
  assert.deepEqual(plain(lanesOf(shiftStep(def, 'b', 1))), [
    { name: '설계', ids: ['a'] }, { name: '구현', ids: ['b', 'c'] },
  ]);
  assert.deepEqual(plain(lanesOf(shiftStep(def, 'b', -1)))[0].ids, ['b', 'a']);
  assert.deepEqual(plain(lanesOf(shiftStep(def, 'a', -1))), plain(lanesOf(def)));
});

test('a row cannot take the name of the row next to it', () => {
  const def = chain(['a', '설계'], ['b', '설계'], ['c', '구현']);
  assert.deepEqual(plain(renameLane(def, 0, '\u200b 구현\u00a0')), { error: '바로 옆 큰 단계와 이름이 같습니다' });
  assert.deepEqual(renameLane(def, 0, '\u2060 계획 ').nodes.map((n: any) => n.phase).join(','), '계획,계획,구현');
  assert.equal(def.nodes[0].phase, '설계');
});

test('splitting a row names the rest with the first free number', () => {
  const def = chain(['a', '큰 단계 1'], ['b', '설계'], ['c', '설계'], ['d', '설계'], ['e', '큰 단계 3']);
  assert.deepEqual(plain(lanesOf(splitLane(def, 'c'))), [
    { name: '큰 단계 1', ids: ['a'] }, { name: '설계', ids: ['b'] },
    { name: '큰 단계 2', ids: ['c', 'd'] }, { name: '큰 단계 3', ids: ['e'] },
  ]);
});

test('a new review fits what comes before it', () => {
  const cases: [kinds: string[], target: string, back: string | undefined][] = [
    [['chat'], 'artifact', undefined],
    [['implement', 'chat'], 'artifact', undefined],
    [['chat', 'write'], 'artifact', 'write'],
    [['chat', 'implement'], 'diff', 'implement'],
    [['write', 'approve'], 'artifact', 'write'],
  ];
  for (const [kinds, target, back] of cases) {
    const def = chain(...kinds.map((kind): [string] => [kind]));
    kinds.forEach((kind, i) => { def.nodes[i].kind = kind; });
    const edit = { ...def, ...insertStep(def, newNode('review', def.nodes, {}), kinds.at(-1)) };
    const node = edit.nodes.at(-1);
    assert.deepEqual(plain(node.review), { target }, kinds.join());
    assert.deepEqual(plain(edit.edges.filter((e: any) => e.kind === 'reject')),
      back ? [{ from: 'review', to: back, kind: 'reject' }] : [], kinds.join());
    assert.equal(reworkProblem(edit, node), '');
    assert.equal(reworkNote(edit, node), back ? `되돌릴 곳: ${back} · 최대 2회` : '결과를 다음 단계로');
    const saved = prepareEntry(plain(edit));
    assert.ok(saved.ok, kinds.join() + JSON.stringify(saved));
  }
});

test('a new review goes back to the implementation before it', () => {
  const def = reviewChain();
  def.nodes[1].phase = '구현';
  const node = newNode('review', def.nodes, {});
  const edit = insertStep(def, node, 'implement');
  assert.equal(edit.nodes[2].phase, '구현');
  assert.deepEqual(plain(edit.edges.at(-1)), { from: node.id, to: 'implement', kind: 'reject' });
  assert.deepEqual(plain(reworkTargets(edit, node)), [{ id: 'chat', label: 'chat' }, { id: 'implement', label: 'implement' }]);
  assert.equal(insertStep(def, node, null).nodes.at(-1).phase, '큰 단계 1');
});

test('a new node id follows the kind and skips taken ids regardless of case', () => {
  assert.equal(nextNodeId('review', [{ id: 'chat' }]), 'review');
  assert.equal(nextNodeId('implement', [{ id: 'implement' }]), 'implement-2');
  assert.equal(nextNodeId('implement', [{ id: 'Implement' }, { id: 'IMPLEMENT-2' }]), 'implement-3');
  assert.equal(nextNodeId('chat', []), 'chat');
  assert.equal(nextNodeId('chat', undefined), 'chat');
});

test('a new node takes the first AI that has a combo, falls back to claude, and approve/report get none', () => {
  const combos = { claude: [], codex: [{ model: 'gpt', effort: 'high' }], gemini: [{ model: 'g', effort: 'low' }] };
  const node = plain(newNode('implement', [{ id: 'implement' }], combos, 960));
  assert.deepEqual(node, { id: 'implement-2', kind: 'implement', label: '구현', x: 960, y: 0, roles: [{ ai: 'codex' }] });
  const geminiFirst = { gemini: [{ model: 'g', effort: 'low' }], codex: [{ model: 'gpt', effort: 'high' }], claude: [] };
  assert.equal(newNode('review', [], geminiFirst, 0).roles[0].ai, 'gemini', 'follows the order the combos come in');
  assert.equal(newNode('chat', [], { other: [{ model: 'x', effort: 'y' }], constructor: [{ model: 'x', effort: 'y' }], codex: [{ model: 'gpt', effort: 'high' }] }, 0).roles[0].ai, 'codex', 'unknown AI names are skipped');
  assert.equal(newNode('chat', [], { claude: [], codex: [], gemini: [] }, 0).roles[0].ai, 'claude');
  assert.equal(newNode('write', [], undefined, 0).roles[0].ai, 'claude');
  for (const kind of ['approve', 'report']) {
    const n = plain(newNode(kind, [], combos, 10));
    assert.equal('roles' in n || 'ai' in n, false, kind);
    assert.equal('model' in n || 'effort' in n, false, kind);
  }
  assert.deepEqual(plain(newNode('chat', [], combos, 0).chat), { aiStarts: true });
  assert.equal(newNode('review', [], combos, Number.NaN).x, 0);
});

test('an old definition opened for editing is not dirty', () => {
  const node = { id: 'impl', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'codex', model: 'gpt-6.2-sol', effort: 'high',
    implement: { mode: 'sequential', reviewEach: { ai: 'claude', model: 'claude-opus-5-5', maxRework: 3 } } };
  const def = { id: 'flow-a', name: 'A', nodes: [node], edges: [] };
  const edit = startEdit(def, { ...def, hash: 'h1' });
  assert.equal(isDirty(edit), false);
  const [sent] = editSaveBody(edit).nodes;
  assert.deepEqual(plain(sent.roles), [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }]);
  assert.deepEqual(plain(sent.implement.taskReview), { reviewers: [[{ ai: 'claude', model: 'claude-opus-5-5' }]], maxRework: 3 });
  assert.equal('ai' in sent || 'model' in sent || 'effort' in sent, false);
  assert.equal('reviewEach' in sent.implement, false);
  assert.equal(node.implement.reviewEach.maxRework, 3, 'the source stays in its original shape');
});

test('the conductor field saves and clears', () => {
  const conductor = { roles: [{ ai: 'claude' }], autoProceed: true };
  const def = { id: 'flow-a', name: 'A', nodes: [], edges: [], conductor };
  const edit = startEdit(def, { ...def, hash: 'h1' });
  assert.deepEqual(plain(edit.conductor), conductor);
  assert.notEqual(edit.conductor.roles, conductor.roles);
  assert.equal(isDirty(edit), false);
  applyConductor(edit, edit.conductor.roles, false);
  assert.equal(isDirty(edit), true);
  assert.deepEqual(plain(editSaveBody(edit).conductor), { ...conductor, autoProceed: false });
  applyConductor(edit, [], true);
  assert.equal('conductor' in edit, false);
  assert.equal('conductor' in editSaveBody(edit), false);
});

test('edit selection keeps only a node present in the flow', () => {
  const edit = { nodes: [{ id: 'chat' }] };
  assert.equal(editSelection(edit, null), null);
  assert.equal(editSelection(edit, 'deleted'), null);
  assert.equal(editSelection(edit, 'chat'), 'chat');
});

test('a bad_value row carries the message', () => {
  const message = 'implement.taskReview.fixRounds must end at maxRework.';
  const [row] = issueRows([{ code: 'bad_value', nodeId: 'impl', message }], {}, [{ id: 'impl', label: '구현' }]);
  assert.equal(row.text, `쓸 수 없는 값입니다 — ${message}`);
});

test('while editing, the panel reads the rework target from the reject line, not the stored field', () => {
  const approve = { id: 'approve', kind: 'approve', label: 'Approve plan', x: 0, y: 0, approve: { reworkTo: 'plan' } };
  const toChat = [{ from: 'approve', to: 'chat', kind: 'reject' }, { from: 'approve', to: 'implement', kind: 'next' }];
  assert.equal(withLineRework(approve, toChat).approve.reworkTo, 'chat');
  assert.equal('reworkTo' in withLineRework(approve, []).approve, false);
  assert.equal(approve.approve.reworkTo, 'plan', 'input not mutated');
  assert.equal(withLineRework({ id: 'a', kind: 'approve', label: 'A', x: 0, y: 0 }, []).approve, undefined);

  const review = { id: 'review', kind: 'review', label: 'Review', x: 0, y: 0, review: { reworkTo: 'implement', maxRework: 3 } };
  assert.deepEqual(plain(withLineRework(review, [{ from: 'review', to: 'implement-2', kind: 'reject' }]).review), { reworkTo: 'implement-2', maxRework: 3 });
  assert.equal(withLineRework(review, []).review.reworkTo, '');
  assert.equal(review.review.reworkTo, 'implement', 'input not mutated');
  assert.equal(withLineRework({ id: 'r', kind: 'review', label: 'R', x: 0, y: 0 }, [{ from: 'r', to: 'i', kind: 'reject' }]).review.reworkTo, 'i');

  const implement = { id: 'implement', kind: 'implement', label: 'I', x: 0, y: 0 };
  assert.equal(withLineRework(implement, [{ from: 'implement', to: 'x', kind: 'reject' }]), implement);
  assert.equal(withLineRework(undefined, []), undefined);
});

test('an edit is dirty only when name, nodes or edges differ from the loaded copy', () => {
  const def = structuredClone(PRESETS.find((p) => p.id === 'sdd')!);
  const edit: any = { sourceId: 'sdd', id: null, name: def.name, nodes: def.nodes, edges: def.edges, hash: 'none', errors: [], warnings: {} };
  edit.base = editSnapshot(edit);
  assert.equal(isDirty(edit), false);
  edit.hash = 'other';
  edit.errors = [{ code: 'cycle', message: 'x' }];
  assert.equal(isDirty(edit), false, 'only content counts');
  const reordered = edit.nodes.map((n: any) => Object.fromEntries(Object.entries(n).reverse()));
  assert.equal(isDirty({ ...edit, nodes: reordered }), false, 'key order does not count');
  assert.equal(isDirty({ ...edit, name: 'other' }), true);
  assert.equal(isDirty({ ...edit, nodes: edit.nodes.map((n: any, i: number) => (i === 0 ? { ...n, x: n.x + 1 } : n)) }), true);
  assert.equal(isDirty({ ...edit, edges: edit.edges.slice(1) }), true);
  assert.equal(isDirty({ ...edit, nodes: edit.nodes.map((n: any, i: number) => (i === 0 ? { ...n, model: 'm' } : n)) }), true);
  assert.equal(isDirty(null), false);
});

test('error nodes are marked red over warnings, and flow-level warnings mark no node', () => {
  const map = plain(nodeErrorMap(
    [{ code: 'missing_field', nodeId: 'review', message: 'x' }, { code: 'cycle', message: 'y' }],
    {
      review: [{ code: 'combo_not_allowed', nodeId: 'review', message: 'z' }],
      implement: [{ code: 'combo_not_allowed', nodeId: 'implement', message: 'z' }],
      _flow: [{ code: 'no_end', message: 'w' }],
      empty: [],
    },
  ));
  assert.deepEqual(map, { review: 'error', implement: 'warning' });
  const proto = nodeErrorMap([{ code: 'bad_value', nodeId: '__proto__', message: 'x' }], { constructor: [{ code: 'combo_not_allowed', message: 'z' }] });
  assert.equal(Object.getOwnPropertyDescriptor(proto, '__proto__')?.value, 'error');
  assert.equal(proto.constructor, 'warning');
  assert.deepEqual(plain(nodeErrorMap(undefined, undefined)), {});
});

test('a node whose id is _flow still gets its warning, while flow-level warnings in the same bucket mark nothing', () => {
  const map = plain(nodeErrorMap([], {
    _flow: [
      { code: 'combo_not_allowed', nodeId: '_flow', message: 'combination is not allowed' },
      { code: 'no_end', message: 'flow-level' },
    ],
  }));
  assert.deepEqual(map, { _flow: 'warning' });
  assert.deepEqual(plain(nodeErrorMap([], { _flow: [{ code: 'no_end', message: 'flow-level' }] })), {});
  assert.deepEqual(plain(nodeErrorMap([{ code: 'bad_value', nodeId: '_flow', message: 'x' }], { _flow: [{ code: 'combo_not_allowed', nodeId: '_flow', message: 'z' }] })), { _flow: 'error' });
});

test('a review with no reject line saves, and one with a broken line is a blocking error, in Korean', () => {
  const input = sddInput();
  input.edges = (input.edges as any[]).filter((e) => !(e.from === 'final-review' && e.kind === 'reject'));
  const saved = prepareEntry(input);
  assert.ok(saved.ok, JSON.stringify(saved));
  (input.edges as any[]).push({ from: 'final-review', to: 'implement-2', kind: 'reject' });
  assert.deepEqual(plain(issueRows(refused(input), {}, input.nodes)), [{
    level: 'error', code: 'unknown_endpoint', nodeId: null, where: '작업 루틴 전체', text: '되돌릴 단계가 지워졌습니다. 다시 고르세요',
  }]);
});

test('a person check with nothing to go back to is a blocking error on that node, in Korean', () => {
  const input: EntryInput = chain(['chat'], ['final-review']);
  Object.assign((input.nodes as any[])[1], { kind: 'approve', label: 'Final review' });
  const errors = refused(input);
  const map = plain(nodeErrorMap(errors, {}));
  assert.equal(map['final-review'], 'error');
  const rows = plain(issueRows(errors, {}, input.nodes));
  const row = rows.find((r: any) => r.code === 'missing_field' && r.nodeId === 'final-review');
  assert.deepEqual(row, {
    level: 'error', code: 'missing_field', nodeId: 'final-review', where: 'Final review', text: '꼭 있어야 하는 값이 비었습니다',
  });
  assert.ok(rows.every((r: any) => r.level === 'error'));
});

test('a cycle is a blocking error for the whole flow, while the nodes it breaks are marked red', () => {
  const input: EntryInput = {
    id: 'flow-loop0001', name: 'loop',
    nodes: [
      { id: 'chat', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude' },
      { id: 'implement', kind: 'implement', label: 'Implement', x: 240, y: 0, ai: 'codex' },
      { id: 'write', kind: 'write', label: 'Notes', x: 480, y: 0, ai: 'claude' },
      { id: 'report', kind: 'report', label: 'Report', x: 720, y: 0 },
    ],
    edges: [
      { from: 'chat', to: 'implement', kind: 'next' },
      { from: 'implement', to: 'write', kind: 'next' },
      { from: 'write', to: 'implement', kind: 'next' },
    ],
  };
  const errors = refused(input);
  const rows = plain(issueRows(errors, {}, input.nodes));
  assert.deepEqual(rows.find((r: any) => r.code === 'cycle'), {
    level: 'error', code: 'cycle', nodeId: null, where: '작업 루틴 전체', text: '단계가 돌고 돌아 끝나지 않습니다',
  });
  // implement gets a merge error and report an orphan error; the cycle itself has no node.
  assert.deepEqual(plain(nodeErrorMap(errors, {})), { implement: 'error', report: 'error' });
});

test('a combination outside the policy saves and comes back as a yellow warning on that node', () => {
  const policy = new FlowPolicy({ combos: [{ ai: 'claude', model: 'claude-opus-4-6', effort: 'high' }, { ai: 'codex', model: 'gpt-5.4', effort: 'medium' }] });
  const input = sddInput();
  input.nodes = (input.nodes as any[]).map((n) => (n.id === 'implement' ? { ...n, model: 'not-allowed', effort: 'high' } : n));
  const prepared = prepareEntry(input);
  assert.equal(prepared.ok, true, 'a combination warning must not block the save');
  const warnings = plain(warningsFor((prepared as any).entry, policy));
  assert.deepEqual(plain(nodeErrorMap([], warnings)), { implement: 'warning' });
  assert.deepEqual(plain(issueRows([], warnings, input.nodes)), [
    { level: 'warning', code: 'combo_not_allowed', nodeId: 'implement', where: 'Implement', text: '모델 목록을 아직 읽지 못해 not-allowed high를 확인할 수 없음' },
  ]);
});

test('a combination warning names the model', () => {
  const reasons = [
    '이 PC의 모델 목록에 없는 모델: gpt-6.1-astra high',
    '모델 목록을 아직 읽지 못해 gpt-6.1-astra high를 확인할 수 없음',
    'Claude 조합이 없음(config.json의 flow.combos)',
  ];
  const warnings = reasons.map((reason) => ({
    code: 'combo_not_allowed', nodeId: 'implement', message: 'hub context',
    combo: { ai: 'codex', model: 'gpt-6.1-astra', effort: 'high', reason },
  }));
  const off = '단계 "Implement"(gemini): Gemini가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)';
  const rows = issueRows([], { implement: [...warnings, { code: 'combo_not_allowed', message: off }] }, [{ id: 'implement' }]);
  assert.deepEqual(plain(rows.map((r: any) => r.text)), [...reasons, off]);
});

test('a warning about a switched-off AI names that AI', () => {
  const combos = [{ ai: 'claude', model: 'claude-opus-4-6', effort: 'high' }, { ai: 'codex', model: 'gpt-5.4', effort: 'medium' }];
  const policy = new FlowPolicy({ combos, disabledAis: ['codex'] });
  const input = sddInput();
  input.nodes = (input.nodes as any[]).map((n) => (n.id === 'plan' ? { ...n, model: 'not-allowed', effort: 'high' } : n));
  const prepared = prepareEntry(input);
  assert.equal(prepared.ok, true);
  const warnings = plain(warningsFor((prepared as any).entry, policy));
  const rows = plain(issueRows([], warnings, input.nodes));
  const off = rows.filter((r: any) => r.text.includes('Codex(GPT)가 꺼져 있음'));
  assert.ok(off.some((r: any) => r.nodeId === 'implement'), JSON.stringify(rows));
  assert.deepEqual(rows.filter((r: any) => !off.includes(r)), [
    { level: 'warning', code: 'combo_not_allowed', nodeId: 'plan', where: rows.find((r: any) => r.nodeId === 'plan').where, text: '모델 목록을 아직 읽지 못해 not-allowed high를 확인할 수 없음' },
  ]);
});

test('issue rows fall back to the hub message, name removed nodes, and keep errors before warnings', () => {
  const nodes = [{ id: 'a', kind: 'chat', label: '' }, { id: '__proto__', kind: 'write', label: 'Proto' }];
  const rows = plain(issueRows(
    [{ code: 'new_code', nodeId: 'a', message: 'Something new.' }, { code: 'bad_value', nodeId: 'gone', message: 'x' }, { code: 'constructor', message: 'Hub text.' }],
    // Parsed like the hub's JSON body, where "__proto__" is an own key.
    JSON.parse('{"_flow":[{"code":"combo_not_allowed","message":"flow-level"}],"__proto__":[{"code":"combo_not_allowed","message":"z"}]}'),
    nodes,
  ));
  assert.deepEqual(rows.map((r: any) => [r.level, r.nodeId, r.where, r.text]), [
    ['error', 'a', 'a', 'Something new.'],
    ['error', null, 'gone(지운 단계)', '쓸 수 없는 값입니다 — x'],
    ['error', null, '작업 루틴 전체', 'Hub text.'],
    ['warning', null, '작업 루틴 전체', '쓸 수 있는 모델 목록에 없습니다'],
    ['warning', '__proto__', 'Proto', '쓸 수 있는 모델 목록에 없습니다'],
  ]);
  assert.deepEqual(plain(issueRows(undefined, undefined, nodes)), []);
});

test('a node added after removing a marked node does not take its id or its marks', () => {
  const edit = {
    nodes: [{ id: 'implement', kind: 'implement', label: 'Implement' }],
    edges: [],
    errors: [{ code: 'missing_field', nodeId: 'review', message: 'x' }],
    warnings: JSON.parse('{"implement":[{"code":"combo_not_allowed","message":"z"}],"_flow":[{"code":"combo_not_allowed","nodeId":"write","message":"z"}]}'),
  };
  const added = newNode('review', reservedNodes(edit), {}, 0);
  assert.equal(added.id, 'review-2');
  assert.equal(newNode('write', reservedNodes(edit), {}, 0).id, 'write-2', 'a warning id filed under _flow is kept too');
  assert.equal(newNode('chat', reservedNodes(edit), {}, 0).id, 'chat');
  assert.equal(nodeErrorMap(edit.errors, edit.warnings)[added.id], undefined);
  assert.deepEqual(plain(reservedNodes(null)), []);
  const waiting = { nodes: [{ id: 'implement' }], edges: [], errors: [], warnings: {}, pendingIds: ['implement', 'review'] };
  assert.equal(newNode('review', reservedNodes(waiting), {}, 0).id, 'review-2', 'a node removed while its save is out keeps its id taken');
  assert.deepEqual(plain(reservedNodes({ nodes: [{ id: 'a' }] })), [{ id: 'a' }]);
});

test('an edit starts from a deep copy that is not dirty and keeps the target id and hash', () => {
  const preset = structuredClone(PRESETS.find((p) => p.id === 'sdd')!);
  const edit = startEdit(preset, { origin: 'preset', name: 'SDD', hash: 'h1' });
  assert.equal(edit.sourceId, 'sdd');
  assert.equal(edit.id, null);
  assert.equal(edit.name, 'SDD');
  assert.equal(edit.hash, 'h1');
  assert.deepEqual(plain(edit.errors), []);
  assert.deepEqual(plain(edit.warnings), {});
  assert.equal(isDirty(edit), false);
  assert.deepEqual(plain(edit.nodes), plain(toEditShape(preset).nodes));
  assert.ok(!('preset' in edit), 'the preset flag is not carried over');
  edit.nodes[0].label = 'changed';
  edit.edges.pop();
  assert.equal(preset.nodes[0].label, 'Design', 'source nodes are not shared');
  assert.equal(preset.edges.length, PRESETS.find((p) => p.id === 'sdd')!.edges.length, 'source edges are not shared');
  assert.equal(isDirty(edit), true);

  const own = startEdit({ id: 'flow-abc', name: 'Mine', nodes: [], edges: [] }, { id: 'flow-abc', name: 'Mine', hash: 'h2' });
  assert.equal(own.id, 'flow-abc');
  assert.equal(own.sourceId, 'flow-abc');
  assert.equal(startEdit(undefined, { name: null, hash: 'none' }).name, '');
});

test('leaving an edit asks only when it has changes', () => {
  assert.equal(isDirty(null), false);
  const edit = startEdit({ id: 'flow-a', name: 'A', nodes: [{ id: 'chat', kind: 'chat', label: 'C', x: 0, y: 0, ai: 'claude' }], edges: [] }, { id: 'flow-a', name: 'A', hash: 'h' });
  assert.equal(isDirty(edit), false);
  edit.errors = [{ code: 'cycle', message: 'x' }];
  edit.hash = 'h2';
  assert.equal(isDirty(edit), false, 'save errors and a new hash are not changes');
  edit.name = 'B';
  assert.equal(isDirty(edit), true);
  edit.name = 'A';
  edit.nodes[0].x = 40;
  assert.equal(isDirty(edit), true);
});

test('leaving is refused while a save or reload is out, asks with changes, and is free otherwise', () => {
  assert.equal(leaveCheck(null, false), 'free');
  assert.equal(leaveCheck(null, true), 'free', 'no edit, nothing to wait for');
  const edit = startEdit({ id: 'flow-a', name: 'A', nodes: [], edges: [] }, { id: 'flow-a', name: 'A', hash: 'h' });
  assert.equal(leaveCheck(edit, false), 'free');
  assert.equal(leaveCheck(edit, true), 'busy', 'an unchanged edit still waits for its save');
  edit.name = 'B';
  assert.equal(leaveCheck(edit, false), 'confirm');
  assert.equal(leaveCheck(edit, true), 'busy');
});

test('a file changed elsewhere replaces a clean edit and keeps a changed one', () => {
  const defs = flowDefs();
  const own = startEdit(myFlow(), { origin: 'own', id: 'mine', name: '내 흐름', hash: 'h1' });
  const preset = startEdit(builtIn(), { origin: 'preset', name: 'SDD', hash: 'h1' });
  const draft = startEdit(myFlow(), { origin: 'new', name: '초안', hash: 'h1' });
  const changed = { ...defs, hash: 'h2', defs: [{ ...myFlow(), name: '다른 이름' }] };
  const gone = { ...changed, defs: [], presets: [] };
  assert.equal(reopenPlan(own, defs), 'keep');
  assert.equal(reopenPlan(own, changed), 'reopen');
  assert.equal(reopenPlan(own, gone), 'gone');
  assert.equal(reopenPlan({ ...own, name: '고친 이름' }, gone), 'keep');
  assert.equal(reopenPlan(preset, changed), 'reopen');
  assert.equal(reopenPlan(preset, gone), 'keep');
  assert.equal(reopenPlan(draft, gone), 'keep');
  for (const name of ['\u200B Sdd\u2060', '\u2060 ', '내 흐름', '새 이름']) {
    const key = nameKey(name);
    assert.equal(nameProblem(name, own, defs), !key ? '이름을 적으세요' : key === 'sdd' ? '같은 이름의 작업 루틴이 있습니다' : '');
  }
  const previouslyDuplicated = { ...defs, defs: [{ ...myFlow(), name: 'SDD' }] };
  assert.equal(nameProblem(' sdd ', own, previouslyDuplicated), '');
});

test('what a new routine is called follows the language, and stays as it was named', () => {
  setLanguageSetting('en');
  const source = newFlowSource(['New routine'], { claude: [], codex: [], gemini: [] });
  assert.equal(source.name, 'New routine 2');
  assert.deepEqual(source.nodes.map((n: any) => n.label), ['Chat', 'Implement', 'Report']);
  setLanguageSetting('ko');
  const edit = startEdit(source, { origin: 'new', name: source.name, hash: 'h1' });
  assert.equal(edit.name, 'New routine 2');
  assert.equal(insertStep(edit, newNode('write', edit.nodes, {}), null).nodes.at(-1).phase, '큰 단계 1');
});

test('every error code of the hub has a text in both languages', () => {
  const codes = [...DEFINITION_TS.matchAll(/addError\('(\w+)'/g)].map((m) => m[1]);
  assert.ok(codes.length > 10, 'the file is read');
  const union = DEFINITION_TS.match(/export type DefErrorCode([^;]*);/)![1];
  codes.push(...[...union.matchAll(/'(\w+)'/g)].map((m) => m[1]));
  assert.ok(codes.includes('duplicate_name'), 'the type is read');
  for (const code of new Set(codes)) assert.ok(Object.hasOwn(STRINGS, `issue.${code}`), code);
});

test('an issue without a known code shows the words of the hub', () => {
  const textOf = (issue: unknown) => issueRows([issue], {}, [])[0].text;
  setLanguageSetting('en');
  assert.equal(textOf({ code: 'cycle', message: 'Next edges form a cycle.' }), 'The steps go round in a circle');
  assert.equal(textOf({ code: 'new_code', message: '허브의 말' }), '허브의 말');
  assert.equal(textOf({ code: 'new_code' }), 'Unknown problem');
  assert.equal(textOf({ message: '허브의 말' }), '허브의 말');
});

test('the note under a review says in the chosen language where the work goes back', () => {
  setLanguageSetting('en');
  const def = reviewChain();
  assert.equal(reworkNote(def, def.nodes[2]), 'back to implement · up to 2 times');
  const once = { ...def.nodes[2], review: { maxRework: 1 } };
  assert.equal(reworkNote(def, once), 'back to implement · up to 1 time');
  assert.equal(reworkNote({ ...def, edges: [] }, once), 'hands its findings on');
  const approve = { ...def.nodes[2], kind: 'approve' };
  assert.equal(reworkNote(def, approve), 'back to implement');
  const unnamed = { ...def, nodes: def.nodes.map((n: any) => ({ ...n, label: '' })) };
  assert.equal(reworkNote(unnamed, approve), 'back to implement', 'a step without a name is named by its id');
});
