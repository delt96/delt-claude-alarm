// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SentMessages } from '../src/hub/sent-messages.js';
import { TelegramBot } from '../src/hub/telegram.js';
import type { RoutineInbox, RoutinePress, RoutineReply } from '../src/hub/telegram-doc.js';
import { logger } from '../src/shared/logger.js';

const ANSWER_THERE = 'Answer routines in the dashboard.';
const APPROVAL = 'ra:0123456789abcdef:1:ok';
const CHAT = 'rc:0123456789abcdef:1:confirm';
const RULING = 'rf:0123456789abcdef:go';

type Call = { api: string; url: string; init?: any; body: any };

function sentFile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-routine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'sent.json');
}

const kept = (file: string): string[] => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).messages : [];

type Answers = Partial<Record<string, () => Response | Promise<Response>>>;

function setup(t: TestContext, { config = {}, answers = {} as Answers, chatType = 'private' as string | null } = {}) {
  const calls: Call[] = [];
  let nextId = 50;
  t.mock.method(globalThis, 'fetch', async (input: unknown, init?: any) => {
    const url = String(input);
    const api = url.includes('/file/bot') ? 'file' : url.split('/').pop()!.split('?')[0];
    calls.push({ api, url, init, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body });
    if (answers[api]) return answers[api]!();
    if (api === 'getFile') return new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/p.png' } }));
    if (api === 'file') return new Response(new Uint8Array([1, 2, 3]));
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextId++, chat: { id: 111, ...(chatType && { type: chatType }) } } }));
  });
  const file = sentFile(t);
  const bot = new TelegramBot({ botToken: '1:secret', chatId: '111', enabled: true, ...config }, undefined, new SentMessages(file));
  bot.getSessions = () => [{ id: 'a', name: 'a', displayName: 'a', status: 'idle', connectedAt: 0, lastActivity: 0 }];
  const texts: string[] = [];
  bot.onMessageToSession = (_id, content) => { texts.push(content); return true; };
  bot.onImageToSession = () => { texts.push('photo'); return true; };
  const of = (api: string) => calls.filter((c) => c.api === api);
  const said = () => of('sendMessage').map((c) => c.body.text);
  return { bot, calls, of, said, texts, file };
}

function inbox({ messages = [] as number[], buttons = [] as string[] } = {}) {
  const presses: RoutinePress[] = [];
  const replies: RoutineReply[] = [];
  const owned: Array<[number, string]> = [];
  const self: RoutineInbox = {
    press: async (press) => { presses.push(press); },
    owns: (messageId, key) => { owned.push([messageId, key]); return messages.includes(messageId); },
    ownsButton: (data) => buttons.includes(data),
    reply: async (reply) => { replies.push(reply); },
  };
  return { self, presses, replies, owned };
}

const press = (bot: TelegramBot, data: string, chat: object = { id: 111, type: 'private' }, messageId = 7) =>
  (bot as any).handleCallbackQuery({ id: 'q', data, message: { chat, message_id: messageId, text: '' } });

const keyboard = (...data: string[]) => ({ inline_keyboard: [data.map((callback_data) => ({ text: 'x', callback_data }))] });

const reply = (bot: TelegramBot, to: number, extra: Record<string, unknown> = {}, buttons: string[] = []) =>
  (bot as any).handleIncomingMessage({
    message_id: 2,
    chat: { id: 111, type: 'private' },
    reply_to_message: { message_id: to, ...(buttons.length > 0 && { reply_markup: keyboard(...buttons) }) },
    ...extra,
  });

const size = (file_id: string, file_size: number) => ({ file_id, file_unique_id: file_id, width: 1, height: 1, file_size });

test('approval and conversation buttons go to their own inbox, with what the bot knows of the chat', async (t) => {
  const { bot, file } = setup(t);
  const approvals = inbox();
  const chats = inbox();
  bot.approvals = approvals.self;
  bot.chats = chats.self;
  await press(bot, APPROVAL);
  await press(bot, CHAT, { id: 111, type: 'supergroup' }, 8);
  await press(bot, APPROVAL, { id: 111 }, 9);
  assert.deepEqual(approvals.presses, [
    { queryId: 'q', data: APPROVAL, messageId: 7, isPrivate: true, bot },
    { queryId: 'q', data: APPROVAL, messageId: 9, isPrivate: false, bot },
  ]);
  assert.deepEqual(chats.presses, [{ queryId: 'q', data: CHAT, messageId: 8, isPrivate: false, bot }]);
  assert.deepEqual(kept(file), ['1:111:7', '1:111:8', '1:111:9']);
});

