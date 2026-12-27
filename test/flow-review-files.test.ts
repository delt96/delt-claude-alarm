// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeReviewFiles } from '../src/flow/review-files.js';
import { writeDiff } from '../src/flow/worktree.js';
import { commitFile, git, makeRepo } from './helpers/flow-multi-fixture.js';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [backend, frontend] = ['backend', 'frontend'].map((id) => makeRepo(path.join(root, id)));
  return { root, backend, frontend, folder: path.join(root, 'run', 'review.final') };
}

test('one file per repository holds its whole change: the end of a long one, deleted, untracked and binary files', async (t) => {
  const { backend, frontend, folder } = setup(t);
  const from = commitFile(backend, 'gone.txt', '지워질 줄\n');
  fs.rmSync(path.join(backend, 'gone.txt'));
  const to = commitFile(backend, 'long.txt', Array.from({ length: 200_000 }, (_, i) => `line ${i}\n`).join(''));
  const base = git(frontend, 'rev-parse', 'HEAD');
  commitFile(frontend, 'done.txt', 'committed\n');
  fs.appendFileSync(path.join(frontend, 'README.md'), 'not staged\n');
  fs.writeFileSync(path.join(frontend, '새 파일.txt'), 'untracked\r\n');
  fs.writeFileSync(path.join(frontend, 'empty.txt'), '');
  fs.writeFileSync(path.join(frontend, 'image.bin'), Buffer.alloc(100_000));

  const made = await writeReviewFiles({ writeDiff }, folder, [
    { repoId: 'backend', worktree: backend, from, to }, { repoId: 'frontend', worktree: frontend, from: base },
  ]);
  assert.deepEqual(made.files, { backend: path.join(folder, 'backend.diff'), frontend: path.join(folder, 'frontend.diff') });
  const [one, two] = ['backend', 'frontend'].map((id) => fs.readFileSync(made.files[id], 'utf8'));
  assert.ok(one.includes('-지워질 줄\n') && one.endsWith('+line 199999\n'));
  for (const text of ['+committed\n', '+not staged\n', '+untracked', 'b/empty.txt', 'Binary files /dev/null and b/image.bin differ\n']) assert.ok(two.includes(text), text);
  assert.ok(two.length < 5_000);
  await made.remove();
  assert.equal(fs.existsSync(folder), false);
});

test('files of an earlier review are replaced, and one that cannot be made leaves none', async (t) => {
  const { backend, folder } = setup(t);
  const from = git(backend, 'rev-parse', 'HEAD');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'old.diff'), 'old');
  const change = { repoId: 'backend', worktree: backend, from };
  await writeReviewFiles({ writeDiff }, folder, [change]);
  assert.deepEqual(fs.readdirSync(folder), ['backend.diff']);
  await assert.rejects(writeReviewFiles({ writeDiff }, folder, [change, { ...change, repoId: 'other', from: 'no-such-commit' }]), /리뷰용 변경 파일을 만들지 못함: .*no-such-commit/s);
  assert.equal(fs.existsSync(folder), false);
});
