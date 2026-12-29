import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDashboard, session } from './helpers/dashboard.js';
// @ts-expect-error plain browser module without types
import { addMessage, settleMessagesScroll } from '../src/dashboard/js/conversation.js';
// @ts-expect-error plain browser module without types
import { saveName } from '../src/dashboard/js/sessions.js';
// @ts-expect-error plain browser module without types
import { openView, setRail } from '../src/dashboard/js/views.js';

const META = 'claude-alarm-session-meta';
const MESSAGES = 'claude-alarm-messages';

const two = () => [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })];
const reply = (content: string, over: object = {}) => ({ type: 'reply_from_session', sessionId: 's1', content, timestamp: Date.now(), ...over });
const question = (over: object = {}) => ({
  type: 'question', sessionId: 's1', requestId: 'q1', timestamp: Date.now(),
  questions: [{ id: 'q', question: 'Which one?', options: null, allowOther: true }], ...over,
});
const updated = (over: object) => ({ type: 'session_updated', session: session(over) });
const entries = (page: any): any[] => [...page.document.querySelectorAll('#messagesList > .ent')];
const talk = (page: any) => page.text('#messagesList');
const stored = (page: any, key: string) => JSON.parse(page.window.localStorage.getItem(key) ?? '{}');
const dblclick = (page: any, target: string) => page.$(target).dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done)); };

test('a reply that is not on screen counts as unread', async () => {
  const page = await openDashboard({ width: 390, sessions: [session()] });
  await page.click('[data-id="s1"]');
  await page.click('#back');
  await page.receive({ type: 'reply_from_session', sessionId: 's1', content: 'done', timestamp: Date.now() });
  assert.equal(page.state.unread.s1, 1);
  await page.click('[data-id="s1"]');
  assert.equal(page.state.unread.s1, 0);
});

test('a reply that comes while Settings is open counts as unread until the conversation is back', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  openView('settings');
  await page.receive(reply('done'));
  await page.receive(question());
  assert.equal(page.state.unread.s1, 2, 'a question counts like a reply');
  assert.equal(page.$('[data-id="s1"] .row-unread').textContent, '2');
  await page.click('#settingsView [data-close]');
  assert.equal(page.state.unread.s1, 0);
  assert.equal(page.$('[data-id="s1"] .row-unread').hidden, true);
  await page.receive(reply('on screen'));
  assert.equal(page.state.unread.s1, 0);
  await page.receive(reply('elsewhere', { sessionId: 's2' }));
  assert.deepEqual(page.state.unread, { s1: 0, s2: 1 });
  assert.equal(page.$('[data-id="s2"]').classList.contains('has-unread'), true);
  await page.click('[data-id="s2"]');
  assert.equal(page.$('[data-id="s2"]').classList.contains('has-unread'), false);
  assert.equal(page.$('[data-id="s2"] .row-unread').hidden, true);
});

test('the opened right column hides the conversation it covers', async () => {
  const page = await openDashboard({ width: 1024, sessions: two() });
  await page.click('[data-id="s1"]');
  setRail(true);
  await page.receive(reply('done'));
  assert.equal(page.state.unread.s1, 1);
  await page.click('#railClose');
  assert.equal(page.state.unread.s1, 0);
});

test('without a chosen session the middle says to pick one', async () => {
  const page = await openDashboard({ language: 'en', sessions: two() });
  assert.equal(talk(page), 'Pick a session from the list');
  assert.equal(page.$('#chatTitle').hidden, true);
  await page.click('[data-id="s1"]');
  assert.equal(talk(page), 'No messages yet');
  assert.equal(page.text('#chatTitle'), 'one');
  await page.receive({ type: 'session_disconnected', sessionId: 's1' });
  assert.equal(talk(page), 'Pick a session from the list');
  assert.equal(page.$('#chatTitle').hidden, true);
  assert.equal(page.text('#chatSub'), '');
});

