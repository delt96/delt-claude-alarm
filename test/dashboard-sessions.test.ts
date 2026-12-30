import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDashboard, session } from './helpers/dashboard.js';
import { openEditor, rename } from './helpers/editor.js';
// @ts-expect-error plain browser module without types
import { answerPermission, choosePermission, dismissPermission, formatToolName, openPermissions } from '../src/dashboard/js/permissions.js';
// @ts-expect-error plain browser module without types
import { openQuestions } from '../src/dashboard/js/questions.js';
// @ts-expect-error plain browser module without types
import { refresh } from '../src/dashboard/js/render.js';
// @ts-expect-error plain browser module without types
import { agentName, closeStep, displayName, selectSession, tokenLevel } from '../src/dashboard/js/sessions.js';
// @ts-expect-error plain browser module without types
import { conversationVisible, onView, openView } from '../src/dashboard/js/views.js';
// @ts-expect-error plain browser module without types
import { waitingOf } from '../src/dashboard/js/waiting.js';

const META = 'claude-alarm-session-meta';
const MESSAGES = 'claude-alarm-messages';
const MINUTE = 60_000;

const rowsOf = (page: any): any[] => [...page.$('#sessionsList').children];
const row = (page: any, id: string) => page.$(`[data-id="${id}"]`);
const ids = (page: any) => rowsOf(page).map((r) => r.dataset.id);
const names = (page: any) => rowsOf(page).map((r) => r.querySelector('.row-name').textContent);
const waits = (page: any, id: string) => row(page, id).classList.contains('wait');
const sub = (page: any, id = 's1') => row(page, id).querySelector('.row-sub').textContent;
const stored = (page: any, key: string) => JSON.parse(page.window.localStorage.getItem(key) ?? '{}');

const ask = (requestId: string, over: object = {}) => ({
  type: 'permission_request', sessionId: 's1', requestId, toolName: 'Bash', description: '', inputPreview: '{}', timestamp: Date.now(), ...over,
});
const choices = [{ id: '0', label: 'Allow once' }, { id: '1', label: 'Cancel task' }];
const question = (requestId: string, over: object = {}) => ({
  type: 'question', sessionId: 's1', requestId, timestamp: Date.now(),
  questions: [{ id: 'q', question: 'Which one?', options: null, allowOther: true }], ...over,
});
const updated = (over: object) => ({ type: 'session_updated', session: session(over) });
// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done)); };
const running = (over: object = {}) => ({ runId: 'wf_1', name: 'build', status: 'running', sessionId: 's1', session: 'one', phases: [], runningLabels: [], agentsStarted: 21, agentsFinished: 19, ...over });

test('a waiting session says what it waits for, in place', async () => {
  const page = await openDashboard({ language: 'ko', sessions: [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })] });
  await page.receive({ type: 'permission_request', sessionId: 's2', requestId: 'r1', toolName: 'Bash', description: '', inputPreview: '{}', timestamp: Date.now() - 125_000 });
  const rows = [...page.$('#sessionsList').children];
  assert.deepEqual(rows.map((r: any) => r.classList.contains('wait')), [false, true]);
  assert.match(rows[1].textContent, /권한 요청: Bash/);
  assert.match(rows[1].textContent, /2분째/);
  await page.receive({ type: 'permission_resolved', sessionId: 's2', requestId: 'r1', state: 'resolved' });
  assert.equal(page.$('#sessionsList').children[1].classList.contains('wait'), false);
});

test('one line for several waits, timed from the earliest', async () => {
  const now = Date.now();
  const page = await openDashboard({ language: 'ko', sessions: [session({ status: 'waiting_input', waitingSince: now - 10 * MINUTE })] });
  const told = () => [row(page, 's1').querySelector('.row-state').textContent, row(page, 's1').querySelector('[data-wait]').textContent];
  assert.deepEqual(told(), ['입력을 기다림', '10분째']);
  await page.receive(question('q1', { timestamp: now - 5 * MINUTE }));
  assert.deepEqual(told(), ['질문: Which one?', '10분째']);
  await page.receive(ask('r1', { timestamp: now - MINUTE }));
  assert.deepEqual(told(), ['권한 요청: Bash', '10분째']);
  assert.equal(row(page, 's1').querySelectorAll('.row-state').length, 1);
  assert.deepEqual(waitingOf('s1'), { kind: 'permission', since: now - 10 * MINUTE, text: '권한 요청: Bash' });
  await page.receive(updated({ status: 'working' }));
  assert.deepEqual(told(), ['권한 요청: Bash', '5분째']);
});

