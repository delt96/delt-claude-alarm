import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isStoredEdge, isStoredNode, loadDefinitions } from '../src/flow/catalog.js';
import { deleteDefinition, NO_FILE_HASH, readEditable, readRaw, saveDefinition, unknownKeys } from '../src/flow/def-store.js';

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-def-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const goodEntry = {
  id: 'mine', name: 'Mine',
  nodes: [{ id: 'design', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude' }],
  edges: [],
};

test('a missing file reads as null entries with the fixed "none" hash and no problem', (t) => {
  const file = path.join(tempDir(t), 'definitions.json');
  assert.deepEqual(readRaw(file), { hash: NO_FILE_HASH, entries: null });
  assert.equal(NO_FILE_HASH, 'none');
});

test('broken JSON or a non-array reads as null entries with a problem and the byte hash', (t) => {
  const dir = tempDir(t);
  for (const text of ['{not json', '{"id":"mine"}', '']) {
    const file = path.join(dir, 'definitions.json');
    fs.writeFileSync(file, text);
    const raw = readRaw(file);
    assert.equal(raw.entries, null);
    assert.equal(typeof raw.problem, 'string');
    assert.equal(raw.hash, createHash('sha256').update(text).digest('hex'));
  }
});

test('invalid UTF-8 bytes read as null entries with the hash of the raw bytes', (t) => {
  const file = path.join(tempDir(t), 'definitions.json');
  const bytes = Buffer.from([0x5b, 0x22, 0xff, 0x22, 0x5d]);
  fs.writeFileSync(file, bytes);
  const raw = readRaw(file);
  assert.equal(raw.entries, null);
  assert.equal(typeof raw.problem, 'string');
  assert.equal(raw.hash, createHash('sha256').update(bytes).digest('hex'));
});

test('an unreadable path reports a problem with a marker hash that is neither "none" nor a sha256', (t) => {
  const dir = tempDir(t);
  const raw = readRaw(dir);
  assert.equal(raw.entries, null);
  assert.equal(typeof raw.problem, 'string');
  assert.notEqual(raw.hash, NO_FILE_HASH);
  assert.match(raw.hash, /^unreadable:/);
  assert.doesNotMatch(raw.hash, /^[0-9a-f]{64}$/);
});

test('a single BOM is accepted but a doubled BOM reads as broken, as loadDefinitions does', (t) => {
  const file = path.join(tempDir(t), 'definitions.json');
  fs.writeFileSync(file, '\ufeff[]');
  assert.deepEqual(readRaw(file).entries, []);
  fs.writeFileSync(file, '\ufeff\ufeff[]');
  const raw = readRaw(file);
  assert.equal(raw.entries, null);
  assert.equal(typeof raw.problem, 'string');
  assert.equal(loadDefinitions(file).errors.length, 1);
});

test('an array mixing broken and valid entries comes back exactly as stored', (t) => {
  const file = path.join(tempDir(t), 'definitions.json');
  const entries = [
    'just a string', { id: 'BAD ID!', name: 3 }, goodEntry, null, { id: 'sdd', name: 'Uses a preset id', nodes: [], edges: [] },
  ];
  fs.writeFileSync(file, `\ufeff${JSON.stringify(entries, null, 2)}`);
  const raw = readRaw(file);
  assert.deepEqual(raw.entries, entries);
  assert.equal(raw.problem, undefined);
  assert.equal(raw.hash, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
});

test('the same bytes give the same hash and different bytes a different one', (t) => {
  const dir = tempDir(t);
  const a = path.join(dir, 'a.json');
  const b = path.join(dir, 'b.json');
  const text = JSON.stringify([goodEntry]);
  fs.writeFileSync(a, text);
  fs.writeFileSync(b, text);
  assert.equal(readRaw(a).hash, readRaw(b).hash);
  assert.match(readRaw(a).hash, /^[0-9a-f]{64}$/);
  fs.writeFileSync(b, `${text}\n`);
  assert.notEqual(readRaw(a).hash, readRaw(b).hash);
});

test('unknownKeys accepts every allowed key', () => {
  const node = {
    id: 'impl', kind: 'implement', label: 'Impl', x: 1, y: 2, ai: 'claude', model: 'm', effort: 'e', instruction: 'go',
    onFail: { mode: 'retry', times: 2 },
    write: { plan: true },
    implement: { mode: 'sequential', reviewEach: { ai: 'codex', model: 'm', effort: 'e', maxRework: 1 } },
    review: { reworkTo: 'impl', maxRework: 1 },
    approve: { reworkTo: 'impl' },
  };
  assert.deepEqual(unknownKeys(node), []);
});

test('unknownKeys finds unknown keys at the top level and at every nested level', () => {
  const node = {
    id: 'impl', kind: 'implement', label: 'Impl', x: 0, y: 0, preset: true, reworkTo: 'x',
    onFail: { mode: 'ask', extra: 1 },
    write: { plan: false, draft: true },
    implement: { mode: 'sequential', parallel: true, reviewEach: { ai: 'codex', times: 3 } },
    review: { reworkTo: 'impl', note: '' },
    approve: { reworkTo: 'impl', ai: 'claude' },
  };
  assert.deepEqual(unknownKeys(node).sort(), [
    'approve.ai', 'implement.parallel', 'implement.reviewEach.times', 'onFail.extra',
    'preset', 'review.note', 'reworkTo', 'write.draft',
  ]);
});

test('unknownKeys ignores non-object values and does not descend into leaf keys', () => {
  assert.deepEqual(unknownKeys(null), []);
  assert.deepEqual(unknownKeys('node'), []);
  assert.deepEqual(unknownKeys({ label: { nested: 1 }, onFail: 'ask' }), []);
});

test('isStoredNode and isStoredEdge are exported with their existing shape checks', () => {
  assert.equal(isStoredNode(goodEntry.nodes[0]), true);
  assert.equal(isStoredNode({ ...goodEntry.nodes[0], kind: 'deploy' }), false);
  assert.equal(isStoredNode({ ...goodEntry.nodes[0], x: Number.NaN }), false);
  assert.equal(isStoredEdge({ from: 'a', to: 'b', kind: 'next' }), true);
  assert.equal(isStoredEdge({ from: 'a', to: 'b', kind: 'loop' }), false);
});

test('readEditable lists what loadDefinitions accepts, invalid UTF-8 bytes included, while a save still refuses that file', (t) => {
  const file = path.join(tempDir(t), 'definitions.json');
  const entry = JSON.stringify(goodEntry);
  const [before, after] = entry.split('Mine');
  const bytes = Buffer.concat([Buffer.from(`[${before}Mi`), Buffer.from([0xff]), Buffer.from(`ne${after}]`)]);
  fs.writeFileSync(file, bytes);
  const loaded = loadDefinitions(file);
  assert.deepEqual(loaded.defs.map(({ id }) => id), ['mine']);
  const editable = readEditable(file);
  assert.equal(editable.hash, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(editable.defs.map((def) => (def as { id: string }).id), ['mine']);
  assert.equal((editable.defs[0] as { name: string }).name, 'Mi\ufffdne');
  assert.deepEqual(editable.problems, loaded.errors);
  assert.throws(() => saveDefinition(file, { id: 'mine', name: 'x', nodes: goodEntry.nodes, edges: [], baseHash: editable.hash }),
    { code: 'conflict' });
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('readEditable matches loadDefinitions for missing, non-array, unreadable and mixed files', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'definitions.json');
  assert.deepEqual(readEditable(file), { hash: NO_FILE_HASH, defs: [], problems: [] });
  fs.writeFileSync(file, '{"id":"mine"}');
  assert.deepEqual(readEditable(file).problems, loadDefinitions(file).errors);
  assert.deepEqual(readEditable(dir).problems, loadDefinitions(dir).errors);
  assert.match(readEditable(dir).hash, /^unreadable:/);
  const entries = ['just a string', goodEntry, { ...goodEntry, name: 'Duplicate' }];
  fs.writeFileSync(file, JSON.stringify(entries));
  const editable = readEditable(file);
  assert.deepEqual(editable.defs, [goodEntry]);
  assert.deepEqual(editable.problems, loadDefinitions(file).errors);
});

test('an entry holding a number JSON cannot write back is listed with a problem, refuses an overwrite and can still be deleted', (t) => {
  const file = path.join(tempDir(t), 'definitions.json');
  const lossy = JSON.stringify({ ...goodEntry, nodes: [{ ...goodEntry.nodes[0], onFail: { mode: 'ask', times: 7 } }] })
    .replace('"times":7', '"times":1e400');
  const other = JSON.stringify({ ...goodEntry, id: 'other' });
  const text = `[\n  ${lossy},\n  ${other}\n]\n`;
  fs.writeFileSync(file, text);
  assert.deepEqual(loadDefinitions(file).defs.map(({ id }) => id), ['mine', 'other']);

  const listed = readEditable(file);
  assert.deepEqual(listed.defs.map((def) => (def as { id: string }).id), ['mine', 'other']);
  assert.equal(listed.problems.length, 1);
  assert.match(listed.problems[0], /"mine".*1e400/);

  const sentBack = JSON.parse(JSON.stringify(listed.defs[0])) as { name: string; nodes: unknown; edges: unknown };
  assert.equal((sentBack.nodes as Array<{ onFail: { times: unknown } }>)[0].onFail.times, null);
  assert.throws(() => saveDefinition(file, { id: 'mine', ...sentBack, baseHash: listed.hash }), { code: 'conflict' });
  assert.equal(fs.readFileSync(file, 'utf8'), text);

  const saved = saveDefinition(file, { id: 'other', name: 'Other', nodes: goodEntry.nodes, edges: [], baseHash: listed.hash });
  assert.ok(fs.readFileSync(file, 'utf8').includes(lossy), 'saving another entry keeps the stored text');
  deleteDefinition(file, 'mine', saved.hash);
  assert.deepEqual(loadDefinitions(file).defs.map(({ id }) => id), ['other']);
});
