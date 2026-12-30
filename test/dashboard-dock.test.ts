import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDashboard, session } from './helpers/dashboard.js';
// @ts-expect-error plain browser module without types
import { composerIsEmpty } from '../src/dashboard/js/composer.js';
// @ts-expect-error plain browser module without types
import { shortcutTarget } from '../src/dashboard/js/dock.js';
// @ts-expect-error plain browser module without types
import { previewOf } from '../src/dashboard/js/permissions.js';
// @ts-expect-error plain browser module without types
import { openView } from '../src/dashboard/js/views.js';

const MINUTE = 60_000;
const REST = 400;
const PICTURE = 'data:image/png;base64,YWJj';

const two = () => [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })];
const ask = (requestId: string, over: object = {}) => ({
  type: 'permission_request', sessionId: 's1', requestId, toolName: 'Bash', description: 'List files',
  inputPreview: '{"command":"ls"}', timestamp: Date.now(), ...over,
});
const choices = [{ id: '0', label: 'Allow once' }, { id: '1', label: 'Cancel task' }];
const command = (requestId: string, over: object = {}) => ask(requestId, { toolName: 'Command', choices, ...over });
const colour = { id: 'q1', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue', description: 'the calm one' }], allowOther: true };
const naming = { id: 'q2', question: 'What name?', options: null, allowOther: true };
const question = (requestId: string, questions: object[] = [colour, naming], over: object = {}) => ({
  type: 'question', sessionId: 's1', requestId, questions, timestamp: Date.now(), ...over,
});
const korean = { type: 'language', setting: 'ko' };
const settled = (requestId: string, over: object = {}) => ({ type: 'question_resolved', sessionId: 's1', requestId, state: 'answered', ...over });
const listed = ({ type, ...request }: any) => request;

const cards = (page: any): any[] => [...page.$('#asks').children];
const button = (page: any, requestId: string, kind: string) => page.$('[data-req-id="' + requestId + '"].perm-' + kind);
const field = (page: any, requestId: string, id: string) => page.$('[data-req-id="' + requestId + '"][data-q="' + id + '"].ask-other');
const option = (page: any, requestId: string, id: string, at: number) => page.$('[data-req-id="' + requestId + '"][data-q="' + id + '"][data-i="' + at + '"]');
const pressed = (page: any) => [...page.document.querySelectorAll('#asks [aria-pressed="true"]')].map((b: any) => b.textContent);
const answers = (page: any) => page.sent.filter((m: any) => /^(permission|question)_/.test(m.type));
const verdicts = (page: any) => answers(page).map((m: any) => [m.requestId, m.behavior]);
// The hints that can be seen, each with its request.
const hints = (page: any) => [...page.document.querySelectorAll('#asks .key')].filter((k: any) => !k.hidden)
  .map((k: any) => [k.closest('button').dataset.reqId, k.textContent]);
const line = (page: any) => (page.$('#dockWait').hidden ? null : [page.text('#dockTitle'), page.text('#dockSince')]);
const talk = (page: any) => page.text('#messagesList');
// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const fire = (page: any, target: any, type: string) => target.dispatchEvent(new page.window.Event(type, { bubbles: true }));

// The browser gives the focus with the mousedown, unless that is prevented, and presses the focused button with Enter.
const mouseEvent = (page: any, type: string, which = 0) => new page.window.MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, button: which });
const down = (page: any, target: any, which = 0) => {
  target.dispatchEvent(mouseEvent(page, 'pointerdown', which));
  if (!target.dispatchEvent(mouseEvent(page, 'mousedown', which))) return;
  const takes = target.closest('button, input, textarea, a, [tabindex]');
  if (takes) takes.focus();
  else page.document.activeElement.blur();
};
const up = (page: any, target: any) => target.dispatchEvent(mouseEvent(page, 'click'));
const mouse = (page: any, target: any) => { down(page, target); up(page, target); };
async function enter(page: any) {
  const focused = page.document.activeElement;
  if (!(await page.key('Enter')) && focused.matches('button')) focused.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, detail: 0 }));
}

async function open(over: any = {}) {
  const page = await openDashboard({ language: 'en', sessions: two(), ...over });
  await page.click('[data-id="s1"]');
  return page;
}
// Keys and clicks are not taken right after something has moved, so every test says when time passes.
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 23, 3) });
const wait = (ms = REST) => mock.timers.tick(ms);
const press = (page: any, target: any) => { wait(); return page.click(target); };
const key = (page: any, name: string, init?: object) => { wait(); return page.key(name, init); };
// The browser sends the press of a button with the keyboard as a click without a count.
const pushed = (page: any, target: any) => {
  target.focus();
  target.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, detail: 0 }));
};

test('Enter answers a request only when nothing is being written', async () => {
  const page = await openDashboard({ sessions: [session()] });
  await page.click('[data-id="s1"]');
  await page.receive(ask('r1'));
  const verdicts = () => page.sent.filter((m) => m.type === 'permission_response').map((m) => m.behavior);
  page.type('#msgInput', '잠깐');
  wait();
  assert.equal(await page.key('Escape'), false);
  await page.key('Enter', { isComposing: true });
  await page.key('Enter');
  assert.deepEqual(verdicts(), []);
  assert.equal(page.sent.at(-1).content, '잠깐');
  await page.receive(ask('r2'));
  page.$('[data-req-id="r1"].perm-deny').focus();
  assert.equal(await page.key('Enter'), false);
  page.$('#msgInput').focus();
  wait();
  await page.key('Enter');
  assert.deepEqual(page.sent.at(-1), { type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' });
});

test('Enter allows and Esc denies the oldest request', async () => {
  const page = await open();
  await page.receive(ask('late', { timestamp: 3000 }));
  await page.receive(ask('early', { timestamp: 1000 }));
  await page.receive(ask('middle', { timestamp: 2000 }));
  const heard: string[] = [];
  page.$('#msgInput').addEventListener('keydown', (event: any) => heard.push(event.key));
  wait();
  assert.equal(await page.key('Enter'), true);
  wait();
  assert.equal(await page.key('Escape'), true);
  assert.deepEqual(heard, [], 'one press is taken once');
  assert.deepEqual(verdicts(page), [['early', 'allow'], ['middle', 'deny']]);
  assert.deepEqual(cards(page).length, 1);
  assert.equal(page.$('#msgInput').value, '');
});

test('no shortcut while the request is out of sight', async () => {
  const quiet = async (page: any, why: string) => {
    for (const name of ['Enter', 'Escape']) await key(page, name);
    assert.deepEqual(answers(page), [], why);
    wait();
    assert.deepEqual(hints(page), [], why);
  };
  let page = await open();
  await page.receive(ask('r1'));
  for (const view of ['settings', 'new', 'routines']) {
    openView(view);
    page.document.activeElement.blur();
    await quiet(page, view);
  }
  await page.click('#routinesView [data-close]');
  await quiet(page, 'the focus is on the button that opened the view');
  page.$('#msgInput').focus();
  wait();
  assert.deepEqual(hints(page), [['r1', '(Enter)'], ['r1', '(Esc)']], 'back in the conversation');
  await page.drop();
  await quiet(page, 'the hub is gone');

  page = await open({ width: 1000 });
  await page.receive(ask('r1'));
  await page.click('#railOpen');
  page.document.activeElement.blur();
  await quiet(page, 'the right column covers it');

  page = await openDashboard({ width: 390, sessions: two() });
  await page.click('[data-id="s1"]');
  await page.receive(ask('r1'));
  await page.click('#back');
  await quiet(page, 'the list of a phone');

  page = await open();
  await page.receive(ask('r1'));
  page.state.drafts.s1 = { text: '', image: { data: PICTURE, mimeType: 'image/png', name: 'a.png' } };
  await key(page, 'Escape');
  await key(page, 'Enter');
  assert.deepEqual(answers(page), []);
  assert.equal(page.sent.at(-1).type, 'image_upload', 'Enter sends the image');

  page = await open();
  await page.receive(command('c1'));
  await quiet(page, 'choices have no safe default');
});

test('a request of another session takes no key', async () => {
  const page = await open();
  await page.receive(ask('r1', { sessionId: 's2' }));
  assert.deepEqual([cards(page).length, line(page)], [0, null]);
  assert.equal(await key(page, 'Escape'), false);
  await key(page, 'Enter');
  assert.deepEqual(answers(page), []);
});

test('a key that is held down or pressed together with another answers nothing', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  for (const init of [{ repeat: true }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }]) {
    for (const name of ['Enter', 'Escape']) await key(page, name, init);
  }
  assert.deepEqual(answers(page), []);
  await key(page, 'Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('a focused control keeps its keys', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(question('q'));
  wait();
  const target = (el: any) => shortcutTarget({ target: el })?.requestId ?? null;
  same(shortcutTarget({ target: page.document.body }), page.state.permissionRequests.s1[0]);
  assert.equal(target(page.$('#msgInput')), 'r1');
  for (const el of [button(page, 'r1', 'allow'), button(page, 'r1', 'deny'), option(page, 'q', 'q1', 0), page.$('#titleInput'), page.$('#settingsButton')]) {
    assert.equal(target(el), null, el.outerHTML.slice(0, 80));
  }
  for (const markup of ['<a href="https://a.test">a</a>', '<select><option>a</option></select>', '<input class="row-rename">']) {
    const holder = page.document.createElement('div');
    holder.innerHTML = markup;
    assert.equal(target(holder.firstElementChild), null, markup);
  }
  page.type(field(page, 'q', 'q2'), 'a name');
  assert.equal(target(field(page, 'q', 'q2')), null, 'text in another field');
  assert.equal(await key(page, 'Escape'), false);
  assert.deepEqual(answers(page), []);
});

test('Enter in an empty answer field sends the answers and allows nothing', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(question('q', [colour, { ...colour, id: 'q3' }]));
  await press(page, option(page, 'q', 'q1', 0));
  field(page, 'q', 'q3').focus();
  assert.deepEqual(hints(page), []);
  for (const name of ['Enter', 'Escape']) await key(page, name);
  assert.deepEqual(answers(page), [], 'one answer is missing');
  await press(page, option(page, 'q', 'q3', 1));
  field(page, 'q', 'q3').focus();
  await key(page, 'Enter');
  assert.deepEqual(answers(page).map((m: any) => [m.type, m.answers]), [['question_answer', { q1: 'Red', q3: 'Blue' }]]);
});

