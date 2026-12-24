import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { prepareEntry, warningsFor, type EntryInput } from '../src/flow/def-store.js';
import { reviewTargetOf, validateDefinition } from '../src/flow/definition.js';
import { FlowEngine } from '../src/flow/engine.js';
import { isCopiedWait, servingRoles, waitLists } from '../src/flow/limit-wait.js';
import { FlowPolicy } from '../src/flow/policy.js';
import { PRESETS } from '../src/flow/presets.js';
import { reviewersOf, roleLabel } from '../src/flow/roles.js';
import { nameKey } from '../src/flow/text.js';
import type { FlowDefinition, FlowRun, LimitWait, RoleList, RoleOverride, StepState } from '../src/flow/types.js';
// @ts-expect-error plain browser module without types
import * as i18n from '../src/dashboard/js/i18n.js';
// @ts-expect-error plain browser module without types
import * as limits from '../src/dashboard/js/flow-limits.js';
// @ts-expect-error plain browser module without types
import * as markdown from '../src/dashboard/js/markdown.js';
// @ts-expect-error plain browser module without types
import * as model from '../src/dashboard/js/flow-model.js';
// @ts-expect-error plain browser module without types
import * as rules from '../src/dashboard/js/flow-rules.js';
// @ts-expect-error plain browser module without types
import * as flowText from '../src/dashboard/js/flow-text.js';
// @ts-expect-error plain browser module without types
import * as text from '../src/dashboard/js/text.js';

const FLOW_HTML = fs.readFileSync(new URL('../src/dashboard/flow.html', import.meta.url), 'utf8');

const MODULES: Record<string, Record<string, unknown>> = {
  'flow-limits.js': limits, 'flow-model.js': model, 'flow-rules.js': rules, 'flow-text.js': flowText,
  'i18n.js': i18n, 'markdown.js': markdown, 'text.js': text,
};

// The modules live as long as this process, unlike those of a page that is opened anew.
function resetModules() {
  i18n.setLanguageSetting('ko');
  model.setKnownModels(null);
}

// The page is an inline-script HTML file; evaluate the marked helper block in a sandbox that has the functions of the modules.
// Top-level consts stay out of the sandbox global; list them in `expose` to read them.
function loadHelpers(html: string, expose: string[] = []) {
  const start = html.indexOf('// --- flow helpers ---');
  const end = html.indexOf('// --- end flow helpers ---');
  assert.ok(start > 0 && end > start, 'flow helper anchors not found');
  resetModules();
  const ctx: Record<string, unknown> = Object.assign({}, ...Object.values(MODULES));
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end) + expose.map((name) => `;globalThis.${name} = ${name};`).join(''), ctx);
  return ctx as any;
}

function loadRunView() {
  const ctx = loadHelpers(FLOW_HTML);
  const state = { runs: {}, rulingPicks: new Map(), limitPicks: new Map(), openTasks: new Set<string>(), decisionBusy: null };
  const sent: unknown[] = [];
  const posts: unknown[] = [];
  const bar = { innerHTML: '', querySelectorAll: () => [] };
  const side = { innerHTML: '', dataset: {}, querySelector: () => null, querySelectorAll: () => [] };
  Object.assign(ctx, {
    state, WebSocket: { OPEN: 1 }, socket: { readyState: 1, send: (data: string) => sent.push(JSON.parse(data)) },
    api: async (_method: string, path: string, body: unknown) => { posts.push([path, body]); },
    setFlash() {}, wireSide() {}, currentRun: () => Object.values(state.runs)[0],
    graphSource: () => {
      const run = ctx.currentRun();
      return run ? { def: run.definition, run } : null;
    },
    renderAll: () => ctx.renderSide(),
    $: (sel: string) => sel === '#runBar' ? bar : sel === '#side' ? side : {},
  });
  for (const [start, end] of [
    ['function sendDecision(', 'function connect('],
    ['function handleMessage(', '// --- actions ---'],
    ['async function pauseAction(', 'async function sendChat('],
    ['function renderRunBar(', 'function renderChat('],
    ['function defaultNode(', 'function rolePickerOptions('],
  ]) {
    const from = FLOW_HTML.indexOf(start);
    const to = FLOW_HTML.indexOf(end, from);
    assert.ok(from > 0 && to > from, start);
    vm.runInContext(FLOW_HTML.slice(from, to), ctx);
  }
  return { ...ctx, state, sent, posts, bar, side };
}

// Values made in the sandbox have the sandbox's prototypes; compare them as plain data.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const ids = (actions: any[]) => plain(actions).map((a: any) => a.id);
const find = (actions: any[], id: string) => plain(actions).find((a: any) => a.id === id);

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

test('the rules of the stops speak the chosen language', () => {
  const { pauseActions } = rules;
  const { setLanguageSetting } = i18n;
  const run = sddRun();
  paused(run, 'plan', { kind: 'failure', error: 'x' }, { status: 'failed' });
  setLanguageSetting('ko');
  assert.deepEqual(pauseActions(run.steps.plan, run).map((a: any) => a.label), ['다시 시도', '건너뛰기', '중단']);
  setLanguageSetting('en');
  assert.deepEqual(pauseActions(run.steps.plan, run).map((a: any) => a.label), ['Try again', 'Skip', 'Stop']);
});

test('the Flow page keeps no copy of what the modules have', () => {
  const kept = [...FLOW_HTML.matchAll(/^ {2}(?:async )?function (\w+)|^ {2}const (\w+) = \(/gm)].map((m) => m[1] ?? m[2]);
  const shared = Object.values(MODULES).flatMap(Object.keys);
  assert.deepEqual(kept.filter((name) => shared.includes(name)), []);
});

test('a role label is read back', () => {
  const roles = [
    { ai: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' }, { ai: 'claude', model: 'opus', effort: 'high' },
    { ai: 'gemini', model: 'gemini-4-neon-high' }, { ai: 'codex' },
  ] as const;
  assert.deepEqual(roles.map(roleLabel), ['gpt-6.2-sol xhigh', 'opus high', 'gemini-4-neon-high', 'codex']);
  assert.deepEqual(roles.map((role) => model.roleOfLabel(roleLabel(role))), roles);
});

test('steps next to each other with the same phase share a row', () => {
  const { lanesOf } = loadHelpers(FLOW_HTML);
  const def = chain(['a', '설계'], ['b', '설계'], ['c', '구현'], ['d', '설계']);
  assert.deepEqual(plain(lanesOf(def)), [
    { name: '설계', ids: ['a', 'b'] }, { name: '구현', ids: ['c'] }, { name: '설계', ids: ['d'] }]);
  assert.deepEqual(plain(lanesOf(PRESETS[0])), [{ name: '', ids: ['chat', 'implement', 'review', 'report'] }]);
  assert.deepEqual(plain(lanesOf(chain(['a'], ['b', '\u00a0\u200b'], ['c', '']))), [{ name: '', ids: ['a', 'b', 'c'] }]);
});

test('flow list rows put the unsaved flow first, then own flows, then built-ins', () => {
  const { flowListRows, startEdit } = loadHelpers(FLOW_HTML);
  const defs = flowDefs();
  const edit = startEdit(myFlow(), { name: '초안', origin: 'new', hash: defs.hash });
  assert.deepEqual(plain(flowListRows(defs, edit)), [
    { id: null, name: '초안', preset: false, steps: myFlow().nodes.length, selected: true, dirty: true },
    { id: 'mine', name: '내 흐름', preset: false, steps: myFlow().nodes.length, selected: false, dirty: false },
    { id: 'sdd', name: 'SDD', preset: true, steps: builtIn().nodes.length, selected: false, dirty: false },
  ]);
});

test('moving a step rebuilds the next lines and takes the row it lands in', () => {
  const { moveStep, lanesOf } = loadHelpers(FLOW_HTML);
  const edit = chain(['a', '설계'], ['b', '설계'], ['c', '구현']);
  const moved = plain(moveStep(edit, 'a', { endOf: 1 }));
  assert.deepEqual(moved.nodes.map((n: any) => [n.id, n.phase]), [['b', '설계'], ['c', '구현'], ['a', '구현']]);
  assert.deepEqual(moved.edges, [{ from: 'b', to: 'c', kind: 'next' }, { from: 'c', to: 'a', kind: 'next' }]);
  assert.deepEqual(plain(edit.nodes.map((n: any) => n.id)), ['a', 'b', 'c']);
  const single = moveStep(chain(['a', '설계'], ['b', '구현']), 'a', { endOf: 1 });
  assert.deepEqual(plain(lanesOf(single)), [{ name: '구현', ids: ['b', 'a'] }]);
});

test('an old flow opens clean and keeps its meaning when saved', () => {
  const { startEdit, editSaveBody, isDirty, moveStep } = loadHelpers(FLOW_HTML);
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
  const { moveStep, reworkProblem } = loadHelpers(FLOW_HTML);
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
  const { insertStep, moveStep, newNode, removeStep, reservedNodes, reworkProblem, setRework, startEdit, editSaveBody } = loadHelpers(FLOW_HTML);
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
  const { removeStep } = loadHelpers(FLOW_HTML);
  const only = chain(['last']);
  assert.deepEqual(plain(removeStep(only, 'last')), { nodes: plain(only.nodes), edges: only.edges });
});

test('a person check with nothing to go back to asks for a step before the save', () => {
  const { insertStep, moveStep, newNode, removeStep, reworkProblem, setRework } = loadHelpers(FLOW_HTML);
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
  const { lanesOf, shiftStep } = loadHelpers(FLOW_HTML);
  const def = chain(['a', '설계'], ['b', '설계'], ['c', '구현']);
  assert.deepEqual(plain(lanesOf(shiftStep(def, 'b', 1))), [
    { name: '설계', ids: ['a'] }, { name: '구현', ids: ['b', 'c'] },
  ]);
  assert.deepEqual(plain(lanesOf(shiftStep(def, 'b', -1)))[0].ids, ['b', 'a']);
  assert.deepEqual(plain(lanesOf(shiftStep(def, 'a', -1))), plain(lanesOf(def)));
});

test('a row cannot take the name of the row next to it', () => {
  const { renameLane } = loadHelpers(FLOW_HTML);
  const def = chain(['a', '설계'], ['b', '설계'], ['c', '구현']);
  assert.deepEqual(plain(renameLane(def, 0, '\u200b 구현\u00a0')), { error: '바로 옆 큰 단계와 이름이 같습니다' });
  assert.deepEqual(renameLane(def, 0, '\u2060 계획 ').nodes.map((n: any) => n.phase).join(','), '계획,계획,구현');
  assert.equal(def.nodes[0].phase, '설계');
});

test('splitting a row names the rest with the first free number', () => {
  const { lanesOf, splitLane } = loadHelpers(FLOW_HTML);
  const def = chain(['a', '큰 단계 1'], ['b', '설계'], ['c', '설계'], ['d', '설계'], ['e', '큰 단계 3']);
  assert.deepEqual(plain(lanesOf(splitLane(def, 'c'))), [
    { name: '큰 단계 1', ids: ['a'] }, { name: '설계', ids: ['b'] },
    { name: '큰 단계 2', ids: ['c', 'd'] }, { name: '큰 단계 3', ids: ['e'] },
  ]);
});

test('a new review fits what comes before it', () => {
  const { insertStep, newNode, reworkNote, reworkProblem } = loadHelpers(FLOW_HTML);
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
    assert.equal(reworkNote(edit, node), back ? back + '으로, 최대 2회' : '결과를 다음 단계로');
    const saved = prepareEntry(plain(edit));
    assert.ok(saved.ok, kinds.join() + JSON.stringify(saved));
  }
});

test('a new review goes back to the implementation before it', () => {
  const { insertStep, newNode, reworkTargets } = loadHelpers(FLOW_HTML);
  const def = reviewChain();
  def.nodes[1].phase = '구현';
  const node = newNode('review', def.nodes, {});
  const edit = insertStep(def, node, 'implement');
  assert.equal(edit.nodes[2].phase, '구현');
  assert.deepEqual(plain(edit.edges.at(-1)), { from: node.id, to: 'implement', kind: 'reject' });
  assert.deepEqual(plain(reworkTargets(edit, node)), [{ id: 'chat', label: 'chat' }, { id: 'implement', label: 'implement' }]);
  assert.equal(insertStep(def, node, null).nodes.at(-1).phase, '큰 단계 1');
});

test('the page reads reviewers and what they read the way the engine does', () => {
  const page = loadHelpers(FLOW_HTML);
  const defs: FlowDefinition[] = structuredClone(PRESETS);
  const roles = (model: string): RoleList => [{ ai: 'codex', model }];
  for (const target of [undefined, 'artifact', 'diff'] as const) {
    for (const kinds of [['chat', 'review', 'implement'], ['implement', 'review'], ['write', 'approve', 'review']] as const) {
      defs.push({
        id: 'made', name: 'made', preset: false,
        nodes: kinds.map((kind) => ({
          id: kind, kind, label: kind, x: 0, y: 0, roles: roles('a'),
          ...(kind === 'review' && { review: { more: [roles('b'), roles('c')], ...(target && { target }) } }),
        })),
        edges: kinds.slice(1).map((to, i) => ({ from: kinds[i], to, kind: 'next' as const })),
      });
    }
  }
  for (const def of defs) {
    for (const node of def.nodes.filter((n) => n.kind === 'review')) {
      assert.equal(page.reviewTargetOf(def, node), reviewTargetOf(def, node), def.nodes.map((n) => n.id).join());
      assert.deepEqual(plain(page.reviewersOf(node)), reviewersOf(node));
    }
  }
});

test('the first reviewer can be removed while others remain', () => {
  const { addReviewer, applyRoles, removeReviewer, reviewersOf, reviewersHtml } = loadHelpers(FLOW_HTML);
  const list = (model: string) => [{ ai: 'codex', model }];
  const one = { id: 'review', kind: 'review', label: '검토', roles: list('a'), review: { target: 'diff' } };
  const three = applyRoles(applyRoles(addReviewer(addReviewer(one)), 'review.more[0]', list('b')), 'review.more[1]', list('c'));
  assert.deepEqual(plain(three), { ...one, review: { target: 'diff', more: [list('b'), list('c')] } });
  assert.equal(applyRoles(three, 'review.more[2]', list('d')), three, 'no such reviewer');
  const rest = removeReviewer(three, 0);
  assert.deepEqual(plain(rest), { ...one, roles: list('b'), review: { target: 'diff', more: [list('c')] } });
  assert.deepEqual(plain(removeReviewer(three, 1).review.more), [list('c')]);
  const last = removeReviewer(rest, 1);
  assert.deepEqual(plain(last), { ...one, roles: list('b') });
  assert.equal(removeReviewer(last, 0), last);
  assert.deepEqual(plain(reviewersOf(last)), [list('b')]);
  const { review: _review, ...bare } = one;
  assert.deepEqual(plain(removeReviewer(addReviewer(bare), 1)), bare, 'adding and removing leaves the step as it was');
  const removable = (node: unknown) => [...reviewersHtml(node, false, () => '').matchAll(/reviewerRemove\.\d"[^>]*>/g)].map(([tag]) => !tag.includes('disabled'));
  assert.deepEqual(removable(last), [false]);
  assert.deepEqual(removable(rest), [true, true]);
});

test('a fifth reviewer cannot be added', () => {
  const { addReviewer, reviewersOf, reviewersHtml } = loadHelpers(FLOW_HTML);
  let node = { id: 'review', kind: 'review', label: '검토', roles: [{ ai: 'codex' }] };
  const locked = () => /data-implement-edit="reviewerAdd"[^>]* disabled>/.test(reviewersHtml(node, false, () => ''));
  for (let count = 1; count < 4; count++) {
    assert.equal(locked(), false);
    node = addReviewer(node);
  }
  assert.equal(reviewersOf(node).length, 4);
  assert.equal(locked(), true);
  assert.equal(addReviewer(node), node);
});

test('a step with several reviewers names them all', () => {
  const { stepRoleText, reviewersHtml } = loadHelpers(FLOW_HTML);
  const list = (ai: string, model: string) => [{ ai, model, effort: 'high' }, { ai: 'claude', model: 'claude-sonnet-4-6' }];
  const more = [list('gemini', 'gemini-4-neon-high'), list('codex', 'gpt-6.2-sol'), list('codex', 'gpt-6.3-astra')];
  const node = { id: 'review', kind: 'review', label: '검토', roles: list('claude', 'claude-opus-5-5'), review: { more } };
  assert.equal(stepRoleText(node), 'Opus, Neon, Sol, Astra 동시');
  assert.equal(stepRoleText({ ...node, review: {} }), 'Opus high 외 1');
  assert.equal(stepRoleText({ ...node, roles: [{ ai: 'codex' }], review: { more: [[]] } }), 'Codex, AI 없음 동시');
  const note = (review: unknown, conductor: boolean) =>
    reviewersHtml({ ...node, review }, conductor, () => '').match(/<div class="why">([^<]*)</)?.[1];
  assert.equal(note({ more, reworkTo: 'plan' }, true), '지적은 지휘자가 모아 판정합니다');
  assert.equal(note({ more, reworkTo: 'plan' }, false), '한 명이라도 반려하면 되돌립니다');
  assert.equal(note({ more, reworkTo: '' }, true), undefined, 'nothing is judged when nothing goes back');
  assert.equal(note({ reworkTo: 'plan' }, true), undefined);
});

test('a review that only hands on says so', () => {
  const { setRework, stepHtml } = loadHelpers(FLOW_HTML);
  const def = reviewChain();
  const back = (view: any) => stepHtml(view, view.nodes[2], undefined, { edit: true }).match(/<span class="back">([^<]*)</)?.[1];
  assert.equal(back(def), 'implement으로, 최대 2회');
  const handsOn = { ...def, edges: setRework(def.edges, 'review', null) };
  assert.equal(back(handsOn), '결과를 다음 단계로');
  assert.doesNotMatch(stepHtml(handsOn, handsOn.nodes[2], undefined, { edit: true }), /step-issue/);
});

test('steps escape names and phases', () => {
  const { lanesHtml } = loadHelpers(FLOW_HTML);
  const name = '<img src=x onerror=alert(1)>';
  const def = chain(['a', name]);
  def.nodes[0].label = name;
  const html = lanesHtml(def, null, { edit: true });
  assert.doesNotMatch(html, /<img/);
  assert.equal(html.split('&lt;img src=x onerror=alert(1)&gt;').length - 1, 2);
});

test('step rows show state, tiers and rework', () => {
  const { stepHtml, lanesHtml } = loadHelpers(FLOW_HTML);
  const def = reviewChain();
  const impl = { ...def.nodes[1], label: '구현', implement: { tiers: {
    order: ['하', '중', '상'], roles: {
      상: [{ model: 'claude-opus-5-5' }, { model: 'gpt-6.2-sol' }],
      중: [{ model: 'claude-sonnet-4-6' }], 하: [{ model: 'claude-haiku-4-5' }],
    },
  } } };
  const review = { ...def.nodes[2], review: { maxRework: 2 } };
  const view = { ...def, nodes: [def.nodes[0], impl, review, def.nodes[3]] };
  const html = lanesHtml(view, null, { edit: true, issues: { review: 'warning' } });
  assert.match(html, /상 Opus · 중 Sonnet · 하 Haiku/);
  assert.match(html, /구현으로, 최대 2회/);
  assert.match(html, /issue-warning[^]*경고/);
  for (const [status, cls] of Object.entries({
    done: 'done', running: 'running', awaiting: 'wait', limit_wait: 'wait', failed: 'fail', aborted: 'fail',
    cancelled: 'fail', skipped: 'skip', pending: 'todo',
  })) assert.match(stepHtml(view, impl, { status }, {}), new RegExp('class="step k-implement ' + cls + '\\b'));
  const run = { steps: { implement: { status: 'done' }, review: { status: 'running' } }, decisions: [] };
  assert.doesNotMatch(lanesHtml(view, run, {}), /class="back"/);
  assert.match(lanesHtml(view, { ...run, decisions: [{ nodeId: 'review', reworkTo: 'implement' }] }, {}),
    /구현으로 1회 되돌림/);
});

test('the particle after a step to go back to follows its last letter', () => {
  const { stepHtml } = loadHelpers(FLOW_HTML);
  for (const [label, text] of [['대화', '대화로'], ['구현', '구현으로'], ['할 일', '할 일로'], ['Write plan', 'Write plan으로'], ['작성 2', '작성 2으로']]) {
    const def = chain(['chat'], ['approve']);
    def.nodes[0].label = label;
    def.nodes[1].kind = 'approve';
    def.edges.push({ from: 'approve', to: 'chat', kind: 'reject' });
    const back = (step: unknown, opts: unknown) => stepHtml(def, def.nodes[1], step, opts).match(/<span class="back">([^<]*)</)?.[1];
    assert.equal(back(undefined, { edit: true }), text);
    const run = { steps: {}, decisions: [{ nodeId: 'approve', reworkTo: 'chat' }] };
    assert.equal(back({ status: 'running' }, { run }), text + ' 1회 되돌림');
  }
});

const NOW = Date.UTC(2026, 11, 18, 3, 0, 0);
const MIN = 60_000;

function sddRun(over: Partial<FlowRun> = {}): FlowRun {
  const definition = structuredClone(PRESETS.find((p) => p.id === 'sdd')!);
  const steps: Record<string, StepState> = {};
  for (const n of definition.nodes) {
    steps[n.id] = { nodeId: n.id, status: 'pending', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] };
  }
  return {
    id: 'run1', rev: 1, defId: 'sdd', defName: 'SDD', definition, instruction: 'fix it', repoId: 'alarm', repoKey: 'k',
    docDirId: 'docs', worktree: 'C:/wt/run1', branch: 'flow/run1', status: 'awaiting', current: 'chat', steps,
    artifacts: [], chat: [], decisions: [], pauseSeq: 1, createdAt: NOW, updatedAt: NOW, ...over,
  };
}

function paused(run: FlowRun, nodeId: string, pause: any, extra: Partial<StepState> = {}): StepState {
  const step = { ...run.steps[nodeId], status: 'awaiting' as const, pause: { visit: run.pauseSeq, ...pause }, ...extra };
  run.steps[nodeId] = step;
  run.current = nodeId;
  return step;
}

function attempt(termination: string, handles: unknown[] = []) {
  return { no: 1, id: 'a1', ai: 'codex', startedAt: NOW - MIN, handles, termination, checkpoint: { commits: [], artifactIds: [] } } as any;
}

test('artifact links accept only safe ids and always point at the flow artifact API', () => {
  const { artifactUrl } = loadHelpers(FLOW_HTML);
  assert.equal(artifactUrl('run-1', 'plan_v2'), '/api/flows/artifacts/run-1/plan_v2');
  for (const bad of ['..', '../x', 'a/b', 'a\\b', 'file:x', 'file:///c:/x', '', 'a b', 'a?b']) {
    assert.equal(artifactUrl('run-1', bad), null, bad);
    assert.equal(artifactUrl(bad, 'plan'), null, bad);
  }
  assert.equal(artifactUrl('run-1', 'x'.repeat(129)), null);
  assert.equal(artifactUrl(undefined, 'plan'), null);
});

test('the main path follows next edges and a rework range runs from the target to the deciding node', () => {
  const { mainPathOf, reworkRange } = loadHelpers(FLOW_HTML);
  const def = PRESETS.find((p) => p.id === 'sdd')!;
  const path = plain(mainPathOf(def));
  assert.deepEqual(path, ['chat', 'plan', 'approve', 'implement', 'final-review', 'report']);
  assert.deepEqual(plain(reworkRange(path, 'approve', 'plan')), ['plan', 'approve']);
  assert.deepEqual(plain(reworkRange(path, 'approve', 'chat')), ['chat', 'plan', 'approve']);
  assert.deepEqual(plain(reworkRange(path, 'final-review', 'implement')), ['implement', 'final-review']);
  assert.deepEqual(plain(reworkRange(path, 'plan', 'approve')), []);
  assert.deepEqual(plain(reworkRange(path, 'approve', 'approve')), []);
  assert.deepEqual(plain(reworkRange(path, 'approve', 'nope')), []);
});

test('limit view: Gemini blocks at 85% used with its reset time and says it is a group limit', () => {
  const { limitView } = loadHelpers(FLOW_HTML);
  const resetsAt = NOW + 90 * MIN;
  const v = plain(limitView('gemini', { fiveHour: { usedPercent: 86, resetsAt }, sevenDay: { usedPercent: 10, resetsAt: NOW + 3 * 86_400_000 }, updatedAt: NOW - MIN }, 'write', NOW));
  assert.equal(v.blocked, true);
  assert.equal(v.resetsAt, resetsAt);
  assert.match(v.reason, /5시간 86% 사용/);
  assert.match(v.reason, /그룹 한도/);
  assert.match(v.threshold, /5시간 사용 85% 이상/);
  const five = v.windows.find((w: any) => w.key === 'fiveHour');
  assert.equal(five.used, 86);
  assert.equal(five.left, 14);
  assert.equal(v.unknown, false);

  const chat = plain(limitView('gemini', { fiveHour: { usedPercent: 10, resetsAt }, sevenDay: { usedPercent: 80, resetsAt: null }, updatedAt: NOW }, 'chat', NOW));
  assert.equal(chat.blocked, true);
  assert.match(chat.reason, /주간 잔여 20%/);
  assert.equal(chat.resetsAt, null);
  const notChat = plain(limitView('gemini', { fiveHour: { usedPercent: 10, resetsAt }, sevenDay: { usedPercent: 80, resetsAt: null }, updatedAt: NOW }, 'write', NOW));
  assert.equal(notChat.blocked, false);
});

test('the page uses the percentages of the hub', () => {
  const { limitView, limitCellText } = loadHelpers(FLOW_HTML);
  const at = { claude: 80, codex: 20, gemini: 85 };
  const snapshot = { fiveHour: { usedPercent: 30, resetsAt: NOW + MIN }, updatedAt: NOW };
  const lowered = limitView('codex', snapshot, 'write', NOW, at);
  assert.equal(lowered.blocked, true);
  assert.match(limitCellText(lowered), /기준 5시간 사용 20% 이상/);
  assert.equal(limitView('codex', snapshot, 'write', NOW).blocked, false);

  const week = (used: number) => limitView('codex', { fiveHour: { usedPercent: 10, resetsAt: NOW + MIN }, sevenDay: { usedPercent: used, resetsAt: NOW + 5 * MIN }, updatedAt: NOW }, 'write', NOW, at);
  const full = plain(week(100));
  assert.equal(full.blocked, true);
  assert.equal(full.reason, 'Codex 주간 100% 사용');
  assert.equal(full.threshold, '주간 사용 100%이면 차단');
  assert.equal(full.resetsAt, NOW + 5 * MIN);
  assert.match(limitCellText(full), /기준 5시간 사용 20% 이상, 주간 사용 100%/);
  const open = plain(week(99));
  assert.equal(open.blocked, false);
  assert.doesNotMatch(limitCellText(open), /주간 사용 100%/);
  assert.doesNotMatch(open.threshold, /주간 사용 100%/);
});

test('limit view: an expired window reads 0%, a missing reading is unknown and never blocks', () => {
  const { limitView } = loadHelpers(FLOW_HTML);
  const expired = plain(limitView('codex', { fiveHour: { usedPercent: 95, resetsAt: NOW - 1 }, updatedAt: NOW - MIN }, 'implement', NOW));
  const five = expired.windows.find((w: any) => w.key === 'fiveHour');
  assert.equal(five.used, 0);
  assert.equal(five.left, 100);
  assert.equal(five.expired, true);
  assert.equal(expired.blocked, false);

  const atLimit = plain(limitView('codex', { fiveHour: { usedPercent: 80, resetsAt: NOW + MIN }, updatedAt: NOW }, 'implement', NOW));
  assert.equal(atLimit.blocked, true);
  assert.match(atLimit.threshold, /5시간 사용 80% 이상/);

  const none = plain(limitView('claude', null, 'chat', NOW));
  assert.equal(none.unknown, true);
  assert.equal(none.blocked, false);
  assert.match(none.text, /확인 불가/);

  const noWindow = plain(limitView('codex', { updatedAt: NOW }, 'implement', NOW));
  assert.equal(noWindow.blocked, false);
  assert.equal(noWindow.windows.find((w: any) => w.key === 'fiveHour').missing, true);
  assert.match(noWindow.text, /확인 불가/);
});

test('limit view: a Claude reading older than ten minutes is marked stale with its update time', () => {
  const { limitView } = loadHelpers(FLOW_HTML);
  const updatedAt = NOW - 11 * MIN;
  const stale = plain(limitView('claude', { fiveHour: { usedPercent: 31, resetsAt: NOW + MIN }, updatedAt }, 'chat', NOW));
  assert.equal(stale.stale, true);
  assert.equal(stale.updatedAt, updatedAt);
  assert.match(stale.text, /갱신 11분 전/);
  const fresh = plain(limitView('claude', { fiveHour: { usedPercent: 31, resetsAt: NOW + MIN }, updatedAt: NOW - 2 * MIN }, 'chat', NOW));
  assert.equal(fresh.stale, false);
  assert.doesNotMatch(fresh.text, /갱신/);
});

test('a late snapshot from a reconnect does not overwrite a newer run', () => {
  const { mergeRun } = loadHelpers(FLOW_HTML);
  const state = { runs: {} as Record<string, any> };
  const run = sddRun({ rev: 5, status: 'awaiting' });
  assert.equal(mergeRun(state, run), true);
  const summary = (rev: number, status: string) => ({ id: 'run1', rev, defName: 'SDD', repoId: 'alarm', status, current: 'plan', createdAt: NOW, updatedAt: NOW });
  assert.equal(mergeRun(state, summary(4, 'running')), false);
  assert.equal(state.runs.run1.rev, 5);
  assert.equal(state.runs.run1.status, 'awaiting');
  assert.ok(state.runs.run1.steps, 'details kept');
  assert.equal(mergeRun(state, summary(5, 'awaiting')), true);
  assert.ok(state.runs.run1.steps, 'a summary of the same revision keeps the details');
  assert.equal(mergeRun(state, summary(6, 'done')), true);
  assert.equal(state.runs.run1.rev, 6);
  assert.equal(state.runs.run1.status, 'done');
  assert.equal(mergeRun(state, sddRun({ rev: 3 })), false);
  assert.equal(state.runs.run1.rev, 6);
});

test('a detail or artifact answer for a run that is no longer selected is dropped', () => {
  const { beginSelection, isCurrentSelection } = loadHelpers(FLOW_HTML);
  const first = beginSelection('run-a');
  assert.equal(isCurrentSelection(first), true);
  const second = beginSelection('run-b');
  assert.equal(isCurrentSelection(first), false);
  assert.equal(isCurrentSelection(second), true);
  const again = beginSelection('run-b');
  assert.equal(isCurrentSelection(second), false);
  assert.equal(isCurrentSelection(again), true);
  assert.equal(isCurrentSelection(null), false);
});

test('pause actions: limit wait, repository change and exhausted review', () => {
  const { pauseActions } = loadHelpers(FLOW_HTML);
  let run = sddRun();
  let step = paused(run, 'implement', { kind: 'limit_wait', ai: 'codex', reason: 'Codex 5시간 82% 사용', threshold: '5시간 사용 80% 이상이면 차단', resetsAt: NOW + MIN });
  let actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['recheck', 'abort']);
  assert.equal(find(actions, 'recheck').label, '다시 확인');
  assert.equal(find(actions, 'abort').label, '중단');

  run = sddRun();
  step = paused(run, 'implement', { kind: 'repo_changed', before: 'a', after: 'b' });
  actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['continue', 'abort']);
  assert.equal(find(actions, 'continue').label, '계속');
  assert.equal(find(actions, 'continue').via, 'decision');

  run = sddRun();
  step = paused(run, 'final-review', { kind: 'review_exhausted', findings: [], reworkCount: 2, maxRework: 2 });
  actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['proceed', 'extra_rework', 'abort']);
  assert.deepEqual(plain(actions).map((a: any) => a.label), ['진행', '한 번 더', '중단']);

  run = sddRun();
  step = paused(run, 'chat', { kind: 'chat' });
  assert.deepEqual(ids(pauseActions(step, run)), []);
});

test('pause actions: a failure offers retry, skip and abort, and says why skip is off', () => {
  const { pauseActions } = loadHelpers(FLOW_HTML);
  let run = sddRun();
  let step = paused(run, 'chat', { kind: 'failure', error: 'boom' });
  let actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['retry', 'skip', 'abort']);
  assert.deepEqual(plain(actions).map((a: any) => a.label), ['다시 시도', '건너뛰기', '중단']);
  assert.equal(find(actions, 'skip').blocked, null);
  assert.equal(find(actions, 'retry').blocked, null);

  run = sddRun();
  step = paused(run, 'chat', { kind: 'failure', error: 'no tool', permission: true });
  assert.match(find(pauseActions(step, run), 'skip').blocked, /권한 검사 실패/);

  run = sddRun();
  step = paused(run, 'approve', { kind: 'failure', error: 'x' });
  assert.match(find(pauseActions(step, run), 'skip').blocked, /사람 확인/);

  run = sddRun();
  step = paused(run, 'plan', { kind: 'failure', error: 'x' });
  assert.match(find(pauseActions(step, run), 'skip').blocked, /산출물/);
  run.artifacts.push({ id: 'p1', nodeId: 'prior', version: 1, file: 'p.md', kind: 'prior', active: true, createdAt: NOW });
  assert.equal(find(pauseActions(step, run), 'skip').blocked, null);

  run = sddRun();
  step = paused(run, 'implement', { kind: 'failure', error: 'x' });
  assert.match(find(pauseActions(step, run), 'skip').blocked, /구현/);
});

test('pause actions: recovery with a blocked retry, release for unconfirmed calls, worktree-less recovery', () => {
  const { pauseActions } = loadHelpers(FLOW_HTML);
  let run = sddRun();
  let step = paused(run, 'implement', { kind: 'recovery', reason: '허브가 재시작됨' }, { retryBlockedReason: '이전 시도의 커밋을 확인하지 못함' });
  let actions = pauseActions(step, run);
  assert.ok(ids(actions).includes('retry') && ids(actions).includes('skip') && ids(actions).includes('abort'));
  assert.match(find(actions, 'retry').blocked, /이전 시도의 커밋을 확인하지 못함/);
  assert.equal(find(actions, 'release'), undefined);

  run = sddRun();
  step = paused(run, 'implement', { kind: 'failure', error: 'x' }, { attempts: [attempt('unconfirmed', [{ kind: 'process', pid: 123, parentPid: 1, creationTime: null }])] });
  actions = pauseActions(step, run);
  const release = find(actions, 'release');
  assert.ok(release, 'release offered');
  assert.equal(release.via, 'decision');
  assert.ok(release.confirm.length > 0);
  assert.deepEqual(release.handles, ['프로세스 123']);
  assert.match(find(actions, 'retry').blocked, /종료를 확인하지 못함/);

  run = sddRun();
  step = paused(run, 'implement', { kind: 'recovery', reason: 'x' }, { attempts: [attempt('unconfirmed')] });
  const noHandle = find(pauseActions(step, run), 'release');
  assert.ok(noHandle);
  assert.equal(noHandle.handles.length, 0);
  assert.match(noHandle.confirm, /핸들/);

  run = sddRun();
  step = paused(run, 'implement', { kind: 'failure', error: 'x' }, { attempts: [attempt('confirmed')] });
  assert.equal(find(pauseActions(step, run), 'release'), undefined);

  run = sddRun({ worktree: undefined });
  step = paused(run, 'implement', { kind: 'recovery', reason: 'worktree 없음' });
  assert.deepEqual(ids(pauseActions(step, run)), ['abort', 'cleanup']);
});

