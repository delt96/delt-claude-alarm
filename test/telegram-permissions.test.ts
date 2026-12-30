// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramBot, visibleLength } from '../src/hub/telegram.js';
import type { PermissionVerdictResult } from '../src/shared/types.js';

interface Call { api: string; body: any; signal?: AbortSignal }
interface Shown { text: string; buttons: string[] }
type Hold = (call: Call) => boolean;
// A number is the status of a refusal. 'lost' means Telegram did what was asked, but the answer never came.
type Trouble = number | 'lost' | 'offline' | Response | Error;

const S = 's1';
// Not a timer: mocked timers would stop it as well.
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

function clock(t: any): (ms: number) => Promise<void> {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
}

const refusal = (status: number, description: string, parameters?: object) =>
  new Response(JSON.stringify({ ok: false, error_code: status, description, parameters }), { status });
const cutOff = (status: number) =>
  new Response(new ReadableStream({ start: (body) => body.error(new TypeError('terminated')) }), { status });
const tooMany = (retryAfter: number) => refusal(429, 'Too Many Requests', { retry_after: retryAfter });

// Stands in for Telegram: `screen` is what the chat shows, and a held call is applied only when it is released.
function setup(t: any, language: 'ko' | 'en' = 'ko') {
  const calls: Call[] = [];
  const screen = new Map<number, Shown>();
  const held: Array<{ call: Call; release: (trouble?: Trouble) => Promise<void> }> = [];
  let hold: Hold = () => false;
  let trouble: (call: Call) => Trouble | undefined = () => undefined;
  let nextId = 100;

  const buttonsOf = (body: any): string[] => body.reply_markup?.inline_keyboard.flat().map((b: any) => b.callback_data) ?? [];
  const apply = ({ api, body }: Call): Response => {
    if (api === 'sendMessage') {
      const id = nextId++;
      screen.set(id, { text: body.text, buttons: buttonsOf(body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: id } }));
    }
    if (api === 'editMessageText') {
      const next = { text: body.text, buttons: buttonsOf(body) };
      if (JSON.stringify(screen.get(body.message_id)) === JSON.stringify(next)) return refusal(400, 'Bad Request: message is not modified');
      screen.set(body.message_id, next);
    }
    if (api === 'editMessageReplyMarkup') {
      const shown = screen.get(body.message_id);
      if (shown) shown.buttons = [];
    }
    return new Response('{"ok":true}');
  };

  const respond = async (call: Call, how?: Trouble): Promise<Response> => {
    if (how === undefined) return apply(call);
    if (typeof how === 'number') return new Response('refused', { status: how });
    if (how === 'offline') throw new TypeError('fetch failed');
    if (how instanceof Error) throw how;
    if (how !== 'lost') return how;
    apply(call);
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };

  t.mock.method(globalThis, 'fetch', (url: string, init: { body: string; signal?: AbortSignal }) => {
    const call = { api: String(url).split('/').pop()!, body: JSON.parse(init.body), signal: init.signal };
    calls.push(call);
    if (!hold(call)) return respond(call, trouble(call));
    return new Promise<Response>((resolve) => {
      held.push({
        call,
        release: async (how) => {
          resolve(respond(call, how));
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
    // Each request to the api gets the next trouble; the ones after the last go through.
    failNext: (api: string, ...troubles: Trouble[]) => {
      trouble = (call) => (call.api === api ? troubles.shift() : undefined);
    },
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

test('an edit that failed is tried again and does not make the next one skipped', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, screen, count } = setup(t);
  await offer();
  const before = screen.get(100)!;
  failNext('editMessageText', 500, 500);
  const sending = bot.markPermissionSending(S, 'r1');
  await settle();
  assert.equal(count('editMessageText'), 1);
  await tick(1_999);
  assert.equal(count('editMessageText'), 1);
  await tick(1);
  assert.equal(count('editMessageText'), 2);
  assert.deepEqual(screen.get(100), before);
  await bot.reopenPermissionRequest(S, 'r1', 'timed out');
  await sending;
  assert.equal(count('editMessageText'), 3);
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
  await held[0].release(403);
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

test('every send can time out, and so can the edits of a permission message', async (t) => {
  const { bot, offer, calls } = setup(t);
  await offer();
  await bot.resolvePermissionRequest(S, 'r1', 'allow');
  await bot.sendNotification(S, 'proj', 'T', 'm');
  await bot.editRoutine(100, 'x', null);
  assert.deepEqual(calls.map(({ api, signal }) => [api, signal instanceof AbortSignal]), [
    ['sendMessage', true], ['editMessageText', true], ['sendMessage', true], ['editMessageText', false],
  ]);
});

test('a message refused for its HTML is sent without tags, and so is its result', async (t) => {
  const { bot, offer, failNext, screen, count } = setup(t);
  failNext('sendMessage', 400);
  await offer();
  assert.equal(count('sendMessage'), 2);
  const { text, buttons } = screen.get(100)!;
  assert.match(text, /\$ ls &lt;dir&gt;$/);
  assert.doesNotMatch(text, /<[^>]*>/);
  assert.equal(buttons.length, 2);
  assert.equal(count('editMessageText'), 0);
  await bot.resolvePermissionRequest(S, 'r1', 'allow');
  assert.deepEqual(screen.get(100), { text: `${text}\n\n✅ <b>허용함</b>`, buttons: [] });
});

test('a message refused without tags as well is given up at once', async (t) => {
  const { bot, offer, failNext, count } = setup(t);
  failNext('sendMessage', 400, 400);
  await offer();
  assert.equal(count('sendMessage'), 2);
  assert.equal(bot.hasOpenPermission(S, 'r1'), false);
});

test('a send without tags that fails for a passing reason is tried again without tags', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, screen, count } = setup(t);
  failNext('sendMessage', 400, 500);
  const sending = offer();
  await settle();
  assert.equal(count('sendMessage'), 2);
  await tick(2_000);
  await sending;
  assert.equal(count('sendMessage'), 3);
  assert.doesNotMatch(screen.get(100)!.text, /<[^>]*>/);
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);
});

for (const [asked, waited] of [[7, 7], [600, 60]] as const) {
  test(`a send told to come back in ${asked}s waits ${waited}s`, async (t) => {
    const tick = clock(t);
    const { bot, offer, failNext, count } = setup(t);
    failNext('sendMessage', tooMany(asked));
    const sending = offer();
    await settle();
    await tick(waited * 1000 - 1);
    assert.equal(count('sendMessage'), 1);
    await tick(1);
    await sending;
    assert.equal(count('sendMessage'), 2);
    assert.equal(bot.hasOpenPermission(S, 'r1'), true);
  });
}

for (const [name, troubles, tries] of [
  ['5xx', [500, 502, 'offline', 500, 500], [2_000, 5_000, 15_000, 30_000]],
  ['429 and 5xx together', [tooMany(3), 500, tooMany(3), 500, tooMany(3)], [3_000, 5_000, 3_000, 30_000]],
] as Array<[string, Trouble[], number[]]>) {
  test(`a send that keeps failing (${name}) is given up after four retries`, async (t) => {
    const tick = clock(t);
    const { bot, offer, failNext, press, sentButtons, count, verdicts } = setup(t);
    failNext('sendMessage', ...troubles);
    const sending = offer();
    await settle();
    for (const [i, wait] of tries.entries()) {
      await tick(wait - 1);
      assert.equal(count('sendMessage'), i + 1);
      assert.equal(bot.hasOpenPermission(S, 'r1'), true);
      await tick(1);
      assert.equal(count('sendMessage'), i + 2);
    }
    await sending;
    assert.equal(bot.hasOpenPermission(S, 'r1'), false);
    await tick(600_000);
    assert.equal(count('sendMessage'), 5);
    await press(sentButtons()[0]);
    assert.deepEqual(verdicts, []);
    await offer();
    assert.equal(bot.hasOpenPermission(S, 'r1'), true);
  });
}

test('an answer without a message counts as a refusal', async (t) => {
  const { bot, offer, failNext, count } = setup(t);
  failNext('sendMessage', new Response('{"ok":true}'));
  await offer();
  assert.equal(count('sendMessage'), 1);
  assert.equal(bot.hasOpenPermission(S, 'r1'), false);
});

test('a message sent again carries the buttons of that moment', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, press, sentButtons, screen, verdicts, count } = setup(t);
  failNext('sendMessage', 500);
  const sending = offer();
  await settle();
  await bot.markPermissionSending(S, 'r1');
  await bot.reopenPermissionRequest(S, 'r1', 'timed out');
  await tick(2_000);
  await sending;
  const [id, shown] = [...screen].find(([, s]) => s.buttons.length > 0)!;
  assert.ok(shown.buttons.every((data) => !sentButtons().includes(data)));
  assert.equal(count('editMessageText'), 0);
  await press(shown.buttons[0], id);
  assert.deepEqual(verdicts, [`${S}|r1|allow`]);
});

test('a press on a message whose answer was lost stops the next send', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, press, sentButtons, screen, verdicts, count } = setup(t);
  failNext('sendMessage', 'lost');
  const sending = offer();
  await settle();
  await press(sentButtons()[0], 100);
  await sending;
  await tick(600_000);
  assert.equal(count('sendMessage'), 1);
  assert.deepEqual(verdicts, [`${S}|r1|allow`]);
  await bot.resolvePermissionRequest(S, 'r1', 'allow');
  assert.match(screen.get(100)!.text, /허용함/);
});

