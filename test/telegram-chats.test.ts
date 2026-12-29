import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FlowRun, Pause, StepNode } from '../src/flow/types.js';
import { TelegramChats } from '../src/hub/telegram-chats.js';
import type { RoutineFlow, RoutineResult, RoutineSpot } from '../src/hub/telegram-doc.js';
import { FakeRoutineBot } from './helpers/routine-telegram.js';

const SECRET = '본문에만 있는 질문';
const LONG = Array.from({ length: 600 }, (_, i) => `${i + 1}번째 줄 내용입니다`).join('\n');
const STALE = '이미 지난 대화 메시지입니다. 가장 최근 메시지에 답장해 주세요.';
const ANSWERING = 'AI 답을 기다리는 중입니다.';
const OVER = '이미 끝난 대화입니다.';
const DASHBOARD = '작업 루틴에는 대시보드에서 답하세요.';
const GROUP = '그룹 채팅에서는 텔레그램으로 대화할 수 없습니다. 대시보드에서 처리하세요.';
const CHANGED = '화면이 바뀌었습니다. 최신 버튼을 눌러 주세요.';
const CONFIRM = '✅ 대화 확정';
const BACK = '◀ 돌아가기';

const node = (id: string, kind: StepNode['kind'], label: string): StepNode => ({ id, kind, label, x: 0, y: 0 });

/** A run that keeps the rules of the engine for conversation steps. */
class FakeRun {
  private visit = 0;
  private clock = 100;
  readonly run: FlowRun;

  constructor(private readonly changed: (run: FlowRun) => void, id = 'run1') {
    this.run = {
      id, defId: 'mine', defName: '내 작업 방식', repoId: 'sample', repoKey: 'sample', current: 'talk', status: 'running', chat: [], decisions: [],
      steps: { talk: { nodeId: 'talk', status: 'running', startedAt: this.clock }, more: { nodeId: 'more', status: 'pending' }, plan: { nodeId: 'plan', status: 'pending' } },
      definition: {
        id: 'mine', name: '내 작업 방식', preset: false,
        nodes: [node('talk', 'chat', '요구 정리'), node('more', 'chat', '추가 대화'), node('plan', 'write', '계획 작성')],
        edges: [{ from: 'talk', to: 'more', kind: 'next' }, { from: 'more', to: 'plan', kind: 'next' }],
      },
    } as unknown as FlowRun;
  }

  tell = () => this.changed(structuredClone(this.run));

  pause(pause: Record<string, unknown>, nodeId = this.run.current!) {
    const step = this.run.steps[nodeId];
    step.status = 'awaiting';
    step.pause = { ...pause, visit: ++this.visit } as unknown as Pause;
    this.tell();
    return this.visit;
  }

  says(text: string | null = SECRET) {
    if (text !== null) this.run.chat.push({ nodeId: this.run.current!, role: 'ai', text, at: ++this.clock, attemptId: 'a' });
    return this.pause({ kind: 'chat' });
  }

  user(text: string, via?: 'telegram') {
    this.run.chat.push({ nodeId: this.run.current!, role: 'user', text, at: ++this.clock, attemptId: '', ...(via && { via }) });
    this.go();
  }

  confirm(via?: 'telegram') {
    const nodeId = this.run.current!;
    this.run.decisions.push({ nodeId, visit: this.run.steps[nodeId].pause!.visit, action: 'confirm', active: true, at: ++this.clock, ...(via && { via }) });
    this.go();
  }

  enter(nodeId: string) {
    this.run.steps[this.run.current!].status = 'done';
    this.run.current = nodeId;
    Object.assign(this.run.steps[nodeId], { status: 'running', startedAt: ++this.clock });
    this.tell();
  }

  cancel() {
    this.run.finishedAt = ++this.clock;
    delete this.run.steps[this.run.current!].pause;
    this.tell();
  }

  private go() {
    const step = this.run.steps[this.run.current!];
    delete step.pause;
    step.status = 'running';
    this.tell();
  }
}