test('a session forgotten after a minute leaves the middle too', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ language: 'en', sessions: [session({ name: 'app' })] });
  await page.click('[data-id="s1"]');
  await page.receive(reply('done'));
  const [entry] = entries(page);
  await page.receive({ type: 'sessions_list', sessions: [] });
  tc.mock.timers.tick(59_999);
  assert.equal(page.text('#chatTitle'), 'app', 'a restarted hub does not know the session yet');
  same(entries(page)[0], entry);
  tc.mock.timers.tick(1);
  assert.equal(talk(page), 'Pick a session from the list');
  assert.equal(page.$('#msgInput').disabled, true);
});

test('the head tells the kind, the whole path and since when it is connected', async () => {
  const now = new Date();
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 5).getTime();
  const page = await openDashboard({ language: 'ko', sessions: [
    session({ id: 's1', name: 'app', cwd: 'C:\\work\\app', connectedAt: at }),
    session({ id: 's2', name: 'thread', agentKind: 'codex', cwd: undefined, connectedAt: at }),
  ] });
  await page.click('[data-id="s1"]');
  assert.equal(page.text('#chatSub'), 'Claude · C:\\work\\app · 09:05 연결');
  await page.click('[data-id="s2"]');
  assert.equal(page.text('#chatSub'), 'Codex · 09:05 연결');
  await page.receive({ type: 'language', setting: 'en' });
  assert.equal(page.text('#chatSub'), 'Codex · connected 09:05');
  await page.receive(updated({ id: 's2', name: 'thread', displayName: 'Fix the bug', agentKind: 'codex', cwd: undefined, connectedAt: at }));
  assert.equal(page.text('#chatTitle'), 'Fix the bug');
});

test('my text stays as written and a reply is markdown', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session({ name: 'app' })] });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', '**not bold**\n  indented');
  await page.key('Enter');
  await page.receive(reply('**bold**\n\n| a | b |\n|---|---|\n| 1 | 2 |'));
  const [mine, theirs] = entries(page);
  assert.equal(mine.querySelector('.me').textContent, '**not bold**\n  indented');
  assert.equal(mine.querySelector('.sr').textContent, 'You');
  assert.equal(theirs.querySelector('.md strong').textContent, 'bold');
  assert.equal(theirs.querySelector('.md .tbl > table td').textContent, '1');
  assert.deepEqual([...theirs.querySelector('.who').children].map((n: any) => n.textContent), ['app', 'Claude']);
});

test('a message with markup is text', async () => {
  const evil = '<img src=x onerror=alert(1)>"\'$&{n}';
  const page = await openDashboard({ sessions: [session({ name: evil, cwd: evil })] });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', evil);
  await page.key('Enter');
  await page.receive(reply(evil));
  const [mine, theirs] = entries(page);
  assert.equal(mine.querySelector('.me').textContent, evil);
  assert.equal(theirs.querySelector('.md').textContent, evil);
  assert.equal(theirs.querySelector('.who b').textContent, evil);
  assert.equal(page.text('#chatTitle'), evil);
  assert.ok(page.text('#chatSub').includes(evil));
  assert.equal(page.document.querySelectorAll('#chatView img:not(#attachedImage)').length, 0);
});

test('an earlier message keeps its node when a new one comes', async () => {
  const page = await openDashboard({ language: 'en', sessions: two() });
  await page.click('[data-id="s1"]');
  await page.receive(reply('first'));
  page.type('#msgInput', 'second');
  await page.key('Enter');
  const before = entries(page).slice(0, 2);
  await page.receive(updated({ id: 's1', name: 'one', status: 'working', contextTokens: 9000 }));
  await page.receive(reply('third'));
  await page.receive(reply('elsewhere', { sessionId: 's2' }));
  assert.deepEqual(entries(page).map((e) => e.querySelector('.md, .me').textContent), ['first', 'second', 'third']);
  before.forEach((entry, i) => same(entries(page)[i], entry));
});

