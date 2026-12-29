// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { TelegramBot } from '../src/hub/telegram.js';
import type { PermissionVerdictResult } from '../src/shared/types.js';

interface Call { api: string; body: any }
interface Shown { text: string; buttons: string[] }
type Hold = (call: Call) => boolean;

const S = 's1';
const settle = () => delay(5);

// Stands in for Telegram: `screen` is what the chat shows, and a held call is applied only when it is released.
function setup(t: any, language: 'ko' | 'en' = 'ko') {
  const calls: Call[] = [];
  const screen = new Map<number, Shown>();
  const held: Array<{ call: Call; release: (failWith?: number) => Promise<void> }> = [];
  let hold: Hold = () => false;
  let nextId = 100;

  const buttonsOf = (body: any): string[] => body.reply_markup?.inline_keyboard.flat().map((b: any) => b.callback_data) ?? [];
  const apply = ({ api, body }: Call): Response => {
    if (api === 'sendMessage') {
      const id = nextId++;
      screen.set(id, { text: body.text, buttons: buttonsOf(body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: id } }));
    }
    if (api === 'editMessageText') screen.set(body.message_id, { text: body.text, buttons: buttonsOf(body) });
    if (api === 'editMessageReplyMarkup') {
      const shown = screen.get(body.message_id);
      if (shown) shown.buttons = [];
    }
    return new Response('{"ok":true}');
  };

  t.mock.method(globalThis, 'fetch', (url: string, init: { body: string }) => {
    const call = { api: String(url).split('/').pop()!, body: JSON.parse(init.body) };
    calls.push(call);
    if (!hold(call)) return Promise.resolve(apply(call));
    return new Promise<Response>((resolve) => {
      held.push({
        call,
        release: async (failWith) => {
          resolve(failWith ? new Response('refused', { status: failWith }) : apply(call));
          await settle();
        },
      });
    });
  });

  const bot = new TelegramBot({ botToken: 'x', chatId: '111', enabled: true } as any, () => language);
  const verdicts: string[] = [];
  const hub: { answer: (requestId: string, behavior: 'allow' | 'deny') => PermissionVerdictResult } = { answer: () => 'sending' };
  bot.onPermissionVerdict = (sessionId, requestId, behavior) => {
    verdicts.push(`${sessionId}|${requestId}|${behavior}`);
    return hub.answer(requestId, behavior);
  };

  return {
    bot, calls, screen, held, verdicts, hub,
    holdWhen: (when: Hold) => { hold = when; },
    offer: (requestId = 'r1', command = 'ls <dir>') =>
      bot.sendPermissionRequest(S, 'proj', requestId, 'Bash', 'run', JSON.stringify({ command })),
    press: (data: string, messageId = 100, chatId = 111) =>
      (bot as any).handleCallbackQuery({ id: 'q', data, message: { chat: { id: chatId }, message_id: messageId, text: '' } }) as Promise<void>,
    count: (api: string) => calls.filter((c) => c.api === api).length,
    toasts: () => calls.filter((c) => c.api === 'answerCallbackQuery').map((c) => c.body.text),
    sentButtons: (n = 0) => buttonsOf(calls.filter((c) => c.api === 'sendMessage')[n].body),
  };
}

test('the buttons carry a short token whatever the length of the request id', async (t) => {
  const { offer, sentButtons, press, verdicts } = setup(t);
  const long = 'r'.repeat(300);
  await offer(long);
  const buttons = sentButtons();
  assert.equal(buttons.length, 2);
  for (const data of buttons) {
    assert.match(data, /^pm:[0-9a-f]{16}$/);
    assert.ok(Buffer.byteLength(data) <= 64);
  }
  await press(buttons[1]);
  assert.deepEqual(verdicts, [`${S}|${long}|deny`]);
});

const ENDINGS = [
  ['allow', 'telegram', '✅ <b>허용함</b>'],
  ['deny', undefined, '❌ <b>거절함</b>'],
  ['allow', 'dashboard', '✅ <b>허용함</b> (대시보드)'],
  ['deny', 'dashboard', '❌ <b>거절함</b> (대시보드)'],
  ['resolved', undefined, '✅ <b>처리됨</b>'],
  ['expired', undefined, '⌛ <b>만료됨</b>'],
  ['dismissed', undefined, '<i>이미 답한 것으로 표시했습니다</i>'],
] as const;

