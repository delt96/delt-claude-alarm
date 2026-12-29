import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FlowRun, Pause, StepNode } from '../src/flow/types.js';
import { approvalEnd, TelegramApprovals } from '../src/hub/telegram-approvals.js';
import type { RoutineFlow, RoutineResult, RoutineSpot } from '../src/hub/telegram-doc.js';
import { FakeRoutineBot } from './helpers/routine-telegram.js';

const SECRET = '본문에만 있는 계획';
const LONG = Array.from({ length: 600 }, (_, i) => `${i + 1}번째 줄 내용입니다`).join('\n');
const NOTICE = { title: '[내 작업 방식] 승인을 기다립니다', message: 'sample · 계획 승인' };
const GROUP = '그룹 채팅에서는 텔레그램으로 승인할 수 없습니다. 대시보드에서 처리하세요.';
const CHANGED = '화면이 바뀌었습니다. 최신 버튼을 눌러 주세요.';
const DASHBOARD = '작업 루틴에는 대시보드에서 답하세요.';
const NO_DOCUMENT = '문서를 읽지 못했습니다. 대시보드에서 확인하세요.';
const USE_BUTTONS = /^버튼으로 골라 주세요\./;
const APPROVED = '이미 승인한 항목입니다';
const APPROVE = '✅ 승인';
const FULL = '📖 전문 보기';
const FILE = '📎 파일 받기';
const BUSY: RoutineResult = { ok: false, error: '다른 요청을 처리하는 중', why: 'busy' };

const node = (id: string, kind: StepNode['kind'], label: string, more: Partial<StepNode> = {}): StepNode => ({ id, kind, label, x: 0, y: 0, ...more });

type Told = Parameters<TelegramApprovals['open']>[0];

/** A run that keeps the rules of the engine for approval steps. */
class FakeRun {
  private visit = 0;
  private clock = 100;
  readonly run: FlowRun;

  constructor(private readonly changed: (run: FlowRun) => void, readonly id = 'run1') {
    const nodes = [
      node('plan', 'write', '계획 작성'), node('ok', 'approve', '계획 승인', { approve: { reworkTo: 'plan' } }), node('build', 'implement', '구현'),
      node('ship', 'approve', '반영 승인', { approve: { reworkTo: 'build' } }), node('push', 'job', '반영', { job: { push: true } } as Partial<StepNode>),
    ];
    this.run = {
      id, defId: 'mine', defName: '내 작업 방식', repoId: 'sample', repoKey: 'sample', current: 'ok', status: 'running', chat: [], decisions: [],
      artifacts: [{ id: 'a1', nodeId: 'plan', version: 1, file: 'plan-v1.md', kind: 'doc', active: true, createdAt: 50 }],
      steps: Object.fromEntries(nodes.map(({ id: nodeId }) => [nodeId, { nodeId, status: 'pending' }])),
      definition: {
        id: 'mine', name: '내 작업 방식', preset: false, nodes,
        edges: nodes.slice(1).map((to, i) => ({ from: nodes[i].id, to: to.id, kind: 'next' })),
      },
    } as unknown as FlowRun;
  }

  tell = () => this.changed(structuredClone(this.run));

  pause(pause: Record<string, unknown>, nodeId = this.run.current!): Pause {
    this.run.current = nodeId;
    const step = this.run.steps[nodeId];
    step.status = 'awaiting';
    step.pause = { ...pause, visit: ++this.visit } as unknown as Pause;
    this.tell();
    return step.pause;
  }

  /** What the notice of a new wait carries */
  asks(nodeId = 'ok'): Told {
    const { visit } = this.pause({ kind: 'approve', artifactId: 'a1', artifactVersion: 1 }, nodeId);
    return { runId: this.id, nodeId, visit, artifactId: 'a1', artifactVersion: 1 };
  }

  decide(action: string, more: Partial<FlowRun['decisions'][number]> = {}) {
    const nodeId = this.run.current!;
    const step = this.run.steps[nodeId];
    this.run.decisions.push({ nodeId, visit: step.pause!.visit, action, active: true, at: ++this.clock, ...more });
    delete step.pause;
    step.status = 'done';
    this.tell();
  }

