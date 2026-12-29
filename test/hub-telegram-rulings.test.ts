// Must stay the first import: it redirects the home directory before any src module reads it.
import { featureHub, gitRepo, TOKEN, until } from './helpers/hub-features-fixture.js';
import { mock, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { FlowEngine } from '../src/flow/engine.js';
import { GUIDE_MARK } from '../src/flow/guide.js';
import type { FlowDefinition, FlowRun, StepNode } from '../src/flow/types.js';
import { TelegramBot } from '../src/hub/telegram.js';
import { deferred, linearDef, roleOf } from './helpers/flow-engine-fixture.js';
import { found, playRounds, rulingsText, type Round } from './helpers/repeat-findings.js';

const PORT = 7963;
const CHAT = 1;
const TITLE = '저장 순서가 뒤바뀜';
const REASON = '저장 순서를 바꾼다';
const WEBHOOK = 'http://webhook.invalid/';
const TELEGRAM = { enabled: true, botToken: '1:test', chatId: String(CHAT) };

type Call = { api: string; body: any; id?: number };
const calls: Call[] = [];
const webhook: Array<{ title: string; message: string }> = [];
let messageId = 100;
let editError: string | undefined;

// Replaced for the whole file, so that nothing sent late by a stopping hub can leave the machine.
globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
  const url = String(input);
  const body = init?.body ? JSON.parse(init.body) : undefined;
  if (url === WEBHOOK) {
    webhook.push(body);
    return new Response('{}');
  }
  assert.ok(url.startsWith('https://api.telegram.org/'), url);
  const api = url.split('/').pop()!.split('?')[0];
  const call: Call = { api, body };
  calls.push(call);
  if (api === 'editMessageText' && editError) {
    return new Response(JSON.stringify({ ok: false, error_code: 400, description: editError }), { status: 400 });
  }
  call.id = ++messageId;
  return new Response(JSON.stringify({ ok: true, result: { message_id: call.id, chat: { type: 'private' } } }));
}) as typeof fetch;
mock.method(TelegramBot.prototype, 'startPolling', () => {});

const called = (api: string) => calls.filter((c) => c.api === api).map((c) => c.body);
const sent = () => called('sendMessage').map((b) => b.text as string);
const edits = () => called('editMessageText').map((b) => b.text as string);
const toasts = () => called('answerCallbackQuery').map((b) => b.text as string | undefined);
const rulingMessages = () => called('sendMessage').filter((b) => b.reply_markup?.inline_keyboard[0][0].callback_data.startsWith('rf:'));

const botOf = (hub: unknown) => (hub as any).telegramBot;
const managerOf = (hub: unknown) => (hub as any).flowManager;

/** Presses a button of the newest ruling message, named by the end of its callback data. */
async function press(hub: unknown, code: string, chat = CHAT): Promise<void> {
  const messages = rulingMessages();
  assert.ok(messages.length, 'no ruling message was sent');
  const message = messages.at(-1)!;
  const data = message.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data).find((d: string) => d.endsWith(`:${code}`));
  assert.ok(data, `no button "${code}"`);
  const { id } = calls.find((c) => c.body === message)!;
  await botOf(hub).handleCallbackQuery({ id: 'q', data, from: { id: chat }, message: { message_id: id, chat: { id: chat, type: 'private' } } });
}

const reply = (hub: unknown, to: number, text: string) =>
  botOf(hub).handleIncomingMessage({ message_id: 1, chat: { id: CHAT }, text, reply_to_message: { message_id: to } });

const ROUND: Round = {
  findings: [found(TITLE, 'important'), found('안내 문구가 빠짐')],
  rulings: [{ id: 'F1', action: 'fix', reason: REASON }, { id: 'F2', action: 'keep' }],
};

const documentDef: FlowDefinition = {
  ...linearDef('drafting', [
    { id: 'draft', kind: 'write', ai: 'codex' },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'draft' } },
  ], [['review', 'draft']]),
  conductor: { roles: [{ ai: 'claude' }], autoProceed: false },
};