test('the @ list takes its keys before a request does', async () => {
  const page = await openDashboard({ sessions: [session({ id: 's1', name: 'one', peerName: 'one-1' }), session({ id: 's2', name: 'two', peerName: 'two-2' })] });
  await page.click('[data-id="s1"]');
  await page.receive(ask('r1'));
  page.type('#msgInput', '@');
  assert.ok(page.state.mention);
  await key(page, 'Enter');
  assert.equal(page.$('#msgInput').value, '@two ');
  page.type('#msgInput', '@');
  await key(page, 'Escape');
  assert.equal(page.state.mention, null);
  page.type('#msgInput', '@t');
  await page.receive({ type: 'session_disconnected', sessionId: 's2' });
  assert.equal(page.state.mentionLost, true);
  await key(page, 'Enter');
  assert.deepEqual(answers(page), []);
});

test('a key right after its request has changed answers nothing', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.key('Enter');
  assert.deepEqual([verdicts(page), hints(page)], [[], []], 'it has just come');
  for (const id of ['r2', 'r3', 'r4']) await page.receive(ask(id));
  await key(page, 'Enter');
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']], 'a second press was meant for the first request');
  wait(REST - 1);
  assert.deepEqual(hints(page), []);
  wait(1);
  assert.deepEqual(hints(page), [['r2', '(Enter)'], ['r2', '(Esc)']]);

  await page.receive({ type: 'permission_response', sessionId: 's1', requestId: 'r2', behavior: 'deny' });
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']], 'answered elsewhere as the key went down');
  await key(page, 'Enter');
  await key(page, 'Enter');
  await page.receive(ask('r5'));
  await page.key('Enter');
  assert.deepEqual(verdicts(page).map(([id]: any) => id), ['r1', 'r3', 'r4'], 'the next request came at once');
});

test('a click right after the cards have changed in any way answers nothing', async () => {
  const page = await open();
  const quiet = async (requestId: string, why: string) => {
    const before = answers(page).length;
    await page.click(button(page, requestId, 'allow'));
    wait(REST - 1);
    await page.click(button(page, requestId, 'allow'));
    assert.equal(answers(page).length, before, why);
    wait(1);
  };
  await page.receive(ask('r1'));
  await quiet('r1', 'the first card has come up under the pointer');
  await page.receive(ask('r2'));
  await quiet('r2', 'a card below pushes the ones above it up');
  await page.receive(command('c1', { timestamp: 1 }));
  await quiet('r1', 'a card has come in above');
  await page.click(page.$('[data-req-id="c1"][data-choice-id="0"]'));
  assert.equal(answers(page).length, 1);
  await quiet('r1', 'the card with the answer on its way is lower without its buttons');
  await page.receive(korean);
  await quiet('r1', 'the texts are longer or shorter');
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'c1', state: 'resolved' });
  await quiet('r1', 'a card has gone');
  await page.click(button(page, 'r1', 'allow'));
  assert.deepEqual(verdicts(page).at(-1), ['r1', 'allow']);
});

test('a click right after the message box or the window has changed its size answers nothing', async () => {
  for (const place of ['.dock-body', '#chatView']) {
    const page = await open();
    await page.receive(ask('r1'));
    wait();
    page.resized(place);
    wait(REST - 1);
    mouse(page, button(page, 'r1', 'allow'));
    assert.deepEqual(answers(page), [], place);
    wait(1);
    down(page, button(page, 'r1', 'allow'));
    page.resized(place);
    up(page, button(page, 'r1', 'allow'));
    assert.deepEqual(answers(page), [], place + ' while it is pressed');
    wait();
    mouse(page, button(page, 'r1', 'allow'));
    assert.deepEqual(verdicts(page), [['r1', 'allow']], place);
  }
});

test('a click that is not taken does not leave the focus on the button', async () => {
  for (const place of ['#msgInput', 'body']) {
    const page = await open();
    await page.receive(ask('r1'));
    page.document.activeElement.blur();
    page.$(place).focus();
    wait();
    // The person presses Allow of the first one as the second one comes up under the pointer.
    await page.receive(ask('r2'));
    mouse(page, button(page, 'r2', 'allow'));
    same(page.document.activeElement, page.$(place), place);
    wait(700);
    assert.deepEqual(hints(page), [['r1', '(Enter)'], ['r1', '(Esc)']]);
    await enter(page);
    assert.deepEqual(verdicts(page), [['r1', 'allow']], place);
  }
  for (const calledOff of ['right button', 'released elsewhere']) {
    const page = await open();
    await page.receive(ask('r1'));
    await page.receive(command('c1'));
    wait();
    for (const control of [button(page, 'r1', 'allow'), page.$('[data-choice-id="0"]')]) {
      down(page, control, calledOff === 'right button' ? 2 : 0);
      same(page.document.activeElement, page.$('#msgInput'), calledOff);
    }
  }
  const asked = await open();
  await asked.receive(question('q'));
  mouse(asked, option(asked, 'q', 'q1', 0));
  same(asked.document.activeElement, asked.$('#msgInput'), 'the question has just come');
  wait();
  mouse(asked, option(asked, 'q', 'q1', 0));
  same(asked.document.activeElement, option(asked, 'q', 'q1', 0));
  assert.deepEqual(pressed(asked), ['Red']);

  const page = await open();
  await page.receive(ask('r1'));
  button(page, 'r1', 'deny').focus();
  mouse(page, button(page, 'r1', 'allow'));
  same(page.document.activeElement, button(page, 'r1', 'deny'), 'the keyboard keeps its place');
  wait();
  await enter(page);
  assert.deepEqual(verdicts(page), [['r1', 'deny']]);
});

test('an answer field takes the focus also while the clicks rest', async () => {
  const answer = async (page: any, why: string) => {
    mouse(page, field(page, 'q', 'q2'));
    same(page.document.activeElement, field(page, 'q', 'q2'), why);
    page.type(page.document.activeElement, 'yes');
    wait(700);
    await enter(page);
    assert.deepEqual(page.sent.at(-1), { type: 'question_answer', sessionId: 's1', requestId: 'q', answers: { q2: 'yes' } }, why);
    assert.equal(page.sent.some((m: any) => m.type === 'message_to_session'), false, why);
  };
  for (const place of ['body', '#msgInput']) for (const ms of [0, 150, 300]) {
    const page = await open();
    await page.receive(question('q', [naming]));
    page.document.activeElement.blur();
    page.$(place).focus();
    wait();
    await page.receive(ask('r1'));
    wait(ms);
    await answer(page, place + ' ' + ms);
    assert.equal(answers(page).length, 1);
  }
  const page = await open();
  await page.receive(question('q', [naming]));
  await page.receive(ask('r1'));
  wait();
  mouse(page, button(page, 'r1', 'allow'));
  wait(150);
  await answer(page, 'after Allow');
  assert.deepEqual(answers(page).map((m: any) => m.requestId), ['r1', 'q']);

  await page.receive(ask('r2'));
  mouse(page, cards(page)[0].querySelector('pre'));
  same(page.document.activeElement, page.$('#dock'), 'the text of a card');
});

