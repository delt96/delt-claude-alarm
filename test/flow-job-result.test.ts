// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { questionBrief } from '../src/flow/question-brief.js';
import { BRIEF_HEAD, buildReport } from '../src/flow/steps.js';
import type { FlowRun, JobAnswer } from '../src/flow/types.js';
import { approvalOf, docOf, sendBack, setupJob, type JobFixture } from './helpers/flow-job-fixture.js';

const SAYS: Pick<JobAnswer, 'tests' | 'unchecked'> = {
  tests: [
    { repoId: 'be', name: '빌드', result: 'pass', note: '' },
    { repoId: 'be', name: '단위 테스트', result: 'fail', note: '2개 실패\n시간 초과' },
    { repoId: 'fe', name: '화면 테스트', result: 'not_run', note: '브라우저 없음' },
  ],
  unchecked: [{ repoId: 'fe', item: '로그인 화면', how: '직접 로그인한다' }],
};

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
const jobDocOf = (fx: JobFixture, run: FlowRun, nodeId = 'test') => fx.readDoc(run.artifacts.findLast((a) => a.nodeId === nodeId && a.job)!.file);

describe('the document of an AI task and the copies beside it', { concurrency: 4 }, () => {
  test('a failed test does not fail the step and is first in the document', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => ({ summary: '합치고 확인했다', ...SAYS }) });
    approvalOf(run);
    assert.equal(run.steps.test.status, 'done');
    const doc = jobDocOf(fx, run);
    assert.ok(doc.startsWith('# AI 작업 결과: test\n\n## 실패한 테스트\n- be: 단위 테스트 (2개 실패 시간 초과)\n\n합치고 확인했다\n\n'), doc);
    assert.match(doc, /## 사람이 확인할 것\n- fe: 로그인 화면\n {2}- 확인 방법: 직접 로그인한다/);
    assert.match(doc, /## 실행하지 못한 테스트\n- fe: 화면 테스트 \(브라우저 없음\)\n\n## 통과한 테스트\n- be: 빌드(\n|$)/);
  });

  test('the document says what was merged, and after a push what the hub saw', async (t) => {
    const fx = setupJob(t);
    fx.teammate('be');
    fx.acts.test = (_req, nth) => { if (nth > 0) fx.merge('be'); };
    approvalOf(await fx.runTo('test'));
    assert.doesNotMatch(jobDocOf(fx, fx.run()), /합친 것|푸시 상태/);
    const merged = await fx.runTo('push', { job: () => fx.pushAll() });
    assert.match(jobDocOf(fx, merged), /## 합친 것\n- be: origin main의 커밋을 합침, 충돌 없음$/);
    assert.equal(merged.status, 'done', JSON.stringify(merged.steps.push.pause));
    const head = fx.head('be').slice(0, 12);
    assert.ok(jobDocOf(fx, merged, 'push').includes(`## 허브가 확인한 푸시 상태\n- be: 올라감 (HEAD ${head}, 원격 ${head})\n- fe: 푸시 안 함`));
  });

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

test('a run without an AI task gives the same brief and report as before', () => {
  const read = (name: string) => JSON.parse(fs.readFileSync(path.resolve('test/fixtures', name), 'utf8'));
  // Written by the code before runs were compared with anything but their base commit.
  const before = read('run-texts-1.25.0.json') as Record<string, { report: string; question: string }>;
  const runs = Object.entries(read('runs-1.25.0.json') as Record<string, FlowRun>);
  assert.equal(runs.length, 3);
  for (const [state, run] of runs) {
    const commits = ['1', '2'].map((n) => ({ hash: n.repeat(40), subject: `flow: T${n}` }));
    const report = buildReport(run, { [run.repoId]: { commits, notes: [], sent: [], stat: ' T1.txt | 1 +\n T2.txt | 1 +\n' } });
    const question = questionBrief(run, {
      text: '왜요?', read: { code: 'worktree', changes: 'whole' }, readDoc: ({ id }) => `${id} text`,
      changes: { kind: 'found', diff: '+T1\n+T2\n', stat: ' 2 files changed\n', whole: true },
    });
    assert.equal(report, before[state].report, state);
    assert.equal(question.slice(BRIEF_HEAD.question.length).replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, '<time>'), before[state].question, state);
  }
});