test('the oldest request of a kind is the one told about', async () => {
  const now = Date.now();
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  await page.receive(ask('r2', { toolName: 'mcp__notes__search', timestamp: now - MINUTE }));
  await page.receive(ask('r1', { toolName: 'Edit', timestamp: now - 3 * MINUTE }));
  assert.match(row(page, 's1').textContent, /Permission: Edit/);
  assert.deepEqual(openPermissions('s1').map((r: any) => r.requestId), ['r1', 'r2']);
  await page.receive({ type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' });
  assert.match(row(page, 's1').textContent, /Permission: Search/);
});

test('a tool is called by the short name people know', () => {
  assert.equal(formatToolName('Bash', '{}'), 'Bash');
  assert.equal(formatToolName('mcp__claude-alarm__reply', '{}'), 'Reply');
  assert.equal(formatToolName('mcp__drive__create_file', '{}'), 'mcp__drive__create_file');
  assert.equal(formatToolName('mcp__claude-alarm__notify', '{"title":"Deployed","message":"ok"}'), 'Deployed');
  assert.equal(formatToolName('mcp__claude-alarm__notify', '{"title":"Say \\"hi\\"","message":"cut o'), 'Say \\"hi\\"');
  assert.equal(formatToolName('mcp__claude-alarm__notify', '{}'), 'Notify');
});

test('an answer on its way is not a wait', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session({ agentKind: 'codex', status: 'waiting_input', waitingSince: Date.now() })] });
  await page.receive(question('q1'));
  await page.receive({ type: 'question_sending', sessionId: 's1', requestId: 'q1', answers: { q: 'a' }, source: 'dashboard' });
  assert.equal(waitingOf('s1'), null, 'the status is about the question that has been answered');
  assert.equal(waits(page, 's1'), false);
  assert.match(row(page, 's1').textContent, /Working/);
  await page.receive({ type: 'question_rejected', sessionId: 's1', requestId: 'q1', reason: 'gone' });
  assert.equal(waitingOf('s1').kind, 'question');
  await page.receive({ type: 'question_resolved', sessionId: 's1', requestId: 'q1', state: 'answered', answers: { q: 'a' }, source: 'telegram' });
  assert.equal(waitingOf('s1').kind, 'input');

  await page.receive(ask('r1', { toolName: 'Command', choices }));
  assert.equal(waitingOf('s1').kind, 'permission');
  page.state.permissionRequests.s1[0].sent = '0';
  refresh('sessions');
  assert.equal(waits(page, 's1'), false);
  await page.receive(ask('r2', { toolName: 'File change', choices }));
  assert.match(row(page, 's1').textContent, /Permission: File change/);
});

test('the hub decides whether a request is answered', async () => {
  const page = await openDashboard({ sessions: [session()] });
  const request = () => page.state.permissionRequests.s1[0];
  await page.receive(ask('r1'));
  await page.receive({ type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'deny' });
  assert.equal(request().resolved, true);
  assert.equal(waits(page, 's1'), false);
  await page.receive(ask('r1', { restored: true }));
  assert.equal(waits(page, 's1'), true, 'it was not answered after all');
  assert.equal(page.state.permissionRequests.s1.length, 1);
  assert.deepEqual([request().resolved, request().outcome], [false, null]);
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'dismissed' });
  assert.deepEqual([request().resolved, request().outcome], [true, 'dismissed']);
  await page.receive({ type: 'permission_resolved', sessionId: 's9', requestId: 'r1', state: 'expired' });
  assert.equal(waits(page, 's1'), false);
});

const refused = (over: object = {}) => ({ type: 'permission_rejected', sessionId: 's1', requestId: 'r1', reason: 'the session is gone', ...over });
const refusals = (page: any) => page.state.notifications.filter((note: any) => note.message === 'the session is gone').length;
const openIds = () => openPermissions('s1').map((r: any) => r.requestId);
const allowButton = (page: any) => page.$('#asks [data-req-id="r1"].perm-allow');

test('an answer the hub refuses can be given again on the page that gave it', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  await page.receive(ask('r1'));
  answerPermission({ sessionId: 's1', requestId: 'r1' }, 'allow');
  await settle();
  assert.deepEqual([openIds(), Boolean(allowButton(page))], [[], false]);
  await page.receive(refused());
  assert.deepEqual([openIds(), Boolean(allowButton(page)), refusals(page)], [['r1'], true, 1]);
  assert.match(page.text('#boxError'), /the session is gone/);
  answerPermission({ sessionId: 's1', requestId: 'r1' }, 'deny');
  await settle();
  assert.equal(page.$('#boxError').hidden, true, 'the old refusal is not about this answer');
  assert.deepEqual(page.sent.filter((m: any) => m.type === 'permission_response').map((m: any) => m.behavior), ['allow', 'deny']);
  assert.deepEqual(openIds(), []);
  await page.receive(refused());
  assert.deepEqual([openIds(), refusals(page)], [['r1'], 2]);
  for (const confirmed of [
    { type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' },
    { type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' },
  ]) {
    await page.receive(ask('r1', { restored: true }));
    answerPermission({ sessionId: 's1', requestId: 'r1' }, 'allow');
    await page.receive(refused());
    assert.equal(page.$('#boxError').hidden, false);
    await page.receive(confirmed);
    assert.equal(page.$('#boxError').hidden, true, confirmed.type);
  }
});

test('the line about a refused answer stays when a request of another session ends', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session(), session({ id: 's2' })] });
  const ends = (sessionId: string) => [
    { type: 'permission_response', sessionId, requestId: 'r1', behavior: 'allow' },
    { type: 'permission_resolved', sessionId, requestId: 'r1', state: 'resolved' },
  ];
  page.state.selectedSession = 's1';
  for (const at of [0, 1]) {
    await page.receive(ask('r1', { restored: true }));
    await page.receive(ask('r1', { sessionId: 's2', restored: true }));
    answerPermission({ sessionId: 's1', requestId: 'r1' }, 'allow');
    await page.receive(refused());
    await page.receive(ends('s2')[at]);
    assert.match(page.text('#boxError'), /the session is gone/);
    assert.equal(page.$('#boxError').hidden, false, ends('s2')[at].type);
    await page.receive(ends('s1')[at]);
    assert.equal(page.$('#boxError').hidden, true, ends('s1')[at].type);
  }
});