test('a press that began while the clicks rest is not taken after it', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(command('c1'));
  await page.receive(question('q', [colour]));
  for (const control of [button(page, 'r1', 'allow'), page.$('[data-choice-id="0"]'), option(page, 'q', 'q1', 0)]) {
    await page.receive(korean);
    await page.receive({ type: 'language', setting: 'en' });
    const now = [...page.document.querySelectorAll('#asks button')].find((b: any) => b.dataset.act === control.dataset.act && b.dataset.reqId === control.dataset.reqId);
    wait(REST - 70);
    down(page, now);
    wait(120);
    up(page, now);
    assert.deepEqual(answers(page), [], control.dataset.act);
  }
  mouse(page, button(page, 'r1', 'allow'));
  assert.deepEqual(verdicts(page), [['r1', 'allow']], 'a new press is taken');
});

test('a press that began before the cards changed is not taken after the rest', async () => {
  const page = await open();
  // A finger lies on the conversation, and the browser looks what is under it only when it is lifted.
  down(page, page.$('#stream'));
  await page.receive(ask('r1'));
  wait(REST + 30);
  up(page, button(page, 'r1', 'allow'));
  assert.deepEqual(answers(page), []);
  mouse(page, button(page, 'r1', 'allow'));
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('the keyboard presses a button whatever the mouse is doing', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  down(page, button(page, 'r2', 'allow'));
  wait();
  button(page, 'r1', 'deny').focus();
  await enter(page);
  assert.deepEqual(verdicts(page), [['r1', 'deny']]);
  wait();
  up(page, button(page, 'r2', 'allow'));
  assert.deepEqual(verdicts(page), [['r1', 'deny']], 'the press of the mouse is still the old one');
});

test('the second tap on a row does not press what comes up under the finger', async () => {
  for (const chosenBefore of ['s1', 's2']) {
    const page = await openDashboard({ width: 390, sessions: two() });
    await page.click('[data-id="' + chosenBefore + '"]');
    await page.receive(ask('r1'));
    wait();
    await page.click('#back');
    wait();
    await page.click('[data-id="s1"]');
    await page.key('Enter');
    assert.deepEqual(answers(page), [], 'the conversation has just come back');
    wait(REST - 1);
    await page.click(button(page, 'r1', 'allow'));
    assert.deepEqual(answers(page), [], chosenBefore);
    wait(1);
    await page.click(button(page, 'r1', 'allow'));
    assert.deepEqual(verdicts(page), [['r1', 'allow']], chosenBefore);
  }
});

test('an Enter or Esc that did something else keeps the keys quiet for a moment', async () => {
  const ways: Record<string, (page: any) => Promise<unknown>> = {
    'a message is sent': async (page) => { page.type('#msgInput', 'hi'); wait(); return page.key('Enter'); },
    'a name is saved': async (page) => {
      page.$('#chatTitle').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
      wait();
      await page.key('Enter');
      // A browser takes the focus from a field that is hidden.
      page.$('#titleInput').blur();
    },
    'a session is chosen': async (page) => {
      await page.click('[data-id="s2"]');
      page.$('[data-id="s1"] .row-name').focus();
      wait();
      await page.key('Enter');
      return page.click('[data-id="s1"] .row-name');
    },
    'an answer is sent': async (page) => {
      await page.receive(question('q', [naming]));
      page.type(field(page, 'q', 'q2'), 'x');
      wait();
      await page.key('Enter');
      page.$('#msgInput').focus();
    },
    'the list of names is closed': async (page) => { page.type('#msgInput', 'a'); wait(); await page.key('Escape'); page.type('#msgInput', ''); },
  };
  for (const [why, act] of Object.entries(ways)) {
    const page = await open();
    await page.receive(ask('r1'));
    wait();
    await act(page);
    wait(REST - 1);
    for (const name of ['Enter', 'Escape']) {
      await page.key(name);
      assert.deepEqual(answers(page).filter((m: any) => m.type === 'permission_response'), [], why);
      wait(REST - 1);
    }
    assert.deepEqual(hints(page), [], why);
    await key(page, 'Enter');
    assert.deepEqual(answers(page).at(-1), { type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' }, why);
  }
});

test('a key that reaches the page as another window closes answers nothing', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  wait();
  page.window.dispatchEvent(new page.window.Event('focus'));
  await page.key('Enter');
  assert.deepEqual(answers(page), []);
  await key(page, 'Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('a request that comes in above a question does not take the click meant for it', async () => {
  const page = await open();
  await page.receive(question('q', [colour]));
  await page.receive(ask('r1'));
  await page.click(button(page, 'r1', 'allow'));
  assert.deepEqual(answers(page), []);
  wait();
  await page.receive(ask('r2'));
  await page.click(button(page, 'r1', 'allow'));
  assert.deepEqual(answers(page), [], 'the question has moved once more');
  wait();
  await page.click(button(page, 'r1', 'allow'));
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('a request that comes in below leaves the keys alone', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  const card = cards(page)[0];
  wait();
  await page.receive(ask('r2'));
  await page.receive(question('q'));
  same(cards(page)[0], card);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('a card that is drawn again keeps the focus on the same button', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  const before = button(page, 'r1', 'deny');
  before.focus();
  await page.receive(korean);
  const now = button(page, 'r1', 'deny');
  assert.notEqual(now === before, true, 'the text of the card is another');
  same(page.document.activeElement, now);
  assert.equal(await key(page, 'Enter'), false, 'Enter presses Deny');
  assert.deepEqual(answers(page), []);
});

test('when the card with the focus is answered elsewhere the keys wait until the focus is moved', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  button(page, 'r1', 'deny').focus();
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' });
  for (const name of ['Enter', 'Escape']) await key(page, name);
  wait();
  assert.deepEqual([answers(page), hints(page)], [[], []]);

  // What a browser sends when the person goes to another window and back.
  fire(page, page.$('#dock'), 'focusout');
  same(page.document.activeElement, page.$('#dock'));
  assert.equal(page.$('#dock').getAttribute('tabindex'), '-1');
  fire(page, page.$('#dock'), 'focusin');
  await key(page, 'Enter');
  assert.deepEqual(answers(page), [], 'still nobody has moved the focus');

  page.$('#msgInput').focus();
  wait();
  assert.deepEqual(hints(page), [['r2', '(Enter)'], ['r2', '(Esc)']]);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r2', 'allow']]);

  await page.receive(ask('r3'));
  button(page, 'r3', 'deny').focus();
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r3', state: 'resolved' });
  await page.receive(ask('r4'));
  await key(page, 'Enter');
  assert.deepEqual(verdicts(page), [['r2', 'allow']], 'also when no card was left for a while');
});

test('the cards are drawn while the focus is on their scroller or on the dock', async () => {
  const page = await open();
  const asks = page.$('#asks');
  asks.tabIndex = 0;  // Chrome gives the focus to a scroller without a control, others to every scroller
  await page.receive(question('q', [naming]));
  page.type(field(page, 'q', 'q2'), 'Probe');
  await key(page, 'Enter');
  asks.focus();
  await page.receive(settled('q', { answers: { q2: 'Probe' } }));
  assert.equal(cards(page).length, 0);
  same(page.document.activeElement, page.$('#dock'), 'an empty scroller is hidden and cannot keep it');
  await page.receive(ask('r1'));
  assert.equal(cards(page).length, 1);
  await key(page, 'Enter');

  asks.focus();
  await page.receive(ask('r2'));
  same(page.document.activeElement, asks);
  assert.equal(cards(page).length, 2);
  for (const name of ['Enter', 'Escape']) await key(page, name);
  wait();
  assert.deepEqual([verdicts(page).filter(([, behavior]: any) => behavior), hints(page)], [[], []]);
  page.$('#msgInput').focus();
  await key(page, 'Enter');
  assert.deepEqual(verdicts(page).at(-1), ['r1', 'allow']);
});

test('whoever denies with the keyboard does not allow the next request with it', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  wait();
  button(page, 'r1', 'deny').focus();
  assert.equal(await page.key('Enter'), false, 'the browser presses the button');
  pushed(page, button(page, 'r1', 'deny'));
  assert.deepEqual(verdicts(page), [['r1', 'deny']]);
  same(page.document.activeElement, page.$('#dock'));
  for (const name of ['Enter', 'Escape', 'Enter']) await key(page, name);
  assert.deepEqual(verdicts(page), [['r1', 'deny']]);
});

test('the keys go on after a button was pressed with the mouse', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  wait();
  button(page, 'r1', 'deny').focus();
  mouse(page, button(page, 'r1', 'deny'));
  same(page.document.activeElement, page.document.body);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'deny']]);
  await key(page, 'Enter');
  assert.deepEqual(verdicts(page), [['r1', 'deny'], ['r2', 'allow']]);
});