test('the time is a clock today and a date before that, without drawing the message again', async (tc) => {
  tc.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date(2026, 11, 23, 23, 59, 50).getTime() });
  const page = await openDashboard({ language: 'ko', sessions: [session()] });
  await page.click('[data-id="s1"]');
  await page.receive(reply('old', { timestamp: new Date(2026, 11, 22, 10, 0).getTime() }));
  await page.receive(reply('new', { timestamp: new Date(2026, 11, 23, 14, 41).getTime() }));
  const times = () => entries(page).map((e) => e.querySelector('time').textContent);
  assert.deepEqual(times(), ['12/22', '14:41']);
  assert.match(entries(page)[1].querySelector('time').title, /2026/);
  const [, today] = entries(page);
  tc.mock.timers.tick(30_000);
  await page.receive(reply('next day', { timestamp: Date.now() }));
  assert.deepEqual(times(), ['12/22', '12/23', '00:00']);
  same(entries(page)[1], today);
});

test('the dots stay until the session answers or the message is refused', async () => {
  const page = await openDashboard({ language: 'ko', sessions: two() });
  const dots = () => page.$('#messagesList .dots');
  await page.click('[data-id="s1"]');
  const say = async () => { page.type('#msgInput', 'hi'); await page.key('Enter'); };
  await say();
  assert.equal(dots().getAttribute('aria-label'), '답을 기다리는 중');
  same(page.$('#messagesList').lastElementChild.contains(dots()), true);
  await page.click('[data-id="s2"]');
  same(dots(), null);
  await page.click('[data-id="s1"]');
  assert.ok(dots());
  await page.receive(reply('done'));
  same(dots(), null);
  await say();
  await page.receive(question());
  same(dots(), null);
  assert.equal(entries(page).length, 3, 'an open question is no message');
  await say();
  await page.receive({ type: 'message_rejected', sessionId: 's1', reason: 'the session is not connected' });
  same(dots(), null);
});

test('messages are kept for the next visit, a picture by its name', async () => {
  const saved = { s1: [
    { from: 'dashboard', content: '', imageData: null, imageName: '[image] shot.png', time: 1 },
    { from: 'session', content: 'seen', time: 2 },
  ] };
  const page = await openDashboard({ language: 'ko', sessions: [session()], storage: { [MESSAGES]: saved } });
  await page.click('[data-id="s1"]');
  assert.equal(entries(page)[0].querySelector('.me').textContent, '[그림] shot.png');
  addMessage('s1', { from: 'dashboard', content: 'look', imageData: 'data:image/png;base64,AAAA', imageName: 'new.png', time: 3 });
  const picture = entries(page)[2].querySelector('.me img');
  assert.deepEqual([picture.getAttribute('src'), picture.alt], ['data:image/png;base64,AAAA', 'new.png']);
  assert.match(entries(page)[2].querySelector('.me').textContent, /^look/);
  assert.deepEqual(stored(page, MESSAGES).s1.map((m: any) => [m.content, m.imageData ?? null, m.imageName ?? null]),
    [['', null, '[image] shot.png'], ['seen', null, null], ['look', null, '[image] new.png']]);
});

// happy-dom has no layout, so the numbers of the scroller are set by hand.
function size(el: any, { top = el.scrollTop, height, view }: { top?: number; height: number; view: number }) {
  for (const [name, value] of Object.entries({ scrollTop: top, scrollHeight: height, clientHeight: view })) {
    Object.defineProperty(el, name, { value, configurable: true, writable: true });
  }
}
const scrollTo = (page: any, el: any, top: number) => { el.scrollTop = top; el.dispatchEvent(new page.window.Event('scroll')); };

test('a newly opened session goes to its last message even far from the bottom', async () => {
  const page = await openDashboard({ sessions: two() });
  const stream = page.$('#stream');
  size(stream, { height: 5000, view: 600 });
  await page.click('[data-id="s1"]');
  scrollTo(page, stream, 300);
  await page.click('[data-id="s2"]');
  assert.equal(stream.scrollTop, 5000);
  assert.equal(page.state.scrollToEnd, false);
  assert.equal(page.state.scrollPinned, true);
});

test('a hidden conversation keeps the request until it is shown', async () => {
  const page = await openDashboard({ sessions: two() });
  const stream = page.$('#stream');
  size(stream, { top: 0, height: 0, view: 0 });
  await page.click('[data-id="s1"]');
  assert.equal(page.state.scrollToEnd, true);
  size(stream, { height: 5000, view: 600 });
  openView('settings');
  await page.click('#settingsView [data-close]');
  assert.equal(stream.scrollTop, 5000);
  assert.equal(page.state.scrollToEnd, false);
});