class FakeFlow implements RoutineFlow {
  recovered: Promise<void> = Promise.resolve();
  readonly runs: FakeRun[] = [];
  readonly sends: Array<{ spot: RoutineSpot; text: string; photo?: string }> = [];
  readonly confirms: RoutineSpot[] = [];
  /** Answers given instead of what the engine would do */
  readonly refusals: RoutineResult[] = [];

  readRun = (runId: string) => structuredClone(this.runs.find(({ run }) => run.id === runId)?.run ?? null);
  openRuns = () => this.runs.filter(({ run }) => run.finishedAt === undefined).map(({ run }) => structuredClone(run));

  private act(spot: RoutineSpot, job: (run: FakeRun) => void): RoutineResult {
    const refusal = this.refusals.shift();
    if (refusal) return refusal;
    const found = this.runs.find(({ run }) => run.id === spot.runId)!;
    const pause = found.run.steps[spot.nodeId].pause;
    if (pause?.kind !== 'chat' || pause.visit !== spot.visit) return { ok: false, error: '정지가 바뀌었음' };
    job(found);
    return { ok: true };
  }

  async chatSend(spot: RoutineSpot, text: string, photo?: Buffer) {
    this.sends.push({ spot, text, ...(photo && { photo: photo.toString() }) });
    return this.act(spot, (run) => run.user(text, 'telegram'));
  }

  async chatConfirm(spot: RoutineSpot) {
    this.confirms.push(spot);
    return this.act(spot, (run) => run.confirm('telegram'));
  }

  private never(): never {
    throw new Error('not a part of a conversation');
  }
  readArtifact = () => this.never();
  pushPreview = () => this.never();
  approve = () => this.never();
  reject = () => this.never();
  retest = () => this.never();
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

function gate() {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => { release = resolve; });
  return { closed, release };
}

type Saved = { messages: Array<Record<string, any>>; told: Record<string, string[]> };

async function setup(t: TestContext, { bot = new FakeRoutineBot(), first = false }: { bot?: FakeRoutineBot; first?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-chats-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'telegram-chats.json');
  if (!first) fs.writeFileSync(file, JSON.stringify({ messages: [], told: {} }));
  const flow = new FakeFlow();
  const waits: number[] = [];
  const timers: Array<{ job: () => void; ms: number }> = [];
  const on: { bot: FakeRoutineBot | undefined; flow: FakeFlow | undefined; wait: () => Promise<void> } = { bot, flow, wait: async () => {} };
  const make = () => new TelegramChats(file, {
    bot: () => on.bot, flow: () => on.flow, language: () => 'ko', wait: async (ms) => { waits.push(ms); await on.wait(); },
    later: (job, ms) => { timers.push({ job, ms }); },
  });
  let chats = make();
  const newRun = (id?: string) => {
    const run = new FakeRun((changed) => chats.observe(changed), id);
    flow.runs.push(run);
    return run;
  };
  let query = 0;
  const pressData = async (data: string, messageId: number | undefined, { from = bot, isPrivate = true } = {}) => {
    const queryId = `q${++query}`;
    await chats.press({ queryId, data, messageId, isPrivate, bot: from });
    return bot.answers.find((a) => a.queryId === queryId)?.text;
  };
  const reply = (messageId: number, text: string, over: Partial<Parameters<TelegramChats['reply']>[0]> = {}) =>
    chats.reply({ messageId, buttons: [], incomingId: 900, text, isPrivate: true, bot, ...over });
  return {
    file, flow, bot, on, waits, timers, newRun, pressData, reply,
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')) as Saved,
    tap: (messageId: number, label: string) => pressData(bot.button(messageId, label), messageId),
    /** What was sent as an answer under a reply */
    told: () => bot.sent.filter((m) => m.replyTo !== undefined).map((m) => m.html),
    /** The conversation messages sent, by number */
    asked: (of = bot) => of.sent.filter((m) => m.replyTo === undefined).map((m) => m.messageId),
    get chats() { return chats; },
    /** The former object is left behind with whatever it still waits for. */
    restart() { chats = make(); return chats.reconcile(); },
  };
}

async function waiting(t: TestContext, text: string | null = SECRET, options?: Parameters<typeof setup>[1]) {
  const s = await setup(t, options);
  const run = s.newRun();
  run.says(text);
  await settle();
  return { ...s, run };
}

