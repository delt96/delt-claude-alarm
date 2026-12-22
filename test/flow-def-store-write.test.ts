import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadDefinitions } from '../src/flow/catalog.js';
import {
  deleteDefinition, DUPLICATE_ID_MESSAGE, FILE_BUSY_MESSAGE, hashBytes, InvalidDefinitionError, NO_FILE_HASH, NOT_ARRAY_MESSAGE, readRaw,
  prepareEntry, saveDefinition, type SaveInput,
} from '../src/flow/def-store.js';
import { FlowError } from '../src/flow/errors.js';
import { FlowPolicy } from '../src/flow/policy.js';

const policy = new FlowPolicy({
  combos: [
    { ai: 'claude', model: 'claude-opus-4-6', effort: 'high' },
    { ai: 'codex', model: 'gpt-5.4', effort: 'medium' },
  ],
});

function tempFile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-def-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'flows', 'definitions.json');
}

function writeFile(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return hashBytes(Buffer.from(text, 'utf8'));
}

function leftovers(file: string): string[] {
  return fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock'));
}

function flow(name = 'Mine'): Omit<SaveInput, 'baseHash'> {
  return {
    name,
    nodes: [
      { id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0, ai: 'codex' },
      { id: 'review', kind: 'review', label: 'Review', x: 240, y: 0, ai: 'codex' },
      { id: 'report', kind: 'report', label: 'Report', x: 480, y: 0 },
    ],
    edges: [
      { from: 'implement', to: 'review', kind: 'next' },
      { from: 'review', to: 'report', kind: 'next' },
      { from: 'review', to: 'implement', kind: 'reject' },
    ],
  };
}

const userEntry = (id: string, name = 'Old') => ({
  id, name,
  nodes: [{ id: 'design', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude' }],
  edges: [],
});

const brokenBefore = '{ "id": "broken-a",   "name": 1e400, "odd":  [1,2 , "x\\"]"] }';
const brokenAfter = '"just a string ]"';

function fileWithBroken(entry: object): string {
  return `[\n  ${brokenBefore},\n  ${JSON.stringify(entry)},\n    ${brokenAfter}\n]\n`;
}

function assertFlowError(code: FlowError['code'], message?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof FlowError, String(error));
    assert.equal(error.code, code);
    if (message !== undefined) assert.equal(error.message, message);
    return true;
  };
}

function assertDuplicateName(error: unknown): boolean {
  assert.ok(error instanceof InvalidDefinitionError, String(error));
  assert.deepEqual(error.errors, [{ code: 'duplicate_name', message: 'Another flow has this name.' }]);
  return true;
}

test('the first save creates the folder and file and stores only the input values', (t) => {
  const file = tempFile(t);
  const result = saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH }, { policy });
  assert.match(result.id, /^flow-[a-z0-9]{8}$/);
  assert.equal(result.hash, hashBytes(fs.readFileSync(file)));
  assert.deepEqual(result.warnings, {});
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, result.id);
  assert.equal(stored[0].preset, undefined);
  for (const node of stored[0].nodes) {
    for (const role of node.roles ?? []) assert.deepEqual(Object.keys(role), ['ai']);
  }
  assert.deepEqual(stored[0].nodes[1].review, { reworkTo: 'implement' });
  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(errors, []);
  assert.deepEqual(defs.map(({ id }) => id), [result.id]);
  assert.deepEqual(leftovers(file), []);
});

test('a step keeps its phase through a save and a reload', (t) => {
  const file = tempFile(t);
  const input = flow();
  const nodes = input.nodes as Array<Record<string, unknown>>;
  nodes[0].phase = '설계';
  nodes[1].phase = '  ';
  saveDefinition(file, { ...input, baseHash: NO_FILE_HASH });

  const [stored] = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.nodes[0].phase, '설계');
  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(errors, []);
  assert.equal(defs[0].nodes[0].phase, '설계');
  assert.equal(Object.hasOwn(stored.nodes[1], 'phase'), false);
  assert.equal(Object.hasOwn(defs[0].nodes[1], 'phase'), false);
});

test('a flow without phases is written without them', (t) => {
  const file = tempFile(t);
  saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH });
  assert.equal(fs.readFileSync(file, 'utf8').includes('"phase"'), false);
});