test('only a request whose buttons are in sight takes the keys', async () => {
  const page = await open();
  const asks = page.$('#asks');
  const box = (el: any, top: () => number, height: number) => { el.getBoundingClientRect = () => ({ top: top(), bottom: top() + height }); };
  Object.defineProperty(page.document.documentElement, 'clientHeight', { value: 900, configurable: true });
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  box(asks, () => 500, 300);
  box(button(page, 'r1', 'allow'), () => 600 - asks.scrollTop, 30);
  const scroll = (top: number) => { asks.scrollTop = top; fire(page, asks, 'scroll'); };
  for (const [top, why] of [[102, 'above'], [-172, 'below']] as const) {
    scroll(top);
    await key(page, 'Enter');
    wait();
    assert.deepEqual([answers(page), hints(page)], [[], []], why);
  }
  scroll(99);
  await page.key('Enter');
  assert.deepEqual(answers(page), [], 'it has just come back');
  wait();
  assert.deepEqual(hints(page), [['r1', '(Enter)'], ['r1', '(Esc)']]);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('whoever reads one card with the keyboard does not answer another one', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  const views = cards(page).map((card) => card.querySelector('pre'));
  for (const view of views) view.tabIndex = 0;
  views[1].focus();
  await key(page, 'Enter');
  assert.deepEqual(answers(page), []);
  views[0].focus();
  await key(page, 'Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('an image that is still being read already counts', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  wait();
  const read = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await new Promise((next) => page.window.setTimeout(next, 5)); };
  const attach = (picture: any) => {
    Object.defineProperty(page.$('#fileInput'), 'files', { value: [picture], configurable: true });
    fire(page, page.$('#fileInput'), 'change');
  };
  attach(new page.window.File(['abc'], 'a.png', { type: 'image/png' }));
  assert.deepEqual([composerIsEmpty(), page.$('#sendButton').disabled, hints(page)], [false, true, []]);
  page.type('#msgInput', 'look');
  page.$('#msgInput').dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(page.sent.filter((m: any) => m.type !== 'dashboard_language'), [], 'not even the text without its image');
  await read(() => !page.$('#attached').hidden);
  assert.equal(page.$('#sendButton').disabled, false);
  await key(page, 'Enter');
  assert.deepEqual([page.sent.at(-1).type, page.sent.at(-1).content], ['image_upload', 'look']);

  const { readAsDataURL } = page.window.FileReader.prototype;
  page.window.FileReader.prototype.readAsDataURL = function fail(this: any) { queueMicrotask(() => { this.onerror?.(); this.onloadend?.(); }); };
  attach(new page.window.File(['abc'], 'b.png', { type: 'image/png' }));
  assert.equal(composerIsEmpty(), false);
  await read(() => composerIsEmpty());
  page.window.FileReader.prototype.readAsDataURL = readAsDataURL;
  assert.deepEqual([composerIsEmpty(), page.$('#sendButton').disabled], [true, false], 'a file that cannot be read is forgotten');
  await key(page, 'Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('only the request that the keys answer says so', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  const both = [['r1', '(Enter)'], ['r1', '(Esc)']];
  wait();
  assert.deepEqual(hints(page), both);
  page.type('#msgInput', 'a');
  assert.deepEqual(hints(page), []);
  page.type('#msgInput', '');
  assert.equal(composerIsEmpty(), true);
  wait();
  assert.deepEqual(hints(page), both);
  button(page, 'r2', 'deny').focus();
  assert.deepEqual(hints(page), []);
  page.$('#msgInput').focus();
  wait();
  assert.deepEqual(hints(page), both);
  await page.drop();
  assert.deepEqual(hints(page), []);
  await page.reconnect();
  await page.receive(ask('r1', { restored: true }));
  wait();
  assert.deepEqual(hints(page), both);
});

test('the first card alone has the main button', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  await page.receive(question('q'));
  const main = () => [...page.document.querySelectorAll('#asks .go')].map((b: any) => b.dataset.reqId);
  assert.deepEqual(main(), ['r1']);
  await key(page, 'Escape');
  assert.deepEqual(main(), ['r2']);
  await key(page, 'Escape');
  assert.deepEqual(main(), ['q']);
});

test('requests come before questions, and of each the oldest first', async () => {
  const page = await open();
  await page.receive(question('q2', [naming], { timestamp: 20 }));
  await page.receive(ask('r2', { timestamp: 40 }));
  await page.receive(question('q1', [naming], { timestamp: 10 }));
  await page.receive(ask('r1', { timestamp: 30 }));
  assert.deepEqual(cards(page).map((c) => c.querySelector('button').dataset.reqId), ['r1', 'r2', 'q1', 'q2']);
});

test('the yellow line says what is waited for and for how long', async () => {
  const now = Date.now();
  const page = await open({ language: 'ko' });
  assert.equal(line(page), null);
  await page.receive(question('q', [naming], { timestamp: now - 2 * MINUTE }));
  assert.deepEqual(line(page), ['질문에 답해 주세요', '2분째']);
  await page.receive(ask('r1', { timestamp: now - MINUTE }));
  assert.deepEqual(line(page), ['Bash 실행을 허용할까요?', '2분째']);
  await page.receive(ask('r2', { toolName: 'Edit', timestamp: now }));
  assert.deepEqual(line(page), ['권한 요청 2개가 기다리고 있습니다', '2분째']);
  assert.deepEqual(cards(page).map((c) => c.querySelector('.ask-title').textContent), ['Bash 실행을 허용할까요?', 'Edit 실행을 허용할까요?', '질문에 답해 주세요']);
  await page.receive({ type: 'permission_pending', requests: [] });
  await page.receive(settled('q'));
  assert.equal(line(page), null);
  await page.receive({ type: 'session_updated', session: session({ id: 's1', name: 'one', status: 'waiting_input', waitingSince: now - 3 * MINUTE }) });
  assert.deepEqual(line(page), ['입력을 기다림', '3분째']);
  await page.receive({ type: 'language', setting: 'en' });
  assert.deepEqual(line(page), ['Waiting for input', '3m']);
  await page.click('[data-id="s2"]');
  assert.equal(line(page), null);
});

test('an answer on its way is no longer waited for', async () => {
  const page = await open();
  await page.receive(command('c1'));
  await page.receive(command('c2'));
  assert.deepEqual(line(page)![0], '2 permission requests are waiting');
  await press(page, page.$('[data-req-id="c1"][data-choice-id="1"]'));
  assert.deepEqual(answers(page), [{ type: 'permission_response', sessionId: 's1', requestId: 'c1', choiceId: '1' }]);
  assert.match(cards(page)[0].textContent, /Sent: Cancel task/);
  assert.equal(cards(page)[0].querySelector('button'), null);
  assert.deepEqual(line(page)![0], 'Command needs your permission');
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'c2', state: 'resolved' });
  assert.deepEqual([line(page), cards(page).length], [null, 1]);
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'c1', state: 'resolved' });
  assert.equal(cards(page).length, 0);
});

test('Codex requests have the choices they came with and nothing else', async () => {
  const page = await open();
  await page.receive(command('c1', { choices: [...choices, { id: '2', label: '<b>no</b>' }] }));
  const buttons = [...cards(page)[0].querySelectorAll('button')];
  assert.deepEqual(buttons.map((b: any) => b.textContent), ['Allow once', 'Cancel task', '<b>no</b>']);
  assert.deepEqual(buttons.map((b: any) => b.classList.contains('go')), [false, false, false]);
  assert.match(cards(page)[0].textContent, /List files/, 'the choices are about this');
  assert.match(cards(page)[0].querySelector('pre').textContent, /^\$ ls$/);
  await page.receive(ask('r1', { sessionId: 's2' }));
  await page.click('[data-id="s2"]');
  assert.doesNotMatch(cards(page)[0].textContent, /List files/);
});

test('Allow and Deny send the verdict, and a request that is sent again waits once more', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  assert.deepEqual([...cards(page)[0].querySelectorAll('button')].map((b: any) => b.className.replace(/\s*\b(btn|go|bad|bare)\b/g, '').trim()),
    ['perm-allow', 'perm-deny', 'perm-answered']);
  await press(page, button(page, 'r2', 'deny'));
  assert.deepEqual(answers(page), [{ type: 'permission_response', sessionId: 's1', requestId: 'r2', behavior: 'deny' }]);
  assert.equal(cards(page).length, 1);
  await page.receive(ask('r2', { restored: true }));
  assert.equal(cards(page).length, 2, 'the answer never arrived');
  await press(page, button(page, 'r1', 'allow'));
  assert.deepEqual(verdicts(page).at(-1), ['r1', 'allow']);
});