test('a wait is sent once and a reply goes to the AI', async (t) => {
  const s = await waiting(t);
  assert.deepEqual(s.asked(), [100]);
  assert.match(s.bot.sent[0].html, new RegExp(SECRET));
  s.run.tell();
  await s.chats.reconcile();
  assert.deepEqual(s.asked(), [100]);

  await s.reply(100, '이렇게 해 주세요');
  assert.deepEqual(s.flow.sends, [{ spot: { runId: 'run1', nodeId: 'talk', visit: 1 }, text: '이렇게 해 주세요' }]);
  assert.match(s.bot.screen(100)!.html, new RegExp(`${SECRET}\n\n💬 텔레그램에서 답장함\\.$`));
  assert.equal(s.bot.screen(100)!.keyboard, null);
  assert.equal(s.saved().messages[0].done, true);
  assert.deepEqual(s.told(), []);

  s.run.says('다음 질문');
  await settle();
  assert.equal(s.asked().length, 2);
  assert.doesNotMatch(s.bot.screen(100)!.html, /다음 질문/);
});

test('the state file holds no text of the conversation', async (t) => {
  const s = await waiting(t);
  await s.reply(100, '사용자가 쓴 답', { photo: { fileId: 'photo-file' } });
  s.run.says('AI의 두 번째 글');
  await settle();
  const text = fs.readFileSync(s.file, 'utf8');
  for (const word of [SECRET, '사용자가 쓴 답', 'AI의 두 번째 글', 'photo-file', '요구 정리', '내 작업 방식']) assert.ok(!text.includes(word), word);
});

test('a photo goes with its caption or alone, and later photos of an album are told to wait', async (t) => {
  const s = await waiting(t);
  await Promise.all([
    s.reply(100, '화면입니다', { photo: { fileId: 'p1' }, incomingId: 901 }),
    s.reply(100, '', { photo: { fileId: 'p2' }, incomingId: 902 }),
  ]);
  assert.deepEqual(s.flow.sends.map(({ text, photo }) => [text, photo]), [['화면입니다', 'photo']]);
  assert.deepEqual(s.bot.downloads, [{ fileId: 'p1' }]);
  assert.deepEqual(s.told(), [ANSWERING]);
  assert.equal(s.bot.sent.at(-1)!.replyTo, 902);

  s.run.says();
  await settle();
  await s.reply(s.asked()[1], '', { photo: { fileId: 'p3' } });
  assert.deepEqual([s.flow.sends[1].text, s.flow.sends[1].photo], ['', 'photo']);
});

test('an empty reply and a photo that cannot be downloaded only get the reason', async (t) => {
  const s = await waiting(t);
  await s.reply(100, ' \n');
  s.bot.photo = { ok: false, reason: 'tooLarge' };
  await s.reply(100, '글도 있음', { photo: { fileId: 'p' } });
  assert.deepEqual(s.told(), ['글이나 사진 한 장을 보내 주세요.', '사진을 전달하지 못했습니다: 10MB보다 큽니다']);
  assert.deepEqual(s.flow.sends, []);
  assert.ok(s.bot.screen(100)!.keyboard);
});

test('a reply that finds the run busy is tried again with the same photo', async (t) => {
  const s = await waiting(t);
  const busy: RoutineResult = { ok: false, error: '다른 요청을 처리하는 중', why: 'busy' };
  s.flow.refusals.push(busy, busy);
  await s.reply(100, '답', { photo: { fileId: 'p' } });
  assert.equal(s.flow.sends.length, 3);
  assert.equal(s.bot.downloads.length, 1);
  assert.deepEqual(s.waits, [500, 500]);
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 답장함/);
});

test('a refused reply gets the reason and the message can still be answered', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push({ ok: false, error: '저장 <실패>' });
  await s.reply(100, '답');
  assert.deepEqual(s.told(), ['전달하지 못했습니다: 저장 &lt;실패&gt;']);
  assert.equal(s.flow.sends.length, 1);
  assert.ok(s.bot.screen(100)!.keyboard);

  s.flow.refusals.push(...Array<RoutineResult>(4).fill({ ok: false, error: '바쁨', why: 'busy' }));
  await s.reply(100, '답');
  assert.equal(s.flow.sends.length, 5);
  assert.equal(s.told().at(-1), '전달하지 못했습니다: 바쁨');
  await s.reply(100, '답');
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 답장함/);
});