test('one refusal opens a request once', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  await page.receive(ask('r1'));
  dismissPermission({ sessionId: 's1', requestId: 'r1' });
  await page.receive(refused());
  assert.deepEqual([openIds(), refusals(page)], [['r1'], 1]);
  await page.receive(refused());
  assert.deepEqual([openIds(), refusals(page)], [['r1'], 1]);
});

test('a refusal that comes after the hub has said what became of a request changes nothing', async () => {
  const { type, ...listed } = ask('r1');
  const said: [string, object, string[]][] = [
    ['another answer', { type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'deny' }, []],
    ['already answered', { type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'dismissed' }, []],
    ['expired', { type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'expired' }, []],
    ['answered in the terminal', { type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' }, []],
    ['not listed as open', { type: 'permission_pending', requests: [] }, []],
    ['listed as open', { type: 'permission_pending', requests: [listed] }, ['r1']],
    ['asked again', ask('r1', { restored: true }), ['r1']],
  ];
  for (const [why, message, open] of said) {
    for (const act of [() => answerPermission({ sessionId: 's1', requestId: 'r1' }, 'allow'), () => dismissPermission({ sessionId: 's1', requestId: 'r1' })]) {
      const page = await openDashboard({ language: 'en', sessions: [session()] });
      await page.receive(ask('r1'));
      act();
      await page.receive(message);
      await page.receive(refused());
      assert.deepEqual([openIds(), refusals(page)], [open, 0], why);
    }
  }
});

test('a refusal is not for a page that pressed nothing', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  await page.receive(ask('r1'));
  await page.receive(refused());
  assert.deepEqual([openIds(), refusals(page), page.$('#boxError').hidden], [['r1'], 0, true]);
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' });
  await page.receive(refused());
  await page.receive(refused({ requestId: 'r9' }));
  await page.receive(refused({ sessionId: 's9' }));
  assert.deepEqual([openIds(), refusals(page)], [[], 0]);

  await page.receive(ask('r2', { choices }));
  choosePermission({ sessionId: 's1', requestId: 'r2' }, '0');
  await page.receive(refused({ requestId: 'r2' }));
  assert.deepEqual([page.state.permissionRequests.s1[1].sent, refusals(page)], ['0', 0]);
});

test('the list of open requests replaces what the page believed', async () => {
  const page = await openDashboard({ sessions: [session(), session({ id: 's2' })] });
  await page.receive(ask('r1'));
  await page.receive(ask('r2', { choices }));
  page.state.permissionRequests.s1[1].sent = '0';
  const { type, ...listed } = ask('r2', { choices });
  const { type: also, ...unknown } = ask('r3', { sessionId: 's2' });
  await page.receive({ type: 'permission_pending', requests: [listed, unknown] });
  const [first, second] = page.state.permissionRequests.s1;
  assert.deepEqual([first.resolved, first.outcome], [true, 'expired']);
  assert.deepEqual([second.resolved, second.sent], [false, null]);
  assert.deepEqual([waits(page, 's1'), waits(page, 's2')], [true, true]);
});

test('questions are kept with the conversation and closed as the hub says', async () => {
  const page = await openDashboard({ sessions: [session(), session({ id: 's2' })] });
  const card = (id: string) => page.state.messages.s1.find((m: any) => m.requestId === id);
  await page.receive(question('q1', { context: 'why' }));
  await page.receive(question('q1'));
  assert.equal(page.state.messages.s1.length, 1);
  assert.deepEqual([card('q1').kind, card('q1').state, card('q1').context], ['question', 'open', 'why']);
  assert.equal(page.state.unread.s1, 1);
  assert.equal(stored(page, MESSAGES).s1[0].requestId, 'q1');

  await page.receive({ type: 'question_resolved', sessionId: 's1', requestId: 'q1', state: 'dismissed' });
  assert.equal(card('q1').state, 'dismissed');
  assert.deepEqual(openQuestions('s1'), []);
  assert.equal(waits(page, 's1'), false);

  await page.receive(question('q2'));
  await page.receive(question('q3'));
  const { type, ...listed } = question('q3');
  const { type: also, ...unknown } = question('q4', { sessionId: 's2' });
  await page.receive({ type: 'questions_pending', requests: [{ ...listed, sending: true, answers: { q: 'a' }, source: 'telegram' }, { ...unknown, sending: false }] });
  assert.deepEqual([card('q2').state, card('q3').state, card('q3').source], ['gone', 'sending', 'telegram']);
  assert.deepEqual([waits(page, 's1'), waits(page, 's2')], [false, true]);
  await page.receive(question('q2'));
  assert.equal(card('q2').state, 'open', 'a restarted hub got it again');
});

test('a question on screen is not unread, and its answer ends the draft and the wait for a reply', async () => {
  const page = await openDashboard({ sessions: [session()] });
  await page.click('[data-id="s1"]');
  page.state.waitingReply.s1 = true;
  await page.receive(question('q2', { timestamp: 2000 }));
  assert.deepEqual([page.state.unread.s1, page.state.waitingReply.s1], [0, false]);
  openView('settings');
  await page.receive(question('q1', { timestamp: 1000 }));
  assert.equal(page.state.unread.s1, 1);
  assert.deepEqual(openQuestions('s1').map((q: any) => q.requestId), ['q1', 'q2']);
  page.state.questionDrafts = { q1: { q: { other: 'half' } }, q2: { q: { other: 'more' } } };
  await page.receive({ type: 'question_resolved', sessionId: 's1', requestId: 'q1', state: 'answered', answers: { q: 'a' }, source: 'dashboard' });
  assert.deepEqual(Object.keys(page.state.questionDrafts), ['q2']);
});

test('a late refusal does not reopen a question that is already being answered', async () => {
  const page = await openDashboard({ sessions: [session()] });
  const card = () => page.state.messages.s1[0];
  await page.receive(question('q1'));
  await page.receive({ type: 'question_sending', sessionId: 's1', requestId: 'q1', answers: { q: 'a' }, source: 'telegram' });
  await page.receive({ type: 'question_rejected', sessionId: 's1', requestId: 'q1', reason: 'the question is already being answered' });
  assert.equal(card().state, 'sending');
  await page.receive({ type: 'question_rejected', sessionId: 's1', requestId: 'q1', reason: 'the session is not connected' });
  assert.deepEqual([card().state, card().answers, card().error], ['open', null, 'the session is not connected']);
  await page.receive({ type: 'question_resolved', sessionId: 's1', requestId: 'q1', state: 'expired' });
  await page.receive({ type: 'question_sending', sessionId: 's1', requestId: 'q1', answers: { q: 'a' }, source: 'telegram' });
  assert.equal(card().state, 'expired');
});

const message = { from: 'user', content: 'hi', time: 1 };
const saved = {
  [META]: { names: { a: 'Alpha', gone: 'Gone' }, order: ['b', 'gone', 'a'] },
  [MESSAGES]: { a: [message], gone: [message] },
};

test('saved names, order and messages survive a hub restart', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ storage: saved });
  assert.deepEqual(ids(page), []);
  tc.mock.timers.tick(10_000);
  await page.receive({ type: 'session_connected', session: session({ id: 'a', name: 'a' }) });
  await page.receive({ type: 'session_connected', session: session({ id: 'b', name: 'b' }) });
  assert.deepEqual(names(page), ['b', 'Alpha']);
  assert.deepEqual(page.state.messages.a, [message]);
  tc.mock.timers.tick(49_999);
  assert.deepEqual(stored(page, META), saved[META]);
  tc.mock.timers.tick(1);
  assert.deepEqual(stored(page, META), { names: { a: 'Alpha' }, order: ['b', 'a'] });
  assert.deepEqual(Object.keys(stored(page, MESSAGES)), ['a']);
  assert.equal(page.state.messages.gone, undefined);
  tc.mock.timers.tick(10 * MINUTE);
  assert.deepEqual(names(page), ['b', 'Alpha']);
});