  cancel() {
    this.run.finishedAt = ++this.clock;
    delete this.run.steps[this.run.current!].pause;
    this.tell();
  }
}

class FakeFlow implements RoutineFlow {
  recovered: Promise<void> = Promise.resolve();
  document: string | null = SECRET;
  readonly runs: FakeRun[] = [];
  readonly approvals: Array<{ spot: RoutineSpot; input: { artifactVersion: number; seen?: unknown } }> = [];
  /** Answers given instead of what the engine would do */
  readonly refusals: RoutineResult[] = [];

  readRun = (runId: string) => structuredClone(this.runs.find(({ id }) => id === runId)?.run ?? null);
  readArtifact = (_runId: string, artifactId: string) => (artifactId === 'a1' ? this.document : null);

  async approve(spot: RoutineSpot, input: { artifactVersion: number }): Promise<RoutineResult> {
    this.approvals.push({ spot, input });
    const refusal = this.refusals.shift();
    if (refusal) return refusal;
    const found = this.runs.find(({ id }) => id === spot.runId)!;
    const pause = found.run.steps[spot.nodeId].pause;
    if (pause?.kind !== 'approve' || pause.visit !== spot.visit) return { ok: false, error: '승인을 기다리는 정지가 아님' };
    found.decide('approve', { via: 'telegram' });
    return { ok: true };
  }

  private never(): never {
    throw new Error('not a part of the approval of a document');
  }
  openRuns = () => this.never();
  pushPreview = () => this.never();
  reject = () => this.never();
  retest = () => this.never();
  chatSend = () => this.never();
  chatConfirm = () => this.never();
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

function gate() {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => { release = resolve; });
  return { closed, release };
}

type Saved = Array<Record<string, any>>;

async function setup(t: TestContext, { bot = new FakeRoutineBot() }: { bot?: FakeRoutineBot } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-approvals-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'telegram-approvals.json');
  const flow = new FakeFlow();
  const waits: number[] = [];
  const on: { bot: FakeRoutineBot | undefined; flow: FakeFlow | undefined; wait: () => Promise<void> } = { bot, flow, wait: async () => {} };
  const make = () => new TelegramApprovals(file, {
    bot: () => on.bot, flow: () => on.flow, language: () => 'ko', wait: async (ms) => { waits.push(ms); await on.wait(); },
  });
  let approvals = make();
  let query = 0;
  const pressData = async (data: string, messageId: number | undefined, { from = bot, isPrivate = true } = {}) => {
    const queryId = `q${++query}`;
    await approvals.press({ queryId, data, messageId, isPrivate, bot: from });
    return bot.answers.find((a) => a.queryId === queryId)?.text;
  };
  return {
    file, flow, bot, on, waits, pressData,
    newRun(id?: string) {
      const run = new FakeRun((changed) => approvals.runChanged(changed), id);
      flow.runs.push(run);
      return run;
    },
    open: (approval: Told) => approvals.open(approval, NOTICE),
    reply: (messageId: number, over: Partial<Parameters<TelegramApprovals['reply']>[0]> = {}) =>
      approvals.reply({ messageId, buttons: [], incomingId: 900, text: '고칠 점', isPrivate: true, bot, ...over }),
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')).messages as Saved,
    tap: (messageId: number, label: string) => pressData(bot.button(messageId, label), messageId),
    /** What was sent as an answer under a reply */
    told: () => bot.sent.filter((m) => m.replyTo !== undefined).map((m) => m.html),
    /** The approval messages sent, by number */
    asked: (of = bot) => of.sent.filter((m) => m.replyTo === undefined).map((m) => m.messageId),
    get approvals() { return approvals; },
    /** The former object is left behind with whatever it still waits for. */
    restart() { approvals = make(); return approvals.reconcile(); },
  };
}

async function waiting(t: TestContext, options?: Parameters<typeof setup>[1]) {
  const s = await setup(t, options);
  const run = s.newRun();
  const approval = run.asks();
  await s.open(approval);
  return { ...s, run, approval };
}