function setup(t: TestContext, defs: FlowDefinition[] = [documentDef]) {
  calls.length = 0;
  webhook.length = 0;
  editError = undefined;
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  for (const [key, value] of [['user.name', 'test'], ['user.email', 'test@example.invalid']]) {
    execFileSync('git', ['config', key, value], { cwd: fx.repo, windowsHide: true });
  }
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify(defs));
  const start = (flow = fx.flowConfig) => fx.start({ config: { language: 'en', flow, webhooks: [{ url: WEBHOOK }], telegram: TELEGRAM } });
  const stored = (): Array<Record<string, any>> => {
    const file = path.join(fx.dir, 'telegram-rulings.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).messages : [];
  };
  // The message number is saved after the send, so a press or a reply can rely on it.
  const asked = (count = 1) => until(stored, (list) => list.filter((m) => m.messageId !== undefined).length >= count);
  const ended = (at = 0) => until(stored, (list) => list[at]?.done);
  return { fx, start, stored, asked, ended };
}

async function stopped(t: TestContext, round: Round = ROUND) {
  const s = setup(t);
  playRounds({ agent: s.fx.agent } as Parameters<typeof playRounds>[0], [round]);
  const hub = await s.start();
  const { id } = await s.fx.startRun(documentDef.id);
  await s.asked();
  return { ...s, hub, id };
}

const finished = (s: { fx: ReturnType<typeof featureHub> }, id: string) => until(() => s.fx.run(id), (r) => r.status === 'done');
const ruled = (run: FlowRun) => run.decisions.filter(({ action }) => action === 'rule_findings');

test('a finding is ruled from Telegram and the message turns into the result', async (t) => {
  const s = await stopped(t);
  await press(s.hub, 'go');
  const run = await finished(s, s.id);
  assert.deepEqual(ruled(run).map(({ via }) => via), ['telegram']);
  assert.equal(sent().filter((text) => text.includes('Waiting for your ruling')).length, 1);
  assert.equal(webhook.some(({ message }) => message.includes(TITLE) || message.includes(REASON)), false);
  assert.ok(webhook.some(({ title }) => title.includes('Waiting for your ruling')));
  await s.ended();
  assert.match(edits().at(-1)!, /Ruled on Telegram/);
});

test('a press from another chat is ignored', async (t) => {
  const s = await stopped(t);
  await press(s.hub, 'go', 999);
  assert.deepEqual(toasts(), []);
  assert.deepEqual(ruled(await s.fx.run(s.id)), []);
  assert.equal((await s.fx.run(s.id)).steps.review.pause?.kind, 'conductor_ask');
});

test('the way to fix reaches the worker from a press', async (t) => {
  const s = await stopped(t);
  await press(s.hub, 'go');
  await finished(s, s.id);
  const [, rework] = s.fx.agent.calls.filter((c) => roleOf(c) === 'write');
  assert.ok(rework.brief.includes(`${GUIDE_MARK}${REASON}`), rework.brief);
});

test('an approval cannot be answered this way', async (t) => {
  const def = linearDef('approving', [
    { id: 'draft', kind: 'write', ai: 'codex' },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'draft' } },
  ], [['approve', 'draft']]);
  const s = setup(t, [def]);
  const hub = await s.start();
  const { id } = await s.fx.startRun(def.id);
  const { steps } = await until(() => s.fx.run(id), (run) => run.steps.approve.pause);
  const spot = { runId: id, nodeId: 'approve', visit: steps.approve.pause!.visit };
  const result = await managerOf(hub).ruleFindings(spot, {});
  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.equal((await s.fx.run(id)).steps.approve.pause?.kind, 'approve');
  assert.deepEqual((await s.fx.run(id)).decisions, []);
});

test('a hub that starts again takes a button pressed meanwhile', async (t) => {
  for (const failing of [false, true]) {
    await t.test(failing ? 'also after a recovery that failed' : 'once the recovery has ended', async (t) => {
      const s = await stopped(t);
      await s.hub.stop();
      const gate = deferred();
      const recover = FlowEngine.prototype.recover;
      t.mock.method(FlowEngine.prototype, 'recover', async function (this: FlowEngine) {
        await gate.promise;
        if (failing) throw new Error('no recovery');
        await recover.call(this);
      });
      const hub = await s.start();
      const pressed = press(hub, 'go');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(toasts(), []);
      gate.resolve();
      await pressed;
      const run = await finished(s, s.id);
      assert.deepEqual(ruled(run).map(({ via }) => via), ['telegram']);
      assert.equal(rulingMessages().length, 1);
    });
  }
});

