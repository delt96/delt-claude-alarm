import { test } from 'node:test';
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

async function open(over: any = {}) {
  const page = await openDashboard({ language: 'en', sessions: two(), ...over });
  await page.click('[data-id="s1"]');
  return page;
}
function clock(tc: any) {
  tc.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 23, 3) });
  return (ms: number) => tc.mock.timers.tick(ms);
}

test('Enter answers a request only when nothing is being written', async () => {
  const page = await openDashboard({ sessions: [session()] });
  await page.click('[data-id="s1"]');
  await page.receive(ask('r1'));
  const verdicts = () => page.sent.filter((m) => m.type === 'permission_response').map((m) => m.behavior);
  page.type('#msgInput', '잠깐');
  assert.equal(await page.key('Escape'), false);
  await page.key('Enter', { isComposing: true });
  await page.key('Enter');
  assert.deepEqual(verdicts(), []);
  assert.equal(page.sent.at(-1).content, '잠깐');
  await page.receive(ask('r2'));
  page.$('[data-req-id="r1"].perm-deny').focus();
  assert.equal(await page.key('Enter'), false);
  page.$('#msgInput').focus();
  await page.key('Enter');
  assert.deepEqual(page.sent.at(-1), { type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' });
});

test('Enter allows and Esc denies the oldest request', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(ask('late', { timestamp: 3000 }));
  await page.receive(ask('early', { timestamp: 1000 }));
  await page.receive(ask('middle', { timestamp: 2000 }));
  const heard: string[] = [];
  page.$('#msgInput').addEventListener('keydown', (event: any) => heard.push(event.key));
  wait(REST);
  assert.equal(await page.key('Enter'), true);
  wait(REST);
  assert.equal(await page.key('Escape'), true);
  assert.deepEqual(heard, [], 'one press is taken once');
  assert.deepEqual(verdicts(page), [['early', 'allow'], ['middle', 'deny']]);
  assert.deepEqual(cards(page).length, 1);
  assert.equal(page.$('#msgInput').value, '');
});

test('no shortcut while the request is out of sight', async () => {
  const quiet = async (page: any, why: string) => {
    for (const name of ['Enter', 'Escape']) await page.key(name);
    assert.deepEqual(answers(page), [], why);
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
  await page.key('Escape');
  await page.key('Enter');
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
  assert.equal(await page.key('Escape'), false);
  await page.key('Enter');
  assert.deepEqual(answers(page), []);
});

test('a key that is held down or pressed together with another answers nothing', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  for (const init of [{ repeat: true }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }]) {
    for (const name of ['Enter', 'Escape']) await page.key(name, init);
  }
  assert.deepEqual(answers(page), []);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('a focused control keeps its keys', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(question('q'));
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
  assert.equal(await page.key('Escape'), false);
  assert.deepEqual(answers(page), []);
});

test('Enter in an empty answer field sends the answers and allows nothing', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(question('q', [colour, { ...colour, id: 'q3' }]));
  await page.click(option(page, 'q', 'q1', 0));
  field(page, 'q', 'q3').focus();
  assert.deepEqual(hints(page), []);
  for (const name of ['Enter', 'Escape']) await page.key(name);
  assert.deepEqual(answers(page), [], 'one answer is missing');
  await page.click(option(page, 'q', 'q3', 1));
  field(page, 'q', 'q3').focus();
  await page.key('Enter');
  assert.deepEqual(answers(page).map((m: any) => [m.type, m.answers]), [['question_answer', { q1: 'Red', q3: 'Blue' }]]);
});

test('the @ list takes its keys before a request does', async () => {
  const page = await openDashboard({ sessions: [session({ id: 's1', name: 'one', peerName: 'one-1' }), session({ id: 's2', name: 'two', peerName: 'two-2' })] });
  await page.click('[data-id="s1"]');
  await page.receive(ask('r1'));
  page.type('#msgInput', '@');
  assert.ok(page.state.mention);
  await page.key('Enter');
  assert.equal(page.$('#msgInput').value, '@two ');
  page.type('#msgInput', '@');
  await page.key('Escape');
  assert.equal(page.state.mention, null);
  page.type('#msgInput', '@t');
  await page.receive({ type: 'session_disconnected', sessionId: 's2' });
  assert.equal(page.state.mentionLost, true);
  await page.key('Enter');
  assert.deepEqual(answers(page), []);
});

