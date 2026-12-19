import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadDefinitions } from '../src/flow/catalog.js';
import {
  deleteDefinition, DUPLICATE_ID_MESSAGE, FILE_BUSY_MESSAGE, hashBytes, InvalidDefinitionError, NO_FILE_HASH, NOT_ARRAY_MESSAGE, readRaw,
  saveDefinition, type SaveInput,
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
    assert.equal(node.model, undefined);
    assert.equal(node.effort, undefined);
  }
  assert.deepEqual(stored[0].nodes[1].review, { reworkTo: 'implement' });
  const { defs, errors } = loadDefinitions(file);
  assert.deepEqual(errors, []);
  assert.deepEqual(defs.map(({ id }) => id), [result.id]);
  assert.deepEqual(leftovers(file), []);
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

test('preset ids are forbidden for overwrite and delete, ignoring case', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, '[]');
  for (const id of ['sdd', 'SDD', 'design-then-implement']) {
    assert.throws(() => saveDefinition(file, { ...flow(), id, baseHash: hash }, { policy }), assertFlowError('forbidden'));
    assert.throws(() => deleteDefinition(file, id, hash), assertFlowError('forbidden'));
  }
  assert.throws(() => deleteDefinition(file, 'sdd', 'stale-hash'), assertFlowError('forbidden'));
});

test('a case variant of a preset id is forbidden even when the file holds it, and the file stays unchanged', (t) => {
  const file = tempFile(t);
  const text = JSON.stringify([userEntry('SDD'), userEntry('Design-Then-Implement')]);
  const hash = writeFile(file, text);
  for (const id of ['SDD', 'Design-Then-Implement']) {
    assert.throws(() => saveDefinition(file, { ...flow('Renamed'), id, baseHash: hash }, { policy }), assertFlowError('forbidden'));
    assert.throws(() => deleteDefinition(file, id, hash), assertFlowError('forbidden'));
  }
  assert.equal(fs.readFileSync(file, 'utf8'), text);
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
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].nodes[0].model, 'not-allowed');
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

test('the hash check and the rename run under a lock file that is removed afterwards', (t) => {
  const file = tempFile(t);
  const lock = `${file}.lock`;
  const seen: boolean[] = [];
  const rename = (from: string, to: string) => {
    seen.push(fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid));
    fs.renameSync(from, to);
  };
  const saved = saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH }, { rename });
  deleteDefinition(file, saved.id, saved.hash, { rename });
  assert.deepEqual(seen, [true, true]);
  assert.deepEqual(leftovers(file), []);
});

test('a lock held by a live process makes save and delete a busy conflict without touching the file', (t) => {
  const file = tempFile(t);
  const text = JSON.stringify([userEntry('mine')]);
  const hash = writeFile(file, text);
  fs.writeFileSync(`${file}.lock`, String(process.pid));
  assert.throws(() => saveDefinition(file, { ...flow(), id: 'mine', baseHash: hash }, { lockWaitMs: 50 }),
    assertFlowError('conflict', FILE_BUSY_MESSAGE));
  assert.throws(() => deleteDefinition(file, 'mine', hash, { lockWaitMs: 50 }), assertFlowError('conflict', FILE_BUSY_MESSAGE));
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(fs.readFileSync(`${file}.lock`, 'utf8'), String(process.pid));
});

test('a second save on the same base hash after the first one is a conflict, so the first change is kept', (t) => {
  const file = tempFile(t);
  const hash = writeFile(file, JSON.stringify([userEntry('mine')]));
  saveDefinition(file, { ...flow('First'), id: 'mine', baseHash: hash });
  assert.throws(() => saveDefinition(file, { ...flow('Second'), id: 'mine', baseHash: hash }), assertFlowError('conflict'));
  assert.deepEqual(loadDefinitions(file).defs.map(({ name }) => name), ['First']);
});

test('a lock left by a process that no longer exists is cleared and the save goes through', (t) => {
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A pid far above any real one on Windows and Linux, so process.kill(pid, 0) reports it gone.
  fs.writeFileSync(`${file}.lock`, '2147483646');
  const saved = saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH }, { lockWaitMs: 0 });
  assert.deepEqual(loadDefinitions(file).defs.map(({ id }) => id), [saved.id]);
  assert.deepEqual(leftovers(file), []);
});

test('an old lock whose pid is alive is not taken over; the refusal names the lock file and pid', (t) => {
  const file = tempFile(t);
  const text = JSON.stringify([userEntry('mine')]);
  const hash = writeFile(file, text);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, String(process.pid));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const stuck = (error: unknown) => {
    assert.ok(error instanceof FlowError, String(error));
    assert.equal(error.code, 'conflict');
    assert.ok(error.message.includes(lock) && error.message.includes(`PID ${process.pid}`), error.message);
    return true;
  };
  assert.throws(() => saveDefinition(file, { ...flow(), id: 'mine', baseHash: hash }, { lockWaitMs: 0 }), stuck);
  assert.throws(() => deleteDefinition(file, 'mine', hash, { lockWaitMs: 0 }), stuck);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
});

test('a dead holder\'s lock is reclaimed only by the process holding the reclaim lock', (t) => {
  const file = tempFile(t);
  const text = JSON.stringify([userEntry('mine')]);
  const hash = writeFile(file, text);
  const lock = `${file}.lock`;
  const guard = `${file}.reclaim.lock`;
  // A pid far above any real one on Windows and Linux, so process.kill(pid, 0) reports it gone.
  fs.writeFileSync(lock, '2147483646');
  fs.writeFileSync(guard, String(process.pid));
  assert.throws(() => saveDefinition(file, { ...flow(), id: 'mine', baseHash: hash }, { lockWaitMs: 0 }),
    assertFlowError('conflict', FILE_BUSY_MESSAGE));
  assert.equal(fs.readFileSync(lock, 'utf8'), '2147483646', 'another reclaimer is at work, so the stale lock is left to it');
  assert.equal(fs.readFileSync(guard, 'utf8'), String(process.pid));
  assert.equal(fs.readFileSync(file, 'utf8'), text);

  fs.rmSync(guard);
  saveDefinition(file, { ...flow('Mine'), id: 'mine', baseHash: hash }, { lockWaitMs: 0 });
  assert.deepEqual(leftovers(file), [], 'the reclaim lock and the lock are both gone after the save');
});

test('a reclaim lock left by a dead process is never cleared automatically; the refusal names it', (t) => {
  const file = tempFile(t);
  const text = JSON.stringify([userEntry('mine')]);
  const hash = writeFile(file, text);
  const lock = `${file}.lock`;
  const guard = `${file}.reclaim.lock`;
  fs.writeFileSync(lock, '2147483646');
  fs.writeFileSync(guard, '2147483645');
  assert.throws(() => deleteDefinition(file, 'mine', hash, { lockWaitMs: 0 }), (error: unknown) => {
    assert.ok(error instanceof FlowError && error.code === 'conflict', String(error));
    assert.ok(error.message.includes(guard), error.message);
    return true;
  });
  assert.equal(fs.readFileSync(lock, 'utf8'), '2147483646');
  assert.equal(fs.readFileSync(guard, 'utf8'), '2147483645');
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('an old lock without a readable pid is cleared, a fresh one is still waited on', (t) => {
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, '');
  assert.throws(() => saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH }, { lockWaitMs: 0 }),
    assertFlowError('conflict', FILE_BUSY_MESSAGE));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  saveDefinition(file, { ...flow(), baseHash: NO_FILE_HASH }, { lockWaitMs: 0 });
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
