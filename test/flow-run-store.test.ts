import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/flow/run-store.js';
import type { FlowRun, Photo, RunRepo, StepState } from '../src/flow/types.js';

function runsDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-runs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function step(nodeId: string, status: StepState['status'], extra: Partial<StepState> = {}): StepState {
  return { nodeId, status, attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [], ...extra };
}

function makeRun(id: string, extra: Partial<FlowRun> = {}): FlowRun {
  return {
    id, rev: 0, defId: 'design-then-implement', defName: 'Design then implement',
    definition: {
      id: 'design-then-implement', name: 'Design then implement', preset: true,
      nodes: [
        { id: 'design', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude' },
        { id: 'build', kind: 'implement', label: 'Build', x: 1, y: 0, ai: 'codex' },
      ],
      edges: [{ from: 'design', to: 'build', kind: 'next' }],
    },
    instruction: 'do it', repoId: 'repo', repoKey: 'c:/repo', docDirId: 'docs',
    worktree: 'c:/wt/run', branch: 'flow/' + id,
    status: 'running', current: 'design',
    steps: { design: step('design', 'pending') },
    artifacts: [], chat: [], decisions: [], card: 'open', pauseSeq: 0, createdAt: 0, updatedAt: 0,
    ...extra,
  };
}

const readFile = (dir: string, id: string) => JSON.parse(fs.readFileSync(path.join(dir, id + '.json'), 'utf8'));

test('create then get round-trips through the file and a new store', (t) => {
  const dir = runsDir(t);
  const store = new RunStore(dir);
  const run = makeRun('run-1');
  assert.deepEqual(store.create(run), run);
  assert.deepEqual(store.get('run-1'), run);
  assert.deepEqual(readFile(dir, 'run-1'), run);
  assert.deepEqual(new RunStore(dir).get('run-1'), run);
  assert.equal(store.get('missing'), null);
});

test('get, list, create and update return copies', (t) => {
  const store = new RunStore(runsDir(t));
  const input = makeRun('run-1');
  const created = store.create(input);
  input.instruction = 'changed input';
  created.instruction = 'changed created';
  store.get('run-1')!.instruction = 'changed get';
  store.list()[0].steps.design.status = 'done';
  const updated = store.update('run-1', () => {});
  updated.status = 'failed';
  const run = store.get('run-1')!;
  assert.equal(run.instruction, 'do it');
  assert.equal(run.steps.design.status, 'pending');
  assert.equal(run.status, 'running');
});

test('update bumps rev by one and refreshes updatedAt each time', (t) => {
  const dir = runsDir(t);
  const store = new RunStore(dir);
  store.create(makeRun('run-1'));
  const before = Date.now();
  const first = store.update('run-1', (r) => { r.current = 'build'; });
  assert.equal(first.rev, 1);
  assert.equal(first.current, 'build');
  assert.ok(first.updatedAt >= before);
  const second = store.update('run-1', (r) => { r.rev = 99; });
  assert.equal(second.rev, 2);
  assert.deepEqual(readFile(dir, 'run-1'), second);
});

test('a throwing mutate leaves cache and file unchanged', (t) => {
  const dir = runsDir(t);
  const store = new RunStore(dir);
  const run = store.create(makeRun('run-1'));
  assert.throws(() => store.update('run-1', (r) => { r.status = 'failed'; throw new Error('boom'); }), /boom/);
  assert.deepEqual(store.get('run-1'), run);
  assert.deepEqual(readFile(dir, 'run-1'), run);
});

test('a failing write leaves cache and file unchanged', (t) => {
  const dir = runsDir(t);
  let fail = false;
  const store = new RunStore(dir, {
    write: (file, value, space) => {
      if (fail) throw new Error('disk full');
      fs.writeFileSync(file, JSON.stringify(value, null, space));
    },
  });
  const run = store.create(makeRun('run-1'));
  fail = true;
  assert.throws(() => store.update('run-1', (r) => { r.status = 'failed'; }), /disk full/);
  assert.throws(() => store.create(makeRun('run-2')), /disk full/);
  assert.deepEqual(store.get('run-1'), run);
  assert.deepEqual(readFile(dir, 'run-1'), run);
  assert.equal(store.get('run-2'), null);
  assert.equal(fs.existsSync(path.join(dir, 'run-2.json')), false);
});

test('unsafe ids: get returns null and create throws', (t) => {
  const dir = runsDir(t);
  fs.writeFileSync(path.join(path.dirname(dir), 'x.json'), JSON.stringify(makeRun('x')));
  t.after(() => fs.rmSync(path.join(path.dirname(dir), 'x.json'), { force: true }));
  const store = new RunStore(dir);
  assert.equal(store.get('../x'), null);
  assert.equal(store.get(''), null);
  assert.throws(() => store.create(makeRun('../x')));
  assert.throws(() => store.create(makeRun('')));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('create rejects an id that already exists', (t) => {
  const store = new RunStore(runsDir(t));
  store.create(makeRun('run-1'));
  assert.throws(() => store.create(makeRun('run-1', { instruction: 'other' })));
  assert.equal(store.get('run-1')!.instruction, 'do it');
});

test('update of an unknown run throws', (t) => {
  const store = new RunStore(runsDir(t));
  assert.throws(() => store.update('nope', () => {}));
});

test('list skips broken and mismatched files and returns the rest', (t) => {
  const dir = runsDir(t);
  fs.writeFileSync(path.join(dir, 'good.json'), JSON.stringify(makeRun('good')));
  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
  fs.writeFileSync(path.join(dir, 'array.json'), '[]');
  fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify(makeRun('mismatch')));
  const store = new RunStore(dir);
  assert.deepEqual(store.list().map((r) => r.id), ['good']);
  assert.equal(store.get('broken'), null);
});

test('list works when the folder does not exist yet', (t) => {
  const store = new RunStore(path.join(runsDir(t), 'missing', 'runs'));
  assert.deepEqual(store.list(), []);
});

test('markInterrupted aborts running steps with a recovery pause and keeps waiting steps', (t) => {
  const dir = runsDir(t);
  const store = new RunStore(dir);
  const runningAttempt = {
    no: 1, id: 'a1', startedAt: 1, handles: [{ kind: 'process' as const, pid: 10, parentPid: 0, creationTime: null }],
    termination: 'running' as const, checkpoint: { commits: [] as string[], artifactIds: [] as string[] },
  };
  store.create(makeRun('mixed', {
    current: 'design',
    steps: {
      design: step('design', 'running', { attempts: [runningAttempt], currentAttemptId: 'a1' }),
      build: step('build', 'awaiting', { pause: { visit: 1, kind: 'chat' } }),
    },
    pauseSeq: 1,
  }));
  store.create(makeRun('limited', {
    status: 'awaiting',
    steps: { design: step('design', 'limit_wait', { pause: { visit: 1, kind: 'limit_wait', ai: 'claude', reason: 'r', threshold: '80%', resetsAt: null } }) },
  }));
  store.create(makeRun('finished', { status: 'done', finishedAt: 5, steps: { design: step('design', 'done') } }));

  const changed = store.markInterrupted();
  assert.deepEqual(changed.map((r) => r.id), ['mixed']);

  const mixed = store.get('mixed')!;
  assert.equal(mixed.status, 'aborted');
  assert.equal(mixed.finishedAt, undefined);
  assert.equal(mixed.steps.design.status, 'aborted');
  assert.equal(mixed.steps.design.pause?.kind, 'recovery');
  assert.equal(typeof mixed.steps.design.pause?.since, 'number');
  assert.deepEqual(mixed.steps.design.attempts, [runningAttempt]);
  assert.deepEqual(mixed.steps.build, step('build', 'awaiting', { pause: { visit: 1, kind: 'chat' } }));
  assert.deepEqual(readFile(dir, 'mixed'), mixed);

  assert.equal(store.get('limited')!.status, 'awaiting');
  assert.equal(store.get('limited')!.steps.design.status, 'limit_wait');
  assert.equal(store.get('limited')!.rev, 0);
  assert.equal(store.get('finished')!.status, 'done');
  assert.equal(store.get('finished')!.rev, 0);
});

test('markInterrupted aborts a running run that was creating its worktree', (t) => {
  const store = new RunStore(runsDir(t));
  store.create(makeRun('creating', { worktree: undefined, branch: undefined, current: null, steps: {} }));
  store.markInterrupted();
  const run = store.get('creating')!;
  assert.equal(run.status, 'aborted');
  const design = run.steps.design;
  assert.equal(design.nodeId, 'design');
  assert.equal(design.pause?.kind, 'recovery');
  assert.equal(design.pause?.kind === 'recovery' && design.pause.reason, 'worktree 생성 중 중단');
});

test('markInterrupted aborts a running run between steps and pauses its current step', (t) => {
  const store = new RunStore(runsDir(t));
  store.create(makeRun('between', {
    current: 'build',
    steps: { design: step('design', 'done'), build: step('build', 'pending') },
  }));
  store.markInterrupted();
  const run = store.get('between')!;
  assert.equal(run.status, 'aborted');
  assert.equal(run.steps.design.status, 'done');
  assert.equal(run.steps.design.pause, undefined);
  assert.equal(run.steps.build.pause?.kind, 'recovery');
  assert.notEqual(run.steps.build.pause?.kind === 'recovery' && run.steps.build.pause.reason, 'worktree 생성 중 중단');
});

test('a busy key left in a run file is dropped', (t) => {
  const dir = runsDir(t);
  fs.writeFileSync(path.join(dir, 'done-run.json'), JSON.stringify({ ...makeRun('done-run', { status: 'done', finishedAt: 5 }), busy: true }));
  const store = new RunStore(dir);
  assert.equal('busy' in store.get('done-run')!, false);
  store.markInterrupted();
  assert.equal('busy' in readFile(dir, 'done-run'), false);
});

for (const finished of ['done', 'skipped'] as const) {
  test(`markInterrupted pauses the next main-path step when the current step is ${finished}`, (t) => {
    const dir = runsDir(t);
    const store = new RunStore(dir);
    const doneAttempt = { no: 1, id: 'a1', startedAt: 1, endedAt: 2, outcome: 'completed' as const, handles: [], termination: 'confirmed' as const, checkpoint: { commits: [] as string[], artifactIds: [] as string[] } };
    store.create(makeRun('next', {
      current: 'design',
      pauseSeq: 3,
      steps: { design: step('design', finished, { attempts: [doneAttempt], endedAt: 2 }) },
    }));
    store.markInterrupted();
    const run = store.get('next')!;
    assert.equal(run.status, 'aborted');
    assert.deepEqual(run.steps.design, step('design', finished, { attempts: [doneAttempt], endedAt: 2 }));
    assert.equal(run.current, 'build');
    assert.deepEqual(run.steps.build, step('build', 'aborted', { pause: { visit: 4, since: run.steps.build.pause!.since, kind: 'recovery', reason: '단계 사이에서 중단' } }));
    assert.equal(run.pauseSeq, 4);
    assert.deepEqual(readFile(dir, 'next'), run);
  });
}

test('markInterrupted closes the run after the last main-path step finished', (t) => {
  const store = new RunStore(runsDir(t));
  store.create(makeRun('last', { current: 'build', steps: { design: step('design', 'done'), build: step('build', 'done') } }));
  store.markInterrupted();
  const run = store.get('last')!;
  assert.equal(run.status, 'done');
  assert.equal(run.current, null);
  assert.equal(run.steps.build.status, 'done');
  assert.equal(run.steps.build.pause, undefined);
  assert.ok(run.finishedAt);
});

test('an old run file with currentAttemptId loads as currentAttemptIds', (t) => {
  const dir = runsDir(t);
  const old = makeRun('old', { steps: { design: { ...step('design', 'running'), currentAttemptId: 'a1' } as StepState } });
  fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(old));
  const loaded = new RunStore(dir).get('old')!.steps.design;
  assert.deepEqual(loaded.currentAttemptIds, ['a1']);
  assert.equal('currentAttemptId' in loaded, false);
});

test('a run with damaged questions is reported and not loaded', (t) => {
  const dir = runsDir(t);
  const question = { id: 'q1', text: '왜?', status: 'done', handles: [] };
  const files: Record<string, unknown> = {
    good: [question], object: {}, entry: ['q1'], id: [{ ...question, id: 1 }], text: [{ ...question, text: undefined }],
    status: [{ ...question, status: null }], handles: [question, { ...question, handles: undefined }],
  };
  for (const [id, questions] of Object.entries(files)) fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ ...makeRun(id), questions }));
  const store = new RunStore(dir);
  assert.deepEqual(store.list().map((r) => r.id), ['good']);
  assert.deepEqual(store.problems().sort(), Object.keys(files).filter((id) => id !== 'good').map((id) => `실행 파일을 읽지 못함: ${id}.json`).sort());
});