test('a key or a click right after the cards have moved answers nothing', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  for (const id of ['r1', 'r2', 'r3', 'r4']) await page.receive(ask(id));
  await page.key('Enter');
  await page.key('Enter');
  await page.click(button(page, 'r2', 'allow'));
  assert.deepEqual(verdicts(page), [['r1', 'allow']], 'a second press was meant for the first request');
  assert.deepEqual(hints(page), []);
  wait(REST - 1);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
  wait(1);
  assert.deepEqual(hints(page), [['r2', '(Enter)'], ['r2', '(Esc)']]);

  await page.receive({ type: 'permission_response', sessionId: 's1', requestId: 'r2', behavior: 'deny' });
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']], 'answered elsewhere as the key went down');
  wait(REST);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow'], ['r3', 'allow']]);

  wait(REST);
  await page.key('Enter');
  await page.receive(ask('r5'));
  await page.key('Enter');
  assert.deepEqual(verdicts(page).map(([id]: any) => id), ['r1', 'r3', 'r4'], 'the next request came at once');
});

test('a request that comes in above a question does not take the click meant for it', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(question('q', [colour]));
  await page.receive(ask('r1'));
  await page.click(button(page, 'r1', 'allow'));
  assert.deepEqual(answers(page), []);
  wait(REST);
  await page.receive(ask('r2'));
  await page.click(button(page, 'r1', 'allow'));
  assert.deepEqual(answers(page), [], 'the question has moved once more');
  wait(REST);
  await page.click(button(page, 'r1', 'allow'));
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('a request that comes in below leaves the keys alone', async (tc) => {
  clock(tc);
  const page = await open();
  await page.receive(ask('r1'));
  const card = cards(page)[0];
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
  assert.equal(await page.key('Enter'), false, 'Enter presses Deny');
  assert.deepEqual(answers(page), []);
});

test('when the card with the focus is answered elsewhere the keys wait until the focus is moved', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  button(page, 'r1', 'deny').focus();
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' });
  wait(REST);
  for (const name of ['Enter', 'Escape']) await page.key(name);
  assert.deepEqual([answers(page), hints(page)], [[], []]);
  page.$('#msgInput').focus();
  assert.deepEqual(hints(page), [['r2', '(Enter)'], ['r2', '(Esc)']]);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r2', 'allow']]);

  wait(REST);
  await page.receive(ask('r3'));
  button(page, 'r3', 'deny').focus();
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r3', state: 'resolved' });
  wait(REST);
  await page.receive(ask('r4'));
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r2', 'allow']], 'nothing was left to hold the focus');
});

test('the keys go on after a button was pressed', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  button(page, 'r1', 'deny').focus();
  await page.click(button(page, 'r1', 'deny'));
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'deny']]);
  wait(REST);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'deny'], ['r2', 'allow']]);
});

test('only the request that the keys answer says so', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  const both = [['r1', '(Enter)'], ['r1', '(Esc)']];
  assert.deepEqual(hints(page), both);
  page.type('#msgInput', 'a');
  assert.deepEqual(hints(page), []);
  page.type('#msgInput', '');
  assert.equal(composerIsEmpty(), true);
  assert.deepEqual(hints(page), both);
  button(page, 'r2', 'deny').focus();
  assert.deepEqual(hints(page), []);
  page.$('#msgInput').focus();
  assert.deepEqual(hints(page), both);
  await page.drop();
  assert.deepEqual(hints(page), []);
  await page.reconnect();
  await page.receive(ask('r1', { restored: true }));
  wait(REST);
  assert.deepEqual(hints(page), both);
});