test('a document is approved with one press', async (t) => {
  const s = await waiting(t);
  assert.deepEqual(s.asked(), [100]);
  assert.match(s.bot.sent[0].html, new RegExp(SECRET));
  assert.deepEqual(s.saved().map(({ messageId, pendingSend, kind }) => [messageId, pendingSend, kind]), [[100, undefined, 'doc']]);
  await s.open(s.approval);
  await s.approvals.reconcile();
  assert.deepEqual(s.asked(), [100]);

  assert.equal(await s.tap(100, APPROVE), undefined);
  assert.deepEqual(s.flow.approvals, [{ spot: { runId: 'run1', nodeId: 'ok', visit: 1 }, input: { artifactVersion: 1 } }]);
  assert.match(s.bot.screen(100)!.html, /✅ 텔레그램에서 승인함\.$/);
  assert.equal(s.bot.screen(100)!.keyboard, null);
  assert.equal(s.saved()[0].done, true);
});

test('a second press does nothing but say so', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  const answers = await Promise.all([s.pressData(button, 100), s.pressData(button, 100)]);
  assert.deepEqual(answers, [undefined, APPROVED]);
  assert.equal(await s.pressData(button, 100), APPROVED);
  assert.equal(s.flow.approvals.length, 1);
  assert.equal(s.bot.edits.length, 1);
});

test('the entry is saved before anything is awaited', async (t) => {
  const s = await setup(t);
  const approval = s.newRun().asks();
  const opened = s.open(approval);
  assert.equal(s.saved()[0].pendingSend, true);
  assert.deepEqual(s.bot.sent, []);
  await opened;
});

test('the state file holds no text, path, address or token', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push({ ok: false, error: 'C:/secret/repo https://example.com/repo.git' });
  await s.tap(100, APPROVE);
  await s.reply(100, { text: '사용자가 쓴 글' });
  await s.tap(100, FULL);
  const text = fs.readFileSync(s.file, 'utf8');
  for (const word of [SECRET, '사용자가 쓴 글', '내 작업 방식', '계획 승인', 'secret', 'example.com', 'plan-v1.md']) assert.ok(!text.includes(word), word);
  assert.deepEqual(Object.keys(s.saved()[0]).sort(), [
    'artifactId', 'artifactVersion', 'bot', 'gen', 'kind', 'messageId', 'nodeId', 'runId', 'token', 'view', 'visit',
  ]);
});

test('the end of an approval is told apart by its own decision', () => {
  const run = new FakeRun(() => {});
  const { nodeId, visit } = run.asks();
  const end = () => approvalEnd(run.run, { nodeId, visit });
  assert.equal(end(), null);
  assert.deepEqual(approvalEnd(null, { nodeId, visit }), { state: 'stopped' });

  run.pause({ kind: 'failure', error: 'C:/secret' });
  assert.deepEqual(end(), { state: 'failed', stopText: 'routine.failure' });
  run.pause({ kind: 'approve', artifactId: 'a2', artifactVersion: 2 });
  assert.deepEqual(end(), { state: 'failed', stopText: 'routine.approve' });
  run.cancel();
  assert.deepEqual(end(), { state: 'stopped' });

  const settled = (action: string, more = {}) => {
    run.run.decisions = [
      { nodeId, visit: visit + 1, action: 'approve', active: true, at: 1 }, { nodeId: 'plan', visit, action: 'reject', active: true, at: 1 },
      { nodeId, visit, action, active: false, at: 1, ...more },
    ];
    return end();
  };
  assert.deepEqual(settled('approve'), { state: 'approved', via: 'dashboard' });
  assert.deepEqual(settled('reject', { reworkTo: 'plan', via: 'telegram' }), { state: 'rejected', via: 'telegram', reworkTo: 'plan' });
  assert.deepEqual(settled('job_retest', { reworkTo: 'build' }), { state: 'retested', via: 'dashboard' });
  assert.deepEqual(settled('approval_lapsed'), { state: 'stopped' });
});

