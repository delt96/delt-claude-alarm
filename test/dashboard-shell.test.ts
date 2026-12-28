import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Window } from 'happy-dom';
import { openDashboard, session } from './helpers/dashboard.js';
import { openChanged } from './helpers/editor.js';
// @ts-expect-error plain browser module without types
import { keyed, refreshTimes, setText } from '../src/dashboard/js/dom.js';
// @ts-expect-error plain browser module without types
import { setLanguageSetting } from '../src/dashboard/js/i18n.js';
// @ts-expect-error plain browser module without types
import { refresh, refreshAll, register } from '../src/dashboard/js/render.js';
// @ts-expect-error plain browser module without types
import { on, send } from '../src/dashboard/js/socket.js';
// @ts-expect-error plain browser module without types
import { closeView, conversationVisible, onView, openView, setRail, showConversation } from '../src/dashboard/js/views.js';

const DASHBOARD = new URL('../src/dashboard/', import.meta.url);
const read = (name: string) => fs.readFileSync(new URL(name, DASHBOARD), 'utf8');
const VIEWS = ['chat', 'new', 'routines', 'settings'];
const shown = (page: any) => VIEWS.filter((name) => !page.$(`#${name}View`).hidden);
const resize = (page: any, width: number) => page.window.happyDOM.setViewport({ width });

test('a button that cannot be pressed does not answer to the mouse', () => {
  const sheets = fs.readdirSync(new URL('css/', DASHBOARD)).map((name) => read(`css/${name}`));
  const guard = ':where(:not(:disabled, [aria-disabled="true"] *))';
  const pressable = sheets.flatMap((css) => css.split('\n')).filter((row) => row.includes('{'))
    .flatMap((row) => row.slice(0, row.indexOf('{')).replaceAll(guard, ':not(:disabled)').split(','))
    .filter((selector) => /\.(btn|icon|txt|choice)\b\S*:(hover|active)/.test(selector));
  assert.ok(pressable.length >= 9, `the rules are found: ${pressable}`);
  for (const selector of pressable) assert.ok(selector.includes(':not(:disabled)'), selector);
});

test('the kinds of a new step open downwards, clear of the bar that stays on top', () => {
  const kinds = read('css/edit.css').split('\n').filter((row) => row.trim().startsWith('.kinds {'));
  assert.match(kinds[0], /position: absolute; top: 0;/);
  assert.ok(kinds.every((row) => !/translate: 0 -/.test(row)));
});

const box: any = new Window().document.createElement('div');

test('the logo is the connection light', async () => {
  const page = await openDashboard({ language: 'ko' });
  assert.equal(page.$('#logo').dataset.on, 'true');
  assert.equal(page.$('#lost').hidden, true);
  await page.drop();
  assert.equal(page.$('#logo').dataset.on, 'false');
  assert.equal(page.text('#lost'), '연결 끊김');
  assert.equal(page.$('#lost').hidden, false);
  await page.reconnect();
  assert.equal(page.$('#logo').dataset.on, 'true');
  assert.equal(page.$('#lost').hidden, true);
});

test('the connection is also told to a screen reader', async () => {
  const page = await openDashboard({ language: 'ko' });
  const status = () => page.text('#logo [role="status"], #logo[role="status"]');
  assert.equal(status(), '허브에 연결됨');
  await page.drop();
  assert.equal(status(), '연결 끊김');
  assert.equal(page.$('#lost').getAttribute('aria-hidden'), 'true');
});

test('a phone that shows the conversation tells it there, and only there', async () => {
  const page = await openDashboard({ language: 'ko', width: 390, sessions: [session()] });
  const line = page.$('#lostLine').parentElement;
  const live = () => line.getAttribute('role') === 'status' && line.getAttribute('aria-live') === 'polite';
  assert.equal(line.hidden, false, 'a region that is there before it speaks');
  await page.click('[data-id="s1"]');
  assert.equal(live(), true);
  assert.equal(page.$('#lostLine').hidden, true);
  await page.drop();
  assert.equal(page.$('#lostLine').hidden, false);
  assert.match(page.text(line), /^연결이 끊겨/);
  resize(page, 721);
  assert.equal(live(), false, 'the list is beside it and has its own');
  resize(page, 720);
  assert.equal(live(), true);
});