// A scroller as a browser has it: every message is 800 px high, more than the distance that still counts as the bottom,
// and a hidden one has no size but keeps its place.
function layout(page: any) {
  const stream = page.$('#stream');
  const shown = (value: number) => (page.$('#chatView').hidden ? 0 : value);
  const height = () => 800 * entries(page).length;
  let top = 0;
  Object.defineProperties(stream, {
    clientHeight: { get: () => shown(600), configurable: true },
    scrollHeight: { get: () => shown(height()), configurable: true },
    scrollTop: {
      get: () => shown(top),
      set: (value) => { if (shown(1)) top = Math.max(0, Math.min(value, height() - stream.clientHeight)); },
      configurable: true,
    },
  });
  return stream;
}
async function readFrom(page: any, away: number) {
  const stream = layout(page);
  await page.click('[data-id="s1"]');
  for (let i = 0; i < 5; i++) await page.receive(reply('earlier'));
  scrollTo(page, stream, stream.scrollHeight - 600 - away);
  return stream;
}

test('a new message is followed only near the bottom', async () => {
  for (const [away, follows] of [[2000, false], [150, false], [149, true], [0, true]] as const) {
    const page = await openDashboard({ sessions: two() });
    const stream = await readFrom(page, away);
    const top = stream.scrollTop;
    await page.receive(reply('tall'));
    assert.equal(stream.scrollTop, follows ? stream.scrollHeight - 600 : top, `${away} px above the bottom`);
    assert.equal(page.$('#toBottom').hidden, follows);
  }
  const page = await openDashboard({ sessions: two() });
  const stream = await readFrom(page, 100);
  const top = stream.scrollTop;
  await page.receive(updated({ id: 's1', name: 'one', status: 'working' }));
  assert.equal(stream.scrollTop, top, 'nothing new to follow');
  stream.scrollTop = 500;
  await page.receive(reply('tall'));
  assert.equal(stream.scrollTop, 500, 'the browser tells of a scroll only with its next frame');
});

test('a message that comes while the conversation is hidden does not lose the place', async () => {
  const page = await openDashboard({ sessions: two() });
  const stream = await readFrom(page, 1000);
  const top = stream.scrollTop;
  openView('settings');
  await page.receive(reply('tall'));
  await page.click('#settingsView [data-close]');
  assert.equal(stream.scrollTop, top);
  assert.equal(page.$('#toBottom').hidden, false);
});

test('a tall reply that comes while the conversation is hidden is followed when it is back', async () => {
  const page = await openDashboard({ sessions: two() });
  const stream = await readFrom(page, 100);
  openView('settings');
  await page.receive(reply('tall'));
  await page.receive(reply('taller'));
  assert.equal(stream.scrollTop, 0, 'nothing to scroll yet');
  await page.click('#settingsView [data-close]');
  assert.equal(stream.scrollTop, 7 * 800 - 600);
  assert.equal(page.$('#toBottom').hidden, true);
});

test('the latest message stays in sight when the scroller changes its size', async () => {
  for (const [away, follows] of [[2000, false], [0, true]] as const) {
    const page = await openDashboard({ sessions: two() });
    const stream = await readFrom(page, away);
    const top = stream.scrollTop;
    // The line about a lost connection and the growing message box take their height from the scroller.
    Object.defineProperty(stream, 'clientHeight', { value: 500, configurable: true });
    page.resized('#stream');
    assert.equal(stream.scrollTop > top, follows, `${away} px above the bottom`);
    assert.equal(page.$('#toBottom').hidden, follows);
  }
});