test('the conversation is confirmed only with the second button', async (t) => {
  const s = await waiting(t);
  await s.tap(100, CONFIRM);
  assert.deepEqual(s.flow.confirms, []);
  assert.match(s.bot.screen(100)!.html, /추가 대화 단계로 넘어갑니다/);
  const confirm = s.bot.button(100, CONFIRM);
  await s.tap(100, BACK);
  assert.match(s.bot.screen(100)!.html, new RegExp(SECRET));

  assert.equal(await s.pressData(confirm, 100), CHANGED);
  assert.deepEqual(s.flow.confirms, []);
  // A press made up for the generation of now, but on the wrong screen
  assert.equal(await s.pressData(s.bot.button(100, CONFIRM).replace(/ok$/, 'c_ok'), 100), CHANGED);
  assert.deepEqual(s.flow.confirms, []);

  await s.tap(100, CONFIRM);
  const last = s.bot.button(100, CONFIRM);
  await Promise.all([s.pressData(last, 100), s.pressData(last, 100)]);
  assert.deepEqual(s.flow.confirms, [{ runId: 'run1', nodeId: 'talk', visit: 1 }]);
  assert.match(s.bot.screen(100)!.html, /✅ 텔레그램에서 대화 확정함\.$/);
  assert.equal(s.bot.screen(100)!.keyboard, null);
  assert.equal(await s.pressData(last, 100), '이미 지난 대화입니다');
});

test('a confirmation the engine refuses can be pressed again', async (t) => {
  const s = await waiting(t);
  await s.tap(100, CONFIRM);
  s.flow.refusals.push({ ok: false, error: '저장 실패' });
  assert.equal(await s.tap(100, CONFIRM), '저장 실패');
  s.flow.refusals.push(...Array<RoutineResult>(4).fill({ ok: false, error: '바쁨', why: 'busy' }));
  assert.equal(await s.tap(100, CONFIRM), '잠시 뒤 다시 눌러 주세요');
  await s.tap(100, CONFIRM);
  assert.match(s.bot.screen(100)!.html, /대화 확정함/);
});

test('a long message is read page by page or as a file, and takes a reply on any screen', async (t) => {
  const s = await waiting(t, LONG);
  await s.tap(100, '📎 파일 받기');
  assert.deepEqual(s.bot.files, [{ filename: '요구 정리-turn-1.md', content: LONG, caption: undefined, replyTo: 100 }]);
  s.bot.fail('document');
  assert.equal(await s.tap(100, '📎 파일 받기'), '전달하지 못했습니다');

  await s.tap(100, '📖 전문 보기');
  const first = s.bot.screen(100)!.html;
  await s.tap(100, '다음 ▶');
  assert.notEqual(s.bot.screen(100)!.html, first);
  const edits = s.bot.edits.length;
  await s.tap(100, s.bot.screen(100)!.keyboard![0][1].text);
  assert.equal(s.bot.edits.length, edits);
  await s.tap(100, '◀ 이전');
  assert.equal(s.bot.screen(100)!.html, first);

  await s.reply(100, '전문을 보다가 답함');
  assert.equal(s.flow.sends.length, 1);
  assert.match(s.bot.screen(100)!.html, /1번째 줄[^]*텔레그램에서 답장함/);
});

test('a reply works on the confirmation screen, and on a wait the AI has not spoken in', async (t) => {
  const s = await waiting(t, null);
  assert.match(s.bot.sent[0].html, /대화를 시작하려면/);
  await s.tap(100, CONFIRM);
  await s.reply(100, '시작합니다');
  assert.equal(s.flow.sends.length, 1);
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 답장함/);
});

