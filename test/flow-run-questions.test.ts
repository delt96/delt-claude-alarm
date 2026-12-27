// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentResult } from '../src/flow/agents.js';
import type { AgentHandle, FlowRun, RunQuestion } from '../src/flow/types.js';
import { FakeAgent, deferred, rejectsWith, setup, settle, type Fixture, type SetupOptions } from './helpers/flow-engine-fixture.js';

const ASK = { text: '왜 이렇게 했나요?', ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX = { ...ASK, ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const GEMINI = { ...ASK, ai: 'gemini', model: 'gemini-4-neon-low' } as const;
const HANDLE: AgentHandle = { kind: 'process', pid: 4242, parentPid: 1, creationTime: 'then' };

async function finished(t: TestContext, opts?: SetupOptions): Promise<{ fx: Fixture; id: string }> {
  const fx = setup(t, opts);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.until(id, (r) => r.finishedAt !== undefined);
  await fx.waitFor(() => !fx.engine.hasLiveWork());
  return { fx, id };
}

const settled = (fx: Fixture, id: string) => fx.until(id, (r) => r.questions !== undefined && r.questions.at(-1)!.status !== 'running');

async function answered(fx: Fixture, id: string, input: Parameters<Fixture['engine']['askRun']>[1] = ASK): Promise<FlowRun> {
  await fx.engine.askRun(id, input);
  return settled(fx, id);
}

function holdQuestion(fx: Fixture, over: Partial<AgentResult> = {}): void {
  fx.agent.script = (req, role) => (role === 'question' ? FakeAgent.untilAborted(req, over) : undefined);
}

const leftQuestion = (over: Partial<RunQuestion> = {}): RunQuestion => ({
  ...ASK, id: 'q1', at: 1, status: 'running', read: { code: 'repo', changes: 'none' }, termination: 'running', handles: [HANDLE], ...over,
});

const changesFile = (fx: Fixture, id: string) => path.join(fx.runDir, id, 'question', 'changes.diff');
const outside = (dir: string, folder: string) => path.relative(folder, dir).startsWith('..');
const limits = (fiveHour: number, sevenDay: number) => ({
  fiveHour: { usedPercent: fiveHour, resetsAt: null }, sevenDay: { usedPercent: sevenDay, resetsAt: null }, updatedAt: 0,
});

test('a question is answered by a call that only reads, and the result of the run stays', async (t) => {
  const { fx, id } = await finished(t);
  const { questions: _, rev: _r, updatedAt: _u, ...before } = fx.get(id);
  const asked = await fx.engine.askRun(id, ASK);
  const run = await fx.until(id, (r) => r.questions?.at(-1)?.status === 'done');
  const call = fx.agent.calls.at(-1)!;
  assert.deepEqual([call.writes, call.fullAccess, call.cwd, call.threadRef, call.timeoutMs], [false, false, run.worktree, undefined, 20 * 60_000]);
  assert.deepEqual(call.readDirs, [path.dirname(changesFile(fx, id)), run.docDirPath]);
  assert.deepEqual(run.questions!.map((q) => [q.id, q.read.code, q.termination]), [[asked, 'worktree', 'confirmed']]);
  assert.match(run.questions![0].answer!, /^question answer/);
  assert.ok(run.questions![0].endedAt! > run.questions![0].at);
  const { questions: _q, rev: _r2, updatedAt: _u2, ...after } = run;
  assert.deepEqual(after, before);
});

test('another run can use the repository while a question is being answered', async (t) => {
  const { fx, id } = await finished(t);
  holdQuestion(fx);
  await fx.engine.askRun(id, ASK);
  await rejectsWith(fx.engine.askRun(id, ASK), 'conflict', /앞의 질문에 답하는 중/);
  await rejectsWith(fx.engine.cleanup(id), 'conflict', /질문에 답하는 중/);
  assert.equal(fx.engine.hasLiveWork(), true);
  assert.equal((await fx.start()).status, 'running');
});

test('a cleanup and a question at the same moment do not cross', async (t) => {
  const { fx, id } = await finished(t);
  const gate = deferred();
  fx.limitGate.current = gate.promise;
  const asking = fx.engine.askRun(id, ASK);
  await rejectsWith(fx.engine.cleanup(id), 'conflict', /다른 요청을 처리하는 중/);
  gate.resolve();
  await asking;
  await settled(fx, id);
  const cleaning = fx.engine.cleanup(id);
  await rejectsWith(fx.engine.askRun(id, ASK), 'conflict', /다른 요청을 처리하는 중/);
  await cleaning;
});

test('a restart ends the question and what is left of its call', async (t) => {
  const { fx, id } = await finished(t);
  await fx.engine.stop();
  fx.store.update(id, (r) => { r.questions = [leftQuestion()]; });
  fs.mkdirSync(path.dirname(changesFile(fx, id)), { recursive: true });
  fs.writeFileSync(changesFile(fx, id), 'left');
  let alive = true;
  const fx2 = fx.restart({ confirmEnded: async () => (alive ? 'running' : 'ended'), endHandle: async () => { alive = false; } });
  await fx2.engine.recover();
  const [q] = fx2.get(id).questions!;
  assert.deepEqual([q.status, q.error, q.termination], ['failed', '허브 재시작으로 끊김', 'confirmed']);
  assert.equal(typeof q.endedAt, 'number');
  assert.equal(fs.existsSync(changesFile(fx, id)), false);
  await fx2.engine.askRun(id, ASK);
});

test('a question cut before its call reported a handle can be asked again, and holds back the cleanup', async (t) => {
  const { fx, id } = await finished(t);
  await fx.engine.stop();
  fx.store.update(id, (r) => { r.questions = [leftQuestion({ handles: [] })]; });
  const fx2 = fx.restart();
  await fx2.engine.recover();
  const [q] = fx2.get(id).questions!;
  assert.deepEqual([q.status, q.termination], ['failed', 'unconfirmed']);
  await rejectsWith(fx2.engine.cleanup(id), 'conflict', /종료를 확인하지 못한/);
  assert.equal((await answered(fx2, id)).questions!.at(-1)!.status, 'done');
});

test('a call left unconfirmed is looked at again at every restart', async (t) => {
  const { fx, id } = await finished(t);
  await fx.engine.stop();
  fx.store.update(id, (r) => { r.questions = [leftQuestion({ status: 'stopped', termination: 'unconfirmed' })]; });
  const fx2 = fx.restart();
  await fx2.engine.recover();
  const [q] = fx2.get(id).questions!;
  assert.deepEqual([q.status, q.termination, q.error], ['stopped', 'confirmed', undefined]);
});

test('stopping the hub cuts the question and waits for its call, and an answer that made it is kept', async (t) => {
  for (const made of [false, true]) {
    const { fx, id } = await finished(t);
    holdQuestion(fx, made ? { status: 'completed', text: '늦은 답', error: null } : {});
    await fx.engine.askRun(id, ASK);
    const stopping = fx.engine.stop();
    const [cut] = fx.get(id).questions!;
    assert.deepEqual([cut.status, cut.error], ['failed', '허브 재시작으로 끊김']);
    await stopping;
    const [q] = fx.get(id).questions!;
    assert.deepEqual([q.status, q.answer, q.error, q.termination],
      made ? ['done', '늦은 답', undefined, 'confirmed'] : ['failed', undefined, '허브 재시작으로 끊김', 'confirmed']);
  }
});

test('a hub that stops while a question is being prepared calls no AI and saves nothing', async (t) => {
  const { fx, id } = await finished(t);
  const gate = deferred();
  fx.limitGate.current = gate.promise;
  const calls = fx.agent.calls.length;
  const asking = rejectsWith(fx.engine.askRun(id, ASK), 'conflict', /멈춰 있음/);
  await fx.engine.stop();
  gate.resolve();
  await asking;
  assert.equal(fx.agent.calls.length, calls);
  assert.equal(fx.get(id).questions, undefined);
});

test('a run that only stopped is not asked', async (t) => {
  const fx = setup(t);
  fx.agent.script = (_req, role) => (role === 'implement' ? { status: 'failed', text: null, error: '빌드 실패' } : undefined);
  const { id } = await fx.start();
  await rejectsWith(fx.engine.askRun(id, ASK), 'conflict', /끝난 실행에만 물을 수 있음/);
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  await rejectsWith(fx.engine.askRun(id, ASK), 'conflict', /끝난 실행에만 물을 수 있음/);
  await fx.engine.resolve(id, 'implement', 'abort');
  assert.equal((await answered(fx, id)).questions![0].status, 'done');

  const other = await fx.start();
  await fx.pauseOf(other.id, 'chat');
  await fx.engine.cancel(other.id);
  assert.equal((await answered(fx, other.id)).questions![0].status, 'done');
});

test('a question without words or with a model that cannot be used is refused', async (t) => {
  const { fx, id } = await finished(t);
  await rejectsWith(fx.engine.askRun(id, { ...ASK, text: ' \n' }), 'bad_request', /비어 있음/);
  await rejectsWith(fx.engine.askRun(id, { ...ASK, model: 'gone-m' }), 'bad_request', /^질문\(claude\).*gone-m/);
  fx.setPolicy({ disabledAis: ['codex'] });
  await rejectsWith(fx.engine.askRun(id, CODEX), 'bad_request', /꺼져 있음/);
  await rejectsWith(fx.engine.askRun('nope', ASK), 'not_found');
  assert.equal(fx.get(id).questions, undefined);
});

test('a model over its limit is not called', async (t) => {
  const { fx, id } = await finished(t);
  const calls = fx.agent.calls.length;
  fx.limitValues.codex = limits(90, 10);
  await rejectsWith(fx.engine.askRun(id, CODEX), 'conflict', /Codex 5시간 90% 사용/);
  fx.limitValues.codex = limits(10, 100);
  await rejectsWith(fx.engine.askRun(id, CODEX), 'conflict', /Codex 주간 100% 사용/);
  assert.equal(fx.agent.calls.length, calls);
  assert.equal(fx.get(id).questions, undefined);
  assert.equal((await answered(fx, id)).questions![0].status, 'done');
});

test('a cleaned up run is answered from the repository, one that is off the list from its record', async (t) => {
  const { fx, id } = await finished(t);
  const { worktree } = fx.get(id);
  await fx.engine.cleanup(id);
  // The fake leaves the folder on disk, as a cleanup that broke off would.
  const first = (await answered(fx, id)).questions![0];
  assert.deepEqual([first.read.code, first.read.changes, fx.agent.calls.at(-1)!.cwd], ['repo', 'whole', fs.realpathSync.native(fx.repo)]);

  fx.setPolicy({ repos: [] });
  fx.wt.diffRange = async () => { throw new Error('git must not run here'); };
  const gone = (await answered(fx, id)).questions![1];
  const call = fx.agent.calls.at(-1)!;
  assert.deepEqual([gone.status, gone.read.code, gone.read.changes], ['done', 'gone', 'lost']);
  assert.ok(outside(call.cwd, fx.repo) && outside(call.cwd, worktree!));
  assert.ok(fs.existsSync(call.cwd));
});

test('a folder that a cleanup left behind is not taken for the code of the run', async (t) => {
  const { fx, id } = await finished(t);
  const { worktree } = fx.get(id);
  fx.store.update(id, (r) => { r.lastCommit = fx.wt.head; });
  assert.ok(fs.existsSync(worktree!));
  fx.wt.refused.add('diffSince');
  const [q] = (await answered(fx, id)).questions!;
  assert.deepEqual([q.read.code, q.read.changes], ['repo', 'whole']);
});

test('Codex is told that it cannot read files', async (t) => {
  const { fx, id } = await finished(t);
  const { worktree } = fx.get(id);
  const [q] = (await answered(fx, id, CODEX)).questions!;
  const call = fx.agent.calls.at(-1)!;
  assert.deepEqual([q.read.code, q.read.changes], ['ai', 'whole']);
  assert.ok(outside(call.cwd, fx.repo) && outside(call.cwd, worktree!));
  assert.match(call.brief, /파일을 읽을 수 없다/);
  assert.match(call.brief, /DIFF base0/);
  assert.doesNotMatch(call.brief, /changes\.diff/);
});

test('what was cut is told by what the AI can see', async (t) => {
  const { fx, id } = await finished(t);
  fx.wt.uncommitted = 'x'.repeat(30_000);
  assert.equal((await answered(fx, id, CODEX)).questions!.at(-1)!.read.changes, 'cut');
  assert.equal((await answered(fx, id)).questions!.at(-1)!.read.changes, 'whole');
  fx.wt.uncommitted = 'x'.repeat(2_100_000);
  assert.equal((await answered(fx, id)).questions!.at(-1)!.read.changes, 'cut');
});

test('documents that cannot be read are counted', async (t) => {
  const { fx, id } = await finished(t);
  assert.equal((await answered(fx, id)).questions![0].read.docsMissing, undefined);
  const active = fx.get(id).artifacts.filter((a) => a.active);
  fs.rmSync(active[0].file);
  assert.equal((await answered(fx, id)).questions![1].read.docsMissing, 1);
  fx.setPolicy({ docDirs: [] });
  assert.equal((await answered(fx, id)).questions![2].read.docsMissing, active.length);
  assert.deepEqual(fx.agent.calls.at(-1)!.readDirs, [path.dirname(changesFile(fx, id))]);
});

test('the next question knows the answer before it', async (t) => {
  const { fx, id } = await finished(t);
  fx.agent.script = (_req, role) => (role === 'question' ? { text: '파일이 커서 나눴습니다' } : undefined);
  await answered(fx, id);
  await answered(fx, id, { ...ASK, text: '그럼 몇 개인가요?' });
  const { brief } = fx.agent.calls.at(-1)!;
  assert.match(brief, /왜 이렇게 했나요\?[^]*파일이 커서 나눴습니다[^]*# 질문\n그럼 몇 개인가요\?$/);
});

test('stopping ends the call, and an answer that made it is kept', async (t) => {
  const { fx, id } = await finished(t);
  const stopped = async (over: Partial<AgentResult>) => {
    holdQuestion(fx, over);
    const asked = await fx.engine.askRun(id, ASK);
    fx.engine.stopQuestion(id, asked);
    const run = await settled(fx, id);
    assert.throws(() => fx.engine.stopQuestion(id, asked), (err: any) => err.code === 'conflict' && err.message === '이미 끝난 질문');
    return run.questions!.at(-1)!;
  };
  const none = await stopped({});
  assert.deepEqual([none.status, none.answer, none.error, none.termination], ['stopped', undefined, undefined, 'confirmed']);
  const made = await stopped({ status: 'completed', text: '다 쓴 답', error: null });
  assert.deepEqual([made.status, made.answer], ['done', '다 쓴 답']);
  assert.throws(() => fx.engine.stopQuestion(id, 'nope'), (err: any) => err.code === 'not_found');
  assert.throws(() => fx.engine.stopQuestion('nope', 'q'), (err: any) => err.code === 'not_found');
});

test('a stopped call keeps its answer only when the runner says it was whole', async (t) => {
  const { fx, id } = await finished(t);
  for (const model of [ASK, CODEX]) {
    for (const wholeAnswer of [true, false, undefined]) {
      holdQuestion(fx, { status: 'interrupted', text: '글', wholeAnswer });
      fx.engine.stopQuestion(id, await fx.engine.askRun(id, model));
      const q = (await settled(fx, id)).questions!.at(-1)!;
      assert.deepEqual([q.status, q.answer], wholeAnswer ? ['done', '글'] : ['stopped', undefined]);
    }
  }
});

test('a whole answer that came before the time limit is kept', async (t) => {
  const { fx, id } = await finished(t);
  for (const wholeAnswer of [true, false, undefined]) {
    fx.agent.script = (_req, role) => (role === 'question' ? { status: 'timedOut', text: '글', error: null, wholeAnswer } : undefined);
    const q = (await answered(fx, id)).questions!.at(-1)!;
    assert.deepEqual([q.status, q.answer, q.error], wholeAnswer ? ['done', '글', undefined] : ['failed', undefined, 'AI 호출 시간 초과']);
  }
});

test('Gemini gets a brief that it can see whole, the others get theirs as it is', async (t) => {
  const { fx, id } = await finished(t);
  const text = '가'.repeat(50_000);
  fx.store.update(id, (r) => { r.questions = [1, 2, 3].map((at) => leftQuestion({ id: `old${at}`, at, text, status: 'done', answer: text, termination: 'confirmed' })); });
  const sizes: number[] = [];
  for (const role of [ASK, GEMINI]) {
    assert.equal((await answered(fx, id, { ...role, text })).questions!.at(-1)!.status, 'done');
    const { brief } = fx.agent.calls.at(-1)!;
    assert.ok(brief.endsWith(`# 질문\n${text}`));
    sizes.push(Buffer.byteLength(brief));
  }
  assert.ok(sizes[0] > 170_000 && sizes[1] <= 170_000, String(sizes));
});

test('a question that is too long for Gemini is refused before anything is saved', async (t) => {
  const { fx, id } = await finished(t);
  const text = '가'.repeat(60_000);
  const calls = fx.agent.calls.length;
  const { rev } = fx.get(id);
  await rejectsWith(fx.engine.askRun(id, { ...GEMINI, text }), 'bad_request', /질문이 너무 길어 Gemini/);
  assert.deepEqual([fx.get(id).questions, fx.get(id).rev, fx.agent.calls.length], [undefined, rev, calls]);
  assert.equal(fs.existsSync(path.dirname(changesFile(fx, id))), false);
  assert.equal((await answered(fx, id, { ...ASK, text })).questions![0].status, 'done');
});

test('a question the person stopped stays stopped when the hub stops before its call ends', async (t) => {
  const { fx, id } = await finished(t);
  const end = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'question' ? end.promise : undefined);
  fx.engine.stopQuestion(id, await fx.engine.askRun(id, ASK));
  const stopping = fx.engine.stop();
  const cut = fx.get(id).questions![0];
  assert.deepEqual([cut.status, cut.error, typeof cut.endedAt], ['stopped', undefined, 'number']);
  end.resolve({ status: 'interrupted', text: null });
  await stopping;
  const q = fx.get(id).questions![0];
  assert.deepEqual([q.status, q.error, q.termination], ['stopped', undefined, 'confirmed']);
});

test('a call whose end is not known holds back the cleanup until it is released', async (t) => {
  const { fx, id } = await finished(t, { confirmEnded: async () => 'unknown' });
  fx.agent.script = (req, role) => {
    if (role !== 'question') return undefined;
    req.onHandle(HANDLE);
    return { status: 'timedOut', text: null, terminationConfirmed: false };
  };
  const run = await answered(fx, id);
  const [q] = run.questions!;
  assert.deepEqual([q.status, q.error, q.termination, q.handles], ['failed', 'AI 호출 시간 초과', 'unconfirmed', [HANDLE]]);
  await rejectsWith(fx.engine.cleanup(id), 'conflict', /종료를 확인하지 못한 AI 호출이 있어/);
  await fx.engine.decide(id, { nodeId: 'implement', visit: run.pauseSeq, action: 'release' });
  const released = fx.get(id);
  assert.equal(released.questions![0].termination, 'abandoned');
  assert.equal(released.decisions.at(-1)!.action, 'release');
  assert.equal(released.steps.implement.retryBlockedReason, undefined);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: run.pauseSeq, action: 'release' }), 'bad_request', /해제할 것이 없음/);
  await fx.engine.cleanup(id);
  assert.deepEqual(fx.wt.removed, [id]);
});