test('the first second without a connection says nothing yet', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ replies: { '/ws/dashboard': () => ({ status: 503 }) } });
  assert.equal(page.$('#logo').dataset.on, 'false');
  assert.equal(page.$('#lost').hidden, true);
  tc.mock.timers.tick(999);
  assert.equal(page.$('#lost').hidden, true);
  tc.mock.timers.tick(1);
  assert.equal(page.$('#lost').hidden, false);
  assert.equal(page.text('#lost'), 'Disconnected');
});

test('the second without a connection is counted again after a login', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  for (const wait of [500, 5000]) {
    let allowed = false;
    const page = await openDashboard({
      replies: {
        '/api/status': () => ({ status: allowed ? 200 : 401 }),
        '/api/login': () => { allowed = true; return {}; },
        '/ws/dashboard': () => ({ status: 503 }),
      },
    });
    tc.mock.timers.tick(wait);
    page.type('#tokenInput', 'right');
    await page.click('#loginButton');
    const told = () => [!page.$('#lost').hidden, !page.$('#lostLine').hidden, page.text('#logoStatus')];
    assert.equal(page.$('#app').hidden, false);
    assert.deepEqual(told(), [false, false, ''], `${wait} ms on the login screen`);
    tc.mock.timers.tick(999);
    assert.deepEqual(told(), [false, false, ''], `${wait} ms on the login screen, 999 ms later`);
    tc.mock.timers.tick(1);
    assert.deepEqual(told(), [true, true, 'Disconnected']);
  }
});

test('a hub that never answers the first request is told after the first second', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ replies: { '/api/status': () => new Promise(() => {}) as any } });
  assert.equal(page.$('#lost').hidden, true);
  tc.mock.timers.tick(1000);
  assert.equal(page.$('#lost').hidden, false);
});

test('a connection lost within the first second is told at once', async () => {
  const page = await openDashboard();
  await page.drop();
  assert.equal(page.$('#lost').hidden, false);
  assert.equal(page.$('#lostLine').hidden, false);
  await page.reconnect();
  assert.equal(page.$('#lostLine').hidden, true);
});

test('keyed keeps the nodes that did not change', () => {
  const draw = (items: [string, string][]) => keyed(box, items, { key: (i: any) => i[0], html: (i: any) => '<p>' + i[1] + '</p>' });
  draw([['a', '1'], ['b', '2']]);
  const [a, b] = box.children;
  draw([['c', '0'], ['a', '1'], ['b', '3']]);
  assert.equal(box.children[1], a);
  assert.notEqual(box.children[2], b);
  assert.deepEqual([...box.children].map((n: any) => n.textContent), ['0', '1', '3']);
});

test('keyed leaves a busy child alone and replaces it once it is free', () => {
  let busy = true;
  const draw = (text: string) => keyed(box, [text], { key: () => 'one', html: (s: string) => `<p>${s}</p>`, busy: () => busy });
  draw('old');
  const child = box.firstElementChild;
  draw('new');
  assert.equal(box.firstElementChild, child);
  busy = false;
  draw('new');
  assert.equal(box.children.length, 1);
  assert.equal(box.textContent, 'new');
});