test('a run from before questions loads as it is', (t) => {
  const dir = runsDir(t);
  const run = makeRun('old', { status: 'done', finishedAt: 5 });
  fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(run));
  const store = new RunStore(dir);
  assert.deepEqual(store.get('old'), run);
  assert.deepEqual(store.problems(), []);
});

test('an old run file without a card opens as open unless the run ended', (t) => {
  const dir = runsDir(t);
  const { card, ...ended } = makeRun('ended', { status: 'done', finishedAt: 5 });
  const { card: _, ...stopped } = makeRun('stopped', { status: 'awaiting' });
  for (const run of [ended, stopped]) fs.writeFileSync(path.join(dir, run.id + '.json'), JSON.stringify(run));
  const store = new RunStore(dir);
  assert.deepEqual([store.get('ended')!.card, store.get('stopped')!.card], [undefined, 'open']);
});

const repoEntry = (repoId: string, extra: Partial<RunRepo> = {}): RunRepo =>
  ({ repoId, repoKey: `c:/${repoId}/.git`, repoPath: `C:/${repoId}`, state: 'planned', worktree: `C:/wt/run/${repoId}`, branch: 'flow/run', baseCommit: 'base', ...extra });

test('a run with several repositories loads as it is, also halfway through its start or cleanup', (t) => {
  const dir = runsDir(t);
  const cleaned: RunRepo = { repoId: 'be', repoKey: 'c:/be/.git', repoPath: 'C:/be', state: 'cleaned', baseCommit: 'base', lastCommit: 'last', confirmedHead: 'last' };
  const ready = (id: string) => repoEntry(id, { state: 'ready', confirmedHead: 'base' });
  const runs = [
    makeRun('ending', { repos: [cleaned, ready('fe')], repoGroupName: '내부', folderIds: { 'C:/wt/run': '1-2', 'C:/wt/run-tasks/fe': '1-3' } }),
    makeRun('starting', { worktree: undefined, repos: [ready('be'), repoEntry('fe')], folderIds: {} }),
  ];
  for (const run of runs) fs.writeFileSync(path.join(dir, run.id + '.json'), JSON.stringify(run));
  const store = new RunStore(dir);
  assert.deepEqual(store.problems(), []);
  for (const run of runs) assert.deepEqual(store.get(run.id), JSON.parse(JSON.stringify(run)));
});