test('an earlier message has no working button and says why a reply to it is not taken', async (t) => {
  const s = await waiting(t);
  await s.tap(100, CONFIRM);
  const old = s.bot.button(100, CONFIRM);
  s.run.user('대시보드에서 씀');
  await settle();
  assert.match(s.bot.screen(100)!.html, /대시보드에서 답장함/);
  await s.reply(100, '늦은 답');
  assert.equal(s.told().at(-1), ANSWERING);

  s.run.says('두 번째 질문');
  await settle();
  assert.equal(await s.pressData(old, 100), '이미 지난 대화입니다');
  await s.reply(100, '늦은 답');
  assert.equal(s.told().at(-1), STALE);

  s.run.confirm();
  await settle();
  await s.reply(100, '늦은 답');
  assert.equal(s.told().at(-1), OVER);
  assert.deepEqual([s.flow.sends, s.flow.confirms], [[], []]);
  assert.ok(s.chats.owns(100, '1:111'));
  assert.ok(s.chats.ownsButton(old, '1:111'));
  assert.ok(!s.chats.owns(100, '1:222'));
  assert.ok(!s.chats.ownsButton(old, '1:222'));
});

test('a reply while the run is paused for another reason points to the dashboard', async (t) => {
  const s = await waiting(t);
  s.run.user('답');
  s.run.pause({ kind: 'failure', error: 'C:/secret/path' });
  await settle();
  assert.match(s.bot.screen(100)!.html, /대시보드에서 답장함/);
  await s.reply(100, '또 답');
  assert.deepEqual(s.told(), [DASHBOARD]);
});

test('every conversation step of a routine gets its own messages', async (t) => {
  const s = await waiting(t);
  s.run.confirm();
  s.run.enter('more');
  s.run.says('다른 단계의 질문');
  await settle();
  const [, second] = s.asked();
  assert.match(s.bot.screen(100)!.html, /대시보드에서 대화 확정함/);
  assert.match(s.bot.screen(second)!.html, /추가 대화\n\n다른 단계의 질문/);
  await s.reply(second, '답');
  assert.deepEqual(s.flow.sends.map(({ spot }) => spot), [{ runId: 'run1', nodeId: 'more', visit: 2 }]);

  // A rework brings the run back to the first step, whose confirmation is no longer the last word.
  s.run.run.decisions[0].active = false;
  s.run.enter('talk');
  await s.reply(100, '늦은 답');
  assert.equal(s.told().at(-1), ANSWERING);
  s.run.says('다시 묻는 질문');
  await settle();
  assert.equal(s.asked().length, 3);
});

test('a stopped run closes its message', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, CONFIRM);
  s.run.cancel();
  await settle();
  assert.match(s.bot.screen(100)!.html, /실행이 중단되어 대화를 마쳤습니다\.$/);
  assert.equal(await s.pressData(button, 100), '이미 중단된 실행입니다');
  await s.reply(100, '답');
  assert.deepEqual(s.told(), [OVER]);
  assert.deepEqual(s.saved().told, {});
});

test('a wait that turned into another pause names it without the error', async (t) => {
  const s = await waiting(t);
  s.run.pause({ kind: 'failure', error: 'C:/secret/path' });
  await settle();
  assert.match(s.bot.screen(100)!.html, /진행하지 못했습니다: 실패해서 멈췄습니다$/);
});

test('an edit that failed is made up for by the next press or check', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, CONFIRM);
  s.bot.fail('edit');
  s.run.user('답');
  await settle();
  assert.equal(s.saved().messages[0].done, undefined);
  s.run.tell();
  await settle();
  assert.equal(s.bot.edits.length, 0);
  assert.equal(await s.pressData(button, 100), '이미 지난 대화입니다');
  assert.match(s.bot.screen(100)!.html, /답장함/);
  assert.equal(s.saved().messages[0].done, true);

  s.run.says('둘');
  await settle();
  const second = s.asked()[1];
  s.bot.fail('edit');
  s.run.user('답');
  await settle();
  await s.chats.reconcile();
  assert.equal(s.bot.screen(second)!.keyboard, null);
});