test('a flow that preflight refuses blocks the run button even when it is available', () => {
  const { runBlockedReasons } = loadHelpers(FLOW_HTML);
  assert.deepEqual(plain(runBlockedReasons({ id: 'sdd', available: true, reasons: [], preflight: ['Claude 구현은 쓸 수 없음'] })), ['Claude 구현은 쓸 수 없음']);
  assert.deepEqual(plain(runBlockedReasons({ id: 'sdd', available: false, reasons: ['허용 조합 없음'], preflight: [] })), ['허용 조합 없음']);
  assert.deepEqual(plain(runBlockedReasons({ id: 'sdd', available: true, reasons: [], preflight: [] })), []);
  assert.ok(runBlockedReasons(undefined).length > 0);
});

test('the chat box locks after sending until the AI answer comes back', () => {
  const { chatComposer } = loadHelpers(FLOW_HTML);
  const run = sddRun({ rev: 3 });
  paused(run, 'chat', { kind: 'chat' });
  assert.equal(chatComposer(run, null).canSend, true);
  const pending = { runId: 'run1', rev: 3 };
  assert.equal(chatComposer(run, pending).canSend, false);
  const answering = sddRun({ rev: 4 });
  answering.steps.chat.status = 'running';
  const busy = plain(chatComposer(answering, pending));
  assert.equal(busy.canSend, false);
  assert.equal(busy.canConfirm, false);
  assert.match(busy.note, /답하는 중/);
  const answered = sddRun({ rev: 5 });
  paused(answered, 'chat', { kind: 'chat' });
  assert.equal(chatComposer(answered, pending).canSend, true);
  const elsewhere = sddRun();
  paused(elsewhere, 'approve', { kind: 'approve', artifactId: 'a', artifactVersion: 1 });
  assert.equal(chatComposer(elsewhere, null).nodeId, null);
});

test('only one function sends flow_decision and the flow socket carries no token', () => {
  assert.equal((FLOW_HTML.match(/'flow_decision'/g) ?? []).length, 1);
  const sockets = [...FLOW_HTML.matchAll(/new WebSocket\(([^)]*)\)/g)];
  assert.equal(sockets.length, 1);
  assert.doesNotMatch(sockets[0][1], /token/);
  assert.match(sockets[0][1], /\/ws\/dashboard/);
});

test('the run history keeps inactive artifacts and decisions, marked as such', () => {
  const { runHistory } = loadHelpers(FLOW_HTML);
  const run = sddRun();
  run.steps.plan.attempts.push({ ...attempt('confirmed'), ai: 'claude', model: 'opus', effort: 'high', outcome: 'completed', endedAt: NOW });
  run.artifacts.push({ id: 'plan-v1', nodeId: 'plan', version: 1, file: 'a.md', kind: 'plan', active: false, createdAt: NOW + 1 });
  run.artifacts.push({ id: 'plan-v2', nodeId: 'plan', version: 2, file: 'b.md', kind: 'plan', active: true, createdAt: NOW + 3 });
  run.decisions.push({ nodeId: 'approve', visit: 1, action: 'reject', comment: '작업 3이 빠졌음', reworkTo: 'plan', active: false, at: NOW + 2 });
  const rows = plain(runHistory(run));
  assert.deepEqual(rows.map((r: any) => r.kind), ['attempt', 'artifact', 'decision', 'artifact']);
  assert.equal(rows[1].active, false);
  assert.match(rows[1].text, /비활성/);
  assert.equal(rows[1].artifactId, 'plan-v1');
  assert.match(rows[2].text, /반려/);
  assert.match(rows[2].text, /작업 3이 빠졌음/);
  assert.match(rows[2].text, /비활성/);
  assert.doesNotMatch(rows[3].text, /비활성/);
});

test('run actions: cancel while running, cleanup and release once finished', () => {
  const { runActions } = loadHelpers(FLOW_HTML);
  assert.deepEqual(ids(runActions(sddRun({ status: 'running' }))), ['cancel']);
  const done = sddRun({ status: 'done', finishedAt: NOW });
  assert.deepEqual(ids(runActions(done)), ['cleanup']);
  assert.equal(find(runActions(done), 'cleanup').blocked, null);
  assert.deepEqual(ids(runActions(sddRun({ status: 'done', finishedAt: NOW, worktree: undefined, branch: undefined }))), []);
  const held = sddRun({ status: 'cancelled', finishedAt: NOW, pauseSeq: 4 });
  held.steps.implement.attempts.push(attempt('unconfirmed', [{ kind: 'codex-turn', threadId: 't', turnId: 'u1' }]));
  const actions = runActions(held);
  assert.deepEqual(ids(actions), ['release', 'cleanup']);
  assert.equal(find(actions, 'release').nodeId, 'implement');
  assert.equal(find(actions, 'release').visit, 4);
  assert.deepEqual(find(actions, 'release').handles, ['Codex 턴 u1']);
  assert.match(find(actions, 'cleanup').blocked, /종료를 확인하지 못한/);
});

test('limit cells show the blocking threshold, not only in the tooltip', () => {
  const { limitView, limitCellText } = loadHelpers(FLOW_HTML);
  const codex = limitCellText(limitView('codex', { fiveHour: { usedPercent: 12, resetsAt: NOW + MIN }, updatedAt: NOW }, 'implement', NOW));
  assert.match(codex, /Codex 5시간 12%\/88%/);
  assert.match(codex, /기준 5시간 사용 80% 이상/);
  const gemini = limitCellText(limitView('gemini', { fiveHour: { usedPercent: 90, resetsAt: NOW + MIN }, sevenDay: { usedPercent: 10, resetsAt: null }, updatedAt: NOW }, 'chat', NOW));
  assert.match(gemini, /차단/);
  assert.match(gemini, /기준 5시간 사용 85% 이상, 대화 단계는 주간 잔여 30% 미만/);
  const unknown = limitCellText(limitView('claude', null, undefined, NOW));
  assert.match(unknown, /확인 불가/);
  assert.match(unknown, /기준 5시간 사용 80% 이상/);
});

test('only calls nobody is watching are warned about; the current call and released ones are not', () => {
  const { openAttempts } = loadHelpers(FLOW_HTML);
  const at = (id: string, termination: string) => ({ ...attempt(termination, [{ kind: 'process', pid: 7, parentPid: 1, creationTime: null }]), id });
  const notes = (attempts: any[], currentAttemptId?: string) =>
    plain(openAttempts({ nodeId: 'chat', status: 'running', attempts, currentAttemptId, reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] }));
  assert.deepEqual(notes([at('a1', 'running')], 'a1'), []);
  const leftover = notes([at('a1', 'running')]);
  assert.equal(leftover.length, 1);
  assert.equal(leftover[0].warn, true);
  assert.deepEqual(leftover[0].handles, ['프로세스 7']);
  assert.equal(notes([at('a1', 'unconfirmed')], 'a2')[0].warn, true);
  const released = notes([at('a1', 'abandoned')]);
  assert.equal(released.length, 1);
  assert.equal(released[0].kind, 'abandoned');
  assert.equal(released[0].warn, false);
  assert.deepEqual(notes([at('a1', 'confirmed'), at('a2', 'n/a')]), []);
});