test('the minute is not counted while the hub is away', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ storage: saved });
  tc.mock.timers.tick(30_000);
  await page.drop();
  page.reply('/ws/dashboard', () => ({ status: 503 }));
  tc.mock.timers.tick(10 * MINUTE);
  await settle();
  assert.deepEqual(stored(page, META), saved[META], 'nobody can say that the sessions are gone');
  page.reply('/ws/dashboard', () => ({}));
  await page.reconnect();
  assert.equal(page.state.connected, true);
  tc.mock.timers.tick(59_999);
  assert.deepEqual(stored(page, META), saved[META], 'counted anew from the list of the restarted hub');
  tc.mock.timers.tick(1);
  assert.deepEqual(stored(page, META), { names: {}, order: [] });
});

test('a short outage starts the minute anew and a session on the new list stays', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ sessions: [session({ id: 'a', name: 'a' })], storage: saved });
  tc.mock.timers.tick(20_000);
  await page.receive({ type: 'session_disconnected', sessionId: 'a' });
  tc.mock.timers.tick(20_000);
  await page.drop();
  await page.reconnect();
  tc.mock.timers.tick(59_999);
  assert.deepEqual(stored(page, META), saved[META]);
  tc.mock.timers.tick(1);
  assert.deepEqual(stored(page, META), { names: { a: 'Alpha' }, order: ['a'] });
});

test('the chosen session stays chosen for a minute without it on the list', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ sessions: [session()] });
  await page.click('[data-id="s1"]');
  await page.receive({ type: 'sessions_list', sessions: [] });
  tc.mock.timers.tick(59_999);
  assert.equal(page.state.selectedSession, 's1');
  tc.mock.timers.tick(1);
  assert.equal(page.state.selectedSession, null);
});