test('a press after two sends makes no assumption about what its message shows', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, press, sentButtons, screen, hub } = setup(t);
  hub.answer = () => 'rejected';
  failNext('sendMessage', 'lost', 'lost');
  const sending = offer();
  await settle();
  await bot.markPermissionSending(S, 'r1');
  await tick(2_000);
  assert.deepEqual(screen.get(101)!.buttons, []);
  await press(sentButtons()[0], 100);
  await sending;
  assert.match(screen.get(100)!.text, /보내는 중/);
  assert.deepEqual(screen.get(100)!.buttons, []);
});

test('a request that ends while its message waits to be sent again is not sent', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, count } = setup(t);
  failNext('sendMessage', 500);
  const sending = offer();
  await settle();
  await bot.resolvePermissionRequest(S, 'r1', 'resolved');
  await sending;
  await tick(600_000);
  assert.equal(count('sendMessage'), 1);
  assert.equal(count('editMessageText'), 0);
});

test('an edit without an answer lets the result through', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, screen, count } = setup(t);
  await offer();
  failNext('editMessageText', 'lost');
  const sending = bot.markPermissionSending(S, 'r1');
  await settle();
  await bot.resolvePermissionRequest(S, 'r1', 'allow');
  await sending;
  assert.match(screen.get(100)!.text, /허용함/);
  await tick(600_000);
  assert.equal(count('editMessageText'), 2);
});