test('every definition error code has Korean wording', () => {
  const { DEF_ERROR_TEXT } = loadHelpers(FLOW_HTML, ['DEF_ERROR_TEXT']);
  const source = fs.readFileSync(new URL('../src/flow/definition.ts', import.meta.url), 'utf8');
  const union = source.slice(source.indexOf('export type DefErrorCode'), source.indexOf(';', source.indexOf('export type DefErrorCode')));
  const codes = [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  assert.ok(codes.length >= 19);
  assert.deepEqual(Object.keys(DEF_ERROR_TEXT).sort(), [...codes].sort());
  assert.equal(DEF_ERROR_TEXT.no_start, '시작 노드가 없습니다');
  assert.equal(DEF_ERROR_TEXT.multiple_end, '끝 노드가 여러 개입니다');
});

test('a new node id follows the kind and skips taken ids regardless of case', () => {
  const { nextNodeId } = loadHelpers(FLOW_HTML);
  assert.equal(nextNodeId('review', [{ id: 'chat' }]), 'review');
  assert.equal(nextNodeId('implement', [{ id: 'implement' }]), 'implement-2');
  assert.equal(nextNodeId('implement', [{ id: 'Implement' }, { id: 'IMPLEMENT-2' }]), 'implement-3');
  assert.equal(nextNodeId('chat', []), 'chat');
  assert.equal(nextNodeId('chat', undefined), 'chat');
});

test('a new node takes the first AI that has a combo, falls back to claude, and approve/report get none', () => {
  const { newNode } = loadHelpers(FLOW_HTML);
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

test('short model names and role texts', () => {
  const { shortModel, roleText, roleListText, comboText } = loadHelpers(FLOW_HTML);
  const neon = { ai: 'gemini', model: 'gemini-4-neon-medium' };
  const opus = { ai: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
  const sol = { ai: 'codex', model: 'gpt-6.2-sol' };
  assert.equal(shortModel('gemini-4-neon-high'), 'Neon');
  assert.equal(shortModel(sol.model), 'Sol');
  assert.equal(shortModel(opus.model), 'Opus');
  assert.equal(shortModel('gpt-6.2'), 'gpt-6.2');
  assert.equal(roleListText([neon, opus]), 'Neon medium → Opus medium');
  assert.equal(roleText(sol), 'Sol');
  assert.equal(roleText({ ...sol, effort: 'high' }), 'Sol high');
  assert.equal(roleText({ ai: 'claude' }), 'Claude');
  const node = { id: 'chat', kind: 'chat', label: '대화', roles: [neon, opus, sol] };
  assert.equal(comboText(node), '대화 · Neon medium 외 2');
});

test('the picker lists every model of the AIs that are on, then the extra combinations', () => {
  const { modelRows, roleChipsHtml } = loadHelpers(FLOW_HTML);
  const astra = { model: 'gpt-6.3-astra', effort: 'high' };
  const ultra = { ...astra, effort: 'ultra' };
  const custom = { model: 'my-model', effort: 'high' };
  const opus = { model: 'opus', effort: 'medium' };
  const neon = { model: 'gemini-4-neon-high', effort: 'high' };
  const meta = {
    models: {
      codex: { list: [{ name: 'GPT-6.3-Astra', options: [astra, astra] }], readAt: NOW },
      claude: { list: [{ name: 'Claude Opus', options: [opus] }], readAt: NOW },
      gemini: { list: [{ name: 'Neon', options: [neon] }], readAt: NOW },
    },
    combos: { codex: [custom, astra, ultra], gemini: [neon] },
    disabledAis: ['gemini'],
  };
  const choice = (role: { model: string; effort: string }) => ({ ...role, disabled: false, why: '' });
  assert.deepEqual(plain(modelRows(meta, {})), [
    { ai: 'claude', name: 'Claude Opus', options: [choice(opus)] },
    { ai: 'codex', name: 'GPT-6.3-Astra', options: [choice(astra), choice(ultra)] },
    { ai: 'codex', name: 'my-model', options: [choice(custom)] },
  ]);
  const html = roleChipsHtml([{ ai: 'codex', ...astra }], 'roles', meta);
  assert.match(html, /aria-pressed="true"[^>]*>high<\/button>/);
  assert.match(html, /GPT-6\.3-Astra[^]*>ultra<\/button>[^]*my-model/);
  assert.doesNotMatch(html, /Gemini|Neon/);

  const neonLow = { model: 'gemini-4-neon-low', effort: 'low' };
  const gemini = {
    ...meta, disabledAis: [],
    models: { ...meta.models, gemini: { list: [], readAt: NOW } },
    combos: { ...meta.combos, gemini: [neon, neonLow, neonLow] },
  };
  assert.deepEqual(plain(modelRows(gemini, {}).filter(({ ai }: { ai: string }) => ai === 'gemini')), [
    { ai: 'gemini', name: neon.model, options: [choice(neon)] },
    { ai: 'gemini', name: neonLow.model, options: [choice(neonLow)] },
  ]);
  assert.deepEqual(plain(modelRows({ ...gemini, models: meta.models }, {}).filter(({ ai }: { ai: string }) => ai === 'gemini')), [
    { ai: 'gemini', name: 'Neon', options: [choice(neon), choice(neonLow)] },
  ]);
});

test('an older model with the same short name shows its version', () => {
  const { setKnownModels, roleText } = loadHelpers(FLOW_HTML);
  const role = (ai: string, model: string, effort = 'high') => ({ ai, model, effort });
  const astra = role('codex', 'gpt-6.3-astra');
  const older = role('codex', 'gpt-6.2-astra');
  const efforts = ['low', 'medium', 'high', 'xhigh'];
  const neon = efforts.map((effort) => role('gemini', 'gemini-4-neon-' + effort, effort));
  const oldNeon = role('gemini', 'gemini-3.1-neon-high');
  setKnownModels({
    codex: { list: [{ name: 'GPT-6.3-Astra', options: [astra] }, { name: 'GPT-6.2-Astra', options: [older] }], readAt: NOW },
    gemini: { list: [{ name: 'Neon', options: neon }, { name: 'Neon 3.1', options: [oldNeon] }], readAt: NOW },
  });
  assert.equal(roleText(astra), 'Astra high');
  assert.equal(roleText(older), 'Astra 6.2 high');
  assert.equal(roleText(role('codex', 'gpt-6.1-astra')), 'Astra 6.1 high');
  assert.deepEqual(neon.map(roleText), efforts.map((effort) => 'Neon ' + effort));
  assert.equal(roleText(oldNeon), 'Neon 3.1 high');
  setKnownModels(null);
  assert.equal(roleText(astra), 'Astra high');
  assert.equal(roleText(older), 'Astra high');
});

test('a failed list still offers the last one and says why', () => {
  const { roleChipsHtml } = loadHelpers(FLOW_HTML);
  const error = 'Command failed: C:/Users/test/agy.exe models\n<stderr>';
  const meta = { models: { gemini: { readAt: NOW, error, list: [
    { name: 'Neon', options: [{ model: 'gemini-4-neon-high', effort: 'high' }] },
  ] } } };
  const html = roleChipsHtml([], 'roles', meta);
  assert.match(html, /Gemini[^]*Neon[^]*data-role-add="[^"]+"[^>]*>high<\/button>/);
  assert.match(html, /title="Command failed: C:\/Users\/test\/agy\.exe models\n&lt;stderr&gt;">목록을 읽지 못해 마지막 목록을 보여 줍니다: Command failed: C:\/Users\/test\/agy\.exe models<\/div>/);
  assert.match(html, /목록 다시 읽기[^]*읽은 시각/);
  const busy = { models: { gemini: { ...meta.models.gemini, error: 'EBUSY: resource busy <reader>' } } };
  assert.match(roleChipsHtml([], 'roles', busy), /목록을 읽지 못해 마지막 목록을 보여 줍니다: EBUSY: resource busy &lt;reader&gt;<\/div>/);
});

test('a failed first read says why while no previous model list exists', () => {
  const { roleChipsHtml } = loadHelpers(FLOW_HTML);
  const opts = { models: { gemini: { readAt: null, list: [], error: '모델 파일이 잠겼습니다' } } };
  const html = roleChipsHtml([], 'roles', opts);
  assert.match(html, /Gemini[^]*목록을 읽지 못했습니다: 모델 파일이 잠겼습니다<\/div>/);
  assert.doesNotMatch(html, /마지막 목록을 보여 줍니다|data-role-add=/);
});

test('a model that left the list is marked, an unread list marks nothing', () => {
  const { roleChipsHtml } = loadHelpers(FLOW_HTML);
  const missing = { ai: 'codex', model: 'gpt-6.1-astra', effort: 'high' };
  const custom = { ai: 'codex', model: 'my-model', effort: 'high' };
  const opts = { combos: { codex: [custom] }, models: { codex: { list: [], readAt: NOW } } };
  const html = roleChipsHtml([missing, custom], 'roles', opts);
  assert.match(html, /class="chip x warning"[^>]*title="gpt-6\.1-astra high\n이 PC의 모델 목록에 없는 모델"/);
  assert.match(html, /class="chip x"[^>]*title="my-model high"/);
  assert.doesNotMatch(roleChipsHtml([missing], 'roles', { ...opts, models: { codex: { list: [], readAt: null } } }), /이 PC의 모델 목록에 없는 모델/);
});

test('role list edits keep order, skip duplicates and stop at five', () => {
  const { addRole, removeRole, moveRole, roleChipsHtml } = loadHelpers(FLOW_HTML);
  const roles = Array.from({ length: 5 }, (_, i) => ({ ai: 'codex', model: `model-${i}`, effort: 'high' }));
  const four = roles.slice(0, 4);
  assert.deepEqual(plain(addRole(four, { ...roles[0] })), four);
  assert.deepEqual(plain(addRole(four, roles[4])), roles);
  assert.deepEqual(plain(addRole(roles, { ai: 'claude' })), roles);
  assert.deepEqual(plain(removeRole(four, 1)), [roles[0], roles[2], roles[3]]);
  assert.deepEqual(plain(moveRole(four, 0, 2)), [roles[1], roles[2], roles[0], roles[3]]);
  assert.deepEqual(plain(moveRole(four, 3, 0)), [roles[3], roles[0], roles[1], roles[2]]);
  assert.deepEqual(four, roles.slice(0, 4), 'the original stays in order');
  const html = roleChipsHtml([{ ai: 'claude' }, roles[0], { ai: 'gemini' }], 'roles', { combos: {}, writes: false });
  assert.match(html, /class="chip c" draggable="true"/);
  assert.match(html, /class="chip x" draggable="true"/);
  assert.match(html, /class="chip g" draggable="true"/);
  assert.match(html, /✕.*→.*\+ 모델/);
});

test('gemini is not offered for writing lists without full access or a measured write', () => {
  const { modelRows, roleChipsHtml } = loadHelpers(FLOW_HTML);
  const combos = {
    claude: [{ model: 'claude-opus-5-5', effort: 'medium' }],
    codex: [{ model: 'gpt-6.2-sol', effort: 'high' }],
    gemini: [{ model: 'gemini-4-neon-high', effort: 'high' }],
  };
  const opts = { writes: true, allowFullAccess: true, geminiWrite: false };
  const choices = (over = {}) => plain(modelRows({ combos }, { ...opts, ...over }).flatMap(
    ({ ai, options }: any) => options.map((option: any) => ({ ai, ...option })),
  ));
  assert.deepEqual(choices(), [
    { ai: 'claude', ...combos.claude[0], disabled: false, why: '' },
    { ai: 'codex', ...combos.codex[0], disabled: false, why: '' },
    { ai: 'gemini', ...combos.gemini[0], disabled: true, why: 'Gemini 구현 쓰기를 실측으로 확인하지 못함' },
  ]);
  assert.ok(choices({ allowFullAccess: false, geminiWrite: true })
    .every((c: any) => c.disabled && c.why === '구현 전체 권한이 꺼져 있음'));
  assert.ok(choices({ writes: false, allowFullAccess: false }).every((c: any) => !c.disabled));
  assert.ok(choices({ geminiWrite: true }).every((c: any) => !c.disabled));
  assert.match(roleChipsHtml([], 'roles', { ...opts, combos }), /disabled[^>]*>[^]*Gemini 구현 쓰기를 실측으로 확인하지 못함/);
});

test('applyRoles writes each path and drops empty optional lists', () => {
  const { applyRoles } = loadHelpers(FLOW_HTML);
  const roles = [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }];
  const lowerTierRoles = [{ ai: 'claude' }];
  const node = {
    kind: 'implement', roles: [], implement: {
      tiers: { roles: { 하: lowerTierRoles } }, taskReview: { reviewers: [[]], fixRounds: [{ upTo: 1, by: 'same' }, { upTo: 3, by: 'tierUp' }] },
      helpers: [{ roles: [] }], askable: [{ roles: [] }], loop: {},
    },
  };
  const paths = [
    'roles', 'implement.tiers.roles.상', 'implement.fixAll', 'implement.taskReview.reviewers[0]',
    'implement.taskReview.recheck', 'implement.taskReview.fixRounds[1]', 'implement.helpers[0].roles',
    'implement.askable[0].roles', 'implement.loop.judge',
  ];
  const edited = paths.reduce((n, field) => applyRoles(n, field, roles), node);
  assert.deepEqual(plain(edited), {
    kind: 'implement', roles, implement: {
      tiers: { roles: { 하: lowerTierRoles, 상: roles } }, fixAll: roles,
      taskReview: { reviewers: [roles], recheck: roles, fixRounds: [{ upTo: 1, by: 'same' }, { upTo: 3, by: roles }] },
      helpers: [{ roles }], askable: [{ roles }], loop: { judge: roles },
    },
  });
  const cleared = ['roles', 'implement.tiers.roles.상', 'implement.fixAll', 'implement.taskReview.recheck', 'implement.taskReview.fixRounds[1]', 'implement.loop.judge']
    .reduce((n, field) => applyRoles(n, field, []), edited);
  assert.deepEqual(plain(cleared.roles), []);
  assert.deepEqual(plain(cleared.implement.tiers.roles), { 하: lowerTierRoles });
  assert.deepEqual(plain(edited.implement.tiers.roles), { 하: lowerTierRoles, 상: roles });
  const withoutTierRoles = { ...node, implement: { ...node.implement, tiers: {} } };
  assert.equal('roles' in applyRoles(withoutTierRoles, 'implement.tiers.roles.상', []).implement.tiers, false);
  assert.deepEqual(plain(applyRoles(withoutTierRoles, 'implement.tiers.roles.상', roles).implement.tiers.roles), { 상: roles });
  const namedTier = applyRoles(withoutTierRoles, 'implement.tiers.roles.__proto__', roles).implement.tiers.roles;
  assert.equal(Object.hasOwn(namedTier, '__proto__'), true);
  assert.deepEqual(plain(namedTier.__proto__), roles);
  assert.deepEqual(plain(cleared.implement.taskReview.fixRounds[1]), { upTo: 3, by: [] });
  assert.equal('fixAll' in cleared.implement, false);
  assert.equal('recheck' in cleared.implement.taskReview, false);
  assert.equal('judge' in cleared.implement.loop, false);
  assert.equal(node.implement.taskReview.fixRounds[1].by, 'tierUp');
  assert.deepEqual(plain(applyRoles({ kind: 'implement', roles }, 'implement.fixAll', roles).implement), { mode: 'sequential', fixAll: roles });
});

test('an old definition opened for editing is not dirty', () => {
  const { startEdit, isDirty, editSaveBody } = loadHelpers(FLOW_HTML);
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
  const { startEdit, isDirty, applyConductor, editSaveBody } = loadHelpers(FLOW_HTML);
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

test('node forms show a role list instead of ai, model and effort', () => {
  const { formFieldsFor } = loadHelpers(FLOW_HTML);
  for (const kind of ['chat', 'write', 'implement', 'review']) {
    const fields = formFieldsFor(kind);
    assert.ok(fields.includes('roles'), kind);
    assert.ok(!fields.some((field: string) => ['ai', 'model', 'effort'].includes(field)), kind);
  }
  for (const kind of ['approve', 'report']) assert.ok(!formFieldsFor(kind).includes('roles'), kind);
  assert.ok(!formFieldsFor('implement').includes('reviewEach'));
});

test('old and new node shapes read the same in settings rows, chat and limits', () => {
  const { settingsRows, nodeAiOf, chatComposer, limitKindFor } = loadHelpers(FLOW_HTML);
  const first = { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
  const reviewer = { ai: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
  const legacy = { id: 'impl', kind: 'implement', ...first, implement: { mode: 'parallel', reviewEach: { ...reviewer, maxRework: 3 } } };
  const stored = { id: 'impl', kind: 'implement', roles: [first], implement: { mode: 'parallel', taskReview: { reviewers: [[reviewer]], maxRework: 3 } } };
  const conductor = { roles: [reviewer] };
  const rows = plain(settingsRows({ conductor }, stored));
  assert.deepEqual(rows, plain(settingsRows({ conductor }, legacy)));
  assert.deepEqual(Object.fromEntries(rows), {
    종류: '구현', 담당: 'Sol high', 방식: '동시에 · 최대 3', '작업마다 리뷰': '검토자 1명 · 되돌림 3회', 지휘자: 'Opus medium', '실패 시': '멈추고 묻기', 지시문: '기본 지시문',
  });
  const loop = { ...stored, roles: [first, reviewer], implement: { mode: 'loop', loop: { maxRounds: 5 } } };
  assert.deepEqual(plain(settingsRows({}, loop)).find(([k]: string[]) => k === '반복'), ['반복', '최대 5바퀴']);
  const tiered = { ...stored, implement: { ...stored.implement, tiers: { order: ['하', '중', '상'] } } };
  assert.deepEqual(plain(settingsRows({}, tiered)).find(([k]: string[]) => k === '등급'), ['등급', '3개']);
  for (const node of [legacy, stored, loop]) {
    assert.equal(nodeAiOf(node), 'codex');
    assert.equal(limitKindFor(node, 'codex'), 'implement');
    const chat = { ...node, id: 'chat', kind: 'chat' };
    const run = { id: 'run', current: 'chat', definition: { nodes: [chat] }, steps: { chat: { status: 'running' } } };
    assert.match(chatComposer(run, null).note, /^Codex가 답하는 중/);
  }
  assert.equal(limitKindFor(loop, 'claude'), 'implement', 'fallback AI uses the current node kind too');
  assert.equal(limitKindFor(loop, 'gemini'), undefined);
});

test('the chat box names the AI that is answering, not the first of the list', () => {
  const { chatComposer } = loadHelpers(FLOW_HTML);
  const note = (attempts: unknown[], currentAttemptIds?: string[]) => {
    const node = { id: 'chat', kind: 'chat', roles: [NEON, OPUS] };
    const run = { id: 'run', current: 'chat', definition: { nodes: [node] }, steps: { chat: { status: 'running', attempts, currentAttemptIds } } };
    return chatComposer(run, null).note.split('가 ')[0];
  };
  const ended = { ...attempt('confirmed'), ...OPUS, id: 'a1', outcome: 'completed' };
  const calling = { ...attempt('running'), ...SOL, id: 'a2' };
  const helper = { ...attempt('running'), ...OPUS, id: 'a3', side: true };
  assert.equal(note([ended, calling, helper], ['a2']), 'Codex');
  assert.equal(note([ended, calling, helper]), 'Codex');
  assert.equal(note([{ ...ended, ...SOL }], ['a1']), 'Codex', 'its answer is being saved');
  assert.equal(note([ended]), 'Gemini', 'the next call has not been made yet');
  assert.equal(note([]), 'Gemini');
});

test('edit selection keeps only a node present in the flow', () => {
  const { editSelection } = loadHelpers(FLOW_HTML);
  const edit = { nodes: [{ id: 'chat' }] };
  assert.equal(editSelection(edit, null), null);
  assert.equal(editSelection(edit, 'deleted'), null);
  assert.equal(editSelection(edit, 'chat'), 'chat');
});

test('a saved node reopens as it was', () => {
  const { addRole, applyRoles, applyConductor, editSaveBody, newNode, startEdit, isDirty } = loadHelpers(FLOW_HTML);
  const claude = { ai: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
  const roles = addRole(addRole([], { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }), claude);
  const node = applyRoles(newNode('chat', [], {}, 0), 'roles', roles);
  const edit = startEdit({ nodes: [node], edges: [] }, { name: 'A', hash: 'none' });
  applyConductor(edit, addRole([], claude), false);
  const saved = prepareEntry({ id: 'flow-a', ...plain(editSaveBody(edit)) });
  assert.ok(saved.ok, JSON.stringify(saved));
  const reopened = startEdit(saved.entry, { ...saved.entry, hash: 'h1' });
  assert.equal(isDirty(reopened), false);
  assert.deepEqual(plain(reopened.nodes[0]), plain(node));
  assert.deepEqual(plain(reopened.conductor), plain(edit.conductor));
});

test('a bad_value row carries the message', () => {
  const { issueRows, DEF_ERROR_TEXT } = loadHelpers(FLOW_HTML, ['DEF_ERROR_TEXT']);
  const message = 'implement.taskReview.fixRounds must end at maxRework.';
  const [row] = issueRows([{ code: 'bad_value', nodeId: 'impl', message }], {}, [{ id: 'impl', label: '구현' }]);
  assert.equal(row.text, `${DEF_ERROR_TEXT.bad_value} — ${message}`);
});

test('while editing, the panel reads the rework target from the reject line, not the stored field', () => {
  const { withLineRework } = loadHelpers(FLOW_HTML);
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
  const { isDirty, editSnapshot } = loadHelpers(FLOW_HTML);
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
  const { nodeErrorMap } = loadHelpers(FLOW_HTML);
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
  const { nodeErrorMap } = loadHelpers(FLOW_HTML);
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

test('a review with no reject line saves, and one with a broken line is a blocking error, in Korean', () => {
  const { issueRows } = loadHelpers(FLOW_HTML);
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
  const { nodeErrorMap, issueRows } = loadHelpers(FLOW_HTML);
  const input: EntryInput = chain(['chat'], ['final-review']);
  Object.assign((input.nodes as any[])[1], { kind: 'approve', label: 'Final review' });
  const errors = refused(input);
  const map = plain(nodeErrorMap(errors, {}));
  assert.equal(map['final-review'], 'error');
  const rows = plain(issueRows(errors, {}, input.nodes));
  const row = rows.find((r: any) => r.code === 'missing_field' && r.nodeId === 'final-review');
  assert.deepEqual(row, {
    level: 'error', code: 'missing_field', nodeId: 'final-review', where: 'Final review', text: '필수 값이 비었습니다(예: 사람 확인의 되돌릴 단계)',
  });
  assert.ok(rows.every((r: any) => r.level === 'error'));
});

test('a cycle is a blocking error for the whole flow, while the nodes it breaks are marked red', () => {
  const { nodeErrorMap, issueRows } = loadHelpers(FLOW_HTML);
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
    level: 'error', code: 'cycle', nodeId: null, where: '작업 루틴 전체', text: '다음 선이 고리를 만듭니다',
  });
  // implement gets a merge error and report an orphan error; the cycle itself has no node.
  assert.deepEqual(plain(nodeErrorMap(errors, {})), { implement: 'error', report: 'error' });
});

test('a combination outside the policy saves and comes back as a yellow warning on that node', () => {
  const { nodeErrorMap, issueRows, warningNotice } = loadHelpers(FLOW_HTML);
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
  assert.equal(warningNotice(warnings, input.nodes), ' — 경고 1건(실행 전에 확인하세요): Implement: 모델 목록을 아직 읽지 못해 not-allowed high를 확인할 수 없음');
  assert.equal(warningNotice({}, input.nodes), '');
});

test('a combination warning names the model', () => {
  const { issueRows } = loadHelpers(FLOW_HTML);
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
  const { issueRows, warningNotice } = loadHelpers(FLOW_HTML);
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
  assert.match(warningNotice({ implement: warnings.implement }, input.nodes), /Codex\(GPT\)가 꺼져 있음/);
});

test('issue rows fall back to the hub message, name removed nodes, and keep errors before warnings', () => {
  const { issueRows, warningNotice } = loadHelpers(FLOW_HTML);
  const nodes = [{ id: 'a', kind: 'chat', label: '' }, { id: '__proto__', kind: 'write', label: 'Proto' }];
  const rows = plain(issueRows(
    [{ code: 'new_code', nodeId: 'a', message: 'Something new.' }, { code: 'bad_value', nodeId: 'gone', message: 'x' }, { code: 'constructor', message: 'Hub text.' }],
    // Parsed like the hub's JSON body, where "__proto__" is an own key.
    JSON.parse('{"_flow":[{"code":"combo_not_allowed","message":"flow-level"}],"__proto__":[{"code":"combo_not_allowed","message":"z"}]}'),
    nodes,
  ));
  assert.deepEqual(rows.map((r: any) => [r.level, r.nodeId, r.where, r.text]), [
    ['error', 'a', 'a', 'Something new.'],
    ['error', null, 'gone (지운 노드)', '값이 허용 범위를 벗어났습니다 — x'],
    ['error', null, '작업 루틴 전체', 'Hub text.'],
    ['warning', null, '작업 루틴 전체', '허용된 모델·effort 조합이 아닙니다(경고)'],
    ['warning', '__proto__', 'Proto', '허용된 모델·effort 조합이 아닙니다(경고)'],
  ]);
  assert.deepEqual(plain(issueRows(undefined, undefined, nodes)), []);
  const many = { a: [1, 2, 3].map(() => ({ code: 'combo_not_allowed', nodeId: 'a', message: 'm' })) };
  assert.match(warningNotice(many, nodes), /경고 3건.* 외 1건$/);
});

test('a node added after removing a marked node does not take its id or its marks', () => {
  const { reservedNodes, newNode, nodeErrorMap } = loadHelpers(FLOW_HTML);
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
  const { startEdit, isDirty, toEditShape } = loadHelpers(FLOW_HTML);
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
  const { startEdit, needsLeaveConfirm } = loadHelpers(FLOW_HTML);
  assert.equal(needsLeaveConfirm(null), false);
  const edit = startEdit({ id: 'flow-a', name: 'A', nodes: [{ id: 'chat', kind: 'chat', label: 'C', x: 0, y: 0, ai: 'claude' }], edges: [] }, { id: 'flow-a', name: 'A', hash: 'h' });
  assert.equal(needsLeaveConfirm(edit), false);
  edit.errors = [{ code: 'cycle', message: 'x' }];
  edit.hash = 'h2';
  assert.equal(needsLeaveConfirm(edit), false, 'save errors and a new hash are not changes');
  edit.name = 'B';
  assert.equal(needsLeaveConfirm(edit), true);
  edit.name = 'A';
  edit.nodes[0].x = 40;
  assert.equal(needsLeaveConfirm(edit), true);
});

test('leaving is refused while a save or reload is out, asks with changes, and is free otherwise', () => {
  const { startEdit, leaveCheck } = loadHelpers(FLOW_HTML);
  assert.equal(leaveCheck(null, false), 'free');
  assert.equal(leaveCheck(null, true), 'free', 'no edit, nothing to wait for');
  const edit = startEdit({ id: 'flow-a', name: 'A', nodes: [], edges: [] }, { id: 'flow-a', name: 'A', hash: 'h' });
  assert.equal(leaveCheck(edit, false), 'free');
  assert.equal(leaveCheck(edit, true), 'busy', 'an unchanged edit still waits for its save');
  edit.name = 'B';
  assert.equal(leaveCheck(edit, false), 'confirm');
  assert.equal(leaveCheck(edit, true), 'busy');
});

test('the node form shows the rows each kind takes', () => {
  const { formFieldsFor, onFailModes } = loadHelpers(FLOW_HTML);
  const fields = (kind: string) => plain(formFieldsFor(kind));
  assert.deepEqual(fields('chat'), ['label', 'roles', 'instruction', 'onFail', 'chat.aiStarts']);
  assert.deepEqual(fields('write'), ['label', 'roles', 'instruction', 'onFail', 'write.plan']);
  assert.deepEqual(fields('implement'), ['label', 'roles', 'instruction', 'onFail', 'implement.mode', 'fullAccess']);
  assert.deepEqual(fields('review'), ['label', 'roles', 'instruction', 'onFail', 'review.target', 'reworkTo']);
  assert.deepEqual(plain(formFieldsFor('review', { review: { reworkTo: 'plan' } })),
    ['label', 'roles', 'instruction', 'onFail', 'review.target', 'review.maxRework', 'reworkTo'], 'a count only when work goes back');
  assert.deepEqual(fields('approve'), ['label', 'onFail', 'reworkTo'], 'no AI row on a person step');
  assert.deepEqual(fields('report'), ['label', 'onFail'], 'the hub writes the report');
  assert.deepEqual(plain(onFailModes('approve')), ['ask', 'retry'], 'approval cannot be skipped');
  assert.deepEqual(plain(onFailModes('implement')), ['ask', 'retry', 'skip']);
});

test('model and effort pick from the allowed combos and keep a stored value outside them', () => {
  const { comboOptions } = loadHelpers(FLOW_HTML);
  const combos = {
    codex: [{ model: 'gpt-5', effort: 'high' }, { model: 'gpt-5', effort: 'low' }, { model: 'gpt-mini', effort: 'medium' }],
    claude: [],
  };
  const values = (items: any[]) => plain(items).map((it: any) => it.value);
  assert.deepEqual(values(comboOptions(combos, { ai: 'codex' }, 'model')), ['', 'gpt-5', 'gpt-mini']);
  assert.equal(plain(comboOptions(combos, { ai: 'codex' }, 'model'))[0].text, '기본값(비움)');
  assert.deepEqual(values(comboOptions(combos, { ai: 'codex' }, 'effort')), ['', 'high', 'low', 'medium'], 'no model: every effort');
  assert.deepEqual(values(comboOptions(combos, { ai: 'codex', model: 'gpt-5' }, 'effort')), ['', 'high', 'low'], 'efforts of the chosen model');
  assert.deepEqual(values(comboOptions(combos, { ai: 'codex', model: 'old' }, 'effort')), ['', 'high', 'low', 'medium'], 'a model outside the list offers every effort');
  const outside = plain(comboOptions(combos, { ai: 'codex', model: 'old' }, 'model'));
  assert.deepEqual(outside.at(-1), { value: 'old', text: 'old (허용 목록 밖)' });
  assert.deepEqual(values(comboOptions(combos, { ai: 'claude' }, 'model')), ['']);
  assert.deepEqual(values(comboOptions(undefined, { ai: 'codex', effort: 'x' }, 'effort')), ['', 'x']);
  assert.deepEqual(values(comboOptions({ constructor: [{ model: 'm', effort: 'e' }] }, { ai: 'constructor' }, 'model')), [''], 'not an AI name');
});

test('form values go into the node; an emptied field loses its key', () => {
  const { applyFormValue } = loadHelpers(FLOW_HTML);
  const chat = { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex', model: 'gpt-5', effort: 'high' };
  const set = (node: any, ...pairs: Array<[string, unknown]>) => plain(pairs.reduce((n, [f, v]) => applyFormValue(n, f, v), node));

  assert.deepEqual(set(chat, ['label', 'Talk'], ['instruction', 'be brief']),
    { ...chat, label: 'Talk', instruction: 'be brief' });
  assert.equal(set(chat, ['label', '']).label, '', 'the file needs a label string, so it stays');
  assert.deepEqual(set(chat, ['model', ''], ['effort', '']), { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex' });
  assert.deepEqual(set({ ...chat, instruction: 'x' }, ['instruction', '   ']), chat);
  assert.deepEqual(set(chat, ['ai', 'claude']), { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'claude' }, 'another AI drops the old model and effort');
  assert.deepEqual(set(chat, ['ai', 'codex']), chat, 'the same AI keeps them');
  assert.equal(applyFormValue(chat, 'ai', 'gpt'), chat, 'unknown AI is ignored');
  assert.equal(applyFormValue(chat, 'nope', 'x'), chat);
  assert.notEqual(applyFormValue(chat, 'label', 'Talk'), chat, 'a new node, the old one untouched');
  assert.equal(chat.label, 'Chat');

  // Failure handling: ask is the default, so it is no key.
  const retry = set(chat, ['onFail.mode', 'retry']);
  assert.deepEqual(retry.onFail, { mode: 'retry', times: 1 });
  assert.deepEqual(set(retry, ['onFail.times', '9']).onFail, { mode: 'retry', times: 5 });
  assert.deepEqual(set(retry, ['onFail.times', '0']).onFail, { mode: 'retry', times: 1 });
  assert.deepEqual(set(retry, ['onFail.times', '2.6']).onFail, { mode: 'retry', times: 3 });
  assert.equal('onFail' in set({ ...chat, onFail: { mode: 'retry', times: 4 } }, ['onFail.times', '']), false, 'retry needs a count; emptied, it falls back to ask');
  assert.equal('onFail' in set(retry, ['onFail.times', '  ']), false);
  assert.deepEqual(set(retry, ['onFail.times', 'abc']).onFail, { mode: 'retry', times: 1 });
  assert.deepEqual(set({ ...chat, onFail: { mode: 'retry', times: 4 } }, ['onFail.mode', 'retry']).onFail, { mode: 'retry', times: 4 });
  assert.equal('onFail' in set(retry, ['onFail.mode', 'ask']), false);
  assert.deepEqual(set(chat, ['onFail.mode', 'skip']).onFail, { mode: 'skip' });
  assert.equal(set(chat, ['onFail.times', '3']).onFail, undefined, 'no count without retry');

  // Person steps and the report run no AI.
  const approve = { id: 'approve', kind: 'approve', label: 'OK', x: 0, y: 0 };
  assert.equal(applyFormValue(approve, 'onFail.mode', 'skip'), approve, 'approval cannot be skipped');
  assert.deepEqual(set(approve, ['onFail.mode', 'retry']).onFail, { mode: 'retry', times: 1 });
  for (const kind of ['approve', 'report']) {
    const n = { id: kind, kind, label: kind, x: 0, y: 0 };
    for (const [field, value] of [['ai', 'codex'], ['model', 'm'], ['effort', 'e'], ['instruction', 'i']] as const) {
      assert.equal(applyFormValue(n, field, value), n, `${kind} takes no ${field}`);
    }
  }

  // Plan output belongs to write steps only.
  const write = { id: 'plan', kind: 'write', label: 'Plan', x: 0, y: 0, ai: 'claude' };
  assert.deepEqual(set(write, ['write.plan', true]).write, { plan: true });
  assert.equal('write' in set({ ...write, write: { plan: true } }, ['write.plan', false]), false);
  assert.equal(applyFormValue(chat, 'write.plan', true), chat);

  // Per-task review on implement steps.
  const impl = { id: 'implement', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'codex' };
  const on = set(impl, ['reviewEach', true]);
  assert.deepEqual(on.implement, { mode: 'sequential', reviewEach: { ai: 'codex' } });
  assert.deepEqual(set(on, ['reviewEach.ai', 'claude'], ['reviewEach.model', 'opus'], ['reviewEach.effort', 'high'], ['reviewEach.maxRework', '7']).implement,
    { mode: 'sequential', reviewEach: { ai: 'claude', model: 'opus', effort: 'high', maxRework: 5 } });
  const full = set(on, ['reviewEach.model', 'gpt-5'], ['reviewEach.maxRework', '3']);
  assert.deepEqual(set(full, ['reviewEach.model', ''], ['reviewEach.maxRework', '']).implement, { mode: 'sequential', reviewEach: { ai: 'codex' } });
  assert.deepEqual(set(full, ['reviewEach.ai', 'gemini']).implement.reviewEach, { ai: 'gemini', maxRework: 3 }, 'another AI drops the old model');
  assert.deepEqual(set(full, ['reviewEach.maxRework', '-2']).implement.reviewEach.maxRework, 0);
  assert.equal('implement' in set(full, ['reviewEach', false]), false, 'nothing left but the mode, so no key');
  assert.deepEqual(set(impl, ['reviewEach', true], ['reviewEach', false]), impl, 'on and off again is the node it was');
  assert.deepEqual(set(full, ['reviewEach', true]).implement, full.implement, 'turning on again keeps the settings');
  assert.equal(applyFormValue(impl, 'reviewEach.model', 'x'), impl, 'no per-task review to set');
  assert.equal(applyFormValue(chat, 'reviewEach', true), chat);

  // Review rework count; the reject line, not the form, sets reworkTo.
  const review = { id: 'review', kind: 'review', label: 'Review', x: 0, y: 0, ai: 'codex' };
  assert.deepEqual(set(review, ['review.maxRework', '3']).review, { maxRework: 3 });
  assert.deepEqual(set({ ...review, review: { reworkTo: 'implement', maxRework: 3 } }, ['review.maxRework', '']).review, { reworkTo: 'implement' });
  assert.deepEqual(set(review, ['review.maxRework', '3'], ['review.maxRework', '']), review, 'a count typed and cleared leaves no placeholder');
  assert.deepEqual(set(review, ['review.maxRework', '10']).review.maxRework, 5);
  assert.equal(set(review, ['review.maxRework', 'x']).review, undefined);
  assert.equal(applyFormValue(chat, 'review.maxRework', '3'), chat);
  assert.deepEqual(set({ ...review, review: { target: 'diff' } }, ['review.maxRework', '3'], ['review.maxRework', '']).review, { target: 'diff' });

  assert.deepEqual(set(review, ['review.target', 'diff']).review, { target: 'diff' });
  assert.equal(applyFormValue(review, 'review.target', 'other'), review);
  assert.equal(applyFormValue(chat, 'review.target', 'diff'), chat);
  assert.deepEqual(set(chat, ['chat.aiStarts', false]).chat, { aiStarts: false });
  assert.equal(applyFormValue(review, 'chat.aiStarts', true), review);
});

test('a node edited through the form still passes the hub shape check', async () => {
  const { applyFormValue, newNode } = loadHelpers(FLOW_HTML);
  const { isStoredNode } = await import('../src/flow/catalog.js');
  for (const kind of ['chat', 'write', 'implement', 'review', 'approve', 'report']) {
    let n = newNode(kind, [], { codex: [{ model: 'gpt-5', effort: 'high' }] }, 0);
    for (const [field, value] of [
      ['label', 'L'], ['model', 'gpt-5'], ['effort', 'high'], ['instruction', 'do it'], ['onFail.mode', 'retry'], ['onFail.times', '2'],
      ['write.plan', true], ['reviewEach', true], ['reviewEach.maxRework', '1'], ['review.maxRework', '4'], ['review.target', 'artifact'], ['chat.aiStarts', false],
    ] as const) n = applyFormValue(n, field, value);
    const node = plain(n);
    assert.equal(isStoredNode(node), true, `${kind}: ${JSON.stringify(node)}`);
  }
});

test('a new model clears an effort it has no allowed pair with, on the node and on per-task review', () => {
  const { applyFormValue } = loadHelpers(FLOW_HTML);
  const combos = { codex: [{ model: 'm1', effort: 'high' }, { model: 'm2', effort: 'low' }, { model: 'm3', effort: 'high' }, { model: 'm3', effort: 'low' }] };
  const node = { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex', model: 'm1', effort: 'high' };
  const set = (n: any, field: string, value: unknown) => plain(applyFormValue(n, field, value, combos));

  assert.deepEqual(set(node, 'model', 'm2'), { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex', model: 'm2' },
    'm2/high is not allowed, so the hub fills m2\'s own effort');
  assert.equal(set(node, 'model', 'm3').effort, 'high', 'm3/high is allowed');
  assert.equal(set(node, 'model', '').effort, 'high', 'no model: the hub picks one that pairs with the effort');
  assert.equal(set(node, 'model', 'outside').effort, 'high', 'a model outside the list has no pairs to check');
  assert.equal(plain(applyFormValue(node, 'model', 'm2')).effort, 'high', 'without combos nothing is checked');

  const impl = { id: 'implement', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'claude',
    implement: { mode: 'sequential', reviewEach: { ai: 'codex', model: 'm1', effort: 'high', maxRework: 1 } } };
  assert.deepEqual(set(impl, 'reviewEach.model', 'm2').implement.reviewEach, { ai: 'codex', model: 'm2', maxRework: 1 });
  assert.equal(set(impl, 'reviewEach.model', 'm3').implement.reviewEach.effort, 'high');
});

test('the retry count box applies every keystroke, an emptied box included', () => {
  const { applyRetryCount, formNumberValue } = loadHelpers(FLOW_HTML);
  const chat = { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex', onFail: { mode: 'retry', times: 4 } };
  const emptied = plain(applyRetryCount(chat, ''));
  assert.equal('onFail' in emptied, false, 'an emptied count turns retry off at once');
  assert.deepEqual(plain(applyRetryCount(emptied, '2')).onFail, { mode: 'retry', times: 2 }, 'the next digit typed in the same box turns it back on');
  assert.deepEqual(plain(applyRetryCount(chat, '9')).onFail, { mode: 'retry', times: 5 });
  assert.deepEqual(plain(applyRetryCount(chat, 'x')).onFail, { mode: 'retry', times: 4 }, 'not a number: ignored');
  const approve = { id: 'approve', kind: 'approve', label: 'OK', x: 0, y: 0 };
  assert.deepEqual(plain(applyRetryCount(approve, '3')).onFail, { mode: 'retry', times: 3 });

  assert.equal(formNumberValue(chat, 'onFail.times'), '4');
  assert.equal(formNumberValue(emptied, 'onFail.times'), '');
  assert.equal(formNumberValue({ ...chat, onFail: { mode: 'skip' } }, 'onFail.times'), '');
  assert.equal(formNumberValue({ kind: 'review', review: { reworkTo: 'i', maxRework: 0 } }, 'review.maxRework'), '0');
  assert.equal(formNumberValue({ kind: 'review', review: { reworkTo: 'i' } }, 'review.maxRework'), '');
  assert.equal(formNumberValue({ kind: 'implement', implement: { mode: 'sequential', reviewEach: { ai: 'codex', maxRework: 3 } } }, 'reviewEach.maxRework'), '3');
  assert.equal(formNumberValue({ kind: 'implement' }, 'reviewEach.maxRework'), '');
});

test('an implement block holding only its mode does not count as a change', () => {
  const { startEdit, isDirty, applyFormValue } = loadHelpers(FLOW_HTML);
  const withMode = { id: 'implement', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'codex', implement: { mode: 'sequential' } };
  const edit = startEdit({ id: 'f', name: 'F', nodes: [withMode], edges: [] }, { id: 'f', name: 'F', hash: 'h' });
  edit.nodes = [applyFormValue(applyFormValue(edit.nodes[0], 'reviewEach', true), 'reviewEach', false)];
  assert.equal('implement' in edit.nodes[0], false);
  assert.equal(isDirty(edit), false, 'the file block said nothing the kind does not');
  edit.nodes = [applyFormValue(edit.nodes[0], 'reviewEach', true)];
  assert.equal(isDirty(edit), true);
  const bare = startEdit({ id: 'f', name: 'F', nodes: [{ ...withMode, implement: undefined }], edges: [] }, { id: 'f', name: 'F', hash: 'h' });
  bare.nodes[0].implement = { mode: 'sequential' };
  assert.equal(isDirty(bare), false);
  bare.nodes[0].implement = { mode: 'parallel' };
  assert.equal(isDirty(bare), true, 'only the one mode there is compares as nothing');
});

function implementNodeId(run: FlowRun): string {
  return run.definition.nodes.find((n) => n.kind === 'implement')!.id;
}

function parallelRun(): { run: FlowRun; nodeId: string } {
  const run = sddRun();
  const nodeId = implementNodeId(run);
  run.artifacts.push({
    id: 'plan-v1', nodeId: 'plan', version: 1, file: 'p.md', kind: 'plan', active: true, createdAt: NOW,
    tasks: [
      { id: 'T1', title: 'Parse', body: '', done: '', deps: [] },
      { id: 'T2', title: 'Form', body: '', done: '', deps: [], files: ['a.ts'] },
      { id: 'T3', title: 'List', body: '', done: '', deps: ['T1'], files: ['b.ts'] },
      { id: 'T4', title: 'Engine', body: '', done: '' },
      { id: 'T5', title: 'Queue', body: '', done: '', deps: ['T4'] },
      { id: 'T6', title: 'Presets', body: '', done: '', deps: [] },
    ],
  } as any);
  return { run, nodeId };
}

test('the implement form switches mode, keeps reviewEach and drops skip for parallel', () => {
  const { formFieldsFor, applyFormValue, onFailModes, formNumberValue } = loadHelpers(FLOW_HTML);
  const base = { id: 'implement', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'codex' };
  assert.deepEqual(plain(formFieldsFor('implement')), ['label', 'roles', 'instruction', 'onFail', 'implement.mode', 'fullAccess']);
  const par = applyFormValue({ ...base, onFail: { mode: 'skip' } }, 'implement.mode', 'parallel');
  assert.deepEqual(plain(par.implement), { mode: 'parallel' });
  assert.equal('onFail' in par, false, 'skip is not allowed for parallel');
  assert.deepEqual(plain(formFieldsFor('implement', par)), ['label', 'roles', 'instruction', 'onFail', 'implement.mode', 'implement.maxParallel', 'fullAccess']);
  assert.deepEqual(plain(onFailModes('implement', par)), ['ask', 'retry']);
  assert.deepEqual(plain(onFailModes('implement', base)), ['ask', 'retry', 'skip']);
  const retry = applyFormValue({ ...base, onFail: { mode: 'retry', times: 2 } }, 'implement.mode', 'parallel');
  assert.deepEqual(plain(retry.onFail), { mode: 'retry', times: 2 });
  assert.equal(applyFormValue(base, 'implement.maxParallel', '4'), base, 'maxParallel needs parallel');
  const four = applyFormValue(par, 'implement.maxParallel', '4');
  assert.equal(four.implement.maxParallel, 4);
  assert.equal(formNumberValue(four, 'implement.maxParallel'), '4');
  assert.equal(applyFormValue(par, 'implement.maxParallel', '9').implement.maxParallel, 5);
  assert.equal(applyFormValue(par, 'implement.maxParallel', '1').implement.maxParallel, 2);
  assert.equal('maxParallel' in applyFormValue(four, 'implement.maxParallel', '').implement, false);
  const each = applyFormValue(four, 'reviewEach', true);
  assert.equal(each.implement.mode, 'parallel', 'turning on the review keeps the mode');
  assert.equal(each.implement.maxParallel, 4);
  const noEach = applyFormValue(applyFormValue(par, 'reviewEach', true), 'reviewEach', false);
  assert.deepEqual(plain(noEach.implement), { mode: 'parallel' }, 'parallel stays when the review goes');
  const seq = applyFormValue(applyFormValue(four, 'reviewEach', true), 'implement.mode', 'sequential');
  assert.equal('maxParallel' in seq.implement, false);
  assert.equal(seq.implement.mode, 'sequential');
  assert.ok(seq.implement.reviewEach);
  const plainSeq = applyFormValue(four, 'implement.mode', 'sequential');
  assert.equal('implement' in plainSeq, false, 'only the mode left, so the block goes');
  assert.equal(applyFormValue({ ...base, kind: 'review' }, 'implement.mode', 'parallel').implement, undefined);
});

test('switching to loop drops task settings, keeps askable and askLimit, and back drops the loop', () => {
  const { applyFormValue, implementTabs, onFailModes } = loadHelpers(FLOW_HTML);
  const roles = [{ ai: 'codex' }];
  const askable = [{ name: 'design', roles, about: '디자인' }];
  const node = { kind: 'implement', roles, implement: {
    mode: 'parallel', maxParallel: 4, tiers: {}, taskReview: { reviewers: [roles] },
    reviewEach: { ai: 'claude' }, helpers: [{}], fixAll: roles, askable, askLimit: 4,
  } };
  const loop = applyFormValue(node, 'implement.mode', 'loop');
  assert.deepEqual(plain(loop.implement), { mode: 'loop', loop: { goal: { from: 'artifact' }, maxRounds: 5 }, askable, askLimit: 4 });
  assert.deepEqual(plain(implementTabs(loop)), ['loop']);
  assert.deepEqual(plain(onFailModes('implement', loop)), ['ask', 'retry', 'skip']);
  for (const mode of ['sequential', 'parallel']) {
    const back = applyFormValue(loop, 'implement.mode', mode);
    assert.deepEqual(plain(back.implement), { mode, askable, askLimit: 4 });
    assert.deepEqual(plain(implementTabs(back)), ['tiers', 'review', 'help']);
  }
  assert.equal(node.implement.maxParallel, 4);
});

test('tier rule edits and texts', () => {
  const { defaultTiers, whenText, conditionText, addTierRule, moveTierRule, removeTierRule, setRuleTier,
    setCondition, addCondition, addGroup, removeCondition, setRestTier, tierRulesHtml } = loadHelpers(FLOW_HTML,
    ['setCondition', 'addCondition', 'addGroup', 'removeCondition', 'setRestTier']);
  const tiers = defaultTiers();
  assert.deepEqual(plain(tiers), { order: ['하', '중', '상'], rules: [
    { tier: '상', when: [[{ kind: 'files', op: 'gte', value: 5 }], [{ kind: 'deps', op: 'gte', value: 3 }]] },
    { tier: '하', when: [[{ kind: 'files', op: 'eq', value: 1 }, { kind: 'deps', op: 'eq', value: 0 }]] },
  ], rest: '중', roles: {} });
  assert.equal(whenText(tiers.rules[0].when), '파일 ≥ 5 또는 의존 ≥ 3');
  assert.equal(whenText(tiers.rules[1].when), '파일 = 1 그리고 의존 = 0');
  assert.equal(conditionText({ kind: 'deps', op: 'lte', value: 0 }), '의존 ≤ 0');
  assert.equal(conditionText({ kind: 'mark', word: '화면' }), '표시 화면');
  const moved = moveTierRule(setRuleTier(addTierRule(tiers), 2, '중'), 2, -1);
  assert.deepEqual(plain(moved.rules.map((rule: { tier: string }) => rule.tier)), ['상', '중', '하']);
  const edited = setCondition(addCondition(addGroup(moved, 1), 1, 1), 1, 1, 1, { kind: 'mark', word: '화면' });
  assert.equal(edited.rules[1].when[1][1].word, '화면');
  const trimmed = removeCondition(edited, 1, 1, 1);
  assert.equal(trimmed.rules[1].when[1].length, 1);
  const oneGroup = removeCondition(trimmed, 1, 1, 0);
  assert.equal(oneGroup.rules[1].when.length, 1);
  assert.deepEqual(plain(removeCondition(oneGroup, 1, 0, 0)), plain(removeTierRule(moved, 1)));
  assert.equal(tiers.rules.length, 2);
  const rest = setRestTier(tiers, '하');
  assert.equal(rest.rest, '하');
  const html = tierRulesHtml(rest);
  assert.match(html, /data-implement-edit="rest"[^>]*>.*value="하" selected.*<\/select>나머지 전부<\/div><\/fieldset>$/);
});

test('tier order input refuses blanks, duplicates, more than five and removing a tier a rule or the rest uses', () => {
  const { defaultTiers, parseTierOrder, applyTierOrder } = loadHelpers(FLOW_HTML);
  const tiers = defaultTiers();
  assert.deepEqual(plain(parseTierOrder('하, 중, 상', tiers)), { ok: true, order: ['하', '중', '상'] });
  for (const text of ['', '하, , 중, 상', '하, 중, 상, 하', '하, 중, 상, A, B, C']) {
    assert.equal(parseTierOrder(text, tiers).ok, false, text);
  }
  for (const [text, removed] of [['하, 중', '상'], ['하, 상', '중']]) {
    const result = parseTierOrder(text, tiers);
    assert.equal(result.ok, false, text);
    assert.ok(result.why.includes(removed));
  }
  const roles = [{ ai: 'codex' }];
  const extended = { ...tiers, order: ['하', '중', '상', '특'], roles: { 하: roles, 특: roles } };
  assert.deepEqual(plain(applyTierOrder(extended, ['하', '중', '상']).roles), { 하: roles });
  assert.deepEqual(Object.keys(extended.roles), ['하', '특']);
});

test('first reviewer brings the new defaults and the last range follows maxRework', () => {
  const { addTaskReviewer, applyFormValue, fixRoundRows, setFixRound, addFixRound, removeFixRound } = loadHelpers(FLOW_HTML);
  const node = addTaskReviewer({ kind: 'implement' });
  const review = node.implement.taskReview;
  assert.equal(review.reviewers.length, 1);
  assert.equal(review.maxRework, 5);
  assert.deepEqual(plain(fixRoundRows(review)), [{ from: 1, to: 3, by: 'same' }, { from: 4, to: 5, by: 'tierUp' }]);
  const six = setFixRound(review, 1, { upTo: 6 });
  assert.equal(six.maxRework, 6);
  assert.deepEqual(plain(fixRoundRows(six).at(-1)), { from: 4, to: 6, by: 'tierUp' });
  assert.equal(review.maxRework, 5);
  const three = applyFormValue(node, 'implement.taskReview.maxRework', 3).implement.taskReview;
  assert.deepEqual(plain(three.fixRounds), [{ upTo: 3, by: 'tierUp' }]);
  assert.deepEqual(plain(applyFormValue(node, 'implement.taskReview.maxRework', 0).implement.taskReview.fixRounds), []);
  const added = addFixRound(review);
  assert.equal(added.fixRounds.length, 3);
  assert.equal(added.fixRounds.at(-1).upTo, added.maxRework);
  assert.equal(removeFixRound(added, 2).fixRounds.at(-1).upTo, added.maxRework);
});

test('removing a reviewer preserves the other reviewers and their settings', () => {
  const { addTaskReviewer, applyRoles, removeTaskReviewer } = loadHelpers(FLOW_HTML);
  const node = { kind: 'implement', roles: [{ ai: 'codex' }] };
  const first = addTaskReviewer(node);
  assert.equal(first.implement.mode, 'sequential');
  assert.deepEqual(plain(removeTaskReviewer(first, 0)), node);

  const remaining = [{ ai: 'claude' }];
  const two = applyRoles(addTaskReviewer(first), 'implement.taskReview.reviewers[1]', remaining);
  const { maxRework, fixRounds } = plain(two.implement.taskReview);
  const after = removeTaskReviewer(two, 0);
  assert.deepEqual(plain(after.implement.taskReview), { reviewers: [remaining], maxRework, fixRounds });
});

test('removing the last fix range deletes the key and keeps the rework limit', () => {
  const { removeFixRound } = loadHelpers(FLOW_HTML);
  const review = { reviewers: [[{ ai: 'codex' }]], maxRework: 2, fixRounds: [{ upTo: 2, by: 'same' }] };
  assert.deepEqual(plain(removeFixRound(review, 0)), { reviewers: review.reviewers, maxRework: 2 });
});

test('editing maxRework keeps implicit fix ranges absent and clears empty ranges above zero', () => {
  const { addTaskReviewer, applyFormValue } = loadHelpers(FLOW_HTML);
  const field = 'implement.taskReview.maxRework';
  const reviewers = [[{ ai: 'codex' }]];
  const implicit = { kind: 'implement', implement: { mode: 'sequential', taskReview: { reviewers, maxRework: 2 } } };
  const zero = applyFormValue(implicit, field, 0);
  assert.equal(zero.implement.taskReview.maxRework, 0);
  assert.equal('fixRounds' in zero.implement.taskReview, false);
  assert.deepEqual(plain(applyFormValue(zero, field, 2)), implicit);

  const explicit = addTaskReviewer({ kind: 'implement' });
  const cleared = applyFormValue(explicit, field, 0);
  assert.deepEqual(plain(cleared.implement.taskReview.fixRounds), []);
  const raised = applyFormValue(cleared, field, 2);
  assert.equal(raised.implement.taskReview.maxRework, 2);
  assert.equal('fixRounds' in raised.implement.taskReview, false);
});

test('rework edits from the focused review preserve ranges across a temporary lower value', () => {
  const { addTaskReviewer, applyFormValue } = loadHelpers(FLOW_HTML);
  const focused = addTaskReviewer({ kind: 'implement' });
  const field = 'implement.taskReview.maxRework';
  const one = applyFormValue(focused, field, '1');
  assert.deepEqual(plain(one.implement.taskReview.fixRounds), [{ upTo: 1, by: 'tierUp' }]);
  const ten = applyFormValue(focused, field, '10');
  assert.deepEqual(plain(ten.implement.taskReview.fixRounds), [{ upTo: 3, by: 'same' }, { upTo: 10, by: 'tierUp' }]);
});

test('the default list stays editable when tiers are on', () => {
  const { defaultTiers, tiersTabHtml, roleChipsHtml } = loadHelpers(FLOW_HTML);
  const roles = [{ ai: 'codex' }];
  const node = { kind: 'implement', roles, implement: { mode: 'parallel', tiers: defaultTiers() } };
  const html = tiersTabHtml(node, (list: unknown[], field: string) => roleChipsHtml(list, field, {}));
  assert.match(html, /기본 담당 \(목록 없는 등급\)<\/span>\s*<div class="role-chips" data-role-field="roles">/);
  assert.match(html, /data-role-field="implement\.tiers\.roles\.상"/);
});

test('loop check commands list only worktree commands without approval', () => {
  const { loopCommandChoices, loopTabHtml, applyFormValue, applyImplementEdit } = loadHelpers(FLOW_HTML);
  const commands = [
    { id: 'tests', label: 'Tests', cwd: 'worktree', needsApprove: false },
    { id: 'build', label: 'Build', cwd: 'worktree', needsApprove: true },
    { id: 'lint', label: 'Lint', cwd: 'repo', needsApprove: false },
  ];
  assert.deepEqual(plain(loopCommandChoices(commands)), [{ value: 'tests', text: 'Tests' }]);
  assert.deepEqual(plain(loopCommandChoices(undefined)), []);
  const loop = applyFormValue({ kind: 'implement' }, 'implement.mode', 'loop');
  const checked = applyImplementEdit(loop, 'commandCheck', true, commands);
  const html = loopTabHtml(checked, commands, () => '');
  assert.match(html, /data-field="implement\.loop\.command"><option value="tests" selected>Tests<\/option><\/select>/);
  assert.match(html, /바퀴당 최대/);
  assert.deepEqual(plain(applyImplementEdit(checked, 'commandCheck', false, commands)), plain(loop));
});

test('implement node box texts', () => {
  const { defaultTiers, implementText } = loadHelpers(FLOW_HTML);
  const node = { kind: 'implement', implement: {
    mode: 'parallel', tiers: defaultTiers(), taskReview: { reviewers: [[{ ai: 'codex' }], [{ ai: 'claude' }]] },
  } };
  assert.equal(implementText(node), '동시에 · 최대 3 · 등급 3 · 리뷰 2명');
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'loop', loop: { maxRounds: 5 } } }), '반복 · 최대 5바퀴');
});

test('every tab setting survives a save and reopen', () => {
  const { newNode, applyFormValue, applyRoles, applyImplementEdit, startEdit, editSaveBody, isDirty } = loadHelpers(FLOW_HTML);
  const roles = [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }];
  const other = [{ ai: 'claude', model: 'claude-opus-5-5', effort: 'high' }];
  let tasks = applyRoles(newNode('implement', [], {}, 0), 'roles', roles);
  tasks = applyFormValue(tasks, 'implement.mode', 'parallel');
  tasks = applyFormValue(tasks, 'implement.maxParallel', 4);
  for (const [action, value] of [
    ['tiers', true], ['rest', '상'], ['reviewerAdd'], ['reviewerAdd'], ['fixBy.1', 'direct'],
    ['helpAdd'], ['condition.helpers.0.0.0.kind', 'mark'], ['condition.helpers.0.0.0.word', '화면'],
    ['helpTask.0', '디자인 안을 쓴다'], ['askAdd'], ['askName.0', 'design'], ['askAbout.0', '디자인'],
  ] as const) tasks = applyImplementEdit(tasks, action, value);
  tasks = applyFormValue(tasks, 'implement.askLimit', 4);
  for (const [field, list] of [
    ['implement.tiers.roles.상', other], ['implement.taskReview.reviewers[0]', other],
    ['implement.taskReview.reviewers[1]', roles], ['implement.taskReview.fixRounds[1]', roles],
    ['implement.taskReview.recheck', other], ['implement.fixAll', roles],
    ['implement.helpers[0].roles', other], ['implement.askable[0].roles', other],
  ] as const) tasks = applyRoles(tasks, field, list);
  let loop = { ...applyFormValue(tasks, 'implement.mode', 'loop'), id: 'repeat' };
  loop = applyFormValue(loop, 'implement.loop.goal', { text: '모든 시험 통과' });
  loop = applyFormValue(loop, 'implement.loop.command', 'tests');
  loop = applyFormValue(loop, 'implement.loop.maxRounds', 7);
  loop = applyRoles(loop, 'implement.loop.judge', other);
  const edit = startEdit({ nodes: [tasks, loop], edges: [{ from: tasks.id, to: loop.id, kind: 'next' }] }, { name: 'A', hash: 'none' });
  const saved = prepareEntry({ id: 'flow-a', ...plain(editSaveBody(edit)) });
  assert.ok(saved.ok, JSON.stringify(saved));
  const reopened = startEdit(saved.entry, { ...saved.entry, hash: 'h1' });
  assert.equal(isDirty(reopened), false);
  assert.deepEqual(plain(reopened.nodes), plain([tasks, { ...loop, x: 240 }]));
});

test('node box and run bar texts for a parallel implementation', () => {
  const { implementText, taskSummaryText, stepHtml, stepStatusText } = loadHelpers(FLOW_HTML);
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'parallel', reviewEach: { ai: 'claude' } } }), '동시에 · 최대 3 · 작업마다 리뷰');
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'parallel', maxParallel: 5 } }), '동시에 · 최대 5');
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'sequential', reviewEach: { ai: 'claude' } } }), '순서대로 · 작업마다 리뷰');
  assert.equal(implementText({ kind: 'implement' }), '');
  const html = stepHtml({}, { id: 'i', kind: 'implement', label: 'Impl', ai: 'codex', implement: { mode: 'parallel', reviewEach: { ai: 'claude' } } }, null);
  assert.match(html, /동시에 · 최대 3 · 작업마다 리뷰/);
  const { run, nodeId } = parallelRun();
  const mk = (status: string) => ({ status, failures: 0, conflictRounds: 0, keptBranches: [] });
  const step: any = run.steps[nodeId];
  step.status = 'running';
  step.tasks = { T1: mk('merged'), T2: mk('merged'), T3: mk('awaiting'), T4: mk('running'), T6: mk('reviewing') };
  const plan = run.artifacts[0].tasks;
  assert.equal(taskSummaryText(step, plan), '작업 2개 진행 · 1개 확인 필요 · 2/6 합침');
  step.tasks.T5 = mk('limit_wait');
  assert.equal(taskSummaryText(step, []), '작업 2개 진행 · 2개 확인 필요 · 2/6 합침', 'an empty plan falls back to the task states');
  step.tasks.T3.status = 'failed';
  assert.equal(taskSummaryText(step, plan), '작업 2개 진행 · 2개 확인 필요 · 2/6 합침');
  assert.match(stepStatusText(step), /확인 필요 2/);
  assert.doesNotMatch(stepStatusText(step, false), /확인 필요/);
});

test('a running step with a paused task draws as awaiting', () => {
  const { graphStatus } = loadHelpers(FLOW_HTML);
  const mk = (status: string, pause?: unknown) => ({ status, pause, failures: 0, conflictRounds: 0, keptBranches: [] });
  const step = (over: any) => ({ nodeId: 'i', status: 'running', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [], ...over });
  assert.equal(graphStatus(step({ tasks: { T1: mk('running') } })), 'running');
  assert.equal(graphStatus(step({ tasks: { T1: mk('awaiting', { visit: 1, kind: 'merge_conflict', files: [] }) } })), 'awaiting');
  assert.equal(graphStatus(step({ status: 'done', tasks: { T1: mk('merged') } })), 'done');
  assert.equal(graphStatus(step({ pause: { visit: 1, kind: 'failure', error: 'x' } })), 'failed');
  assert.equal(graphStatus(step({ pause: { visit: 1, kind: 'limit_wait' } })), 'limit_wait');
  assert.equal(graphStatus(step({ pause: { visit: 1, kind: 'recovery', reason: 'x' } })), 'aborted');
  assert.equal(graphStatus(step({ pause: { visit: 1, kind: 'repo_changed' } })), 'awaiting');
  assert.equal(graphStatus(null), 'pending');
});