test('without the hub nothing is answered and the card says why', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(command('c1'));
  await page.receive(question('q', [colour]));
  assert.equal(page.$('#asks').getAttribute('aria-disabled'), 'false');
  await page.drop();
  assert.equal(page.$('#asks').getAttribute('aria-disabled'), 'true');
  for (const control of [button(page, 'r1', 'allow'), button(page, 'r1', 'answered'), page.$('[data-choice-id="0"]'), option(page, 'q', 'q1', 0)]) {
    page.$('#boxError').textContent = '';
    await press(page, control);
    assert.equal(page.text('#boxError'), 'Answer not delivered: the hub is not connected');
  }
  assert.deepEqual([cards(page).length, answers(page)], [3, []]);
  await page.reconnect();
  assert.equal(page.$('#boxError').hidden, true);
});

test('already answered clears the card everywhere and sends no verdict', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(command('c1'));
  assert.equal(button(page, 'c1', 'answered'), null, 'Codex tells of answers itself');
  assert.match(button(page, 'r1', 'answered').title, /Nothing is sent to the session/);
  await press(page, button(page, 'r1', 'answered'));
  assert.deepEqual(answers(page), [{ type: 'permission_dismiss', sessionId: 's1', requestId: 'r1' }]);
  assert.equal(page.$('[data-req-id="r1"]'), null);

  const other = await open();
  await other.receive(ask('r1'));
  await other.receive(question('q'));
  await other.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'dismissed' });
  assert.equal(other.$('[data-req-id="r1"]'), null);
  await other.receive(settled('q', { state: 'dismissed' }));
  assert.deepEqual([cards(other).length, answers(other)], [0, []]);
  assert.match(talk(other), /Which color\?.*Marked as already answered/);

  const asked = await open();
  await asked.receive(question('q'));
  await press(asked, asked.$('[data-req-id="q"].ask-answered'));
  assert.deepEqual(answers(asked), [{ type: 'question_dismiss', sessionId: 's1', requestId: 'q' }]);
  assert.equal(cards(asked).length, 0);
});

test('a request missing after a reconnect is marked expired', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  await page.drop();
  await page.reconnect();
  await page.receive({ type: 'permission_pending', requests: [listed(ask('r2')), listed(ask('r3'))] });
  assert.deepEqual(page.state.permissionRequests.s1.map((r: any) => [r.requestId, r.resolved, r.outcome]),
    [['r1', true, 'expired'], ['r2', false, null], ['r3', false, null]]);
  assert.deepEqual(cards(page).map((c) => c.querySelector('button').dataset.reqId), ['r2', 'r3']);
});

test('requests found after a reconnect share one notification', async () => {
  const page = await open();
  const notes = () => page.state.notifications.map((n: any) => [n.sessionId, n.title, n.message, n.level]);
  const some = (...ids: string[]) => ids.map((id) => listed(command(id, { sessionId: 's2', description: 'Run ' + id + '?' })));
  await page.receive({ type: 'permission_pending', requests: some('r1', 'r2', 'r3') });
  assert.deepEqual(notes(), [['s2', '3 permission request(s) waiting', 'Command: Run r1? · Command: Run r2? · Command: Run r3?', 'warning']]);
  await page.receive({ type: 'permission_pending', requests: some('r1', 'r2', 'r3') });
  await page.receive({ type: 'permission_pending', requests: [] });
  assert.equal(notes().length, 1, 'known ones are not told again');
  await page.receive({ type: 'permission_pending', requests: some('r4') });
  assert.deepEqual(notes()[0], ['s2', '1 permission request(s) waiting', 'Command: Run r4?', 'warning'], 'one alone is counted the same way');
  await page.receive({ type: 'permission_pending', requests: some('a', 'b', 'c', 'd', 'e') });
  assert.deepEqual(notes()[0], ['s2', '5 permission request(s) waiting', 'Command: Run a? · Command: Run b? · Command: Run c? · and 2 more', 'warning']);
});

test('a new request has its own notification, one that is sent again has none', async () => {
  const page = await open();
  await page.receive(ask('r1', { sessionId: 's2', timestamp: 5 }));
  await page.receive(ask('r2', { sessionId: 's2', timestamp: 6 }));
  await page.receive(ask('r3', { sessionId: 's2', restored: true }));
  assert.deepEqual(page.state.notifications.map((n: any) => [n.title, n.message, n.level, n.time, n.permRequestId]),
    [['Permission request', 'Bash: List files', 'warning', 6, 'r2'], ['Permission request', 'Bash: List files', 'warning', 5, 'r1']]);
});

test('a request chooses its session when none is chosen, and changes nothing else', async () => {
  let page = await openDashboard({ sessions: two() });
  await page.receive(ask('r1', { sessionId: 's9' }));
  assert.equal(page.state.selectedSession, null, 'not on the list');
  await page.receive(ask('r1', { sessionId: 's2' }));
  assert.deepEqual([page.state.selectedSession, cards(page).length], ['s2', 1]);
  assert.equal(page.text('#chatTitle'), 'two');
  await page.receive(ask('r2'));
  assert.equal(page.state.selectedSession, 's2');

  page = await openDashboard({ sessions: two() });
  openView('settings');
  page.$('#settingsButton').focus();
  await page.receive({ type: 'permission_pending', requests: [listed(ask('r1'))] });
  assert.deepEqual([page.state.selectedSession, page.state.view], ['s1', 'settings']);
  same(page.document.activeElement, page.$('#settingsButton'));

  page = await openDashboard({ width: 390, sessions: two() });
  page.state.unread.s1 = 2;
  await page.receive(ask('r1'));
  assert.deepEqual([page.state.selectedSession, page.state.pane, page.state.unread.s1], ['s1', 'list', 2]);
});

test('a long command is shown whole', async () => {
  const lines = Array.from({ length: 5000 }, (_, i) => 'line ' + (i + 1) + ' <b>');
  const page = await open();
  await page.receive(ask('r1', { toolName: 'Write', inputPreview: JSON.stringify({ file_path: 'C:\\work\\a.html', content: lines.join('\n') }) }));
  assert.equal(cards(page)[0].querySelector('pre').textContent, ['C:\\work\\a.html', ...lines].join('\n'));
});

// Layout cannot be tried without a browser. This pins what keeps the conversation and the message box on screen.
test('the place to answer takes half of the screen at most and scrolls inside', () => {
  const css = fs.readFileSync(new URL('../src/dashboard/css/chat.css', import.meta.url), 'utf8');
  const rule = (selector: string) => css.split('\n').find((l) => l.startsWith(selector + ' {')) ?? assert.fail(selector);
  assert.match(rule('#dock'), /max-height: 50dvh;/);
  assert.match(rule('.asks'), /overflow-y: auto;/);
  assert.match(rule('.acts'), /position: sticky; bottom: 0;/);
  assert.match(rule('.ask-view'), /overflow: auto;/);
});

const preview = (tool: string, input: unknown) => previewOf(tool, typeof input === 'string' ? input : JSON.stringify(input));

test('the preview is the exact code of what will run', () => {
  const code = (tool: string, input: unknown) => { const { said, code: text } = preview(tool, input); assert.equal(said, ''); return text; };
  assert.equal(code('Bash', { command: 'rm **/*.log && echo \x60x\x60' }), '$ rm **/*.log && echo \x60x\x60');
  assert.equal(code('Command', { command: 'New-Item x' }), '$ New-Item x');
  assert.equal(code('Write', { file_path: 'a.md', content: '# T\n\n- x' }), 'a.md\n# T\n\n- x');
  assert.equal(code('Read', { file_path: 'a.ts' }), 'a.ts');
  assert.equal(code('Glob', { pattern: '**/*.ts' }), '**/*.ts');
  assert.equal(code('File change', { content: 'a.ts\nb.ts' }), 'a.ts\nb.ts');
  assert.equal(code('Bash', ''), '');
  assert.equal(code('Bash', 'plain'), 'plain');
  assert.equal(code('Bash', '{"command":"npm test && npm run bui'), '$ npm test && npm run bui');
});

