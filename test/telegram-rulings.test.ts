import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FlowRun, ReviewFinding, Ruling } from '../src/flow/types.js';
import type { RulingKeyboard, RulingPicks, RulingSpot } from '../src/hub/ruling-message.js';
import { rulingEnd, TelegramRulings, type RulingBot, type RulingFlow } from '../src/hub/telegram-rulings.js';

const SPOT: RulingSpot = { runId: 'run1', nodeId: 'review', visit: 3 };

const finding = (id: string): ReviewFinding => ({ id, severity: 'minor', title: `제목 ${id}`, detail: `긴 설명 ${id}`, file: 'src/sample/Path.ts' });
const FINDINGS = ['F1', 'F2', 'F3', 'F4'].map(finding);
const RULINGS: Ruling[] = [
  { id: 'F1', action: 'fix', reason: '이유 F1' },
  { id: 'F2', action: 'keep', reason: '', dupOf: 'F1' },
  { id: 'F3', action: 'keep', reason: '이유 F3' },
  { id: 'F4', action: 'keep', reason: '', sameAs: 'K1' },
];
const withActions = (actions: Record<string, Ruling['action']>) => RULINGS.map((r) => ({ ...r, action: actions[r.id] ?? r.action }));
const KEPT: RulingPicks = { F1: 'keep', F2: 'keep', F3: 'keep', F4: 'keep' };
const SUGGESTED: RulingPicks = { F1: 'fix', F2: 'keep', F3: 'keep', F4: 'keep' };

function waitingRun(findings: ReviewFinding[] = FINDINGS, rulings: Ruling[] = RULINGS): FlowRun {
  return {
    id: 'run1', defId: 'mine', defName: '내 작업 방식', repoId: 'sample-repo', repoKey: 'sample-repo',
    definition: {
      id: 'mine', name: '내 작업 방식', preset: false, edges: [{ from: 'build', to: 'review', kind: 'next' }],
      nodes: [
        { id: 'build', kind: 'implement', label: '구현', x: 0, y: 0 },
        { id: 'review', kind: 'review', label: '최종 검토', x: 1, y: 0, review: { reworkTo: 'build' } },
      ],
    },
    steps: {
      review: { taskRework: {}, pause: { kind: 'conductor_ask', visit: 3, findings, rulings, summary: '' } },
      build: { taskRework: {} },
    },
    artifacts: [{ nodeId: 'review', version: 4, active: true, kind: 'report' }],
    decisions: [],
  } as unknown as FlowRun;
}

type Screen = { html: string; keyboard: RulingKeyboard | null };

class FakeBot implements RulingBot {
  sent: Screen[] = [];
  edits: Array<Screen & { messageId: number }> = [];
  answers: Array<string | undefined> = [];
  expired: Array<number | undefined> = [];
  editOk = true;
  sendOk = true;
  sendGate: Promise<void> | undefined;
  editGate: Promise<void> | undefined;

  constructor(public key = '1:100') {}

  async sendRuling(html: string, keyboard: RulingKeyboard) {
    await this.sendGate;
    if (!this.sendOk) return null;
    this.sent.push({ html, keyboard });
    return 10 + this.sent.length;
  }

  async editRuling(messageId: number, html: string, keyboard: RulingKeyboard | null) {
    this.edits.push({ messageId, html, keyboard });
    await this.editGate;
    return this.editOk;
  }

  async answerPress(_queryId: string, text?: string) {
    this.answers.push(text);
  }

  async expirePress(_queryId: string, messageId?: number) {
    this.expired.push(messageId);
  }

  screen(): Screen {
    return this.edits.at(-1) ?? this.sent.at(-1)!;
  }
}

type Result = { ok: true } | { ok: false; error: string };

class FakeFlow implements RulingFlow {
  recovered: Promise<void> = Promise.resolve();
  run: FlowRun | null = waitingRun();
  calls: Array<[RulingSpot, RulingPicks]> = [];
  answer: (() => Result) | undefined;
  onRun: (run: FlowRun) => void = () => {};

  readRun(runId: string) {
    return this.run?.id === runId ? structuredClone(this.run) : null;
  }

  async ruleFindings(spot: RulingSpot, rulings: RulingPicks): Promise<Result> {
    this.calls.push([spot, rulings]);
    if (this.answer) return this.answer();
    this.rule(rulings, 'telegram');
    return { ok: true };
  }

