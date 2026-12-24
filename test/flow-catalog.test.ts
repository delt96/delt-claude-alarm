import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkRunnable, FlowCatalog, isStoredNode, loadDefinitions, resolveDefinition } from '../src/flow/catalog.js';
import { aiOffReason, FlowPolicy } from '../src/flow/policy.js';
import { PRESETS } from '../src/flow/presets.js';
import { toStoredShape } from '../src/flow/roles.js';
import type { FlowDefinition } from '../src/flow/types.js';

const claude = { ai: 'claude', model: 'claude-opus-4-6', effort: 'high' };
const codex = { ai: 'codex', model: 'gpt-5.4', effort: 'medium' };
const policy = new FlowPolicy({ combos: [claude, codex] });
const presetIds = ['design-then-implement', 'sdd', 'flow'];

function definitionsFile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'definitions.json');
}

function savedDefinition(): FlowDefinition {
  return {
    id: 'saved-flow', name: 'Saved flow', preset: false,
    nodes: [{ id: 'design', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude' }],
    edges: [],
  };
}

test('lists available presets with defaults on each AI node and on SDD reviewEach', (t) => {
  const catalog = new FlowCatalog({ policy: () => policy, file: definitionsFile(t) });
  const before = structuredClone(PRESETS);
  const flows = catalog.list();
  assert.deepEqual(flows.map(({ id }) => id), presetIds);
  for (const { id, name, preset, available, reasons, def } of flows) {
    assert.equal(preset, true);
    assert.equal(available, true);
    assert.deepEqual(reasons, []);
    assert.equal(def.name, name);
    assert.deepEqual(catalog.resolve(id), { ok: true, def });
    for (const { ai, model, effort } of def.nodes.flatMap((node) => node.roles ?? [])) {
      assert.deepEqual({ ai, model, effort }, ai === 'claude' ? claude : codex);
    }
  }
  const taskReview = flows[1].def.nodes.find(({ kind }) => kind === 'implement')?.implement?.taskReview;
  assert.deepEqual(taskReview, { reviewers: [[codex]], maxRework: 2 });
  assert.deepEqual(PRESETS, before);
});

test('stored parallel nodes are accepted and the flow preset resolves', (t) => {
  const base = { id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0, ai: 'codex' };
  assert.equal(isStoredNode({ ...base, implement: { mode: 'parallel', maxParallel: 4 } }), true);
  assert.equal(isStoredNode({ ...base, implement: { mode: 'parallel', maxParallel: '4' } }), false);
  assert.equal(isStoredNode({ ...base, implement: { mode: 'both' } }), false);
  const catalog = new FlowCatalog({ policy: () => policy, file: definitionsFile(t) });
  assert.ok(catalog.list().some(({ id }) => id === 'flow'));
  const resolved = catalog.resolve('flow');
  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  const implement = resolved.def.nodes.find(({ kind }) => kind === 'implement')?.implement;
  assert.deepEqual(implement, { mode: 'parallel', maxParallel: 3, taskReview: { reviewers: [[codex]], maxRework: 2 } });
});

test('reports missing Codex combinations and resolves against the current policy on every call', (t) => {
  let current = new FlowPolicy({ combos: [claude] });
  const catalog = new FlowCatalog({ policy: () => current, file: definitionsFile(t) });

  const flows = catalog.list();
  assert.deepEqual(flows.map(({ id }) => id), presetIds);
  for (const { id, available, reasons } of flows) {
    assert.equal(available, false);
    assert.ok(reasons.some((reason) => reason.includes('codex')), reasons.join('\n'));
    const resolved = catalog.resolve(id);
    assert.equal(resolved.ok, false);
    assert.deepEqual(resolved.ok ? [] : resolved.reasons, reasons);
  }
  const sdd = flows.find(({ id }) => id === 'sdd')!;
  const claudeRoles = sdd.def.nodes.flatMap((node) => node.roles ?? []).filter((role) => role.ai === 'claude');
  assert.ok(claudeRoles.length > 0);
  assert.ok(claudeRoles.every((role) => role.model && role.effort), 'a node the policy can fill keeps its defaults when another node cannot be filled');
  current = policy;
  assert.equal(catalog.resolve('sdd').ok, true);
  assert.ok(catalog.list().every(({ available }) => available));
});

const sonnet = { ...claude, model: 'claude-sonnet-4-6', effort: 'low' };
const claudeModels = new FlowPolicy({ combos: [claude, sonnet, { ...sonnet, effort: 'medium' }] });

test('fills a blank effort from the first allowed combination matching the model', () => {
  const def = savedDefinition();
  def.nodes[0].model = sonnet.model;
  def.nodes[0].effort = ' \u200B';
  const result = resolveDefinition(def, claudeModels);
  assert.equal(result.ok, true);
  assert.deepEqual(result.def.nodes[0].roles, [sonnet]);
  assert.equal(def.nodes[0].effort, ' \u200B');
});

test('fills a blank model from the first allowed combination matching the effort', () => {
  const def = savedDefinition();
  def.nodes[0].effort = sonnet.effort;
  const result = resolveDefinition(def, claudeModels);
  assert.equal(result.ok, true);
  assert.deepEqual(result.def.nodes[0].roles, [sonnet]);
});

test('fills reviewEach defaults from the combination matching the reviewer model', () => {
  const def = savedDefinition();
  def.nodes[0] = {
    ...def.nodes[0], kind: 'implement',
    implement: { mode: 'sequential', reviewEach: { ai: 'claude', model: sonnet.model } },
  };
  const result = resolveDefinition(def, claudeModels);
  assert.equal(result.ok, true);
  assert.deepEqual(result.def.nodes[0].implement?.taskReview, { reviewers: [[sonnet]], maxRework: 2 });
});

test('preserves an explicit unlisted model and rejects its combination', () => {
  const def = savedDefinition();
  def.nodes[0].model = 'unlisted-model';
  const rejected = resolveDefinition(def, claudeModels);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.reasons.some((reason) => reason.includes('unlisted-model') && reason.includes(claude.effort)));
});

test('loads and resolves saved definitions while skipping malformed entries without writing the file', (t) => {
  const file = definitionsFile(t);
  const saved = savedDefinition();
  const invalidGraph = { ...saved, id: 'broken-graph', edges: [{ from: 'design', to: 'missing', kind: 'next' }] };
  const invalidNode = { ...saved, id: 'broken-node', nodes: [{ ...saved.nodes[0], kind: 'unknown' }] };
  const input = JSON.stringify([null, saved, invalidGraph, invalidNode]);
  fs.writeFileSync(file, input);

  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(defs, [{ ...saved, nodes: saved.nodes.map(toStoredShape) }]);
  assert.equal(errors.length, 3);
  assert.ok(errors.some((error) => error.includes('broken-graph')));
  assert.ok(errors.some((error) => error.includes('broken-node')));
  const catalog = new FlowCatalog({ policy: () => policy, file });
  const flows = catalog.list();
  assert.deepEqual(flows.map(({ id }) => id), [...presetIds, saved.id]);
  const savedEntry = flows[presetIds.length];
  assert.equal(savedEntry.preset, false);
  assert.equal(savedEntry.available, true);
  assert.deepEqual(catalog.resolve(saved.id), { ok: true, def: savedEntry.def });
  assert.equal(catalog.resolve('unknown-flow').ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), input);
});