test('keyed moves the others around a busy child', async () => {
  const window = new Window();
  const list: any = window.document.createElement('ul');
  let busy = '';
  const draw = (keys: string) => keyed(list, [...keys], {
    key: (k: string) => k, html: (k: string) => `<li>${k}</li>`, busy: (n: any) => n.textContent === busy,
  });
  const removed: string[] = [];
  const watch = new window.MutationObserver((records: any[]) => {
    for (const r of records) removed.push(...[...r.removedNodes].map((n: any) => n.textContent));
  });
  watch.observe(list, { childList: true });
  for (const [from, to] of [['abcd', 'bacd'], ['abcd', 'bcda'], ['abcd', 'dabc'], ['abcd', 'dcba'], ['abcd', 'xbda']]) {
    for (busy of from) {
      if (!to.includes(busy)) continue;
      draw('');
      draw(from);
      await new Promise((done) => setTimeout(done, 5));
      removed.length = 0;
      draw(to);
      await new Promise((done) => setTimeout(done, 5));
      assert.equal(list.textContent, to);
      assert.equal(removed.includes(busy), false, `${from} to ${to} moved ${busy}`);
    }
  }
  watch.disconnect();
});

test('keyed moves only the child that changed its place', async () => {
  const window = new Window();
  const list: any = window.document.createElement('ul');
  const draw = (keys: string) => keyed(list, [...keys], { key: (k: string) => k, html: (k: string) => `<li>${k}</li>` });
  draw('abcd');
  const nodes = new Map([...list.children].map((n: any) => [n.textContent, n]));
  const touched: string[] = [];
  const watch = new window.MutationObserver((records: any[]) => {
    for (const r of records) touched.push(...[...r.addedNodes].map((n: any) => n.textContent));
  });
  watch.observe(list, { childList: true });
  const movedBy = async (keys: string) => {
    touched.length = 0;
    draw(keys);
    await new Promise((done) => setTimeout(done, 5));
    assert.equal(list.textContent, keys);
    for (const n of list.children) assert.equal(n, nodes.get(n.textContent));
    return touched.join('');
  };
  assert.equal(await movedBy('dabc'), 'd');
  assert.equal(await movedBy('abcd'), 'd');
  assert.equal(await movedBy('bcda'), 'a');
  assert.equal(await movedBy('cda'), '');
  watch.disconnect();
});

test('keyed drops children it did not make and repeated keys', () => {
  const list: any = new Window().document.createElement('div');
  list.innerHTML = '<i>placeholder</i>';
  keyed(list, ['a', 'a'], { key: (k: string) => k, html: (k: string) => `<p>${k}</p>` });
  assert.equal(list.innerHTML, '<p>a</p>');
  keyed(list, [], { key: (k: string) => k, html: () => '<p></p>' });
  assert.equal(list.children.length, 0);
});

test('ages and waits are filled in on new children and refreshed later', () => {
  setLanguageSetting('en');
  const now = Date.now();
  const list: any = new Window().document.createElement('div');
  keyed(list, [0], { key: () => 'one', html: () => `<p data-ago="${now - 120_000}"></p>` });
  assert.equal(list.textContent, '2m ago');
  list.innerHTML = `<i data-ago="${now - 60_000}"></i><b data-wait="${now - 60_000}"></b><u data-wait="undefined">-</u><s data-wait="">-</s>`;
  refreshTimes(list, now + 60_000);
  assert.deepEqual([...list.children].map((n: any) => n.textContent), ['2m ago', '2m', '', '']);
});

test('setText writes only a different text', () => {
  const writes: string[] = [];
  const el = { text: 'a', get textContent() { return this.text; }, set textContent(v: string) { writes.push(v); this.text = v; } };
  setText(el, 'a');
  setText(el, 'b');
  assert.deepEqual(writes, ['b']);
});

test('a language change keeps what is being typed', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  const input = page.$('#msgInput');
  page.type(input, 'half a thought');
  input.setSelectionRange(4, 4);
  assert.equal(page.text('#sendButton'), 'Send');
  await page.receive({ type: 'language', setting: 'ko' });
  assert.equal(page.$('#msgInput'), input);
  assert.equal(input.value, 'half a thought');
  assert.deepEqual([input.selectionStart, input.selectionEnd], [4, 4]);
  assert.equal(page.text('#sendButton'), '보내기');
  assert.equal(page.document.documentElement.lang, 'ko');
});