  rule(rulings: RulingPicks, via?: 'telegram') {
    const run = this.run!;
    run.decisions.push({ nodeId: 'review', visit: 3, action: 'rule_findings', rulings, active: true, at: 1, ...(via && { via }) });
    delete run.steps.review.pause;
    this.onRun(run);
  }

  cancel() {
    const run = this.run!;
    run.finishedAt = 1;
    delete run.steps.review.pause;
    this.onRun(run);
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => { release = resolve; });
  return { closed, release };
}

function setup(t: TestContext, file?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-rulings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bot = new FakeBot();
  const flow = new FakeFlow();
  const waits: number[] = [];
  const on: { bot: FakeBot | undefined; flow: FakeFlow | undefined } = { bot, flow };
  const saveFile = file ?? path.join(dir, 'telegram-rulings.json');
  const make = () => {
    const made = new TelegramRulings(saveFile, {
      bot: () => on.bot, flow: () => on.flow, language: () => 'ko', wait: async (ms) => { waits.push(ms); },
    });
    flow.onRun = (run) => made.runChanged(run);
    return made;
  };
  const saved = () => JSON.parse(fs.readFileSync(saveFile, 'utf8')) as { messages: Array<Record<string, any>> };
  let rulings = make();
  const token = () => /^rf:([0-9a-f]{16}):/.exec(bot.sent.at(-1)!.keyboard![0][0].callback_data)![1];
  const press = (data: string, messageId = 10 + bot.sent.length, receiver = on.bot ?? bot) =>
    rulings.press({ queryId: 'q', data, messageId, bot: receiver });
  const tapData = (code: string) => press(`rf:${token()}:${code}`);
  const tap = (label: string) => {
    const button = bot.screen().keyboard!.flat().find(({ text }) => text === label);
    assert.ok(button, `no button "${label}" on the screen`);
    return press(button.callback_data);
  };
  const labels = () => bot.screen().keyboard?.map((row) => row.map(({ text }) => text));
  return {
    dir, saveFile, bot, flow, waits, on, saved, token, press, tapData, tap, labels,
    get rulings() { return rulings; },
    restart() { rulings = make(); return rulings; },
  };
}

test('the suggestions are sent with one press and the message turns into the result', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  assert.equal(s.bot.sent.length, 1);
  assert.equal(s.saved().messages[0].messageId, 11);
  assert.match(s.saved().messages[0].token, /^[0-9a-f]{16}$/);
  await s.tap('추천대로 진행');
  assert.deepEqual(s.flow.calls, [[SPOT, SUGGESTED]]);
  assert.match(s.bot.edits.at(-1)!.html, /텔레그램에서 처리함/);
  assert.equal(s.bot.edits.at(-1)!.keyboard, null);
  await settle();
  assert.equal(s.bot.edits.length, 1);
  assert.equal(s.saved().messages[0].done, true);
  assert.equal(s.rulings.owns(11), false);
});

test('the same button pressed twice does not pick the next finding', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  await s.tap('하나씩 고르기');
  await Promise.all([s.tapData('p:0:f'), s.tapData('p:0:f')]);
  assert.deepEqual(s.saved().messages[0].view, { at: 'pick', index: 1, only: 'all' });
  assert.deepEqual(s.saved().messages[0].picks, { F1: 'fix' });
  assert.match(s.bot.screen().html, /고르는 중 2\/2/);
});

test('a finding that is asked cannot be passed over by the suggestions', async (t) => {
  const s = setup(t);
  s.flow.run = waitingRun(FINDINGS, withActions({ F3: 'ask' }));
  await s.rulings.open(SPOT);
  assert.deepEqual(s.labels(), [['나머지는 추천대로, 1건 고르기'], ['하나씩 고르기', '모두 둠']]);
  await s.tapData('go');
  assert.equal(s.flow.calls.length, 0);
  await s.tap('나머지는 추천대로, 1건 고르기');
  assert.match(s.bot.screen().html, /F3/);
  await s.tap('둠');
  assert.equal(s.flow.calls.length, 0);
  await s.tap('보내기');
  assert.deepEqual(s.flow.calls, [[SPOT, SUGGESTED]]);
});