test('a run with damaged repositories or folder ids is reported and not loaded', (t) => {
  const dir = runsDir(t);
  const pair = [repoEntry('be'), repoEntry('fe')];
  const withSecond = (extra: object) => ({ repos: [pair[0], { ...pair[1], ...extra }] });
  const files: Record<string, object> = {
    good: { repos: pair, folderIds: { 'C:/wt/run': '1-2' } },
    object: { repos: {} }, empty: { repos: [] }, one: { repos: [pair[0]] }, entry: { repos: [pair[0], 'fe'] },
    id: withSecond({ repoId: '../fe' }), key: withSecond({ repoKey: undefined }), path: withSecond({ repoPath: 1 }), state: withSecond({ state: 'gone' }),
    twice: withSecond({ repoId: 'be' }), worktree: withSecond({ worktree: 1 }), head: withSecond({ confirmedHead: null }),
    folders: { repos: pair, folderIds: ['1-2'] }, folder: { repos: pair, folderIds: { 'C:/wt/run': 12 } },
  };
  for (const [id, extra] of Object.entries(files)) fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ ...makeRun(id), ...extra }));
  const store = new RunStore(dir);
  assert.deepEqual(store.list().map((r) => r.id), ['good']);
  assert.deepEqual(store.problems().sort(), Object.keys(files).filter((id) => id !== 'good').map((id) => `실행 파일을 읽지 못함: ${id}.json`).sort());
});