test('reports both a broken saved flow and a preset ID collision', (t) => {
  const file = definitionsFile(t);
  const saved = savedDefinition();
  const collision = { ...saved, id: 'sdd' };
  const broken = { ...saved, id: 'broken-flow', edges: null };
  fs.writeFileSync(file, JSON.stringify([saved, broken, collision]));

  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(defs, [{ ...saved, nodes: saved.nodes.map(toStoredShape) }]);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((error) => error.includes('broken-flow')));
  assert.ok(errors.some((error) => error.includes('sdd') && error.includes('preset id')));

  const catalog = new FlowCatalog({ policy: () => policy, file });
  assert.deepEqual(catalog.list().map(({ id }) => id), [...presetIds, saved.id]);
  assert.deepEqual(catalog.problems(), errors);
});

test('loads a step with a string phase and skips a step with a numeric phase', (t) => {
  const file = definitionsFile(t);
  const saved = savedDefinition();
  const node = { ...saved.nodes[0], phase: '설계' };
  const withPhase = { ...saved, nodes: [node] };
  const invalidPhase = { ...saved, id: 'bad-phase', nodes: [{ ...node, phase: 1 }] };
  fs.writeFileSync(file, JSON.stringify([withPhase, invalidPhase]));

  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(defs, [{ ...withPhase, nodes: [toStoredShape(node)] }]);
  assert.deepEqual(errors, ['Definition "bad-phase" has invalid fields.']);
});