test('one by one ends with a look at what was picked', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  await s.tap('하나씩 고르기');
  await s.tap('고침(추천)');
  assert.equal(s.bot.answers.at(-1), '선택했습니다');
  await s.tap('고침');
  assert.match(s.bot.screen().html, /이대로 보낼까요\?/);
  assert.equal(s.flow.calls.length, 0);
  await s.tap('다시 고르기');
  assert.deepEqual(s.saved().messages[0].picks, {});
  await s.tap('처음으로');
  assert.deepEqual(s.saved().messages[0].view, { at: 'start' });
  await s.tap('하나씩 고르기');
  await s.tap('둠');
  await s.tap('고침');
  await s.tap('보내기');
  assert.deepEqual(s.flow.calls, [[SPOT, { F1: 'keep', F2: 'keep', F3: 'fix', F4: 'keep' }]]);
});

test('keeping all asks once more only when something would have been fixed or was asked', async (t) => {
  for (const rulings of [RULINGS, withActions({ F1: 'ask' })]) {
    const s = setup(t);
    s.flow.run = waitingRun(FINDINGS, rulings);
    await s.rulings.open(SPOT);
    await s.tap('모두 둠');
    assert.equal(s.flow.calls.length, 0);
    assert.match(s.bot.screen().html, /모두 그대로 둘까요\?/);
    await s.tap('돌아가기');
    await s.tap('모두 둠');
    await s.tap('모두 둠');
    assert.deepEqual(s.flow.calls, [[SPOT, KEPT]]);
  }
  const s = setup(t);
  s.flow.run = waitingRun(FINDINGS, withActions({ F1: 'keep' }));
  await s.rulings.open(SPOT);
  await s.tap('모두 둠');
  assert.deepEqual(s.flow.calls, [[SPOT, KEPT]]);
});

test('a single finding is sent with one press', async (t) => {
  const s = setup(t);
  s.flow.run = waitingRun([finding('F1')], [{ id: 'F1', action: 'fix', reason: '이유 F1' }]);
  await s.rulings.open(SPOT);
  assert.deepEqual(s.labels(), [['고침(추천)', '둠']]);
  await s.tap('둠');
  assert.deepEqual(s.flow.calls, [[SPOT, { F1: 'keep' }]]);
});

test('a button of an earlier stop, another bot or an unknown token changes nothing', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const go = s.bot.sent[0].keyboard![0][0].callback_data;

  await s.press('rf:0000000000000000:go', 11);
  await s.press('rf:nonsense', 11);
  assert.deepEqual(s.bot.expired, [11, 11]);

  const other = new FakeBot('2:100');
  s.on.bot = other;
  await s.press(go, 11);
  assert.deepEqual(other.expired, [11]);
  assert.equal(other.edits.length + s.bot.edits.length, 0);

  s.on.bot = s.bot;
  (s.flow.run!.steps.review.pause as { visit: number }).visit = 4;
  await s.press(go, 11);
  assert.equal(s.flow.calls.length, 0);
  assert.equal(s.flow.run!.steps.review.pause!.visit, 4);
  assert.equal(s.bot.answers.at(-1), '이미 처리한 판정입니다');
  assert.equal(s.bot.screen().keyboard, null);
});

test('a screen that could not be edited is drawn again by the next press', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const oneByOne = s.bot.sent[0].keyboard![1][0].callback_data;
  s.bot.editOk = false;
  await s.press(oneByOne);
  s.bot.editOk = true;
  await s.press(oneByOne);
  assert.equal(s.bot.edits.length, 2);
  assert.deepEqual(s.bot.edits[1], s.bot.edits[0]);
  assert.deepEqual(s.saved().messages[0].view, { at: 'pick', index: 0, only: 'all' });
  assert.equal(s.flow.calls.length, 0);
});

test('ruled on the dashboard first the message shows that result', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  await s.tap('하나씩 고르기');
  await s.tap('둠');
  s.flow.rule(SUGGESTED);
  await settle();
  assert.match(s.bot.screen().html, /대시보드에서 처리함[\s\S]*고르던 것은 보내지 않았습니다/);
  assert.equal(s.bot.screen().keyboard, null);
  await s.tapData('p:1:k');
  assert.equal(s.bot.answers.at(-1), '이미 처리한 판정입니다');
  assert.equal(s.flow.calls.length, 0);
});

test('both at once, the later one is told', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  s.flow.answer = () => {
    s.flow.rule(KEPT);
    return { ok: false, error: '이 단계에는 기다리는 결정이 없음' };
  };
  await s.tap('추천대로 진행');
  await settle();
  assert.equal(s.flow.calls.length, 1);
  assert.deepEqual(s.bot.answers, ['이미 처리한 판정입니다']);
  assert.match(s.bot.screen().html, /대시보드에서 처리함/);
  assert.equal(s.bot.edits.length, 1);
});