test('a language change draws everything again and rewrites the times', async () => {
  const page = await openDashboard({ language: 'en' });
  let draws = 0;
  register('counted', () => { draws++; });
  page.$('#rail').insertAdjacentHTML('beforeend', `<time data-ago="${Date.now() - 120_000}"></time>`);
  await page.receive({ type: 'language', setting: 'ko' });
  assert.equal(draws, 1);
  assert.equal(page.text('#rail time'), '2분 전');
});

test('the hub language wins over the browser, except on the login screen', async () => {
  const page = await openDashboard({ language: 'en', browser: 'ko-KR' });
  assert.equal(page.text('#settingsButton'), 'Settings');
  assert.deepEqual(page.sent, [{ type: 'dashboard_language', language: 'en' }]);
  await page.drop();
  page.reply('/api/status', () => ({ status: 401 }));
  await page.reconnect();
  assert.equal(page.$('#loginView').hidden, false);
  assert.equal(page.text('#loginView h1'), '허브 토큰을 넣으세요');
});

test('auto follows the browser and tells the hub', async () => {
  const page = await openDashboard({ browser: 'ko-KR' });
  assert.equal(page.text('#settingsButton'), '설정');
  assert.deepEqual(page.sent, [{ type: 'dashboard_language', language: 'ko' }]);
});

test('a wrong token stays on the login screen', async () => {
  let allowed = false;
  const page = await openDashboard({
    replies: {
      '/api/status': () => ({ status: allowed ? 200 : 401 }),
      'POST /api/login': () => { allowed = page.calls.at(-1)!.body.token === 'right'; return { status: allowed ? 200 : 401 }; },
    },
  });
  assert.equal(page.$('#loginView').hidden, false);
  assert.equal(page.$('#app').hidden, true);
  assert.equal(page.$('#loginError').hidden, true);

  page.type('#tokenInput', '  wrong ');
  await page.click('#loginView button');
  assert.deepEqual(page.calls.at(-1), { method: 'POST', url: '/api/login', body: { token: 'wrong' } });
  assert.equal(page.$('#loginView').hidden, false);
  assert.equal(page.$('#loginError').hidden, false);
  assert.equal(page.text('#loginError'), 'Could not connect. Check the token');
  assert.equal(page.state.connected, false);

  page.type('#tokenInput', 'right');
  await page.click('#loginView button');
  assert.equal(page.$('#loginView').hidden, true);
  assert.equal(page.$('#app').hidden, false);
  assert.equal(page.$('#tokenInput').value, '');
  assert.equal(page.state.connected, true);
});

test('a hub that does not answer the login is not a wrong token', async () => {
  const page = await openDashboard({ replies: { '/api/status': () => ({ status: 401 }), '/api/login': () => { throw new Error('offline'); } } });
  await page.click('#loginView button');
  assert.equal(page.calls.some((c) => c.url === '/api/login'), false, 'an empty token is not sent');
  page.type('#tokenInput', 'right');
  await page.click('#loginView button');
  assert.equal(page.text('#loginError'), 'Could not reach the hub');
});

test('a refused socket with a valid login does not ask for the token', async () => {
  const page = await openDashboard();
  await page.drop();
  page.reply('/ws/dashboard', () => ({ status: 503 }));
  await page.reconnect();
  assert.equal(page.$('#loginView').hidden, true);
  assert.equal(page.$('#logo').dataset.on, 'false');
  page.reply('/ws/dashboard', () => ({}));
  await page.reconnect();
  assert.equal(page.$('#logo').dataset.on, 'true');
});

test('a hub that is down at the start is tried again', async () => {
  const page = await openDashboard({ replies: { '/api/status': () => { throw new Error('offline'); }, '/ws/dashboard': () => ({ status: 503 }) } });
  assert.equal(page.$('#loginView').hidden, true);
  page.reply('/ws/dashboard', () => ({}));
  await page.reconnect();
  assert.equal(page.state.connected, true);
});