for (const [name, act, shown, already] of [
  ['approved in the dashboard', (run: FakeRun) => run.decide('approve'), /대시보드에서 승인함\.$/, APPROVED],
  ['sent back in the dashboard', (run: FakeRun) => run.decide('reject', { reworkTo: 'plan' }), /대시보드에서 되돌림 → 계획 작성$/, '이미 되돌린 항목입니다'],
  ['stopped', (run: FakeRun) => run.cancel(), /실행이 중단되어 승인을 마쳤습니다\.$/, '이미 중단된 실행입니다'],
  ['turned into another stop', (run: FakeRun) => { run.pause({ kind: 'failure', error: 'C:/secret' }); }, /진행하지 못했습니다: 실패해서 멈췄습니다$/, '이미 지난 승인입니다'],
] as const) {
  test(`an approval ${name} shows it and takes no press or reply`, async (t) => {
    const s = await waiting(t);
    const button = s.bot.button(100, APPROVE);
    act(s.run);
    await settle();
    assert.match(s.bot.screen(100)!.html, shown);
    assert.equal(s.bot.screen(100)!.keyboard, null);
    assert.equal(await s.pressData(button, 100), already);
    await s.reply(100);
    assert.deepEqual(s.told(), [already]);
    assert.deepEqual(s.flow.approvals, []);
    assert.ok(s.approvals.owns(100, '1:111') && s.approvals.ownsButton(button, '1:111'));
    assert.ok(!s.approvals.owns(100, '1:222') && !s.approvals.ownsButton(button, '1:222'));
  });
}

test('an approval that is asked again has a message of its own', async (t) => {
  const s = await waiting(t);
  const old = s.bot.button(100, APPROVE);
  s.run.decide('reject', { reworkTo: 'plan' });
  s.run.run.decisions[0].active = false;
  await s.open(s.run.asks());
  const second = s.asked()[1];
  assert.equal(await s.pressData(old, 100), '이미 되돌린 항목입니다');
  await s.tap(second, APPROVE);
  assert.deepEqual(s.flow.approvals.map(({ spot }) => spot.visit), [2]);
});

test('a long document is read page by page, and an older screen has no working buttons', async (t) => {
  const s = await setup(t);
  s.flow.document = LONG;
  await s.open(s.newRun().asks());
  const [start, approve] = [s.bot.screen(100)!.html, s.bot.button(100, APPROVE)];
  await s.tap(100, FULL);
  const first = s.bot.screen(100)!.html;
  assert.match(first, /1번째 줄/);
  await s.tap(100, '다음 ▶');
  assert.notEqual(s.bot.screen(100)!.html, first);
  const edits = s.bot.edits.length;
  await s.tap(100, s.bot.screen(100)!.keyboard![0][1].text);
  assert.equal(s.bot.edits.length, edits);
  await s.tap(100, '◀ 이전');
  assert.equal(s.bot.screen(100)!.html, first);

  assert.equal(await s.pressData(approve, 100), CHANGED);
  // Made up for the generation of now, but on the wrong screen
  const back = s.bot.button(100, '승인 화면으로');
  for (const action of ['ok', 'fix', 'file', 'c_ok', 'c_fix', 'retest', 's:0']) {
    assert.equal(await s.pressData(back.replace(/back$/, action), 100), CHANGED, action);
  }
  assert.equal(s.bot.screen(100)!.html, first);
  await s.pressData(back, 100);
  assert.equal(s.bot.screen(100)!.html, start);
  // The same screen again, but the button of its first showing
  assert.equal(await s.pressData(approve, 100), CHANGED);
  assert.equal(await s.pressData(s.bot.button(100, APPROVE).replace(/ok$/, 'p:1'), 100), CHANGED);
  assert.deepEqual(s.flow.approvals, []);
  await s.tap(100, APPROVE);
  assert.equal(s.flow.approvals.length, 1);
});

test('the document goes out as a file', async (t) => {
  const s = await waiting(t);
  assert.equal(await s.tap(100, FILE), undefined);
  assert.deepEqual(s.bot.files, [{ filename: '계획 작성-v1.md', content: SECRET, caption: undefined, replyTo: 100 }]);
  s.bot.fail('document');
  assert.equal(await s.tap(100, FILE), '파일을 보내지 못했습니다');
  assert.equal(s.saved()[0].gen, 1);
});

test('a document that cannot be read leaves the screen as it is', async (t) => {
  const s = await waiting(t);
  s.flow.document = null;
  assert.equal(await s.tap(100, FULL), NO_DOCUMENT);
  assert.equal(await s.tap(100, FILE), NO_DOCUMENT);
  assert.deepEqual([s.bot.edits, s.bot.files, s.saved()[0].gen], [[], [], 1]);
  await s.tap(100, APPROVE);
  assert.equal(s.flow.approvals.length, 1);
});