test('an image that loads later keeps a pinned conversation at the bottom', async () => {
  const page = await openDashboard({ sessions: two() });
  const stream = page.$('#stream');
  size(stream, { height: 5000, view: 600 });
  await page.click('[data-id="s1"]');
  scrollTo(page, stream, 4400);
  addMessage('s1', { from: 'dashboard', content: '', imageData: 'data:image/png;base64,AAAA', imageName: 'a.png', time: 1 });
  const load = () => page.$('#messagesList img').dispatchEvent(new page.window.Event('load'));
  size(stream, { height: 5400, view: 600 });
  load();
  assert.equal(stream.scrollTop, 5400);
  scrollTo(page, stream, 2000);
  size(stream, { height: 5800, view: 600 });
  load();
  assert.equal(stream.scrollTop, 2000, 'the reader has scrolled up');
});

test('the button to the latest message shows when it is out of sight', async () => {
  const page = await openDashboard({ language: 'ko', sessions: two() });
  const stream = page.$('#stream');
  const button = page.$('#toBottom');
  await page.click('[data-id="s1"]');
  assert.equal(button.hidden, true);
  assert.equal(button.title, '맨 아래로');
  size(stream, { height: 5000, view: 600 });
  scrollTo(page, stream, 4300);
  assert.equal(button.hidden, true);
  scrollTo(page, stream, 4299);
  assert.equal(button.hidden, false);
  const calls: object[] = [];
  stream.scrollTo = (to: object) => calls.push(to);
  await page.click(button);
  assert.deepEqual(calls, [{ top: 5000, behavior: 'smooth' }]);
  size(stream, { top: 0, height: 400, view: 600 });
  await page.click('[data-id="s2"]');
  assert.equal(button.hidden, true, 'a short conversation has nothing below');
});