test('send reports whether the message left', async () => {
  const page = await openDashboard({ language: 'en' });
  page.sent.length = 0;
  assert.equal(send({ type: 'codex_close', sessionId: 's1' }), true);
  assert.deepEqual(page.sent, [{ type: 'codex_close', sessionId: 's1' }]);
  await page.drop();
  assert.equal(send({ type: 'codex_close', sessionId: 's1' }), false);
  assert.equal(page.sent.length, 1);
});

test('handlers of one message run in the order they were added and unknown messages are ignored', async () => {
  const page = await openDashboard();
  const seen: string[] = [];
  on('notification', (m: any) => seen.push('first ' + m.title));
  on('notification', (m: any) => seen.push('second ' + m.title));
  await page.receive({ type: 'notification', sessionId: 's1', title: 'x', message: '', timestamp: 1 });
  await page.receive({ type: 'nobody_listens' });
  await page.receive({ type: 'constructor' });
  assert.deepEqual(seen, ['first x', 'second x']);
});

test('refresh draws the named parts and skips a part nobody has registered', async () => {
  await openDashboard();
  const seen: string[] = [];
  register('one', () => seen.push('one'));
  register('two', () => seen.push('two'));
  refresh('two', 'not there yet', 'one');
  assert.deepEqual(seen, ['two', 'one']);
  refreshAll();
  assert.deepEqual(seen, ['two', 'one', 'one', 'two']);
});

test('× goes back to the conversation, on a phone to the list', async () => {
  for (const [width, pane] of [[1440, 'main'], [390, 'list']] as const) {
    const page = await openDashboard({ width });
    page.state.selectedSession = 's1';
    showConversation();
    for (const name of ['new', 'settings']) {
      await page.click(`#${name}Button`);
      assert.deepEqual(shown(page), [name]);
      assert.equal(page.$('#app').dataset.pane, 'main');
      assert.equal(page.$(`#${name}Button`).getAttribute('aria-current'), 'page');
      await page.click(`#${name}View [data-close]`);
      assert.deepEqual(shown(page), ['chat']);
      assert.equal(page.$('#app').dataset.pane, pane, String(width));
      assert.equal(page.document.querySelectorAll('[aria-current]').length, 0);
    }
    assert.equal(conversationVisible(), width === 1440);
  }
});

test('the back button of a phone leads to the list', async () => {
  const page = await openDashboard({ width: 390 });
  assert.equal(page.$('#app').dataset.pane, 'list');
  assert.equal(conversationVisible(), false);
  showConversation();
  assert.equal(page.$('#app').dataset.pane, 'main');
  assert.equal(conversationVisible(), true);
  await page.click('#back');
  assert.equal(page.$('#app').dataset.pane, 'list');
});

test('the right column opens over the conversation where it is folded', async () => {
  for (const width of [1024, 390]) {
    const page = await openDashboard({ width });
    showConversation();
    await page.click('#railOpen');
    assert.equal(page.$('#app').dataset.rail, 'open');
    assert.equal(conversationVisible(), false);
    await page.click('#railClose');
    assert.equal(page.$('#app').dataset.rail, 'closed');
    assert.equal(conversationVisible(), true);
    setRail(true);
    openView('new');
    assert.equal(page.$('#app').dataset.rail, 'closed');
  }
});

test('a new width decides again what is visible', async () => {
  const page = await openDashboard({ width: 390 });
  let seen = 0;
  onView('chat', () => { seen++; });
  resize(page, 844);
  assert.equal(conversationVisible(), true, 'the phone was turned');
  assert.equal(seen, 1);
  resize(page, 1024);
  assert.equal(seen, 1, 'it was visible all along');
  setRail(true);
  resize(page, 1440);
  assert.equal(conversationVisible(), true, 'the right column has its own place now');
  assert.equal(seen, 2);
  resize(page, 1180);
  assert.equal(page.$('#app').dataset.rail, 'closed', 'it does not come back by itself');
  resize(page, 720);
  assert.equal(conversationVisible(), false);
  resize(page, 721);
  assert.equal(conversationVisible(), true);
});