test('task rows and task pause actions carry taskId and visit', () => {
  const { taskRows, taskPauseActions } = loadHelpers(FLOW_HTML);
  const { run, nodeId } = parallelRun();
  const mk = (status: string, extra: object = {}) => ({ status, failures: 0, conflictRounds: 0, keptBranches: [], ...extra });
  const step: any = run.steps[nodeId];
  step.tasks = {
    T1: mk('merged'), T2: mk('merged', { empty: true }),
    T3: mk('awaiting', { pause: { visit: 7, kind: 'merge_conflict', files: ['same.txt'] } }),
    T4: mk('failed', { pause: { visit: 8, kind: 'failure', error: 'boom' }, retryBlockedReason: 'call not confirmed' }),
    T5: mk('limit_wait', { pause: { visit: 9, kind: 'limit_wait', ai: 'codex', reason: 'r', threshold: 't', resetsAt: null } }),
    T6: mk('awaiting', { pause: { visit: 10, kind: 'review_exhausted', findings: [], reworkCount: 2, maxRework: 2 } }),
  };
  step.attempts.push({ ...attempt('confirmed'), id: 'x1', lane: 'T3' }, { ...attempt('confirmed'), id: 'x2', lane: 'T3' }, { ...attempt('confirmed'), id: 'x3', lane: 'T1' });
  const rows = plain(taskRows(run, nodeId));
  assert.deepEqual(rows.map((r: any) => r.id), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);
  assert.deepEqual(rows.map((r: any) => r.deps), ['없음', '없음', 'T1', '앞 작업', 'T4', '없음']);
  assert.deepEqual(rows.map((r: any) => r.status), ['합침', '합침(변경 없음)', '확인 대기', '실패', '한도 대기', '확인 대기']);
  assert.deepEqual(rows.map((r: any) => r.attempts), [1, 0, 2, 0, 0, 0]);
  assert.equal(rows[2].title, 'List');
  step.tasks.T7 = undefined;
  const conflict = plain(taskPauseActions(run, step, 'T3'));
  assert.deepEqual(conflict.map((a: any) => [a.id, a.label, a.via, a.taskId, a.visit]),
    [['rework_task', 'AI 재작업', 'decision', 'T3', 7], ['abort', '중단', 'resolve', 'T3', 7]]);
  const failure = plain(taskPauseActions(run, step, 'T4'));
  assert.deepEqual(failure.map((a: any) => [a.id, a.label, a.via, a.taskId, a.visit]),
    [['retry', '다시 시도', 'resolve', 'T4', 8], ['recheck', '종료 다시 확인', 'resolve', 'T4', 8], ['abort', '중단', 'resolve', 'T4', 8]]);
  assert.equal(failure[0].blocked, 'call not confirmed');
  assert.equal(failure[1].blocked, null);
  step.tasks.T4.retryBlockedReason = undefined;
  assert.deepEqual(plain(taskPauseActions(run, step, 'T4')).map((a: any) => a.id), ['retry', 'abort'], 'nothing blocks, so no recheck');
  step.attempts.push({ ...attempt('unconfirmed'), id: 'u1', no: 4, lane: 'T4' });
  const openCall = plain(taskPauseActions(run, step, 'T4'));
  assert.deepEqual(openCall.map((a: any) => a.id), ['retry', 'recheck', 'abort']);
  assert.match(openCall[0].blocked, /호출 4/);
  step.attempts.push({ ...attempt('unconfirmed'), id: 'u2', no: 5, lane: 'T5' });
  assert.equal(plain(taskPauseActions(run, step, 'T3')).find((a: any) => a.id === 'abort').blocked, null, 'another lane does not matter');
  step.tasks.T4.retryBlockedReason = 'call not confirmed';
  step.attempts.pop();
  step.attempts.pop();
  const limit = plain(taskPauseActions(run, step, 'T5'));
  assert.deepEqual(limit.map((a: any) => [a.id, a.label, a.via, a.visit]), [['recheck', '다시 확인', 'resolve', 9], ['abort', '중단', 'resolve', 9]]);
  const exhausted = plain(taskPauseActions(run, step, 'T6'));
  assert.deepEqual(exhausted.map((a: any) => [a.id, a.label, a.via, a.taskId, a.visit]),
    [['proceed', '진행', 'decision', 'T6', 10], ['extra_rework', '한 번 더', 'decision', 'T6', 10], ['abort', '중단', 'resolve', 'T6', 10]]);
  assert.deepEqual(plain(taskPauseActions(run, step, 'T1')), []);
  assert.deepEqual(plain(taskPauseActions(run, step, 'nope')), []);
});

test('run history lists merges and conflicts in time order', () => {
  const { runHistory } = loadHelpers(FLOW_HTML);
  const { run, nodeId } = parallelRun();
  const step: any = run.steps[nodeId];
  run.decisions.push(
    { nodeId, visit: 3, action: 'rework_task', taskId: 'T2', active: true, at: NOW + 4 },
    { nodeId, visit: 4, action: 'proceed', taskId: 'T6', active: true, at: NOW + 6 },
  );
  step.taskEvents = [
    { at: NOW + 3, taskId: 'T2', kind: 'conflict', detail: 'same.txt' },
    { at: NOW + 1, taskId: 'T3', kind: 'merged', detail: 'abc1234' },
    { at: NOW + 2, taskId: 'T4', kind: 'merged_empty', detail: 'abc1235' },
    { at: NOW + 4, taskId: 'T2', kind: 'rework', detail: '' },
  ];
  step.attempts.push({ ...attempt('confirmed'), lane: 'T6', outcome: 'completed', startedAt: NOW + 5 });
  const rows = plain(runHistory(run)).filter((r: any) => r.kind !== 'artifact');
  const taskRowsText = rows.filter((r: any) => r.kind === 'task').map((r: any) => r.text);
  assert.deepEqual(rows.map((r: any) => r.kind), ['task', 'task', 'task', 'task', 'attempt', 'decision']);
  assert.match(rows[5].text, /작업 T6 진행/);
  const label = run.definition.nodes.find((n) => n.id === nodeId)!.label;
  assert.deepEqual(taskRowsText, [
    label + ' 작업 T3 합침 · abc1234', label + ' 작업 T4 합침(변경 없음)', label + ' 작업 T2 합치기 충돌: same.txt', label + ' 작업 T2 AI 재작업',
  ]);
  assert.match(rows[4].text, / · T6 · /);
});

test('the run history names each AI call by its task and kind, with the call number last', () => {
  const { runHistory } = loadHelpers(FLOW_HTML);
  const { run, nodeId } = parallelRun();
  const step: any = run.steps[nodeId];
  const base = { ...attempt('confirmed'), model: 'codex-m', effort: 'high' };
  step.attempts.push(
    { ...base, no: 1, id: 'c1', lane: 'T2', taskId: 'T2', role: 'implement', outcome: 'completed', startedAt: NOW + 1 },
    { ...base, no: 2, id: 'c2', lane: 'T2', taskId: 'T2', role: 'review', outcome: 'failed', error: 'bad json', startedAt: NOW + 2 },
    { ...base, no: 3, id: 'c3', role: 'fix', outcome: 'timedOut', termination: 'unconfirmed', startedAt: NOW + 3 },
    { ...base, no: 4, id: 'c4', taskId: 'T5', startedAt: NOW + 4, termination: 'running' },
    { ...base, no: 5, id: 'c5', outcome: 'interrupted', termination: 'abandoned', startedAt: NOW + 5 },
  );
  const label = run.definition.nodes.find((n) => n.id === nodeId)!.label;
  const rows = plain(runHistory(run)).filter((r: any) => r.kind === 'attempt');
  assert.deepEqual(rows.map((r: any) => r.text), [
    label + ' · T2 구현 · Codex codex-m high · 완료 (호출 1)',
    label + ' · T2 리뷰 · Codex codex-m high · 실패: bad json (호출 2)',
    label + ' · 수정 · Codex codex-m high · 시간 초과 · 종료 미확인 (호출 3)',
    label + ' · T5 · Codex codex-m high · 진행 중 (호출 4)',
    label + ' · Codex codex-m high · 중단됨 · 해제함 (호출 5)',
  ]);
});

test('a task call left unconfirmed does not block the step retry on the dashboard', () => {
  const { pauseActions } = loadHelpers(FLOW_HTML);
  const { run, nodeId } = parallelRun();
  const step = paused(run, nodeId, { kind: 'recovery', reason: '허브가 재시작됨' }, { attempts: [{ ...attempt('unconfirmed'), lane: 'T1' }] });
  assert.equal(find(pauseActions(step, run), 'retry').blocked, null);
  step.attempts.push({ ...attempt('unconfirmed'), no: 2, id: 'a2' });
  assert.match(find(pauseActions(step, run), 'retry').blocked, new RegExp(nodeId + ' 호출 2\\)'));
});

test('a parallel implement step cannot be skipped on the dashboard', () => {
  const { pauseActions } = loadHelpers(FLOW_HTML);
  const { run, nodeId } = parallelRun();
  const node: any = run.definition.nodes.find((n) => n.id === nodeId)!;
  node.implement = { ...node.implement, mode: 'parallel' };
  const step = paused(run, nodeId, { kind: 'failure', error: 'x' });
  assert.equal(find(pauseActions(step, run), 'skip').blocked, '동시에 구현 단계는 건너뛸 수 없음');
  assert.equal(find(pauseActions(step, run), 'retry').blocked, null);
});

test('the approval task list shows 의존 and 파일', () => {
  const { tasksHtml } = loadHelpers(FLOW_HTML);
  const html = tasksHtml('plan-v1', [
    { id: 'T1', title: 'A', body: '', done: '', deps: ['T0', 'T9'], files: ['a.ts', 'b.ts'] },
    { id: 'T2', title: 'B', body: '', done: '', deps: [], files: [] },
    { id: 'T3', title: 'C', body: '', done: '' },
  ], new Set());
  assert.match(html, /<div class="why">의존: T0, T9 · 파일: a.ts, b.ts<\/div>/);
  assert.match(html, /<div class="why">의존: 없음 · 파일: 없음<\/div>/);
  assert.equal((html.match(/의존:/g) || []).length, 2, 'a task with neither keeps the old look');
});

test('an attempt in currentAttemptIds is not a leftover', () => {
  const { openAttempts } = loadHelpers(FLOW_HTML);
  const at = (id: string) => ({ ...attempt('running', [{ kind: 'process', pid: 7, parentPid: 1, creationTime: null }]), id });
  const step = (over: object) => ({ nodeId: 'implement', status: 'running', attempts: [at('a1'), at('a2')], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [], ...over });
  assert.deepEqual(plain(openAttempts(step({ currentAttemptIds: ['a1', 'a2'] }))), []);
  assert.equal(plain(openAttempts(step({ currentAttemptIds: ['a1'] }))).length, 1);
  assert.deepEqual(plain(openAttempts(step({ currentAttemptId: 'a1', attempts: [at('a1')] }))), []);
  assert.equal(plain(openAttempts(step({ currentAttemptId: 'a1' }))).length, 1);
});

function rulingPause(): Extract<NonNullable<StepState['pause']>, { kind: 'conductor_ask' }> {
  return {
    kind: 'conductor_ask', visit: 7, summary: '세 지적을 검토함',
    findings: ['F1', 'F2', 'F3'].map((id) => ({ id, severity: 'minor', title: '지적 ' + id, detail: '<지적 원문>' })),
    rulings: [
      { id: 'F1', action: 'fix', reason: '재현됨' },
      { id: 'F2', action: 'keep', reason: '겹침', dupOf: 'F1' },
      { id: 'F3', action: 'ask', reason: '사람 판단 필요' },
    ],
  };
}

test('task rows show tier and who ran it with fallbacks, fix rounds and helpers', () => {
  const { taskRows, taskWho, taskPanelHtml } = loadRunView();
  const { run, nodeId } = parallelRun();
  const step = run.steps[nodeId];
  step.taskTiers = { T1: { tier: '하', by: 'rule' }, T2: { tier: '상', by: 'conductor' } };
  step.attempts = [
    { ...attempt('confirmed'), lane: 'T2', role: 'implement', model: 'claude-sonnet', fellBack: [{ ai: 'claude', model: 'claude-opus', effort: 'high', reason: '한도' }] },
    { ...attempt('confirmed'), lane: 'T2', no: 2, role: 'fix', model: 'gemini-sol-high', ai: 'gemini', round: 2 },
    { ...attempt('running'), lane: 'T2', no: 3, role: 'review', model: 'claude-haiku' },
  ];
  step.helperNotes = { T2: ['## Astra — 디자인안을기존화면에맞추기\n본문'] };
  step.asks = { T2: 2 };
  const rows = plain(taskRows(run, nodeId));
  assert.deepEqual(rows.slice(0, 3).map((r: any) => r.tier), ['하', '상↑', '']);
  assert.deepEqual(rows[1].who, {
    main: 'Sol high', ai: 'gemini',
    notes: ['Opus high 한도 초과로 넘김', '수정 2회차', '+ Astra 디자인안을기존화면에(A)', '묻기 2회(B)'],
  });
  assert.deepEqual(plain(taskWho(step, 'T1')), { main: '', notes: [] });
  const html = taskPanelHtml(run, step, run.definition.nodes.find((n) => n.id === nodeId));
  assert.match(html, /<th>작업<\/th><th>제목<\/th><th>등급<\/th><th>담당<\/th><th>상태<\/th><th>AI 호출<\/th>/);
  assert.match(html, /Sol high.*Opus high 한도 초과로 넘김/);
  assert.match(html, /<span class="chip g">Sol high<\/span>/);
});

test('the run history writes times the same way as the conductor log', () => {
  const run = sddRun();
  run.steps.chat.attempts = [{ ...attempt('confirmed'), startedAt: NOW }];
  const list = { innerHTML: '', querySelectorAll: () => [] };
  const ctx = loadHelpers(FLOW_HTML);
  Object.assign(ctx, { currentRun: () => run, openArtifact() {}, $: (sel: string) => (sel === '#history' ? list : {}) });
  const from = FLOW_HTML.indexOf('function renderHistory()');
  vm.runInContext(FLOW_HTML.slice(from, FLOW_HTML.indexOf("$('#flowSelect').onchange", from)), ctx);
  ctx.renderHistory();
  assert.ok(list.innerHTML.includes(`<time>${ctx.clock(NOW)}</time>`), list.innerHTML);
});

// A nowrap child (a long limit chip, a toolbar) must not widen the single column past the window: the panels clip.
test('the page columns may shrink below their content', () => {
  assert.match(FLOW_HTML, /\.app \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  const narrow = FLOW_HTML.slice(FLOW_HTML.indexOf('@media (max-width: 900px)'), FLOW_HTML.indexOf('</style>'));
  assert.match(narrow, /main \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(narrow, /footer \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(narrow, /\.limit \{ white-space: normal; \}/);
  // A file path has no space to break at.
  assert.match(FLOW_HTML, /\.box \.dim \{ overflow-wrap: anywhere; \}/);
});

test('sequential implementation shows the task table too', async () => {
  const { taskRows, taskPanelHtml, pauseHtml, pauseActions, pauseAction, state, sent } = loadRunView();
  const { run, nodeId } = parallelRun();
  const node = run.definition.nodes.find((n) => n.id === nodeId)!;
  node.implement = { mode: 'sequential' };
  const step = paused(run, nodeId, { ...rulingPause(), taskId: 'T2' }, { tasksDone: ['T1'] });
  step.attempts = [
    { ...attempt('confirmed'), taskId: 'T2', role: 'implement' },
    { ...attempt('confirmed'), taskId: 'T2', role: 'review', no: 2 },
    { ...attempt('running'), taskId: 'T3', role: 'implement', no: 3 },
  ];
  const rows = plain(taskRows(run, nodeId));
  assert.deepEqual(rows.slice(0, 4).map((r: any) => [r.status, r.attempts]), [['완료', 0], ['지휘자 질문', 2], ['진행', 1], ['대기', 0]]);
  assert.match(taskPanelHtml(run, step, node), /class="task-table"/);
  assert.match(pauseHtml(run, step, node), /판정 보내기/);
  state.rulingPicks.set(`${run.id}:${nodeId}::7`, { F3: 'keep' });
  await pauseAction(run, step, find(pauseActions(step, run), 'rule_findings'));
  assert.deepEqual(sent, [{
    type: 'flow_decision', runId: run.id, nodeId, visit: 7, action: 'rule_findings', rulings: { F1: 'fix', F2: 'keep', F3: 'keep' },
  }]);

  step.pause = { kind: 'failure', visit: 8, error: 'boom' };
  assert.deepEqual(plain(taskRows(run, nodeId)).slice(0, 4).map((r: any) => r.status), ['완료', '실패', '진행', '대기']);
});

test('a run without a plan shows one whole task row', () => {
  const { taskRows } = loadHelpers(FLOW_HTML);
  const run = sddRun();
  const rows = plain(taskRows(run, implementNodeId(run)));
  assert.deepEqual(rows.map((r: any) => [r.id, r.title, r.status]), [['T1', '전체 작업', '대기']]);
});

test('a running conductor call is not shown as a leftover and does not block retry', () => {
  const { openAttempts, retryBlock, pauseActions } = loadHelpers(FLOW_HTML);
  const run = sddRun();
  const nodeId = implementNodeId(run);
  const call = { ...attempt('running'), side: true, role: 'conductor' };
  const step = paused(run, nodeId, { kind: 'failure', error: 'boom' }, { attempts: [call] });
  assert.deepEqual(plain(openAttempts(step)), []);
  assert.equal(retryBlock(run, nodeId), null);
  assert.equal(find(pauseActions(step, run), 'retry').blocked, null);
  assert.deepEqual(ids(pauseActions(step, run)), ['retry', 'skip', 'abort']);
  call.termination = 'unconfirmed';
  assert.match(retryBlock(run, nodeId), /호출 1/);
  assert.equal(openAttempts(step)[0].kind, 'unconfirmed');
});

test('a running conductor call neither locks task retry nor offers release', () => {
  const { taskRetryBlock, taskPauseActions, pauseActions, runActions } = loadHelpers(FLOW_HTML);
  const { run, nodeId } = parallelRun();
  const step = paused(run, nodeId, { kind: 'failure', error: 'step failed' }, {
    tasks: { T2: { status: 'failed', failures: 1, conflictRounds: 0, keptBranches: [], pause: { kind: 'failure', visit: 4, error: 'boom' } } },
    attempts: [{ ...attempt('running'), side: true, role: 'conductor', lane: 'T2' }],
  });
  assert.equal(taskRetryBlock(step, 'T2'), null);
  assert.deepEqual(ids(taskPauseActions(run, step, 'T2')), ['retry', 'abort']);
  assert.doesNotMatch(plain(pauseActions(step, run)).map((a: any) => a.label).join(' '), /종료 다시 확인|해제/);
  run.finishedAt = NOW;
  assert.deepEqual(ids(runActions(run)), ['cleanup']);
  assert.equal(find(runActions(run), 'cleanup').blocked, null);
});

test('conductor rows read the log in time order with how it was applied', () => {
  const { conductorRows, conductorHtml } = loadRunView();
  const run = sddRun();
  const nodeId = implementNodeId(run);
  const base = { nodeId, taskId: 'T2', by: 'Opus' };
  run.conductor = { log: [
    { ...base, at: NOW + 4, kind: 'ask', decision: '답함', reason: '기존 변수를 쓰세요', applied: 'auto' },
    { ...base, at: NOW + 2, kind: 'findings', decision: '고침 1 · 둠 1', reason: '<겹침>', findingIds: ['F1', 'F2'], applied: 'person' },
    { ...base, at: NOW + 3, kind: 'merge_conflict', decision: 'rework_task', reason: '재작업 실패', applied: 'failed' },
    { ...base, at: NOW, kind: 'brief', decision: '메모 더함', reason: '설계 보강', applied: 'auto' },
    { ...base, nodeId: 'final-review', at: NOW + 1, kind: 'failure', decision: 'tier_up:상', reason: '다른 담당 필요', applied: 'opinion' },
  ] };
  const rows = plain(conductorRows(run));
  assert.deepEqual(rows.map((r: any) => r.at), [NOW, NOW + 1, NOW + 2, NOW + 3, NOW + 4]);
  assert.deepEqual(rows.map((r: any) => r.text), [
    'T2 브리프 보강: 메모 더함', 'T2 실패: 등급 올려 다시(상) (의견만)', 'T2 리뷰 지적 2건: 고침 1 · 둠 1 (사람)',
    'T2 합치기 충돌: AI 재작업 (실패)', 'T2 구현 AI 질문 → 지휘자가 답함',
  ]);
  assert.match(rows[2].detail, /<겹침>[\s\S]*F1, F2/);
  assert.equal(conductorRows(run, nodeId).length, 4);
  const html = conductorHtml(run, nodeId);
  assert.match(html, /지휘자 판단[\s\S]*<details\b[\s\S]*&lt;겹침&gt;/);
  assert.doesNotMatch(html, /다른 담당 필요/);
});

test('an expanded conductor judgment stays open after a run update', () => {
  const { handleMessage, side, state } = loadRunView();
  const { run, nodeId } = parallelRun();
  run.current = nodeId;
  const entry = {
    nodeId, taskId: 'T2', by: 'Opus', at: NOW + 1, kind: 'brief', decision: '메모 더함', reason: '첫 판단', applied: 'auto',
  } as const;
  run.conductor = { log: [entry, { ...entry, reason: '펼친 판단' }] };
  const details = () => [...side.innerHTML.matchAll(/<details data-task-key="([^"]+)"( open)?>/g)]
    .map(([, key, open]) => ({ key, open: !!open }));

  handleMessage({ type: 'flow_run', run });
  assert.match(side.innerHTML, /지휘자 판단/);
  const initial = details();
  assert.equal(initial.length, 2);
  assert.notEqual(initial[0].key, initial[1].key, 'judgments at the same time have separate keys');
  assert.ok(initial.every((d) => !d.open));
  state.openTasks.add(initial[1].key);

  const updated = structuredClone(run);
  updated.rev++;
  updated.conductor!.log.push({ ...entry, at: NOW, reason: '이전 시각의 새 판단' });
  handleMessage({ type: 'flow_run', run: updated });
  const redrawn = details();
  assert.equal(redrawn.length, 3);
  assert.deepEqual(redrawn.slice(1), [initial[0], { key: initial[1].key, open: true }]);
  assert.equal(redrawn[0].open, false);
});

test('conductor_ask card preselects rulings and locks until every finding is picked', async () => {
  const { conductorAskActions, rulingsReady, taskCardHtml, taskPauseActions, taskPauseAction, wireRulingPicks, state, sent } = loadRunView();
  const { run, nodeId } = parallelRun();
  const step = run.steps[nodeId];
  const p = rulingPause();
  step.tasks = { T2: { status: 'awaiting', failures: 0, conflictRounds: 0, keptBranches: [], pause: p } };
  const html = taskCardHtml(run, step, 'T2', false);
  assert.deepEqual(ids(conductorAskActions(p)), ['rule_findings', 'abort']);
  assert.match(html, /세 지적을 검토함/);
  assert.match(html, /value="fix" selected>고침/);
  assert.match(html, /value="keep" selected>둠/);
  assert.match(html, /value="" selected/);
  assert.match(html, /재현됨/);
  assert.match(html, /F1와 같음/);
  assert.match(html, /disabled[^>]*>판정 보내기/);
  assert.match(html, />중단<\/button>/);
  assert.equal(rulingsReady(p, {}), false);
  assert.equal(rulingsReady(p, { F3: 'ask' }), false);
  const action = find(taskPauseActions(run, step, 'T2'), 'rule_findings');
  await taskPauseAction(run, step, action);
  assert.deepEqual(sent, []);
  const submit = { disabled: true };
  const input = { dataset: { rulingFinding: 'F3' }, value: 'keep', onchange() {} };
  const card = {
    dataset: { rulingTask: 'T2' },
    querySelector: () => submit,
    querySelectorAll: () => [input],
  };
  wireRulingPicks({ querySelectorAll: () => [card] }, run, step);
  input.onchange();
  assert.equal(submit.disabled, false);
  assert.deepEqual(plain(state.rulingPicks.get(`${run.id}:${nodeId}:T2:7`)), { F3: 'keep' });
  assert.equal(rulingsReady(p, { F3: 'keep' }), true);
  assert.doesNotMatch(taskCardHtml(run, step, 'T2', false), /disabled[^>]*>판정 보내기/);
  await taskPauseAction(run, step, action);
  assert.deepEqual(sent, [{
    type: 'flow_decision', runId: run.id, nodeId, visit: 7, action: 'rule_findings', taskId: 'T2', rulings: { F1: 'fix', F2: 'keep', F3: 'keep' },
  }]);
});

test('ruling picks survive a run update and reset on a new visit', () => {
  const { mergeRun, pauseHtml, sendDecision, handleMessage, state } = loadRunView();
  const { run, nodeId } = parallelRun();
  const node = run.definition.nodes.find((n) => n.id === nodeId);
  paused(run, nodeId, rulingPause());
  const key = `${run.id}:${nodeId}::7`;
  mergeRun(state, run);
  state.rulingPicks.set(key, { F3: 'fix' });
  const update = structuredClone(run);
  update.rev++;
  mergeRun(state, update);
  assert.deepEqual(state.rulingPicks.get(key), { F3: 'fix' });
  assert.doesNotMatch(pauseHtml(update, update.steps[nodeId], node), /disabled[^>]*>판정 보내기/);
  sendDecision(run.id, nodeId, 7, 'rule_findings', { rulings: { F1: 'fix', F2: 'keep', F3: 'fix' } });
  const result = { type: 'flow_decision_result', runId: run.id, nodeId };
  handleMessage({ ...result, ok: false });
  assert.deepEqual(state.rulingPicks.get(key), { F3: 'fix' });
  sendDecision(run.id, nodeId, 7, 'rule_findings', { rulings: { F1: 'fix', F2: 'keep', F3: 'fix' } });
  handleMessage({ ...result, ok: true });
  assert.equal(state.rulingPicks.has(key), false, 'an accepted decision clears the picks even before the next run event');
  state.rulingPicks.set(key, { F3: 'fix' });
  const later = structuredClone(update);
  later.rev++;
  later.steps[nodeId].pause!.visit++;
  mergeRun(state, later);
  assert.equal(state.rulingPicks.has(key), false);
  assert.match(pauseHtml(later, later.steps[nodeId], node), /disabled[^>]*>판정 보내기/);
});

test('opinion and judging lines on pause cards', () => {
  const { pauseHtml, taskCardHtml } = loadRunView();
  const { run, nodeId } = parallelRun();
  const node = run.definition.nodes.find((n) => n.id === nodeId);
  const opinion = { decision: 'tier_up:상', reason: '<담당을 바꿈>', by: 'Opus' };
  const step = paused(run, nodeId, { kind: 'failure', error: 'boom', judging: true, opinion });
  let html = pauseHtml(run, step, node);
  assert.match(html, /지휘자가 보는 중…/);
  assert.match(html, /지휘자 의견: 등급 올려 다시\(상\) — &lt;담당을 바꿈&gt;/);
  assert.doesNotMatch(html, /disabled[^>]*>다시 시도/);
  step.tasks = {
    T2: { status: 'awaiting', failures: 0, conflictRounds: 0, keptBranches: [], pause: { visit: 3, kind: 'merge_conflict', files: ['a'], judging: true, opinion: { ...opinion, decision: 'rework_task' } } },
  };
  html = taskCardHtml(run, step, 'T2', false);
  assert.match(html, /지휘자가 보는 중…/);
  assert.match(html, /지휘자 의견: AI 재작업/);
  assert.doesNotMatch(html, /disabled[^>]*>AI 재작업/);
});

test('loop_max actions lock next model at the end of the list', () => {
  const { pauseActions, pauseHtml, taskPanelHtml, renderRunBar, state, bar, mergeRun } = loadRunView();
  const run = sddRun();
  const nodeId = implementNodeId(run);
  const node = run.definition.nodes.find((n) => n.id === nodeId)!;
  node.implement = { mode: 'loop', loop: { goal: { text: '통과' }, judge: [{ ai: 'claude' }] } };
  node.roles = [{ ai: 'codex' }, { ai: 'claude' }];
  const step = paused(run, nodeId, { kind: 'loop_max', rounds: 1, remaining: ['고칠 것'], opinion: { decision: 'loop_more', reason: '확인 필요', by: 'Codex' } }, {
    loop: { roleIndex: 0, budget: 1, remaining: ['고칠 것'], rounds: [
      { no: 1, roleIndex: 1, commit: '0123456', check: { ok: true, code: 0, tail: '', timedOut: false }, judge: { achieved: false, remaining: ['고칠 것'] }, outcome: 'not_yet' },
    ] },
  });
  const actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['loop_more', 'loop_next_model', 'abort']);
  assert.equal(find(actions, 'loop_next_model').blocked, '다음 모델이 없음');
  assert.equal(find(actions, 'loop_more').blocked, null);
  assert.equal(find(actions, 'abort').via, 'resolve');
  assert.match(pauseHtml(run, step, node), /disabled[^>]*>다음 모델로[\s\S]*다음 모델이 없음/);
  assert.match(pauseHtml(run, step, node), /지휘자 의견: 더 돌림 — 확인 필요/);
  const table = taskPanelHtml(run, step, node);
  assert.match(table, /<th>바퀴<\/th><th>커밋<\/th><th>확인 명령<\/th><th>판정<\/th><th>남은 것<\/th>/);
  assert.match(table, /0123456.*통과.*남음.*고칠 것/);
  mergeRun(state, run);
  renderRunBar();
  assert.match(bar.innerHTML, /반복 1\/1바퀴/);
  step.loop!.rounds[0].roleIndex = 0;
  assert.equal(find(pauseActions(step, run), 'loop_next_model').blocked, null);
});

test('tier_up decisions read with their tier', () => {
  const { actionName } = loadHelpers(FLOW_HTML);
  assert.equal(actionName('tier_up:상'), '등급 올려 다시(상)');
  assert.equal(actionName('tier_up'), '등급 올려 다시');
  assert.equal(actionName('ask'), '사람에게');
  assert.equal(actionName('rule_findings'), '지적 판정');
  assert.equal(actionName('loop_next_model'), '다음 모델로');
});

test('run history lists fallbacks and conductor lines', () => {
  const { runHistory } = loadHelpers(FLOW_HTML);
  const run = sddRun();
  const nodeId = implementNodeId(run);
  run.steps[nodeId].attempts.push(
    { ...attempt('confirmed'), no: 2, startedAt: NOW, ai: 'gemini', model: 'gemini-sol-high', role: 'helper',
      fellBack: [{ ai: 'claude', model: 'claude-opus', effort: 'high', reason: '한도' }] },
    { ...attempt('confirmed'), no: 3, startedAt: NOW + 2, role: 'judge' },
    { ...attempt('confirmed'), no: 4, startedAt: NOW + 3, role: 'conductor' },
  );
  run.conductor = { log: [{ at: NOW + 1, nodeId, taskId: 'T1', kind: 'failure', decision: 'retry', reason: '일시 오류', by: 'Opus', applied: 'opinion' }] };
  const texts = plain(runHistory(run)).map((row: any) => row.text);
  assert.match(texts[0], / · 도움 · /);
  assert.equal(texts[1], '호출 2: Opus high 한도 초과 → Sol high');
  assert.equal(texts[2], '지휘자: T1 실패: 다시 시도 (의견만)');
  assert.match(texts[3], / · 판정 · /);
  assert.match(texts[4], / · 지휘 · /);
});

// The script without its import lines, and only the functions those lines name: one the page forgets to import is missing here too.
function pageScript() {
  const open = '<script type="module">';
  const script = FLOW_HTML.slice(FLOW_HTML.indexOf(open) + open.length, FLOW_HTML.lastIndexOf('</script>'));
  const imported: Record<string, unknown> = {};
  const code = script.replace(/^import \{([^}]*)\} from '\/assets\/js\/([\w.-]+)';$/gm, (_, names: string, file: string) => {
    for (const name of names.split(',').map((n) => n.trim()).filter(Boolean)) {
      assert.ok(name in MODULES[file], `${file} has no ${name}`);
      imported[name] = MODULES[file][name];
    }
    return '';
  });
  return { code: "'use strict';" + code, imported };
}

// Runs the whole inline script against a small fake page, so tests act only through the page, the socket and fetch.
function loadFlowPage(parent?: unknown, storage = new Map<string, string>()) {
  type El = ReturnType<typeof makeEl>;
  function eventTarget() {
    const listeners = new Map<string, ((e: any) => void)[]>();
    return {
      addEventListener(type: string, fn: (e: any) => void) {
        listeners.set(type, [...(listeners.get(type) || []), fn]);
      },
      fire(type: string, props: Record<string, unknown> = {}) {
        const e = {
          type, target: this, currentTarget: this, defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          ...props,
        };
        (this as any)['on' + type]?.(e);
        for (const listener of listeners.get(type) || []) listener(e);
        return e;
      },
    };
  }
  const divEnd = (html: string, from: number) => {
    let depth = 1;
    for (const tag of html.slice(from).matchAll(/<(\/?)div\b/g)) {
      depth += tag[1] ? -1 : 1;
      if (depth === 0) return from + tag.index;
    }
    return html.length;
  };
  const makeEl = (hidden = false) => {
    let html = '';
    let children = new Map<number, El>();
    const tags = (selector: string): El[] => {
      const parsed = selector.match(/^([\w-]+)?(?:\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\])?(:not\(\[disabled\]\))?$/);
      if (!parsed) return [];
      const [, tag, cls, attr, value, enabledOnly] = parsed;
      return [...html.matchAll(/<([\w-]+)\b[^>]*>/g)].flatMap((match, i) => {
        const [markup, name] = match;
        if (tag && tag !== name) return [];
        if (cls && !markup.match(/\sclass="([^"]*)"/)?.[1].split(' ').includes(cls)) return [];
        const disabled = /\sdisabled[\s>]/.test(markup);
        if (enabledOnly && disabled) return [];
        if (attr) {
          const match = markup.match(new RegExp('\\s' + attr + '(?:="([^"]*)")?(?=[\\s>])'));
          if (!match || (value !== undefined && value !== match[1])) return [];
        }
        if (!children.has(i)) {
          const child = makeEl(/\shidden[\s>]/.test(markup));
          child.tagName = name.toUpperCase();
          child.disabled = disabled;
          for (const [, key, value = ''] of markup.matchAll(/\sdata-([\w-]+)(?:="([^"]*)")?(?=[\s>])/g)) {
            child.dataset[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value.replace(/&quot;/g, '"');
          }
          for (const key of ['type', 'value'] as const) child[key] = markup.match(new RegExp('\\s' + key + '="([^"]*)"'))?.[1] || '';
          child.checked = /\schecked[\s>]/.test(markup);
          const after = match.index + markup.length;
          if (name === 'select') {
            const chosen = html.slice(after, html.indexOf('</select>', after)).match(/ value="([^"]*)" selected/)?.[1] ?? '';
            child.value = chosen.replace(/&quot;/g, '"');
          }
          if ('limitWait' in child.dataset) child.innerHTML = html.slice(after, divEnd(html, after));
          if ('roleField' in child.dataset) {
            child.innerHTML = html.slice(after, html.indexOf('</details></div>', after) + '</details>'.length);
          }
          children.set(i, child);
        }
        return [children.get(i)!];
      });
    };
    const el = {
      ...eventTarget(), writes: 0, get innerHTML() { return html; },
      set innerHTML(value: string) { html = value; this.writes++; children = new Map(); },
      textContent: '', value: '', title: '', tagName: '', type: '', hidden, disabled: false, checked: false, dataset: {} as Record<string, string>,
      open: false,
      childElementCount: 0, scrollHeight: 0, scrollTop: 0, clientHeight: 0, onclick: undefined as any, oninput: undefined as any,
      classList: { toggle() {}, add() {}, remove() {} }, focus() { document.activeElement = el; }, select() {}, setAttribute() {},
      contains(other: El): boolean { return other === el || [...children.values()].some((child) => child.contains(other)); },
      querySelectorAll: tags, querySelector: (sel: string) => tags(sel)[0] ?? null,
    };
    return el;
  };
  const page = FLOW_HTML.slice(FLOW_HTML.indexOf('<body>'), FLOW_HTML.indexOf('<script type="module">'));
  const fixed = new Map<string, El>();
  for (const [tag, id] of page.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) fixed.set(id, makeEl(/\shidden[\s>]/.test(tag)));
  // Reassigning innerHTML replaces elements even when the new string is identical.
  const drawn = new Map<string, { parent: El; writes: number; el: El }>();
  const $ = (sel: string): any => {
    const id = sel.match(/^#([\w-]+)$/)?.[1];
    if (!id) return null;
    if (fixed.has(id)) return fixed.get(id);
    const parent = [...fixed.values()].find((el) => el.innerHTML.includes(' id="' + id + '"'));
    if (!parent) return null;
    const previous = drawn.get(id);
    if (previous?.parent !== parent || previous.writes !== parent.writes) {
      const tag = parent.innerHTML.match(new RegExp('<[^>]* id="' + id + '"[^>]*>'))![0];
      const el = makeEl(/\shidden[\s>]/.test(tag));
      el.disabled = /\sdisabled[\s>]/.test(tag);
      el.value = tag.match(/\svalue="([^"]*)"/)?.[1] || '';
      drawn.set(id, { parent, writes: parent.writes, el });
    }
    return drawn.get(id)!.el;
  };
  type Call = { method: string; url: string; body: unknown; reply: (status: number, body: unknown) => Promise<void> };
  const calls: Call[] = [];
  const requests: Pick<Call, 'method' | 'url' | 'body'>[] = [];
  const prompts: string[] = [];
  const promptDefaults: string[] = [];
  const confirms: string[] = [];
  const promptAnswers: (string | null)[] = [];
  const confirmAnswers: boolean[] = [];
  const sockets: any[] = [];
  const messages: any[] = [];
  const timers: (() => void)[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send(data: string) { messages.push(JSON.parse(data)); }
    constructor() { sockets.push(this); }
  }
  const window: any = eventTarget();
  window.parent = parent ?? window;
  const document = { ...eventTarget(), visibilityState: 'visible', documentElement: makeEl(), querySelector: $, createElement: () => makeEl(), activeElement: null as El | null };
  resetModules();
  const { code, imported } = pageScript();
  vm.runInNewContext(code, {
    ...imported, window, WebSocket: Socket, location: { protocol: 'http:', host: '127.0.0.1:7900' },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
    document,
    setInterval() {}, setTimeout: (fn: () => void) => { timers.push(fn); },
    alert: (text: string) => assert.fail(text),
    prompt: (text: string, initial: string) => {
      prompts.push(text);
      promptDefaults.push(initial);
      return promptAnswers.length ? promptAnswers.shift() : assert.fail(text);
    },
    confirm: (text: string) => { confirms.push(text); return confirmAnswers.length ? confirmAnswers.shift() : assert.fail(text); },
    fetch: (url: string, init: { method?: string; body?: string } = {}) => new Promise((resolve) => {
      const sent = { method: init.method ?? 'GET', url, body: init.body === undefined ? undefined : JSON.parse(init.body) };
      requests.push(sent);
      calls.push({
        ...sent,
        reply: (status, body) => {
          resolve({ ok: status < 400, status, json: async () => structuredClone(body), text: async () => String(body) });
          return tick();
        },
      });
    }),
  });
  const socket = () => sockets.at(-1);
  const push = (msg: unknown) => socket().onmessage({ data: JSON.stringify(msg) });
  const info = (...features: string[]) => push({ type: 'hub_info', features });
  const pending = (url: string) => {
    const at = calls.findIndex((c) => c.url === url);
    assert.ok(at >= 0, 'no open request to ' + url);
    return calls.splice(at, 1)[0];
  };
  const reconnect = () => {
    socket().onclose();
    timers.shift()!();
    socket().onopen();
  };
  const notice = () => ($('#notice').hidden ? '' : $('#notice').innerHTML);
  const runTimers = () => timers.splice(0).forEach((timer) => timer());
  const open = () => socket().onopen();
  return { $, window, document, storage, calls, requests, prompts, promptDefaults, confirms, promptAnswers, confirmAnswers, messages, open, push, info, pending, reconnect, notice, runTimers };
}