test('a result that was told to wait is written later', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, screen, count } = setup(t);
  await offer();
  failNext('editMessageText', tooMany(9));
  const ended = bot.resolvePermissionRequest(S, 'r1', 'deny');
  await settle();
  assert.equal(screen.get(100)!.buttons.length, 2);
  await tick(8_999);
  assert.equal(count('editMessageText'), 1);
  await tick(1);
  await ended;
  assert.match(screen.get(100)!.text, /거절함/);
  assert.deepEqual(screen.get(100)!.buttons, []);
});

test('new content starts counting its retries from zero', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, screen, count } = setup(t);
  await offer();
  failNext('editMessageText', 500, 500, 500, 500, 500, 500, 500);
  void bot.markPermissionSending(S, 'r1');
  await settle();
  for (const wait of [2_000, 5_000]) await tick(wait);
  assert.equal(count('editMessageText'), 3);
  const ended = bot.resolvePermissionRequest(S, 'r1', 'allow');
  await settle();
  assert.equal(count('editMessageText'), 4);
  for (const wait of [2_000, 5_000, 15_000, 30_000]) await tick(wait);
  await ended;
  assert.equal(count('editMessageText'), 8);
  assert.match(screen.get(100)!.text, /허용함/);
});

test('buttons that cannot be brought back end the tracking, a Sending that cannot be shown does not', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, press, screen, toasts, verdicts } = setup(t);
  await offer();
  failNext('editMessageText', 403);
  await bot.markPermissionSending(S, 'r1');
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);

  failNext('editMessageText', 'lost', 500, 500, 500, 500);
  const reopened = bot.reopenPermissionRequest(S, 'r1', 'timed out');
  await settle();
  for (const wait of [2_000, 5_000, 15_000]) await tick(wait);
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);
  await tick(30_000);
  await reopened;
  assert.equal(bot.hasOpenPermission(S, 'r1'), false);
  await press(screen.get(100)!.buttons[0]);
  assert.deepEqual(verdicts, []);
  assert.deepEqual(toasts(), ['만료됨']);
  assert.deepEqual(screen.get(100)!.buttons, []);
});