test('a session that leaves is off the list at once and forgotten after a minute', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openDashboard({ sessions: [session({ id: 'a', name: 'a' }), session({ id: 'b', name: 'b' })], storage: saved });
  await page.click('[data-id="a"]');
  await page.receive({ type: 'session_disconnected', sessionId: 'a' });
  assert.deepEqual(ids(page), ['b']);
  assert.equal(page.state.selectedSession, null);
  tc.mock.timers.tick(50_000);
  await page.receive({ type: 'session_connected', session: session({ id: 'a', name: 'a' }) });
  tc.mock.timers.tick(10 * MINUTE);
  assert.deepEqual(names(page), ['b', 'Alpha'], 'it came back in time');
  await page.receive({ type: 'session_disconnected', sessionId: 'a' });
  tc.mock.timers.tick(MINUTE);
  await page.receive({ type: 'session_connected', session: session({ id: 'a', name: 'a' }) });
  assert.deepEqual(names(page), ['b', 'a']);
  assert.deepEqual(page.state.messages.a, []);
});

test('renaming goes on while the list changes', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })] });
  row(page, 's1').querySelector('.row-name').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
  const input = page.$('.row-rename');
  same(page.document.activeElement, input);
  assert.equal(input.value, 'one');
  assert.equal(input.getAttribute('aria-label'), 'Session name');
  page.type(input, 'half a na');
  input.setSelectionRange(4, 4);
  await page.receive(updated({ id: 's2', name: 'two', status: 'working' }));
  await page.receive(updated({ id: 's1', name: 'one', status: 'working', contextTokens: 5000 }));
  await page.receive({ type: 'session_connected', session: session({ id: 's3', name: 'three' }) });
  await page.receive({ type: 'session_disconnected', sessionId: 's2' });
  await page.receive({ type: 'language', setting: 'ko' });
  same(page.$('.row-rename'), input);
  same(page.document.activeElement, input);
  assert.deepEqual([input.value, input.selectionStart], ['half a na', 4]);
  await page.key('Enter');
  same(page.$('.row-rename'), null);
  assert.deepEqual(names(page), ['half a na', 'three']);
  assert.match(sub(page), /5k/, 'what came meanwhile is drawn now');
});

test('renaming goes on while the rows change their order', async () => {
  const all = ['s1', 's2', 's3'].map((id) => session({ id, name: id }));
  for (const [id, order] of [['s1', [1, 0, 2]], ['s2', [1, 0, 2]], ['s3', [2, 0, 1]], ['s1', [1, 2, 0]]] as const) {
    const page = await openDashboard({ sessions: all });
    row(page, id).querySelector('.row-name').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
    const input = page.$('.row-rename');
    page.type(input, 'half');
    await page.receive({ type: 'sessions_list', sessions: order.map((i) => all[i]) });
    assert.deepEqual(ids(page), order.map((i) => `s${i + 1}`));
    same(page.$('.row-rename'), input);
    same(page.document.activeElement, input, `${id} lost the focus`);
    assert.deepEqual(stored(page, META), {}, 'a half-typed name is not saved');
  }
});

test('a new name is saved, and dropped with Escape or when it is the own name', async () => {
  const page = await openDashboard({ sessions: [session({ name: 'one', displayName: 'folder' })] });
  const rename = async (text: string, key: string) => {
    row(page, 's1').querySelector('.row-name').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
    page.type('.row-rename', text);
    assert.equal(await page.key(key), true);
    return names(page)[0];
  };
  assert.equal(await rename('  mine ', 'Enter'), 'mine');
  assert.deepEqual(stored(page, META).names, { s1: 'mine' });
  assert.equal(displayName(page.state.sessions.s1), 'mine');
  assert.equal(await rename('other', 'Escape'), 'mine');
  assert.equal(await rename('folder', 'Enter'), 'folder');
  assert.deepEqual(stored(page, META).names, {});
  await rename('mine', 'Enter');
  assert.equal(await rename('', 'Enter'), 'folder');
});

test('a name that cannot be used stays in the field with the reason', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two', displayName: 'Two' })], storage: { [META]: { names: { s2: 'second' }, order: [] } } });
  const start = () => row(page, 's1').querySelector('.row-name').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
  start();
  for (const [name, reason] of [['a@b', "A name can't contain [ ] or @"], [' SECOND ', 'Another session already uses this name'], ['two', 'Another session already uses this name']]) {
    page.type('.row-rename', name);
    assert.equal(page.text('.row-error'), '', 'typing clears the last reason');
    await page.key('Enter');
    assert.equal(page.text('.row-error'), reason);
    assert.equal(page.$('.row-rename').getAttribute('aria-invalid'), 'true');
  }
  page.$('.row-rename').blur();
  assert.deepEqual(names(page), ['one', 'second'], 'leaving the field drops it');
  start();
  page.type('.row-rename', 'left');
  page.$('.row-rename').blur();
  assert.deepEqual(names(page), ['left', 'second'], 'a good name is saved on leaving');
  start();
  page.type('.row-rename', '한');
  await page.key('Enter', { isComposing: true });
  assert.ok(page.$('.row-rename'), 'that Enter belongs to the text being composed');
});

test('a session that leaves while it is renamed takes the field with it', async () => {
  const page = await openDashboard({ sessions: [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })] });
  row(page, 's1').querySelector('.row-name').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
  page.type('.row-rename', 'half');
  await page.receive({ type: 'session_disconnected', sessionId: 's1' });
  assert.deepEqual(names(page), ['two']);
  await page.receive({ type: 'session_connected', session: session({ id: 's1', name: 'one' }) });
  assert.deepEqual(names(page).sort(), ['one', 'two']);
});