test('onView is told each time its view opens', async () => {
  await openDashboard();
  const seen: string[] = [];
  for (const name of VIEWS) onView(name, () => seen.push(name));
  openView('settings');
  openView('settings');
  openView('new');
  closeView();
  openView('settings');
  showConversation();
  assert.deepEqual(seen, ['settings', 'new', 'chat', 'settings', 'chat']);
});

test('Enter that is held down presses a button or link only once', async () => {
  const page = await openDashboard({ features: ['flow'], sessions: [session()] });
  await page.click('[data-id="s1"]');
  await page.receive({ type: 'reply_from_session', sessionId: 's1', content: '[site](https://a.test)', timestamp: 1 });
  let pressed = 0;
  page.document.addEventListener('click', (event: any) => { pressed++; event.preventDefault(); });
  for (const selector of ['#messagesList a', '#themeButton', '#newButton', '#settingsButton', '#settingsView [data-close]']) {
    pressed = 0;
    page.$(selector).focus();
    await page.holdEnter();
    assert.equal(pressed, 1, selector);
  }
  assert.deepEqual(shown(page), ['chat'], '× gives the focus to the button that opens the page again');

  page.$('#themeButton').focus();
  assert.equal(await page.key('Enter'), false, 'the next press counts');
  assert.equal(await page.key(' ', { repeat: true }), false, 'the browser presses with Space only when it is let go');
});

test('a held key goes on writing and choosing', async () => {
  const page = await openDashboard({ sessions: [session()] });
  await page.click('[data-id="s1"]');
  for (const [selector, key, init] of [
    ['#msgInput', 'a', {}], ['#msgInput', 'Enter', { shiftKey: true }], ['#msgInput', 'Backspace', {}],
    ['#codexFolder', 'a', {}], ['#codexFolder', 'ArrowLeft', {}], ['#language', 'ArrowDown', {}], ['#language', 'Enter', {}],
  ] as const) {
    page.$(selector).focus();
    assert.equal(await page.key(key, { ...init, repeat: true }), false, selector + ' ' + key);
  }
  page.$('#codexFolder').focus();
  assert.equal(await page.key('Enter'), false);
  assert.equal(await page.key('Enter', { repeat: true }), true, 'it would press the button of the form again');
});

test('only a hub with routines shows their button', async () => {
  const without = await openDashboard();
  assert.equal(without.$('#routinesButton').hidden, true);
  const page = await openDashboard({ features: ['flow'] });
  assert.equal(page.$('#routinesButton').hidden, false);
  await page.click('#routinesButton');
  assert.deepEqual(shown(page), ['routines']);
  await page.receive({ type: 'hub_info', features: [] });
  assert.equal(page.$('#routinesButton').hidden, true);
  assert.deepEqual(shown(page), ['chat']);
});

test('an unsaved routine edit is asked about before its page is left', async () => {
  const page = await openChanged();
  page.answer(false, false, false);
  assert.deepEqual([openView('settings'), closeView(), showConversation()], [false, false, false]);
  await page.receive({ type: 'hub_info', features: [] });
  assert.deepEqual(shown(page), ['routines'], 'the edit is not thrown away');
  assert.equal(openView('routines'), true);
  page.answer(true);
  assert.equal(openView('settings'), true);
  assert.deepEqual(shown(page), ['settings']);
});

test('the theme is kept in the browser and starts dark', async () => {
  const page = await openDashboard({ language: 'en' });
  const { documentElement } = page.document;
  assert.equal(documentElement.dataset.theme, 'dark');
  assert.equal(page.$('#themeButton').getAttribute('aria-label'), 'Switch to the light theme');
  await page.click('#themeButton');
  assert.equal(documentElement.dataset.theme, 'light');
  assert.equal(page.window.localStorage.getItem('claude-alarm-theme'), 'light');
  assert.equal(page.$('#themeButton').title, 'Switch to the dark theme');
  const again = await openDashboard({ language: 'ko', storage: { 'claude-alarm-theme': 'light' } });
  assert.equal(again.document.documentElement.dataset.theme, 'light');
  assert.equal(again.$('#themeButton').title, '어두운 테마로 바꾸기');
});