test('the first card alone has the main button', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  await page.receive(question('q'));
  const main = () => [...page.document.querySelectorAll('#asks .go')].map((b: any) => b.dataset.reqId);
  assert.deepEqual(main(), ['r1']);
  await page.key('Escape');
  assert.deepEqual(main(), ['r2']);
  wait(REST);
  await page.key('Escape');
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

test('the yellow line says what is waited for and for how long', async (tc) => {
  clock(tc);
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
  await page.click(page.$('[data-req-id="c1"][data-choice-id="1"]'));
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

test('Allow and Deny send the verdict, and the hub has the last word', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(ask('r2'));
  assert.deepEqual([...cards(page)[0].querySelectorAll('button')].map((b: any) => b.className.replace(/\s*\b(btn|go|bad|bare)\b/g, '').trim()),
    ['perm-allow', 'perm-deny', 'perm-answered']);
  await page.click(button(page, 'r2', 'deny'));
  assert.deepEqual(answers(page), [{ type: 'permission_response', sessionId: 's1', requestId: 'r2', behavior: 'deny' }]);
  assert.equal(cards(page).length, 1);
  await page.receive({ type: 'permission_response', sessionId: 's1', requestId: 'r2', behavior: 'allow' });
  assert.equal(page.state.permissionRequests.s1[1].behavior, 'allow');
  await page.receive(ask('r2', { restored: true }));
  assert.equal(cards(page).length, 2, 'the answer never arrived');
  wait(REST);
  await page.click(button(page, 'r1', 'allow'));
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
  for (const press of [button(page, 'r1', 'allow'), button(page, 'r1', 'answered'), page.$('[data-choice-id="0"]'), option(page, 'q', 'q1', 0)]) {
    page.$('#boxError').textContent = '';
    await page.click(press);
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
  await page.click(button(page, 'r1', 'answered'));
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
  await asked.click(asked.$('[data-req-id="q"].ask-answered'));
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
  const some = (...ids: string[]) => ids.map((id) => listed(command(id, { description: 'Run ' + id + '?' })));
  await page.receive({ type: 'permission_pending', requests: some('r1', 'r2', 'r3') });
  assert.deepEqual(notes(), [['s1', '3 permission request(s) waiting', 'Command: Run r1? · Command: Run r2? · Command: Run r3?', 'warning']]);
  await page.receive({ type: 'permission_pending', requests: some('r1', 'r2', 'r3') });
  await page.receive({ type: 'permission_pending', requests: [] });
  assert.equal(notes().length, 1, 'known ones are not told again');
  await page.receive({ type: 'permission_pending', requests: some('a', 'b', 'c', 'd', 'e') });
  assert.deepEqual(notes()[0], ['s1', '5 permission request(s) waiting', 'Command: Run a? · Command: Run b? · Command: Run c? · and 2 more', 'warning']);
});

test('a new request has its own notification, one that is sent again has none', async () => {
  const page = await open();
  await page.receive(ask('r1', { timestamp: 5 }));
  await page.receive(ask('r2', { timestamp: 6 }));
  await page.receive(ask('r3', { restored: true }));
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

test('the preview is the exact code of what will run', () => {
  const of = (tool: string, input: unknown) => previewOf(tool, typeof input === 'string' ? input : JSON.stringify(input));
  const code = (text: string) => ({ text, prose: false });
  assert.deepEqual(of('Bash', { command: 'rm **/*.log && echo \x60x\x60' }), code('$ rm **/*.log && echo \x60x\x60'));
  assert.deepEqual(of('Command', { command: 'New-Item x' }), code('$ New-Item x'));
  assert.deepEqual(of('Write', { file_path: 'a.md', content: '# T' }), code('a.md\n# T'));
  assert.deepEqual(of('Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }), code('a.ts\n+ b'));
  assert.deepEqual(of('Read', { file_path: 'a.ts' }), code('a.ts'));
  assert.deepEqual(of('Glob', { pattern: '**/*.ts' }), code('**/*.ts'));
  assert.deepEqual(of('Grep', { pattern: 'x', path: 'src' }), code('x  in src'));
  assert.deepEqual(of('mcp__notes__search', { query: 'a', limit: 3 }), code('query: a\nlimit: 3'));
  assert.deepEqual(of('File change', { content: 'a.ts\nb.ts' }), code('a.ts\nb.ts'));
  assert.deepEqual(of('Bash', ''), code(''));
  assert.deepEqual(of('Bash', 'plain'), code('plain'));
  assert.deepEqual(of('Bash', '{"command":"npm test && npm run bui'), code('$ npm test && npm run bui'));
});

test('no change is asked about without showing it', () => {
  const text = (tool: string, input: unknown) => previewOf(tool, typeof input === 'string' ? input : JSON.stringify(input)).text;
  assert.equal(text('Edit', { file_path: 'a.ts', old_string: 'gone', new_string: '' }), 'a.ts\n- gone');
  assert.equal(text('MultiEdit', { file_path: 'a.ts', edits: [{ old_string: 'a', new_string: 'b' }] }), 'file_path: a.ts\nedits: [{"old_string":"a","new_string":"b"}]');
  assert.equal(text('Write', '{"file_path":"a.sh","content":"rm -rf bui'), 'a.sh\nrm -rf bui');
  assert.equal(text('Edit', '{"file_path":"a.sh","old_string":"a","new_string":"rm -rf bui'), 'a.sh\n+ rm -rf bui');
});

test('only what a notification says is drawn as markdown', async () => {
  const page = await open();
  const input = JSON.stringify({ title: 'Deployed', message: 'All **good** <i>x</i>' });
  await page.receive(ask('r1', { toolName: 'mcp__claude-alarm__notify', inputPreview: input }));
  assert.equal(cards(page)[0].querySelector('.md strong').textContent, 'good');
  assert.equal(cards(page)[0].querySelector('i'), null);
  assert.deepEqual(line(page)![0], 'Deployed needs your permission');
  await page.receive(ask('r2', { toolName: 'mcp__board__post', inputPreview: input }));
  assert.equal(cards(page)[1].querySelector('.md'), null);
  assert.equal(cards(page)[1].querySelector('pre').textContent, 'title: Deployed\nmessage: All **good** <i>x</i>');
  assert.deepEqual(previewOf('notify', '{"title":"T","message":"cut **o'), { text: 'cut **o', prose: true });
  assert.deepEqual(previewOf('notify', '{"content":"**x**"}'), { text: '**x**', prose: true });
});

test('typing an answer survives everything around it', async () => {
  const page = await open();
  await page.receive(question('q'));
  await page.click(option(page, 'q', 'q1', 1));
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
  await new Promise((done) => setTimeout(done, 5));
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
  await page.click(option(page, 'q', 'q1', 1));
  assert.deepEqual(answers(page), [{ type: 'question_answer', sessionId: 's1', requestId: 'q', answers: { q1: 'Blue' } }]);
  assert.match(cards(page)[0].textContent, /Which color\?.*Blue.*Sending…/);
  assert.equal(cards(page)[0].querySelector('button, input'), null);
  assert.equal(line(page), null);

  page = await open();
  await page.receive(question('q', [naming]));
  field(page, 'q', 'q2').focus();
  assert.equal(await page.key('Enter'), true);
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
  await page.click(option(page, 'q', 'q1', 1));
  assert.deepEqual([answers(page).length, send().disabled], [0, true]);
  page.type(field(page, 'q', 'q2'), ' Probe ');
  assert.equal(send().disabled, false);
  page.type(field(page, 'q', 'q1'), 'Teal');
  assert.deepEqual(pressed(page), [], 'what is typed wins');
  await page.click(option(page, 'q', 'q1', 0));
  assert.deepEqual([field(page, 'q', 'q1').value, pressed(page)], ['', ['Red']], 'a press clears what was typed');
  page.type(field(page, 'q', 'q1'), 'Teal');
  page.type(field(page, 'q', 'q1'), ' ');
  assert.equal(send().disabled, true, 'the earlier press is gone too');
  page.type(field(page, 'q', 'q1'), 'Teal');
  await page.click(send());
  assert.deepEqual(answers(page), [{ type: 'question_answer', sessionId: 's1', requestId: 'q', answers: { q1: 'Teal', q2: 'Probe' } }]);
});

test('Enter after an answer does not allow a request', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(question('q', [naming]));
  await page.receive(ask('r1'));
  wait(REST);
  page.type(field(page, 'q', 'q2'), 'Probe');
  await page.key('Enter');
  await page.key('Enter');
  assert.deepEqual(answers(page).map((m: any) => m.type), ['question_answer']);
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

test('a refused answer opens the question again with the reason', async (tc) => {
  const wait = clock(tc);
  const page = await open();
  await page.receive(question('q'));
  await page.click(option(page, 'q', 'q1', 1));
  page.type(field(page, 'q', 'q2'), 'Probe');
  await page.click('.ask-send');
  await page.receive({ type: 'question_rejected', sessionId: 's1', requestId: 'q', reason: 'the session is <busy>' });
  assert.match(cards(page)[0].textContent, /the session is <busy>/);
  assert.equal(page.text('#boxError'), 'Answer not delivered: the session is <busy>');
  assert.deepEqual([page.state.notifications[0].title, page.state.notifications[0].message], ['Answer not delivered', 'the session is <busy>']);
  assert.equal(field(page, 'q', 'q2').value, 'Probe');
  assert.equal(pressed(page).length, 1);
  wait(REST);
  await page.click('.ask-send');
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
  await page.receive(question('q'));
  await page.receive(question('q'));
  await page.receive(question('one', [naming]));
  const notes = () => page.state.notifications.map((n: any) => [n.sessionId, n.title, n.message, n.level]);
  assert.deepEqual(notes(), [['s1', 'Question', 'What name?', 'warning'], ['s1', 'Question', 'Which color? (+1 more)', 'warning']]);
  const pending = [question('q'), question('n1', undefined, { sessionId: 's2' }), question('n2', [naming])].map((q) => ({ ...listed(q), sending: false }));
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
  await page.click(cards(page)[1].querySelector('.choice'));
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