test('unread replies are a number and not a wait', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  const badge = () => row(page, 's1').querySelector('.row-unread');
  assert.equal(badge().hidden, true);
  page.state.unread.s1 = 3;
  refresh('sessions');
  assert.equal(badge().hidden, false);
  assert.equal(badge().textContent, '3');
  assert.equal(badge().getAttribute('aria-label'), 'Unread: 3');
  assert.equal(waits(page, 's1'), false);
  assert.equal(waitingOf('s1'), null);
  await page.click('[data-id="s1"]');
  assert.equal(badge().hidden, true);
  assert.equal(page.state.unread.s1, 0);
});

test('names are text', async () => {
  const evil = '<img src=x onerror=alert(1)>"\'$&{n}';
  const page = await openDashboard({ language: 'en', sessions: [session({ name: evil, cwd: `C:\\work\\${evil}`, contextTokens: 2000 })] });
  await page.receive({ type: 'workflows_list', workflows: [running({ name: 'a"b' })] });
  await page.receive(ask('r1', { toolName: evil }));
  assert.equal(page.document.querySelectorAll('#sessionsList img').length, 0);
  assert.equal(names(page)[0], evil);
  assert.match(sub(page), /^Claude · /);
  assert.ok(sub(page).includes(evil));
  assert.equal(page.$('.row-folder').title, `C:\\work\\${evil}`);
  assert.equal(page.$('.row-state').textContent, `Permission: ${evil}`);
  assert.deepEqual([page.$('.row-flows').title, page.$('.row-flows').textContent], ['a"b', 'Workflows 1']);
  await page.receive(question('q1', { questions: [{ id: 'q', question: `${evil}\nmore`, options: null, allowOther: true }] }));
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' });
  assert.equal(page.$('.row-state').textContent, `Question: ${evil}`);
  row(page, 's1').querySelector('.row-name').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
  assert.equal(page.$('.row-rename').value, evil);
  assert.equal(page.document.querySelectorAll('#sessionsList img').length, 0);
});

test('a row tells the kind, the folder, the tokens and the running workflows', async () => {
  const page = await openDashboard({ language: 'en', sessions: [
    session({ id: 'c', cwd: 'C:\\work\\app', contextTokens: 132_854 }),
    session({ id: 'x', agentKind: 'codex', cwd: '/home/me/api/', status: 'working' }),
    session({ id: 'g', agentKind: 'agy', cwd: undefined, contextTokens: 0 }),
    session({ id: 'n', cwd: undefined, contextTokens: 2000 }),
  ] });
  await page.receive({ type: 'workflows_list', workflows: [
    running({ sessionId: 'c' }), running({ sessionId: 'c', runId: 'wf_2', name: 'review' }), running({ sessionId: 'c', runId: 'wf_3', status: 'completed' }),
  ] });
  assert.deepEqual(['c', 'x', 'g', 'n'].map((id) => sub(page, id)), ['Claude · app · 133k · Workflows 2', 'Codex · api', 'agy', 'Claude · 2k']);
  assert.equal(row(page, 'c').querySelector('.row-folder').title, 'C:\\work\\app');
  assert.equal(row(page, 'c').querySelector('.row-flows').title, 'build, review');
  assert.deepEqual(['c', 'x'].map((id) => row(page, id).querySelector('.row-side').textContent.trim()), ['Idle', 'Working']);
});

test('a session that is at work without having said so is not idle', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session({ control: { busy: true } })] });
  const side = () => row(page, 's1').querySelector('.row-side').textContent.trim();
  assert.equal(side(), 'Working');
  await page.receive(ask('r1'));
  assert.equal(waits(page, 's1'), true);
  await page.receive({ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'dismissed' });
  assert.equal(waits(page, 's1'), false);
  assert.equal(side(), 'Working', 'already answered was pressed, and the terminal may still ask');
  await page.receive(updated({ control: { busy: false } }));
  assert.equal(side(), 'Idle');
});

test('agentName calls an agy session agy', () => {
  assert.equal(agentName({ agentKind: 'agy' }), 'agy');
  assert.equal(agentName({ agentKind: 'codex' }), 'Codex');
  assert.equal(agentName({}), 'Claude');
});

test('the note tells how much is left near auto-compact, or what the advisor suggests', async () => {
  const cases: Array<[number, object | undefined, string, string]> = [
    [249_999, undefined, 'plain', ''],
    [250_000, undefined, 'green', ''],
    [250_000, { busy: false }, 'green', ''],
    [150_000, { busy: false, greenFrom: 120_000 }, 'green', ''],
    [110_000, { busy: false, greenFrom: 120_000 }, 'plain', ''],
    [100_000, { busy: false, advice: 'compact' }, 'yellow', '/compact suggested'],
    [870_300, { busy: false, advice: 'clear', compactAt: 967_000, redFrom: 773_600 }, 'red', '10% left'],
    [980_000, { busy: false, compactAt: 967_000, redFrom: 773_600 }, 'red', '0% left'],
    [773_599, { busy: false, compactAt: 967_000, redFrom: 773_600 }, 'green', ''],
  ];
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  for (const [contextTokens, control, level, note] of cases) {
    assert.equal(tokenLevel(contextTokens, control ?? {}), level);
    await page.receive(updated({ contextTokens, control }));
    assert.equal(row(page, 's1').querySelector('.row-note')?.textContent ?? '', note, `${contextTokens} ${JSON.stringify(control)}`);
  }
  await page.receive(updated({ control: { busy: false, advice: 'compact' } }));
  same(page.$('.row-note'), null, 'no note without a token count');
});