test('sending back is left to the dashboard for now', async (t) => {
  const s = await waiting(t);
  assert.equal(await s.tap(100, '✏️ 고칠 점 적기'), DASHBOARD);
  await s.reply(100);
  assert.match(s.told()[0], USE_BUTTONS);
  assert.deepEqual([s.bot.edits, s.saved()[0].gen], [[], 1]);
});

test('an approval the engine refuses says why and can be pressed again', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push({ ok: false, error: `저장 실패 ${'가'.repeat(300)}` });
  const reason = await s.tap(100, APPROVE);
  assert.match(reason!, /^저장 실패/);
  assert.equal(reason!.length, 200);
  assert.deepEqual([s.flow.approvals.length, s.waits, s.bot.edits], [1, [], []]);
  await s.tap(100, APPROVE);
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 승인함/);
});

test('a busy run is tried three more times', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push(BUSY, BUSY, BUSY, BUSY);
  assert.equal(await s.tap(100, APPROVE), '잠시 뒤 다시 눌러 주세요');
  assert.deepEqual([s.flow.approvals.length, s.waits], [4, [500, 500, 500]]);
  s.flow.refusals.push(BUSY);
  await s.tap(100, APPROVE);
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 승인함/);
});

test('an approval settled in the dashboard between two tries is told as such', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push(BUSY);
  s.on.wait = async () => s.run.decide('approve');
  assert.equal(await s.tap(100, APPROVE), APPROVED);
  assert.match(s.bot.screen(100)!.html, /대시보드에서 승인함/);
});

test('an edit that failed is made up for by the next press or check', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  s.bot.fail('edit');
  s.run.decide('approve');
  await settle();
  assert.equal(s.saved()[0].done, undefined);
  s.run.tell();
  await settle();
  assert.equal(s.bot.edits.length, 0);
  assert.equal(await s.pressData(button, 100), APPROVED);
  assert.equal(s.saved()[0].done, true);

  await s.open(s.run.asks());
  const second = s.asked()[1];
  s.bot.fail('edit');
  s.run.decide('approve');
  await settle();
  await s.restart();
  assert.equal(s.bot.screen(second)!.keyboard, null);
  assert.equal(s.saved()[1].done, true);
});

test('a press on another message is refused', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  for (const messageId of [555, undefined]) await s.pressData(button, messageId);
  await s.pressData('ra:nonsense', 100);
  await s.pressData(`ra:${'0'.repeat(16)}:1:ok`, 100);
  assert.deepEqual(s.bot.expired.map(({ messageId }) => messageId), [555, undefined, 100, 100]);
  assert.deepEqual(s.flow.approvals, []);
});

test('a group only gets the notice', async (t) => {
  const s = await waiting(t, { bot: new FakeRoutineBot({ key: '1:-5', isPrivate: false }) });
  assert.deepEqual(s.bot.sent, []);
  assert.deepEqual(s.bot.notices, [{ title: NOTICE.title, message: `${NOTICE.message}\n${GROUP}` }]);
  assert.equal(fs.existsSync(s.file), false);
});

test('a message that turns out to be in a group is emptied at once', async (t) => {
  const bot = new FakeRoutineBot();
  bot.sentToPrivate = false;
  const s = await waiting(t, { bot });
  assert.equal(bot.screen(100)!.html, `<b>${NOTICE.title}</b>\n${NOTICE.message}\n${GROUP}`);
  assert.equal(bot.screen(100)!.keyboard, null);
  assert.equal(s.saved()[0].done, true);
});

test('a group message that could not be emptied is emptied with the next press', async (t) => {
  const bot = new FakeRoutineBot();
  bot.sentToPrivate = false;
  bot.fail('edit');
  const s = await waiting(t, { bot });
  assert.equal(await s.pressData(bot.button(100, APPROVE), 100, { isPrivate: false }), GROUP);
  assert.ok(!bot.screen(100)!.html.includes(SECRET));
  assert.deepEqual(s.flow.approvals, []);
});