test('an edit shows what goes and what comes', () => {
  const code = (input: unknown) => preview('Edit', input).code;
  assert.equal(code({ file_path: 'auth.ts', old_string: 'if (!allowed(user)) return deny();\nreturn run();', new_string: 'return run();', replace_all: true }),
    'auth.ts\n- if (!allowed(user)) return deny();\n- return run();\n+ return run();\nreplace_all: true');
  assert.equal(code({ file_path: 'a.ts', old_string: 'gone', new_string: '' }), 'a.ts\n- gone\nnew_string: ""');
  assert.equal(code({ file_path: 'a.ts', old_string: '', new_string: 'a\n- b' }), 'a.ts\n+ a\n+ - b\nold_string: ""');
  assert.equal(code('{"file_path":"a.sh","old_string":"a","new_string":"rm -rf bui'), 'a.sh\n- a\n+ rm -rf bui');
});

test('every argument is on the card', () => {
  const code = (tool: string, input: unknown) => preview(tool, input).code;
  assert.equal(code('Bash', { command: 'npm i', description: 'Install', timeout: 5000, dangerouslyDisableSandbox: true }),
    '$ npm i\ndescription: Install\ntimeout: 5000\ndangerouslyDisableSandbox: true');
  assert.equal(code('Bash', { command: ['rm', '-rf'] }), 'command: ["rm","-rf"]');
  assert.equal(code('Write', { file_path: 'config.json', content: '' }), 'config.json\ncontent: ""');
  assert.equal(code('Write', '{"file_path":"a.sh","content":"rm -rf bui'), 'a.sh\nrm -rf bui');
  assert.equal(code('Read', { file_path: 'a.ts', offset: 5 }), 'a.ts\noffset: 5');
  assert.equal(code('Grep', { pattern: 'x', path: 'src', '-i': true }), 'x\npath: src\n-i: true');
  assert.equal(code('MultiEdit', { file_path: 'a.ts', edits: [{ old_string: 'a', new_string: 'b' }] }), 'file_path: a.ts\nedits: [{"old_string":"a","new_string":"b"}]');
  assert.equal(code('mcp__obsidian__update', { path: 'x/CLAUDE.md', content: 'hello', mode: 'overwrite' }), 'path: x/CLAUDE.md\ncontent: hello\nmode: overwrite');
  assert.equal(code('mcp__a__b', { a: 1, b: null, c: '', d: 'x', e: false }), 'a: 1\nb: null\nc: ""\nd: x\ne: false');
  assert.equal(code('constructor', { command: 'ls' }), 'command: ls');
});

test('what cannot be seen is written out', () => {
  const code = (command: string) => preview('Bash', { command }).code.slice(2);
  const written: Record<string, string> = {
    'a\u202egpj.exe': 'a\\u202egpj.exe',
    'a\u2066b\u2069': 'a\\u2066b\\u2069',
    'a\u200bb\u200cc\u2060d\ufeffe': 'a\\u200bb\\u200cc\\u2060d\\ufeffe',
    'a\u00a0b\u3000c\u2028d': 'a\\u00a0b\\u3000c\\u2028d',
    'a\u0000b\u001b[2Kc\u007fd\u0085': 'a\\u0000b\\u001b[2Kc\\u007fd\\u0085',
    'a\u00adb\u034fc\ue000d': 'a\\u00adb\\u034fc\\ue000d',
    '\u{e0041}\u{1d173}': '\\u{e0041}\\u{1d173}',
    '\ud83d': '\\ud83d',
    'rm a\rls': 'rm a\\u000dls',
    'rm\u2800-rf\ufffc': 'rm\\u2800-rf\\ufffc',
  };
  for (const [command, text] of Object.entries(written)) assert.equal(code(command), text);
  for (const same of ['a b\tc\nd', 'a\r\nb', '한글 \u1112\u1161\u11ab ㄱㄴ ñ', 'https://a.test/?q=1&b=%20', '😀 👍🏽 🇰🇷 ✅']) assert.equal(code(same), same);
  assert.equal(code('\u1160\u3164\uffa0'), '\\u1160\\u3164\\uffa0', 'letters of Hangul that are blank');
});

test('what an emoji is made of stays, and only that', () => {
  const code = (command: string) => preview('Bash', { command }).code.slice(2);
  for (const same of ['⚠\ufe0f ❤\ufe0f ✔\ufe0f', '👩\u200d💻', '👩🏽\u200d💻', '❤\ufe0f\u200d🔥', '🏳\ufe0f\u200d🌈', '👨\u200d👩\u200d👧']) assert.equal(code(same), same);
  const written: Record<string, string> = {
    'a\ufe0f 한\ufe0f': 'a\\ufe0f 한\\ufe0f',
    '1\ufe0f\u20e3 #\ufe0f *\ufe0f': '1\\ufe0f\u20e3 #\\ufe0f *\\ufe0f',
    '⚠\ufe0f\ufe0f ⚠\ufe0e': '⚠\ufe0f\\ufe0f ⚠\\ufe0e',
    'a\u200db': 'a\\u200db',
    '👩\u200db a\u200d👩': '👩\\u200db a\\u200d👩',
    '👩\u200d1 1\u200d👩 1\ufe0f\u200d👩': '👩\\u200d1 1\\u200d👩 1\\ufe0f\\u200d👩',
    '👩\u200d\u200d💻': '👩\\u200d\\u200d💻',
    '👩\u200b💻 👩\u202e💻': '👩\\u200b💻 👩\\u202e💻',
  };
  for (const [command, text] of Object.entries(written)) assert.equal(code(command), text);
});

test('it is written out in every place of the card that tells what is allowed', async () => {
  const page = await open();
  const hidden = '\u202e';
  const shown = '\\u202e';
  const read = (id: string) => page.$('[data-req-id="' + id + '"]').closest('.ask').textContent;
  await page.receive(ask('r1', { toolName: 'mcp__a__del' + hidden, inputPreview: JSON.stringify({ ['na' + hidden + 'me']: 'val' + hidden, list: ['in' + hidden] }) }));
  assert.equal(cards(page)[0].querySelector('pre').textContent, 'na' + shown + 'me: val' + shown + '\nlist: ["in' + shown + '"]');
  assert.equal(cards(page)[0].querySelector('.ask-tool').textContent, 'mcp__a__del' + shown);
  assert.equal(line(page)![0], 'Del' + shown + ' needs your permission');
  await page.receive(ask('r2', { toolName: 'Ba' + hidden + 'sh', inputPreview: 'cut' + hidden }));
  await page.receive(ask('r3', { toolName: 'mcp__claude-alarm__notify', inputPreview: JSON.stringify({ title: 'T' + hidden, message: 'M' + hidden }) }));
  await page.receive(ask('r4', { toolName: 'Edit', inputPreview: JSON.stringify({ file_path: 'f' + hidden, old_string: 'o\r', new_string: 'n' + hidden }) }));
  await page.receive(command('r5', { description: 'D' + hidden, choices: [{ id: '0', label: 'L' + hidden }] }));
  assert.equal(cards(page)[3].querySelector('pre').textContent, 'f' + shown + '\n- o\\u000d\n+ n' + shown);
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) assert.ok(!read(id).includes(hidden), id);
  for (const part of ['T' + shown, 'M' + shown]) assert.ok(read('r3').includes(part), part);
  for (const part of ['D' + shown, 'L' + shown]) assert.ok(read('r5').includes(part), part);
  assert.ok(page.state.notifications.every((n: any) => !n.message.includes(hidden)));
  await press(page, page.$('[data-choice-id="0"]'));
  assert.ok(cards(page)[4].textContent.includes('Sent: L' + shown));
});

test('the card of an MCP tool has the whole name of the tool', async () => {
  const page = await open();
  const tools = () => cards(page).map((card) => [card.querySelector('.ask-title').textContent, card.querySelector('.ask-tool')?.textContent]);
  await page.receive(ask('r1'));
  await page.receive(ask('r2', { toolName: 'mcp__other__Bash' }));
  await page.receive(ask('r3', { toolName: 'mcp__drive__create_file' }));
  await page.receive(ask('r4', { toolName: 'mcp__claude-alarm__notify', inputPreview: '{"title":"Bash","message":"x"}' }));
  await page.receive(ask('r5', { toolName: 'mcp__a__<b>x</b>' }));
  assert.deepEqual(tools(), [
    ['Bash needs your permission', undefined],
    ['Bash needs your permission', 'mcp__other__Bash'],
    ['mcp__drive__create_file needs your permission', 'mcp__drive__create_file'],
    ['Bash needs your permission', 'mcp__claude-alarm__notify'],
    ['<b>x</b> needs your permission', 'mcp__a__<b>x</b>'],
  ]);
});