test('a group only gets a notice without the text', async (t) => {
  const s = await waiting(t, SECRET, { bot: new FakeRoutineBot({ key: '1:-5', isPrivate: false }) });
  assert.deepEqual(s.bot.sent, []);
  assert.deepEqual(s.bot.notices, [{ title: '[내 작업 방식] 대화 답을 기다립니다', message: `sample · 요구 정리\n${GROUP}` }]);
  assert.equal(s.saved().messages[0].done, true);

  s.bot.fail('notice');
  s.run.user('답');
  s.run.says();
  await settle();
  assert.equal(s.bot.notices.length, 1);
  await s.chats.reconcile();
  await s.chats.reconcile();
  assert.equal(s.bot.notices.length, 2);
});

test('a message that turns out to be in a group is emptied at once', async (t) => {
  const bot = new FakeRoutineBot();
  bot.sentToPrivate = false;
  bot.fail('edit');
  const s = await waiting(t, SECRET, { bot });
  const button = bot.button(100, CONFIRM);
  assert.equal(s.saved().messages[0].done, undefined);
  assert.equal(await s.pressData(button, 100, { isPrivate: false }), GROUP);
  assert.doesNotMatch(bot.screen(100)!.html, new RegExp(SECRET));
  assert.match(bot.screen(100)!.html, new RegExp(GROUP));
  assert.equal(bot.screen(100)!.keyboard, null);
  assert.equal(s.saved().messages[0].done, true);
});

test('buttons and replies from anywhere but a private chat are refused', async (t) => {
  const s = await waiting(t);
  assert.equal(await s.pressData(s.bot.button(100, CONFIRM), 100, { isPrivate: false }), GROUP);
  await s.reply(100, '답', { isPrivate: false });
  assert.deepEqual(s.told(), [GROUP]);
  assert.deepEqual(s.flow.sends, []);
  assert.equal(s.saved().messages[0].gen, 1);
});

test('only what failed to be sent is sent again: not the waits of before the upgrade or of a time without a bot', async (t) => {
  const s = await setup(t, { first: true });
  const recovery = gate();
  s.flow.recovered = recovery.closed;
  const [before, off, failed] = ['before', 'off', 'failed'].map((id) => s.newRun(id));
  before.says();
  const started = s.chats.reconcile();
  await settle();
  assert.equal(fs.existsSync(s.file), false);
  recovery.release();
  await started;

  s.on.bot = undefined;
  off.says();
  await settle();
  s.on.bot = s.bot;
  s.bot.fail('send');
  failed.says();
  await settle();
  assert.deepEqual(s.asked(), []);
  assert.deepEqual(s.saved().messages.map((m) => [m.runId, m.skipped, m.pendingSend]), [
    ['before', true, undefined], ['off', true, undefined], ['failed', undefined, true],
  ]);

  // Turned off and on again
  s.on.bot = undefined;
  await s.chats.reconcile();
  s.on.bot = s.bot;
  s.bot.fail('send');
  await s.chats.reconcile();
  assert.deepEqual(s.asked(), []);
  await s.restart();
  assert.equal(s.asked().length, 1);
  assert.equal(s.saved().messages.find((m) => m.messageId !== undefined)!.runId, 'failed');
  await s.restart();
  for (const run of [before, off, failed]) run.tell();
  await settle();
  assert.equal(s.asked().length, 1);
});

test('the first start is over even when nothing waited, and a wait of a time the hub was down is sent', async (t) => {
  const s = await setup(t, { first: true });
  await s.chats.reconcile();
  assert.deepEqual(s.saved(), { messages: [], told: {} });
  const run = new FakeRun(() => {});
  s.flow.runs.push(run);
  run.says();
  await s.restart();
  assert.equal(s.asked().length, 1);
});

test('a broken file is taken as a first start', async (t) => {
  const s = await setup(t);
  fs.writeFileSync(s.file, '{"messages": [');
  const run = new FakeRun(() => {});
  s.flow.runs.push(run);
  run.says();
  await s.restart();
  assert.deepEqual(s.asked(), []);
  assert.equal(s.saved().messages[0].skipped, true);
});

test('a wait that ended before its message could be sent is not sent', async (t) => {
  const s = await setup(t);
  s.bot.fail('send');
  const run = s.newRun();
  run.says();
  await settle();
  run.user('대시보드 답');
  await settle();
  assert.equal(s.saved().messages[0].done, true);
  await s.restart();
  assert.deepEqual(s.asked(), []);
});