test('buttons and replies from anywhere but a private chat are refused', async (t) => {
  const s = await waiting(t);
  assert.equal(await s.pressData(s.bot.button(100, APPROVE), 100, { isPrivate: false }), GROUP);
  await s.reply(100, { isPrivate: false });
  assert.deepEqual(s.told(), [GROUP]);
  assert.deepEqual(s.flow.approvals, []);
  assert.ok(s.bot.screen(100)!.keyboard);
});

test('the approval of a push only gets its notice as long as it has no screen', async (t) => {
  const s = await setup(t);
  await s.open(s.newRun().asks('ship'));
  assert.deepEqual([s.bot.sent, s.bot.notices], [[], [NOTICE]]);
  assert.equal(fs.existsSync(s.file), false);
});

test('without a bot or routines an approval is not kept for later', async (t) => {
  const s = await setup(t);
  const approval = s.newRun().asks();
  s.on.bot = undefined;
  await s.open(approval);
  s.on.bot = s.bot;
  s.on.flow = undefined;
  await s.open(approval);
  s.on.flow = s.flow;
  await s.approvals.reconcile();
  assert.deepEqual(s.asked(), []);
});

test('with routines turned off the buttons stay', async (t) => {
  const s = await waiting(t);
  s.on.flow = undefined;
  assert.equal(await s.tap(100, APPROVE), '작업 루틴이 꺼져 있습니다');
  await s.reply(100);
  assert.deepEqual(s.told(), ['작업 루틴이 꺼져 있습니다']);
  assert.ok(s.bot.screen(100)!.keyboard);
});

test('a message that failed to be sent goes out later, unless the approval is over by then', async (t) => {
  const s = await setup(t);
  s.bot.fail('send', 2);
  const [late, over] = [s.newRun('late'), s.newRun('over')];
  await s.open(late.asks());
  await s.open(over.asks());
  assert.deepEqual(s.saved().map((m) => m.pendingSend), [true, true]);
  s.flow.runs.splice(1, 1);
  await s.restart();
  assert.equal(s.asked().length, 1);
  assert.deepEqual(s.saved().map((m) => [m.runId, m.pendingSend, m.done]), [['late', undefined, undefined], ['over', undefined, true]]);
  await s.tap(s.asked()[0], APPROVE);
  assert.equal(s.flow.approvals[0].spot.runId, 'late');
});

for (const [name, lose] of [
  ['the answer was lost', (s: Awaited<ReturnType<typeof setup>>) => { s.bot.lose('send'); }],
  ['the hub stopped before saving the number', (s: Awaited<ReturnType<typeof setup>>) => { s.bot.hold('send'); }],
] as const) {
  test(`a message that arrived although ${name} has no working buttons`, async (t) => {
    const s = await setup(t);
    lose(s);
    void s.open(s.newRun().asks());
    await settle();
    const button = s.bot.button(100, APPROVE);
    const buttons = [button];
    assert.equal(s.saved()[0].pendingSend, true);

    // On a hub of its own, since the held send keeps the line of the first one busy
    const early = new TelegramApprovals(s.file, { bot: () => s.bot, flow: () => s.flow, language: () => 'ko' });
    await early.reply({ messageId: 100, buttons, incomingId: 900, text: '답', isPrivate: true, bot: s.bot });
    await early.press({ queryId: 'early', data: button, messageId: 100, isPrivate: true, bot: s.bot });
    assert.deepEqual(s.told(), [DASHBOARD]);
    assert.deepEqual(s.bot.expired, [{ queryId: 'early', messageId: 100 }]);

    await s.restart();
    const [, second] = s.asked();
    assert.ok(s.approvals.ownsButton(button, '1:111'));
    await s.pressData(button, 100);
    assert.equal(s.bot.expired.length, 2);
    await s.reply(100, { buttons });
    assert.equal(s.told().at(-1), CHANGED);
    assert.deepEqual(s.flow.approvals, []);

    await s.tap(second, APPROVE);
    assert.equal(s.flow.approvals.length, 1);
    assert.match(s.bot.screen(second)!.html, /텔레그램에서 승인함/);
  });
}