test('a button from another chat reaches no inbox and is not remembered', async (t) => {
  const { bot, calls, file } = setup(t);
  const approvals = inbox();
  bot.approvals = approvals.self;
  await press(bot, APPROVAL, { id: 999, type: 'private' });
  assert.deepEqual([approvals.presses, calls, kept(file)], [[], [], []]);
});

test('a message is remembered once however often its buttons are pressed', async (t) => {
  const { bot, file } = setup(t);
  bot.approvals = inbox().self;
  await press(bot, APPROVAL);
  await press(bot, APPROVAL);
  assert.deepEqual(kept(file), ['1:111:7']);
});

test('a button with no inbox connected is answered and stays', async (t) => {
  const { bot, of, calls } = setup(t);
  await press(bot, APPROVAL);
  await press(bot, CHAT);
  assert.deepEqual(of('answerCallbackQuery').map((c) => c.body.text), [ANSWER_THERE, ANSWER_THERE]);
  assert.equal(calls.length, 2);
});

test('a reply goes to the ruling, then the approval, then the conversation that owns it', async (t) => {
  const { bot, said, texts } = setup(t);
  const approvals = inbox({ messages: [1, 2] });
  const chats = inbox({ messages: [1, 2, 3] });
  bot.approvals = approvals.self;
  bot.chats = chats.self;
  bot.rulings = { press: async () => {}, owns: (id) => id === 1, ownsButton: () => false };
  for (const id of [1, 2, 3]) await reply(bot, id, { text: 'hi' });
  assert.deepEqual(said(), ['Choose with the buttons']);
  assert.deepEqual(approvals.replies.map((r) => r.messageId), [2]);
  assert.deepEqual(chats.replies.map((r) => r.messageId), [3]);
  assert.deepEqual(texts, []);
  assert.deepEqual(approvals.owned[0], [2, '1:111']);
});

test('a reply to a remembered message is given to its owner, not answered as a notice', async (t) => {
  const { bot, said } = setup(t);
  const sent = await bot.sendRoutine('<b>approve</b>', null);
  const approvals = inbox({ messages: [sent!.messageId] });
  bot.approvals = approvals.self;
  await reply(bot, sent!.messageId, { text: 'hi' });
  assert.equal(approvals.replies.length, 1);
  assert.deepEqual(said(), ['<b>approve</b>']);
});

test('the buttons of the message name its entry when its number was never saved', async (t) => {
  const { bot, texts } = setup(t);
  const approvals = inbox({ buttons: [APPROVAL] });
  const chats = inbox({ buttons: [CHAT] });
  bot.approvals = approvals.self;
  bot.chats = chats.self;
  await reply(bot, 7, { text: 'fix it' }, [APPROVAL]);
  await reply(bot, 8, { text: 'answer' }, [CHAT]);
  assert.deepEqual(approvals.replies.map((r) => r.buttons), [[APPROVAL]]);
  assert.deepEqual(chats.replies.map((r) => r.buttons), [[CHAT]]);
  assert.deepEqual(texts, []);
});

test('a reply carries the text or the caption and the largest photo', async (t) => {
  const { bot, calls } = setup(t);
  const chats = inbox({ messages: [7] });
  bot.chats = chats.self;
  await reply(bot, 7, { text: '  words  ' });
  await reply(bot, 7, { photo: [size('small', 1), size('large', 2)], caption: 'see this' });
  await reply(bot, 7, { photo: [size('huge', 11 * 1024 * 1024)] });
  await reply(bot, 7, { sticker: {} });
  const base = { messageId: 7, buttons: [], incomingId: 2, isPrivate: true, bot };
  assert.deepEqual(chats.replies, [
    { ...base, text: 'words' },
    { ...base, text: 'see this', photo: { fileId: 'large', size: 2 } },
    { ...base, text: '', photo: { fileId: 'huge', size: 11 * 1024 * 1024 } },
    { ...base, text: '' },
  ]);
  assert.deepEqual(calls, []);
});