test('the scroller is left alone while it is hidden', () => {
  const el: any = { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
  settleMessagesScroll(el);
  assert.equal(el.scrollTop, 0);
});

test('the name above the conversation can be changed at every width', async () => {
  for (const width of [1440, 390]) {
    const page = await openDashboard({ language: 'ko', width, sessions: two() });
    await page.click('[data-id="s1"]');
    await page.receive(reply('done'));
    assert.equal(page.$('#chatTitle').title, '두 번 눌러 이름 바꾸기');
    dblclick(page, '#chatTitle');
    const input = page.$('#titleInput');
    same(page.document.activeElement, input);
    assert.equal(input.value, 'one');
    assert.equal(input.getAttribute('aria-label'), '세션 이름');
    assert.deepEqual([page.$('#titleEdit').hidden, page.$('#chatTitle').hidden], [false, true]);
    page.type(input, '  mine ');
    assert.equal(await page.key('Enter'), true);
    assert.deepEqual([page.$('#titleEdit').hidden, page.$('#chatTitle').hidden], [true, false]);
    assert.equal(page.text('#chatTitle'), 'mine');
    assert.equal(page.text('.who b'), 'mine');
    assert.equal(page.$('[data-id="s1"] .row-name').textContent, 'mine');
    assert.match(page.$('#msgInput').placeholder, /^mine에/);
    assert.deepEqual(stored(page, META).names, { s1: 'mine' });
    dblclick(page, '#chatTitle');
    page.type(input, 'other');
    await page.key('Escape');
    assert.equal(page.text('#chatTitle'), 'mine');
    dblclick(page, '#chatTitle');
    page.type(input, 'left');
    input.blur();
    assert.equal(page.text('#chatTitle'), 'left', 'leaving the field saves a good name');
  }
});

test('a name that cannot be used stays above the conversation with the reason', async () => {
  const page = await openDashboard({ language: 'en', sessions: two() });
  await page.click('[data-id="s1"]');
  dblclick(page, '#chatTitle');
  for (const [name, reason] of [['a@b', "A name can't contain [ ] or @"], ['TWO', 'Another session already uses this name']]) {
    page.type('#titleInput', name);
    assert.equal(page.text('#titleError'), '', 'typing clears the last reason');
    await page.key('Enter');
    assert.equal(page.text('#titleError'), reason);
    assert.equal(page.$('#titleInput').getAttribute('aria-invalid'), 'true');
  }
  page.$('#titleInput').blur();
  assert.equal(page.text('#chatTitle'), 'one', 'leaving the field drops it');
  dblclick(page, '#chatTitle');
  assert.equal(page.text('#titleError'), '');
  assert.equal(page.$('#titleInput').hasAttribute('aria-invalid'), false);
  page.type('#titleInput', '한');
  await page.key('Enter', { isComposing: true });
  assert.equal(page.$('#titleEdit').hidden, false, 'that Enter belongs to the text being composed');
});

test('changing the name above the conversation goes on while everything else changes', async () => {
  const page = await openDashboard({ language: 'en', sessions: two() });
  await page.click('[data-id="s1"]');
  dblclick(page, '#chatTitle');
  const input = page.$('#titleInput');
  page.type(input, 'half a na');
  input.setSelectionRange(4, 4);
  await page.receive(updated({ id: 's1', name: 'one', displayName: 'New title', status: 'working' }));
  await page.receive(reply('done'));
  await page.receive({ type: 'language', setting: 'ko' });
  await page.receive({ type: 'sessions_list', sessions: [] });
  same(page.document.activeElement, input);
  assert.deepEqual([input.value, input.selectionStart, page.$('#titleEdit').hidden], ['half a na', 4, false]);
  await page.key('Enter');
  assert.equal(page.text('#chatTitle'), 'half a na', 'saved for the session that is away for a moment');
  dblclick(page, '#chatTitle');
  await page.receive({ type: 'session_disconnected', sessionId: 's1' });
  assert.equal(page.$('#titleEdit').hidden, true);
});

test('a name is checked and saved in one place', async () => {
  const page = await openDashboard({ sessions: [
    session({ id: 'a', name: 'ebill-service-kg' }), session({ id: 'b', name: 'kg_ebill_front' }),
  ], storage: { [META]: { names: { b: 'front' }, order: [] } } });
  assert.equal(saveName('a', 'kg_ebill_front'), 'row.takenName');
  assert.equal(saveName('a', 'FRONT'), 'row.takenName');
  assert.equal(saveName('a', 'a[b]'), 'row.badName');
  assert.equal(saveName('a', 'me@x'), 'row.badName');
  assert.deepEqual(stored(page, META).names, { b: 'front' });
  assert.equal(saveName('a', ' backend '), null);
  assert.equal(saveName('b', 'front'), null);
  assert.deepEqual(stored(page, META).names, { a: 'backend', b: 'front' });
  assert.equal(saveName('b', 'kg_ebill_front'), null);
  assert.equal(saveName('a', ''), null);
  assert.deepEqual(stored(page, META).names, {});
});

const control = (state: object = {}, over: object = {}) => session({ name: 'app', control: { busy: false, ...state }, ...over });
const commands = (page: any) => page.sent.filter((m: any) => m.type === 'session_command');
const press = (page: any, command: string) => page.click(`#commands [data-command="${command}"]`);
const label = (page: any, command: string) => page.text(`#commands [data-command="${command}"]`);

test('a session without control has no command buttons', async () => {
  const page = await openDashboard({ sessions: [session(), control({}, { id: 's2' })] });
  assert.equal(page.$('#commands').hidden, true);
  await page.click('[data-id="s1"]');
  assert.equal(page.$('#commands').hidden, true);
  await page.click('[data-id="s2"]');
  assert.equal(page.$('#commands').hidden, false);
});

test('the command buttons are off while the session responds and marked when advised', async () => {
  const page = await openDashboard({ language: 'en', sessions: [control({ busy: true })] });
  await page.click('[data-id="s1"]');
  const buttons = () => [...page.$('#commands').children] as any[];
  assert.deepEqual(buttons().map((b) => [b.textContent, b.disabled, b.title]),
    [['/compact', true, 'The session is responding'], ['/clear', true, 'The session is responding']]);
  await press(page, 'compact');
  assert.equal(commands(page).length, 0);
  await page.receive({ type: 'session_updated', session: control({ advice: 'compact' }) });
  assert.deepEqual(buttons().map((b) => [b.disabled, b.classList.contains('advised'), b.title]),
    [[false, true, 'Advisor suggests /compact'], [false, false, 'Run /clear in this session']]);
});

test('compact sends one command and blocks a second press until the result', async () => {
  const page = await openDashboard({ language: 'en', sessions: [control()] });
  await page.click('[data-id="s1"]');
  await press(page, 'compact');
  await press(page, 'compact');
  assert.equal(commands(page).length, 1);
  const [{ sessionId, kind, requestId }] = commands(page);
  assert.deepEqual([sessionId, kind], ['s1', 'compact']);
  assert.match(requestId, /^[a-z0-9]+$/);
  assert.equal(label(page, 'compact'), 'Running…');
  assert.equal([...page.$('#commands').children].every((b: any) => b.disabled), true);
  await page.receive({ type: 'session_command_result', sessionId: 's1', requestId: 'other', ok: true });
  assert.equal(label(page, 'compact'), 'Running…');
  await page.receive({ type: 'session_command_result', sessionId: 's1', requestId, ok: true });
  assert.equal(label(page, 'compact'), '/compact');
  const [note] = page.state.notifications;
  assert.deepEqual([note.sessionId, note.title, note.message, note.level], ['s1', '/compact done', '/compact ran in the session', 'success']);
});

test('clear needs a second press after the arming pause', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const page = await openDashboard({ language: 'en', sessions: [control(), control({}, { id: 's2' })] });
  await page.click('[data-id="s1"]');
  const clear = page.$('#commands [data-command="clear"]');
  await press(page, 'clear');
  assert.equal(label(page, 'clear'), 'Clear?');
  assert.equal(clear.classList.contains('armed'), true);
  await page.click('[data-id="s2"]');
  assert.equal(label(page, 'clear'), '/clear', 'only the session it was pressed for');
  await page.click('[data-id="s1"]');
  tc.mock.timers.tick(399);
  await press(page, 'clear');
  assert.equal(commands(page).length, 0);
  tc.mock.timers.tick(1);
  same(page.$('#commands [data-command="clear"]'), clear, 'the button that is pressed twice stays');
  await press(page, 'clear');
  assert.deepEqual(commands(page).map((m: any) => m.kind), ['clear']);
  await page.receive({ type: 'session_command_result', sessionId: 's1', requestId: commands(page)[0].requestId, ok: true });
  await press(page, 'clear');
  tc.mock.timers.tick(2999);
  assert.equal(label(page, 'clear'), 'Clear?');
  tc.mock.timers.tick(1);
  assert.equal(label(page, 'clear'), '/clear', 'nobody confirmed for 3 seconds');
});