test('a new token of the same bot changes nothing', async (t) => {
  const s = await waiting(t);
  const renewed = new FakeRoutineBot({ key: s.bot.key });
  s.on.bot = renewed;
  await s.restart();
  assert.deepEqual(s.asked(renewed), []);
  await s.pressData(s.bot.button(100, APPROVE), 100, { from: renewed });
  assert.equal(s.flow.approvals.length, 1);
  assert.match(renewed.edits[0].html, /텔레그램에서 승인함/);
});

test('what the former bot still delivers after a change of the chat never reaches the engine', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  const other = new FakeRoutineBot({ key: '1:222' });
  s.on.bot = other;
  await s.reply(100);
  await s.pressData(button, 100);
  assert.deepEqual([s.flow.approvals, s.told(), s.bot.edits, other.edits, s.asked(other)], [[], [], [], [], []]);
  assert.equal(s.bot.expired.length, 1);
  assert.equal(s.saved()[0].done, true);

  // Back in the first chat the message stays closed.
  s.on.bot = s.bot;
  await s.pressData(button, 100);
  await s.reply(100);
  assert.deepEqual([s.flow.approvals, s.told()], [[], [DASHBOARD]]);
});

test('a change of the chat closes the messages of the former one without an edit', async (t) => {
  const s = await waiting(t);
  s.on.bot = new FakeRoutineBot({ key: '1:222' });
  await s.approvals.reconcile();
  assert.equal(s.saved()[0].done, true);
  assert.deepEqual([s.bot.edits, s.on.bot.edits, s.on.bot.sent], [[], [], []]);
});

test('what arrives while Telegram is off changes nothing, and the message works again afterwards', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  const calls = () => [s.bot.sent.length, s.bot.edits.length, s.bot.answers.length, s.bot.expired.length];
  const before = calls();
  s.on.bot = undefined;
  await s.reply(100);
  await s.pressData(button, 100);
  assert.deepEqual([calls(), s.flow.approvals], [before, []]);
  s.on.bot = s.bot;
  await s.pressData(button, 100);
  assert.equal(s.flow.approvals.length, 1);
});

test('an approval settled while Telegram is off is shown once it is back', async (t) => {
  const s = await waiting(t);
  s.on.bot = undefined;
  s.run.decide('approve');
  await settle();
  assert.deepEqual([s.bot.edits, s.saved()[0].done], [[], undefined]);
  s.on.bot = s.bot;
  await s.approvals.reconcile();
  assert.match(s.bot.screen(100)!.html, /대시보드에서 승인함/);
});

test('a press that waited for its turn, the recovery or another try is dropped when the settings changed meanwhile', async (t) => {
  for (const next of [undefined, new FakeRoutineBot({ key: '1:222' })]) {
    const turn = await waiting(t);
    const edit = turn.bot.hold('edit');
    const first = turn.tap(100, FULL);
    await edit.reached;
    const approve = turn.bot.button(100, '승인 화면으로').replace(/back$/, 'ok');
    const queued = turn.pressData(approve, 100);
    turn.on.bot = next;
    edit.release();
    await Promise.all([first, queued]);
    assert.deepEqual(turn.flow.approvals, []);
    assert.equal(turn.saved()[0].done, next && true);

    const recovering = await waiting(t);
    const recovery = gate();
    recovering.flow.recovered = recovery.closed;
    const pressed = recovering.tap(100, APPROVE);
    await settle();
    recovering.on.bot = next;
    recovery.release();
    await pressed;
    assert.deepEqual(recovering.flow.approvals, []);

    const paging = await waiting(t);
    const held = gate();
    paging.flow.recovered = held.closed;
    const opened = paging.tap(100, FULL);
    await settle();
    paging.on.bot = next;
    held.release();
    await opened;
    assert.deepEqual([paging.saved()[0].gen, paging.bot.answers, paging.bot.edits], [1, [], []]);

    const busy = await waiting(t);
    busy.flow.refusals.push(BUSY);
    busy.on.wait = async () => { busy.on.bot = next; };
    await busy.tap(100, APPROVE);
    assert.equal(busy.flow.approvals.length, 1);
    assert.deepEqual(busy.bot.edits, []);
  }
});