test('a cancelled run says so', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  s.flow.cancel();
  await settle();
  assert.match(s.bot.screen().html, /실행이 중단되어 판정하지 않았습니다/);
  assert.equal(s.bot.screen().keyboard, null);
});

test('a stop the engine replaced says why', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  s.flow.answer = () => {
    s.flow.run!.steps.review.pause = { kind: 'failure', visit: 4, error: '구현 허용이 꺼져 있음', permission: true };
    return { ok: false, error: '적용하지 못함' };
  };
  await s.tap('추천대로 진행');
  assert.match(s.bot.screen().html, /판정하지 못했습니다: 구현 허용이 꺼져 있음/);
  assert.equal(s.bot.screen().keyboard, null);
  assert.deepEqual(s.bot.answers, [undefined]);
});

test('the end of a stop is read from the run', () => {
  const run = waitingRun();
  assert.equal(rulingEnd(run, SPOT), null);
  assert.deepEqual(rulingEnd(null, SPOT), { state: 'ended' });
  assert.deepEqual(rulingEnd({ ...run, steps: { review: { taskRework: {} } } } as unknown as FlowRun, SPOT), { state: 'ended' });
  const decided = { nodeId: 'review', visit: 3, action: 'rule_findings', rulings: KEPT, reworkTo: 'build', active: false, at: 1 };
  assert.deepEqual(rulingEnd({ ...run, finishedAt: 1, decisions: [decided] }, SPOT), { state: 'ruled', rulings: KEPT, via: 'dashboard', reworkTo: 'build' });
  const side = { ...run, steps: { build: { tasks: { T2: { pause: { kind: 'recovery', visit: 4, reason: '재시작' } } } } } } as unknown as FlowRun;
  assert.deepEqual(rulingEnd(side, { runId: 'run1', nodeId: 'build', visit: 3, taskId: 'T2' }), { state: 'refused', reason: '재시작' });
});

test('a busy run is tried three more times and keeps the picks', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  await s.tap('하나씩 고르기');
  await s.tap('둠');
  await s.tap('둠(추천)');
  const edits = s.bot.edits.length;
  s.flow.answer = () => ({ ok: false, error: '같은 실행의 다른 요청을 처리하는 중' });
  await s.tap('보내기');
  assert.equal(s.flow.calls.length, 4);
  assert.deepEqual(s.waits, [500, 500, 500]);
  assert.equal(s.bot.answers.at(-1), '잠시 뒤 다시 눌러 주세요');
  assert.equal(s.bot.edits.length, edits);
  assert.deepEqual(s.saved().messages[0].picks, { F1: 'keep', F3: 'keep' });
  s.flow.answer = undefined;
  await s.tap('보내기');
  assert.match(s.bot.screen().html, /텔레그램에서 처리함/);
});

test('after a restart the buttons go on where they were, also without a message number', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  await s.tap('하나씩 고르기');
  await s.tap('둠');
  const file = s.saved();
  delete file.messages[0].messageId;
  fs.writeFileSync(s.saveFile, JSON.stringify(file));
  s.restart();
  await s.rulings.reconcile();
  assert.equal(s.rulings.owns(11), false);
  await s.tap('둠(추천)');
  assert.equal(s.saved().messages[0].messageId, 11);
  assert.equal(s.rulings.owns(11), true);
  assert.equal(s.bot.screen().keyboard![0][0].text, '보내기');
  s.restart();
  await s.tap('보내기');
  assert.deepEqual(s.flow.calls, [[SPOT, KEPT]]);
});

test('a press before the recovery waits for it', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const recovery = gate();
  s.flow.recovered = recovery.closed;
  s.restart();
  const pressed = s.tap('추천대로 진행');
  const reconciled = s.rulings.reconcile();
  await settle();
  assert.equal(s.flow.calls.length + s.bot.edits.length + s.bot.answers.length, 0);
  recovery.release();
  await Promise.all([pressed, reconciled]);
  assert.equal(s.flow.calls.length, 1);
});

test('routines turned off leave the buttons', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  s.on.flow = undefined;
  await s.tap('추천대로 진행');
  assert.deepEqual(s.bot.answers, ['작업 루틴이 꺼져 있습니다']);
  assert.equal(s.bot.edits.length, 0);
});