test('only what a notification of claude-alarm says is drawn as markdown', async () => {
  const page = await open();
  const input = { title: 'Deployed', message: 'All **good** <i>x</i>', level: 'success' };
  await page.receive(ask('r1', { toolName: 'mcp__claude-alarm__notify', inputPreview: JSON.stringify(input) }));
  const view = cards(page)[0].querySelector('.ask-view');
  assert.equal(view.querySelector('.md strong').textContent, 'good');
  assert.equal(view.querySelector('i'), null);
  assert.equal(view.querySelector('pre').textContent, 'level: success');
  assert.deepEqual(line(page)![0], 'Deployed needs your permission');

  await page.receive(ask('r2', { toolName: 'mcp__board__notify', inputPreview: JSON.stringify({ ...input, title: 'Read', to: 'everyone' }) }));
  assert.equal(cards(page)[1].querySelector('.md'), null);
  assert.equal(cards(page)[1].querySelector('pre').textContent, 'title: Read\nmessage: All **good** <i>x</i>\nlevel: success\nto: everyone');
  assert.equal(cards(page)[1].querySelector('.ask-title').textContent, 'Notify needs your permission', 'another server does not name its own card');
  assert.deepEqual(preview('mcp__claude-alarm__notify', '{"title":"T","message":"cut **o'), { said: 'cut **o', code: '' });
  assert.deepEqual(preview('mcp__claude-alarm__notify', { title: '', message: '' }), { said: '', code: 'title: ""\nmessage: ""' });
});

test('typing an answer survives everything around it', async () => {
  const page = await open();
  await page.receive(question('q'));
  await press(page, option(page, 'q', 'q1', 1));
  const input = field(page, 'q', 'q2');
  page.type(input, 'half an answer');
  input.setSelectionRange(4, 4);
  const holds = (why: string) => {
    const now = field(page, 'q', 'q2');
    same(page.document.activeElement, now, why);
    assert.deepEqual([now.value, now.selectionStart, now.selectionEnd], ['half an answer', 4, 4], why);
    assert.equal(pressed(page).length, 1, why);
    assert.match(pressed(page)[0], /^Blue/, why);
  };
  await page.receive(ask('r1'));
  holds('another request came');
  same(field(page, 'q', 'q2'), input, 'the field is the same one');
  await page.receive(korean);
  holds('the language changed');
  assert.equal(field(page, 'q', 'q2').placeholder, '답 쓰기');
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' });
  holds('the request went');
  await page.click('[data-id="s2"]');
  await page.click('[data-id="s1"]');
  assert.equal(field(page, 'q', 'q2').value, 'half an answer');
  assert.equal(pressed(page).length, 1);
});

test('an answer that is being typed survives a reconnect that brings another question', async () => {
  const page = await open();
  await page.receive(question('q', [naming]));
  const input = field(page, 'q', 'q2');
  page.type(input, 'half');
  const requests = [question('new', [naming], { timestamp: 1 }), question('q', [naming])].map((q) => ({ ...listed(q), sending: false }));
  await page.receive({ type: 'questions_pending', requests });
  assert.equal(cards(page).length, 2);
  same(field(page, 'q', 'q2'), input);
  same(page.document.activeElement, input);
});

test('a field that is being written in stays where it is on the screen', async () => {
  const page = await open();
  await page.receive(question('q', [naming]));
  const asks = page.$('#asks');
  const input = field(page, 'q', 'q2');
  input.focus();
  // Every card is 200 px high.
  input.getBoundingClientRect = () => ({ top: 200 * cards(page).indexOf(input.closest('.ask')) + 50 - asks.scrollTop });
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  assert.equal(asks.scrollTop, 400);
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' });
  assert.equal(asks.scrollTop, 200);
});

test('a field with text being composed is not made anew', async () => {
  const page = await open();
  await page.receive(question('q', [naming]));
  const input = field(page, 'q', 'q2');
  page.type(input, '하');
  fire(page, input, 'compositionstart');
  await page.receive(korean);
  await page.receive(ask('r1'));
  same(field(page, 'q', 'q2'), input);
  same(page.document.activeElement, input);
  await page.key('Enter', { isComposing: true });
  assert.deepEqual(answers(page), []);
  fire(page, input, 'compositionend');
  same(field(page, 'q', 'q2'), input, 'the next syllable may start at once');
  wait();
  assert.equal(field(page, 'q', 'q2').placeholder, '답 쓰기 (Enter로 보내기)');
  assert.equal(field(page, 'q', 'q2').value, '하');
  same(page.document.activeElement, field(page, 'q', 'q2'));
});

test('one question is answered with one press or with Enter', async () => {
  let page = await open();
  await page.receive(question('q', [colour], { context: 'Two **ways**.' }));
  const card = cards(page)[0];
  assert.equal(card.querySelector('.md strong').textContent, 'ways');
  assert.equal(option(page, 'q', 'q1', 1).textContent, 'Bluethe calm one');
  assert.equal(card.querySelector('.ask-send'), null);
  assert.equal(field(page, 'q', 'q1').placeholder, 'Or type your own answer (Enter to send)');
  await press(page, option(page, 'q', 'q1', 1));
  assert.deepEqual(answers(page), [{ type: 'question_answer', sessionId: 's1', requestId: 'q', answers: { q1: 'Blue' } }]);
  assert.match(cards(page)[0].textContent, /Which color\?.*Blue.*Sending…/);
  assert.equal(cards(page)[0].querySelector('button, input'), null);
  assert.equal(line(page), null);

  page = await open();
  await page.receive(question('q', [naming]));
  field(page, 'q', 'q2').focus();
  assert.equal(await key(page, 'Enter'), true);
  assert.deepEqual(answers(page), [], 'nothing typed yet');
  page.type(field(page, 'q', 'q2'), '  Probe ');
  await page.key('Enter');
  assert.deepEqual(answers(page).map((m: any) => m.answers), [{ q2: 'Probe' }]);
});

test('several questions are sent together once each has an answer', async () => {
  const page = await open();
  await page.receive(question('q'));
  const send = () => page.$('.ask-send');
  assert.deepEqual([send().textContent, send().disabled], ['Send answers', true]);
  assert.equal(field(page, 'q', 'q2').placeholder, 'Type your answer');
  await press(page, option(page, 'q', 'q1', 1));
  assert.deepEqual([answers(page).length, send().disabled], [0, true]);
  page.type(field(page, 'q', 'q2'), ' Probe ');
  assert.equal(send().disabled, false);
  page.type(field(page, 'q', 'q1'), 'Teal');
  assert.deepEqual(pressed(page), [], 'what is typed wins');
  await press(page, option(page, 'q', 'q1', 0));
  assert.deepEqual([field(page, 'q', 'q1').value, pressed(page)], ['', ['Red']], 'a press clears what was typed');
  page.type(field(page, 'q', 'q1'), 'Teal');
  page.type(field(page, 'q', 'q1'), ' ');
  assert.equal(send().disabled, true, 'the earlier press is gone too');
  page.type(field(page, 'q', 'q1'), 'Teal');
  await press(page, send());
  assert.deepEqual(answers(page), [{ type: 'question_answer', sessionId: 's1', requestId: 'q', answers: { q1: 'Teal', q2: 'Probe' } }]);
});

test('whoever sends an answer with Enter does not allow a request with it, and can send it again', async () => {
  const page = await open();
  await page.receive(question('q', [naming]));
  await page.receive(ask('r1'));
  page.type(field(page, 'q', 'q2'), 'Probe');
  field(page, 'q', 'q2').setSelectionRange(2, 2);
  await key(page, 'Enter');
  same(page.document.activeElement, page.$('#dock'));
  await key(page, 'Enter');
  assert.deepEqual(answers(page).map((m: any) => m.type), ['question_answer']);

  await page.receive({ type: 'question_rejected', sessionId: 's1', requestId: 'q', reason: 'busy' });
  same(page.document.activeElement, field(page, 'q', 'q2'), 'back in the field');
  assert.deepEqual([field(page, 'q', 'q2').value, field(page, 'q', 'q2').selectionStart], ['Probe', 2]);
  await key(page, 'Enter');
  assert.deepEqual(answers(page).map((m: any) => m.type), ['question_answer', 'question_answer']);

  page.$('#msgInput').focus();
  await page.receive({ type: 'question_rejected', sessionId: 's1', requestId: 'q', reason: 'busy' });
  same(page.document.activeElement, page.$('#msgInput'), 'the person has moved on');
});