const tick = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve)); };
const META = '/api/flows/meta';
const DEFS = '/api/flows/definitions';
const RUNS = '/api/flows/runs';
const NOT_FOUND = { error: 'Not found' };
const OFF_TEXT = '작업 루틴이 꺼졌습니다. 설정 &gt; 작업 루틴에서 다시 켤 수 있습니다.';
const KEPT_TEXT = '저장하지 않은 편집은 이 화면에 남아 있습니다.';

function myFlow() {
  return { ...builtIn(), id: 'mine', name: '내 흐름' };
}

function builtIn() {
  return structuredClone(PRESETS.find((p) => p.id === 'sdd')!);
}

const metaEntry = (def: ReturnType<typeof myFlow>, preset = false) => ({
  id: def.id, name: def.name, preset, available: true, reasons: [], preflight: [], def,
});

function flowMeta(over: Record<string, unknown> = {}) {
  const def = myFlow();
  return {
    flows: [metaEntry(def), metaEntry(builtIn(), true)],
    empty: false, problems: [], geminiWrite: null, disabledAis: [], combos: { claude: [], codex: [], gemini: [] },
    repos: ['alarm'], docDirs: ['docs'], commands: [], ...over,
  };
}

const flowDefs = (allowFullAccess = true) => ({ hash: 'h1', presets: [builtIn()], defs: [myFlow()], problems: [], allowFullAccess });

async function openFlowPage(opts: { meta?: unknown; defs?: unknown; runs?: unknown[]; parent?: unknown; storage?: Map<string, string> } = {}) {
  const page = loadFlowPage(opts.parent, opts.storage);
  page.info('flow');
  await page.pending(META).reply(200, opts.meta ?? flowMeta());
  await page.pending(DEFS).reply(200, opts.defs ?? flowDefs());
  await page.pending(RUNS).reply(200, { runs: opts.runs ?? [] });
  assert.deepEqual(page.calls, []);
  return page;
}

async function editFlowPage(page: Awaited<ReturnType<typeof openFlowPage>>) {
  renameFlow(page, '고친 이름');
  assert.equal(page.window.flowHasUnsaved(), true);
  assert.equal(page.$('#editSave').disabled, false);
}

type FlowPage = Awaited<ReturnType<typeof openFlowPage>>;
const chooseFlow = (page: FlowPage, id: string) =>
  page.$('#flowList').querySelector('[data-flow-id="' + id + '"]').fire('click');
const chooseStep = (page: FlowPage, id: string) =>
  page.$('#editRows').querySelector('[data-step="' + id + '"]').fire('click');
const chooseView = (page: FlowPage, view: 'edit' | 'runs') =>
  page.$(view === 'edit' ? '#viewEdit' : '#viewRuns').fire('click');

function renameFlow(page: FlowPage, value: string) {
  page.$('#flowRename').fire('click');
  const input = page.$('#editName');
  input.value = value;
  input.fire('input');
  input.fire('keydown', { key: 'Enter' });
}

async function readFlows(page: FlowPage, defs = flowDefs(), meta = flowMeta()) {
  await page.pending(META).reply(200, meta);
  await page.pending(DEFS).reply(200, defs);
}

test('choosing any flow opens it for editing', async () => {
  const page = await openFlowPage();
  for (const id of ['mine', 'sdd']) {
    chooseFlow(page, id);
    assert.equal(page.$('#editBar').hidden, false);
    assert.equal(page.$('#editSave').disabled, false);
    assert.equal(page.$('#editDirty').hidden, true);
    assert.equal(page.$('#editCancel').disabled, true);
    assert.match(page.$('#editSide').innerHTML, /선택한 단계/);
    assert.equal(Boolean(page.$('#flowRename')), id === 'mine');
    assert.equal(Boolean(page.$('#flowDelete')), id === 'mine');
    assert.ok(page.$('#flowCopy'));
  }
  assert.deepEqual(page.requests.map((r) => r.url), [META, RUNS, DEFS]);
});

test('the empty graph hint is shown only when there is no flow in either view', async () => {
  const page = await openFlowPage();
  assert.equal(page.$('#editGraphEmpty').hidden, true);
  chooseView(page, 'runs');
  assert.equal(page.$('#graphEmpty').hidden, true);

  const empty = await openFlowPage({ defs: { ...flowDefs(), defs: [], presets: [] }, meta: flowMeta({ flows: [] }) });
  assert.equal(empty.$('#editGraphEmpty').hidden, false);
  chooseView(empty, 'runs');
  assert.equal(empty.$('#graphEmpty').hidden, false);
});

test('saving a built-in flow asks for a name and leaves the original', async () => {
  const page = await openFlowPage();
  chooseFlow(page, 'sdd');
  const label = page.$('#editSide').querySelector('[data-field="label"]');
  label.value = '편집';
  label.fire('input');
  page.promptAnswers.push(' SDD ', null);
  await page.$('#editSave').onclick();
  assert.deepEqual(page.promptDefaults, ['SDD 사본', ' SDD ']);
  assert.match(page.prompts[1], /같은 이름의 작업 루틴이 있습니다/);
  assert.deepEqual(page.calls, []);
  assert.equal(page.window.flowHasUnsaved(), true);
  page.promptAnswers.push('SDD 사본');
  page.$('#editSave').fire('click');
  const save = page.pending(DEFS);
  assert.equal(save.method, 'POST');
  const body = save.body as EntryInput;
  assert.ok(!('id' in body));
  assert.equal(body.name, 'SDD 사본');
  assert.equal(body.nodes[0].label, '편집');
  await save.reply(200, { id: 'copy', hash: 'h2' });
  await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [myFlow(), { ...builtIn(), ...body, id: 'copy' }] });
  assert.ok(page.$('#flowRename'), 'the saved copy becomes an own flow');
  chooseFlow(page, 'sdd');
  assert.equal(page.$('#editSide').querySelector('[data-field="label"]').value, builtIn().nodes[0].label);
});

test('after a save the same step stays selected', async () => {
  const page = await openFlowPage();
  await editFlowPage(page);
  chooseStep(page, 'implement');
  const side = page.$('#editSide');
  side.scrollTop = 150;
  const field = side.querySelector('[data-field="label"]');
  field.focus();
  page.$('#editSave').fire('click');
  const save = page.pending(DEFS + '/mine');
  await save.reply(200, { id: 'mine', hash: 'h2' });
  await readFlows(page, { ...flowDefs(), hash: 'h2' });
  assert.match(side.innerHTML, /class="dim">implement</);
  assert.equal(side.scrollTop, 150);
  assert.equal(page.document.activeElement, field);
  assert.equal(side.querySelector('[data-field="label"]'), field);
  assert.equal(page.window.flowHasUnsaved(), false);
  assert.equal(page.$('#editBar').hidden, false);
});

test('a change made while saving stays unsaved', async () => {
  const page = await openFlowPage();
  await editFlowPage(page);
  chooseStep(page, 'implement');
  page.$('#editSave').fire('click');
  const save = page.pending(DEFS + '/mine');
  const label = page.$('#editSide').querySelector('[data-field="label"]');
  label.value = '저장 중 고친 단계';
  label.fire('input');
  await save.reply(200, { id: 'mine', hash: 'h2' });
  await readFlows(page, { ...flowDefs(), hash: 'h2' });
  assert.equal(page.window.flowHasUnsaved(), true);
  page.$('#editSave').fire('click');
  const next = page.pending(DEFS + '/mine').body as EntryInput & { baseHash: string };
  assert.equal(next.baseHash, 'h2');
  assert.equal(next.nodes.find((n) => n.id === 'implement')!.label, '저장 중 고친 단계');
});

test('a file changed elsewhere replaces a clean edit and keeps a changed one', async () => {
  const { startEdit, reopenPlan, nameProblem } = loadHelpers(FLOW_HTML);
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

  const page = await openFlowPage();
  chooseStep(page, 'implement');
  page.push({ type: 'flow_config' });
  await readFlows(page, changed);
  assert.match(page.$('#flowList').innerHTML, /다른 이름/);
  assert.match(page.$('#editSide').innerHTML, /class="dim">implement</);
  await editFlowPage(page);
  page.push({ type: 'flow_config' });
  await readFlows(page, gone);
  assert.match(page.$('#flowList').innerHTML, /고친 이름/);
  assert.equal(page.window.flowHasUnsaved(), true);
  page.$('#editSave').fire('click');
  assert.equal((page.pending(DEFS + '/mine').body as { baseHash: string }).baseHash, 'h2');

  const clean = await openFlowPage();
  clean.push({ type: 'flow_config' });
  await readFlows(clean, { ...gone, presets: [builtIn()] });
  assert.doesNotMatch(clean.$('#flowList').innerHTML, /data-flow-id="mine"/);
  assert.match(clean.notice(), /사라졌습니다/);
});

test('switching to the runs and back keeps the edit', async () => {
  const page = await openFlowPage();
  await editFlowPage(page);
  chooseStep(page, 'implement');
  chooseView(page, 'runs');
  assert.equal(page.$('#editBar').hidden, true);
  assert.match(page.$('#viewEdit').textContent, /●/);
  assert.equal(page.storage.get('claude-alarm-flow-view'), 'runs');
  const restored = await openFlowPage({ storage: page.storage });
  assert.equal(restored.$('#editBar').hidden, true);
  chooseView(page, 'edit');
  assert.equal(page.$('#editBar').hidden, false);
  assert.match(page.$('#editSide').innerHTML, /class="dim">implement</);
  assert.equal(page.window.flowHasUnsaved(), true);
  assert.equal(page.storage.get('claude-alarm-flow-view'), 'edit');
  assert.deepEqual(page.confirms, []);
});

test('the flow being changed cannot be run until it is saved', async () => {
  const page = await openFlowPage();
  await editFlowPage(page);
  chooseView(page, 'runs');
  page.$('#instruction').value = '고쳐 주세요';
  page.$('#instruction').fire('input');
  assert.equal(page.$('#runBtn').disabled, true);
  assert.equal(page.$('#runBtn').title, '고친 내용을 저장한 뒤 실행하세요');
  await page.$('#runBtn').onclick();
  assert.deepEqual(page.calls, []);
  page.$('#flowSelect').value = 'sdd';
  page.$('#flowSelect').fire('change');
  assert.equal(page.$('#runBtn').disabled, false);
  page.$('#runBtn').fire('click');
  assert.equal((page.pending(RUNS).body as { defId: string }).defId, 'sdd');
  assert.equal(page.window.flowHasUnsaved(), true);
});

test('a new flow starts with chat, implement and report', async () => {
  const page = await openFlowPage({ meta: flowMeta({
    disabledAis: ['claude'], combos: { claude: [{ model: 'c' }], codex: [{ model: 'g' }], gemini: [] },
  }), defs: { ...flowDefs(), defs: [{ ...myFlow(), name: '새 작업 루틴' }] } });
  page.$('#flowNew').fire('click');
  assert.match(page.$('#flowList').innerHTML, /새 작업 루틴 2/);
  assert.equal(page.window.flowHasUnsaved(), true);
  assert.equal(page.window.fire('beforeunload').defaultPrevented, true);
  page.confirmAnswers.push(false);
  chooseFlow(page, 'mine');
  assert.match(page.confirms[0], /버리고 나갈까요/);
  assert.equal(page.window.flowHasUnsaved(), true);
  page.$('#editSave').fire('click');
  const body = page.pending(DEFS).body as EntryInput;
  assert.equal(body.name, '새 작업 루틴 2');
  assert.deepEqual(body.nodes.map((n) => [n.kind, n.label, n.roles?.[0]?.ai]), [
    ['chat', '대화', 'codex'], ['implement', '구현', 'codex'], ['report', '보고', undefined],
  ]);
  assert.deepEqual(body.edges, [{ from: 'chat', to: 'implement', kind: 'next' }, { from: 'implement', to: 'report', kind: 'next' }]);
});

test('revert and leaving discard edits, including a copied draft', async () => {
  const page = await openFlowPage();
  await editFlowPage(page);
  page.confirmAnswers.push(true);
  page.$('#editCancel').fire('click');
  await readFlows(page);
  assert.match(page.$('#flowList').innerHTML, /내 흐름/);
  assert.equal(page.window.flowHasUnsaved(), false);
  page.$('#flowCopy').fire('click');
  assert.equal(page.window.flowHasUnsaved(), true);
  assert.match(page.$('#flowList').innerHTML, /내 흐름 사본/);
  page.confirmAnswers.push(true);
  page.$('#editCancel').fire('click');
  assert.doesNotMatch(page.$('#flowList').innerHTML, /내 흐름 사본/);
  chooseFlow(page, 'mine');
  await editFlowPage(page);
  page.confirmAnswers.push(false, true);
  assert.equal(page.window.flowCanLeave(), false);
  assert.equal(page.window.flowCanLeave(), true);
  assert.equal(page.window.flowHasUnsaved(), false);
  chooseFlow(page, 'mine');
  assert.doesNotMatch(page.$('#flowList').innerHTML, /고친 이름/);
});

test('a delete refused as changed reloads and says so', async () => {
  for (const action of ['delete', 'cancel', 'gone', 'clean']) {
    const page = await openFlowPage();
    if (action === 'clean') chooseStep(page, 'implement');
    else await editFlowPage(page);
    page.confirmAnswers.push(true);
    page.$('#flowDelete').fire('click');
    const first = page.pending(DEFS + '/mine/delete');
    assert.deepEqual(first.body, { baseHash: 'h1' });
    await first.reply(409, { error: 'conflict' });
    const external = {
      ...myFlow(), name: '새로 읽은 이름',
      nodes: myFlow().nodes.map((n) => n.id === 'implement' ? { ...n, label: '새로 읽은 구현' } : n),
    };
    await readFlows(page, { ...flowDefs(), hash: 'h2', defs: action === 'gone' ? [] : [external] });
    if (action === 'gone') {
      assert.match(page.notice(), /이미 지워졌습니다/);
      assert.doesNotMatch(page.$('#flowList').innerHTML, /data-flow-id="mine"/);
      continue;
    }
    assert.match(page.notice(), /다른 곳에서 바뀌었습니다\. 확인 뒤 다시 지우세요/);
    if (action === 'clean') {
      const newest = {
        ...external, name: '다시 바뀐 이름',
        nodes: external.nodes.map((n) => n.id === 'implement' ? { ...n, label: '다시 바뀐 구현' } : n),
      };
      const checkEdit = (name: string, label: string) => {
        assert.ok(page.$('#flowList').innerHTML.includes(name), 'the list shows ' + name);
        assert.ok(page.$('#editRows').innerHTML.includes(label), 'the rows show ' + label);
        assert.equal(page.$('#editSide').querySelector('[data-field="label"]').value, label);
        assert.equal(page.window.flowHasUnsaved(), false);
      };
      checkEdit(external.name, '새로 읽은 구현');
      page.push({ type: 'flow_config' });
      await readFlows(page, { ...flowDefs(), hash: 'h3', defs: [newest] });
      checkEdit(newest.name, '다시 바뀐 구현');
      page.confirmAnswers.push(true);
      page.$('#flowDelete').fire('click');
      assert.match(page.confirms[1], /다시 바뀐 이름[^]*다른 곳에서 바뀐 내용까지 지웁니다/);
      const second = page.pending(DEFS + '/mine/delete');
      assert.deepEqual(second.body, { baseHash: 'h3' });
      await second.reply(200, { id: 'mine', hash: 'h4' });
      await readFlows(page, { ...flowDefs(), hash: 'h4', defs: [] });
      assert.doesNotMatch(page.$('#flowList').innerHTML, /data-flow-id="mine"/);
      continue;
    }
    page.confirmAnswers.push(action === 'delete');
    page.$('#flowDelete').fire('click');
    assert.match(page.confirms[1], /새로 읽은 이름[^]*다른 곳에서 바뀐 내용까지 지웁니다/);
    if (action === 'delete') {
      const second = page.pending(DEFS + '/mine/delete');
      assert.deepEqual(second.body, { baseHash: 'h2' });
      await second.reply(200, { id: 'mine', hash: 'h3' });
      await readFlows(page, { ...flowDefs(), hash: 'h3', defs: [] });
      assert.doesNotMatch(page.$('#flowList').innerHTML, /data-flow-id="mine"/);
    } else {
      assert.deepEqual(page.calls, []);
      assert.match(page.$('#flowList').innerHTML, /고친 이름/);
      page.$('#editSave').fire('click');
      const save = page.pending(DEFS + '/mine');
      assert.deepEqual({ name: (save.body as any).name, hash: (save.body as any).baseHash }, { name: '고친 이름', hash: 'h1' });
      await save.reply(409, { error: 'conflict' });
      await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [external] });
      assert.match(page.$('#editMsg').innerHTML, /다른 곳에서 파일이 바뀌었습니다/);
      assert.equal(page.window.flowHasUnsaved(), true);
      page.confirmAnswers.push(true);
      page.$('#editReload').fire('click');
      await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [external] });
      assert.equal(page.window.flowHasUnsaved(), false);
      assert.match(page.$('#flowList').innerHTML, /새로 읽은 이름/);
    }
  }
});

test('a delete conflict with the same hash shows the hub reason without offering to delete external changes', async () => {
  const page = await openFlowPage();
  const error = '파일이 사용 중 — 잠시 뒤 다시 시도';
  page.confirmAnswers.push(true, true);
  page.$('#flowDelete').fire('click');
  const first = page.pending(DEFS + '/mine/delete');
  await first.reply(409, { error });
  await readFlows(page);
  assert.ok(page.notice().includes('지우지 못함: ' + error), page.notice());
  page.$('#flowDelete').fire('click');
  assert.equal(page.confirms[1], page.confirms[0]);
  assert.doesNotMatch(page.confirms[1], /다른 곳에서 바뀐 내용까지 지웁니다/);
  assert.deepEqual(page.pending(DEFS + '/mine/delete').body, first.body);
});

test('an old read that ends after a save changes nothing', async () => {
  for (const [draft, changeWhileSaving] of [[false, false], [false, true], [true, false], [true, true]]) {
    const page = await openFlowPage();
    if (draft) page.$('#flowNew').fire('click');
    else await editFlowPage(page);
    chooseStep(page, 'implement');
    page.push({ type: 'flow_config' });
    await page.pending(META).reply(200, flowMeta());
    const old = page.pending(DEFS);
    page.$('#editSave').fire('click');
    const id = draft ? 'created' : 'mine';
    const save = page.pending(draft ? DEFS : DEFS + '/mine');
    const during = page.$('#editSide').querySelector('[data-field="label"]');
    if (changeWhileSaving) {
      during.value = '저장하는 동안 변경';
      during.fire('input');
    }
    await save.reply(200, { id, hash: 'h2' });
    await old.reply(200, { ...flowDefs(), hash: 'old', defs: [] });
    assert.match(page.$('#flowList').innerHTML, new RegExp('data-flow-id="' + id + '"'));
    assert.match(page.$('#editSide').innerHTML, /class="dim">implement</);
    const stored = { ...builtIn(), ...save.body as EntryInput, id };
    await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [stored] });
    assert.match(page.$('#flowList').innerHTML, new RegExp('data-flow-id="' + id + '"'));
    assert.match(page.$('#editSide').innerHTML, /class="dim">implement</);
    assert.equal(page.window.flowHasUnsaved(), changeWhileSaving);
    page.$('#editSave').fire('click');
    const next = page.pending(DEFS + '/' + id).body as EntryInput & { baseHash: string };
    assert.equal(next.baseHash, 'h2');
    assert.equal(next.name, stored.name);
    assert.equal(next.nodes.find((n) => n.id === 'implement')!.label, during.value);
  }
});

test('a definition read waits for a save, and a stale read cannot undo a delete', async () => {
  const page = await openFlowPage();
  chooseStep(page, 'implement');
  const side = page.$('#editSide');
  const original = side.querySelector('[data-field="label"]');
  page.$('#editSave').fire('click');
  const save = page.pending(DEFS + '/mine');
  page.push({ type: 'flow_config' });
  await readFlows(page, { ...flowDefs(), hash: 'elsewhere', defs: [{ ...myFlow(), name: '다른 이름' }] });
  assert.equal(side.querySelector('[data-field="label"]'), original);
  await save.reply(409, { error: 'conflict' });
  await readFlows(page, { ...flowDefs(), hash: 'elsewhere', defs: [{ ...myFlow(), name: '다른 이름' }] });
  assert.match(page.$('#flowList').innerHTML, /다른 이름/);

  page.push({ type: 'flow_config' });
  await page.pending(META).reply(200, flowMeta());
  const stale = page.pending(DEFS);
  page.confirmAnswers.push(true);
  page.$('#flowDelete').fire('click');
  const remove = page.pending(DEFS + '/mine/delete');
  assert.deepEqual(remove.body, { baseHash: 'elsewhere' });
  await remove.reply(200, { id: 'mine', hash: 'h3' });
  await stale.reply(200, flowDefs());
  assert.doesNotMatch(page.$('#flowList').innerHTML, /data-flow-id="mine"/);
  await readFlows(page, { ...flowDefs(), hash: 'h3', defs: [] });
  assert.doesNotMatch(page.$('#flowList').innerHTML, /data-flow-id="mine"/);
});

test('a clean external refresh waits for the focused step input', async () => {
  const page = await openFlowPage();
  const side = page.$('#editSide');
  const label = side.querySelector('[data-field="label"]');
  label.focus();
  page.push({ type: 'flow_config' });
  await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [{ ...myFlow(), name: '다른 이름' }] });
  assert.equal(page.document.activeElement, label);
  assert.equal(side.querySelector('[data-field="label"]'), label);
  assert.match(page.$('#flowList').innerHTML, /내 흐름/);
  page.$('#viewEdit').focus();
  page.window.fire('focus');
  await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [{ ...myFlow(), name: '다른 이름' }] });
  assert.match(page.$('#flowList').innerHTML, /다른 이름/);
});

test('delete refuses an outside change that was hidden by field focus when pressed', async () => {
  const page = await openFlowPage();
  const side = page.$('#editSide');
  chooseStep(page, 'implement');
  const label = side.querySelector('[data-field="label"]');
  label.focus();
  const flow = myFlow();
  const external = { ...flow, name: '새 이름', nodes: flow.nodes.map((node) =>
    node.id === 'implement' ? { ...node, label: '새 구현' } : node) };

  page.window.fire('blur');
  page.window.fire('focus');
  await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [external] });
  assert.notEqual(label.value, '새 구현');
  const remove = page.$('#flowDelete');
  remove.fire('pointerdown', { button: 0, pointerId: 1 });
  remove.focus();
  side.fire('focusout', { target: label, relatedTarget: remove });
  page.runTimers();
  assert.equal(page.$('#flowDelete'), remove, 'the pressed delete button must stay mounted');
  page.window.fire('pointerup', { pointerId: 1 });
  remove.fire('click');
  page.runTimers();

  assert.deepEqual(page.confirms, []);
  assert.deepEqual(page.calls, []);
  assert.match(page.notice(), /다른 곳에서 바뀌었습니다\. 확인 뒤 다시 지우세요/);
  assert.equal(side.querySelector('[data-field="label"]').value, '새 구현');
  page.confirmAnswers.push(true);
  page.$('#flowDelete').fire('click');
  assert.match(page.confirms[0], /새 이름[^]*다른 곳에서 바뀐 내용까지 지웁니다/);
  assert.deepEqual(page.pending(DEFS + '/mine/delete').body, { baseHash: 'h2' });

  const clean = await openFlowPage();
  clean.window.fire('focus');
  await readFlows(clean, { ...flowDefs(), hash: 'h2', defs: [external] });
  assert.match(clean.$('#flowList').innerHTML, /새 이름/);
  clean.confirmAnswers.push(true);
  clean.$('#flowDelete').fire('click');
  assert.match(clean.confirms[0], /작업 루틴 "새 이름"을 지울까요/);
  assert.doesNotMatch(clean.confirms[0], /다른 곳에서/);
  assert.deepEqual(clean.pending(DEFS + '/mine/delete').body, { baseHash: 'h2' });
});

test('coming back to the window reads the flows again', async () => {
  const page = await openFlowPage();
  chooseView(page, 'runs');
  page.document.visibilityState = 'hidden';
  page.document.fire('visibilitychange');
  assert.deepEqual(page.calls, []);
  page.document.visibilityState = 'visible';
  page.document.fire('visibilitychange');
  const external = { ...myFlow(), name: '새로 읽은 흐름' };
  await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [external] }, flowMeta({
    flows: [{ ...metaEntry(external), reasons: ['다른 곳에서 바뀐 이유'] }, metaEntry(builtIn(), true)],
  }));
  assert.match(page.$('#flowSelect').innerHTML, /새로 읽은 흐름/);
  assert.match(page.notice(), /다른 곳에서 바뀐 이유/);
  page.window.fire('focus');
  await readFlows(page);
  assert.match(page.$('#flowSelect').innerHTML, /내 흐름/);
});

test('an own flow with an id differing only by case from a built-in is editable and deletable', async () => {
  const own = { ...myFlow(), id: 'SDD' };
  const page = await openFlowPage({ defs: { ...flowDefs(), defs: [own] } });
  chooseFlow(page, 'SDD');
  await editFlowPage(page);
  page.$('#editSave').fire('click');
  await page.pending(DEFS + '/SDD').reply(200, { id: 'SDD', hash: 'h2' });
  await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [own] });
  page.confirmAnswers.push(true);
  page.$('#flowDelete').fire('click');
  assert.deepEqual(page.pending(DEFS + '/SDD/delete').body, { baseHash: 'h2' });
});

test('the conductor is set next to the flow list', async () => {
  const conductor = { roles: [{ ai: 'codex' as const }], autoProceed: true };
  const page = await openFlowPage({ defs: { ...flowDefs(), defs: [{ ...myFlow(), conductor }] } });
  assert.match(page.$('#conductor').innerHTML, /지휘자[^]*결정하고 바로 진행/);
  assert.ok(page.$('#conductor').querySelector('[data-role-field="conductor.roles"]'));
  assert.doesNotMatch(page.$('#editSide').innerHTML, /흐름 설정|conductorAutoProceed/);
  const auto = page.$('#conductorAutoProceed');
  auto.checked = false;
  auto.fire('change');
  page.$('#editSave').fire('click');
  assert.deepEqual((page.pending(DEFS + '/mine').body as EntryInput).conductor, { ...conductor, autoProceed: false });
});

test('the rework choice writes and clears the reject line', async () => {
  const { setRework, reworkTargets } = loadHelpers(FLOW_HTML);
  const def = myFlow();
  const review = def.nodes.find((n) => n.id === 'final-review');
  assert.deepEqual(plain(reworkTargets(def, review)), [
    { id: 'chat', label: 'Design' }, { id: 'plan', label: 'Write plan' }, { id: 'implement', label: 'Implement' },
  ]);
  const edges = setRework(def.edges, 'final-review', null);
  assert.deepEqual(plain(setRework(edges, 'final-review', 'implement')), def.edges);
  assert.ok(def.edges.some((e) => e.from === 'approve' && e.kind === 'reject'));

  const page = await openFlowPage();
  await editFlowPage(page);
  const { $, pending } = page;
  const select = (id: string) => $('#editRows').querySelector('[data-step="' + id + '"]').fire('click');
  const choices = () => $('#editSide').innerHTML.match(/<select id="editReworkTo">([^]*?)<\/select>/)?.[1];
  select('final-review');
  assert.match($('#editSide').innerHTML, /고칠 것이 있으면<select id="editReworkTo">/);
  assert.match(choices()!, /<option value="implement" selected>Implement 단계로 되돌리기<\/option>/);
  assert.match(choices()!, /^<option value="">되돌리지 않고 다음 단계에 결과 넘기기<\/option>/);
  assert.match(choices()!, /<option value="plan">Write plan 단계로 되돌리기<\/option>/);
  select('approve');
  assert.match(choices()!, /^<option value="">바로 앞 작성·구현 단계로 되돌리기<\/option>/);
  $('#editReworkTo').value = '';
  $('#editReworkTo').onchange();
  $('#editSave').onclick();
  const { body } = pending(DEFS + '/mine');
  assert.deepEqual((body as { edges: typeof def.edges }).edges, def.edges.filter((e) => e.from !== 'approve' || e.kind !== 'reject'));
});

test('refreshing the conductor picker offers the new models without losing the edit', async () => {
  const oldModels = { codex: { list: [{ name: 'Old model', options: [{ model: 'old', effort: 'high' }] }], readAt: NOW } };
  const newModels = { codex: { list: [{ name: 'GPT-6.3-Astra', options: [{ model: 'gpt-6.3-astra', effort: 'high' }] }], readAt: NOW + MIN } };
  const page = await openFlowPage({ meta: flowMeta({ models: oldModels }) });
  await editFlowPage(page);
  const { $, document, pending, push } = page;
  const picker = () => $('#conductor').querySelector('[data-role-field]');
  assert.match(picker().innerHTML, /Old model/);
  const refresh = picker().querySelector('[data-model-refresh]');
  refresh.focus();
  refresh.fire('click');
  const request = pending('/api/flows/models/refresh');
  assert.equal(request.method, 'POST');
  assert.deepEqual(request.body, {});

  $('#flowRename').fire('click');
  const name = $('#editName');
  name.focus();
  name.value = '새 이름';
  name.fire('input');
  const writes = $('#editSide').writes;
  push({ type: 'flow_config' });
  await request.reply(200, { models: newModels });
  await pending(META).reply(200, flowMeta({ models: oldModels }));
  await pending(DEFS).reply(200, flowDefs());
  assert.equal($('#editSide').writes, writes);
  assert.equal($('#editName'), name);
  assert.equal(document.activeElement, name);
  assert.equal(name.value, '새 이름');
  assert.match(picker().innerHTML, /GPT-6\.3-Astra/);
  assert.doesNotMatch(picker().innerHTML, /Old model/);
  const add = picker().querySelector('[data-role-add]');
  add.fire('click');
  assert.match(picker().innerHTML, /Astra high<\/span>/);
  assert.match(picker().innerHTML, /aria-pressed="true"[^>]*>high<\/button>/);
  $('#editSave').onclick();
  const { body } = pending(DEFS + '/mine');
  assert.equal((body as EntryInput).name, '새 이름');
  assert.deepEqual((body as EntryInput).conductor?.roles, [{ ai: 'codex', model: 'gpt-6.3-astra', effort: 'high' }]);
});

test('refreshing an implement tab updates the current pickers and preserves form focus', async () => {
  const oldModels = { codex: { list: [{ name: 'Old model', options: [{ model: 'old', effort: 'high' }] }], readAt: NOW } };
  const newModels = { codex: { list: [{ name: 'GPT-6.3-Astra', options: [{ model: 'gpt-6.3-astra', effort: 'high' }] }], readAt: NOW + MIN } };
  const page = await openFlowPage({ meta: flowMeta({ models: oldModels }) });
  await editFlowPage(page);
  const { $, document, pending } = page;
  $('#editRows').querySelector('[data-step="implement"]').fire('click');
  const side = $('#editSide');
  const boxes = () => side.querySelectorAll('[data-role-field]');
  const box = () => side.querySelector('[data-role-field="implement.taskReview.reviewers[0]"]');
  const refresh = () => box().querySelector('[data-model-refresh]');
  side.querySelector('[data-implement-tab="review"]').fire('click');

  const original = box();
  refresh().fire('click');
  // Changing roles redraws the panel before the request resolves.
  original.querySelector('[data-role-add]').fire('click');
  assert.notEqual(box(), original);
  assert.match(box().innerHTML, />Old high<\/span>/);
  assert.ok(boxes().length > 1);
  for (const [i, picker] of boxes().entries()) {
    picker.querySelector('details').open = i < 2;
    if (i < 2) picker.querySelector('.role-choices').scrollTop = 30 + i;
  }
  const label = side.querySelector('[data-field="label"]');
  label.focus();
  label.value = '구현 중';
  label.fire('input');
  const writes = side.writes;
  await pending('/api/flows/models/refresh').reply(200, { models: newModels });

  assert.equal(side.writes, writes);
  assert.equal(side.querySelector('[data-field="label"]'), label);
  assert.equal(document.activeElement, label);
  assert.equal(label.value, '구현 중');
  assert.match(box().innerHTML, />Old high<\/span>/);
  for (const [i, picker] of boxes().entries()) {
    assert.match(picker.innerHTML, /GPT-6\.3-Astra/);
    assert.equal(picker.querySelector('details').open, i < 2);
    if (i < 2) assert.equal(picker.querySelector('.role-choices').scrollTop, 30 + i);
  }

  refresh().focus();
  refresh().fire('click');
  await pending('/api/flows/models/refresh').reply(500, { error: 'reader unavailable' });
  assert.equal(side.writes, writes);
  assert.equal(document.activeElement, refresh());
  for (const picker of boxes()) {
    assert.match(picker.innerHTML, /GPT-6\.3-Astra[^]*title="reader unavailable">목록을 다시 읽지 못했습니다/);
  }
});