test('uses only presets when the saved file is missing, malformed or not an array', (t) => {
  const file = definitionsFile(t);
  const catalog = new FlowCatalog({ policy: () => policy, file });
  assert.deepEqual(loadDefinitions(file), { defs: [], errors: [] });
  assert.deepEqual(catalog.list().map(({ id }) => id), presetIds);
  assert.deepEqual(catalog.problems(), []);

  for (const input of ['{broken', '{}']) {
    fs.writeFileSync(file, input);
    const { defs, errors } = loadDefinitions(file);
    assert.deepEqual(defs, []);
    assert.equal(errors.length, 1);
    assert.deepEqual(catalog.list().map(({ id }) => id), presetIds);
    assert.deepEqual(catalog.problems(), errors);
    assert.equal(fs.readFileSync(file, 'utf8'), input);
  }
});

test('the sdd and flow presets resolve to roles and a one-reviewer taskReview', () => {
  const codexHigh = { ai: 'codex', model: 'codex-m', effort: 'high' };
  const presetPolicy = new FlowPolicy({ combos: [claude, codexHigh] });
  for (const [id, mode] of [['sdd', { mode: 'sequential' }], ['flow', { mode: 'parallel', maxParallel: 3 }]] as const) {
    const resolved = resolveDefinition(PRESETS.find((preset) => preset.id === id)!, presetPolicy);
    assert.ok(resolved.ok, JSON.stringify(!resolved.ok && resolved.reasons));
    const implement = resolved.def.nodes.find(({ kind }) => kind === 'implement')!;
    assert.deepEqual(implement.roles, [codexHigh]);
    assert.deepEqual(implement.implement, { ...mode, taskReview: { reviewers: [[codexHigh]], maxRework: 2 } });
    for (const node of resolved.def.nodes) {
      assert.equal(Object.hasOwn(node, 'ai'), false);
      assert.equal(Object.hasOwn(node.implement ?? {}, 'reviewEach'), false);
    }
  }
});

test('defaults are filled on every list of a legacy node', () => {
  const def = savedDefinition();
  def.nodes[0] = { ...def.nodes[0], kind: 'implement', ai: 'claude', implement: { mode: 'sequential', reviewEach: { ai: 'codex' } } };
  const result = resolveDefinition(def, policy);
  assert.ok(result.ok, JSON.stringify(!result.ok && result.reasons));
  assert.deepEqual(result.def.nodes[0].roles?.[0], claude);
  assert.deepEqual(result.def.nodes[0].implement?.taskReview?.reviewers[0][0], codex);
  assert.equal(def.nodes[0].model, undefined);
  assert.deepEqual(def.nodes[0].implement?.reviewEach, { ai: 'codex' });
});

