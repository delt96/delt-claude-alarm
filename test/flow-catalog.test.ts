import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowCatalog, loadDefinitions, resolveDefinition } from '../src/flow/catalog.js';
import { FlowPolicy } from '../src/flow/policy.js';
import { PRESETS } from '../src/flow/presets.js';
import type { FlowDefinition } from '../src/flow/types.js';

const claude = { ai: 'claude', model: 'claude-opus-4-6', effort: 'high' };
const codex = { ai: 'codex', model: 'gpt-5.4', effort: 'medium' };
const policy = new FlowPolicy({ combos: [claude, codex] });
const presetIds = ['design-then-implement', 'sdd'];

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

test('reports missing Codex combinations and resolves against the current policy on every call', (t) => {
  let current = new FlowPolicy({ combos: [claude] });
  const catalog = new FlowCatalog({ policy: () => current, file: definitionsFile(t) });

  const flows = catalog.list();
  assert.deepEqual(flows.map(({ id }) => id), presetIds);
  for (const { id, available, reasons } of flows) {
    assert.equal(available, false);
    assert.ok(reasons.some((reason) => reason.includes('codex')), reasons.join('\n'));
    assert.deepEqual(catalog.resolve(id), { ok: false, reasons });
  }
  current = policy;
  assert.equal(catalog.resolve('sdd').ok, true);
  assert.ok(catalog.list().every(({ available }) => available));
});

test('fills individual blank fields while preserving and validating explicit values', () => {
  const def = savedDefinition();
  const secondModel = 'claude-sonnet-4-6';
  const allowed = new FlowPolicy({ combos: [claude, { ...claude, model: secondModel }] });
  def.nodes[0].model = secondModel;
  def.nodes[0].effort = ' \u200B';
  const result = resolveDefinition(def, allowed);
  assert.equal(result.ok, true);
  assert.equal(result.def.nodes[0].model, secondModel);
  assert.equal(result.def.nodes[0].effort, claude.effort);
  assert.equal(def.nodes[0].effort, ' \u200B');

  def.nodes[0].model = 'unlisted-model';
  const rejected = resolveDefinition(def, allowed);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.reasons.some((reason) => reason.includes('unlisted-model')));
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
  const savedEntry = flows[2];
  assert.equal(savedEntry.preset, false);
  assert.equal(savedEntry.available, true);
  assert.deepEqual(catalog.resolve(saved.id), { ok: true, def: savedEntry.def });
  assert.equal(catalog.resolve('unknown-flow').ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), input);
});

test('uses only presets when the saved file is missing, malformed or not an array', (t) => {
  const file = definitionsFile(t);
  const catalog = new FlowCatalog({ policy: () => policy, file });
  assert.deepEqual(loadDefinitions(file), { defs: [], errors: [] });
  assert.deepEqual(catalog.list().map(({ id }) => id), presetIds);

  for (const input of ['{broken', '{}']) {
    fs.writeFileSync(file, input);
    const { defs, errors } = loadDefinitions(file);
    assert.deepEqual(defs, []);
    assert.equal(errors.length, 1);
    assert.deepEqual(catalog.list().map(({ id }) => id), presetIds);
    assert.equal(fs.readFileSync(file, 'utf8'), input);
  }
});