for (const [result, source, line] of ENDINGS) {
  test(`${result} from ${source ?? 'no source'} is written under the original and removes the buttons`, async (t) => {
    const { bot, offer, screen, calls, count } = setup(t);
    await offer();
    const original = calls[0].body.text;
    assert.match(original, /<code>\$ ls &lt;dir&gt;<\/code>/);
    assert.equal(bot.hasOpenPermission(S, 'r1'), true);
    await bot.resolvePermissionRequest(S, 'r1', result, source);
    assert.deepEqual(screen.get(100), { text: `${original}\n\n${line}`, buttons: [] });
    assert.equal(bot.hasOpenPermission(S, 'r1'), false);
    await bot.resolvePermissionRequest(S, 'r1', 'expired');
    assert.equal(count('editMessageText'), 1);
  });
}

test('a press shows Sending, and the confirmation that follows shows the result', async (t) => {
  const { bot, offer, press, sentButtons, screen, toasts, calls, count } = setup(t);
  await offer();
  await press(sentButtons()[0]);
  await settle();
  const original = calls[0].body.text;
  assert.deepEqual(screen.get(100), { text: `${original}\n\n⏳ <b>보내는 중…</b>`, buttons: [] });
  assert.deepEqual(toasts(), ['보내는 중…']);
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);
  await bot.markPermissionSending(S, 'r1');
  assert.equal(count('editMessageText'), 1);
  await bot.resolvePermissionRequest(S, 'r1', 'allow', 'telegram');
  assert.deepEqual(screen.get(100), { text: `${original}\n\n✅ <b>허용함</b>`, buttons: [] });
});

test('a press confirmed at once shows the result', async (t) => {
  const { bot, offer, press, sentButtons, screen, toasts, hub } = setup(t);
  hub.answer = () => 'confirmed';
  await offer();
  await press(sentButtons()[1]);
  await settle();
  assert.match(screen.get(100)!.text, /❌ <b>거절함<\/b>$/);
  assert.deepEqual(toasts(), ['❌ 거절함']);
  assert.equal(bot.hasOpenPermission(S, 'r1'), false);
});

test('a hub that already updated the message during the verdict does not cause a second edit', async (t) => {
  const { bot, offer, press, sentButtons, screen, count, hub } = setup(t);
  await offer('r1');
  await offer('r2');
  hub.answer = (requestId, behavior) => {
    if (requestId === 'r1') {
      void bot.resolvePermissionRequest(S, requestId, behavior, 'telegram');
      return 'confirmed';
    }
    void bot.markPermissionSending(S, requestId);
    return 'sending';
  };
  await press(sentButtons(0)[0], 100);
  await press(sentButtons(1)[0], 101);
  await settle();
  assert.equal(count('editMessageText'), 2);
  assert.match(screen.get(100)!.text, /허용함/);
  assert.match(screen.get(101)!.text, /보내는 중…/);
});

test('a verdict confirmed after the hub marked it as sending shows the result', async (t) => {
  const { bot, offer, press, sentButtons, screen, hub } = setup(t);
  await offer();
  hub.answer = () => {
    void bot.markPermissionSending(S, 'r1');
    return 'confirmed';
  };
  await press(sentButtons()[0]);
  await settle();
  assert.match(screen.get(100)!.text, /허용함/);
  assert.equal(bot.hasOpenPermission(S, 'r1'), false);
});

test('a delivery that failed during the verdict leaves the buttons it brought back', async (t) => {
  const { bot, offer, press, sentButtons, screen, hub, verdicts } = setup(t);
  await offer();
  hub.answer = () => {
    void bot.markPermissionSending(S, 'r1');
    void bot.reopenPermissionRequest(S, 'r1', 'gone');
    return 'sending';
  };
  await press(sentButtons()[0]);
  await settle();
  const { text, buttons } = screen.get(100)!;
  assert.doesNotMatch(text, /보내는 중/);
  assert.equal(buttons.length, 2);
  await press(buttons[1]);
  assert.deepEqual(verdicts, [`${S}|r1|allow`, `${S}|r1|deny`]);
});