test('routines turned on later check the messages kept', async (t) => {
  const s = await stopped(t);
  await s.hub.stop();
  const file = path.join(s.fx.dir, 'runs', `${s.id}.json`);
  const run: FlowRun = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete run.steps.review.pause;
  run.status = 'cancelled';
  run.finishedAt = Date.now();
  fs.writeFileSync(file, JSON.stringify(run));
  await s.start({ ...s.fx.flowConfig, enabled: false });
  assert.deepEqual(edits(), []);
  assert.equal((await s.fx.setFlow(true)).status, 200);
  await s.ended();
  assert.match(edits().at(-1)!, /The run was stopped/);
});

test('saving the Telegram settings keeps the messages', async (t) => {
  const s = await stopped(t);
  const before = botOf(s.hub);
  const saved = await s.fx.post('/api/telegram', { telegram: { ...TELEGRAM, botToken: '1:test...' } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(botOf(s.hub), before);
  for (const enabled of [false, true]) {
    assert.equal((await s.fx.post('/api/telegram', { telegram: { ...TELEGRAM, enabled } })).status, 200);
  }
  assert.notEqual(botOf(s.hub), before);
  assert.equal(s.stored()[0].done, undefined);
  await press(s.hub, 'go');
  await finished(s, s.id);
  await s.ended();
});

test('a message ruled on while Telegram was off turns into the result once it is on again', async (t) => {
  const s = await stopped(t);
  assert.equal((await s.fx.post('/api/telegram', { telegram: { ...TELEGRAM, enabled: false } })).status, 200);
  const { visit } = (await s.fx.run(s.id)).steps.review.pause!;
  const result = await managerOf(s.hub).decide({
    type: 'flow_decision', runId: s.id, nodeId: 'review', visit, action: 'rule_findings', rulings: { F1: 'keep', F2: 'keep' },
  });
  assert.equal(result.ok, true, result.error);
  await finished(s, s.id);
  assert.deepEqual(edits(), []);
  assert.equal((await s.fx.post('/api/telegram', { telegram: TELEGRAM })).status, 200);
  await s.ended();
  assert.match(edits().at(-1)!, /Ruled in the dashboard/);
});

test('a ruling on the dashboard changes the message by itself', async (t) => {
  const s = await stopped(t);
  const { visit } = (await s.fx.run(s.id)).steps.review.pause!;
  await managerOf(s.hub).decide({
    type: 'flow_decision', runId: s.id, nodeId: 'review', visit, action: 'rule_findings', rulings: { F1: 'keep', F2: 'keep' },
  });
  await s.ended();
  assert.match(edits().at(-1)!, /Ruled in the dashboard/);
});

test('a task done in order and one done in parallel are ruled at their own stop', async (t) => {
  for (const mode of ['sequential', 'parallel'] as const) {
    await t.test(mode, async (t) => {
      const implement: NonNullable<StepNode['implement']> = { mode, taskReview: { reviewers: [[{ ai: 'codex' }]], recheck: [{ ai: 'codex' }] } };
      const def: FlowDefinition = {
        ...linearDef('tasks', [
          { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
          { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
          { id: 'implement', kind: 'implement', ai: 'codex', implement },
        ], [['approve', 'plan']]),
        conductor: { roles: [{ ai: 'claude' }] },
      };
      const s = setup(t, [def]);
      let reviews = 0;
      s.fx.agent.script = (req, role) => {
        if (role === 'plan') return { text: ['# 계획', '### T1: 작업 1', 'T1 본문', '완료 조건: T1 끝', '의존: 없음', '파일: f1.txt'].join('\n') };
        if (role === 'implement') {
          fs.writeFileSync(path.join(req.cwd, 'f1.txt'), 'one\n');
          for (const args of [['add', 'f1.txt'], ['commit', '--quiet', '-m', 'one']]) execFileSync('git', args, { cwd: req.cwd, windowsHide: true });
        }
        if (role === 'review' && reviews++ === 0) return { structured: { verdict: 'reject', findings: [found(TITLE)] } };
        if (role === 'conductor' && req.brief.includes('리뷰 지적 판정')) return rulingsText({ id: 'F1', action: 'ask' });
        return undefined;
      };
      const hub = await s.start();
      const { id } = await s.fx.startRun(def.id);
      const { steps } = await until(() => s.fx.run(id), (run) => run.steps.approve.pause);
      const pause = steps.approve.pause!;
      assert.ok(pause.kind === 'approve');
      const approved = await managerOf(hub).decide({
        type: 'flow_decision', runId: id, nodeId: 'approve', visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion,
      });
      assert.equal(approved.ok, true, approved.error);
      await s.asked();
      assert.match(rulingMessages()[0].text, /task T1/);
      assert.equal(s.stored()[0].taskId, mode === 'parallel' ? 'T1' : undefined);
      await press(hub, 'p:0:k');
      const run = await finished(s, id);
      assert.deepEqual(ruled(run).map(({ via, taskId }) => [via, taskId]), [['telegram', mode === 'parallel' ? 'T1' : undefined]]);
      await s.ended();
      assert.match(edits().at(-1)!, /The review of task T1 ends/);
    });
  }
});

test('a reply to a ruling is told to use the buttons, one to another notice stays as it was', async (t) => {
  const s = await stopped(t);
  const ruling = s.stored()[0].messageId;
  await reply(s.hub, ruling, '고쳐 주세요');
  assert.equal(sent().at(-1), 'Choose with the buttons');
  await press(s.hub, 'go');
  await finished(s, s.id);
  await s.ended();
  await until(() => sent(), (list) => list.some((text) => text.includes('Finished')));
  await reply(s.hub, messageId, '고마워');
  assert.equal(sent().at(-1), 'Answer routines in the dashboard.');
  await reply(s.hub, ruling, '고마워');
  assert.equal(sent().at(-1), 'Answer routines in the dashboard.');
});

test('the buttons identify a reply even before the ruling message number is saved', async (t) => {
  const s = await stopped(t);
  const messages = s.stored();
  const message_id = messages[0].messageId;
  const { reply_markup } = rulingMessages()[0];
  await s.hub.stop();
  delete messages[0].messageId;
  fs.writeFileSync(path.join(s.fx.dir, 'telegram-rulings.json'), JSON.stringify({ messages }));
  fs.rmSync(path.join(s.fx.dir, 'telegram-messages.json'));
  const hub = await s.start();

  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/channel?token=${TOKEN}`);
  t.after(() => ws.terminate());
  const inbox: Array<{ type: string }> = [];
  ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({
    type: 'register',
    session: { id: 'sample', name: 'sample', status: 'idle', connectedAt: 0, lastActivity: 0, cwd: s.fx.repo, channelEnabled: true },
  }));
  const bot = botOf(hub);
  await until(() => bot.getSessions().length, (count) => count === 1);
  const replyWith = (markup: unknown) => bot.handleIncomingMessage({
    message_id: 1, chat: { id: CHAT }, text: '고쳐 주세요', reply_to_message: { message_id, reply_markup: markup },
  });
  await replyWith(reply_markup);
  assert.equal(sent().at(-1), 'Choose with the buttons');
  await replyWith({ inline_keyboard: [[{ text: 'Old button', callback_data: 'rf:0000000000000000:go' }]] });
  assert.equal(sent().at(-1), 'Answer routines in the dashboard.');
  await new Promise<void>((resolve) => { ws.once('pong', () => resolve()); ws.ping(); });
  assert.ok(!inbox.some(({ type }) => type === 'message_to_session'));
  assert.equal(s.stored()[0].messageId, undefined);
});

test('an edit that changes nothing counts as done', async (t) => {
  const s = await stopped(t);
  editError = 'Bad Request: chat not found';
  await press(s.hub, 'go');
  await finished(s, s.id);
  await until(() => edits().length);
  assert.equal(s.stored()[0].done, undefined);
  editError = 'Bad Request: message is not modified: specified new message content is exactly the same';
  await press(s.hub, 'go');
  await s.ended();
  assert.equal(toasts().at(-1), 'This ruling was already handled');
});