test('a new flow cannot take a used name', async (t) => {
  for (const name of [' mine ', 'SDD', '\u00A0\u3000\u200BMiNe\u200B\u3000\u00A0', '\u2060école\u2060']) {
    await t.test(JSON.stringify(name), (caseTest) => {
      const file = tempFile(caseTest);
      const hash = writeFile(file, JSON.stringify([userEntry('mine', 'Mine'), userEntry('school', 'École')]));
      const bytes = fs.readFileSync(file);
      assert.throws(() => saveDefinition(file, { ...flow(name), baseHash: hash }), assertDuplicateName);
      assert.deepEqual(fs.readFileSync(file), bytes);
    });
  }
});

test('a flow keeps a name that was already doubled, but cannot move to one', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, JSON.stringify([
    userEntry('first', 'Mine'), userEntry('second', 'Mine'), userEntry('third', 'Other'),
  ]));
  const kept = saveDefinition(file, { ...flow('Mine'), id: 'first', baseHash: hash });
  const name = '\u00A0\u3000\u200BmINE\u2060';
  const restyled = saveDefinition(file, { ...flow(name), id: 'first', baseHash: kept.hash });
  assert.deepEqual(loadDefinitions(file).defs.map(({ name }) => name), [name, 'Mine', 'Other']);
  const bytes = fs.readFileSync(file);

  assert.throws(() => saveDefinition(file, { ...flow('Mine'), id: 'third', baseHash: restyled.hash }), assertDuplicateName);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('a new flow may take a name held only by entries the catalog skips', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, JSON.stringify([
    userEntry('first', 'Old'), userEntry('first', 'Mine'), { ...userEntry('broken', 'Mine'), edges: null },
  ]));
  const created = saveDefinition(file, { ...flow('Mine'), baseHash: hash });
  assert.deepEqual(loadDefinitions(file).defs.map(({ id, name }) => [id, name]), [['first', 'Old'], [created.id, 'Mine']]);
});