test('buttons that came back although the answer was lost work', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, press, screen, verdicts, count } = setup(t);
  await offer();
  await bot.markPermissionSending(S, 'r1');
  failNext('editMessageText', 'lost');
  const reopened = bot.reopenPermissionRequest(S, 'r1', 'timed out');
  await settle();
  const { buttons } = screen.get(100)!;
  assert.equal(buttons.length, 2);
  await tick(2_000);
  await reopened;
  assert.equal(count('editMessageText'), 3);
  assert.deepEqual(screen.get(100)!.buttons, buttons);
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);
  await press(buttons[0]);
  assert.deepEqual(verdicts, [`${S}|r1|allow`]);
});

for (const answer of ['success', 'not modified'] as const) {
  test(`a late "${answer}" for the buttons brought back does not pass for the result`, async (t) => {
    const tick = clock(t);
    const { bot, offer, failNext, holdWhen, held, screen } = setup(t);
    await offer();
    await bot.markPermissionSending(S, 'r1');
    if (answer === 'not modified') failNext('editMessageText', 'lost');
    else holdWhen(({ api }) => api === 'editMessageText');
    const reopened = bot.reopenPermissionRequest(S, 'r1', 'timed out');
    await settle();
    if (answer === 'not modified') {
      holdWhen(({ api }) => api === 'editMessageText');
      await tick(2_000);
    }
    const ended = bot.resolvePermissionRequest(S, 'r1', 'allow');
    await settle();
    assert.equal(held.length, 1);
    holdWhen(() => false);
    await held[0].release();
    await Promise.all([reopened, ended]);
    assert.match(screen.get(100)!.text, /허용함/);
    assert.deepEqual(screen.get(100)!.buttons, []);
  });
}

test('stopping ends every wait and forgets what was not sent', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, calls } = setup(t);
  await offer('shown');
  await offer('ended');
  failNext('editMessageText', 500, 500);
  const edits = [bot.markPermissionSending(S, 'shown'), bot.resolvePermissionRequest(S, 'ended', 'allow')];
  await settle();
  failNext('sendMessage', 500);
  const sending = offer('unsent');
  await settle();
  const before = calls.length;
  bot.stopPolling();
  await Promise.all([...edits, sending]);
  await tick(600_000);
  assert.equal(calls.length, before);
  assert.equal(bot.hasOpenPermission(S, 'unsent'), false);

  failNext('editMessageText', 500);
  await bot.resolvePermissionRequest(S, 'shown', 'expired');
  failNext('sendMessage', 500);
  await offer('late');
  await tick(600_000);
  assert.equal(calls.length, before + 2);
  assert.equal(bot.hasOpenPermission(S, 'late'), false);
});