test('accepted settings redraw only changed role pickers and the full access line', async () => {
  const oldModels = { codex: { list: [{ name: 'Old model', options: [{ model: 'old', effort: 'high' }] }], readAt: NOW } };
  const newModels = { gemini: { list: [{ name: 'New model', options: [{ model: 'new', effort: 'low' }] }], readAt: NOW + MIN } };
  const page = await openFlowPage({ meta: flowMeta({ models: oldModels, disabledAis: ['gemini'] }) });
  chooseStep(page, 'implement');
  const { $, document, push } = page;
  const side = $('#editSide');
  const pickers = [$('#conductor').querySelector('[data-role-field]'), side.querySelector('[data-role-field]')];
  for (const picker of pickers) {
    assert.match(picker.innerHTML, /Old model/);
    picker.querySelector('details').open = true;
    picker.querySelector('.role-choices').scrollTop = 42;
  }
  assert.match(side.innerHTML, /켜짐 \(전역 설정\)/);
  const label = side.querySelector('[data-field="label"]');
  label.focus();
  label.value = '고치는 중';
  label.fire('input');

  const meta = flowMeta({ models: { ...oldModels, ...newModels }, disabledAis: ['codex'], geminiWrite: true });
  const defs = flowDefs(false);
  push({ type: 'flow_config' });
  await readFlows(page, defs, meta);
  assert.equal(side.querySelector('[data-field="label"]'), label);
  assert.equal(document.activeElement, label);
  assert.equal(label.value, '고치는 중');
  for (const picker of pickers) {
    assert.match(picker.innerHTML, /New model/);
    assert.doesNotMatch(picker.innerHTML, /Old model/);
    assert.equal(picker.querySelector('details').open, true);
    assert.equal(picker.querySelector('.role-choices').scrollTop, 42);
  }
  assert.equal($('#editFullAccess').textContent, '꺼짐 (전역 설정)');
  assert.ok(pickers[0].querySelector('[data-role-add]:not([disabled])'), 'Gemini is offered to the conductor');
  assert.equal(pickers[1].querySelector('[data-role-add]:not([disabled])'), null);

  const choices = pickers.map((picker) => picker.querySelector('[data-role-add]'));
  const access = $('#editFullAccess');
  page.window.fire('focus');
  await readFlows(page, defs, meta);
  assert.equal($('#conductor').querySelector('[data-role-field]'), pickers[0]);
  assert.equal(side.querySelector('[data-role-field]'), pickers[1]);
  for (const [i, picker] of pickers.entries()) assert.equal(picker.querySelector('[data-role-add]'), choices[i]);
  assert.equal($('#editFullAccess'), access);
});

test('a run update does not redraw rows while a step is dragged', async () => {
  const page = await openFlowPage();
  await editFlowPage(page);
  const rows = page.$('#editRows');
  const step = rows.querySelector('[data-step="implement"]');
  step.fire('dragstart', { dataTransfer: { setData() {} } });
  const before = rows.writes;
  page.$('#editSave').fire('click');
  await page.pending(DEFS + '/mine').reply(400, { error: 'Invalid', errors: [{ code: 'bad_value', nodeId: 'implement', message: 'invalid' }] });
  page.push({ type: 'flow_run', run: sddRun() });
  assert.equal(rows.writes, before);
  rows.querySelector('[data-lane-end="0"]').fire('drop');
  assert.equal(rows.writes, before + 1);
  assert.match(rows.innerHTML, /issue-error/);
  assert.ok(rows.innerHTML.indexOf('data-step="implement"') > rows.innerHTML.indexOf('data-step="report"'));
  step.fire('dragend');
  assert.equal(rows.writes, before + 1);
});

test('a lane rename stays in place during updates and counts as unsaved while typing', async () => {
  const page = await openFlowPage();
  const rows = page.$('#editRows');
  rows.querySelector('[data-lane-name="0"]').fire('click');
  const before = rows.writes;
  const input = page.$('#laneNameInput');
  input.value = ' 계획 ';
  input.fire('input');
  assert.equal(page.window.flowHasUnsaved(), true);
  page.push({ type: 'flow_run', run: sddRun() });
  assert.equal(rows.writes, before);
  input.fire('keydown', { key: 'Enter' });
  assert.equal(rows.writes, before + 1);
  assert.match(rows.innerHTML, /data-lane-name="0">계획</);
  page.$('#editSave').fire('click');
  assert.ok((page.pending(DEFS + '/mine').body as { nodes: { phase: string }[] }).nodes.every((n) => n.phase === '계획'));
});

test('steps move by keyboard and repeated Delete leaves the next step in place', async () => {
  const page = await openFlowPage();
  await editFlowPage(page);
  const rows = page.$('#editRows');
  const step = (id: string) => rows.querySelector('[data-step="' + id + '"]');
  step('approve').fire('keydown', { key: 'ArrowRight', altKey: true });
  assert.ok(rows.innerHTML.indexOf('data-step="implement"') < rows.innerHTML.indexOf('data-step="approve"'));
  step('approve').fire('keydown', { key: 'Delete' });
  assert.equal(step('approve'), null);
  step('final-review').fire('keydown', { key: 'Delete', repeat: true });
  assert.ok(step('final-review'));
});

function rowsFlow() {
  const phases = ['설계', '설계', '구현', '구현', '마무리', '마무리'];
  const def = myFlow();
  return { ...def, nodes: def.nodes.map((n, i) => ({ ...n, phase: phases[i] })) };
}

function openRowName(page: FlowPage, index: number, value?: string) {
  page.$('#editRows').querySelector('[data-lane-name="' + index + '"]').fire('click');
  const input = page.$('#laneNameInput');
  if (value !== undefined) {
    input.value = value;
    input.fire('input');
  }
  return input;
}

test('a step action applies the open row name first, or shows why it cannot', async () => {
  const rest = [['approve', '구현'], ['implement', '구현'], ['final-review', '마무리'], ['report', '마무리']];
  const rowsOf = (page: FlowPage) => page.$('#editRows');
  const step = (page: FlowPage, id: string) => rowsOf(page).querySelector('[data-step="' + id + '"]');
  const dataTransfer = { setData() {} };
  const actions: Record<string, { run: (page: FlowPage) => void; after: (row: string) => string[][] }> = {
    add: {
      run: (page) => rowsOf(page).querySelector('[data-add-kind="report"]').fire('click'),
      after: (row) => [['chat', row], ['plan', row], ['report-2', row], ...rest],
    },
    'delete in the panel': { run: (page) => page.$('#nodeDelete').fire('click'), after: (row) => [['chat', row], ...rest] },
    'Delete key': { run: (page) => step(page, 'plan').fire('keydown', { key: 'Delete' }), after: (row) => [['chat', row], ...rest] },
    'Alt+Right': {
      run: (page) => step(page, 'plan').fire('keydown', { key: 'ArrowRight', altKey: true }),
      after: (row) => [['chat', row], ['plan', '구현'], ...rest],
    },
    forward: { run: (page) => page.$('#stepForward').fire('click'), after: (row) => [['chat', row], ['plan', '구현'], ...rest] },
    back: { run: (page) => page.$('#stepBack').fire('click'), after: (row) => [['plan', row], ['chat', row], ...rest] },
    split: { run: (page) => page.$('#stepSplit').fire('click'), after: (row) => [['chat', row], ['plan', '큰 단계 1'], ...rest] },
    'another row name': {
      run: (page) => rowsOf(page).querySelector('[data-lane-name="1"]').fire('click'),
      after: (row) => [['chat', row], ['plan', row], ...rest],
    },
    drag: {
      run: (page) => {
        assert.equal(step(page, 'plan').fire('dragstart', { dataTransfer }).defaultPrevented, true);
        if (page.$('#laneNameInput')) return;
        assert.equal(step(page, 'plan').fire('dragstart', { dataTransfer }).defaultPrevented, false);
        rowsOf(page).querySelector('[data-lane-end="0"]').fire('drop');
        rowsOf(page).querySelector('[data-step="plan"]').fire('dragstart', { dataTransfer });
        rowsOf(page).querySelector('[data-lane-end="1"]').fire('drop');
      },
      after: (row) => [['chat', row], ['approve', '구현'], ['implement', '구현'], ['plan', '구현'], ...rest.slice(2)],
    },
  };
  for (const [name, { run, after }] of Object.entries(actions)) {
    for (const value of ['기획', undefined, '구현']) {
      const page = await openFlowPage({ defs: { ...flowDefs(), defs: [rowsFlow()] } });
      chooseStep(page, 'plan');
      const input = openRowName(page, 0, value);
      const before = rowsOf(page).writes;
      run(page);
      if (value === '구현') {
        assert.equal(page.$('#laneNameInput'), input, name);
        assert.equal(page.$('#laneNameError').textContent, '바로 옆 큰 단계와 이름이 같습니다', name);
        assert.equal(page.document.activeElement, input, name);
        assert.equal(rowsOf(page).writes, before, name);
        page.$('#laneNameCancel').fire('click');
        assert.equal(page.window.flowHasUnsaved(), false, name);
        continue;
      }
      if (name === 'another row name') {
        assert.equal(page.$('#laneNameInput').value, '구현');
        assert.match(rowsOf(page).innerHTML, new RegExp('data-lane-name="0">' + (value ?? '설계') + '<'));
      } else assert.equal(page.$('#laneNameInput'), null, name);
      page.$('#editSave').fire('click');
      const body = page.pending(DEFS + '/mine').body as { nodes: { id: string; phase: string }[] };
      assert.deepEqual(body.nodes.map((n) => [n.id, n.phase]), after(value ?? '설계'), name);
    }
  }
});

test('copying a changed flow moves every change to the copy and says so', async () => {
  const change = async () => {
    const page = await openFlowPage({ defs: { ...flowDefs(), defs: [rowsFlow()] } });
    await editFlowPage(page);
    chooseStep(page, 'plan');
    const label = page.$('#editSide').querySelector('[data-field="label"]');
    label.value = '고친 단계';
    label.fire('input');
    return page;
  };
  const page = await change();
  const input = openRowName(page, 0, '기획');
  page.confirmAnswers.push(false, true, true);
  page.$('#flowCopy').fire('click');
  assert.match(page.confirms[0], /저장하지 않은 변경은 사본으로 옮기고, 원래 작업 루틴은 저장된 내용 그대로/);
  assert.doesNotMatch(page.confirms[0], /버리고/);
  assert.equal(page.$('#laneNameInput'), input);
  assert.equal(input.value, '기획');
  assert.match(page.$('#flowList').innerHTML, /<b>고친 이름<\/b>/);

  page.$('#flowCopy').fire('click');
  assert.match(page.$('#flowList').innerHTML, /<b>고친 이름 사본<\/b>[^]*<b>내 흐름<\/b>/);
  assert.match(page.$('#editRows').innerHTML, /data-lane-name="0">기획<[^]*고친 단계/);
  page.$('#editCancel').fire('click');
  chooseFlow(page, 'mine');
  assert.equal(page.window.flowHasUnsaved(), false);
  assert.match(page.$('#flowList').innerHTML, /<b>내 흐름<\/b>/);
  assert.match(page.$('#editRows').innerHTML, /data-lane-name="0">설계<[^]*Write plan/);

  const refusedPage = await change();
  openRowName(refusedPage, 0, '구현');
  refusedPage.confirmAnswers.push(true);
  refusedPage.$('#flowCopy').fire('click');
  assert.match(refusedPage.$('#laneNameError').textContent, /바로 옆 큰 단계와 이름이 같습니다/);
  assert.doesNotMatch(refusedPage.$('#flowList').innerHTML, /사본/);
});

test('a second delete closes an untouched name field, or says what holds it back', async () => {
  for (const open of ['flow name', 'row name', 'panel field']) {
    const page = await openFlowPage({ defs: { ...flowDefs(), defs: [rowsFlow()] } });
    if (open === 'flow name') page.$('#flowRename').fire('click');
    else if (open === 'row name') openRowName(page, 0);
    else page.$('#editSide').querySelector('[data-field="label"]').focus();
    page.confirmAnswers.push(true, true);
    page.$('#flowDelete').fire('click');
    await page.pending(DEFS + '/mine/delete').reply(409, { error: 'conflict' });
    await readFlows(page, { ...flowDefs(), hash: 'h2', defs: [{ ...rowsFlow(), name: '새로 읽은 이름' }] });

    page.$('#flowDelete').fire('click');
    if (open === 'panel field') {
      assert.equal(page.confirms.length, 1);
      assert.match(page.notice(), /고치던 칸/);
      page.document.activeElement = null;
      page.$('#flowDelete').fire('click');
    }
    assert.equal(page.$('#editName'), null, open);
    assert.equal(page.$('#laneNameInput'), null, open);
    assert.match(page.confirms[1], /새로 읽은 이름[^]*다른 곳에서 바뀐 내용까지 지웁니다/, open);
    assert.deepEqual(page.pending(DEFS + '/mine/delete').body, { baseHash: 'h2' }, open);
  }
});

test('a model update keeps the focus on the same control of an open picker', async () => {
  const models = (...efforts: string[]) => ({ codex: {
    list: [{ name: 'GPT-6.3-Astra', options: efforts.map((effort) => ({ model: 'gpt-6.3-astra', effort })) }], readAt: NOW + efforts.length,
  } });
  const conductor = { roles: [{ ai: 'codex' as const, model: 'gpt-6.3-astra', effort: 'low' }] };
  const defs = { ...flowDefs(), defs: [{ ...myFlow(), conductor }] };
  const page = await openFlowPage({ defs, meta: flowMeta({ models: models('low', 'high') }) });
  chooseStep(page, 'implement');
  const update = async (next: unknown, nextDefs = defs) => {
    page.push({ type: 'flow_config' });
    await readFlows(page, nextDefs, flowMeta({ models: next }));
  };
  const conductorBox = () => page.$('#conductor').querySelector('[data-role-field]');
  const high = (box: any) => box.querySelectorAll('[data-role-add]').find((b: any) => JSON.parse(b.dataset.roleAdd).effort === 'high');
  const focus = (control: any) => { control.focus(); return control; };
  const landed = (before: any, control: any, what: string) => {
    assert.ok(control, what);
    assert.notEqual(control, before, what);
    assert.equal(page.document.activeElement, control, what);
  };
  conductorBox().querySelector('details').open = true;

  let before = focus(high(conductorBox()));
  await update(models('low', 'medium', 'high'));
  landed(before, high(conductorBox()), 'effort button');
  assert.equal(conductorBox().querySelector('details').open, true);

  before = focus(conductorBox().querySelector('[data-role-remove]'));
  await update(models('low', 'high'));
  landed(before, conductorBox().querySelector('[data-role-remove]'), 'chip remove');

  before = focus(conductorBox().querySelector('summary'));
  await update(models('low', 'medium', 'high'));
  landed(before, conductorBox().querySelector('summary'), 'summary');

  before = focus(high(conductorBox()));
  await update(models('low', 'medium'));
  landed(before, conductorBox().querySelector('summary'), 'a model that is gone');

  await update(models('low', 'high'));
  const sideBox = () => page.$('#editSide').querySelector('[data-role-field]');
  before = focus(high(sideBox()));
  await update(models('low', 'high'), { ...defs, allowFullAccess: false });
  assert.equal(high(sideBox()).disabled, true);
  landed(before, sideBox().querySelector('summary'), 'a disabled button');
});

test('the panel asks for a step when a person check loses the only one before it', async () => {
  const def = myFlow();
  const page = await openFlowPage({ defs: { ...flowDefs(), defs: [{
    ...def, nodes: def.nodes.filter((n) => ['chat', 'plan', 'approve'].includes(n.id)).map(({ write: _write, ...n }) => n),
    edges: [{ from: 'chat', to: 'plan', kind: 'next' as const }, { from: 'plan', to: 'approve', kind: 'next' as const }],
  }] } });
  const { $ } = page;
  const empty = () => $('#editSide').innerHTML.match(/<select id="editReworkTo"><option value=""[^>]*>([^<]*)</)?.[1];
  chooseStep(page, 'approve');
  assert.equal(empty(), '바로 앞 작성·구현 단계로 되돌리기');
  assert.doesNotMatch($('#editRows').innerHTML, /step-issue/);
  $('#editRows').querySelector('[data-step="plan"]').fire('keydown', { key: 'Delete' });
  chooseStep(page, 'approve');
  assert.equal(empty(), '되돌릴 단계를 고르세요');
  assert.match($('#editSide').innerHTML, /<div class="err">되돌릴 단계를 고르세요</);
  assert.match($('#editRows').innerHTML, /step-issue">오류 · 되돌릴 단계를 고르세요</);
  $('#editReworkTo').value = 'chat';
  $('#editReworkTo').onchange();
  assert.doesNotMatch($('#editRows').innerHTML, /step-issue/);
  $('#editSave').fire('click');
  const saved = prepareEntry({ ...page.pending(DEFS + '/mine').body as EntryInput, id: 'mine' });
  assert.ok(saved.ok, JSON.stringify(saved));
});

test('flowOffChange reports only a change', () => {
  const { flowOffChange } = loadHelpers(FLOW_HTML);
  assert.equal(flowOffChange(false, ['codex', 'flow']), null);
  assert.equal(flowOffChange(false, ['codex']), 'off');
  assert.equal(flowOffChange(true, ['flow']), 'on');
  assert.equal(flowOffChange(true, []), null);
  assert.equal(flowOffChange(false, undefined), 'off');
});

test('settingsHints points to the settings a flow still needs', () => {
  const { settingsHints } = loadHelpers(FLOW_HTML);
  const noRepo = '등록된 저장소가 없습니다. 설정 > 작업 루틴의 "저장소"에서 추가하세요.';
  const noAccess = '구현 단계가 있는 작업 루틴을 실행하려면 설정 > 작업 루틴의 "구현 허용(전체 권한)"을 켜세요.';
  const hints = (meta: unknown, defs: unknown) => plain(settingsHints(meta, defs));
  assert.deepEqual(hints(flowMeta({ repos: [] }), flowDefs()), [noRepo]);
  assert.deepEqual(hints(flowMeta(), flowDefs(false)), [noAccess]);
  assert.deepEqual(hints(flowMeta({ repos: [] }), flowDefs(false)), [noRepo, noAccess]);
  const reviewOnly = myFlow();
  reviewOnly.nodes = reviewOnly.nodes.filter((n) => n.kind !== 'implement');
  assert.deepEqual(hints(flowMeta({ flows: [{ id: 'mine', def: reviewOnly }, { id: 'broken' }] }), flowDefs(false)), []);
  assert.deepEqual(hints(flowMeta(), flowDefs()), []);
  assert.deepEqual(hints(flowMeta(), null), [], 'the definitions are not read yet');
  assert.deepEqual(hints(null, null), []);
});

test('flow_config reads the settings once, and the newest read wins', async () => {
  const { push, pending, calls, notice, $ } = await openFlowPage();
  push({ type: 'flow_config' });
  assert.deepEqual(calls.map((c) => c.url), [META]);
  const older = pending(META);
  push({ type: 'flow_config' });
  const newer = pending(META);
  await newer.reply(200, flowMeta({ repos: ['alarm', 'added'] }));
  await pending(DEFS).reply(200, flowDefs());
  await older.reply(200, flowMeta({ repos: [] }));
  assert.match($('#repoSelect').innerHTML, /added/);
  assert.equal(notice(), '');
  assert.deepEqual(calls, [], 'a replaced read asks for nothing more');

  push({ type: 'flow_config' });
  const failing = pending(META);
  push({ type: 'flow_config' });
  await pending(META).reply(200, flowMeta());
  await failing.reply(500, { error: 'late failure' });
  assert.equal(notice(), '');
});

test('answers to requests sent before Flow went off are dropped after it is back', async () => {
  const run = sddRun();
  const page = await openFlowPage({ runs: [run], storage: new Map([['claude-alarm-flow-view', 'runs']]) });
  const { push, info, pending, calls, notice, $ } = page;
  push({ type: 'flow_config' });
  await pending(META).reply(200, flowMeta());
  const lateDefs = pending(DEFS);
  page.reconnect();
  const lateMeta = pending(META);
  const lateRuns = pending(RUNS);
  info('codex');
  assert.ok(notice().includes(OFF_TEXT), notice());
  assert.ok(!notice().includes('id="offKept">'), 'there is no edit to keep');
  info('codex', 'flow');
  assert.equal(notice(), '');
  assert.deepEqual(calls.map((c) => c.url), [META, RUNS]);
  for (const late of [lateDefs, lateMeta, lateRuns]) await late.reply(404, NOT_FOUND);
  assert.equal(notice(), '');
  await pending(META).reply(200, flowMeta({ repos: ['alarm', 'added'] }));
  await pending(DEFS).reply(200, flowDefs());
  assert.match($('#repoSelect').innerHTML, /added/);
});

test('with Flow off nothing can be started or answered, and the chosen run is read again when it is back', async () => {
  const run = sddRun({ artifacts: [{ id: 'art1', nodeId: 'plan', version: 1, kind: 'plan', file: 'plan.md', active: true }] as any });
  const approve = run.definition.nodes.find((n) => n.kind === 'approve')!.id;
  paused(run, approve, { kind: 'approve', artifactId: 'art1', artifactVersion: 1 });
  const page = await openFlowPage();
  chooseView(page, 'runs');
  const { $, info, pending, calls, notice } = page;
  $('#instruction').value = '고쳐 주세요';
  $('#instruction').oninput();
  assert.equal($('#runBtn').disabled, false);

  $('#runBtn').onclick();
  const { steps, ...summary } = run;
  await pending(RUNS).reply(200, { run: summary });
  await pending(RUNS + '/run1').reply(200, { run });
  $('#rejectTo').value = 'chat';
  $('#rejectComment').value = '다시';
  $('#rejectComment').oninput();
  $('#instruction').value = '다음 일';
  $('#instruction').oninput();
  assert.equal($('#approveBtn').disabled, false);
  assert.equal($('#rejectBtn').disabled, false);
  assert.doesNotMatch($('#runBar').innerHTML, /data-run-action="0" disabled/);

  info('codex');
  for (const id of ['#runBtn', '#approveBtn', '#rejectBtn']) assert.equal($(id).disabled, true, id);
  assert.match($('#runBar').innerHTML, /data-run-action="0" disabled/);
  $('#rejectTo').value = 'chat';
  $('#rejectComment').value = '다시 한 번';
  $('#rejectComment').oninput();
  assert.equal($('#rejectBtn').disabled, true, 'typing does not bring the button back');
  assert.ok(notice().startsWith('<div class="warn">' + OFF_TEXT), notice());

  info('flow');
  assert.equal(notice(), '');
  assert.equal($('#approveBtn').disabled, false);
  assert.equal($('#runBtn').disabled, false);
  assert.deepEqual(calls.map((c) => c.url), [META, RUNS, RUNS + '/run1']);
});

test('with Flow off a paused step, a finished run, a release and the chat are locked', async () => {
  const { pauseHtml, releaseHtml, renderRunBar, taskPanelHtml, state, bar } = loadRunView();
  (state as any).confirmRelease = { runId: 'run1', action: { confirm: '해제?', handles: [], reasons: [] } };
  const enabled = (html: string) => (html.match(/<button[^>]*>/g) ?? []).filter((b) => !/\sdisabled/.test(b) && !/id="(newRun|releaseNo|showArtifact)"/.test(b));
  const run = sddRun();
  const failed = paused(run, 'plan', { kind: 'failure', error: 'x' });
  const { run: parallel, nodeId } = parallelRun();
  parallel.steps[nodeId].tasks = { T1: { id: 'T1', status: 'failed', attempts: [], pause: { kind: 'failure', visit: 1, error: 'x' } } } as any;
  const node = parallel.definition.nodes.find((n) => n.id === nodeId);
  const finished = sddRun({ finishedAt: NOW, status: 'done' });
  const draw = () => {
    (state as any).runs = { run1: finished };
    renderRunBar();
    return [pauseHtml(run, failed, run.definition.nodes[1]), taskPanelHtml(parallel, parallel.steps[nodeId], node), bar.innerHTML];
  };
  for (const html of draw()) assert.ok(enabled(html).length > 0, html);
  assert.equal(enabled(releaseHtml()).length, 1);
  (state as any).flowOff = true;
  assert.deepEqual(enabled(releaseHtml()), []);
  for (const html of draw()) assert.deepEqual(enabled(html), []);

  const chat = sddRun();
  paused(chat, 'chat', { kind: 'chat' });
  const page = await openFlowPage();
  chooseView(page, 'runs');
  page.$('#instruction').value = 'x';
  page.$('#runBtn').onclick();
  await page.pending(RUNS).reply(200, { run: chat });
  await page.pending(RUNS + '/run1').reply(200, { run: chat });
  assert.equal(page.$('#chatSend').disabled, false);
  page.info();
  page.$('#chatInput').value = '보내던 말';
  assert.equal(page.$('#chatSend').disabled, true);
  assert.equal(page.$('#chatConfirm').disabled, true);
  await page.$('#chatSend').onclick();
  assert.deepEqual(page.calls, [], 'Ctrl+Enter takes the same path');
  assert.equal(page.$('#chatInput').value, '보내던 말');
});

test('a tab that reconnects to a hub with Flow off shows no error and keeps the edit', async () => {
  for (const infoFirst of [true, false]) {
    const page = await openFlowPage();
    const { $, info, pending, calls, notice, window } = page;
    await editFlowPage(page);
    const form = $('#editSide').innerHTML;
    page.reconnect();
    if (infoFirst) info('codex');
    await pending(META).reply(404, NOT_FOUND);
    await pending(RUNS).reply(404, NOT_FOUND);
    for (const call of calls.splice(0)) await call.reply(404, NOT_FOUND);
    if (!infoFirst) info('codex');
    assert.ok(notice().includes(OFF_TEXT), notice());
    assert.ok(notice().includes(KEPT_TEXT), notice());
    assert.equal($('#offKept').hidden, false);
    assert.doesNotMatch(notice(), /Not found|읽지 못함/);
    assert.equal($('#editSave').disabled, true);
    assert.equal($('#editSide').innerHTML, form);
    assert.equal(window.flowHasUnsaved(), true);
    assert.equal($('#editBar').hidden, false);

    info('codex');
    assert.deepEqual(calls, [], 'the same state again changes nothing');
    info('flow');
    await pending(META).reply(200, flowMeta());
    assert.equal(notice(), '');
    assert.equal($('#editSave').disabled, false);
    assert.equal(window.flowHasUnsaved(), true);
  }
});

// The fake page finds no elements by selector, so the issue rows are read from the markup they were drawn with.
function issueButtons(page: Awaited<ReturnType<typeof openFlowPage>>) {
  const box = page.$('#editIssues');
  let buttons: { dataset: { issue: string }; onclick?: () => void }[] = [];
  box.querySelectorAll = () => {
    buttons = [...box.innerHTML.matchAll(/ data-issue="(\d+)"/g)].map(([, issue]) => ({ dataset: { issue } }));
    return buttons;
  };
  return {
    tags: () => (box.innerHTML.match(/<button[^>]*>/g) ?? []) as string[],
    click: () => { buttons[0].onclick!(); return tick(); },
  };
}

test('with Flow off an issue row still selects its node in an open edit', async () => {
  const page = await openFlowPage();
  const { $, pending, info } = page;
  await editFlowPage(page);
  const rows = issueButtons(page);
  chooseStep(page, 'chat');
  $('#editSave').onclick();
  await pending(DEFS + '/mine').reply(400, { error: '정의가 올바르지 않음', errors: [{ code: 'missing_field', nodeId: 'implement', message: 'x' }] });
  info('codex');
  assert.equal(rows.tags().length, 1);
  assert.doesNotMatch(rows.tags()[0], /\sdisabled/);
  assert.doesNotMatch($('#editSide').innerHTML, /class="dim">implement</);
  await rows.click();
  assert.match($('#editSide').innerHTML, /class="dim">implement</);
});

test('a chosen run that cannot be read because Flow went off shows no error', async () => {
  for (const infoFirst of [true, false]) {
    const run = sddRun();
    const page = await openFlowPage();
    chooseView(page, 'runs');
    page.$('#instruction').value = 'x';
    page.$('#runBtn').onclick();
    await page.pending(RUNS).reply(200, { run });
    await page.pending(RUNS + '/run1').reply(200, { run });
    page.reconnect();
    if (infoFirst) page.info();
    await page.pending(RUNS + '/run1').reply(404, NOT_FOUND);
    if (!infoFirst) page.info();
    assert.doesNotMatch(page.$('#side').innerHTML, /Not found/);
  }
});

test('the settings button shows only where the dashboard may open the settings of Routine', async () => {
  let opened = 0;
  const host = (allowed: unknown) => ({ canOpenFeatureSettings: () => allowed, openFeatureSettings: () => { opened++; } });
  const meta = flowMeta({ repos: [] });
  const page = await openFlowPage({ meta, parent: host(true) });
  assert.match(page.notice(), /등록된 저장소가 없습니다/);
  page.$('#openSettings').onclick();
  assert.equal(opened, 1);

  const blocked = flowMeta();
  (blocked.flows[0] as any).reasons = ['Gemini가 꺼져 있음'];
  assert.ok((await openFlowPage({ meta: blocked, parent: host(true) })).$('#openSettings'), 'a blocked flow is enough');
  assert.equal((await openFlowPage({ parent: host(true) })).$('#openSettings'), null, 'nothing to set');

  const crossOrigin = { get canOpenFeatureSettings() { throw new Error('cross-origin'); } };
  for (const parent of [undefined, host(false), {}, crossOrigin]) {
    const other = await openFlowPage({ meta, parent });
    assert.match(other.notice(), /등록된 저장소가 없습니다/);
    assert.equal(other.$('#openSettings'), null);
  }
});

for (const id of ['#openSettings', '#reloadMeta']) {
  for (const key of [null, ' ']) {
    test(`window focus keeps ${id} working during a notice change with ${key === ' ' ? 'Space' : key ?? 'a pointer'}`, async () => {
      let opened = 0;
      const parent = { canOpenFeatureSettings: () => true, openFeatureSettings: () => { opened++; } };
      const meta = flowMeta({ repos: [], empty: true });
      const page = await openFlowPage({ meta, parent });
      const { $, window, requests } = page;
      const button = $(id);
      button.focus();
      if (key) button.fire('keydown', { key });
      else button.fire('pointerdown', { button: 0, pointerId: 1 });
      window.fire('focus');
      const changed = { ...meta, problems: ['바뀐 설정 문제'] };
      await readFlows(page, flowDefs(), changed);
      assert.equal($(id), button, 'the focused or pressed button must stay mounted');
      if (key) window.fire('keyup', { key });
      else window.fire('pointerup', { pointerId: 1 });
      const before = requests.length;
      button.fire('click');
      page.runTimers();
      assert.match(page.notice(), /바뀐 설정 문제/);
      assert.equal(opened, id === '#openSettings' ? 1 : 0);
      assert.equal(requests.length - before, id === '#reloadMeta' ? 1 : 0);
      if (id === '#openSettings') window.fire('focus');
      await readFlows(page);
      assert.equal($('#openSettings'), null);
      assert.equal($('#reloadMeta'), null);
      assert.equal(page.notice(), '');
    });
  }
}

test('the implement form offers the models of this PC', async () => {
  const page = await openFlowPage();
  chooseStep(page, 'implement');
  const html = page.$('#editSide').innerHTML;
  assert.doesNotMatch(html, /허용 조합 전체/);
  assert.match(html, /칩은 끌어서 순서 바꿈\. 이 PC에서 쓸 수 있는 모델을 모두 고를 수 있음\. Gemini 칩은/);
});

test('the implement form says where full access is set', () => {
  assert.ok(FLOW_HTML.includes('설정 &gt; 작업 루틴의 "구현 허용(전체 권한)" 하나로 모든 구현 단계에 걸립니다.'), 'the new text');
  assert.ok(!FLOW_HTML.includes('config.json의 flow.allowFullAccessImplement'), 'the old text');
});

test('the Flow notice folds AI availability reasons within each flow and keeps other reasons', async () => {
  const gptOff = 'Codex(GPT)가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)';
  const geminiOff = 'Gemini가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)';
  const catalogGpt = 'Node "implement" (codex). roles[0]: ' + gptOff;
  const catalogGemini = 'Conductor (gemini). conductor.roles[0]: ' + geminiOff;
  const claudeMissing = 'Claude 조합이 없음(config.json의 flow.combos)';
  const preflightGpt = '단계 "implement" roles(codex): ' + gptOff;
  const other = '단계 "plan" roles(claude): 담당 AI·모델·effort가 없음';
  const meta = flowMeta();
  Object.assign(meta.flows[0], {
    reasons: [catalogGpt, catalogGemini, '허용 조합 없음', 'Conductor (claude). conductor.roles[0]: ' + claudeMissing],
    preflight: [preflightGpt, '단계 "review" roles(codex): ' + gptOff, other, '단계 "write" roles(claude): ' + claudeMissing],
  });
  const another = { ...meta.flows[0], id: 'another', name: 'Another', reasons: [catalogGpt], preflight: [] };
  const page = await openFlowPage({ meta: { ...meta, flows: [...meta.flows, another] } });
  const markup = page.notice();
  const count = (reason: string) => markup.split(reason.replaceAll('>', '&gt;').replaceAll('"', '&quot;')).length - 1;
  assert.deepEqual([gptOff, geminiOff, claudeMissing].map(count), [2, 1, 1]);
  assert.match(markup, /단계 &quot;implement&quot; roles\(codex\)/);
  assert.match(markup, /Another: Node &quot;implement&quot; \(codex\)/);
  assert.match(markup, /Conductor \(gemini\)/);
  assert.match(markup, /허용 조합 없음/);
  assert.match(markup, /담당 AI·모델·effort가 없음/);
});

function flowOf(...steps: [kind: string, over?: Record<string, unknown>][]) {
  const seen = new Map<string, number>();
  const nodes = steps.map(([kind, over], i) => {
    const count = (seen.get(kind) ?? 0) + 1;
    seen.set(kind, count);
    const id = count === 1 ? kind : kind + '-' + count;
    return { id, kind, label: id, x: i * 240, y: 0, ...(kind !== 'approve' && kind !== 'report' && { roles: [{ ai: 'claude' }] }), ...over };
  });
  return {
    ...myFlow(), nodes, edges: nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id, kind: 'next' })),
  } as unknown as ReturnType<typeof myFlow>;
}

const openWith = (def: ReturnType<typeof myFlow>, meta: Record<string, unknown> = {}) =>
  openFlowPage({ meta: flowMeta(meta), defs: { ...flowDefs(), defs: [def] } });

function setField(page: FlowPage, field: string, value: string | boolean, attr = 'data-field') {
  const el = page.$('#editSide').querySelector('[' + attr + '="' + field + '"]');
  assert.ok(el, field);
  if (el.tagName === 'BUTTON') return void el.fire('click');
  if (typeof value === 'boolean') el.checked = value;
  else el.value = value;
  el.fire('input');
  el.fire('change');
}