test('a question that is being answered is not released', async (t) => {
  const { fx, id } = await finished(t);
  holdQuestion(fx);
  await fx.engine.askRun(id, ASK);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: fx.get(id).pauseSeq, action: 'release' }), 'bad_request', /해제할 것이 없음/);
});

test('the file with the changes is gone after the answer', async (t) => {
  const { fx, id } = await finished(t);
  const file = changesFile(fx, id);
  let seen = '';
  fx.agent.script = (req, role) => {
    if (role !== 'question') return undefined;
    assert.ok(req.brief.includes(file));
    seen = fs.readFileSync(file, 'utf8');
    return undefined;
  };
  assert.equal((await answered(fx, id)).questions![0].status, 'done');
  assert.match(seen, /^DIFF base0/);
  assert.equal(fs.existsSync(file), false);
});

test('a file with the changes that cannot be deleted does not change the answer', async (t) => {
  const { fx, id } = await finished(t);
  const file = changesFile(fx, id);
  fx.agent.script = (_req, role) => {
    if (role !== 'question') return undefined;
    fs.rmSync(file);
    fs.mkdirSync(path.join(file, 'held'), { recursive: true });
    return undefined;
  };
  assert.equal((await answered(fx, id)).questions![0].status, 'done');
  assert.equal(fs.existsSync(file), true);
});