test('a message still on its way when the bot stops loses its buttons', async (t) => {
  const { bot, offer, holdWhen, held, screen } = setup(t);
  holdWhen(({ api }) => api === 'sendMessage');
  const sending = offer();
  bot.stopPolling();
  assert.equal(bot.hasOpenPermission(S, 'r1'), false);
  await held[0].release();
  await sending;
  assert.match(screen.get(100)!.text, /만료됨/);
  assert.deepEqual(screen.get(100)!.buttons, []);
});

test('a bot started again retries again', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, count } = setup(t);
  bot.stopPolling();
  t.mock.method(bot as any, 'poll', async () => {});
  bot.startPolling();
  failNext('sendMessage', 500);
  const sending = offer();
  await settle();
  await tick(2_000);
  await sending;
  assert.equal(count('sendMessage'), 2);
});

test('a refusal whose explanation cannot be read is still a refusal', async (t) => {
  const { bot, offer, failNext, count } = setup(t);
  failNext('sendMessage', cutOff(403));
  await offer('r1');
  assert.equal(count('sendMessage'), 1);
  assert.equal(bot.hasOpenPermission(S, 'r1'), false);

  await offer('r2');
  await bot.markPermissionSending(S, 'r2');
  failNext('editMessageText', cutOff(403));
  await bot.reopenPermissionRequest(S, 'r2', 'timed out');
  assert.equal(count('editMessageText'), 2);
  assert.equal(bot.hasOpenPermission(S, 'r2'), false);
});

test('a sent message whose answer cannot be read is sent again', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, count } = setup(t);
  failNext('sendMessage', cutOff(200));
  const sending = offer();
  await settle();
  await tick(2_000);
  await sending;
  assert.equal(count('sendMessage'), 2);
  assert.equal(bot.hasOpenPermission(S, 'r1'), true);
});

test('the bot token does not reach the log', async (t) => {
  const { bot, failNext } = setup(t);
  const token = '123456:AbC-d_e';
  (bot as any).config.botToken = token;
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  for (const written of [token, encodeURIComponent(token), encodeURIComponent(token).toLowerCase()]) {
    const text = `no route to https://api.telegram.org/bot${written}/x, bot${written}`;
    for (const trouble of [() => new Response(text, { status: 502 }), () => refusal(403, text), () => new TypeError(text)]) {
      failNext('sendMessage', trouble());
      await bot.sendNotification(S, 'proj', 'T', 'm');
      failNext('editMessageText', trouble());
      await bot.editRoutine(100, 'x', null);
    }
  }
  assert.equal(lines.length, 18);
  for (const line of lines) {
    assert.match(line, /no route to https:\/\/api\.telegram\.org\/bot<token>\/x, bot<token>$/);
    assert.doesNotMatch(line, /AbC-d_e/i);
  }
});

test('other messages are neither sent again nor edited again', async (t) => {
  const tick = clock(t);
  const { bot, failNext, count } = setup(t);
  for (const trouble of [400, 500, 'offline', tooMany(1)] as Trouble[]) {
    failNext('sendMessage', trouble);
    await bot.sendNotification(S, 'proj', 'T', '**m**');
  }
  failNext('editMessageText', 500);
  assert.equal(await bot.editRoutine(100, 'x', null), false);
  await tick(600_000);
  assert.equal(count('sendMessage'), 4);
  assert.equal(count('editMessageText'), 1);
});

const NOTIFY = 'mcp__claude-alarm__notify';
const LONE_SURROGATE = /\p{Surrogate}/u;
const CUT = '\n\n<i>…(줄임)</i>';
const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function textOf(t: any, toolName: string, inputPreview: string, { description = 'run', label = 'proj' } = {}): Promise<string> {
  const { bot, calls } = setup(t);
  await bot.sendPermissionRequest(S, label, 'r1', toolName, description, inputPreview);
  return calls[0].body.text;
}

// What stands under the tool name.
const bodyOf = (html: string) => html.slice(html.indexOf('</b>\n', html.indexOf('🔧')) + 5);