test('rows are drawn again only when they change', async () => {
  const page = await openDashboard({ sessions: [session(), session({ id: 's2' })] });
  await page.receive({ type: 'workflows_list', workflows: [running()] });
  const [one, two] = rowsOf(page);
  await page.receive({ type: 'workflows_list', workflows: [running({ outputTokens: 3_000_000, agentsFinished: 20 })] });
  await page.receive({ ...updated({}), session: { ...page.state.sessions.s1, lastActivity: 1 } });
  same(rowsOf(page)[0], one);
  same(rowsOf(page)[1], two);
  await page.receive({ type: 'workflows_list', workflows: [] });
  assert.ok(rowsOf(page)[0] !== one);
  same(rowsOf(page)[1], two);
});

test('the empty list says how to connect a session once the hub has told that there is none', async () => {
  const page = await openDashboard({ language: 'en', replies: { '/ws/dashboard': () => ({ status: 503 }) } });
  assert.equal(page.$('#sessionsEmpty').hidden, true);
  page.reply('/ws/dashboard', () => ({}));
  await page.reconnect();
  assert.equal(page.$('#sessionsEmpty').hidden, false);
  assert.match(page.text('#sessionsEmpty'), /^No sessions connected/);
  await page.receive({ type: 'session_connected', session: session() });
  assert.equal(page.$('#sessionsEmpty').hidden, true);
});

test('choosing a session opens its conversation and keeps the row', async () => {
  const page = await openDashboard({ width: 390, sessions: [session(), session({ id: 's2' })] });
  page.state.unread = { s1: 2, s2: 1 };
  refresh('sessions');
  const seen: unknown[] = [];
  onView('chat', () => seen.push(page.state.selectedSession));
  const before = row(page, 's2');
  await page.click('[data-id="s2"] .row-name');
  assert.equal(page.state.selectedSession, 's2');
  assert.equal(conversationVisible(), true);
  assert.deepEqual(seen, ['s2'], 'the conversation that opens is already the chosen one');
  assert.deepEqual(page.state.unread, { s1: 2, s2: 0 });
  same(row(page, 's2'), before, 'a new row would break off a double click');
  assert.deepEqual(rowsOf(page).map((r) => r.classList.contains('sel')), [false, true]);
  assert.deepEqual(rowsOf(page).map((r) => r.querySelector('.row-name').getAttribute('aria-current')), [null, 'true']);
});

test('an unsaved routine edit keeps the chosen session', async () => {
  const page = await openEditor({ sessions: [session(), session({ id: 's2' })] });
  await page.click('[data-id="s1"]');
  page.state.unread.s2 = 1;
  await page.click('#routinesButton');
  await rename(page, 'Changed');
  page.answer(false);
  await page.click('[data-id="s2"]');
  assert.deepEqual([page.state.selectedSession, page.state.unread.s2, page.state.view], ['s1', 1, 'routines']);
  assert.equal(page.document.querySelectorAll('.row.sel').length, 0, 'only the button of Routines is marked while they are open');
  page.answer(true);
  await page.click('[data-id="s2"]');
  assert.deepEqual([page.state.selectedSession, page.state.view], ['s2', 'chat']);
});

test('a session that is waited for is chosen when it shows up', async () => {
  const page = await openDashboard({ sessions: [session()] });
  page.state.pendingSelect = 'codex:t1';
  await page.receive(updated({}));
  assert.equal(page.state.selectedSession, null);
  await page.receive({ type: 'session_connected', session: session({ id: 'codex:t1', agentKind: 'codex' }) });
  assert.equal(page.state.selectedSession, 'codex:t1');
  assert.equal(page.state.pendingSelect, null);
  page.state.pendingSelect = 's1';
  await page.receive({ type: 'sessions_list', sessions: [session()] });
  assert.equal(page.state.selectedSession, 's1');
});

test('a row that is drawn again keeps the focus', async () => {
  const page = await openDashboard({ sessions: [session({ agentKind: 'codex', closable: true }), session({ id: 's2' })] });
  row(page, 's1').querySelector('.row-name').focus();
  await page.receive(updated({ agentKind: 'codex', closable: true, status: 'working' }));
  same(page.document.activeElement, row(page, 's1').querySelector('.row-name'));
  row(page, 's1').querySelector('.row-close').focus();
  await page.click(row(page, 's1').querySelector('.row-close'));
  same(page.document.activeElement, row(page, 's1').querySelector('.row-close.armed'));
});