/** An approval whose first or second sending waits for the hub to recover. */
async function heldBack(t: TestContext, restarted: boolean) {
  const s = await setup(t);
  const run = s.newRun();
  const recovery = gate();
  if (restarted) {
    s.bot.fail('send');
    await s.open(run.asks());
  }
  s.flow.recovered = recovery.closed;
  const done = restarted ? s.restart() : s.open(run.asks());
  await settle();
  assert.deepEqual(s.asked(), []);
  return { ...s, run, release: async () => { recovery.release(); await done; await settle(); } };
}

for (const restarted of [false, true]) {
  const when = restarted ? 'after a restart' : 'at first';
  test(`a chat changed while the hub recovers gets nothing, ${when}`, async (t) => {
    const s = await heldBack(t, restarted);
    const other = new FakeRoutineBot({ key: '1:222' });
    s.on.bot = other;
    await s.release();
    assert.deepEqual([s.asked(), s.asked(other)], [[], []]);
    assert.equal(s.saved()[0].done, true);
  });

  test(`Telegram turned off while the hub recovers leaves the message for later, ${when}`, async (t) => {
    const s = await heldBack(t, restarted);
    s.on.bot = undefined;
    await s.release();
    assert.deepEqual(s.asked(), []);
    assert.equal(s.saved()[0].pendingSend, true);
    s.on.bot = s.bot;
    await s.approvals.reconcile();
    assert.equal(s.asked().length, 1);
  });

  test(`an approval settled while the hub recovers is not asked for, ${when}`, async (t) => {
    for (const act of [
      (run: FakeRun) => run.decide('approve'),
      (run: FakeRun) => run.cancel(),
      (run: FakeRun) => { run.asks(); },
      (run: FakeRun) => { Object.assign(run.run.steps.ok.pause!, { artifactVersion: 2 }); },
    ]) {
      const s = await heldBack(t, restarted);
      act(s.run);
      await s.release();
      assert.deepEqual(s.asked(), []);
      assert.deepEqual([s.saved()[0].done, s.saved()[0].pendingSend], [true, undefined]);
    }
  });
}

test('an approval settled while its message is being sent shows the result', async (t) => {
  const s = await setup(t);
  const held = s.bot.hold('send');
  const run = s.newRun();
  const opened = s.open(run.asks());
  await held.reached;
  run.decide('approve');
  held.release();
  await opened;
  assert.match(s.bot.screen(100)!.html, /대시보드에서 승인함/);
  assert.equal(s.bot.screen(100)!.keyboard, null);
  assert.equal(s.saved()[0].done, true);
});

test('only the last messages are kept, but never without what is still needed', async (t) => {
  const s = await setup(t);
  const entry = (i: number, more = {}) => ({
    runId: `r${i}`, nodeId: 'ok', visit: 1, artifactId: 'a1', artifactVersion: 1, token: i.toString(16).padStart(16, '0'), bot: '1:111',
    kind: 'doc', gen: 1, view: { at: 'start' }, messageId: 1000 + i, ...more,
  });
  const token = (i: number) => entry(i).token;
  fs.writeFileSync(s.file, JSON.stringify({ messages: [
    entry(0, { messageId: undefined, pendingSend: true }), entry(1, { resendToken: token(2) }), entry(2, { done: true }), entry(3),
    entry(4, { done: true }), { broken: true }, ...Array.from({ length: 95 }, (_, i) => entry(5 + i)),
  ] }));
  for (let i = 0; i < 100; i++) s.newRun(`r${i}`).asks();
  s.bot.fail('send');
  await s.restart();
  await s.open(s.newRun('new1').asks());
  await s.open(s.newRun('new2').asks());
  const kept = s.saved().map((m) => m.runId);
  assert.equal(kept.length, 100);
  assert.deepEqual(kept.slice(0, 4), ['r0', 'r2', 'r3', 'r5']);
});

test('a broken file is left behind and a file that cannot be written stops nothing', async (t) => {
  const s = await setup(t);
  fs.writeFileSync(s.file, '{"messages": [');
  await s.restart();
  fs.rmSync(s.file);
  fs.mkdirSync(s.file);
  await s.open(s.newRun().asks());
  await s.tap(100, APPROVE);
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 승인함/);
});