test('a run with photos loads as it is, and so does one from before them', (t) => {
  const dir = runsDir(t);
  const photo: Photo = { id: 'p1', mimeType: 'image/png', size: 11 };
  const said = { nodeId: 'design', role: 'user' as const, text: '', at: 1, attemptId: 'a1' };
  const rejected = { nodeId: 'design', visit: 1, action: 'reject', active: true, at: 2 };
  const runs = [
    makeRun('photos', { instructionPhotos: [photo], chat: [{ ...said, photos: [photo] }], decisions: [{ ...rejected, photos: [photo], artifactId: 'doc' }] }),
    makeRun('before', { chat: [said], decisions: [rejected] }),
  ];
  for (const run of runs) fs.writeFileSync(path.join(dir, run.id + '.json'), JSON.stringify(run));
  const store = new RunStore(dir);
  assert.deepEqual(store.problems(), []);
  for (const run of runs) assert.deepEqual(store.get(run.id), run);
});

test('a run with damaged photos or a damaged artifact id is reported and not loaded', (t) => {
  const dir = runsDir(t);
  const photo = { id: 'p1', mimeType: 'image/png', size: 11 };
  const damaged: Record<string, unknown> = {
    id: [photo, { ...photo, id: '../x' }], type: [{ ...photo, mimeType: 'image/svg+xml' }], inherited: [{ ...photo, mimeType: 'constructor' }],
    size: [{ ...photo, size: '11' }], object: { 0: photo }, entry: ['p1'], none: null,
  };
  const places: Record<string, (photos: unknown) => object> = {
    request: (photos) => ({ instructionPhotos: photos }),
    chat: (photos) => ({ chat: [{ nodeId: 'design', role: 'user', text: 'hi', at: 1, attemptId: 'a1', photos }] }),
    decision: (photos) => ({ decisions: [{ nodeId: 'design', visit: 1, action: 'reject', active: true, at: 1, photos }] }),
  };
  const files: Record<string, object> = {
    artifact: { decisions: [{ nodeId: 'design', visit: 1, action: 'reject', active: true, at: 1, artifactId: 3 }] },
  };
  for (const [place, extra] of Object.entries(places)) {
    for (const [name, photos] of Object.entries(damaged)) files[`${place}-${name}`] = extra(photos);
  }
  for (const [id, extra] of Object.entries(files)) fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ ...makeRun(id), ...extra }));
  const store = new RunStore(dir);
  assert.deepEqual(store.list().map((r) => r.id), []);
  assert.deepEqual(store.problems().sort(), Object.keys(files).map((id) => `실행 파일을 읽지 못함: ${id}.json`).sort());
});