test('saving with a stale hash is a conflict and leaves the file unchanged', (t) => {
  const file = tempFile(t);
  const text = JSON.stringify([userEntry('mine')]);
  writeFile(file, text);
  assert.throws(() => saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH }, { policy }), assertFlowError('conflict'));
  assert.throws(() => saveDefinition(file, { ...flow(), id: 'mine', baseHash: 'f'.repeat(64) }, { policy }), assertFlowError('conflict'));
  assert.throws(() => deleteDefinition(file, 'mine', 'stale'), assertFlowError('conflict'));
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('a file that is not a JSON array refuses saves and deletes even with its own hash', (t) => {
  const file = tempFile(t);
  for (const text of ['{"id":"mine"}', '[{"id":"mine"},', '']) {
    const hash = writeFile(file, text);
    assert.throws(() => saveDefinition(file, { ...flow(), baseHash: hash }, { policy }), assertFlowError('conflict', NOT_ARRAY_MESSAGE));
    assert.throws(() => deleteDefinition(file, 'mine', hash), assertFlowError('conflict', NOT_ARRAY_MESSAGE));
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('an unreadable definitions path is a conflict with the same not-an-array message', (t) => {
  const file = tempFile(t);
  fs.mkdirSync(file, { recursive: true });
  const { hash } = readRaw(file);
  assert.throws(() => saveDefinition(file, { ...flow(), baseHash: hash }, { policy }), assertFlowError('conflict', NOT_ARRAY_MESSAGE));
  assert.throws(() => deleteDefinition(file, 'mine', hash), assertFlowError('conflict', NOT_ARRAY_MESSAGE));
});

for (const code of ['EPERM', 'EBUSY']) {
  test(`a rename failing with ${code} is a busy conflict, removes the temp file and keeps the original bytes`, (t) => {
    const file = tempFile(t);
    const text = fileWithBroken(userEntry('mine'));
    const hash = writeFile(file, text);
    let renamed = 0;
    const rename = () => {
      renamed++;
      throw Object.assign(new Error(code), { code });
    };
    assert.throws(() => saveDefinition(file, { ...flow(), id: 'mine', baseHash: hash }, { rename }),
      assertFlowError('conflict', FILE_BUSY_MESSAGE));
    assert.throws(() => deleteDefinition(file, 'mine', hash, { rename }), assertFlowError('conflict', FILE_BUSY_MESSAGE));
    assert.equal(renamed, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(leftovers(file), []);
  });
}

test('a temp file write failing with EPERM is rethrown as is, not turned into a busy conflict', (t) => {
  const file = tempFile(t);
  const text = JSON.stringify([userEntry('mine')]);
  const hash = writeFile(file, text);
  const failure = Object.assign(new Error('denied'), { code: 'EPERM' });
  const write = t.mock.method(fs, 'writeFileSync', () => { throw failure; });
  let renamed = 0;
  const rename = () => { renamed++; };
  assert.throws(() => saveDefinition(file, { ...flow(), id: 'mine', baseHash: hash }, { rename }), (error: unknown) => error === failure);
  assert.throws(() => deleteDefinition(file, 'mine', hash, { rename }), (error: unknown) => error === failure);
  write.mock.restore();
  assert.equal(renamed, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.deepEqual(leftovers(file), []);
});

test('any other rename failure is rethrown as is and still removes the temp file', (t) => {
  const file = tempFile(t);
  const failure = Object.assign(new Error('disk gone'), { code: 'EIO' });
  assert.throws(() => saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH }, { rename: () => { throw failure; } }),
    (error: unknown) => error === failure);
  assert.deepEqual(leftovers(file), []);
  assert.equal(fs.existsSync(file), false);
});

test('preset ids are forbidden for overwrite and delete', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, '[]');
  for (const id of ['sdd', 'design-then-implement']) {
    assert.throws(() => saveDefinition(file, { ...flow(), id, baseHash: hash }, { policy }), assertFlowError('forbidden'));
    assert.throws(() => deleteDefinition(file, id, hash), assertFlowError('forbidden'));
  }
  assert.throws(() => deleteDefinition(file, 'sdd', 'stale-hash'), assertFlowError('forbidden'));
});

test('a user flow whose id differs from a preset only in case can be changed and deleted', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, JSON.stringify([userEntry('SDD')]));
  assert.deepEqual(loadDefinitions(file).defs.map(({ id }) => id), ['SDD']);
  assert.throws(() => saveDefinition(file, { ...flow('Renamed'), id: 'sdd', baseHash: hash }, { policy }), assertFlowError('forbidden'));
  assert.throws(() => deleteDefinition(file, 'sdd', hash), assertFlowError('forbidden'));

  const saved = saveDefinition(file, { ...flow('Renamed'), id: 'SDD', baseHash: hash }, { policy });
  assert.deepEqual(loadDefinitions(file).defs.map(({ id, name }) => [id, name]), [['SDD', 'Renamed']]);
  deleteDefinition(file, 'SDD', saved.hash);
  assert.deepEqual(loadDefinitions(file).defs, []);
});

test('an id missing from the file is not found for overwrite and delete', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, JSON.stringify([userEntry('mine')]));
  assert.throws(() => saveDefinition(file, { ...flow(), id: 'other', baseHash: hash }, { policy }), assertFlowError('not_found'));
  assert.throws(() => deleteDefinition(file, 'other', hash), assertFlowError('not_found'));
  assert.throws(() => deleteDefinition(file, 'MINE', hash), assertFlowError('not_found'));
  assert.throws(() => deleteDefinition(path.join(path.dirname(file), 'none.json'), 'mine', NO_FILE_HASH), assertFlowError('not_found'));
});

test('overwriting replaces only that entry and keeps broken entries before and after byte for byte', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, fileWithBroken(userEntry('mine')));
  const result = saveDefinition(file, { ...flow('New name'), id: 'mine', baseHash: hash }, { policy });
  assert.equal(result.id, 'mine');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.startsWith(`[\n  ${brokenBefore},\n  {`), text);
  assert.ok(text.endsWith(`},\n    ${brokenAfter}\n]\n`), text);
  assert.equal(result.hash, hashBytes(Buffer.from(text, 'utf8')));
  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(defs.map(({ id, name }) => [id, name]), [['mine', 'New name']]);
  assert.equal(errors.length, 2);
  assert.deepEqual(leftovers(file), []);
});

test('a new flow is appended after the last entry and keeps the earlier bytes', (t) => {
  const file = tempFile(t);
  const original = fileWithBroken(userEntry('mine'));
  const hash = writeFile(file, original);
  const result = saveDefinition(file, { ...flow(), baseHash: hash }, { policy });
  const text = fs.readFileSync(file, 'utf8');
  const lastItemEnd = original.lastIndexOf(brokenAfter) + brokenAfter.length;
  assert.ok(text.startsWith(original.slice(0, lastItemEnd) + ',\n    {'), text);
  assert.ok(text.endsWith('}\n]\n'));
  assert.deepEqual(loadDefinitions(file).defs.map(({ id }) => id), ['mine', result.id]);
  assert.notEqual(result.id.toLowerCase(), 'mine');
});