test('a reply in a group, or in a chat of unknown type, is handed on as not private', async (t) => {
  const { bot, texts } = setup(t);
  const approvals = inbox({ messages: [7] });
  bot.approvals = approvals.self;
  await reply(bot, 7, { text: 'a', chat: { id: 111, type: 'group' } });
  await reply(bot, 7, { text: 'b', chat: { id: 111 } });
  await reply(bot, 7, { text: 'c', chat: { id: 999, type: 'private' } });
  assert.deepEqual(approvals.replies.map((r) => [r.text, r.isPrivate]), [['a', false], ['b', false]]);
  assert.deepEqual(texts, []);
});

test('a reply to approval or conversation buttons that nothing owns reaches no session', async (t) => {
  const { bot, said, texts } = setup(t);
  bot.approvals = inbox().self;
  bot.chats = inbox().self;
  await reply(bot, 7, { text: 'a' }, [APPROVAL]);
  await reply(bot, 8, { text: 'b' }, [CHAT]);
  await reply(bot, 9, { text: 'c' }, [RULING]);
  assert.deepEqual(said(), [ANSWER_THERE, ANSWER_THERE, ANSWER_THERE]);
  assert.deepEqual(texts, []);
});

test('a reply to a message that lost its send answer reaches no session after a button press removed its buttons', async (t) => {
  const { bot, said, texts } = setup(t);
  bot.approvals = inbox().self;
  await press(bot, APPROVAL);
  await reply(bot, 7, { text: 'late' });
  assert.deepEqual([said(), texts], [[ANSWER_THERE], []]);
});

test('a reply to any other message still reaches the session', async (t) => {
  const { bot, texts } = setup(t);
  bot.approvals = inbox({ messages: [7] }).self;
  bot.chats = inbox({ messages: [8] }).self;
  await reply(bot, 9, { text: 'hello' }, ['pc:abc']);
  assert.deepEqual(texts, ['hello']);
});

test('a routine message is sent with its buttons, remembered, and reports the type of the chat', async (t) => {
  const { bot, of, file } = setup(t);
  const buttons = [[{ text: 'Go', callback_data: APPROVAL }]];
  assert.deepEqual(await bot.sendRoutine('<b>x</b>', buttons, 3), { messageId: 50, isPrivate: true });
  assert.deepEqual(await bot.sendRoutine('y', null), { messageId: 51, isPrivate: true });
  assert.deepEqual(of('sendMessage').map((c) => c.body), [
    { chat_id: '111', text: '<b>x</b>', parse_mode: 'HTML', reply_to_message_id: 3, reply_markup: { inline_keyboard: buttons } },
    { chat_id: '111', text: 'y', parse_mode: 'HTML' },
  ]);
  assert.deepEqual(kept(file), ['1:111:50', '1:111:51']);
});

test('an answer that does not say the chat is private is taken as not private', async (t) => {
  for (const chatType of ['group', null]) {
    const { bot } = setup(t, { chatType });
    assert.deepEqual(await bot.sendRoutine('x', null), { messageId: 50, isPrivate: false });
  }
});

test('a routine message that could not be sent says so', async (t) => {
  const { bot, file } = setup(t, { answers: { sendMessage: () => new Response('no', { status: 400 }) } });
  assert.equal(await bot.sendRoutine('x', null), null);
  assert.equal(await bot.sendRoutineNotice('t', 'm'), false);
  assert.deepEqual(kept(file), []);
});

test('a message sent while the settings change is remembered for the chat it went to', async (t) => {
  let release!: (res: Response) => void;
  const { bot, file } = setup(t, { answers: { sendMessage: () => new Promise<Response>((resolve) => { release = resolve; }) } });
  const sending = bot.sendRoutine('x', null);
  bot.updateConfig({ botToken: '2:other', chatId: '222', enabled: true });
  release(new Response(JSON.stringify({ ok: true, result: { message_id: 9, chat: { id: 111, type: 'private' } } })));
  await sending;
  assert.deepEqual(kept(file), ['1:111:9']);
});