const setSetup = (page: FlowPage, action: string, value: string | boolean = '') => setField(page, action, value, 'data-implement-edit');

function setReworkTo(page: FlowPage, id: string) {
  page.$('#editReworkTo').value = id;
  page.$('#editReworkTo').onchange();
}

const reworkChoices = (page: FlowPage) => page.$('#editSide').innerHTML.match(/<select id="editReworkTo">([^]*?)<\/select>/)?.[1] ?? '';
const targetChoices = (page: FlowPage) => page.$('#editSide').innerHTML.match(/<select data-field="review\.target">([^]*?)<\/select>/)?.[1] ?? '';

test('an old chat step opens clean and shows the start it will use', async () => {
  const page = await openWith(flowOf(['chat'], ['chat'], ['report'], ['chat'], ['chat', { chat: { aiStarts: false } }]));
  const unset = '정하지 않음: 앞 단계의 결과가 있으면 AI가 먼저 시작합니다';
  const shown = (id: string) => {
    chooseStep(page, id);
    const html = page.$('#editSide').innerHTML;
    return [/data-field="chat\.aiStarts" checked>AI가 먼저 시작</.test(html), html.includes(unset)];
  };
  assert.deepEqual(shown('chat'), [false, true]);
  assert.deepEqual(shown('chat-2'), [true, true]);
  assert.deepEqual(shown('chat-3'), [true, true], 'a report is a result too');
  assert.deepEqual(shown('chat-4'), [false, false]);
  assert.equal(page.window.flowHasUnsaved(), false);

  chooseStep(page, 'chat-2');
  setField(page, 'chat.aiStarts', false);
  assert.deepEqual(shown('chat-2'), [false, false]);
  assert.equal(page.window.flowHasUnsaved(), true);
  page.$('#editSave').fire('click');
  const { nodes } = page.pending(DEFS + '/mine').body as FlowDefinition;
  assert.deepEqual(nodes.map((n) => n.chat), [undefined, { aiStarts: false }, undefined, undefined, { aiStarts: false }]);
});

test('a person check before a chat step is not a result to start from', async () => {
  const page = await openWith(flowOf(['approve'], ['chat']));
  chooseStep(page, 'chat');
  assert.match(page.$('#editSide').innerHTML, /data-field="chat\.aiStarts">AI가 먼저 시작</);
});

test('the count is hidden when nothing goes back', async () => {
  const page = await openFlowPage();
  chooseStep(page, 'final-review');
  const side = () => page.$('#editSide').innerHTML;
  const order = ['이름<', '검토자<', '검토할 것<', '고칠 것이 있으면<', '되돌림 횟수(0~5)<', '지시문<', '실패 시<'];
  const at = order.map((text) => side().indexOf(text));
  assert.ok(at.every((position, i) => position > (at[i - 1] ?? -1)), at.join());
  setReworkTo(page, '');
  assert.doesNotMatch(side(), /되돌림 횟수/);
  assert.match(reworkChoices(page), /^<option value="" selected>되돌리지 않고 다음 단계에 결과 넘기기</);
  assert.doesNotMatch(side(), /class="err"/);
  setReworkTo(page, 'plan');
  assert.match(side(), /되돌림 횟수/);
  page.$('#editSave').fire('click');
  const saved = prepareEntry({ ...page.pending(DEFS + '/mine').body as EntryInput, id: 'mine' });
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.equal(saved.entry.nodes.find((n) => n.id === 'final-review')!.review!.reworkTo, 'plan');
});

test('a review whose step to go back to was removed shows it as removed', async () => {
  const page = await openFlowPage();
  page.$('#editRows').querySelector('[data-step="implement"]').fire('keydown', { key: 'Delete' });
  chooseStep(page, 'final-review');
  assert.match(reworkChoices(page), /<option value="implement" selected>지운 단계<\/option>/);
  assert.match(page.$('#editSide').innerHTML, /<div class="err">되돌릴 단계를 고르세요</);
  assert.match(page.$('#editRows').innerHTML, /step-issue">오류 · 되돌릴 단계를 고르세요</);
  setReworkTo(page, 'implement');
  assert.match(reworkChoices(page), /지운 단계/, 'the removed step cannot be picked');
  setReworkTo(page, 'plan');
  assert.doesNotMatch(reworkChoices(page), /지운 단계/);
  assert.doesNotMatch(page.$('#editRows').innerHTML, /step-issue/);
});

test('a review after a report names the report but goes back to the work before it', async () => {
  const page = await openWith(flowOf(['write', { label: '작성' }], ['report', { label: '보고' }], ['review', { review: { target: 'artifact' } }]));
  chooseStep(page, 'review');
  assert.match(targetChoices(page), /<option value="artifact" selected>앞 단계 결과 \(보고\)<\/option>/);
  assert.doesNotMatch(reworkChoices(page), /value="report"/);
});

test('a run names the result its review read', async () => {
  const run = runOf([
    ['plan', 'write', '계획'], ['extra', 'write', '덧붙임'], ['check', 'review', '검토', { review: { target: 'artifact' } }],
  ], [['plan', 1], ['prior', 1]]);
  const shown = async () => {
    const page = await openRun(run);
    return page.$('#side').innerHTML.match(/<dt>검토할 것<\/dt><dd>([^<]*)</)?.[1];
  };
  run.current = 'check';
  assert.equal(await shown(), '앞 단계 결과 (덧붙임)');
  run.steps.extra.status = 'skipped';
  run.steps.check.reviewRounds = { '': { head: 'artifact:plan-v1', scope: 'full', reviewers: [], results: [] } };
  assert.equal(await shown(), '앞 단계 결과 (계획)');
  run.steps.check.reviewRounds[''].head = 'artifact:prior-v1';
  assert.equal(await shown(), '앞 단계 결과 (이전 산출물)');
});

test('adding and removing a reviewer keeps the keyboard focus on the matching button', async () => {
  const page = await openWith(flowOf(['write'], ['implement'], ['review']));
  const press = (action: string) => {
    setSetup(page, action);
    const active = page.document.activeElement;
    const now = active && page.$('#editSide').querySelector('[data-implement-edit="' + active.dataset.implementEdit + '"]');
    return now === active ? active?.dataset.implementEdit : 'lost';
  };
  chooseStep(page, 'review');
  assert.deepEqual(['reviewerAdd', 'reviewerAdd'].map(press), ['reviewerAdd', 'reviewerAdd']);
  assert.equal(press('reviewerAdd'), 'reviewerRemove.3', 'the + button is off at four');
  assert.deepEqual(['reviewerRemove.3', 'reviewerRemove.0', 'reviewerRemove.1'].map(press), ['reviewerRemove.2', 'reviewerRemove.0', 'reviewerAdd']);
  assert.equal(page.$('#editSide').querySelectorAll('[data-implement-edit="reviewerRemove.1"]').length, 0);

  chooseStep(page, 'implement');
  page.$('#editSide').querySelector('[data-implement-tab="review"]').onclick();
  assert.deepEqual(['reviewerAdd', 'reviewerAdd', 'reviewerRemove.1', 'reviewerRemove.0'].map(press),
    ['reviewerAdd', 'reviewerAdd', 'reviewerRemove.0', 'reviewerAdd']);
});

test('code changes cannot be picked before an implementation', async () => {
  const page = await openWith(flowOf(['chat', { label: '설계 <계획>' }], ['approve'], ['review'], ['implement'], ['review']));
  chooseStep(page, 'review');
  assert.equal(targetChoices(page), '<option value="artifact" selected>앞 단계 결과 (설계 &lt;계획&gt;)</option>'
    + '<option value="diff" disabled>이 실행의 코드 변경 전체</option>');
  chooseStep(page, 'review-2');
  assert.equal(targetChoices(page), '<option value="artifact">앞 단계 결과 (implement)</option>'
    + '<option value="diff" selected>이 실행의 코드 변경 전체</option>');
  assert.equal(page.window.flowHasUnsaved(), false, 'the default of an old review is only shown');
  setField(page, 'review.target', 'artifact');
  assert.match(targetChoices(page), /value="artifact" selected/);
  assert.equal(page.window.flowHasUnsaved(), true);
});

const PC_MODELS = {
  claude: ['opus', 'sonnet', 'haiku'], codex: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-terra'], gemini: ['gemini-4-neon', 'gemini-3.8-helium'],
} as const;

function roleOf(text: string) {
  const [name, effort] = text.split(' ');
  for (const [ai, models] of Object.entries(PC_MODELS)) {
    const model = models.find((m) => m.endsWith(name.toLowerCase()));
    if (model) return { ai, model: ai === 'gemini' ? model + '-' + effort : model, effort };
  }
  return assert.fail(text);
}
const rolesOf = (text: string) => text.split(' → ').map(roleOf);

function pickModels(page: FlowPage, field: string, text: string, panel = '#editSide') {
  const box = () => page.$(panel).querySelector('[data-role-field="' + field + '"]');
  assert.ok(box(), field);
  while (box().querySelector('[data-role-remove]')) box().querySelector('[data-role-remove]').fire('click');
  for (const role of rolesOf(text)) {
    const button = box().querySelectorAll('[data-role-add]:not([disabled])')
      .find((el: any) => JSON.stringify(JSON.parse(el.dataset.roleAdd)) === JSON.stringify({ ai: role.ai, model: role.model, effort: role.effort }));
    assert.ok(button, field + ' ' + JSON.stringify(role));
    button.fire('click');
  }
}

test('the whole working style can be built by clicking', async () => {
  const efforts = ['medium', 'high', 'xhigh'];
  const models = Object.fromEntries(Object.entries(PC_MODELS).map(([ai, names]) => [ai, {
    list: names.map((name) => ({ name, options: efforts.map((effort) => ({ model: ai === 'gemini' ? name + '-' + effort : name, effort })) })),
    readAt: NOW,
  }]));
  const page = await openFlowPage({ meta: flowMeta({ models, geminiWrite: true }) });
  const { $ } = page;
  const rows = () => $('#editRows');
  const add = (kind: string, after: string, label: string) => {
    rows().querySelectorAll('[data-add-kind]').find((el: any) => el.dataset.addKind === kind && el.dataset.after === after).fire('click');
    setField(page, 'label', label);
  };
  const nameRow = (index: number, name: string) => openRowName(page, index, name).fire('keydown', { key: 'Enter' });

  $('#flowNew').fire('click');
  renameFlow(page, '내 작업 방식');
  for (const id of ['report', 'implement']) rows().querySelector('[data-step="' + id + '"]').fire('keydown', { key: 'Delete' });
  nameRow(0, '설계');
  chooseStep(page, 'chat');
  setField(page, 'label', '설계 계획');
  pickModels(page, 'roles', 'Neon xhigh');
  add('review', 'chat', '설계 검토');
  assert.match(targetChoices(page), /selected>앞 단계 결과 \(설계 계획\)</);
  pickModels(page, 'roles', 'Astra high');
  add('chat', 'review', '설계 확정');
  pickModels(page, 'roles', 'Neon high');

  add('write', '', '구현 계획');
  nameRow(1, '계획');
  setField(page, 'write.plan', true);
  pickModels(page, 'roles', 'Opus xhigh');
  add('review', 'write', '계획 검토');
  setField(page, 'review.maxRework', '2');
  pickModels(page, 'roles', 'Sol xhigh');
  add('approve', 'review-2', '계획 승인');
  setReworkTo(page, 'write');

  add('implement', '', '구현');
  nameRow(2, '구현');
  setField(page, 'implement.mode', 'parallel');
  setField(page, 'implement.maxParallel', '3');
  setSetup(page, 'tiers', true);
  setSetup(page, 'condition.tiers.0.0.0.value', '3');
  setSetup(page, 'condition.tiers.0.1.0.value', '2');
  const tierRoles = {
    하: 'Haiku medium → Helium medium → Terra medium',
    중: 'Sonnet high → Opus medium → Sol medium → Helium high',
    상: 'Opus high → Sol high → Neon high',
  };
  for (const [tier, text] of Object.entries(tierRoles)) pickModels(page, 'implement.tiers.roles.' + tier, text);
  $('#editSide').querySelector('[data-implement-tab="review"]').fire('click');
  setSetup(page, 'reviewerAdd');
  setSetup(page, 'reviewerAdd');
  pickModels(page, 'implement.taskReview.reviewers[0]', 'Opus high');
  pickModels(page, 'implement.taskReview.reviewers[1]', 'Sol high');
  setSetup(page, 'fixBy.1', 'direct');
  pickModels(page, 'implement.taskReview.fixRounds[1]', tierRoles.하);
  pickModels(page, 'implement.taskReview.recheck', 'Opus medium → Sonnet high');

  add('review', 'implement', '최종 검토');
  for (let i = 0; i < 3; i++) setSetup(page, 'reviewerAdd');
  ['Opus high', 'Neon high', 'Sol high', 'Astra high']
    .forEach((text, i) => pickModels(page, i ? 'review.more[' + (i - 1) + ']' : 'roles', text));
  assert.match($('#editSide').innerHTML, /한 명이라도 반려하면 되돌립니다/);
  pickModels(page, 'conductor.roles', 'Neon medium', '#conductor');
  assert.match($('#editSide').innerHTML, /지적은 지휘자가 모아 판정합니다/);
  assert.match(rows().innerHTML, /Opus, Neon, Sol, Astra 동시/);
  assert.doesNotMatch(rows().innerHTML, /step-issue/);

  $('#editSave').fire('click');
  const saved = prepareEntry({ ...page.pending(DEFS).body as EntryInput, id: 'flow-mine' });
  assert.ok(saved.ok, JSON.stringify(saved));
  const checked = validateDefinition({ ...saved.entry, preset: false }, { mode: 'runnable', comboAllowed: () => true });
  assert.ok(!checked.ok && checked.errors.every((e) => /^roles\[0\]\.(model|effort) is required/.test(e.message) && e.nodeId === 'implement'),
    'only the default list of the implementation is left to the hub: ' + JSON.stringify(checked));
  const filled = validateDefinition({ ...saved.entry, preset: false }, { mode: 'template' });
  assert.ok(filled.ok);
  const { nodes, conductor } = filled.def;
  assert.equal(saved.entry.name, '내 작업 방식');
  assert.deepEqual(conductor, { roles: rolesOf('Neon medium'), autoProceed: true });
  const more = ['Neon high', 'Sol high', 'Astra high'].map(rolesOf);
  assert.deepEqual(nodes.map(({ phase, label, kind, roles, chat, write, review, approve }) =>
    plain({ phase, label, kind, roles: kind === 'implement' ? undefined : roles, chat, write, review, approve })), [
    { phase: '설계', label: '설계 계획', kind: 'chat', roles: rolesOf('Neon xhigh'), chat: { aiStarts: true } },
    { phase: '설계', label: '설계 검토', kind: 'review', roles: rolesOf('Astra high'), review: { target: 'artifact', maxRework: 2 } },
    { phase: '설계', label: '설계 확정', kind: 'chat', roles: rolesOf('Neon high'), chat: { aiStarts: true } },
    { phase: '계획', label: '구현 계획', kind: 'write', roles: rolesOf('Opus xhigh'), write: { plan: true } },
    { phase: '계획', label: '계획 검토', kind: 'review', roles: rolesOf('Sol xhigh'), review: { target: 'artifact', maxRework: 2, reworkTo: 'write' } },
    { phase: '계획', label: '계획 승인', kind: 'approve', approve: { reworkTo: 'write' } },
    { phase: '구현', label: '구현', kind: 'implement' },
    { phase: '구현', label: '최종 검토', kind: 'review', roles: rolesOf('Opus high'), review: { target: 'diff', maxRework: 2, reworkTo: 'implement', more } },
  ]);
  assert.deepEqual(plain(nodes.find((n) => n.id === 'implement')!.implement), {
    mode: 'parallel', maxParallel: 3,
    tiers: {
      order: ['하', '중', '상'], rest: '중',
      rules: [
        { tier: '상', when: [[{ kind: 'files', op: 'gte', value: 3 }], [{ kind: 'deps', op: 'gte', value: 2 }]] },
        { tier: '하', when: [[{ kind: 'files', op: 'eq', value: 1 }, { kind: 'deps', op: 'eq', value: 0 }]] },
      ],
      roles: Object.fromEntries(Object.entries(tierRoles).map(([tier, text]) => [tier, rolesOf(text)])),
    },
    taskReview: {
      reviewers: [rolesOf('Opus high'), rolesOf('Sol high')], maxRework: 5, recheck: rolesOf('Opus medium → Sonnet high'),
      fixRounds: [{ upTo: 3, by: 'same' }, { upTo: 5, by: rolesOf(tierRoles.하) }],
    },
  });
});

type ShapedStep = [id: string, kind: string, label: string, over?: Record<string, unknown>];

function runOf(steps: ShapedStep[], artifacts: [nodeId: string, version: number, over?: Record<string, unknown>][] = []): FlowRun {
  const definition: any = {
    id: 'shaped', name: 'shaped', preset: false,
    nodes: steps.map(([id, kind, label, over], i) => ({ id, kind, label, x: i * 240, y: 0, roles: kind === 'approve' ? [] : [{ ai: 'claude' }], ...over })),
    edges: steps.slice(1).map(([to], i) => ({ from: steps[i][0], to, kind: 'next' })),
  };
  return sddRun({
    definition,
    current: steps[0][0],
    steps: Object.fromEntries(steps.map(([id]) => [id, { nodeId: id, status: 'pending', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] } as StepState])),
    artifacts: artifacts.map(([nodeId, version, over]) => ({
      id: nodeId + '-v' + version, nodeId, version, file: nodeId + '.md', kind: nodeId === 'prior' ? 'prior' : 'doc', active: true, createdAt: NOW, ...over,
    })) as any,
  });
}

function approvalRun() {
  const run = runOf([
    ['plan', 'write', '구현 계획', { write: { plan: true } }],
    ['check', 'review', '계획 검토', { review: { target: 'artifact' } }],
    ['second', 'review', '추가 검토', { review: { target: 'artifact' } }],
    ['ok', 'approve', '계획 승인', { approve: { reworkTo: 'plan' } }],
  ], [
    ['plan', 2, { kind: 'plan' }],
    ['check', 1, { review: { verdict: 'pass', findings: 0, by: ['claude-opus-5-5 high', 'gpt-6.2-sol xhigh'] } }],
    ['second', 3, { review: { verdict: 'reject', findings: 2, by: ['gemini-4-neon high'] } }],
  ]);
  paused(run, 'ok', { kind: 'approve', artifactId: 'plan-v2', artifactVersion: 2, reviews: ['check-v1', 'second-v3'] });
  return run;
}

async function openRun(run: FlowRun, meta?: unknown) {
  const { steps, ...summary } = run;
  const page = await openFlowPage({ runs: [summary], meta });
  page.open();
  chooseView(page, 'runs');
  page.$('#runs').querySelector('[data-run="run1"]').onclick();
  await page.pending(RUNS + '/run1').reply(200, { run });
  return page;
}

test('the approval shows the plan and sums up its reviews', async () => {
  const page = await openRun(approvalRun());
  const html = page.$('#side').innerHTML;
  assert.match(html, /<h3>사람 확인 — 구현 계획 v2<\/h3>/);
  assert.ok(html.includes('계획 검토 · 통과 · 지적 0건 · claude-opus-5-5 high, gpt-6.2-sol xhigh'), html);
  assert.ok(html.includes('추가 검토 · 반려 · 지적 2건 · gemini-4-neon high'), html);
  const at = ['id="showArtifact"', '검토 결과', '계획 검토 · 통과', '추가 검토 · 반려', 'id="approveBtn"'].map((text) => html.indexOf(text));
  assert.ok(at.every((pos, i) => pos > (i ? at[i - 1] : 0)), 'order ' + at);

  const buttons = page.$('#side').querySelectorAll('[data-review]');
  assert.equal(buttons.length, 2);
  buttons[1].onclick();
  await page.pending('/api/flows/artifacts/run1/second-v3').reply(200, '둘째 검토 본문');
  let opened = page.$('#side').innerHTML;
  assert.equal(opened.split('data-preview-for=').length, 2, 'the review is drawn once');
  assert.doesNotMatch(opened, /산출물 second-v3/);
  const places = ['추가 검토 · 반려', '<b>추가 검토 v3</b>', '둘째 검토 본문', 'id="approveBtn"'].map((text) => opened.indexOf(text));
  assert.ok(places.every((pos, i) => pos > (i ? places[i - 1] : 0)), 'order ' + places);

  page.$('#side').querySelectorAll('[data-review]')[0].onclick();
  await page.pending('/api/flows/artifacts/run1/check-v1').reply(200, '첫 검토 본문');
  opened = page.$('#side').innerHTML;
  const firstPlaces = ['계획 검토 · 통과', '<b>계획 검토 v1</b>', '첫 검토 본문', '추가 검토 · 반려'].map((text) => opened.indexOf(text));
  assert.ok(firstPlaces.every((pos, i) => pos > (i ? firstPlaces[i - 1] : 0)), 'order ' + firstPlaces);

  page.$('#approveBtn').onclick();
  assert.deepEqual(page.messages, [{ type: 'flow_decision', runId: 'run1', nodeId: 'ok', visit: 1, action: 'approve', artifactVersion: 2 }]);
});

test('an approval saved before reviews were listed still opens', async () => {
  const run = approvalRun();
  for (const artifact of run.artifacts) delete artifact.review;
  delete (run.steps.ok.pause as { reviews?: string[] }).reviews;
  let page = await openRun(run);
  let html = page.$('#side').innerHTML;
  assert.match(html, /사람 확인 — 구현 계획 v2/);
  assert.match(html, /id="approveBtn"/);
  assert.doesNotMatch(html, /검토 결과/);

  // An old review that ended before the upgrade, approved after it.
  (run.steps.ok.pause as { reviews?: string[] }).reviews = ['check-v1'];
  page = await openRun(run);
  html = page.$('#side').innerHTML;
  assert.match(html, /<li>계획 검토 v1 <button type="button" data-review="0">보기<\/button><\/li>/);
  page.$('#side').querySelector('[data-review]').onclick();
  page.pending('/api/flows/artifacts/run1/check-v1');
});

function skippedRun(partDetail = '한도로 건너뜀(Sol xhigh: Codex 5시간 90% 사용)', noneDetail = '실패해 건너뜀(bad json)') {
  const run = approvalRun();
  run.artifacts[1].review = { verdict: 'skipped', findings: 1, by: ['claude-opus-5-5 high'] };
  run.artifacts.splice(2, 1);
  const pause = run.steps.ok.pause as Extract<NonNullable<StepState['pause']>, { kind: 'approve' }>;
  pause.reviews = ['check-v1'];
  pause.skipped = [{ nodeId: 'check', detail: partDetail }, { nodeId: 'second', detail: noneDetail }];
  return run;
}

const PART_SKIP = '계획 검토 · 건너뜀(일부 검토) · 지적 1건 · claude-opus-5-5 high · 한도로 건너뜀(Sol xhigh: Codex 5시간 90% 사용)';
const NO_SKIP = '추가 검토 · 하지 않음 · 실패해 건너뜀(bad json)';

test('the approval warns about a review that was skipped', async () => {
  const page = await openRun(skippedRun());
  const html = page.$('#side').innerHTML;
  for (const text of [PART_SKIP, NO_SKIP]) assert.ok(html.includes('<span class="warn">' + text + '</span>'), html);
  assert.doesNotMatch(html, /통과|반려 ·/);
  assert.ok(html.indexOf(PART_SKIP) < html.indexOf(NO_SKIP));

  const buttons = page.$('#side').querySelectorAll('[data-review]');
  assert.equal(buttons.length, 1);
  buttons[0].onclick();
  await page.pending('/api/flows/artifacts/run1/check-v1').reply(200, '일부 검토 본문');
  assert.match(page.$('#side').innerHTML, /일부 검토 본문/);

  page.$('#approveBtn').onclick();
  assert.deepEqual(page.messages, [{ type: 'flow_decision', runId: 'run1', nodeId: 'ok', visit: 1, action: 'approve', artifactVersion: 2 }]);
});

test('an approval with only a skipped review still shows it', async () => {
  const run = skippedRun();
  const pause = run.steps.ok.pause as Extract<NonNullable<StepState['pause']>, { kind: 'approve' }>;
  delete pause.reviews;
  pause.skipped = [pause.skipped![1]];
  const page = await openRun(run);
  const html = page.$('#side').innerHTML;
  assert.match(html, /<div>검토 결과<\/div>/);
  assert.ok(html.includes('<li><span class="warn">' + NO_SKIP + '</span></li>'), html);
  assert.equal(page.$('#side').querySelectorAll('[data-review]').length, 0);
});

function overrideRun() {
  const run = limitRun();
  const step = run.steps.check;
  delete step.pause;
  step.status = 'done';
  run.status = 'done';
  step.overrides = [
    { roles: [SOL, NEON], use: OPUS, by: 'person', at: NOW },
    { roles: [NEON], ignoreLimit: true, by: 'person', at: NOW },
  ];
  step.attempts.push(
    { ...attempt('confirmed'), ...OPUS, no: 1, role: 'review', outcome: 'completed', insteadOf: SOL, startedAt: NOW },
    { ...attempt('confirmed'), ...NEON, no: 2, id: 'b', role: 'review', outcome: 'completed', ignoredLimit: true, startedAt: NOW + 1 },
  );
  return run;
}

test('the step settings and history say who worked instead of whom', () => {
  const { settingsRows, runHistory, taskWho } = loadRunView();
  const run = overrideRun();
  const node = run.definition.nodes[1];
  const rows = plain(settingsRows(run.definition, node, run));
  assert.deepEqual(rows.filter(([key]: string[]) => key.startsWith('한도')), [
    ['한도 때문에 바꿈', 'Sol xhigh 대신 Opus xhigh(사용자)'], ['한도 무시', 'Neon high(사용자)'],
  ]);
  assert.deepEqual(plain(runHistory(run)).filter((r: any) => r.kind === 'override').map((r: any) => r.text), [
    '호출 1: 한도 때문에 Sol xhigh 대신 Opus xhigh(사용자)', '호출 2: 한도 기준을 무시하고 부름(사용자)',
  ]);

  run.steps.check.overrides = [{ roles: [SOL], use: OPUS, ignoreLimit: true, by: 'person', at: NOW }];
  assert.deepEqual(plain(settingsRows(run.definition, node, run)).filter(([key]: string[]) => key.startsWith('한도')), [
    ['한도 때문에 바꿈', 'Sol xhigh 대신 Opus xhigh(사용자)'], ['한도 무시', 'Opus xhigh(사용자)'],
  ]);
  assert.ok(!plain(settingsRows(run.definition, node)).some(([key]: string[]) => key.startsWith('한도')));

  const write = { ...attempt('confirmed'), ...OPUS, lane: 'T1', role: 'implement' as const, insteadOf: SOL, ignoredLimit: true as const };
  const step = { ...run.steps.check, attempts: [write, { ...write, no: 2, id: 'b', role: 'fix' as const }] };
  assert.deepEqual(plain(taskWho(step, 'T1')).notes, ['Sol xhigh 대신(사용자)', '한도 무시(사용자)']);
});

test('the history tells an automatic resume and a skip apart from a person', () => {
  const { runHistory } = loadHelpers(FLOW_HTML);
  const run = limitRun();
  const base = { nodeId: 'check', visit: 1, active: true };
  run.decisions.push(
    { ...base, action: 'use_model', detail: 'Sol xhigh → Opus xhigh', at: NOW + 1 },
    { ...base, action: 'ignore_limit', detail: 'Sol xhigh', taskId: 'T1', at: NOW + 2 },
    { ...base, action: 'auto_resume', by: 'auto', at: NOW + 3 },
    { ...base, action: 'skip', detail: '한도로 건너뜀(Codex 5시간 90% 사용)', at: NOW + 4 },
    { ...base, action: 'skip', detail: '실패해 자동으로 건너뜀(bad json)', by: 'auto', at: NOW + 5 },
    { ...base, action: 'recheck', at: NOW + 6 },
    { ...base, action: 'cancel', at: NOW + 7 },
  );
  assert.deepEqual(plain(runHistory(run)).filter((r: any) => r.kind === 'decision').map((r: any) => r.text), [
    '계획 검토 다른 모델로 진행: Sol xhigh → Opus xhigh',
    '계획 검토 작업 T1 한도 무시하고 진행: Sol xhigh',
    '계획 검토 초기화되어 자동으로 이음',
    '계획 검토 건너뜀: 한도로 건너뜀(Codex 5시간 90% 사용)',
    '계획 검토 건너뜀: 실패해 자동으로 건너뜀(bad json)',
    '계획 검토 다시 확인',
    '계획 검토 취소',
  ]);
});

test('a chat answer is signed by the AI that gave it', async () => {
  const run = runOf([['talk', 'chat', '대화', { roles: [NEON, OPUS] }]]);
  run.steps.talk.attempts.push({ ...attempt('confirmed'), ...OPUS, id: 'c1', outcome: 'completed' });
  run.chat = [
    { nodeId: 'talk', role: 'ai', text: '넘겨받은 답', at: NOW, attemptId: 'c1' },
    { nodeId: 'talk', role: 'ai', text: '기록 없는 답', at: NOW + 1, attemptId: 'gone' },
  ];
  const page = await openRun(run);
  const html = page.$('#chatList').innerHTML;
  assert.ok(html.includes('<span class="who">Claude</span>넘겨받은 답'), html);
  assert.ok(html.includes('<span class="who">Gemini</span>기록 없는 답'), html);
});

test('reasons in the approval and the history are escaped', async () => {
  const run = skippedRun('<img src=a>', '<img src=b>');
  run.decisions.push({ nodeId: 'check', visit: 1, action: 'skip', detail: '<img src=c>', active: true, at: NOW });
  run.steps.check.attempts.push({ ...attempt('confirmed'), ai: 'claude', model: '<img>', insteadOf: { ai: 'codex', model: '<img>' }, outcome: 'completed' });
  const page = await openRun(run);
  for (const sel of ['#side', '#history']) assert.doesNotMatch(page.$(sel).innerHTML, /<img/, sel);
  assert.match(page.$('#side').innerHTML, /&lt;img src=a&gt;[^]*&lt;img src=b&gt;/);
  assert.match(page.$('#history').innerHTML, /&lt;img src=c&gt;/);
});

test('an approval of an earlier result is titled as one', () => {
  const { pauseHtml, state } = loadRunView();
  const run = runOf([['ok', 'approve', '확인']], [['prior', 1]]);
  const step = paused(run, 'ok', { kind: 'approve', artifactId: 'prior-v1', artifactVersion: 1 });
  Object.assign(state, { runs: { run1: run } });
  assert.match(pauseHtml(run, step, run.definition.nodes[0]), /사람 확인 — 이전 산출물 v1/);
});

test('review names and models are escaped', () => {
  const { pauseHtml, settingsHtml } = loadRunView();
  const run = approvalRun();
  run.definition.nodes[0].label = '<b>계획</b>';
  run.definition.nodes[1].label = '<i>검토</i>';
  run.definition.nodes[1].roles = [{ ai: 'claude', model: '<img src=x>' }];
  run.artifacts[1].review = { verdict: 'pass', findings: 0, by: ['<img src=x>'] };
  const step = run.steps.ok;
  const html = pauseHtml(run, step, run.definition.nodes[3]) + settingsHtml(run.definition, run.definition.nodes[1]);
  assert.doesNotMatch(html, /<b>계획|<i>검토|<img/);
  assert.ok(html.includes('사람 확인 — &lt;b&gt;계획&lt;/b&gt; v2'), html);
  assert.ok(html.includes('&lt;i&gt;검토&lt;/i&gt; · 통과 · 지적 0건 · &lt;img src=x&gt;'), html);
  assert.ok(html.includes('<dt>검토자</dt><dd>&lt;img src=x&gt;</dd>'), html);
});

test('the page refuses a skip for the same reason as the hub', () => {
  const { skipRefusal } = loadHelpers(FLOW_HTML);
  const engineRefusal = (FlowEngine.prototype as any).skipRefusal;
  const both = (run: FlowRun, nodeId: string, expected: string | null, pause: any = { kind: 'failure', error: 'x' }) => {
    const step = paused(run, nodeId, pause);
    assert.equal(engineRefusal.call(null, run, nodeId, step.pause), expected, 'engine at ' + nodeId);
    assert.equal(skipRefusal(run, step), expected, 'page at ' + nodeId);
  };
  const artifactReview: ShapedStep[] = [['draft', 'write', '작성'], ['check', 'review', '검토', { review: { target: 'artifact' } }]];
  both(runOf(artifactReview), 'draft', '건너뛰면 다음 검토 단계가 볼 산출물이 없어짐');
  both(runOf(artifactReview, [['prior', 1]]), 'draft', null);

  const diffReview: ShapedStep[] = [['first', 'implement', '구현'], ['draft', 'write', '작성'], ['build', 'implement', '구현 2'], ['check', 'review', '검토']];
  both(runOf(diffReview.slice(2)), 'build', '건너뛰면 다음 검토 단계 앞에 완료된 구현이 없어짐');
  const built = runOf(diffReview);
  built.steps.first.status = 'done';
  both(built, 'build', null);

  const approval: ShapedStep[] = [
    ['design', 'write', '설계'], ['check', 'review', '검토', { review: { target: 'artifact' } }], ['draft', 'write', '작성'], ['ok', 'approve', '승인'],
  ];
  both(runOf(approval, [['check', 1]]), 'draft', '건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐');
  both(runOf(approval, [['design', 1], ['check', 1]]), 'draft', null);

  both(runOf(artifactReview, [['prior', 1]]), 'draft', '한도 대기는 건너뛸 수 없음', { kind: 'limit_wait' });
  both(runOf(artifactReview, [['draft', 1]]), 'check', null, { kind: 'limit_wait' });
  both(runOf([...artifactReview, ['ok', 'approve', '승인']]), 'check', '건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐', { kind: 'limit_wait' });
});

test('step settings list each reviewer, what they read and where the work goes back', () => {
  const { settingsRows } = loadHelpers(FLOW_HTML);
  const run = runOf([
    ['design', 'chat', '설계'],
    ['check', 'review', '설계 검토', { roles: [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }], review: { target: 'artifact', more: [[{ ai: 'claude' }, { ai: 'codex' }]] } }],
    ['build', 'implement', '구현'],
    ['final', 'review', '최종 검토', { review: { reworkTo: 'build', maxRework: 1 } }],
  ]);
  const rows = (id: string) => Object.fromEntries(plain(settingsRows(run.definition, run.definition.nodes.find((n) => n.id === id))));
  assert.deepEqual(rows('check'), {
    종류: '검토', '검토자 1': 'Sol high', '검토자 2': 'Claude → Codex', '검토할 것': '앞 단계 결과 (설계)',
    '반려 시 되돌림': '없음(결과를 다음 단계로)', '실패 시': '멈추고 묻기', 지시문: '기본 지시문',
  });
  assert.deepEqual(rows('final'), {
    종류: '검토', 검토자: 'Claude', '검토할 것': '이 실행의 코드 변경 전체',
    '반려 시 되돌림': '구현', '최대 되돌림': '1회', '실패 시': '멈추고 묻기', 지시문: '기본 지시문',
  });
  const chat = run.definition.nodes[0];
  for (const [aiStarts, text] of [[undefined, '앞 단계의 결과가 있으면'], [true, '켜짐'], [false, '꺼짐']] as const) {
    chat.chat = aiStarts === undefined ? undefined : { aiStarts };
    assert.equal(rows('design')['AI가 먼저 시작'], text);
  }
  assert.equal(rows('build')['AI가 먼저 시작'], undefined);
});