test('a BOM and an empty array are kept as they are when appending', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, '\ufeff[ ]');
  saveDefinition(file, { ...flow(), baseHash: hash }, { policy });
  const bytes = fs.readFileSync(file);
  assert.deepEqual([...bytes.subarray(0, 4)], [0xef, 0xbb, 0xbf, 0x5b]);
  assert.equal(loadDefinitions(file).defs.length, 1);
});

test('deleting removes only that entry, keeps broken entries byte for byte and drops it from loadDefinitions', (t) => {
  const file = tempFile(t);
  const other = userEntry('other', 'Other');
  const original = `[\n  ${brokenBefore},\n  ${JSON.stringify(userEntry('mine'))},\n  ${JSON.stringify(other)},\n    ${brokenAfter}\n]\n`;
  const hash = writeFile(file, original);
  const result = deleteDefinition(file, 'mine', hash);
  assert.equal(result.id, 'mine');
  assert.deepEqual(result.warnings, {});
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text, `[\n  ${brokenBefore},\n  ${JSON.stringify(other)},\n    ${brokenAfter}\n]\n`);
  assert.equal(result.hash, hashBytes(Buffer.from(text, 'utf8')));
  assert.deepEqual(loadDefinitions(file).defs.map(({ id }) => id), ['other']);
  assert.deepEqual(leftovers(file), []);
});

test('deleting the last or the only entry leaves a valid array', (t) => {
  const file = tempFile(t);
  let hash = writeFile(file, `[\n  ${brokenBefore},\n  ${JSON.stringify(userEntry('mine'))}\n]\n`);
  hash = deleteDefinition(file, 'mine', hash).hash;
  assert.equal(fs.readFileSync(file, 'utf8'), `[\n  ${brokenBefore}\n]\n`);
  hash = writeFile(file, `[\n  ${JSON.stringify(userEntry('mine'))}\n]\n`);
  deleteDefinition(file, 'mine', hash);
  assert.equal(fs.readFileSync(file, 'utf8'), '[]\n');
});

test('an invalid definition throws the structured errors and writes nothing', (t) => {
  const file = tempFile(t);
  const input = flow();
  input.edges = (input.edges as Array<{ kind: string }>).filter(({ kind }) => kind !== 'reject');
  assert.throws(() => saveDefinition(file, { ...input, baseHash: NO_FILE_HASH }, { policy }), (error: unknown) => {
    assert.ok(error instanceof InvalidDefinitionError);
    assert.ok(error.errors.some(({ code, nodeId }) => code === 'missing_field' && nodeId === 'review'));
    return true;
  });
  assert.equal(fs.existsSync(file), false);
});

test('a combo outside the policy is saved and comes back as a node warning', (t) => {
  const file = tempFile(t);
  const input = flow();
  (input.nodes as Array<Record<string, unknown>>)[0].model = 'not-allowed';
  const result = saveDefinition(file, { ...input, baseHash: NO_FILE_HASH }, { policy });
  assert.ok(result.warnings.implement?.some(({ code }) => code === 'combo_not_allowed'));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].nodes[0].roles[0].model, 'not-allowed');
});

test('save and delete work with only the file and input, and without a policy warnings stay empty', (t) => {
  const file = tempFile(t);
  const input = flow();
  (input.nodes as Array<Record<string, unknown>>)[0].model = 'not-allowed';
  const saved = saveDefinition(file, { ...input, baseHash: NO_FILE_HASH });
  assert.deepEqual(saved.warnings, {});
  const deleted = deleteDefinition(file, saved.id, saved.hash);
  assert.deepEqual(Object.keys(deleted).sort(), ['hash', 'id', 'warnings']);
  assert.deepEqual(loadDefinitions(file).defs, []);
});

