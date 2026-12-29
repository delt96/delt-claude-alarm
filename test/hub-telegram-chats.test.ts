// Must stay the first import: it redirects the home directory before any src module reads it.
import { buttonsOf, fakeTelegram, GROUP, routineHub, telegramTo, waitFor } from './helpers/hub-telegram.js';
import { mock, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { runRepos } from '../src/flow/run-repos.js';
import type { FlowDefinition } from '../src/flow/types.js';
import type { HubServer } from '../src/hub/server.js';
import { TelegramBot } from '../src/hub/telegram.js';
import { UPLOADS_DIR } from '../src/shared/constants.js';
import { TOKEN } from './helpers/hub-features-fixture.js';
import { linearDef, roleOf } from './helpers/flow-engine-fixture.js';
import { implementNode, jobNode } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const PORT = 7954;

const ROUTINE: FlowDefinition = linearDef('routine', [
  { id: 'talk', kind: 'chat', ai: 'claude', chat: { aiStarts: true } },
  { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
  { id: 'check', kind: 'approve', approve: { reworkTo: 'plan' } },
  implementNode(),
  jobNode('test', false),
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
  jobNode('push', true),
  { id: 'report', kind: 'report' },
], [['check', 'plan'], ['approve', 'implement']]);

const telegram = fakeTelegram();
mock.method(TelegramBot.prototype, 'startPolling', () => {});

const managerOf = (hub: HubServer) => (hub as any).flowManager;
const titlesTold = () => telegram.webhook.map(({ title }) => title.replace(/^\[.*?\] /, ''));
const filesIn = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

/** A connected session, which would get a reply that leaks out of the routine */
async function session(t: TestContext, hub: HubServer, cwd: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/channel?token=${TOKEN}`);
  t.after(() => ws.terminate());
  const inbox: Array<{ type: string }> = [];
  ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({
    type: 'register',
    session: { id: 'sample', name: 'sample', status: 'idle', connectedAt: 0, lastActivity: 0, cwd, channelEnabled: true },
  }));
  await waitFor(() => telegram.botOf(hub).getSessions().length, (count) => count === 1);
  return async (): Promise<string[]> => {
    await new Promise<void>((resolve) => { ws.once('pong', () => resolve()); ws.ping(); });
    return inbox.map(({ type }) => type).filter((type) => type.endsWith('_to_session'));
  };
}

test('a routine is taken from the conversation to the push by Telegram alone', async (t) => {
  const s = routineHub(t, telegram, PORT, ROUTINE);
  const hub = await s.start();
  const delivered = await session(t, hub, s.fx.repo);
  const { id } = await s.fx.startRun(ROUTINE.id);
  const talks = () => s.fx.agent.calls.filter((call) => roleOf(call) === 'chat');

  const first = await s.sent('chats');
  const worktree = runRepos(await s.fx.run(id))[0].worktree!;
  assert.match(telegram.shown(first).text, /Waiting for your reply in the conversation/);
  assert.match(telegram.shown(first).text, /chat answer/);

  await telegram.reply(hub, first, { text: 'sample words for the plan' });
  const second = await s.sent('chats', 1);
  assert.ok(talks().at(-1)!.brief.includes('sample words for the plan'));
  await waitFor(() => telegram.shown(first).text, (text: string) => /Replied on Telegram/.test(text));

  await telegram.reply(hub, second, { caption: 'sample words under a photo', photo: true });
  const third = await s.sent('chats', 2);
  const said = (await s.fx.run(id)).chat.filter(({ role }) => role === 'user').at(-1)!;
  assert.deepEqual([said.text, said.via, said.photos?.length], ['sample words under a photo', 'telegram', 1]);
  assert.ok(talks().at(-1)!.brief.includes(said.photos![0].id));

  const [asked, downloads] = [talks().length, telegram.bodies('getFile').length];
  await telegram.reply(hub, first, { caption: 'sample words too late', photo: true });
  assert.equal(telegram.texts().at(-1), 'This is an earlier message. Reply to the latest one.');
  assert.deepEqual([talks().length, telegram.bodies('getFile').length], [asked, downloads]);
  assert.deepEqual([filesIn(path.join(s.fx.dir, 'photos', 'pending')), filesIn(UPLOADS_DIR)], [[], []]);
  assert.equal((await s.fx.run(id)).chat.some(({ text }) => text === 'sample words too late'), false);

  await telegram.press(hub, third, 'ok');
  await telegram.press(hub, third, 'c_ok');
  const planned = await s.sent('approvals');
  await telegram.press(hub, planned, 'ok');
  const tested = await s.sent('approvals', 1);
  assert.match(telegram.shown(tested).text, /Waiting for your approval to push/);
  await telegram.press(hub, tested, 'ok');
  await telegram.press(hub, tested, 'c_ok');

  const run = await s.ended(id);
  assert.deepEqual(run.decisions.map(({ action, nodeId, via }) => [action, nodeId, via]),
    [['confirm', 'talk', 'telegram'], ['approve', 'check', 'telegram'], ['approve', 'approve', 'telegram']]);
  assert.equal(git(s.bare, 'rev-parse', 'refs/heads/main'), run.decisions[2].seen!.repo.head);
  assert.deepEqual(await delivered(), []);
  // A wait for an answer goes to neither the desktop nor a webhook.
  await waitFor(titlesTold, (list) => list.includes('Finished'));
  assert.deepEqual(titlesTold(), ['Waiting for your approval', 'Waiting for your approval', 'Finished']);
  const saved = ['chats', 'approvals'].map((kind) => fs.readFileSync(path.join(s.fx.dir, `telegram-${kind}.json`), 'utf8')).join('\n');
  for (const words of ['chat answer', 'sample words']) assert.equal(saved.includes(words), false, words);
  s.assertNotTold(worktree);
});

test('a group gets only that something waits', async (t) => {
  const s = routineHub(t, telegram, PORT, ROUTINE);
  const hub = await s.start(telegramTo(GROUP));
  const delivered = await session(t, hub, s.fx.repo);
  const { id } = await s.fx.startRun(ROUTINE.id);
  const notice = (pattern: RegExp) => waitFor(
    () => telegram.calls.find((c) => c.api === 'sendMessage' && pattern.test(c.body.text)), Boolean);

  const talking = await notice(/A group chat cannot hold the conversation/);
  await telegram.reply(hub, talking!.id!, { text: 'sample words from a group' }, GROUP);
  assert.equal(telegram.texts().at(-1), 'Answer routines in the dashboard.');
  assert.deepEqual(await delivered(), []);

  const { visit } = (await s.stopAt(id, 'talk')).steps.talk.pause!;
  assert.deepEqual(await managerOf(hub).chatConfirm({ runId: id, nodeId: 'talk', visit }), { ok: true });
  await notice(/A group chat cannot approve on Telegram/);
  await telegram.idle(hub);
  assert.deepEqual([telegram.screens('rc'), telegram.screens('ra')], [[], []]);
  assert.equal(telegram.calls.some((c) => buttonsOf(c.body).length > 0 || /chat answer|Tasks:|sample words/.test(c.body.text ?? '')), false);
  assert.equal((await s.fx.run(id)).steps.check.pause?.kind, 'approve');
});

test('a conversation that began while Telegram was off is not sent once it is on', async (t) => {
  const s = routineHub(t, telegram, PORT, ROUTINE);
  const off = { ...telegramTo(), enabled: false };
  let hub = await s.start(off);
  const { id } = await s.fx.startRun(ROUTINE.id);
  await waitFor(() => s.stored('chats'), ([entry]) => entry?.skipped);
  const settled = async () => {
    await managerOf(hub).recovered;
    await new Promise((resolve) => setImmediate(resolve));
    await telegram.idle(hub);
  };

  assert.equal((await s.fx.post('/api/telegram', { telegram: telegramTo() })).status, 200);
  await settled();
  await hub.stop();
  hub = await s.start();
  await settled();
  assert.deepEqual(telegram.screens('rc'), []);

  // The next wait of the same conversation is sent as usual.
  const { visit } = (await s.stopAt(id, 'talk')).steps.talk.pause!;
  assert.deepEqual(await managerOf(hub).chatSend({ runId: id, nodeId: 'talk', visit }, 'sample words'), { ok: true });
  await s.sent('chats');
  assert.equal(telegram.screens('rc').length, 1);
});