test('reopening brings back the original with new buttons and says why', async (t) => {
  const { bot, offer, press, sentButtons, screen, calls, verdicts, toasts } = setup(t);
  await offer();
  const original = calls[0].body.text;
  const old = sentButtons();
  await bot.reopenPermissionRequest(S, 'r1', 'not sending');
  assert.equal(calls.length, 1);
  await bot.markPermissionSending(S, 'r1');
  await bot.reopenPermissionRequest(S, 'r1', '<closed>');
  const shown = screen.get(100)!;
  assert.equal(shown.text, original);
  assert.equal(shown.buttons.length, 2);
  assert.ok(shown.buttons.every((data) => !old.includes(data)));
  assert.equal(screen.get(101)!.text, '전달하지 못했습니다: &lt;closed&gt;');

  await press(old[0]);
  assert.deepEqual(verdicts, []);
  assert.deepEqual(toasts(), ['만료됨']);
  assert.deepEqual(screen.get(100)!.buttons, shown.buttons);
  await press(shown.buttons[0]);
  assert.deepEqual(verdicts, [`${S}|r1|allow`]);
});

test('requests that are not tracked are left alone', async (t) => {
  const { bot, calls } = setup(t);
  await bot.markPermissionSending(S, 'nope');
  await bot.resolvePermissionRequest(S, 'nope', 'expired');
  await bot.reopenPermissionRequest(S, 'nope', 'x');
  assert.equal(bot.hasOpenPermission(S, 'nope'), false);
  assert.deepEqual(calls, []);
});

test('buttons brought back while the first send was still unanswered appear once it is answered', async (t) => {
  const { bot, offer, press, holdWhen, held, sentButtons, screen, verdicts } = setup(t);
  holdWhen(({ api, body }) => api === 'sendMessage' && !!body.reply_markup);
  const sending = offer();
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);
  await bot.markPermissionSending(S, 'r1');
  await bot.reopenPermissionRequest(S, 'r1', 'timed out');
  await held[0].release();
  await sending;
  const [id, shown] = [...screen].find(([, s]) => s.buttons.length > 0)!;
  assert.ok(shown.buttons.every((data) => !sentButtons().includes(data)));
  await press(shown.buttons[0], id);
  assert.deepEqual(verdicts, [`${S}|r1|allow`]);
});

test('an old button pressed before the send is answered finds the request and shows its new buttons', async (t) => {
  const { bot, offer, press, holdWhen, held, sentButtons, screen, verdicts, toasts, count } = setup(t);
  holdWhen(({ api, body }) => api === 'sendMessage' && !!body.reply_markup);
  const sending = offer();
  screen.set(100, { text: '', buttons: sentButtons() });
  await bot.markPermissionSending(S, 'r1');
  await bot.reopenPermissionRequest(S, 'r1', 'timed out');
  await press(sentButtons()[0], 100);
  assert.deepEqual(verdicts, []);
  assert.deepEqual(toasts(), ['만료됨']);
  const shown = screen.get(100)!;
  assert.equal(shown.buttons.length, 2);
  assert.equal(count('editMessageReplyMarkup'), 0);

  const edits = count('editMessageText');
  await held[0].release();
  await sending;
  assert.equal(count('editMessageText'), edits);
  await press(shown.buttons[1], 100);
  assert.deepEqual(verdicts, [`${S}|r1|deny`]);
  await bot.resolvePermissionRequest(S, 'r1', 'deny');
  assert.match(screen.get(100)!.text, /거절함/);
});

test('an old button pressed while sending, before the send is answered, shows Sending', async (t) => {
  const { bot, offer, press, holdWhen, sentButtons, screen, toasts } = setup(t);
  holdWhen(({ api }) => api === 'sendMessage');
  void offer();
  await bot.markPermissionSending(S, 'r1');
  await press(sentButtons()[0], 100);
  assert.deepEqual(toasts(), ['보내는 중…']);
  assert.match(screen.get(100)!.text, /보내는 중…/);
  assert.deepEqual(screen.get(100)!.buttons, []);
});

