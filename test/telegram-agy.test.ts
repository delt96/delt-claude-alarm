import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramBot } from '../src/hub/telegram.js';
import { AGY_NO_MESSAGES } from '../src/shared/constants.js';

const base = { status: 'idle' as const, connectedAt: 0, lastActivity: 0 };
const claude = { ...base, id: 'c', name: 'c', displayName: 'proj' };
const agy = { ...base, id: 'g', name: 'g', displayName: 'gem', agentKind: 'agy' as const };

function setup(t: any) {
  const calls: Array<{ api: string; body: any }> = [];
  let nextId = 100;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: { body?: string }) => {
    calls.push({ api: String(url).split('/').pop()!, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextId++ } }));
  });
  const bot = new TelegramBot({ botToken: 'x', chatId: '111', enabled: true } as any);
  bot.getSessions = () => [claude, agy];
  const delivered: string[] = [];
  bot.onMessageToSession = (id, content) => { delivered.push(`${id}:${content}`); return true; };
  return { bot, calls, delivered };
}

const sent = (calls: Array<{ api: string; body: any }>) => calls.filter((c) => c.api === 'sendMessage');
const incoming = (bot: TelegramBot, msg: object) => (bot as any).handleIncomingMessage({ message_id: 1, chat: { id: 111 }, ...msg });

test('a plain text goes straight to the only non-agy session', async (t) => {
  const { bot, calls, delivered } = setup(t);
  await incoming(bot, { text: 'hello' });
  assert.deepEqual(delivered, ['c:hello']);
  assert.ok(sent(calls).every((c) => !c.body.reply_markup));
});

test('a reply to an agy message is answered with the refusal', async (t) => {
  const { bot, calls, delivered } = setup(t);
  await bot.sendNotification('g', 'agy · gem', 'Title', 'body');
  const messageId = (bot as any).messageSessionMap.keys().next().value;
  calls.length = 0;
  await incoming(bot, { text: 'hi', reply_to_message: { message_id: messageId } });
  assert.deepEqual(delivered, []);
  assert.deepEqual(sent(calls).map((c) => c.body.text), [`Not delivered: ${AGY_NO_MESSAGES}`]);
});