test('a failed result and a silent hub both say why', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ language: 'en', sessions: [control()] });
  await page.click('[data-id="s1"]');
  await press(page, 'compact');
  await page.receive({ type: 'session_command_result', sessionId: 's1', requestId: commands(page)[0].requestId, ok: false, reason: 'the session is busy' });
  assert.equal(page.text('#boxError'), '/compact not run: the session is busy');
  await press(page, 'compact');
  await page.receive({ type: 'session_command_result', sessionId: 's1', requestId: commands(page)[1].requestId, ok: false });
  assert.equal(page.text('#boxError'), '/compact not run: unknown reason');
  await press(page, 'compact');
  tc.mock.timers.tick(39_999);
  assert.equal(label(page, 'compact'), 'Running…');
  tc.mock.timers.tick(1);
  assert.equal(label(page, 'compact'), '/compact');
  assert.equal(page.text('#boxError'), '/compact not run: no answer from the hub');
  assert.deepEqual(page.state.notifications.map((n: any) => [n.title, n.message, n.level]), [
    ['/compact not run', 'no answer from the hub', 'warning'],
    ['/compact not run', 'unknown reason', 'warning'],
    ['/compact not run', 'the session is busy', 'warning'],
  ]);
});

test('no command leaves while the hub is gone', async () => {
  const page = await openDashboard({ sessions: [control()] });
  await page.click('[data-id="s1"]');
  await page.drop();
  assert.equal([...page.$('#commands').children].every((b: any) => b.disabled), true);
  await press(page, 'compact');
  await settle();
  assert.deepEqual([commands(page).length, page.state.controlPending], [0, {}]);
  await page.reconnect();
  assert.equal(page.$('#commands').children[0].disabled, false);
});