function assertWithinLimit(html: string): void {
  assert.ok(visibleLength(html) <= 3800, `${visibleLength(html)}`);
  assert.doesNotMatch(html, LONE_SURROGATE);
}

const json = JSON.stringify;
const pre = (code: string, lang = '') => `<pre><code${lang ? ` class="language-${lang}"` : ''}>${escaped(code)}</code></pre>`;
const inline = (code: string) => `<code>${escaped(code)}</code>`;

const BODIES: Array<[string, string, string, string]> = [
  ['an Edit', 'Edit', json({ replace_all: false, file_path: 'a.ts', old_string: 'x\ny', new_string: 'z' }),
    pre('a.ts\n- x\n- y\n+ z\nreplace_all: false', 'typescript')],
  ['an Edit that removes text', 'Edit', json({ file_path: 'a.ts', old_string: 'x', new_string: '' }),
    pre('a.ts\n- x\nnew_string: ""', 'typescript')],
  ['a Bash with a timeout', 'Bash', json({ command: 'sleep 1', timeout: 600000, description: 'wait' }),
    pre('$ sleep 1\ntimeout: 600000\ndescription: wait', 'bash')],
  ['a Write with an unknown argument', 'Write', json({ file_path: 'a.txt', content: 'body', mode: { a: [1] } }),
    pre('a.txt\nbody\nmode: {"a":[1]}')],
  ['an unknown tool with old_string', 'mcp__x__swap', json({ old_string: 'a', title: 'T', message: {} }),
    pre('old_string: a\ntitle: T\nmessage: {}')],
  ['content alone', 'mcp__x__post', json({ content: '**not** `markdown`' }), inline('**not** `markdown`')],
  ['a command with markdown signs', 'Bash', json({ command: 'echo **a** `b`' }), inline('$ echo **a** `b`')],
  ['an empty command', 'Bash', json({ command: '' }), inline('command: ""')],
  ['an input without arguments', 'mcp__x__ping', '{}', inline('{}')],
  ['a cut off Write', 'Write', '{"file_path":"a.txt","content":"abc', inline('{"file_path":"a.txt","content":"abc') + CUT],
  ['a cut off command', 'Bash', '{"command":"ls -la","description":"li', inline('$ ls -la') + CUT],
  ['a cut off notify', NOTIFY, '{"title":"T","message":"ab', inline('{"title":"T","message":"ab') + CUT],
  ['a long whole content', 'Write', json({ file_path: 'a.txt', content: 'c'.repeat(600) }), pre(`a.txt\n${'c'.repeat(600)}`)],
  ['a notify with a level', NOTIFY, json({ title: 'T', message: '**done**', level: 'info' }), `<b>done</b>\n${inline('level: info')}`],
  ['a notify with a title only', NOTIFY, json({ title: 'T', level: 'info' }), inline('level: info')],
  ['a notify with content', NOTIFY, json({ content: '*soft*' }), '<i>soft</i>'],
  ['markdown whose tags do not nest', NOTIFY, json({ title: 'T', message: '**a *b** c*' }), '**a *b** c*'],
  ['a notify with a message that is no text', NOTIFY, '{"title":"제목","message":{}}', inline('{"title":"제목","message":{}}')],
  ['a notify with a title that is no text', NOTIFY, json({ title: { a: 1 }, message: 'm' }), inline(json({ title: { a: 1 }, message: 'm' }))],
  ['a command that is no text', 'Bash', json({ command: { a: 1 } }), inline(json({ command: { a: 1 } }))],
  ['null', 'Bash', 'null', inline('null')],
  ['an array', 'Bash', '[1,2]', inline('[1,2]')],
];

for (const [name, toolName, inputPreview, body] of BODIES) {
  test(`${name} is shown with every argument`, async (t) => {
    assert.equal(bodyOf(await textOf(t, toolName, inputPreview)), body);
  });
}