test('an empty answer is a failure that names the refused tool', async (t) => {
  const { fx, id } = await finished(t);
  const failure = async (over: Partial<AgentResult>) => {
    fx.agent.script = (_req, role) => (role === 'question' ? over : undefined);
    const q = (await answered(fx, id)).questions!.at(-1)!;
    return [q.status, q.error];
  };
  assert.deepEqual(await failure({ text: ' ', denied: [{ tool: 'Bash', detail: '' }] }), ['failed', '거부된 도구를 쓰려 함: Bash (AI 답이 비어 있음)']);
  assert.deepEqual(await failure({ text: '반쯤', status: 'failed', error: '연결 끊김' }), ['failed', '연결 끊김']);
  assert.deepEqual(await failure({ text: null, status: 'failed' }), ['failed', 'AI 호출 실패']);
});

function refuseWrites(fx: Fixture) {
  const update = fx.store.update.bind(fx.store);
  const box = { refusing: true, refused: 0 };
  fx.store.update = (id, mutate) => {
    if (!box.refusing) return update(id, mutate);
    box.refused += 1;
    throw new Error('disk full');
  };
  return box;
}

test('an answer whose saving was refused is saved as soon as it can be', async (t) => {
  const { fx, id } = await finished(t);
  const answer = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'question' ? answer.promise : undefined);
  await fx.engine.askRun(id, ASK);
  const box = refuseWrites(fx);
  answer.resolve({ text: '답' });
  await fx.waitFor(() => box.refused > 0);
  assert.equal(fx.engine.hasLiveWork(), true);
  box.refusing = false;
  const [q] = (await settled(fx, id)).questions!;
  assert.deepEqual([q.status, q.answer, q.termination], ['done', '답', 'confirmed']);
  await fx.waitFor(() => !fx.engine.hasLiveWork());
});