test('a request that ends before its message is sent ends up with the result', async (t) => {
  const { bot, offer, holdWhen, held, screen } = setup(t);
  holdWhen(({ api }) => api === 'sendMessage');
  const sending = offer();
  await bot.resolvePermissionRequest(S, 'r1', 'allow', 'dashboard');
  await held[0].release();
  await sending;
  assert.match(screen.get(100)!.text, /✅ <b>허용함<\/b> \(대시보드\)$/);
  assert.deepEqual(screen.get(100)!.buttons, []);
});

test('a request that ends while the Sending edit is on its way ends up with the result', async (t) => {
  const { bot, offer, holdWhen, held, screen, count } = setup(t);
  await offer();
  holdWhen(({ api, body }) => api === 'editMessageText' && body.text.includes('보내는 중'));
  void bot.markPermissionSending(S, 'r1');
  await settle();
  const ended = bot.resolvePermissionRequest(S, 'r1', 'resolved');
  await settle();
  assert.equal(count('editMessageText'), 1);
  await held[0].release();
  await ended;
  assert.match(screen.get(100)!.text, /처리됨/);
});

test('a request that ends while its buttons are being brought back does not keep them', async (t) => {
  const { bot, offer, holdWhen, held, screen } = setup(t);
  await offer();
  await bot.markPermissionSending(S, 'r1');
  holdWhen(({ api, body }) => api === 'editMessageText' && !!body.reply_markup);
  const reopened = bot.reopenPermissionRequest(S, 'r1', 'timed out');
  await settle();
  const ended = bot.resolvePermissionRequest(S, 'r1', 'allow');
  await held[0].release();
  await Promise.all([reopened, ended]);
  assert.match(screen.get(100)!.text, /허용함/);
  assert.deepEqual(screen.get(100)!.buttons, []);
});

test('an edit that failed is not repeated by itself and does not make the next one skipped', async (t) => {
  const { bot, offer, holdWhen, held, screen, count } = setup(t);
  await offer();
  const before = screen.get(100)!;
  holdWhen(({ api }) => api === 'editMessageText');
  const sending = bot.markPermissionSending(S, 'r1');
  await settle();
  await held[0].release(500);
  await sending;
  assert.equal(count('editMessageText'), 1);
  assert.deepEqual(screen.get(100), before);
  holdWhen(() => false);
  await bot.reopenPermissionRequest(S, 'r1', 'timed out');
  assert.equal(count('editMessageText'), 2);
  assert.equal(screen.get(100)!.buttons.length, 2);
});

test('nothing is edited when the state is the one the message was sent with', async (t) => {
  const { offer, count } = setup(t);
  await offer();
  await settle();
  assert.equal(count('editMessageText'), 0);
});

test('a message that could not be sent is no longer tracked', async (t) => {
  const { bot, offer, holdWhen, held, press, sentButtons, verdicts } = setup(t);
  holdWhen(({ api }) => api === 'sendMessage');
  const sending = offer();
  await held[0].release(500);
  await sending;
  assert.equal(bot.hasOpenPermission(S, 'r1'), false);
  await press(sentButtons()[0]);
  assert.deepEqual(verdicts, []);
});

test('a failed answer to the send does not drop a message known from a press', async (t) => {
  const { bot, offer, holdWhen, held, press, sentButtons, screen, hub } = setup(t);
  hub.answer = () => 'rejected';
  holdWhen(({ api }) => api === 'sendMessage');
  const sending = offer();
  await press(sentButtons()[0], 100);
  await held[0].release(500);
  await sending;
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);
  await bot.resolvePermissionRequest(S, 'r1', 'expired');
  assert.match(screen.get(100)!.text, /만료됨/);
});

test('a new request with the same id expires the old message and keeps its buttons apart', async (t) => {
  const { offer, press, sentButtons, screen, verdicts, toasts } = setup(t);
  await offer('r1', 'first');
  await offer('r1', 'second');
  await settle();
  assert.match(screen.get(100)!.text, /first[^]*⌛ <b>만료됨<\/b>$/);
  assert.deepEqual(screen.get(100)!.buttons, []);
  await press(sentButtons(0)[0], 100);
  assert.deepEqual(verdicts, []);
  assert.deepEqual(toasts(), ['만료됨']);
  await press(sentButtons(1)[0], 101);
  assert.deepEqual(verdicts, [`${S}|r1|allow`]);
});