test('a message answered in the dashboard while it was being sent shows the result', async (t) => {
  const s = await setup(t);
  const held = s.bot.hold('send');
  const run = s.newRun();
  run.says();
  await held.reached;
  run.user('대시보드 답');
  held.release();
  await settle();
  assert.match(s.bot.screen(100)!.html, /대시보드에서 답장함/);
  assert.equal(s.bot.screen(100)!.keyboard, null);
});

for (const [name, lose] of [
  ['the answer was lost', (s: Awaited<ReturnType<typeof setup>>) => { s.bot.lose('send'); }],
  ['the hub stopped before saving the number', (s: Awaited<ReturnType<typeof setup>>) => { s.bot.hold('send'); }],
] as const) {
  test(`a message that arrived although ${name} has no working buttons`, async (t) => {
    const s = await setup(t);
    lose(s);
    const run = s.newRun();
    run.says();
    await settle();
    const button = s.bot.button(100, CONFIRM);
    const buttons = [button];
    assert.equal(s.saved().messages[0].pendingSend, true);

    // On a hub of its own, since the held send keeps the line of the first one busy
    const early = new TelegramChats(s.file, { bot: () => s.bot, flow: () => s.flow, language: () => 'ko' });
    await early.reply({ messageId: 100, buttons, incomingId: 900, text: '답', isPrivate: true, bot: s.bot });
    await early.press({ queryId: 'early', data: button, messageId: 100, isPrivate: true, bot: s.bot });
    assert.deepEqual(s.told(), [DASHBOARD]);
    assert.deepEqual(s.bot.expired, [{ queryId: 'early', messageId: 100 }]);

    await s.restart();
    const [, second] = s.asked();
    assert.ok(s.chats.ownsButton(button, '1:111'));
    await s.pressData(button, 100);
    assert.equal(s.bot.expired.length, 2);
    await s.reply(100, '답', { buttons });
    assert.equal(s.told().at(-1), STALE);
    assert.deepEqual([s.flow.sends, s.flow.confirms], [[], []]);
    assert.equal(s.saved().messages[0].gen, 1);

    await s.reply(second, '답');
    assert.equal(s.flow.sends.length, 1);
  });
}

test('what the former bot still delivers after a change of the chat never reaches the engine', async (t) => {
  const s = await waiting(t);
  await s.tap(100, CONFIRM);
  const button = s.bot.button(100, CONFIRM);
  const other = new FakeRoutineBot({ key: '1:222' });
  s.on.bot = other;
  await s.reply(100, '답');
  await s.pressData(button, 100);
  assert.deepEqual([s.flow.sends, s.flow.confirms, s.told()], [[], [], []]);
  assert.equal(s.bot.expired.length, 1);
  assert.equal(s.saved().messages[0].done, true);
  assert.deepEqual(s.asked(other), []);

  // Back in the first chat the message stays closed.
  s.on.bot = s.bot;
  await s.reply(100, '답');
  assert.deepEqual(s.told(), [DASHBOARD]);
  assert.deepEqual(s.flow.sends, []);
});

test('what arrives while Telegram is off changes nothing, and the message works again afterwards', async (t) => {
  const s = await waiting(t);
  await s.tap(100, CONFIRM);
  const button = s.bot.button(100, CONFIRM);
  const calls = () => [s.bot.sent.length, s.bot.edits.length, s.bot.answers.length, s.bot.expired.length];
  const before = calls();
  s.on.bot = undefined;
  await s.reply(100, '답');
  await s.pressData(button, 100);
  assert.deepEqual(calls(), before);
  assert.deepEqual([s.flow.sends, s.flow.confirms], [[], []]);
  s.on.bot = s.bot;
  await s.pressData(button, 100);
  assert.equal(s.flow.confirms.length, 1);
});

