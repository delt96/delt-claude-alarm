// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramBot } from '../src/hub/telegram.js';
import type { PermissionVerdictResult } from '../src/shared/types.js';

function makeBot(result: PermissionVerdictResult = 'confirmed') {
  const bot = new TelegramBot({ botToken: 'x', chatId: '111', enabled: true } as any);
  const verdicts: string[] = [];
  bot.onPermissionVerdict = (_s, requestId, behavior) => { verdicts.push(`${requestId}:${behavior}`); return result; };
  return { bot, verdicts };
}

function query(chatId: number) {
  return { id: 'q1', data: 'perm:allow:sess:req1', message: { chat: { id: chatId }, message_id: 1, text: '' } };
}

test('callbacks from another chat are ignored', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const { bot, verdicts } = makeBot();
  await (bot as any).handleCallbackQuery(query(999));
  assert.deepEqual(verdicts, []);
});

test('callbacks from the configured chat are handled', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const { bot, verdicts } = makeBot();
  await (bot as any).handleCallbackQuery(query(111));
  assert.deepEqual(verdicts, ['req1:allow']);
});

const PRESSES: Array<[PermissionVerdictResult, string]> = [['confirmed', 'Sending…'], ['sending', 'Sending…'], ['rejected', 'Expired']];
for (const [result, toast] of PRESSES) {
  test(`a button of an earlier version answers "${toast}" when the hub says ${result}, and only loses its buttons`, async (t) => {
    const calls: Array<{ api: string; body: any }> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: { body: string }) => {
      calls.push({ api: String(url).split('/').pop()!, body: JSON.parse(init.body) });
      return new Response('{}');
    });
    const { bot } = makeBot(result);
    await (bot as any).handleCallbackQuery(query(111));
    assert.deepEqual(calls, [
      { api: 'answerCallbackQuery', body: { callback_query_id: 'q1', text: toast } },
      { api: 'editMessageReplyMarkup', body: { chat_id: 111, message_id: 1, reply_markup: { inline_keyboard: [] } } },
    ]);
  });
}