for (const failWith of [undefined, 500]) {
  test(`a late ${failWith ? 'failure' : 'answer'} for the old send does not touch the new request with the same id`, async (t) => {
    const { bot, offer, holdWhen, held, screen } = setup(t);
    holdWhen(({ api, body }) => api === 'sendMessage' && body.text.includes('first'));
    const first = offer('r1', 'first');
    await offer('r1', 'second');
    await held[0].release(failWith);
    await first;
    assert.equal(bot.hasOpenPermission(S, 'r1'), true);
    if (!failWith) assert.match(screen.get(101)!.text, /first[^]*만료됨/);
    await bot.resolvePermissionRequest(S, 'r1', 'allow');
    assert.match(screen.get(100)!.text, /second[^]*허용함/);
  });
}

test('buttons brought back while the toast of a second press is delayed stay', async (t) => {
  const { bot, offer, press, holdWhen, held, sentButtons, screen, verdicts, count } = setup(t);
  await offer();
  await press(sentButtons()[0]);
  holdWhen(({ api }) => api === 'answerCallbackQuery');
  const second = press(sentButtons()[1]);
  await bot.reopenPermissionRequest(S, 'r1', 'timed out');
  await held[0].release();
  await second;
  assert.deepEqual(verdicts, [`${S}|r1|allow`]);
  assert.equal(count('editMessageReplyMarkup'), 0);
  assert.equal(screen.get(100)!.buttons.length, 2);
});

test('presses in a row deliver one verdict', async (t) => {
  const { offer, press, sentButtons, verdicts, toasts } = setup(t);
  await offer();
  const [allow, deny] = sentButtons();
  await Promise.all([press(allow), press(allow), press(deny)]);
  assert.deepEqual(verdicts, [`${S}|r1|allow`]);
  assert.deepEqual(toasts(), ['보내는 중…', '보내는 중…', '보내는 중…']);
});

test('a rejected press on an open request can be tried again', async (t) => {
  const { offer, press, sentButtons, screen, verdicts, toasts, count, hub } = setup(t);
  hub.answer = () => 'rejected';
  await offer();
  const before = { ...screen.get(100)! };
  await press(sentButtons()[0]);
  assert.deepEqual(toasts(), ['전달하지 못했습니다']);
  assert.deepEqual(screen.get(100), before);
  assert.equal(count('editMessageReplyMarkup'), 0);
  hub.answer = () => 'sending';
  await press(sentButtons()[0]);
  assert.equal(verdicts.length, 2);
});

test('a rejected press on a request that ended meanwhile is expired', async (t) => {
  const { bot, offer, press, sentButtons, screen, toasts, hub } = setup(t);
  hub.answer = () => {
    void bot.resolvePermissionRequest(S, 'r1', 'expired');
    return 'rejected';
  };
  await offer();
  await press(sentButtons()[0]);
  await settle();
  assert.deepEqual(toasts(), ['만료됨']);
  assert.match(screen.get(100)!.text, /만료됨/);
  assert.deepEqual(screen.get(100)!.buttons, []);
});

test('an unknown token is expired and its buttons are removed', async (t) => {
  const { press, screen, verdicts, toasts } = setup(t);
  screen.set(7, { text: 'old', buttons: ['pm:0123456789abcdef'] });
  await press('pm:0123456789abcdef', 7);
  assert.deepEqual(verdicts, []);
  assert.deepEqual(toasts(), ['만료됨']);
  assert.deepEqual(screen.get(7), { text: 'old', buttons: [] });
});

test('presses from another chat are ignored', async (t) => {
  const { offer, press, sentButtons, verdicts, count } = setup(t);
  await offer();
  await press(sentButtons()[0], 100, 999);
  assert.deepEqual(verdicts, []);
  assert.equal(count('answerCallbackQuery'), 0);
});

test('the oldest of more than 200 requests is dropped with its buttons', async (t) => {
  const { bot, offer, press, sentButtons, screen, verdicts, toasts } = setup(t);
  for (let i = 0; i <= 200; i++) await offer(`r${i}`);
  assert.equal(bot.hasOpenPermission(S, 'r0'), false);
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);
  await press(sentButtons(0)[0], 100);
  assert.deepEqual(verdicts, []);
  assert.deepEqual(toasts(), ['만료됨']);
  assert.deepEqual(screen.get(100)!.buttons, []);
});