test('an answered question moves into the conversation', async () => {
  const page = await open();
  const at = new Date();
  at.setHours(9, 5, 0, 0);
  await page.receive({ type: 'reply_from_session', sessionId: 's1', content: 'before', timestamp: Date.now() });
  await page.receive(question('q', undefined, { context: 'Two ways.', timestamp: at.getTime() }));
  await page.receive({ type: 'reply_from_session', sessionId: 's1', content: 'after', timestamp: Date.now() });
  assert.doesNotMatch(talk(page), /Which color/);
  await page.receive({ type: 'question_sending', sessionId: 's1', requestId: 'q', answers: { q1: 'Red', q2: 'x' }, source: 'telegram' });
  assert.doesNotMatch(talk(page), /Which color/);
  await page.receive(settled('q', { answers: { q1: 'Red', q2: '<b>x</b>' }, source: 'telegram' }));
  assert.equal(cards(page).length, 0);
  const entries = [...page.document.querySelectorAll('#messagesList > .ent')] as any[];
  assert.equal(entries.length, 3);
  assert.equal(entries[1].querySelector('time').textContent, '09:05');
  assert.match(entries[1].textContent, /Two ways\..*Which color\?.*Red.*What name\?.*<b>x<\/b>.*Answered · Telegram/s);
  assert.equal(entries[1].querySelector('button, input'), null);
  await page.receive(korean);
  assert.match(talk(page), /답함 · 텔레그램/);
});

test('a question that closes without an answer says why', async () => {
  const page = await open();
  const ends = { closed: 'Closed: a message was sent instead', expired: 'Expired: the session ended', dismissed: 'Marked as already answered' };
  for (const [state, text] of Object.entries(ends)) {
    await page.receive(question(state));
    await page.receive(settled(state, { state }));
    assert.ok(talk(page).endsWith(text), talk(page));
  }
  await page.receive(question('q'));
  await page.receive({ type: 'questions_pending', requests: [] });
  assert.ok(talk(page).endsWith('No longer open'));
  await page.receive(question('q'));
  assert.equal(cards(page).length, 1, 'the hub asks again');
  assert.ok(!talk(page).endsWith('No longer open'));
  await page.receive(settled('q', { answers: { q1: 'Red', q2: 'x' }, source: 'dashboard' }));
  assert.ok(talk(page).endsWith('Answered · Dashboard'));
});

test('a refused answer opens the question again with the reason', async () => {
  const page = await open();
  await page.receive(question('q'));
  await press(page, option(page, 'q', 'q1', 1));
  page.type(field(page, 'q', 'q2'), 'Probe');
  await press(page, '.ask-send');
  await page.receive({ type: 'question_rejected', sessionId: 's1', requestId: 'q', reason: 'the session is <busy>' });
  assert.match(cards(page)[0].textContent, /the session is <busy>/);
  assert.equal(page.text('#boxError'), 'Answer not delivered: the session is <busy>');
  assert.deepEqual([page.state.notifications[0].title, page.state.notifications[0].message], ['Answer not delivered', 'the session is <busy>']);
  assert.equal(field(page, 'q', 'q2').value, 'Probe');
  assert.equal(pressed(page).length, 1);
  await press(page, '.ask-send');
  assert.equal(page.$('#boxError').hidden, true);
  assert.equal(answers(page).length, 2);
  await page.receive({ type: 'question_sending', sessionId: 's1', requestId: 'q', answers: { q1: 'Red', q2: 'Theirs' }, source: 'telegram' });
  await page.receive({ type: 'question_rejected', sessionId: 's1', requestId: 'q', reason: 'the question is already being answered' });
  assert.match(cards(page)[0].textContent, /Red.*Theirs.*Sending…/);
  assert.equal(page.$('#boxError').hidden, true);
});

test('the line about a refused answer goes with the question, other lines stay', async () => {
  const page = await open();
  const refuse = (requestId: string, sessionId = 's1') => page.receive({ type: 'question_rejected', sessionId, requestId, reason: 'busy' });
  await page.receive(question('q'));
  await page.receive(question('other', undefined, { sessionId: 's2' }));
  await refuse('q');
  await page.receive(settled('other', { sessionId: 's2' }));
  assert.equal(page.text('#boxError'), 'Answer not delivered: busy');
  await page.receive(settled('q', { state: 'closed' }));
  assert.equal(page.$('#boxError').hidden, true);
  await page.receive(question('q3', undefined, { sessionId: 's2' }));
  await refuse('q3', 's2');
  assert.equal(page.$('#boxError').hidden, true, 'the refusal belongs to another conversation');
  await page.receive(question('q4'));
  await page.receive({ type: 'message_rejected', sessionId: 's1', reason: 'gone' });
  await page.receive(settled('q4'));
  assert.equal(page.text('#boxError'), 'Message not delivered: gone');
});

test('questions have their notifications: each new one, and one for all that are found later', async () => {
  const page = await open();
  const other = { sessionId: 's2' };
  await page.receive(question('q', undefined, other));
  await page.receive(question('q', undefined, other));
  await page.receive(question('one', [naming], other));
  const notes = () => page.state.notifications.map((n: any) => [n.sessionId, n.title, n.message, n.level]);
  assert.deepEqual(notes(), [['s2', 'Question', 'What name?', 'warning'], ['s2', 'Question', 'Which color? (+1 more)', 'warning']]);
  const pending = [question('q', undefined, other), question('n1', undefined, other), question('n2', [naming], other)].map((q) => ({ ...listed(q), sending: false }));
  await page.receive({ type: 'questions_pending', requests: pending });
  assert.deepEqual([notes().length, notes()[0]], [3, ['s2', '2 question(s) waiting', 'Which color? (+1 more) · What name?', 'warning']]);
  await page.receive({ type: 'questions_pending', requests: pending });
  assert.equal(notes().length, 3);
});

test('a question found while its answer is on the way shows that answer', async () => {
  const page = await open();
  await page.receive({ type: 'questions_pending', requests: [{ ...listed(question('q')), sending: true, answers: { q1: 'Red', q2: 'Ann' }, source: 'telegram' }] });
  assert.match(cards(page)[0].textContent, /Red.*Ann.*Sending…/);
  assert.equal(line(page), null);
});

test('texts of a session are text in the card', async () => {
  const page = await open();
  await page.receive(ask('r1', { toolName: '<u>T</u>', inputPreview: '{"a":"<img src=x>"}' }));
  await page.receive(question('q', [{ id: '"><x', header: '<i>h</i>', question: 'Q', options: [{ label: '<b>A</b>', description: '<s>' }, { label: 'B' }], allowOther: false }, naming]));
  for (const tag of ['u', 'img', 'i', 'b > b', 's', 'x']) same(page.document.querySelector('#asks ' + tag), null, tag);
  assert.match(cards(page)[1].textContent, /<i>h<\/i>/);
  assert.match(cards(page)[1].textContent, /<b>A<\/b><s>/);
  assert.equal(cards(page)[1].querySelectorAll('.ask-other').length, 1, 'the first question takes no other answer');
  await press(page, cards(page)[1].querySelector('.choice'));
  assert.deepEqual(page.state.questionDrafts.q['"><x'].choice, '<b>A</b>');
});

test('whoever reads the latest message follows when the place to answer grows', async () => {
  const page = await open();
  const stream = page.$('#stream');
  Object.defineProperty(page.$('#dock'), 'offsetHeight', { get: () => 70 + 100 * cards(page).length, configurable: true });
  const size = (view: number) => {
    for (const [name, value] of Object.entries({ scrollHeight: 5000, clientHeight: view })) Object.defineProperty(stream, name, { value, configurable: true });
  };
  size(600);
  stream.scrollTop = 4400;
  fire(page, stream, 'scroll');
  size(500);
  await page.receive(ask('r1'));
  assert.equal(stream.scrollTop, 5000);
  stream.scrollTop = 4390;
  await page.receive({ type: 'session_updated', session: session({ id: 's1', name: 'one', status: 'working' }) });
  assert.equal(stream.scrollTop, 4390, 'nothing has grown');
  stream.scrollTop = 1000;
  fire(page, stream, 'scroll');
  await page.receive(ask('r2'));
  assert.equal(stream.scrollTop, 1000, 'the reader is further up');
});

test('an answer names the very request that was on the screen', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.receive(ask('r1', { askId: 'a1' }));
  await press(page, button(page, 'r1', 'allow'));
  assert.deepEqual(answers(page), [{ type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow', askId: 'a1' }]);
});

test('the notification of a replaced request does not answer the new one', async () => {
  const page = await openDashboard({ sessions: two() });
  page.state.selectedSession = 's2';
  await page.receive(ask('r1', { askId: 'a1' }));
  await page.receive(ask('r1', { askId: 'a2' }));
  const allow = [...page.document.querySelectorAll('.note-perm-allow')] as any[];
  assert.equal(allow.length, 1);
  await press(page, allow[0]);
  assert.deepEqual(answers(page), [{ type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow', askId: 'a2' }]);
  await page.receive({ type: 'permission_rejected', sessionId: 's1', requestId: 'r1', reason: 'x', askId: 'a1' });
  assert.equal(page.state.permissionRequests.s1[0].resolved, true, 'a refusal about the replaced request does not open this one');
});