test('a notify is named by its title, unless that is no text', async (t) => {
  assert.match(await textOf(t, NOTIFY, json({ title: '<제목>', message: 'm' })), /🔧 <b>&lt;제목&gt;<\/b>/);
  assert.match(await textOf(t, NOTIFY, '{"title":"제목","message":{}}'), /🔧 <b>제목<\/b>/);
  assert.match(await textOf(t, NOTIFY, '{"title":"제목","message":"ab'), /🔧 <b>제목<\/b>/);
  assert.match(await textOf(t, NOTIFY, json({ title: { a: 1 } })), /🔧 <b>Notify<\/b>/);
});

test('without a preview the description is shown as plain text', async (t) => {
  assert.equal(bodyOf(await textOf(t, 'Bash', '', { description: 'rm <all> & **go**' })), 'rm &lt;all&gt; &amp; **go**');
  assert.equal(bodyOf(await textOf(t, 'Bash', '', { description: '' })), '');
  const long = bodyOf(await textOf(t, 'Bash', '', { description: '&'.repeat(10_000) }));
  assert.ok(long.endsWith(CUT));
  assertWithinLimit(long);
});

const LONG: Array<[string, string, string]> = [
  ['command', 'Bash', json({ command: '<'.repeat(10_000) })],
  ['file content', 'Write', json({ file_path: 'a.txt', content: 'c\n'.repeat(5000) })],
  ['extra argument', 'Bash', json({ command: 'ls', env: 'e'.repeat(10_000) })],
  ['notify message', NOTIFY, json({ title: 'T', message: `\`\`\`\n${'m\n'.repeat(5000)}` })],
  ['notify message and extra', NOTIFY, json({ title: 'T', message: 'm'.repeat(10_000), extra: 'e'.repeat(10_000) })],
  ['short notify message and long extra', NOTIFY, json({ title: 'T', message: 'short', extra: 'e'.repeat(10_000) })],
  ['cut off input', 'Write', `{"content":"${'c'.repeat(10_000)}`],
];

for (const [name, toolName, inputPreview] of LONG) {
  test(`a long ${name} is cut to fit and says so once`, async (t) => {
    const text = await textOf(t, toolName, inputPreview);
    assertWithinLimit(text);
    assert.ok(visibleLength(text) > 3700, `${visibleLength(text)}`);
    assert.ok(text.endsWith(CUT));
    assert.equal(text.split('(줄임)').length, 2);
  });
}

test('both halves of a long notify keep their share', async (t) => {
  const text = await textOf(t, NOTIFY, json({ title: 'T', message: 'm'.repeat(10_000), extra: 'e'.repeat(10_000) }));
  assert.match(text, /m{1700}/);
  assert.match(text, /e{1700}/);
  assert.match(await textOf(t, NOTIFY, json({ title: 'T', message: 'short', extra: 'e'.repeat(10_000) })), /short\n<pre>/);
});

test('a long title and session label are shortened between characters', async (t) => {
  const family = '👨‍👩‍👧';
  const text = await textOf(t, NOTIFY, json({ title: family.repeat(100), message: 'm' }), { label: family.repeat(100) });
  assert.ok(text.includes(`— ${family.repeat(12)}…\n`));
  assert.ok(text.includes(`🔧 <b>${family.repeat(24)}…</b>`));
  assert.equal(bodyOf(text), 'm');
  const code = await textOf(t, 'Bash', json({ command: family.repeat(1000) }));
  assertWithinLimit(code);
  assert.ok(code.includes(`${family}</code></pre>${CUT}`));
});

for (const language of ['ko', 'en'] as const) {
  test(`the longest request still fits once a result is written under it (${language})`, async (t) => {
    const { bot, screen } = setup(t, language);
    const results = ['allow', 'deny', 'resolved', 'expired', 'dismissed'] as const;
    for (const [i, result] of results.entries()) {
      const preview = json({ title: 't'.repeat(1000), message: 'm'.repeat(10_000), extra: 'e'.repeat(10_000) });
      await bot.sendPermissionRequest(S, 'l'.repeat(1000), result, NOTIFY, 'run', preview);
      await bot.resolvePermissionRequest(S, result, result, 'dashboard');
      const { text } = screen.get(100 + i)!;
      assert.ok(visibleLength(text) > 3800);
      assert.ok(visibleLength(text) <= 4096, `${visibleLength(text)}`);
    }
  });
}