test('closing takes a second click between 0.4 and 3 seconds after the first', () => {
  assert.equal(closeStep(null, 1000), 'arm');
  assert.equal(closeStep(1000, 1200), 'wait');
  assert.equal(closeStep(1000, 1400), 'close');
  assert.equal(closeStep(1000, 3999), 'close');
  assert.equal(closeStep(1000, 4000), 'arm');
});

test('only a session that can be closed has the button, and it asks once more', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const page = await openDashboard({ language: 'ko', sessions: [session({ id: 'codex:t1', agentKind: 'codex', closable: true }), session({ id: 's2' })] });
  page.reply('/api/codex/threads/close', () => { throw new Error('offline'); });
  const button = () => row(page, 'codex:t1').querySelector('.row-close');
  const closed = () => page.calls.filter((c) => c.url === '/api/codex/threads/close').map((c) => [c.method, c.body]);
  same(row(page, 's2').querySelector('.row-close'), null);
  assert.equal(button().title, '닫기(Codex 기록에는 남습니다)');
  await page.click(button());
  assert.equal(button().textContent.trim(), '닫을까요?');
  tc.mock.timers.tick(399);
  await page.click(button());
  assert.deepEqual(closed(), []);
  tc.mock.timers.tick(2601);
  assert.equal(button().textContent.trim(), '', 'nobody confirmed for 3 seconds');
  await page.click(button());
  tc.mock.timers.tick(400);
  await page.click(button());
  assert.deepEqual(closed(), [['POST', { sessionId: 'codex:t1' }]]);
  assert.equal(button().textContent.trim(), '');
  assert.equal(page.state.selectedSession, null, 'the button does not choose the session');
});

const dragEvent = (page: any, type: string, y = 0) => {
  const event = new page.window.Event(type, { bubbles: true, cancelable: true });
  return Object.assign(event, { clientY: y, dataTransfer: { setData() {} } });
};
const drag = async (page: any, id: string, over: string, y: number) => {
  for (const r of rowsOf(page)) r.getBoundingClientRect = () => ({ top: 100, height: 40 });
  row(page, id).querySelector('.row-grip').dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }));
  row(page, id).dispatchEvent(dragEvent(page, 'dragstart'));
  return row(page, over).querySelector('.row-sub').dispatchEvent(dragEvent(page, 'dragover', y));
};
const drop = (page: any, id: string, over: string, y: number) => {
  row(page, over).dispatchEvent(dragEvent(page, 'drop', y));
  row(page, id).dispatchEvent(dragEvent(page, 'dragend'));
};

test('rows are reordered by their handle', async () => {
  const page = await openDashboard({ sessions: ['a', 'b', 'c'].map((id) => session({ id, name: id })) });
  const moved = row(page, 'c');
  moved.dispatchEvent(dragEvent(page, 'dragstart'));
  assert.equal(moved.classList.contains('dragging'), false, 'only the handle starts a drag');
  await page.click(moved.querySelector('.row-grip'));
  assert.equal(page.state.selectedSession, null);
  assert.equal(await drag(page, 'c', 'a', 105), false);
  assert.equal(moved.getAttribute('draggable'), 'true');
  assert.deepEqual(rowsOf(page).map((r) => r.classList.contains('drop-before')), [true, false, false]);
  await page.receive(updated({ id: 'c', name: 'c', status: 'working' }));
  same(row(page, 'c'), moved, 'an update does not break off the drag');
  drop(page, 'c', 'a', 105);
  assert.deepEqual(ids(page), ['c', 'a', 'b']);
  assert.deepEqual(stored(page, META).order, ['c', 'a', 'b']);
  assert.match(row(page, 'c').textContent, /Working/);
  assert.equal(page.document.querySelectorAll('.dragging, .drop-before, .drop-after, [draggable="true"]').length, 0);

  await drag(page, 'c', 'a', 135);
  assert.equal(row(page, 'a').classList.contains('drop-after'), true);
  drop(page, 'c', 'a', 135);
  assert.deepEqual(ids(page), ['a', 'c', 'b']);
  await drag(page, 'a', 'a', 135);
  drop(page, 'a', 'a', 135);
  assert.deepEqual(ids(page), ['a', 'c', 'b']);
  assert.equal(row(page, 'a').dispatchEvent(dragEvent(page, 'dragover')), true, 'something else is dragged over the list');
});

test('the drop line goes away with the session that was dragged', async () => {
  const page = await openDashboard({ sessions: ['a', 'b', 'c'].map((id) => session({ id, name: id })) });
  await drag(page, 'c', 'a', 105);
  await page.receive({ type: 'session_disconnected', sessionId: 'c' });
  assert.equal(page.state.dragging, null);
  assert.equal(page.document.querySelectorAll('.drop-before, .drop-after').length, 0);
});

test('reordering keeps the place of a session that is away for a moment', async () => {
  const page = await openDashboard({ sessions: ['a', 'c', 'd'].map((id) => session({ id, name: id })), storage: { [META]: { names: {}, order: ['a', 'b', 'c'] } } });
  await drag(page, 'd', 'a', 135);
  drop(page, 'd', 'a', 135);
  assert.deepEqual(ids(page), ['a', 'd', 'c']);
  await page.receive({ type: 'session_connected', session: session({ id: 'b', name: 'b' }) });
  assert.deepEqual(ids(page), ['a', 'd', 'b', 'c']);
});