test('a broken entry with the same id earlier in the file is left alone; only the loaded entry is saved or deleted', (t) => {
  const file = tempFile(t);
  const broken = '{"id":"mine","name":5,"nodes":[],"edges":[]}';
  const valid = JSON.stringify(userEntry('mine', 'Valid'));
  const hash = writeFile(file, `[\n  ${broken},\n  ${valid}\n]\n`);
  assert.deepEqual(loadDefinitions(file).defs.map(({ name }) => name), ['Valid']);

  const saved = saveDefinition(file, { ...flow('Edited'), id: 'mine', baseHash: hash }, { policy });
  let text = fs.readFileSync(file, 'utf8');
  assert.ok(text.startsWith(`[\n  ${broken},\n  {`), text);
  assert.deepEqual(loadDefinitions(file).defs.map(({ name }) => name), ['Edited']);

  deleteDefinition(file, 'mine', saved.hash);
  text = fs.readFileSync(file, 'utf8');
  assert.equal(text, `[\n  ${broken}\n]\n`);
  assert.deepEqual(loadDefinitions(file).defs, []);
});

test('an id held only by broken entries is not found and the file stays unchanged', (t) => {
  const file = tempFile(t);
  const text = '[{"id":"mine","name":5,"nodes":[],"edges":[]}]';
  const hash = writeFile(file, text);
  assert.throws(() => saveDefinition(file, { ...flow(), id: 'mine', baseHash: hash }, { policy }), assertFlowError('not_found'));
  assert.throws(() => deleteDefinition(file, 'mine', hash), assertFlowError('not_found'));
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('a save and a delete leave no lock or temp file behind', (t) => {
  const file = tempFile(t);
  const saved = saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH });
  deleteDefinition(file, saved.id, saved.hash);
  assert.deepEqual(leftovers(file), []);
});

test('a change written to the file while the temp file is written is kept and the save or delete is a conflict', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, JSON.stringify([userEntry('mine')]));
  const outside = JSON.stringify([userEntry('mine'), userEntry('added-by-editor', 'Editor')]);
  const editorSaves = () => fs.writeFileSync(file, outside);
  assert.throws(() => saveDefinition(file, { ...flow('Hub'), id: 'mine', baseHash: hash }, { afterTempWrite: editorSaves }),
    assertFlowError('conflict'));
  assert.equal(fs.readFileSync(file, 'utf8'), outside);
  assert.deepEqual(leftovers(file), []);

  const outsideHash = hashBytes(Buffer.from(outside, 'utf8'));
  const again = JSON.stringify([userEntry('mine', 'Again')]);
  assert.throws(() => deleteDefinition(file, 'mine', outsideHash, { afterTempWrite: () => fs.writeFileSync(file, again) }),
    assertFlowError('conflict'));
  assert.equal(fs.readFileSync(file, 'utf8'), again);
  assert.deepEqual(leftovers(file), []);

  const fresh = tempFile(t);
  const created = saveDefinition(fresh, { ...flow('New'), baseHash: NO_FILE_HASH }, { afterTempWrite: () => {} });
  assert.deepEqual(loadDefinitions(fresh).defs.map(({ id }) => id), [created.id]);
  const late = tempFile(t);
  const lateText = JSON.stringify([userEntry('made-by-editor')]);
  assert.throws(() => saveDefinition(late, { ...flow('New'), baseHash: NO_FILE_HASH }, { afterTempWrite: () => writeFile(late, lateText) }),
    assertFlowError('conflict'));
  assert.equal(fs.readFileSync(late, 'utf8'), lateText);
});

test('deleting an id that a later valid entry also uses is a conflict and leaves the file unchanged', (t) => {
  const file = tempFile(t);
  const text = `[\n  ${JSON.stringify(userEntry('mine', 'First'))},\n  ${JSON.stringify(userEntry('mine', 'Second'))}\n]\n`;
  const hash = writeFile(file, text);
  assert.deepEqual(loadDefinitions(file).defs.map(({ name }) => name), ['First']);
  assert.throws(() => deleteDefinition(file, 'mine', hash), assertFlowError('conflict', DUPLICATE_ID_MESSAGE));
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.deepEqual(leftovers(file), []);
});