test('half of a character is replaced, whole ones stay', async (t) => {
  const emoji = '\u{1F600}';
  const half = emoji.slice(0, 1);
  const cases: Array<[string, string, { description?: string; label?: string }?]> = [
    ['Bash', `{"command":"echo ${emoji}${half}`],
    ['Write', `{"file_path":"a","content":"${emoji}${half}`],
    ['Bash', JSON.stringify({ command: `${emoji}${half}` })],
    [NOTIFY, JSON.stringify({ title: half, message: `${emoji}${half}` })],
    ['Bash', '', { description: `${emoji}${half}`, label: half }],
  ];
  for (const [toolName, preview, more] of cases) {
    const text = await textOf(t, toolName, preview, more);
    assert.doesNotMatch(text, LONE_SURROGATE);
    assert.ok(text.includes('\uFFFD'), text);
    assert.ok(text.includes(emoji), text);
  }
});

test('updates that arrive after the bot was stopped are left for the next poll', async (t) => {
  const { bot, offer, sentButtons, verdicts } = setup(t);
  await offer();
  const said: string[] = [];
  bot.getSessions = () => [{ id: S, name: 'proj', channelEnabled: true }] as any;
  bot.onMessageToSession = (_id, content) => { said.push(content); return true; };
  const chat = { id: 111, type: 'private' };
  const updates = [
    { update_id: 7, message: { message_id: 1, chat, text: 'hello' } },
    { update_id: 8, callback_query: { id: 'q', data: sentButtons()[0], message: { chat, message_id: 100, text: '' } } },
  ];

  const telegram = globalThis.fetch;
  const polls: Array<{ offset: string | null; answer: () => Promise<void> }> = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: any) => {
    if (!String(url).includes('/getUpdates')) return telegram(url, init);
    return new Promise<Response>((resolve) => {
      polls.push({
        offset: new URL(url).searchParams.get('offset'),
        answer: async () => {
          resolve(new Response(JSON.stringify({ ok: true, result: updates })));
          await settle();
        },
      });
    });
  });
  const tick = clock(t);

  bot.startPolling();
  bot.stopPolling();
  await polls[0].answer();
  assert.deepEqual([verdicts, said], [[], []]);

  bot.startPolling();
  bot.stopPolling();
  bot.startPolling();
  await polls[1].answer();
  await tick(5_000);
  assert.deepEqual([verdicts, said], [[], []]);
  assert.deepEqual(polls.map((p) => p.offset), ['0', '0', '0'], 'nothing is confirmed and only the new loop goes on');

  await polls[2].answer();
  assert.deepEqual([verdicts, said], [[`${S}|r1|allow`], ['hello']]);
  await tick(1_000);
  assert.equal(polls[3].offset, '9');
  bot.stopPolling();
});

test('a replaced bot still takes the buttons off a request that ended', async (t) => {
  const tick = clock(t);
  const { bot, offer, failNext, screen } = setup(t);
  await offer('waiting');
  await offer('late');
  failNext('editMessageText', tooMany(30), tooMany(30));
  const waiting = bot.resolvePermissionRequest(S, 'waiting', 'resolved');
  await settle();
  const late = bot.resolvePermissionRequest(S, 'late', 'expired');
  bot.stopPolling({ finishEdits: true });
  await settle();
  assert.equal(screen.get(100)!.buttons.length, 2, 'not tried again before Telegram allows it');
  await tick(30_000);
  await Promise.all([waiting, late]);
  assert.deepEqual([screen.get(100)!.buttons, screen.get(101)!.buttons], [[], []]);
});