test('routines or the bot turned off change no message', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const before = s.saved();
  s.flow.run!.finishedAt = 1;
  delete s.flow.run!.steps.review.pause;
  for (const off of ['flow', 'bot'] as const) {
    s.on[off] = undefined;
    await s.rulings.reconcile();
    s.rulings.runChanged(s.flow.run!);
    await settle();
    assert.equal(s.bot.edits.length, 0);
    assert.deepEqual(s.saved(), before);
    s.on.flow = s.flow;
    s.on.bot = s.bot;
  }
  s.flow.run = waitingRun();
  await s.tap('추천대로 진행');
  assert.equal(s.flow.calls.length, 1);
});

test('a message of a bot or chat that was changed is left as it is', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const other = new FakeBot('1:200');
  s.on.bot = other;
  await s.rulings.reconcile();
  assert.equal(other.edits.length + s.bot.edits.length, 0);
  assert.equal(s.saved().messages[0].done, true);
});

test('a number that another bot used is not owned', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  assert.equal(s.rulings.owns(11), true);
  assert.equal(s.rulings.owns(12), false);
  s.on.bot = new FakeBot('2:100');
  assert.equal(s.rulings.owns(11), false);
  s.on.bot = undefined;
  assert.equal(s.rulings.owns(11), false);
});

test('a press received by the old bot only expires in its original chat', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const other = new FakeBot('2:200');
  s.on.bot = other;
  await s.press(`rf:${s.token()}:go`, 11, s.bot);
  assert.deepEqual(other.expired, []);
  assert.deepEqual(other.edits, []);
  assert.deepEqual(s.bot.expired, [11]);
  assert.deepEqual(s.flow.calls, []);
});

test('a press waiting for recovery expires if the chat changes', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const recovery = gate();
  s.flow.recovered = recovery.closed;
  const pressed = s.tap('추천대로 진행');
  await settle();
  const other = new FakeBot('1:200');
  s.on.bot = other;
  recovery.release();
  await pressed;
  assert.deepEqual(s.flow.calls, []);
  assert.deepEqual(s.bot.expired, [11]);
  assert.deepEqual(other.expired, []);
  assert.deepEqual(other.edits, []);
});

test('a busy ruling is not retried after the chat changes', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const other = new FakeBot('1:200');
  s.flow.answer = () => {
    s.on.bot = other;
    return { ok: false, error: '같은 실행의 다른 요청을 처리하는 중' };
  };
  await s.tap('추천대로 진행');
  assert.equal(s.flow.calls.length, 1);
  assert.deepEqual(s.waits, [500]);
  assert.deepEqual(s.bot.expired, [11]);
  assert.deepEqual(other.expired, []);
  assert.deepEqual(other.edits, []);
});

test('a message put away on a settings change expires if its stop still waits', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  s.on.bot = new FakeBot('2:100');
  await s.rulings.reconcile();
  assert.equal(s.saved().messages[0].done, true);
  s.on.bot = s.bot;
  await s.tap('추천대로 진행');
  assert.deepEqual(s.bot.expired, [11]);
  assert.deepEqual(s.flow.calls, []);
});

test('a ruling on the dashboard during an edit has the last word', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  const edit = gate();
  s.bot.editGate = edit.closed;
  const pressed = s.tap('하나씩 고르기');
  await settle();
  assert.equal(s.bot.edits.length, 1);
  s.flow.rule(SUGGESTED);
  await settle();
  assert.equal(s.bot.edits.length, 1);
  edit.release();
  await pressed;
  await settle();
  assert.equal(s.bot.edits.length, 2);
  assert.match(s.bot.screen().html, /대시보드에서 처리함/);
  assert.equal(s.bot.screen().keyboard, null);
});

test('a message ruled on before its number is known still turns into the result', async (t) => {
  const s = setup(t);
  const send = gate();
  s.bot.sendGate = send.closed;
  const opened = s.rulings.open(SPOT);
  assert.equal(s.saved().messages.length, 1);
  assert.equal(s.saved().messages[0].messageId, undefined);
  s.flow.rule(SUGGESTED);
  await settle();
  send.release();
  await opened;
  await settle();
  assert.equal(s.bot.edits.length, 1);
  assert.equal(s.bot.edits[0].messageId, 11);
  assert.equal(s.bot.edits[0].keyboard, null);
});