test('the chat id tells whether the bot talks to one person', (t) => {
  assert.equal(setup(t).bot.isPrivate, true);
  assert.equal(setup(t, { config: { chatId: '-100123' } }).bot.isPrivate, false);
});

test('a routine message is edited in the configured chat, and loses its buttons without a keyboard', async (t) => {
  const { bot, of } = setup(t);
  const buttons = [[{ text: 'Go', callback_data: APPROVAL }]];
  assert.equal(await bot.editRoutine(7, 'a', buttons), true);
  assert.equal(await bot.editRoutine(7, 'b', null), true);
  assert.deepEqual(of('editMessageText').map((c) => c.body), [
    { chat_id: '111', message_id: 7, text: 'a', parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } },
    { chat_id: '111', message_id: 7, text: 'b', parse_mode: 'HTML' },
  ]);
});

test('a document is sent as a UTF-8 file in a form, and its message is remembered', async (t) => {
  const { bot, of, file } = setup(t);
  assert.equal(await bot.sendDocument('plan-v1.md', '# 계획\n본문', 'plan <v1>', 3), true);
  assert.equal(await bot.sendDocument('plan-v2.md', 'x'), true);
  const [first, second] = of('sendDocument');
  assert.match(first.url, /\/bot1:secret\/sendDocument$/);
  assert.equal(first.init.method, 'POST');
  assert.equal(first.init.headers, undefined);
  const form = first.body as FormData;
  assert.deepEqual(['chat_id', 'caption', 'reply_to_message_id'].map((key) => form.get(key)), ['111', 'plan <v1>', '3']);
  const document = form.get('document') as File;
  assert.equal(document.name, 'plan-v1.md');
  assert.equal(document.type, 'text/markdown;charset=utf-8');
  assert.equal(Buffer.from(await document.arrayBuffer()).toString('utf8'), '# 계획\n본문');
  assert.deepEqual([...(second.body as FormData).keys()], ['chat_id', 'document']);
  assert.deepEqual(kept(file), ['1:111:50', '1:111:51']);
});

test('a document that could not be sent says so and leaves its text out of the log', async (t) => {
  const warned: string[] = [];
  t.mock.method(logger, 'warn', (message: string) => { warned.push(message); });
  const failures = [
    () => new Response('Bad Request', { status: 400 }),
    () => new Response(JSON.stringify({ ok: false })),
    () => Promise.reject(new Error('offline')),
  ];
  for (const sendDocument of failures) {
    const { bot, file } = setup(t, { answers: { sendDocument } });
    assert.equal(await bot.sendDocument('a.md', 'private words'), false);
    assert.deepEqual(kept(file), []);
  }
  assert.equal(warned.length, 2);
  assert.doesNotMatch(warned.join('\n'), /private words/);
});

test('a photo is downloaded as its bytes', async (t) => {
  const { bot, of } = setup(t);
  assert.deepEqual(await bot.downloadPhoto({ fileId: 'f', size: 3 }), { ok: true, bytes: Buffer.from([1, 2, 3]) });
  assert.match(of('getFile')[0].url, /getFile\?file_id=f$/);
  assert.match(of('file')[0].url, /\/file\/bot1:secret\/photos\/p\.png$/);
});

test('a photo that cannot be downloaded gives the reason and sends no message', async (t) => {
  const big = 10 * 1024 * 1024 + 1;
  const known = setup(t);
  assert.deepEqual(await known.bot.downloadPhoto({ fileId: 'f', size: big }), { ok: false, reason: 'tooLarge' });
  assert.deepEqual(known.calls, []);
  const cases: Array<[Answers, string]> = [
    [{ file: () => new Response(new Uint8Array(big)) }, 'tooLarge'],
    [{ getFile: () => new Response(JSON.stringify({ ok: false })) }, 'noFile'],
    [{ getFile: () => new Response('no', { status: 404 }) }, 'noFile'],
    [{ file: () => new Response('no', { status: 404 }) }, 'downloadFailed'],
    [{ file: () => Promise.reject(new Error('offline')) }, 'downloadFailed'],
  ];
  for (const [answers, reason] of cases) {
    const { bot, of } = setup(t, { answers });
    assert.deepEqual(await bot.downloadPhoto({ fileId: 'f' }), { ok: false, reason });
    assert.deepEqual(of('sendMessage'), []);
  }
});