test('a legacy node is saved in the new shape and a conductor is kept', (t) => {
  const file = tempFile(t);
  const input = flow();
  (input.nodes as Array<Record<string, unknown>>)[0].implement = { mode: 'sequential', reviewEach: { ai: 'claude', model: '', maxRework: 1 } };
  const conductor = { roles: [{ ai: 'claude', model: '', effort: '' }] };
  saveDefinition(file, { ...input, conductor, baseHash: NO_FILE_HASH }, { policy });
  const [entry] = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(entry), ['id', 'name', 'nodes', 'edges', 'conductor']);
  assert.deepEqual(entry.conductor, { roles: [{ ai: 'claude' }] });
  assert.deepEqual(entry.nodes[0], {
    id: 'implement', kind: 'implement', label: 'Implement', x: 0, y: 0, roles: [{ ai: 'codex' }],
    implement: { mode: 'sequential', taskReview: { reviewers: [[{ ai: 'claude' }]], maxRework: 1 } },
  });
  for (const node of entry.nodes) {
    assert.equal(Object.hasOwn(node, 'ai'), false);
    assert.equal(Object.hasOwn(node.implement ?? {}, 'reviewEach'), false);
  }
  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(errors, []);
  assert.deepEqual(defs[0].conductor, { roles: [{ ai: 'claude' }], autoProceed: true });
  saveDefinition(file, { ...flow('Without conductor'), baseHash: hashBytes(fs.readFileSync(file)) });
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8'))[1], 'conductor'), false);
});

test('saving the saved shape again gives the same entry', (t) => {
  const file = tempFile(t);
  const input = flow();
  (input.nodes as Array<Record<string, unknown>>)[0].implement = { mode: 'parallel', reviewEach: { ai: 'claude' } };
  saveDefinition(file, { ...input, conductor: { roles: [{ ai: 'claude' }], autoProceed: false }, baseHash: NO_FILE_HASH });
  const [entry] = JSON.parse(fs.readFileSync(file, 'utf8'));
  const again = prepareEntry(entry);
  assert.ok(again.ok, JSON.stringify(!again.ok && again.errors));
  assert.deepEqual(again.entry, entry);
});

test('a malformed conductor or mixed review keys are refused before writing', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, JSON.stringify([userEntry('mine')]));
  const mixed = flow();
  (mixed.nodes as Array<Record<string, unknown>>)[0].implement = {
    mode: 'sequential', reviewEach: { ai: 'codex' }, taskReview: { reviewers: [[{ ai: 'claude' }]] },
  };
  const cases: Array<[Omit<SaveInput, 'baseHash'>, { code: string; message: string; nodeId?: string }]> = [
    [{ ...flow(), conductor: { roles: 'x' } }, { code: 'bad_value', message: 'conductor has invalid fields.' }],
    [{ ...flow(), conductor: null }, { code: 'bad_value', message: 'conductor has invalid fields.' }],
    [{ ...flow(), conductor: { roles: [{ ai: 'claude' }], autoProceed: 'yes' } }, { code: 'bad_value', message: 'conductor has invalid fields.' }],
    [{ ...flow(), conductor: { roles: [] } }, { code: 'bad_value', message: 'conductor.roles must have 1 to 5 entries.' }],
    [mixed, { code: 'bad_value', nodeId: 'implement', message: 'implement.reviewEach cannot be used with taskReview.' }],
  ];
  for (const [input, error] of cases) {
    assert.throws(() => saveDefinition(file, { ...input, id: 'mine', baseHash: hash }, { policy }), (thrown: unknown) => {
      assert.ok(thrown instanceof InvalidDefinitionError, String(thrown));
      assert.deepEqual(thrown.errors, [error]);
      return true;
    });
    assert.equal(hashBytes(fs.readFileSync(file)), hash);
  }
});

test('extra reviewEach keys that would make a bad taskReview are refused before writing', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, JSON.stringify([userEntry('mine')]));
  for (const extra of [{ recheck: 'x' }, { fixRounds: 5 }, { fixRounds: [{ upTo: 2, by: 'nope' }] }]) {
    const input = flow();
    (input.nodes as Array<Record<string, unknown>>)[0].implement = { mode: 'sequential', reviewEach: { ai: 'codex', ...extra } };
    assert.throws(() => saveDefinition(file, { ...input, id: 'mine', baseHash: hash }, { policy }), (thrown: unknown) => {
      assert.ok(thrown instanceof InvalidDefinitionError, String(thrown));
      assert.deepEqual(thrown.errors.map(({ code, nodeId }) => [code, nodeId]), [['bad_value', 'implement']], JSON.stringify(extra));
      return true;
    });
    assert.equal(hashBytes(fs.readFileSync(file)), hash);
  }
});