test('every role list gets defaults and its own AI in the reason', () => {
  const def = savedDefinition();
  def.nodes[0] = {
    ...def.nodes[0], kind: 'implement', ai: undefined,
    roles: [{ ai: 'claude' }],
    implement: { mode: 'sequential', tiers: { order: ['상'], rules: [], rest: '상', roles: { 상: [{ ai: 'claude' }, { ai: 'codex', model: 'off-list' }] } } },
  };
  def.conductor = { roles: [{ ai: 'claude' }, { ai: 'codex', effort: 'nope' }] };
  const result = resolveDefinition(def, policy);
  assert.equal(result.ok, false);
  assert.deepEqual(result.ok ? [] : result.reasons, [
    '단계 "Design"(codex): 모델 목록을 아직 읽지 못해 off-list medium를 확인할 수 없음',
    '지휘자(codex): 모델 목록을 아직 읽지 못해 gpt-5.4 nope를 확인할 수 없음',
  ]);
  assert.deepEqual(result.def?.nodes[0].implement?.tiers?.roles.상[0], claude);
  assert.deepEqual(result.def?.conductor?.roles[0], claude);
});

test('a flow that uses a disabled AI gives that one reason per role', () => {
  const codexOff = new FlowPolicy({ combos: [claude, codex], disabledAis: ['codex'] });
  const off = 'Codex(GPT)가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)';
  const unread = '모델 목록을 아직 읽지 못해 off-list high를 확인할 수 없음';
  const preset = resolveDefinition(PRESETS.find(({ id }) => id === 'design-then-implement')!, codexOff);
  assert.deepEqual(preset.ok ? [] : preset.reasons, [
    `단계 "Implement"(codex): ${off}`,
    `단계 "Review"(codex): ${off}`,
  ]);

  const def = savedDefinition();
  def.nodes[0] = { ...def.nodes[0], ai: undefined, roles: [{ ai: 'claude' }, { ai: 'codex', model: codex.model, effort: codex.effort }] };
  def.conductor = { roles: [{ ai: 'claude', model: 'off-list' }, { ai: 'codex' }] };
  const fallback = checkRunnable(def, codexOff);
  assert.deepEqual(fallback.ok ? [] : fallback.issues, [
    { code: 'combo_not_allowed', nodeId: 'design', message: `단계 "Design"(codex): ${off}`, combo: { ...codex, reason: off } },
    { code: 'combo_not_allowed', message: `지휘자(claude): ${unread}`, combo: { ai: 'claude', model: 'off-list', effort: 'high', reason: unread } },
    { code: 'combo_not_allowed', message: `지휘자(codex): ${off}`, combo: { ai: 'codex', model: '', effort: '', reason: off } },
  ]);
  assert.deepEqual(fallback.def.nodes[0].roles?.[0], claude);
});

test('a model outside the list is named with its step once and carries the combination', () => {
  const models = {
    has: (_ai: string, model: string) => model === 'gpt-6.3-astra',
    view: () => ({ list: [], readAt: 1 }),
  };
  const withList = new FlowPolicy({ combos: [claude, codex] }, { models });
  const gone = { ai: 'codex', model: 'gpt-6.1-astra', effort: 'high' } as const;
  const listed = { ...gone, model: 'gpt-6.3-astra' };
  const def = savedDefinition();
  const step = { kind: 'implement', label: '계획 쓰기', x: 0, y: 0 } as const;
  def.nodes = [
    { ...step, id: 'first', roles: [gone, listed, gone], implement: { mode: 'sequential', taskReview: { reviewers: [[gone]], maxRework: 2 } } },
    { ...step, id: 'second', roles: [gone] },
    { ...step, id: 'third', label: ' ', roles: [gone] },
  ];
  def.edges = [{ from: 'first', to: 'second', kind: 'next' }, { from: 'second', to: 'third', kind: 'next' }];
  const reason = '이 PC의 모델 목록에 없는 모델: gpt-6.1-astra high';
  const result = checkRunnable(def, withList);
  assert.deepEqual(result.ok ? [] : result.issues, [
    { code: 'combo_not_allowed', nodeId: 'first', message: `단계 "계획 쓰기"(codex): ${reason}`, combo: { ...gone, reason } },
    { code: 'combo_not_allowed', nodeId: 'second', message: `단계 "계획 쓰기"(codex): ${reason}`, combo: { ...gone, reason } },
    { code: 'combo_not_allowed', nodeId: 'third', message: `단계 "third"(codex): ${reason}`, combo: { ...gone, reason } },
  ]);
  def.nodes = [{ ...step, id: 'only', roles: [listed] }];
  def.edges = [];
  assert.equal(checkRunnable(def, withList).ok, true);
});