test('limit cells and the run bar count every reviewer', () => {
  const { limitKindFor, comboText } = loadHelpers(FLOW_HTML);
  const node = { kind: 'review', roles: [{ ai: 'claude', model: 'claude-opus-5-5' }], review: { more: [[{ ai: 'codex', model: 'gpt-6.2-sol' }], [{ ai: 'claude' }, { ai: 'gemini' }]] } };
  for (const ai of ['claude', 'codex', 'gemini']) assert.equal(limitKindFor(node, ai), 'review', ai);
  assert.equal(limitKindFor({ ...node, review: {} }, 'codex'), undefined);
  assert.equal(limitKindFor(null, 'codex'), undefined);
  assert.equal(comboText(node), '검토 · Opus, Sol, Claude 동시');
});

const SOL = { ai: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } as const;
const NEON = { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' } as const;
const OPUS = { ai: 'claude', model: 'opus', effort: 'xhigh' } as const;
const LIMIT_MODELS = {
  claude: { list: [{ name: 'Claude Opus', options: [{ model: 'opus', effort: 'high' }, { model: 'opus', effort: 'xhigh' }] }], readAt: NOW },
  codex: { list: [{ name: 'GPT-6.2-Sol', options: [{ model: 'gpt-6.2-sol', effort: 'xhigh' }] }], readAt: NOW },
  gemini: { list: [{ name: 'Gemini 4 Neon', options: [{ model: 'gemini-4-neon-high', effort: 'high' }] }], readAt: NOW },
};
const usage = (fiveHour: number, sevenDay?: number) => {
  const at = Date.now();
  return {
    fiveHour: { usedPercent: fiveHour, resetsAt: at + 90 * MIN }, ...(sevenDay !== undefined && { sevenDay: { usedPercent: sevenDay, resetsAt: at + 5_000 * MIN } }), updatedAt: at,
  };
};
const LIMIT_URL = RUNS + '/run1/limit';
const RESOLVE_URL = RUNS + '/run1/resolve';

const limitWait = (over: Partial<LimitWait> = {}): LimitWait => ({
  kind: 'limit_wait', ai: 'codex', reason: 'gpt-6.2-sol xhigh: Codex 5시간 81% 사용', threshold: '5시간 사용 80% 이상이면 차단',
  resetsAt: Date.now() + 90 * MIN, blocked: [{ roles: [SOL], writes: false }], autoResume: true, ...over,
});

function limitRun(over: Partial<LimitWait> = {}, step: Partial<StepState> = {}, reviewers: RoleList[] = [[SOL]]) {
  const [roles, ...more] = reviewers;
  const run = runOf([
    ['draft', 'write', '작성'],
    ['check', 'review', '계획 검토', { roles, review: { target: 'artifact', more } }],
    ['ok', 'approve', '계획 승인'],
  ], [['draft', 1]]);
  paused(run, 'check', limitWait(over), { status: 'limit_wait', ...step });
  return run;
}

function parallelLimitRun(tasks: Record<string, Partial<LimitWait>>) {
  const { run, nodeId } = parallelRun();
  run.definition.nodes.find((n) => n.id === nodeId)!.implement = { mode: 'parallel' };
  run.current = nodeId;
  const step = run.steps[nodeId];
  step.status = 'limit_wait';
  step.tasks = Object.fromEntries(Object.entries(tasks).map(([id, over], i) => [id, {
    status: 'limit_wait', failures: 0, conflictRounds: 0, keptBranches: [], pause: { visit: 5 + i, ...limitWait(over) },
  }]));
  return { run, nodeId, step };
}

async function openLimitRun(run: FlowRun, limits: Record<string, unknown> = { claude: usage(20, 30), codex: usage(81, 40), gemini: usage(10, 20) }) {
  const page = await openRun(run, flowMeta({ models: LIMIT_MODELS }));
  page.push({ type: 'usage_limits', limits });
  return page;
}
const limitBox = (page: FlowPage, taskId = '') => page.$('#side').querySelector('[data-limit-wait="' + taskId + '"]');
const pickModel = (box: any, list: number, role: unknown) => {
  const select = box.querySelector('[data-limit-pick="' + list + '"]');
  select.value = JSON.stringify(role);
  select.fire('change');
};
const viewOf = (run: FlowRun, nodeId: string, over: Record<string, unknown> = {}) => {
  const { limitWaitView, limitWaitHtml } = loadRunView();
  const step = run.steps[nodeId];
  const view = limitWaitView(run, step, step.pause, { meta: flowMeta({ models: LIMIT_MODELS }), limits: null, writesAllowed: true, now: Date.now(), ...over });
  return { view: plain(view), html: limitWaitHtml(view, false) as string };
};

test('models of an AI that is not limited come first, and a limited AI says so', () => {
  const { modelChoices } = loadHelpers(FLOW_HTML);
  const row = (ai: string, model: string) => ({ ai, name: model, options: [{ model, effort: 'high', disabled: false, why: '' }] });
  const limitOf = (ai: string) => (ai === 'claude' ? { blocked: true, reason: 'Claude 5시간 85% 사용' } : { blocked: false, reason: '' });
  const groups = plain(modelChoices([row('claude', 'opus'), row('codex', 'gpt-6.2-sol'), row('gemini', 'gemini-4-neon-high')], limitOf));
  assert.deepEqual(groups.map((g: any) => [g.ai, g.limited]), [['codex', false], ['gemini', false], ['claude', true]]);
  assert.match(groups[2].label, /한도 걸림\(5시간 85% 사용\)/);
  assert.deepEqual(groups.map((g: any) => g.label), ['Codex', 'Gemini', 'Claude · 한도 걸림(5시간 85% 사용)']);
  assert.deepEqual(groups[0].options, [{ role: { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, text: 'gpt-6.2-sol high', disabled: false, why: '' }]);

  const gemini = plain(modelChoices([row('gemini', 'neon'), { ai: 'codex', name: '', options: [] }], () => ({ blocked: true, reason: 'Gemini 5시간 86% 사용 (그룹 한도)' })));
  assert.deepEqual(gemini.map((g: any) => g.label), ['Gemini · 한도 걸림(5시간 86% 사용)'], 'an AI without models has no group');
});

test('the page reads the waiting lists the way the hub does', () => {
  const page = loadHelpers(FLOW_HTML);
  const both = (run: FlowRun, nodeId: string, wait: LimitWait, expected: unknown) => {
    assert.deepEqual(plain(waitLists(run, nodeId, wait)), expected, 'hub');
    assert.deepEqual(plain(page.waitLists(run, nodeId, wait)), expected, 'page');
  };
  const old = limitWait({ blocked: undefined });
  const review = (...reviewers: RoleList[]) => limitRun({}, {}, reviewers);
  const saved = [{ roles: [NEON], writes: false }, { roles: [SOL], writes: true }];
  both(review([SOL], [NEON]), 'check', limitWait({ blocked: saved }), saved);
  both(review([SOL, NEON]), 'check', old, [{ roles: [SOL, NEON], writes: false }]);
  both(review([SOL], [NEON]), 'check', old, null);
  both(review([SOL], [SOL]), 'check', old, [{ roles: [SOL], writes: false }]);
  both(runOf([['say', 'chat', '대화', { roles: undefined, ...SOL }]]), 'say', old, [{ roles: [SOL], writes: false }]);

  const implement = (setup: Record<string, unknown>) => runOf([['build', 'implement', '구현', { roles: [SOL], implement: setup }]]);
  const only = [{ roles: [SOL], writes: true }];
  both(implement({ mode: 'sequential' }), 'build', old, only);
  both(implement({ mode: 'parallel', taskReview: { reviewers: [[SOL]], fixRounds: [{ upTo: 2, by: 'same' }] } }), 'build', old, only);
  for (const more of [
    { tiers: { order: ['상'], rules: [], rest: '상', roles: { 상: [NEON] } } }, { fixAll: [NEON] }, { taskReview: { reviewers: [[NEON]] } },
    { taskReview: { reviewers: [[SOL]], recheck: [NEON] } }, { taskReview: { reviewers: [[SOL]], fixRounds: [{ upTo: 2, by: [NEON] }] } },
    { reviewEach: NEON }, { loop: { goal: { from: 'artifact' }, judge: [NEON] } },
  ]) both(implement({ mode: 'sequential', ...more }), 'build', old, null);
  both(implement({ mode: 'parallel', helpers: [{ when: [], roles: [NEON], task: '조사' }], askable: [{ name: 'a', roles: [NEON], about: '조사' }] }), 'build', old, only);

  const { step } = parallelLimitRun({ T1: {} });
  for (const [pause, copied] of [[old, true], [limitWait(), false], [{ kind: 'failure', error: 'x' }, false], [undefined, false]] as const) {
    step.pause = pause && { visit: 1, ...pause };
    assert.equal(isCopiedWait(step), copied);
    assert.equal(page.isCopiedWait(step), copied);
  }
});

test('a limit wait offers another model, going past the limit and skipping', async () => {
  const page = await openLimitRun(limitRun());
  const box = () => limitBox(page);
  const html = box().innerHTML;
  const at = ['한도 대기', 'Codex 5시간 81% 사용', '기준: ', '초기화되면 자동으로 이어서 진행', '기다리지 않고 진행', '다른 모델로', '한도 무시하고', '이번 검토 건너뛰기', '다시 확인', '중단']
    .map((text) => html.indexOf(text));
  assert.ok(at.every((pos, i) => pos > (i ? at[i - 1] : -1)), 'order ' + at);
  assert.match(html, /Sol xhigh · Codex에 19% 남음\. 바닥나면 다시 멈춤/);
  assert.match(html, /검토하지 않은 채 계획 승인 단계로 넘어감</);
  const groups = [...html.matchAll(/<optgroup label="([^"]*)"/g)].map(([, label]) => label);
  assert.deepEqual(groups, ['Claude', 'Gemini', 'Codex · 한도 걸림(5시간 81% 사용)']);
  assert.match(html, /<option value="">모델 고르기<\/option>/);

  const controls = () => ['auto', 'pick', 'use', 'ignore', 'skip'].map((name) => box().querySelector('[data-limit-' + name + ']'))
    .concat(page.$('#side').querySelectorAll('[data-pause-action]'));
  assert.deepEqual(controls().map((el) => el.disabled), [false, false, true, false, false, false, false]);
  const refused = async (url: string, body: unknown) => {
    const request = page.pending(url);
    assert.equal(request.method, 'POST');
    assert.deepEqual(request.body, body);
    assert.ok(controls().every((el) => el.disabled), 'locked while the request is out');
    await request.reply(409, { error: '정지가 바뀌었음' });
    assert.match(page.$('#side').innerHTML, /class="flash">정지가 바뀌었음</);
  };

  const auto = box().querySelector('[data-limit-auto]');
  assert.equal(auto.checked, true);
  auto.checked = false;
  auto.fire('change');
  await refused(LIMIT_URL, { nodeId: 'check', visit: 1, action: 'auto', on: false });
  assert.equal(box().querySelector('[data-limit-auto]').checked, true, 'a refused change is not shown');

  pickModel(box(), 0, OPUS);
  assert.equal(box().querySelector('[data-limit-use]').disabled, false);
  box().querySelector('[data-limit-use]').onclick();
  await refused(LIMIT_URL, { nodeId: 'check', visit: 1, action: 'use', picks: [{ list: 0, role: OPUS }] });
  assert.deepEqual(JSON.parse(box().querySelector('[data-limit-pick]').value), OPUS, 'the pick outlives a refusal');
  assert.equal(box().querySelector('[data-limit-use]').disabled, false);

  box().querySelector('[data-limit-ignore]').onclick();
  await refused(LIMIT_URL, { nodeId: 'check', visit: 1, action: 'ignore' });
  box().querySelector('[data-limit-skip]').onclick();
  await refused(RESOLVE_URL, { nodeId: 'check', visit: 1, action: 'skip' });
  page.$('#side').querySelectorAll('[data-pause-action]')[0].onclick();
  await refused(RESOLVE_URL, { nodeId: 'check', visit: 1, action: 'recheck' });
  page.confirmAnswers.push(true);
  page.$('#side').querySelectorAll('[data-pause-action]')[1].onclick();
  await refused(RESOLVE_URL, { nodeId: 'check', visit: 1, action: 'abort' });

  const select = box().querySelector('[data-limit-pick]');
  select.value = '';
  select.fire('change');
  assert.equal(box().querySelector('[data-limit-use]').disabled, true, 'nothing is picked again');
});

test('a picked model stays while the run is updated', async () => {
  const run = limitRun();
  const page = await openLimitRun(run);
  const picked = () => limitBox(page).querySelector('[data-limit-pick]').value;
  pickModel(limitBox(page), 0, OPUS);
  const update = structuredClone(run);
  update.rev++;
  page.push({ type: 'flow_run', run: update });
  assert.deepEqual(JSON.parse(picked()), OPUS);
  limitBox(page).querySelector('[data-limit-use]').onclick();
  const request = page.pending(LIMIT_URL);
  assert.deepEqual((request.body as any).picks, [{ list: 0, role: OPUS }]);
  await request.reply(400, { error: '모델 목록에 없는 모델' });
  assert.match(page.$('#side').innerHTML, /class="flash">모델 목록에 없는 모델</);
  limitBox(page).querySelector('[data-limit-use]').onclick();
  await page.pending(LIMIT_URL).reply(200, { ok: true });
  assert.equal(limitBox(page).querySelector('[data-limit-use]').disabled, false, 'the box opens again after the answer');
  assert.doesNotMatch(page.$('#side').innerHTML, /class="flash"/, 'an accepted answer leaves no earlier refusal');

  const later = structuredClone(update);
  later.rev++;
  later.steps.check.pause!.visit++;
  page.push({ type: 'flow_run', run: later });
  assert.equal(picked(), '');
  assert.equal(limitBox(page).querySelector('[data-limit-use]').disabled, true);
});

test('picks go with the stop they were made for', () => {
  const { mergeRun, state } = loadRunView();
  const { run, nodeId, step } = parallelLimitRun({ T1: {}, T2: {} });
  step.pause = { visit: 4, ...limitWait() };
  mergeRun(state, run);
  const keys = (...visits: string[]) => visits.map((at) => `${run.id}:${nodeId}:${at}`);
  for (const key of [...keys(':4', 'T1:5', 'T2:6'), 'other:check::1']) state.limitPicks.set(key, { 0: 'x' });
  const update = structuredClone(run);
  update.rev++;
  mergeRun(state, update);
  assert.deepEqual([...state.limitPicks.keys()], [...keys(':4', 'T1:5', 'T2:6'), 'other:check::1']);
  const later = structuredClone(update);
  later.rev++;
  later.steps[nodeId].pause!.visit = 7;
  later.steps[nodeId].tasks!.T1.pause = { visit: 8, kind: 'failure', error: 'x' };
  mergeRun(state, later);
  assert.deepEqual([...state.limitPicks.keys()], [...keys('T2:6'), 'other:check::1']);
});

test('an answer to a step names the stop it answers', async () => {
  const { pauseAction, posts } = loadRunView();
  const run = limitRun();
  const answers = async (step: StepState, ...actions: string[]) => {
    posts.length = 0;
    for (const id of actions) await pauseAction(run, step, { id, via: 'resolve', blocked: null });
    return plain(posts).map(([path, body]: any) => { assert.equal(path, RESOLVE_URL); return body; });
  };
  assert.deepEqual(await answers(paused(run, 'check', { visit: 3, kind: 'failure', error: 'x' }), 'recheck', 'skip', 'retry'),
    ['recheck', 'skip', 'retry'].map((action) => ({ nodeId: 'check', action, visit: 3 })));
  assert.deepEqual(await answers({ ...run.steps.check, pause: undefined }, 'recheck'), [{ nodeId: 'check', action: 'recheck' }]);
});

test('a chat answer names its stop only to a hub that knows the field', async () => {
  const run = sddRun();
  paused(run, 'chat', { visit: 3, kind: 'chat' });
  for (const [features, visit] of [[['flow'], {}], [['flow', 'flow_cards'], { visit: 3 }]] as const) {
    const page = await openRun(run);
    page.info(...features);
    page.$('#chatInput').value = '말';
    page.$('#chatSend').onclick();
    const sent = page.pending(RUNS + '/run1/chat');
    assert.deepEqual(sent.body, { nodeId: 'chat', text: '말', ...visit });
    await sent.reply(409, { error: 'x' });
    page.$('#chatConfirm').onclick();
    assert.deepEqual(page.pending(RUNS + '/run1/chat/confirm').body, { nodeId: 'chat', ...visit });
  }
});

test('two waiting reviewers are picked in one box', async () => {
  const blocked = [{ roles: [SOL, NEON], writes: false }, { roles: [NEON], writes: false }];
  const page = await openLimitRun(limitRun({ blocked }, {
    overrides: [{ roles: [NEON], use: { ...OPUS, effort: 'high' }, by: 'person', at: 1 }],
    reviewRounds: { '': { head: 'h', results: [null, { verdict: 'pass', findings: [], by: 'x' }, null] } },
  }, [[SOL, NEON], [NEON], [OPUS]]));
  const box = limitBox(page);
  assert.equal(box.querySelectorAll('[data-limit-pick]').length, 2);
  assert.match(box.innerHTML, />Sol xhigh → Neon high<[\s\S]*>Neon high · 지금 Opus high</);
  assert.match(box.innerHTML, /Sol xhigh · Codex에 19% 남음, Opus high · Claude에 주간 70% 남음\. 바닥나면 다시 멈춤/);
  assert.match(box.innerHTML, /계획 승인 단계로 넘어감\. 답한 1명의 의견은 남음/);
  pickModel(box, 1, OPUS);
  assert.equal(box.querySelector('[data-limit-use]').disabled, false, 'one of the two is enough');
  box.querySelector('[data-limit-use]').onclick();
  await page.pending(LIMIT_URL).reply(409, { error: 'x' });
  assert.equal(limitBox(page).querySelector('[data-limit-pick="0"]').value, '');
  pickModel(limitBox(page), 0, OPUS);
  limitBox(page).querySelector('[data-limit-use]').onclick();
  assert.deepEqual((page.pending(LIMIT_URL).body as any).picks, [{ list: 0, role: OPUS }, { list: 1, role: OPUS }]);
});

test('a waiting task has the same box without the skip', async () => {
  const { run, nodeId } = parallelLimitRun({ T1: {}, T2: { autoResume: undefined } });
  const page = await openLimitRun(run);
  const box = (id: string) => limitBox(page, id);
  assert.deepEqual(page.$('#side').querySelectorAll('[data-limit-wait]').map((el: any) => el.dataset.limitWait), ['T1', 'T2']);
  assert.match(box('T2').innerHTML, /T2 한도 대기/);
  assert.doesNotMatch(page.$('#side').innerHTML, /건너뛰기/);
  assert.equal(box('T1').querySelector('[data-limit-auto]').checked, true);
  const auto = box('T2').querySelector('[data-limit-auto]');
  assert.equal(auto.checked, false, 'a wait of an older version ends only by hand');
  auto.checked = true;
  auto.fire('change');
  let request = page.pending(LIMIT_URL);
  assert.deepEqual(request.body, { nodeId, visit: 6, taskId: 'T2', action: 'auto', on: true });
  await request.reply(200, { ok: true });

  pickModel(box('T2'), 0, OPUS);
  assert.equal(box('T1').querySelector('[data-limit-use]').disabled, true);
  box('T2').querySelector('[data-limit-use]').onclick();
  request = page.pending(LIMIT_URL);
  assert.deepEqual(request.body, { nodeId, visit: 6, taskId: 'T2', action: 'use', picks: [{ list: 0, role: OPUS }] });
  assert.equal(box('T1').querySelector('[data-limit-ignore]').disabled, true, 'the hub takes one request of a run at a time');
  await request.reply(400, { error: 'x' });
  assert.deepEqual(JSON.parse(box('T2').querySelector('[data-limit-pick]').value), OPUS);
  assert.equal(box('T1').querySelector('[data-limit-pick]').value, '');

  page.$('#side').querySelector('[data-task-action="T1:0"]').onclick();
  assert.deepEqual(page.pending(RESOLVE_URL).body, { nodeId, action: 'recheck', taskId: 'T1', visit: 5 });
});

test('a parallel step does not repeat the wait of its tasks', async () => {
  const { run, step } = parallelLimitRun({ T1: {}, T2: {} });
  const boxes = async (pause: StepState['pause']) => {
    step.pause = pause;
    const page = await openLimitRun(run);
    return {
      waits: page.$('#side').querySelectorAll('[data-limit-wait]').map((el: any) => el.dataset.limitWait),
      buttons: page.$('#side').querySelectorAll('[data-pause-action]').length,
    };
  };
  assert.deepEqual(await boxes({ visit: 4, ...limitWait({ blocked: undefined, autoResume: undefined }) }), { waits: ['T1', 'T2'], buttons: 0 });
  assert.deepEqual(await boxes({ visit: 4, ...limitWait() }), { waits: ['T1', 'T2', ''], buttons: 2 }, 'a wait of the step itself');
  step.tasks = {};
  assert.deepEqual(await boxes({ visit: 4, ...limitWait() }), { waits: [''], buttons: 2 });
});

test('a write step has no skip, and a review that cannot be skipped says why', async () => {
  const run = limitRun();
  paused(run, 'draft', limitWait(), { status: 'limit_wait' });
  let page = await openLimitRun(run);
  assert.doesNotMatch(limitBox(page).innerHTML, /건너뛰기/);

  const alone = limitRun();
  alone.artifacts = [];
  page = await openLimitRun(alone);
  assert.equal(limitBox(page).querySelector('[data-limit-skip]').disabled, true);
  assert.match(limitBox(page).innerHTML, /건너뛰기 불가: 건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐/);

  page = await openLimitRun(limitRun({}, { attempts: [attempt('unconfirmed')] }));
  assert.equal(limitBox(page).querySelector('[data-limit-skip]').disabled, true);
  assert.match(limitBox(page).innerHTML, /건너뛰기 불가: 이전 AI 호출의 종료를 확인하지 못함\(check 호출 1\)/);

  const last = limitRun();
  last.definition.nodes.pop();
  last.definition.edges.pop();
  assert.match(viewOf(last, 'check').html, />검토하지 않은 채 끝남</);
});

test('an unknown reset has no check box', () => {
  const { html } = viewOf(limitRun({ resetsAt: null }), 'check');
  assert.match(html, /초기화 시각을 알 수 없음/);
  assert.doesNotMatch(html, /type="checkbox"/);

  const label = (resetsAt: number, now: number) => viewOf(limitRun({ resetsAt }), 'check', { now }).html.match(/> ([^<]*자동으로 이어서 진행)</)?.[1];
  const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).getTime();
  assert.equal(label(at(23, 18, 37), at(23, 9, 0)), '오후 6:37에 초기화되면 자동으로 이어서 진행');
  assert.equal(label(at(24, 6, 5), at(23, 23, 50)), '12월 24일 오전 6:05에 초기화되면 자동으로 이어서 진행');
});

test('the box tells the pause percentage of now when it is not the one that stopped the call', () => {
  const now = (over: Partial<LimitWait>, pauseAt: unknown, reviewers?: RoleList[], step?: Partial<StepState>) => {
    const { html } = viewOf(limitRun(over, step, reviewers), 'check', { meta: flowMeta({ models: LIMIT_MODELS, pauseAt }) });
    return html.match(/^<div class="why">([^<]*)<\/div>/)?.[1];
  };
  const same = { claude: 80, codex: 80, gemini: 85 };
  assert.equal(now({}, same), undefined);
  assert.equal(now({}, { ...same, codex: 100 }), '지금 기준: Codex 5시간 사용 100% 이상');
  assert.equal(now({}, { ...same, codex: 8 }), '지금 기준: Codex 5시간 사용 8% 이상');
  assert.equal(now({}, { ...same, claude: 50 }), undefined, 'an AI that did not stop');
  assert.equal(now({}, undefined), undefined, 'not read yet');

  const both = { threshold: '5시간 사용 80% 이상이면 차단 / 5시간 사용 85% 이상이면 차단', blocked: [{ roles: [SOL], writes: false }, { roles: [NEON], writes: false }] };
  assert.equal(now(both, same, [[SOL], [NEON]]), undefined);
  assert.equal(now(both, { ...same, codex: 85, gemini: 100 }, [[SOL], [NEON]]), '지금 기준: Codex 5시간 사용 85% 이상 / Gemini 5시간 사용 100% 이상');
  const once = { ...both, threshold: '5시간 사용 80% 이상이면 차단' };
  const atOnce = { claude: 80, codex: 80, gemini: 80 };
  assert.equal(now(once, atOnce, [[SOL], [NEON]]), undefined, 'the same percentage is written once');
  assert.equal(now(once, { ...atOnce, gemini: 90 }, [[SOL], [NEON]]), '지금 기준: Gemini 5시간 사용 90% 이상');

  // The stop names the percentage of the first model alone, so nothing tells whether the one of the others changed.
  assert.equal(now({ blocked: [{ roles: [SOL, NEON], writes: false }] }, same, [[SOL, NEON]]), undefined);
  assert.equal(now({ threshold: '주간 사용 100%이면 차단' }, { ...same, codex: 90 }), undefined, 'stopped by the week');
  const picked = { overrides: [{ roles: [SOL], use: NEON, by: 'person' as const, at: 1 }] };
  assert.equal(now({ threshold: '5시간 사용 85% 이상이면 차단' }, { ...same, codex: 100 }, [[SOL]], picked), undefined);
  assert.equal(now({ threshold: '5시간 사용 85% 이상이면 차단' }, { ...same, gemini: 95 }, [[SOL]], picked), '지금 기준: Gemini 5시간 사용 95% 이상');
});

test('a changed pause percentage shows on the box of a step and of a task', async () => {
  const { run: tasks } = parallelLimitRun({ T1: {} });
  for (const [run, taskId] of [[limitRun(), ''], [tasks, 'T1']] as const) {
    const page = await openLimitRun(run);
    assert.doesNotMatch(limitBox(page, taskId).innerHTML, /지금 기준/);
    page.push({ type: 'flow_config' });
    await page.pending(META).reply(200, flowMeta({ models: LIMIT_MODELS, pauseAt: { claude: 80, codex: 100, gemini: 85 } }));
    await page.pending(DEFS).reply(200, flowDefs());
    assert.match(limitBox(page, taskId).innerHTML, /기준: 5시간 사용 80% 이상이면 차단 · 리셋 [^<]*<\/div><div class="why">지금 기준: Codex 5시간 사용 100% 이상<\/div>/);
  }
});

test('an automatic check that turned itself off says why', () => {
  const why = '3번 다시 확인했지만 계속 막혀 자동으로 잇기를 껐습니다';
  const step = (limitAuto?: StepState['limitAuto']) => viewOf(limitRun({ autoResume: !limitAuto?.off }, { limitAuto }), 'check').html;
  assert.match(step({ checks: 3, lastAt: 1, off: true }), new RegExp('자동으로 이어서 진행</label><div class="why">' + why + '</div>'));
  for (const limitAuto of [undefined, { checks: 2, lastAt: 1 }, { checks: 0, off: true as const }, { checks: 2, lastAt: 1, off: true as const }]) {
    assert.ok(!step(limitAuto).includes(why), JSON.stringify(limitAuto));
  }

  const { limitWaitView } = loadRunView();
  const { run, step: build } = parallelLimitRun({ T1: { autoResume: false }, T2: { autoResume: false } });
  build.limitAuto = { checks: 3, lastAt: 1, off: true };
  build.tasks!.T1.limitAuto = { checks: 3, lastAt: 1, off: true };
  build.tasks!.T2.limitAuto = { checks: 0, off: true };
  const whyOf = (taskId: string) => limitWaitView(run, build, build.tasks![taskId].pause, { taskId, meta: flowMeta(), limits: null, writesAllowed: true, now: NOW }).auto.why;
  assert.deepEqual([whyOf('T1'), whyOf('T2')], [why, '']);
});

test('a wait saved by an older version asks for a recheck', () => {
  const { html } = viewOf(limitRun({ blocked: undefined, autoResume: undefined }, {}, [[SOL], [NEON]]), 'check');
  assert.match(html, /이전 버전에서 멈춘 실행이라 막힌 담당을 알 수 없습니다\. 다시 확인을 누르세요/);
  assert.doesNotMatch(html, /다른 모델로|한도 무시하고|<select/);
  assert.match(html, /이번 검토 건너뛰기/);
  assert.match(html, /type="checkbox"/);
  assert.doesNotMatch(html, / checked/);
  assert.match(viewOf(limitRun({ blocked: undefined }), 'check').html, /다른 모델로[\s\S]*한도 무시하고/, 'a step with one list needs no saved lists');
});

test('going past the limit names the called model and the smaller remainder', () => {
  const text = (limits: unknown, overrides?: RoleOverride[]) => {
    const run = limitRun({}, { overrides });
    const [called] = servingRoles([SOL], overrides?.[0]);
    const { view } = viewOf(run, 'check', { limits });
    return [called.ai, view.ignore];
  };
  assert.deepEqual(text({ codex: usage(81, 40) }), ['codex', 'Sol xhigh · Codex에 19% 남음. 바닥나면 다시 멈춤']);
  assert.deepEqual(text({ codex: usage(81, 97) }), ['codex', 'Sol xhigh · Codex에 주간 3% 남음. 바닥나면 다시 멈춤']);
  assert.deepEqual(text({ codex: usage(81) }), ['codex', 'Sol xhigh · Codex에 19% 남음. 바닥나면 다시 멈춤']);
  assert.deepEqual(text({ codex: null }), ['codex', 'Sol xhigh · 남은 양을 알 수 없음. 바닥나면 다시 멈춤']);
  assert.deepEqual(text({ codex: { updatedAt: NOW } }), ['codex', 'Sol xhigh · 남은 양을 알 수 없음. 바닥나면 다시 멈춤']);
  assert.deepEqual(text({ claude: usage(90, 10), codex: usage(81, 40) }, [{ roles: [SOL], use: OPUS, by: 'person', at: 1 }]),
    ['claude', 'Opus xhigh · Claude에 10% 남음. 바닥나면 다시 멈춤']);
  const run = limitRun({ blocked: [{ roles: [SOL], writes: false }, { roles: [SOL, NEON], writes: false }] });
  assert.equal(viewOf(run, 'check', { limits: { codex: usage(81) } }).view.ignore, 'Sol xhigh · Codex에 19% 남음. 바닥나면 다시 멈춤', 'the same model is named once');
});

test('a model that may not write cannot be picked and says why', () => {
  const build = (writes: boolean, roles: RoleList = [SOL]) => {
    const run = runOf([['build', 'implement', '구현', { roles: [OPUS, SOL], implement: { mode: 'sequential', taskReview: { reviewers: [[NEON]] } } }]]);
    paused(run, 'build', limitWait({ blocked: [{ roles, writes }] }), { status: 'limit_wait' });
    return run;
  };
  const usable = (run: FlowRun, over: Record<string, unknown> = {}) => {
    const [list] = viewOf(run, 'build', over).view.lists;
    return { ais: list.groups.filter((g: any) => g.options.some((o: any) => !o.disabled)).map((g: any) => g.ai), whys: list.whys };
  };
  const noGemini = { ais: ['claude', 'codex'], whys: ['Gemini 구현 쓰기를 실측으로 확인하지 못함'] };
  assert.deepEqual(usable(build(true)), noGemini);
  assert.deepEqual(usable(build(false)), noGemini, 'the rest of a writing list also answers its writing calls');
  assert.deepEqual(usable(build(false, [NEON])), { ais: ['claude', 'codex', 'gemini'], whys: [] });
  assert.deepEqual(usable(build(true), { meta: flowMeta({ models: LIMIT_MODELS, geminiWrite: '1.0' }) }), { ais: ['claude', 'codex', 'gemini'], whys: [] });
  assert.deepEqual(usable(build(true), { writesAllowed: false }), { ais: [], whys: ['구현 전체 권한이 꺼져 있음'] });
  const { html } = viewOf(build(true), 'build', { picks: { 0: JSON.stringify(NEON) } });
  assert.match(html, /<option [^>]* disabled>Gemini 4 Neon high</);
  assert.match(html, /class="why">Gemini 구현 쓰기를 실측으로 확인하지 못함</);
  assert.doesNotMatch(html, / selected/, 'a pick that is no longer allowed is dropped');
  assert.match(html, /data-limit-use[^>]* disabled/);
});

test('models and usage that arrive after the run fill the limit box', async () => {
  const page = await openRun(limitRun(), flowMeta());
  const side = page.$('#side');
  assert.match(limitBox(page).innerHTML, /남은 양을 알 수 없음/);
  assert.doesNotMatch(limitBox(page).innerHTML, /<optgroup/);
  page.push({ type: 'usage_limits', limits: { codex: usage(81) } });
  assert.match(limitBox(page).innerHTML, /Codex에 19% 남음/);
  const read = async (meta: unknown) => {
    page.push({ type: 'flow_config' });
    await page.pending(META).reply(200, meta);
    await page.pending(DEFS).reply(200, flowDefs());
  };
  await read(flowMeta({ models: LIMIT_MODELS }));
  assert.match(limitBox(page).innerHTML, /<optgroup label="Claude"/);

  pickModel(limitBox(page), 0, OPUS);
  const { writes } = side;
  await read(flowMeta({ models: LIMIT_MODELS }));
  assert.equal(side.writes, writes, 'an open list is not closed when nothing changed');
  await read(flowMeta({ models: LIMIT_MODELS, disabledAis: ['gemini'] }));
  assert.doesNotMatch(limitBox(page).innerHTML, /Gemini/);
  assert.deepEqual(JSON.parse(limitBox(page).querySelector('[data-limit-pick]').value), OPUS);
});

test('names and reasons in the limit box are escaped', async () => {
  const bad = { ai: 'codex', model: '<img src=x>', effort: '"><script>' } as const;
  const run = limitRun({
    reason: '<img src=x>: Codex', threshold: '<u>80%</u>', blocked: [{ roles: [bad], writes: false }, { roles: [SOL], writes: false }],
  }, { overrides: [{ roles: [bad], use: { ...bad, model: '<s>now</s>' }, by: 'person', at: 1 }] });
  run.definition.nodes[2].label = '<b>다음</b>';
  const models = { codex: { list: [{ name: '<i>Sol</i>', options: [{ model: bad.model, effort: bad.effort }] }], readAt: NOW } };
  const page = await openRun(run, flowMeta({ models }));
  const html = limitBox(page).innerHTML;
  assert.doesNotMatch(html, /<img|<script|<u>|<s>|<b>다음|<i>/);
  for (const text of ['&lt;img src=x&gt;: Codex', '&lt;u&gt;80%&lt;/u&gt;', '&lt;b&gt;다음&lt;/b&gt; 단계로', '&lt;i&gt;Sol&lt;/i&gt; &quot;&gt;&lt;script&gt;']) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(html.includes('value="' + JSON.stringify(bad).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') + '"'), html);

  const { run: tasks, nodeId } = parallelLimitRun({ T1: {} });
  tasks.steps[nodeId].tasks!.T1.pause = { visit: 5, ...limitWait({ reason: '<img src=x>' }) };
  const taskPage = await openLimitRun(tasks);
  assert.doesNotMatch(taskPage.$('#side').innerHTML, /<img/);
});

function sources(folder: string) {
  const root = new URL(`../${folder}/`, import.meta.url);
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(ts|js|html)$/.test(name))
    .map((name) => name.replaceAll('\\', '/'))
    .map((name) => ({ file: `${folder}/${name}`, lines: fs.readFileSync(new URL(name, root), 'utf8').split(/\r?\n/) }));
}

test('no screen or notice calls a routine 흐름', () => {
  const AI_TEXT = ['src/flow/conductor.ts', 'src/flow/steps.ts'];
  const files = sources('src');
  assert.ok(files.some(({ file }) => file === 'src/dashboard/flow.html'), 'the folder is read');
  const left = files.filter(({ file }) => !AI_TEXT.includes(file)).flatMap(({ file, lines }) =>
    lines.filter((line) => line.includes('흐름') && !line.includes('이 흐름에는 지휘자가 없음')).map((line) => `${file}: ${line.trim()}`));
  assert.deepEqual(left, []);
});
