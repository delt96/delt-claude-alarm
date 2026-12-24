// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { HUB_TEXT, hubText } from '../src/shared/hub-text.js';
import { formatDuration } from '../src/shared/workflows.js';
import { TelegramBot } from '../src/hub/telegram.js';

test('every hub text has both languages with the same parameters', () => {
  const names = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [key, [ko, en]] of Object.entries(HUB_TEXT)) {
    assert.ok(ko.trim() && en.trim(), key);
    assert.deepEqual(names(ko), names(en), key);
  }
});

test('a value is put in as it is', () => {
  assert.equal(hubText('en', 'workflowDone', { name: '$& {n} <b>' }), 'Workflow done: $& {n} <b>');
});

test('a duration is written in the asked language, English by default', () => {
  assert.deepEqual([5000, 60_000, 3_900_000].map((ms) => formatDuration(ms, 'ko')), ['5초', '1분', '1시간 5분']);
  assert.equal(formatDuration(3_900_000), '1h 5m');
});

test('the bot speaks the language of the hub', async (t) => {
  const calls: Array<{ api: string; body: any }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: { body?: string }) => {
    calls.push({ api: String(url).split('/').pop()!, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
  });
  const bot = new TelegramBot({ botToken: 'x', chatId: '111', enabled: true } as any, () => 'ko');
  const last = (api: string) => calls.filter((c) => c.api === api).at(-1)!.body;

  await bot.sendPermissionRequest('s1', 'proj', 'r1', 'Bash', 'run', '{"command":"ls"}');
  assert.match(last('sendMessage').text, /^⚠️ <b>권한 요청<\/b> — proj\n/);
  assert.deepEqual(last('sendMessage').reply_markup.inline_keyboard[0].map((b: any) => b.text), ['✅ 허용', '❌ 거절']);

  await (bot as any).handleIncomingMessage({ message_id: 1, chat: { id: 111 }, text: 'hi' });
  assert.equal(last('sendMessage').text, '연결된 세션이 없습니다.');

  await bot.sendQuestion('s1', 'proj', { sessionId: 's1', requestId: 'r2', timestamp: 0, questions: [{ id: 'q1', question: 'Name?', options: null, allowOther: true }] });
  assert.match(last('sendMessage').text, /^❓ <b>질문<\/b> — proj/);
  assert.match(last('sendMessage').text, /<i>이 메시지에 답장으로 답을 써 주세요\.<\/i>$/);
  await bot.resolveQuestion('s1', 'r2', 'answered', { q1: 'x' }, 'dashboard');
  assert.match(last('editMessageText').text, /✅ <b>x<\/b> \(대시보드\)$/);

  bot.getSessions = () => [{ id: 's1', name: 's1', displayName: 's1', status: 'idle', connectedAt: 0, lastActivity: 0 }];
  bot.onMessageToSession = () => false;
  await (bot as any).handleIncomingMessage({ message_id: 2, chat: { id: 111 }, text: 'hi' });
  assert.equal(last('sendMessage').text, '전달하지 못했습니다: 세션 연결이 끊겼습니다');
});

test('telegram.ts does not spell out a text from the table', () => {
  const file = new URL('../src/hub/telegram.ts', import.meta.url);
  const source = ts.createSourceFile('telegram.ts', fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const literals: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) literals.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  const found: string[] = [];
  for (const [key, [, en]] of Object.entries(HUB_TEXT)) {
    for (const part of en.split(/\{\w+\}/).map((s) => s.trim()).filter((s) => s.length >= 3)) {
      const whole = new RegExp(`(?<![A-Za-z_])${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z_])`);
      if (literals.some((l) => whole.test(l))) found.push(`${key}: ${part}`);
    }
  }
  assert.deepEqual(found, []);
});