test('a hub that stops while an answer cannot be saved still ends, and the restart clears the question', async (t) => {
  const { fx, id } = await finished(t);
  const answer = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'question' ? answer.promise : undefined);
  await fx.engine.askRun(id, ASK);
  const box = refuseWrites(fx);
  answer.resolve({ text: '답' });
  await fx.waitFor(() => box.refused > 0);
  await fx.engine.stop();
  assert.equal(fx.engine.hasLiveWork(), false);
  const fx2 = fx.restart();
  await fx2.engine.recover();
  assert.equal(fx2.get(id).questions![0].status, 'failed');
});

test('a question that cannot be saved calls no AI and leaves no file', async (t) => {
  const { fx, id } = await finished(t);
  const calls = fx.agent.calls.length;
  refuseWrites(fx);
  await assert.rejects(fx.engine.askRun(id, ASK), /disk full/);
  await settle();
  assert.equal(fx.agent.calls.length, calls);
  assert.equal(fs.existsSync(changesFile(fx, id)), false);
  assert.equal(fx.engine.hasLiveWork(), false);
});

async function finishedWithPhotos(t: TestContext): Promise<{ fx: Fixture; id: string; files: string[] }> {
  const fx = setup(t);
  const { id } = await fx.start({ photos: [fx.attach('one'), fx.attach('two')] });
  await fx.confirmChat(id);
  await fx.until(id, (r) => r.finishedAt !== undefined);
  await fx.waitFor(() => !fx.engine.hasLiveWork());
  return { fx, id, files: fx.get(id).instructionPhotos!.map((photo) => fx.photos.file(id, photo)) };
}