test('an AI without a combination is reported as off', () => {
  for (const [ai, on, reason] of [
    ['gemini', codex, aiOffReason('gemini')],
    ['claude', codex, 'Claude 조합이 없음(config.json의 flow.combos)'],
  ] as const) {
    const def = savedDefinition();
    def.nodes[0] = { ...def.nodes[0], ai: undefined, roles: [{ ai }, { ai, model: 'some-model', effort: 'high' }] };
    const result = checkRunnable(def, new FlowPolicy({ combos: [on] }));
    assert.deepEqual(result.ok ? [] : result.issues, [
      { code: 'combo_not_allowed', nodeId: 'design', message: `단계 "Design"(${ai}): ${reason}`, combo: { ai, model: '', effort: '', reason } },
    ]);
  }
});

test('a saved entry whose reviewEach extras make a bad taskReview is skipped and the others still load', (t) => {
  const file = definitionsFile(t);
  const saved = savedDefinition();
  const broken = ([{ recheck: 'x' }, { fixRounds: 5 }, { fixRounds: [{ upTo: 2, by: 'nope' }] }] as const).map((extra, i) => ({
    ...saved, id: `broken-${i}`,
    nodes: [{ ...saved.nodes[0], kind: 'implement', ai: 'codex', implement: { mode: 'sequential', reviewEach: { ai: 'codex', ...extra } } }],
  }));
  fs.writeFileSync(file, JSON.stringify([...broken, saved]));
  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(defs.map(({ id }) => id), [saved.id]);
  assert.deepEqual(errors, broken.map(({ id }) => `Definition "${id}" has invalid fields.`));
  const catalog = new FlowCatalog({ policy: () => policy, file });
  assert.deepEqual(catalog.list().map(({ id }) => id), [...presetIds, saved.id]);
});

test('every reviewer is checked', () => {
  const flow = (more: Array<Array<{ ai: 'codex'; model: string; effort: string }>>): FlowDefinition => ({
    id: 'reviewed', name: 'Reviewed', preset: false,
    nodes: [
      { id: 'design', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude' },
      { id: 'review', kind: 'review', label: 'Review', x: 240, y: 0, ai: 'codex', review: { more } },
    ],
    edges: [{ from: 'design', to: 'review', kind: 'next' }],
  });
  const reviewer = [{ ...codex, ai: 'codex' as const }];
  const codesOf = (def: FlowDefinition) => {
    const result = checkRunnable(def, policy);
    return result.ok ? [] : result.issues.map(({ code }) => code);
  };
  assert.deepEqual(codesOf(flow([reviewer, reviewer, reviewer])), []);
  assert.deepEqual(codesOf(flow([reviewer, reviewer, reviewer, reviewer])), ['bad_value']);
  assert.deepEqual(codesOf(flow([[]])), ['bad_value']);

  const result = checkRunnable(flow([reviewer, [{ ...reviewer[0], model: 'gone' }]]), policy);
  assert.ok(!result.ok);
  assert.deepEqual(result.issues.map(({ code, nodeId, combo }) => [code, nodeId, combo?.model]), [['combo_not_allowed', 'review', 'gone']]);
});

test('the built-in routines have their new names under the old ids', () => {
  assert.deepEqual(PRESETS.map(({ id, name }) => [id, name]),
    [['design-then-implement', '설계 후 바로 구현'], ['sdd', 'SDD'], ['flow', '오케스트레이션']]);
});
