// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { FlowRun } from '../src/flow/types.js';
import { approvalOf, docOf, jobDocOf, sendBack, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';

/** Writes a document outside the folder of the artifacts. The clock of the fixture starts near 1970, and at 0 it is older than the step. */
function putDoc(fx: JobFixture, file: string, text: string | Buffer = '본문\n', at?: number): string {
  const full = path.join(fx.root, '볼트 문서', file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  if (at !== undefined) fs.utimesSync(full, at, at);
  return full;
}

const named = (...paths: string[]) => ({ documents: paths.map((file, i) => ({ title: `문서 ${i + 1}`, path: file })) });
const copiesOf = (run: FlowRun) => run.artifacts.filter(({ copyOf }) => copyOf !== undefined);

describe('the copies beside the document of an AI task', { concurrency: 4 }, () => {
  test('only changed Markdown up to 1 MB is copied', async (t) => {
    const fx = setupJob(t);
    let paths: string[] = [];
    const run = await fx.runTo('test', { job: () => {
      const [good, full] = [putDoc(fx, 'good.md', '# 테스트 문서\n'), putDoc(fx, 'full.md', 'x'.repeat(1024 * 1024))];
      const folder = path.join(path.dirname(good), 'folder.md');
      fs.mkdirSync(folder);
      paths = [
        good, putDoc(fx, 'notes.txt'), putDoc(fx, 'old.md', 'old\n', 0), putDoc(fx, 'big.md', 'x'.repeat(1024 * 1024 + 1)), path.join(fx.root, 'none.md'),
        path.relative(process.cwd(), good), 'good.md', '', folder, putDoc(fx, 'latin.md', Buffer.from([0x23, 0x20, 0xe9, 0x0a])), full,
      ];
      return named(...paths);
    } });
    approvalOf(run);
    assert.deepEqual(copiesOf(run).map(({ copyOf, active, kind }) => [copyOf, active, kind]), [[paths[0], true, 'doc'], [paths.at(-1), true, 'doc']]);
    const [copy] = copiesOf(run);
    assert.equal(path.dirname(copy.file), fs.realpathSync.native(fx.docs));
    assert.equal(fx.readDoc(copy.file), '# 테스트 문서\n');
    const doc = jobDocOf(fx, run);
    for (const [i, file] of paths.entries()) assert.ok(doc.includes(`- 문서 ${i + 1}: ${file}`), file);
  });

  test('a path with Korean and spaces is copied', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    let file = '';
    const run = await fx.runTo('test', { job: () => named(file = putDoc(fx, '배포 뒤/2026-12-27 확인 할 일.md', '할 일\n')) });
    assert.deepEqual(copiesOf(run).map(({ copyOf, file: at }) => [copyOf, fx.readDoc(at)]), [[file, '할 일\n']]);
  });

  test('a later pass takes the place of the document and its copies, and briefs name a copy without its text', async (t) => {
    const fx = setupJob(t);
    let file = '';
    fx.acts.push = () => fx.pushAll();
    await fx.runTo('test', { job: () => named(file = putDoc(fx, 'note.md', '볼트에 쓴 글\n')) });
    const again = await sendBack(fx);
    assert.deepEqual(again.artifacts.filter(({ nodeId }) => nodeId === 'test').map(({ active, copyOf }) => [active, copyOf]),
      [[false, undefined], [false, file], [true, undefined], [true, file]]);
    const run = await fx.goOn('push');
    const { brief } = fx.jobCalls().at(-1)!;
    const copy = copiesOf(run).at(-1)!;
    assert.ok(brief.includes(`- test v4: ${copy.file} (${file}의 사본)`), brief);
    assert.ok(!brief.includes('볼트에 쓴 글'));
    assert.match(fx.readDoc(docOf(run, 'report').file), /\| test \| v4 \| 사본 \| 활성 \|/);
  });
});

// One after another: each replaces something the whole process uses, and would undo that of another.
describe('copies that must not be made', { concurrency: 1 }, () => {
  test('a link is judged by where it leads, and one document is copied once', async (t) => {
    const fx = setupJob(t);
    let paths: string[] = [];
    const run = await fx.runTo('test', { job: () => {
      const real = putDoc(fx, 'real/note.md');
      const linked = path.join(fx.root, 'linked');
      fs.symlinkSync(path.dirname(real), linked, 'junction');
      paths = [real, path.join(linked, 'note.md')];
      const secret = putDoc(fx, 'keys.env', 'TOKEN=1\n');
      const link = path.join(fx.root, 'keys.md');
      paths.push(link);
      try {
        fs.symlinkSync(secret, link, 'file');
      } catch {
        // Windows lets only some users make a link to a file.
        const native = fs.realpathSync.native;
        t.mock.method(fs.realpathSync, 'native', ((file: string) => native(file === link ? secret : file)) as typeof native);
      }
      return named(...paths);
    } });
    assert.deepEqual(copiesOf(run).map(({ copyOf }) => copyOf), [paths[0]]);
  });

  test('a path that names a server or a device is not opened', { skip: process.platform !== 'win32' }, async (t) => {
    const fx = setupJob(t);
    const opened: string[] = [];
    const real = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', ((file: string) => { opened.push(file); return real(file); }) as typeof real);
    const run = await fx.runTo('test', { job: () => {
      const file = putDoc(fx, 'note.md');
      return named(`\\\\?\\${file}`, `\\\\server.invalid\\share\\note.md`, '//server.invalid/share/note.md');
    } });
    assert.deepEqual([copiesOf(run), opened.filter((file) => /^[\\/]{2}/.test(file))], [[], []]);
  });

  test('a copy that cannot be written leaves the step done', async (t) => {
    let refused = 0;
    const fx = setupJob(t, { docsWriter: (folder, name, text) => {
      if (text === '본문\n') {
        refused += 1;
        throw new Error('disk full');
      }
      fs.writeFileSync(path.join(folder, name), text);
      return path.join(folder, name);
    } });
    t.mock.method(console, 'error', () => {});
    const run = await fx.runTo('test', { job: () => named(putDoc(fx, 'note.md')) });
    approvalOf(run);
    assert.deepEqual([refused, copiesOf(run), run.steps.test.status], [1, [], 'done']);
  });
});