test('a message that could not be sent is not kept', async (t) => {
  const s = setup(t);
  s.bot.sendOk = false;
  await s.rulings.open(SPOT);
  assert.deepEqual(s.saved().messages, []);
});

test('a message that cannot be edited is tried once per change of the hub, not per change of the run', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  s.bot.editOk = false;
  s.flow.rule(SUGGESTED);
  s.rulings.runChanged(s.flow.run!);
  s.rulings.runChanged(s.flow.run!);
  await settle();
  assert.equal(s.bot.edits.length, 1);
  assert.equal(s.saved().messages[0].done, undefined);
  await s.rulings.reconcile();
  assert.equal(s.bot.edits.length, 2);
  s.bot.editOk = true;
  await s.tapData('go');
  assert.equal(s.bot.edits.length, 3);
  assert.equal(s.saved().messages[0].done, true);
  assert.equal(s.flow.calls.length, 0);
});

test('a file that cannot be read starts empty', async (t) => {
  const s = setup(t);
  fs.writeFileSync(s.saveFile, '{ not json');
  s.restart();
  await s.press('rf:0000000000000000:go', 11);
  assert.deepEqual(s.bot.expired, [11]);
  await s.rulings.open(SPOT);
  assert.equal(s.saved().messages.length, 1);
});

test('a file that cannot be written does not stop the message or the buttons', async (t) => {
  const blocker = path.join(os.tmpdir(), `telegram-rulings-blocker-${process.pid}`);
  fs.writeFileSync(blocker, '');
  t.after(() => fs.rmSync(blocker, { force: true }));
  const s = setup(t, path.join(blocker, 'telegram-rulings.json'));
  await s.rulings.open(SPOT);
  assert.equal(s.bot.sent.length, 1);
  await s.tap('하나씩 고르기');
  await s.tap('둠');
  await s.tap('둠(추천)');
  await s.tap('보내기');
  assert.deepEqual(s.flow.calls, [[SPOT, KEPT]]);
  await s.rulings.reconcile();
  s.rulings.runChanged(s.flow.run!);
});

test('the hundred and first message drops an ended one', async (t) => {
  const s = setup(t);
  const old = (i: number) => ({
    ...SPOT, token: i.toString(16).padStart(16, '0'), bot: '1:100', messageId: 1000 + i, view: { at: 'start' }, picks: {},
    round: 1, items: [{ id: 'F1' }], repeats: [], ...(i === 50 && { done: true }),
  });
  fs.writeFileSync(s.saveFile, JSON.stringify({ messages: Array.from({ length: 100 }, (_, i) => old(i)) }));
  s.restart();
  await s.rulings.open(SPOT);
  let ids = s.saved().messages.map(({ messageId }) => messageId);
  assert.equal(ids.length, 100);
  assert.deepEqual([ids[0], ids.includes(1050), ids.at(-1)], [1000, false, 11]);
  await s.rulings.open(SPOT);
  ids = s.saved().messages.map(({ messageId }) => messageId);
  assert.deepEqual([ids.length, ids[0], ids.at(-1)], [100, 1001, 12]);
});

test('the file holds no text of a finding', async (t) => {
  const s = setup(t);
  await s.rulings.open(SPOT);
  await s.tap('하나씩 고르기');
  await s.tap('고침(추천)');
  const text = fs.readFileSync(s.saveFile, 'utf8');
  assert.doesNotMatch(text, /제목|이유|설명|Path\.ts|내 작업 방식/);
  const [{ token, ...rest }] = s.saved().messages;
  assert.deepEqual(rest, {
    ...SPOT, bot: '1:100', messageId: 11, view: { at: 'pick', index: 1, only: 'all' }, picks: { F1: 'fix' }, round: 4,
    items: [{ id: 'F1' }, { id: 'F2', dupOf: 'F1' }, { id: 'F3' }], repeats: ['F4'],
  });
});

test('a run that is gone does not throw', async (t) => {
  const s = setup(t);
  await s.rulings.open({ ...SPOT, runId: 'gone' });
  assert.equal(s.bot.sent.length, 0);
  await s.rulings.open(SPOT);
  const run = s.flow.run!;
  s.flow.run = null;
  s.rulings.runChanged(run);
  await settle();
  assert.match(s.bot.screen().html, /실행이 중단되어/);
  await s.rulings.reconcile();
  await s.tapData('go');
  assert.equal(s.bot.edits.length, 1);
});
