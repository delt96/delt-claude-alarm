import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../src/shared/json-file.js';

const busy = (code: string) => Object.assign(new Error(code), { code });
const scratch = (t: TestContext) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-alarm-json-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'a.json') };
};

test('a rename held up by another program is tried again', (t) => {
  const { file } = scratch(t);
  const waits: number[] = [];
  let left = 3;
  writeJsonAtomic(file, { a: 1 }, 2, undefined, {
    wait: (ms) => { waits.push(ms); },
    rename: (from, to) => { if (left-- > 0) throw busy('EPERM'); fs.renameSync(from, to); },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
  assert.deepEqual(waits, [10, 25, 50]);
});

test('the built-in wait carries a blocked rename through', (t) => {
  const { file } = scratch(t);
  let left = 1;
  writeJsonAtomic(file, { a: 1 }, 2, undefined, {
    rename: (from, to) => { if (left-- > 0) throw busy('EACCES'); fs.renameSync(from, to); },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
});

test('a rename that stays blocked fails with its own error and leaves no temporary file', (t) => {
  const { dir, file } = scratch(t);
  const waits: number[] = [];
  let tries = 0;
  assert.throws(() => writeJsonAtomic(file, {}, 2, undefined, {
    wait: (ms) => { waits.push(ms); },
    rename: () => { tries++; throw busy('EBUSY'); },
  }), { code: 'EBUSY' });
  assert.equal(tries, 6);
  assert.deepEqual(waits, [10, 25, 50, 100, 200]);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('any other error is not tried again', (t) => {
  const { dir, file } = scratch(t);
  let tries = 0;
  assert.throws(() => writeJsonAtomic(file, {}, 2, undefined, { wait: () => {}, rename: () => { tries++; throw busy('ENOSPC'); } }), { code: 'ENOSPC' });
  assert.equal(tries, 1);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('a temporary file that cannot be removed does not hide why the rename failed', (t) => {
  const { file } = scratch(t);
  t.mock.method(fs, 'rmSync', () => { throw busy('EPERM'); }, { times: 1 });
  assert.throws(() => writeJsonAtomic(file, {}, 2, undefined, { rename: () => { throw busy('ENOSPC'); } }), { code: 'ENOSPC' });
});