test('every file has a fallback', () => {
  const html = read('index.html');
  const files = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>|<script\b[^>]*\bsrc=[^>]*>/g)].map((m) => m[0]);
  const styles = fs.readdirSync(new URL('css/', DASHBOARD)).sort();
  assert.deepEqual(files.map((tag) => /(?:href|src)="([^"]+)"/.exec(tag)![1]).sort(),
    [...styles.map((name) => `/assets/css/${name}`), '/assets/js/boot.js']);
  for (const tag of files) assert.match(tag, /\bonerror="/, tag);

  const [handler] = new Set(files.map((tag) => /onerror="(\w+)\(\)"/.exec(tag)![1]));
  assert.ok(html.indexOf(`function ${handler}`) > 0);
  assert.ok(html.indexOf(`function ${handler}`) < html.indexOf(files[0]), 'the function comes before the files');
  assert.ok(html.indexOf('<style>') > 0 && html.indexOf('</style>') < html.indexOf(files[0]), 'so does its look');
  for (const text of ['새 버전을 설치했습니다. 허브를 재시작하세요', 'A new version is installed. Restart the hub',
    'claude-alarm hub stop', 'claude-alarm hub start -d']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html.replaceAll('http://www.w3.org/2000/svg', ''), /https?:|(?:href|src)="\/\//);
});

test('a file that cannot be read shows the notice instead of the page', () => {
  const html = read('index.html');
  const run = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
  const handler = /onerror="(\w+)\(\)"/.exec(html)![1];
  // A new window each time: happy-dom keeps the styles it has computed once.
  const displays = (failed: boolean) => {
    const window: any = new Window();
    window.document.write(html.replace(/<link\b[^>]*>|<script\b[^>]*\bsrc=[^>]*><\/script>/g, ''));
    if (failed) new Function('document', `${run}\n${handler}();`)(window.document);
    return ['#restart', '#app'].map((selector) => window.getComputedStyle(window.document.querySelector(selector)).display);
  };
  assert.deepEqual(displays(false), ['none', 'block']);
  assert.deepEqual(displays(true), ['block', 'none']);
});

test('no stylesheet loads from outside or draws a gradient other than the fading end of a long text and the hatch of a review', () => {
  for (const name of fs.readdirSync(new URL('css/', DASHBOARD))) {
    const css = read(`css/${name}`);
    assert.doesNotMatch(css, /url\(\s*["']?(?:https?:)?\/\//i, name);
    assert.doesNotMatch(css.replace(/mask-image: linear-gradient\(|\.review \{ background: repeating-linear-gradient\(/g, ''), /gradient/i, name);
    assert.doesNotMatch(css, /@import/i, name);
  }
});

test('yellow is used only for waiting and for the connected logo', () => {
  for (const name of fs.readdirSync(new URL('css/', DASHBOARD))) {
    for (const [, selector, body] of read(`css/${name}`).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/var\(--wait\)/.test(body)) assert.match(selector, /#logo|wait/, `${name}: ${selector.trim()}`);
    }
  }
});

test('the address of the socket has no token, and one place sends the decisions about a run', () => {
  const scripts = fs.readdirSync(new URL('js/', DASHBOARD)).map((name) => ({ name, text: read(`js/${name}`) }));
  const sockets = scripts.flatMap(({ text }) => [...text.matchAll(/new WebSocket\((.*)\);/g)].map(([, address]) => address));
  assert.equal(sockets.length, 1);
  assert.match(sockets[0], /\/ws\/dashboard/);
  assert.doesNotMatch(sockets[0], /token/i);
  const senders = scripts.flatMap(({ name, text }) => [...text.matchAll(/'flow_decision'/g)].map(() => name));
  assert.deepEqual(senders, ['run-answers.js']);
});
