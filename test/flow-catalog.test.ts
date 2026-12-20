import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowCatalog, isStoredNode, loadDefinitions, resolveDefinition } from '../src/flow/catalog.js';
import { FlowPolicy } from '../src/flow/policy.js';
import { PRESETS } from '../src/flow/presets.js';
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
    for (const { ai, model, effort } of def.nodes.filter((node) => node.ai)) {
      assert.deepEqual({ ai, model, effort }, ai === 'claude' ? claude : codex);
    }
  }
  const reviewEach = flows[1].def.nodes.find(({ kind }) => kind === 'implement')?.implement?.reviewEach;
  assert.deepEqual(reviewEach, { ...codex, maxRework: 2 });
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
  assert.deepEqual(implement, { mode: 'parallel', maxParallel: 3, reviewEach: { ...codex, maxRework: 2 } });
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
  const claudeNodes = sdd.def.nodes.filter((node) => node.ai === 'claude');
  assert.ok(claudeNodes.length > 0);
  assert.ok(claudeNodes.every((node) => node.model && node.effort), 'a node the policy can fill keeps its defaults when another node cannot be filled');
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
  assert.equal(result.def.nodes[0].model, sonnet.model);
  assert.equal(result.def.nodes[0].effort, sonnet.effort);
  assert.equal(def.nodes[0].effort, ' \u200B');
});

test('fills a blank model from the first allowed combination matching the effort', () => {
  const def = savedDefinition();
  def.nodes[0].effort = sonnet.effort;
  const result = resolveDefinition(def, claudeModels);
  assert.equal(result.ok, true);
  assert.equal(result.def.nodes[0].model, sonnet.model);
  assert.equal(result.def.nodes[0].effort, sonnet.effort);
});

test('fills reviewEach defaults from the combination matching the reviewer model', () => {
  const def = savedDefinition();
  def.nodes[0] = {
    ...def.nodes[0], kind: 'implement',
    implement: { mode: 'sequential', reviewEach: { ai: 'claude', model: sonnet.model } },
  };
  const result = resolveDefinition(def, claudeModels);
  assert.equal(result.ok, true);
  assert.deepEqual(result.def.nodes[0].implement?.reviewEach, { ...sonnet, maxRework: 2 });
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
  assert.deepEqual(defs, [saved]);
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
  assert.deepEqual(defs, [saved]);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((error) => error.includes('broken-flow')));
  assert.ok(errors.some((error) => error.includes('sdd') && error.includes('preset id')));

  const catalog = new FlowCatalog({ policy: () => policy, file });
  assert.deepEqual(catalog.list().map(({ id }) => id), [...presetIds, saved.id]);
  assert.deepEqual(catalog.problems(), errors);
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