test('a question is given the photos of the run and may open their folder', async (t) => {
  const { fx, id, files } = await finishedWithPhotos(t);
  await answered(fx, id, CODEX);
  const call = fx.agent.calls.at(-1)!;
  assert.equal(call.readDirs.at(-1), fx.photos.folder(id));
  assert.ok(call.brief.includes(`- 사진 1: ${files[0]}\n- 사진 2: ${files[1]}\n\n# `), call.brief);
  assert.match(call.brief, /저장소는 읽을 수 없지만 붙인 사진은 열 수 있다/);
});

test('a photo that is gone is named as such and the question goes on', async (t) => {
  const { fx, id, files } = await finishedWithPhotos(t);
  fs.rmSync(files[1]);
  assert.equal((await answered(fx, id, CODEX)).questions!.at(-1)!.status, 'done');
  const one = fx.agent.calls.at(-1)!;
  assert.match(one.brief, /저장소는 읽을 수 없지만 붙인 사진은 열 수 있다/);
  assert.ok(one.brief.includes(`- 사진 1: ${files[0]}\n- 사진 2: ${files[1]} (파일이 없음)`), one.brief);
  assert.ok(one.readDirs.includes(fx.photos.folder(id)));

  fs.rmSync(fx.photos.folder(id), { recursive: true });
  assert.equal((await answered(fx, id, CODEX)).questions!.at(-1)!.status, 'done');
  const none = fx.agent.calls.at(-1)!;
  assert.equal(none.brief.match(/ \(파일이 없음\)/g)?.length, 2);
  assert.match(none.brief, /파일을 읽을 수 없다\. 아래 기록만 보고 답한다\./);
  assert.ok(!none.readDirs.includes(fx.photos.folder(id)), JSON.stringify(none.readDirs));
});
