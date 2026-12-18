import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { containedRealPath, resolveVendorPath } from '../src/flow/paths.js';

let tmp: string;
let root: string;
let outside: string;
const links: string[] = [];

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-paths-'));
  root = path.join(tmp, 'root');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, 'sub', 'inside.js'), 'inside');
  // On NTFS this is an alternate data stream of inside.js; realpath resolves it and extname reads .js.
  fs.writeFileSync(path.join(root, 'sub', 'inside.js:alt.js'), 'stream');
  fs.writeFileSync(path.join(outside, 'secret.js'), 'secret');
  links.push(path.join(root, 'escape'), path.join(root, 'dangling'));
  fs.symlinkSync(outside, links[0], 'junction');
  fs.symlinkSync(path.join(outside, 'missing'), links[1], 'junction');
});

after(() => {
  // Remove the junctions first so the recursive delete cannot reach through them.
  for (const link of links) fs.unlinkSync(link);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const real = (...parts: string[]) => fs.realpathSync.native(path.join(...parts));

test('containedRealPath accepts an existing file inside the root and returns its real path', () => {
  assert.equal(containedRealPath(root, 'sub/inside.js', { mustExist: true }), real(root, 'sub', 'inside.js'));
  assert.equal(containedRealPath(root, path.join(root, 'sub', 'inside.js'), { mustExist: true }), real(root, 'sub', 'inside.js'));
});

test('containedRealPath accepts a new file by its parent only when the file may be missing', () => {
  assert.equal(containedRealPath(root, 'sub/new.md', { mustExist: false }), path.join(real(root, 'sub'), 'new.md'));
  assert.equal(containedRealPath(root, 'sub/new.md', { mustExist: true }), null);
  assert.equal(containedRealPath(root, 'nope/new.md', { mustExist: false }), null);
});

test('containedRealPath rejects .. that leaves the root, the root itself and a missing root', () => {
  assert.equal(containedRealPath(root, '../outside/secret.js', { mustExist: true }), null);
  assert.equal(containedRealPath(root, '../new.md', { mustExist: false }), null);
  assert.equal(containedRealPath(root, 'sub/../../outside/secret.js', { mustExist: true }), null);
  assert.equal(containedRealPath(root, '.', { mustExist: true }), null);
  assert.equal(containedRealPath(path.join(tmp, 'no-root'), 'x.js', { mustExist: false }), null);
});

test('containedRealPath rejects a path on another drive', (t) => {
  const own = path.parse(real(root)).root.toUpperCase();
  const other = process.platform === 'win32'
    ? [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map((d) => `${d}:\\`).find((d) => d !== own && fs.existsSync(d))
    : undefined;
  if (!other) { t.skip('no second drive on this machine'); return; }
  assert.equal(containedRealPath(root, path.join(other, 'claude-alarm-flow-paths-new.md'), { mustExist: false }), null);
});

test('containedRealPath rejects a junction that points outside the root, even for a file that does not exist yet', () => {
  assert.equal(containedRealPath(root, 'escape/secret.js', { mustExist: true }), null);
  assert.equal(containedRealPath(root, 'escape/new.md', { mustExist: false }), null);
});

test('containedRealPath does not fall back to the parent for a link whose target is missing', () => {
  assert.equal(containedRealPath(root, 'dangling', { mustExist: false }), null);
});

test('resolveVendorPath returns the real path of a file inside the vendor folder', () => {
  assert.equal(resolveVendorPath(root, 'sub/inside.js'), real(root, 'sub', 'inside.js'));
  assert.equal(resolveVendorPath(root, 'sub/inside%2Ejs'), real(root, 'sub', 'inside.js'));
});

test('resolveVendorPath rejects traversal, backslashes, NUL, drive letters, absolute paths and bad encoding', () => {
  for (const rest of [
    '../outside/secret.js',
    '%2e%2e/outside/secret.js',
    '..%2Foutside%2Fsecret.js',
    '..%5coutside%5csecret.js',
    'sub/..%2Fsub%2Finside.js',
    'sub%5cinside.js',
    'sub/inside.js:alt.js',
    'sub/inside.js%00',
    encodeURIComponent(real(root, 'sub', 'inside.js').replace(/\\/g, '/')),
    encodeURIComponent(real(root, 'sub', 'inside.js')),
    'escape/secret.js',
    '%E0%A4%A',
    '',
  ]) {
    assert.equal(resolveVendorPath(root, rest), null, rest);
  }
});