test('input that waited for its turn, a photo or another try is dropped when the settings changed meanwhile', async (t) => {
  for (const next of [undefined, new FakeRoutineBot({ key: '1:222' })]) {
    const turn = await waiting(t);
    const edit = turn.bot.hold('edit');
    const first = turn.tap(100, CONFIRM);
    await edit.reached;
    const queued = [turn.reply(100, '답'), turn.pressData(turn.bot.button(100, CONFIRM), 100)];
    turn.on.bot = next;
    edit.release();
    await Promise.all([first, ...queued]);
    assert.deepEqual([turn.flow.sends, turn.flow.confirms, turn.told()], [[], [], []]);

    const photo = await waiting(t);
    const download = photo.bot.hold('download');
    const reply = photo.reply(100, '답', { photo: { fileId: 'p' } });
    await download.reached;
    photo.on.bot = next;
    download.release();
    await reply;
    assert.deepEqual([photo.flow.sends, photo.told()], [[], []]);

    const busy = await waiting(t);
    busy.flow.refusals.push({ ok: false, error: '바쁨', why: 'busy' });
    busy.on.wait = async () => { busy.on.bot = next; };
    await busy.reply(100, '답');
    assert.equal(busy.flow.sends.length, 1);
    assert.deepEqual(busy.told(), []);
  }
});

test('a chat changed while the hub recovers gets nothing of the conversation', async (t) => {
  for (const restarted of [false, true]) {
    const s = await setup(t);
    const run = s.newRun();
    const recovery = gate();
    if (restarted) {
      s.bot.fail('send');
      run.says();
      await settle();
    }
    s.flow.recovered = recovery.closed;
    const done = restarted ? s.restart() : undefined;
    if (!restarted) run.says();
    await settle();
    const other = new FakeRoutineBot({ key: '1:222' });
    s.on.bot = other;
    recovery.release();
    await done;
    await settle();
    assert.deepEqual([s.asked(), s.asked(other)], [[], []]);
    assert.equal(s.saved().messages[0].done, true);
  }
});

test('Telegram turned off while the hub recovers leaves the message for later', async (t) => {
  const s = await setup(t);
  const recovery = gate();
  s.flow.recovered = recovery.closed;
  const run = s.newRun();
  run.says();
  s.on.bot = undefined;
  recovery.release();
  await settle();
  assert.deepEqual(s.asked(), []);
  assert.equal(s.saved().messages[0].pendingSend, true);
  s.on.bot = s.bot;
  await s.chats.reconcile();
  assert.equal(s.asked().length, 1);
});

test('a wait is not sent again once its message is no longer kept', async (t) => {
  const s = await setup(t);
  s.bot.fail('send');
  const pending = s.newRun('pending');
  pending.says();
  await settle();
  const first = s.newRun('first');
  first.says();
  await settle();
  for (let i = 0; i < 105; i++) s.newRun(`r${i}`).says();
  await settle();
  // What is still to be sent is never dropped, so a burst is only cut down with the next wait.
  s.newRun('last').says();
  await settle();
  const { messages, told } = s.saved();
  assert.equal(messages.length, 100);
  assert.ok(messages.some((m) => m.runId === 'pending'));
  assert.ok(!messages.some((m) => m.runId === 'first'));
  assert.deepEqual(told.first, ['talk:1']);
  const sent = s.asked().length;
  first.tell();
  await settle();
  assert.equal(s.asked().length, sent);
});

test('with routines turned off the buttons stay', async (t) => {
  const s = await waiting(t);
  s.on.flow = undefined;
  assert.equal(await s.tap(100, CONFIRM), '작업 루틴이 꺼져 있습니다');
  await s.reply(100, '답');
  assert.deepEqual(s.told(), ['작업 루틴이 꺼져 있습니다']);
  assert.ok(s.bot.screen(100)!.keyboard);
});

for (const op of ['send', 'notice'] as const) {
  test(`a conversation whose ${op} failed is tried again although its run does not change`, async (t) => {
    const s = await setup(t, { bot: new FakeRoutineBot({ isPrivate: op === 'send' }) });
    s.bot.fail(op, 2);
    s.newRun().says();
    await settle();
    for (const i of [0, 1]) {
      s.timers[i].job();
      await settle();
    }
    assert.deepEqual(s.timers.map(({ ms }) => ms / 1000), [10, 60]);
    assert.equal(op === 'send' ? s.asked().length : s.bot.notices.length, 1);
  });
}
