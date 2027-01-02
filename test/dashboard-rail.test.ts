import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDashboard, session } from './helpers/dashboard.js';
import { openChanged } from './helpers/editor.js';
import { callOf, openRoutines, sddRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { flashTitle, notify } from '../src/dashboard/js/notifications.js';
// @ts-expect-error plain browser module without types
import { conversationVisible, setRail } from '../src/dashboard/js/views.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REST = 400;
const TITLE = 'Claude Alarm';

// Clicks are not taken right after the notifications have changed, so every test says when time passes.
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 23, 13, 0).getTime() });
const wait = (ms = REST) => mock.timers.tick(ms);

const two = () => [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })];
const ask = (requestId: string, over: object = {}) => ({
  type: 'permission_request', sessionId: 's1', requestId, toolName: 'Bash', description: 'List files',
  inputPreview: '{"command":"ls"}', timestamp: Date.now(), ...over,
});
const resolved = (requestId: string, state: string) => ({ type: 'permission_resolved', sessionId: 's1', requestId, state });
const told = (title: string, over: object = {}) => ({ type: 'notification', sessionId: 's1', title, message: 'text', level: 'info', timestamp: Date.now(), ...over });
const question = (requestId: string, over: object = {}) => ({
  type: 'question', sessionId: 's1', requestId, questions: [{ id: 'q', question: 'Which?', allowOther: true }], timestamp: Date.now(), ...over,
});
const speak = (setting: string) => ({ type: 'language', setting });
const limits = (over: object) => ({ type: 'usage_limits', limits: { claude: null, codex: null, gemini: null, ...over } });
const list = (...workflows: object[]) => ({ type: 'workflows_list', workflows });

const clean = (el: any) => el.textContent.replace(/\s+/g, ' ').trim();
// Like innerText: what stands in different elements is not read as one word.
const words = (el: any): string => [...el.childNodes].map((node: any) => (node.nodeType === 3 ? node.data : words(node))).join(' ').replace(/\s+/g, ' ').trim();
const all = (page: any, selector: string): any[] => [...page.document.querySelectorAll(selector)];
const notes = (page: any) => all(page, '#notesList > li');
const titles = (page: any) => all(page, '#notesList [data-act="open"]').map(clean);
const act = (page: any, at: number, name: string) => notes(page)[at].querySelector('[data-act="' + name + '"]');
const newOnes = (page: any) => (page.$('#notesCount').hidden ? null : page.text('#notesCount'));
const verdicts = (page: any) => page.sent.filter((m: any) => m.type === 'permission_response').map((m: any) => [m.requestId, m.behavior]);
const press = (page: any, target: any) => { wait(); return page.click(target); };
// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const focused = (page: any) => page.document.activeElement;

// The browser gives the focus with the mousedown, unless that is prevented.
const mouseEvent = (page: any, type: string) => new page.window.MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 });
const down = (page: any, target: any) => {
  target.dispatchEvent(mouseEvent(page, 'pointerdown'));
  if (target.dispatchEvent(mouseEvent(page, 'mousedown'))) target.closest('button, [tabindex]')?.focus();
};
const up = (page: any, target: any) => target.dispatchEvent(mouseEvent(page, 'click'));
const mouse = (page: any, target: any) => { down(page, target); up(page, target); };

async function open(over: any = {}) {
  const page = await openDashboard({ language: 'en', sessions: two(), ...over });
  await page.click('[data-id="s1"]');
  return page;
}

test('the usage table turns red at 90% and says how old an old reading is', async () => {
  const page = await openDashboard({ language: 'ko' });
  const now = Date.now();
  await page.receive({ type: 'usage_limits', limits: {
    claude: { fiveHour: { usedPercent: 89.4, resetsAt: now + 3_600_000 }, sevenDay: { usedPercent: 90, resetsAt: now + 86_400_000 }, updatedAt: now - 12 * 60_000 },
    codex: { fiveHour: { usedPercent: 95, resetsAt: now - 1 }, updatedAt: now }, gemini: null } });
  assert.deepEqual([...page.$('#rail .usage').querySelectorAll('.hot')].map((n: any) => n.textContent), ['90%']);
  assert.match(page.text('#rail .usage'), /초기화됨/);
  assert.match(page.text('#rail .usage'), /마지막으로 읽음: Claude 12분 전/);
  assert.doesNotMatch(page.text('#rail .usage'), /Gemini/);
});

// The declarations of the rule that starts a line with exactly this selector, outside of any @media.
const styles = (sheet: string, selector: string) => {
  const css = fs.readFileSync(new URL('../src/dashboard/css/' + sheet, import.meta.url), 'utf8');
  return css.split('\n').find((line) => line.startsWith(selector + ' {')) ?? '';
};

test('the usage stays at the top and the column scrolls below it', async () => {
  const page = await openDashboard();
  assert.deepEqual([...page.$('#railBody').children].map((el: any) => el.id), ['stepForm', 'steps', 'context', 'workflows', 'notes']);
  same(page.$('#railBody').previousElementSibling, page.$('#rail .usage'));
  assert.match(styles('layout.css', '.rail-scroll'), /flex: 1; min-height: 0; overflow-y: auto;/);
  assert.match(styles('layout.css', '.rail .usage'), /flex: none;.*border-bottom: 1px solid var\(--border\);/);
  assert.match(styles('layout.css', '.side .usage'), /display: none;/);
  assert.match(styles('rail.css', '#notesButton'), /display: none;/);
});

// Layout cannot be tried without a browser. This pins what makes the messages end where the message box ends.
test('the conversation is as wide as the message box, and its text and tables share a width limit', () => {
  assert.doesNotMatch(styles('layout.css', '.col'), /max-width/);
  assert.match(styles('layout.css', '.stream .col'), /padding-right: calc\(var\(--gut\) - 100cqw \+ 100%\);/);
  assert.match(styles('chat.css', '.talk'), /container-type: inline-size;/);
  assert.match(styles('chat.css', '.ent .md > :not(pre)'), /max-width: var\(--line\);/);
});

test('a long name in the column is cut, and what stands beside it stays whole', () => {
  for (const selector of ['.wf-name', '.wf-session', '.wf-line > span:first-child']) {
    assert.match(styles('rail.css', selector), /overflow: hidden;.*text-overflow: ellipsis; white-space: nowrap;/, selector);
  }
  assert.match(styles('rail.css', '.wf-side'), /flex: none;/);
  assert.doesNotMatch(styles('rail.css', '.note-text'), /ellipsis|hidden/, 'a request is read before it is allowed');
});

const usageRows = (page: any, where = '#rail') => all(page, where + ' .usage tr').map((row) => [...row.children].map(clean));

test('the usage table has one line for each AI', async () => {
  const page = await openDashboard({ language: 'en' });
  const now = Date.now();
  const week = now + 3 * DAY;
  await page.receive(limits({
    gemini: { fiveHour: { usedPercent: 4.2, resetsAt: now + 2 * HOUR }, sevenDay: { usedPercent: 4, resetsAt: null }, updatedAt: now },
    codex: { sevenDay: { usedPercent: 140, resetsAt: week }, updatedAt: now },
    claude: { fiveHour: { usedPercent: 42.4, resetsAt: now + HOUR }, sevenDay: { usedPercent: -3, resetsAt: week }, updatedAt: now },
  }));
  const rows = [
    ['Usage', '5h', 'Resets', 'Week'],
    ['Claude', '42%', '14:00', '0%'],
    ['Codex', '', '', '100%'],
    ['Gemini', '4%', '15:00', '4%'],
  ];
  assert.deepEqual(usageRows(page), rows);
  assert.deepEqual(usageRows(page, '#side'), rows, 'the same below the list, where the column is folded');
  const at = (ms: number) => 'Resets ' + new Date(ms).toLocaleString('en-US');
  const tips = all(page, '#rail .usage tr')[1].querySelectorAll('td[title]');
  assert.deepEqual([...tips].map((cell: any) => cell.title), [at(now + HOUR), at(week)]);
  assert.doesNotMatch(page.text('#rail .usage'), /Last read/);
});

test('an AI without a reading has no line, and without any there is no table', async () => {
  const page = await openDashboard({ language: 'en' });
  const now = Date.now();
  await page.receive(limits({ codex: { sevenDay: { usedPercent: 5, resetsAt: null }, updatedAt: now }, claude: { updatedAt: now } }));
  assert.deepEqual(usageRows(page).map(([name]) => name), ['Usage', 'Codex']);
  for (const none of [{}, { claude: { updatedAt: now } }]) {
    await page.receive(limits(none));
    assert.deepEqual(all(page, '.usage').map((el) => el.childNodes.length), [0, 0]);
  }
});

test('the usage table follows the clock', async () => {
  const page = await openDashboard({ language: 'en' });
  const now = Date.now();
  await page.receive(limits({
    claude: { fiveHour: { usedPercent: 97, resetsAt: now + 9 * MINUTE }, sevenDay: { usedPercent: 91, resetsAt: now + 11 * MINUTE }, updatedAt: now },
    codex: { fiveHour: { usedPercent: 1, resetsAt: null } },
  }));
  assert.deepEqual(usageRows(page)[1], ['Claude', '97%', '13:09', '91%']);
  assert.match(page.text('#rail .usage'), /Last read: Codex unknown$/);
  wait(9 * MINUTE + 30_000);
  assert.deepEqual(usageRows(page)[1], ['Claude', 'reset', '', '91%']);
  assert.match(page.text('#rail .usage'), /Last read: Codex unknown$/, 'ten minutes are not over');
  wait(2 * MINUTE);
  assert.deepEqual(usageRows(page)[1], ['Claude', 'reset', '', 'reset']);
  assert.deepEqual(all(page, '#rail .usage .hot').length, 0);
  assert.match(page.text('#rail .usage'), /Last read: Claude 11m ago · Codex unknown$/);
});

const contextText = (page: any) => (page.$('#context').hidden ? null : words(page.$('#context')));

test('the context of the chosen session: tokens, their change, what is left and the advice', async () => {
  const page = await openDashboard({
    language: 'en',
    sessions: [
      session({ id: 's1', contextTokens: 312_000, contextTokensDelta: 4_120, control: { busy: false, compactAt: 967_000, redFrom: 773_600 } }),
      session({ id: 's2', name: 'two', contextTokens: 30_000, contextTokensDelta: -180_000 }),
      session({ id: 's3', name: 'three' }),
    ],
  });
  assert.equal(contextText(page), null, 'no session is chosen');
  await page.click('[data-id="s1"]');
  assert.equal(contextText(page), 'Context 312k Auto-compact at 967k, 68% left +4k since the last update');
  assert.equal(page.$('#context [title]').title, '312,000 tokens');
  assert.equal(page.$('#context .bar i').style.width, '32%');
  assert.equal(all(page, '#context .near').length, 0);

  await page.receive({ type: 'session_updated', session: session({ id: 's1', contextTokens: 870_300, control: { busy: false, advice: 'clear', compactAt: 967_000, redFrom: 773_600 } }) });
  assert.equal(contextText(page), 'Context 870k Auto-compact at 967k, 10% left Advisor suggests /clear');
  assert.match(page.text('[data-id="s1"]'), /10% left/, 'the same as in the list');
  assert.ok(all(page, '#context .near').length > 0);

  await page.click('[data-id="s2"]');
  assert.equal(contextText(page), 'Context 30k \u2212180k since the last update');
  assert.equal(all(page, '#context .bar').length, 0);
  await page.click('[data-id="s3"]');
  assert.equal(contextText(page), null, 'its tokens are not known');
  assert.equal(page.$('#context').childNodes.length, 0);
});

test('the context is there only with the conversation', async () => {
  const page = await openDashboard({ language: 'ko', sessions: [session({ contextTokens: 96_000 })], features: ['flow'] });
  await page.click('[data-id="s1"]');
  for (const name of ['new', 'routines', 'settings']) {
    assert.equal(contextText(page), '컨텍스트 96k');
    await page.click('#' + name + 'Button');
    assert.equal(contextText(page), null, name);
    await page.click('#' + name + 'View [data-close]');
  }
  await page.drop();
  await page.reconnect();
  await page.receive({ type: 'sessions_list', sessions: [] });
  assert.equal(contextText(page), '컨텍스트 96k', 'a restarted hub does not know the session yet');
  await page.receive({ type: 'session_disconnected', sessionId: 's1' });
  assert.equal(contextText(page), null);
  await page.receive({ type: 'session_connected', session: session({ contextTokens: 97_000 }) });
  assert.equal(contextText(page), null);
  await page.receive(ask('r1'));
  assert.equal(contextText(page), '컨텍스트 97k', 'the request has chosen its session');
});

const running = (over: object = {}) => ({
  runId: 'wf_a-1', name: 'law-secretary-demo-build', status: 'running', sessionId: 's1', session: 'meeting-notes-b4',
  phases: [{ title: 'Backend core', started: 18, finished: 18 }, { title: 'Backend law', started: 3, finished: 1 }, { title: 'Frontend', started: 0, finished: 0 }, { title: 'Demo', started: 0, finished: 0 }],
  currentPhase: 'Backend law', agentsStarted: 21, agentsFinished: 19, runningLabels: ['T10 implement', 'T11 review'],
  outputTokens: 2_912_000, cacheReadTokens: 10, cacheCreationTokens: 5, targetRepo: 'C:\\workspace\\law-secretary',
  startedAt: Date.now() - 58 * MINUTE, ...over,
});
const finished = (over: object = {}) => ({
  runId: 'wf_f-1', name: 'f', status: 'completed', sessionId: 's1', session: 'meeting-notes-b4',
  phases: [], agentsStarted: 3, agentsFinished: 3, runningLabels: [], ...over,
});
const today = (hours: number, minutes: number) => new Date(2026, 11, 23, hours, minutes).getTime();
const runs = (page: any) => all(page, '#workflowsList > li');

test('a running workflow tells its target, phase, progress, agents and tokens', async () => {
  const page = await openDashboard({ language: 'en' });
  assert.equal(page.$('#workflows').hidden, true);
  await page.receive(list(running()));
  assert.equal(page.$('#workflows').hidden, false);
  assert.equal(words(page.$('#workflows')), 'Workflows law-secretary-demo-build meeting-notes-b4 → law-secretary (guess) '
    + 'Backend law phase 2/4 19/21 · 58m ▶ T10 implement · T11 review 2.9M out');
  assert.equal(page.$('#workflows .bar i').style.width, '90%');
  assert.deepEqual(all(page, '#workflows [title]').map((el) => el.title), ['C:\\workspace\\law-secretary', 'cache read 10, cache write 5']);
  wait(2 * MINUTE);
  assert.match(words(page.$('#workflows')), /19\/21 · 1h 0m/, 'the time goes on without a message');

  await page.receive({ type: 'session_connected', session: session({ id: 's1', name: 'known' }) });
  assert.match(words(page.$('#workflows')), /known → law-secretary/);
  await page.receive(speak('ko'));
  assert.match(words(page.$('#workflows')), /^워크플로 .*law-secretary \(추정\) Backend law 2\/4단계 19\/21 · 1시간 0분 .*출력 2\.9M$/);
});

test('a workflow leaves out what is not known', async () => {
  const page = await openDashboard({ language: 'en' });
  const bare = { targetRepo: undefined, runningLabels: [], outputTokens: undefined, cacheReadTokens: undefined, cacheCreationTokens: undefined, phases: [], currentPhase: undefined };
  await page.receive(list(running(bare)));
  assert.equal(words(page.$('#workflowsList')), 'law-secretary-demo-build meeting-notes-b4 19/21 · 58m');
  await page.receive(list(running({ ...bare, agentsStarted: 0, agentsFinished: 0, startedAt: undefined })));
  assert.equal(words(page.$('#workflowsList')), 'law-secretary-demo-build meeting-notes-b4 0/0');
  assert.equal(page.$('#workflows .bar i').style.width, '0%');
  await page.receive(list());
  assert.equal(page.$('#workflows').hidden, true);
});

test('finished workflows: how each ended, when and how long it took, five at most and for twelve hours', async () => {
  const page = await openDashboard({ language: 'en' });
  await page.receive(list(
    finished({ runId: 'a', name: 'done-a', durationMs: 41 * MINUTE, finishedAt: today(12, 41) }),
    finished({ runId: 'b', name: 'fail-b', status: 'failed', durationMs: 4600, finishedAt: today(12, 57), error: 'Error: boom\nat x' }),
    finished({ runId: 'c', name: 'kill-c', status: 'killed', startedAt: today(12, 56) - 3000, finishedAt: today(12, 56) }),
    finished({ runId: 'd', name: 'stop-d', status: 'stopped', startedAt: today(12, 56) - 3000, finishedAt: today(12, 56) }),
  ));
  assert.deepEqual(runs(page).map(clean), ['✓ done-a 12:41 · 41m', '✗ fail-b 12:57 · 5s', '■ kill-c 12:56 · 3s · killed', '■ stop-d 12:56 · 3s · stopped']);
  assert.deepEqual(runs(page).map((row) => row.title), ['', '✗ fail-b · 12:57 · 5s · Error: boom', '', '']);

  const many = Array.from({ length: 7 }, (_, i) => finished({ runId: 'n' + i, name: 'n' + i, durationMs: 1000, finishedAt: today(12, i) }));
  await page.receive(list(running(), ...many));
  assert.equal(runs(page).length, 6);
  await page.receive(list(finished({ durationMs: 1000, finishedAt: Date.now() - 12 * HOUR + MINUTE })));
  assert.equal(page.$('#workflows').hidden, false);
  wait(2 * MINUTE);
  assert.equal(page.$('#workflows').hidden, true);
});

test('texts of a workflow are text', async () => {
  const page = await openDashboard({ language: 'en' });
  await page.receive(list(
    running({ name: '<b>x</b>', session: '<i>s</i>', currentPhase: '<u>p</u>', phases: [{ title: '<u>p</u>' }], runningLabels: ['<i>y</i>'], targetRepo: 'C:\\q"x' }),
    finished({ name: 'f', status: 'failed', finishedAt: today(12, 57), durationMs: 4600, error: 'bad "x" onmouseover="alert(1)"' }),
  ));
  assert.equal(all(page, '#workflowsList :is(u, [onmouseover])').length, 0);
  assert.match(words(page.$('#workflowsList')), /<b>x<\/b> <i>s<\/i> → q"x .*<u>p<\/u> phase 1\/1 .*<i>y<\/i>/);
  assert.equal(page.$('.wf-target').title, 'C:\\q"x');
  assert.equal(runs(page)[1].title, '✗ f · 12:57 · 5s · bad "x" onmouseover="alert(1)"');
});

test('a folded column counts new notifications until it is opened', async () => {
  const page = await open({ width: 1024 });
  const count = () => newOnes(page);
  assert.equal(count(), null);
  await page.receive(told('a'));
  await page.receive({ type: 'reply_from_session', sessionId: 's2', content: 'hello', timestamp: Date.now() });
  assert.equal(count(), '2');
  assert.equal(page.text('#notesButton'), 'Notifications 2');
  await page.click('#notesButton');
  assert.equal(page.$('#app').dataset.rail, 'open');
  assert.equal(count(), null);
  assert.deepEqual(titles(page), ['Reply', 'a']);
  await page.receive(told('b'));
  assert.equal(count(), null, 'it is seen as it comes');
  await page.click('#railClose');
  await page.receive(told('c'));
  assert.equal(count(), '1');
  page.window.happyDOM.setViewport({ width: 1440 });
  assert.equal(page.state.notifications.every((n: any) => n.seen), true, 'beside the conversation it is always seen');
  await page.receive(told('d'));
  page.window.happyDOM.setViewport({ width: 1024 });
  assert.equal(count(), null);
});

test('the notifications open from the list of a phone, and closing leads back', async () => {
  const page = await openDashboard({ width: 390, sessions: two(), language: 'en' });
  const button = page.$('#notesButton');
  // happy-dom has no layout.
  for (const [at, top] of [['#railBody', 60], ['#notes', 400]] as const) Object.defineProperty(page.$(at), 'offsetTop', { value: top });
  button.focus();
  await page.click(button);
  assert.equal(page.$('#railBody').scrollTop, 340, 'the newest one is in sight');
  assert.equal(page.$('#app').dataset.rail, 'open');
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  same(focused(page), page.$('#railClose'));
  await page.click('#railClose');
  assert.deepEqual([page.$('#app').dataset.rail, page.$('#app').dataset.pane], ['closed', 'list']);
  same(focused(page), button);
  await page.click('[data-id="s1"]');
  await page.click('#railOpen');
  assert.equal(page.$('#railBody').scrollTop, 0);
  await page.click('#railClose');
  same(focused(page), page.$('#railOpen'));
});

test('allow and deny in a notification still answer the request', async () => {
  const page = await open();
  await page.click('#settingsButton');
  await page.receive(ask('r1'));
  await page.receive(ask('r2', { sessionId: 's2' }));
  assert.deepEqual(all(page, '#notesList .btn').map(clean), ['Allow', 'Deny', 'Allow', 'Deny']);
  await press(page, act(page, 1, 'allow'));
  await press(page, act(page, 0, 'deny'));
  assert.deepEqual(page.sent.slice(-2), [
    { type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' },
    { type: 'permission_response', sessionId: 's2', requestId: 'r2', behavior: 'deny' },
  ]);
  assert.deepEqual(titles(page), []);
  assert.equal(page.$('#settingsView').hidden, false, 'the view stays');
});

test('a notification goes once its request was answered, and says when nobody answered in time', async () => {
  const page = await open();
  const outcomes = () => all(page, '.note-outcome').map(clean);
  const other = { sessionId: 's2' };
  const ends = [
    { type: 'permission_response', requestId: 'r0', behavior: 'allow', ...other },
    { type: 'permission_response', requestId: 'r1', behavior: 'deny', ...other },
    { ...resolved('r2', 'resolved'), ...other },
    { ...resolved('r3', 'dismissed'), ...other },
  ];
  for (const end of ends) {
    await page.receive(ask(end.requestId, other));
    assert.equal(all(page, '#notesList .btn').length, 2);
    await page.receive(end);
    assert.deepEqual(titles(page), [], JSON.stringify(end));
  }
  await page.receive({ type: 'permission_pending', requests: [ask('r3', { ...other, restored: true })] });
  assert.equal(all(page, '#notesList .btn').length, 2, 'the answer never arrived, so it waits once more');
  await page.receive({ type: 'permission_pending', requests: [] });
  assert.deepEqual([outcomes(), all(page, '#notesList .btn').length], [['Expired'], 0]);
  await press(page, '#notesClear');

  await page.receive(ask('c1', { ...other, choices: [{ id: '0', label: 'Allow once' }] }));
  assert.equal(notes(page)[0].querySelectorAll('.btn, .note-outcome').length, 0, 'the choices are in the conversation');
});

test('opening a session takes its notifications away', async () => {
  const fill = async (page: any) => {
    await page.receive({ type: 'reply_from_session', sessionId: 's2', content: 'hello', timestamp: Date.now() });
    await page.receive(told('for two', { sessionId: 's2' }));
    await page.receive(told('for one'));
    await page.receive(ask('r1', { sessionId: 's2' }));
    assert.deepEqual(titles(page), ['Permission request', 'for one', 'for two', 'Reply']);
  };
  const ways: [string, (page: any) => any][] = [
    ['the row in the list', (page) => page.click('[data-id="s2"]')],
    ['the notification', (page) => press(page, notes(page)[2])],
  ];
  for (const [way, go] of ways) {
    const page = await open();
    await fill(page);
    await go(page);
    assert.equal(page.state.selectedSession, 's2', way);
    assert.deepEqual(titles(page), ['for one'], way);
    await page.click('#settingsButton');
    assert.deepEqual(titles(page), ['Permission request', 'for one'], 'only the request still waits');
  }
});

test('what the conversation in sight shows does not become a notification', async () => {
  const page = await open();
  const reply = (sessionId: string) => ({ type: 'reply_from_session', sessionId, content: 'hello', timestamp: Date.now() });
  await page.receive(reply('s1'));
  await page.receive(ask('r1'));
  await page.receive(question('q1'));
  assert.deepEqual(titles(page), []);
  await page.receive(told('only told here'));
  assert.deepEqual(titles(page), ['only told here']);

  await page.click('#settingsButton');
  await page.receive(reply('s1'));
  await page.receive(ask('r2'));
  await page.receive(question('q2'));
  assert.deepEqual(titles(page), ['Question', 'Permission request', 'Reply', 'only told here', 'Question', 'Permission request']);
  await page.receive({ type: 'question_resolved', sessionId: 's1', requestId: 'q2', state: 'answered', answers: { q: 'x' }, source: 'telegram' });
  assert.deepEqual(titles(page), ['Permission request', 'Reply', 'only told here', 'Question', 'Permission request'], 'answered somewhere else');
  await page.click('#settingsView [data-close]');
  assert.deepEqual(titles(page), [], 'the conversation is back');
  await page.click('#settingsButton');
  assert.deepEqual(titles(page), ['Permission request', 'Question', 'Permission request'], 'r2, q1 and r1 still wait');
});

test('what only a notification tells stays until it has been on the screen', async () => {
  for (const width of [1024, 390]) {
    const page = await openDashboard({ width, language: 'en', sessions: two() });
    const count = () => newOnes(page);
    await page.click('[data-id="s1"]');
    await page.receive(told('build finished', { sessionId: 's2' }));
    await page.receive({ type: 'reply_from_session', sessionId: 's2', content: 'hello', timestamp: Date.now() });
    assert.equal(count(), '2');
    await page.click('[data-id="s2"]');
    assert.deepEqual([titles(page), count()], [['build finished'], '1'], String(width));
    await page.click('#railOpen');
    assert.deepEqual([titles(page), count()], [['build finished'], null]);
    await page.click('#railClose');
    assert.deepEqual(titles(page), []);
  }
});

test('the note about requests found after a reconnect goes when none of them waits any more', async () => {
  const page = await open();
  await page.receive({ type: 'permission_pending', requests: [ask('r1', { sessionId: 's2' }), ask('r2', { sessionId: 's2' })] });
  assert.deepEqual(titles(page), ['2 permission request(s) waiting']);
  await page.receive({ ...resolved('r1', 'resolved'), sessionId: 's2' });
  assert.equal(notes(page).length, 1);
  await page.receive({ ...resolved('r2', 'expired'), sessionId: 's2' });
  assert.deepEqual(titles(page), []);

  const first = await openDashboard({ language: 'en', sessions: two() });
  await first.receive({ type: 'permission_pending', requests: [ask('r1')] });
  assert.deepEqual([first.state.selectedSession, titles(first)], ['s1', []], 'its session was opened for it');
  await first.click('#settingsButton');
  assert.deepEqual(titles(first), ['1 permission request(s) waiting']);
});

test('a request that was seen but not answered is told again elsewhere', async () => {
  const page = await open({ width: 1024 });
  await page.receive(ask('r1'));
  assert.deepEqual([titles(page), newOnes(page)], [[], null]);
  for (const [away, back] of [['#settingsButton', '#settingsView [data-close]'], ['[data-id="s2"]', '[data-id="s1"]']]) {
    await page.click(away);
    assert.deepEqual([titles(page), newOnes(page)], [['Permission request'], null], away);
    await page.click(back);
    assert.deepEqual(titles(page), [], back);
  }
  await page.click('#settingsButton');
  await page.receive(resolved('r1', 'resolved'));
  assert.deepEqual(titles(page), []);
});

test('a dismissed request stays away, and clearing all leaves alone what is not shown', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(told('x'));
  await page.click('#notesClear');
  assert.deepEqual(titles(page), []);
  await page.click('[data-id="s2"]');
  assert.deepEqual(titles(page), ['Permission request'], 'it was not shown');
  for (const gone of ['[data-act="dismiss"]', '#notesClear']) {
    await page.click(gone);
    await page.click('[data-id="s1"]');
    await page.receive(ask('after ' + gone));
    await page.click('#settingsButton');
    assert.equal(notes(page).length, 1, 'only the one that has come since');
  }
});

test('a request that expired in sight is not told, one that expired elsewhere says so', async () => {
  const page = await open();
  const outcomes = () => all(page, '.note-outcome').map(clean);
  await page.receive(ask('r1'));
  await page.receive(resolved('r1', 'expired'));
  await page.click('#settingsButton');
  assert.deepEqual(titles(page), []);
  await page.receive(ask('r2'));
  await page.receive(resolved('r2', 'expired'));
  assert.deepEqual([titles(page), outcomes()], [['Permission request'], ['Expired']]);
  await page.click('[data-id="s1"]');
  await page.click('#settingsButton');
  assert.deepEqual(titles(page), [], 'its session was opened');
  await page.receive({ type: 'permission_pending', requests: [ask('r1')] });
  assert.deepEqual([titles(page), outcomes()], [['Permission request'], []], 'it waits once more');
});

test('the list of a phone and the opened column count as elsewhere', async () => {
  const page = await open({ width: 390 });
  await page.receive(ask('r1'));
  for (const [away, back] of [['#back', '[data-id="s1"]'], ['#railOpen', '#railClose']]) {
    assert.deepEqual(titles(page), []);
    await page.click(away);
    assert.deepEqual([titles(page), newOnes(page)], [['Permission request'], null], away);
    await page.click(back);
  }
  assert.deepEqual(titles(page), []);
});

test('of what was answered only the newest notes are kept to come back', async () => {
  const page = await open();
  await page.receive(ask('waits', { sessionId: 's2' }));
  for (let no = 0; no < 60; no++) {
    await page.receive(ask('r' + no, { sessionId: 's2' }));
    await page.receive({ ...resolved('r' + no, 'resolved'), sessionId: 's2' });
  }
  await page.receive(told('after them'));
  assert.deepEqual(titles(page), ['after them', 'Permission request'], 'what waits stays');
  assert.equal(page.state.notifications.length, 52);
  await page.receive({ type: 'permission_pending', requests: [ask('waits', { sessionId: 's2' }), ask('r59', { sessionId: 's2' })] });
  assert.equal(notes(page).length, 3, 'the answer never arrived');
});

test('a question that is still open after a reload stands in the notifications without a flash', async () => {
  const { type, ...asked } = question('q1');
  const greet = () => [{ type: 'questions_pending', requests: [{ ...asked, sending: false }] }];
  const before = await openDashboard({ language: 'en', sessions: two(), greet });
  const stored = before.window.localStorage.getItem('claude-alarm-messages');
  const page = await openDashboard({ language: 'en', sessions: two(), greet, storage: { 'claude-alarm-messages': stored } });
  assert.deepEqual(titles(page), ['1 question(s) waiting']);
  assert.equal(page.state.flash, null);
  await press(page, '#notesClear');
  await page.drop();
  await page.reconnect();
  assert.deepEqual(titles(page), [], 'it was dismissed');
});

test('a question and what was found after a reconnect follow the same rule', async () => {
  const { type, ...found } = question('q2');
  const ways: [object, string, object][] = [
    [question('q1'), 'Question', { type: 'question_resolved', sessionId: 's1', requestId: 'q1', state: 'answered' }],
    [{ type: 'questions_pending', requests: [{ ...found, sending: false }] }, '1 question(s) waiting', { type: 'questions_pending', requests: [] }],
    [{ type: 'permission_pending', requests: [ask('r1')] }, '1 permission request(s) waiting', resolved('r1', 'dismissed')],
  ];
  const page = await open();
  for (const [message, title, end] of ways) {
    await page.receive(message);
    assert.deepEqual(titles(page), [], title);
    for (const away of ['#newButton', '[data-id="s2"]']) {
      await page.click(away);
      assert.deepEqual(titles(page), [title]);
      await page.click('[data-id="s1"]');
      assert.deepEqual(titles(page), [], title);
    }
    await page.click('#settingsButton');
    await page.receive(end);
    assert.deepEqual(titles(page), [], title);
    await page.click('[data-id="s1"]');
  }
});

test('a notification shows the tool and its description letter by letter', async () => {
  const page = await open();
  await page.receive(ask('r1', { sessionId: 's2', toolName: 'mcp__files__Bash', description: 'Remove *a* and \u0060b\u0060 \u202e<i>' }));
  assert.equal(clean(notes(page)[0].querySelector('.note-text')), 'two: mcp__files__Bash: Remove *a* and \u0060b\u0060 \\u202e<i>');
  assert.ok(act(page, 0, 'allow'));
  await page.receive(told('**T**', { message: '## Done\n- *all* \u0060tests\u0060', level: 'success' }));
  assert.equal(clean(notes(page)[0].querySelector('.note-text')), 'one: Done · all tests');
});

test('a click right after the notifications have changed is not taken', async () => {
  const page = await open();
  const any = (name: string) => page.$('#notesList [data-act="' + name + '"]');
  const quiet = async (why: string) => {
    await page.click(any('allow'));
    wait(REST - 1);
    for (const name of ['allow', 'deny', 'open']) await page.click(any(name));
    await page.click(notes(page)[0]);
    wait(1);
    assert.deepEqual(verdicts(page), [], why);
    assert.equal(page.state.selectedSession, 's1', why);
  };
  await page.receive(ask('r1', { sessionId: 's2' }));
  await quiet('it has just come up under the pointer');
  await page.receive(ask('r2', { sessionId: 's2' }));
  await quiet('another one has come in above');
  assert.equal(notes(page).length, 2);
  await page.receive(told('x', { sessionId: 's2' }));
  await quiet('one without buttons has come in above');
  await page.receive(speak('ko'));
  await quiet('the texts are longer or shorter');
  await page.click(act(page, 0, 'dismiss'));
  assert.equal(notes(page).length, 2);
  await quiet('one above has gone');
  await page.receive({ type: 'permission_response', sessionId: 's2', requestId: 'r2', behavior: 'deny' });
  await quiet('the one above was answered');
  await page.receive({ type: 'session_updated', session: session({ id: 's2', name: 'two', status: 'working' }) });
  await page.receive(list(running()));
  await page.click(act(page, 0, 'allow'));
  assert.deepEqual(verdicts(page), [['r1', 'allow']], 'nothing in the list has changed');
});

test('notifications are dismissed at once, and Allow that comes up in their place is not pressed', async () => {
  for (const click of [mouse, (page: any, target: any) => target.click()]) {
    const page = await open();
    await page.receive(ask('r1', { sessionId: 's2' }));
    for (const title of ['a', 'b']) await page.receive(told(title));
    for (const left of [['a', 'Permission request'], ['Permission request']]) {
      click(page, act(page, 0, 'dismiss'));
      assert.deepEqual(titles(page), left);
      click(page, act(page, left.length - 1, 'allow'));
      wait(REST - 1);
      click(page, act(page, left.length - 1, 'allow'));
      assert.deepEqual(verdicts(page), []);
    }
    wait(1);
    click(page, act(page, 0, 'allow'));
    assert.deepEqual(verdicts(page), [['r1', 'allow']]);
    await page.receive(told('c'));
    click(page, page.$('#notesClear'));
    assert.deepEqual(titles(page), []);
  }
});

test('a click right after the column has opened or something above has changed its height is not taken', async () => {
  for (const place of ['#railBody', '#stepForm', '#context', '#workflows', '#notesList']) {
    const page = await open();
    await page.receive(ask('r1', { sessionId: 's2' }));
    wait();
    page.resized(place);
    wait(REST - 1);
    mouse(page, act(page, 0, 'allow'));
    mouse(page, notes(page)[0]);
    assert.deepEqual(verdicts(page), [], place);
    wait(1);
    down(page, act(page, 0, 'allow'));
    page.resized(place);
    up(page, act(page, 0, 'allow'));
    assert.deepEqual(verdicts(page), [], place + ' while it is pressed');
    wait();
    mouse(page, act(page, 0, 'allow'));
    assert.deepEqual(verdicts(page), [['r1', 'allow']], place);
  }
});

test('a press that began before the notifications changed is not taken after the rest', async () => {
  const page = await open();
  await page.receive(ask('r1', { sessionId: 's2' }));
  wait();
  down(page, act(page, 0, 'allow'));
  await page.receive(ask('r2', { sessionId: 's2' }));
  wait(REST + 30);
  up(page, act(page, 0, 'allow'));
  assert.deepEqual(verdicts(page), []);

  await page.receive(speak('ko'));
  wait(REST - 70);
  down(page, act(page, 0, 'allow'));
  wait(120);
  up(page, act(page, 0, 'allow'));
  assert.deepEqual(verdicts(page), [], 'it began while the clicks rested');
  mouse(page, act(page, 0, 'allow'));
  assert.deepEqual(verdicts(page), [['r2', 'allow']], 'a new press is taken');
  mouse(page, notes(page)[0]);
  assert.deepEqual([notes(page).length, page.state.selectedSession], [1, 's1'], 'the next one has come up under the pointer');
});

test('the clicks of the dock and of the notifications rest apart', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  wait();
  await page.receive(told('x'));
  mouse(page, page.$('#asks .perm-allow'));
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('Allow in a notification never gets the focus from the mouse', async () => {
  const page = await open();
  await page.receive(ask('r1', { sessionId: 's2' }));
  for (const name of ['allow', 'deny']) {
    wait();
    down(page, act(page, 0, name));
    same(focused(page), page.$('#msgInput'), name);
  }
  await page.receive(ask('r2', { sessionId: 's2' }));
  down(page, act(page, 0, 'open'));
  same(focused(page), page.$('#msgInput'), 'a press that is not taken');
});

test('a control in the column that goes away does not leave its keys to a request', async () => {
  const page = await open();
  await page.receive(ask('in the dock'));
  await page.receive(told('x'));
  await page.receive(ask('r1', { sessionId: 's2' }));
  await page.receive(ask('r2', { sessionId: 's2' }));
  await page.receive(list(running()));
  const enter = async () => { wait(); await page.key('Enter'); wait(); await page.key('Escape'); };

  act(page, 0, 'deny').focus();
  await page.receive(speak('ko'));
  same(focused(page), act(page, 0, 'deny'), 'drawn anew');
  await page.receive({ type: 'permission_response', sessionId: 's2', requestId: 'r2', behavior: 'deny' });
  same(focused(page), page.$('#railBody'), 'answered elsewhere');
  await enter();
  assert.deepEqual(verdicts(page), []);

  wait();
  act(page, 0, 'dismiss').focus();
  await page.click(act(page, 0, 'dismiss'));
  same(focused(page), page.$('#railBody'), 'dismissed with the keyboard');
  await enter();

  const name = () => page.$('#workflowsList [data-act="open"]');
  name().focus();
  await page.receive(list(running({ agentsFinished: 20 })));
  same(focused(page), name(), 'the workflow has gone on');
  await page.receive(list());
  same(focused(page), page.$('#railBody'), 'the workflow is no longer on the list');
  await enter();

  page.$('#notesClear').focus();
  await page.click('#notesClear');
  same(focused(page), page.$('#railBody'), 'all are cleared');
  await enter();
  assert.deepEqual(verdicts(page), []);
});

test('the keys go on after a notification was dismissed with the mouse', async () => {
  const page = await open();
  await page.receive(ask('r1'));
  await page.receive(told('x'));
  wait();
  mouse(page, act(page, 0, 'dismiss'));
  same(focused(page), page.document.body);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [], 'not at once');
  wait();
  assert.equal(all(page, '#asks .key').every((key) => !key.hidden), true);
  await page.key('Enter');
  assert.deepEqual(verdicts(page), [['r1', 'allow']]);
});

test('without the hub a notification answers nothing', async () => {
  const page = await open();
  await page.receive(ask('r1', { sessionId: 's2' }));
  assert.equal(act(page, 0, 'allow').getAttribute('aria-disabled'), null);
  await page.drop();
  assert.equal(act(page, 0, 'allow').getAttribute('aria-disabled'), 'true');
  await press(page, act(page, 0, 'allow'));
  assert.deepEqual(verdicts(page), []);
  assert.ok(act(page, 0, 'allow'), 'it is still open');
  assert.equal(page.text('#boxError'), 'Answer not delivered: the hub is not connected');
});

test('a click on a notification or a workflow opens its session', async () => {
  for (const width of [1440, 1024, 390]) {
    const page = await openDashboard({ width, language: 'en', sessions: two() });
    await page.receive(told('for one'));
    await page.receive(told('for two', { sessionId: 's2' }));
    await page.receive(told('for nobody', { sessionId: 'gone-with-the-wind' }));
    await page.receive(list(running(), running({ runId: 'x', sessionId: 'gone' }), finished({ sessionId: 's2', finishedAt: today(12, 0) })));
    const opens = async (target: any, id: string) => {
      await page.click('#settingsButton');
      setRail(true);
      await press(page, target);
      assert.deepEqual([page.state.selectedSession, page.state.view, conversationVisible()], [id, 'chat', true], width + ' ' + id);
    };
    await opens(notes(page)[2], 's1');
    await opens(act(page, 1, 'open'), 's2');
    await opens(runs(page)[0], 's1');
    await opens(runs(page)[2].querySelector('[data-act="open"]'), 's2');

    await page.click('#settingsButton');
    await press(page, notes(page)[0]);
    await press(page, runs(page)[1]);
    assert.deepEqual([page.state.selectedSession, page.state.view], ['s2', 'settings'], 'a session that is not there');
    assert.equal(act(page, 0, 'open'), null);
    assert.match(page.text(notes(page)[0]), /gone-wit: text/);
  }
});

test('an unsaved routine edit keeps the page when a notification is clicked', async () => {
  const page = await openChanged({ language: 'en', sessions: two(), width: 1024 });
  page.state.selectedSession = 's1';
  await page.receive(told('for two', { sessionId: 's2' }));
  setRail(true);
  page.answer(false);
  await press(page, act(page, 0, 'open'));
  assert.deepEqual([page.state.selectedSession, page.state.view, page.state.railOpen], ['s1', 'routines', true]);
  page.answer(true);
  await press(page, act(page, 0, 'open'));
  assert.deepEqual([page.state.selectedSession, page.state.view, page.state.railOpen], ['s2', 'chat', false]);
});

test('a notification keeps the language it came in', async () => {
  const page = await open({ language: 'ko' });
  await page.receive(ask('r1', { sessionId: 's2' }));
  await page.receive({ type: 'reply_from_session', sessionId: 's2', content: 'hello', timestamp: Date.now() });
  await page.receive(told('워크플로 완료: build', { level: 'success' }));
  wait(3 * MINUTE);
  assert.deepEqual(all(page, '#notesList time').map(clean), ['3분 전', '3분 전', '3분 전']);
  await page.receive(speak('en'));
  assert.deepEqual(titles(page), ['워크플로 완료: build', '답변 도착', '권한 요청']);
  assert.deepEqual(all(page, '#notesList time').map(clean), ['3m ago', '3m ago', '3m ago']);
  assert.deepEqual([act(page, 2, 'allow').textContent, page.text('#notesTitle')], ['Allow', 'Notifications']);
  await page.receive({ type: 'reply_from_session', sessionId: 's2', content: 'hello', timestamp: Date.now() });
  assert.equal(titles(page)[0], 'Reply');
});

test('replies and what the hub has to say are notifications', async () => {
  const page = await open();
  await page.receive({ type: 'reply_from_session', sessionId: 's2', content: 'x'.repeat(120), timestamp: 5 });
  await page.receive(told('Failed <b>', { message: 'a <i>', level: 'error', timestamp: 6 }));
  await page.receive({ type: 'notification', sessionId: 's2', title: 'No level', message: '', timestamp: 7 });
  assert.deepEqual(page.state.notifications.map((n: any) => [n.sessionId, n.title, n.message, n.level, n.time]), [
    ['s2', 'No level', '', 'info', 7],
    ['s1', 'Failed <b>', 'a <i>', 'error', 6],
    ['s2', 'Reply', 'x'.repeat(100), 'info', 5],
  ]);
  assert.equal(titles(page)[1], 'Failed <b>');
  assert.match(page.text(notes(page)[1]), /one: a <i>/);
  assert.deepEqual(notes(page).map((note) => note.dataset.level), ['info', 'error', 'info']);
});

test('notifications are dismissed one by one or all at once', async () => {
  const page = await open();
  const empty = () => [page.$('#notesEmpty').hidden, page.$('#notesClear').hidden];
  assert.deepEqual(empty(), [false, true]);
  assert.equal(page.text('#notesEmpty'), 'No notifications');
  for (const title of ['a', 'b', 'c']) await page.receive(told(title));
  assert.deepEqual(empty(), [true, false]);
  await press(page, act(page, 1, 'dismiss'));
  assert.deepEqual(titles(page), ['c', 'a']);
  assert.equal(page.state.view, 'chat');
  await press(page, '#notesClear');
  assert.deepEqual([titles(page), page.state.notifications], [[], []]);
  assert.deepEqual(empty(), [false, true]);
  for (let i = 0; i < 60; i++) notify({ sessionId: 's1', title: 'n' + i, message: '', level: 'info', time: Date.now() });
  assert.equal(notes(page).length, 50);
  assert.equal(titles(page)[0], 'n59');
});

test('a notification has the name that its session has now', async () => {
  const page = await open();
  await page.receive(told('x', { sessionId: 's2' }));
  await page.receive(list(running({ sessionId: 's2' })));
  const row = page.$('[data-id="s2"]');
  row.querySelector('.row-name').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
  page.type('.row-rename', 'second');
  await page.key('Enter');
  assert.match(page.text(notes(page)[0]), /second: text/);
  assert.match(words(page.$('#workflowsList')), /second →/);
  await page.click('[data-id="s2"]');
  await page.receive(told('y', { sessionId: 's2' }));
  page.$('#chatTitle').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
  page.type('#titleInput', 'third');
  await page.key('Enter');
  assert.match(page.text(notes(page)[0]), /third: text/);
  assert.match(words(page.$('#workflowsList')), /third →/);
});

const flashed = (page: any, times: number) => Array.from({ length: times }, () => { wait(500); return page.document.title; });
const comeBack = (page: any) => page.window.dispatchEvent(new page.window.Event('focus'));

test('a request, a question and what is found after a reconnect flash in the title', async () => {
  const question = { sessionId: 's1', requestId: 'q', questions: [{ id: 'a', question: 'Which?', options: null, allowOther: true }], timestamp: 1 };
  const { type, ...pending } = ask('r9') as any;
  const ways: [object, string][] = [
    [ask('r1'), 'Permission request'],
    [{ type: 'permission_pending', requests: [pending] }, '1 permission request(s) waiting'],
    [{ type: 'question', ...question }, 'Question'],
    [{ type: 'questions_pending', requests: [{ ...question, sending: false }] }, '1 question(s) waiting'],
  ];
  for (const [message, said] of ways) {
    const page = await openDashboard({ language: 'en', sessions: two() });
    page.document.title = TITLE;
    await page.receive(message);
    assert.deepEqual(flashed(page, 3), ['** ' + said + ' **', TITLE, '** ' + said + ' **']);
    comeBack(page);
    assert.equal(page.document.title, TITLE);
    await page.receive(message);
    wait(500);
    assert.equal(page.document.title === TITLE, message !== ways[0][0], 'only a request that comes again asks again');
    comeBack(page);
  }
  const page = await openDashboard({ language: 'en', sessions: two() });
  page.document.title = TITLE;
  await page.receive(told('Done'));
  await page.receive({ type: 'reply_from_session', sessionId: 's1', content: 'hello', timestamp: 1 });
  await page.receive(ask('r1', { restored: true }));
  assert.deepEqual(flashed(page, 2), [TITLE, TITLE]);
});

async function openTitled() {
  const page = await openDashboard({ language: 'en' });
  page.document.title = TITLE;
  return page;
}

test('a second flash while the title shows the flash text still ends on the real title', async () => {
  const page = await openTitled();
  flashTitle('Permission request');
  wait(500);
  flashTitle('Permission request');
  comeBack(page);
  assert.equal(page.document.title, TITLE);
  assert.deepEqual(flashed(page, 2), [TITLE, TITLE]);
});

test('a second flash while flashing changes only the message', async () => {
  const page = await openTitled();
  flashTitle('Permission request');
  assert.deepEqual(flashed(page, 1), ['** Permission request **']);
  flashTitle('2 waiting');
  assert.deepEqual(flashed(page, 3), [TITLE, '** 2 waiting **', TITLE]);
  wait(500);
  comeBack(page);
  assert.equal(page.document.title, TITLE);
  assert.deepEqual(flashed(page, 3), [TITLE, TITLE, TITLE]);
});

test('the 30-second stop puts the real title back', async () => {
  const page = await openTitled();
  flashTitle('Permission request');
  wait(29_500);
  assert.equal(page.document.title, '** Permission request **');
  wait(500);
  assert.equal(page.document.title, TITLE);
  assert.deepEqual(flashed(page, 2), [TITLE, TITLE]);
});

test('a flash after the last one stopped starts again from the real title', async () => {
  const page = await openTitled();
  flashTitle('A');
  wait(500);
  comeBack(page);
  flashTitle('B');
  assert.deepEqual(flashed(page, 2), ['** B **', TITLE]);
  comeBack(page);
  assert.equal(page.document.title, TITLE);
});

const usage = (ais: Record<string, { five: number; week: number }>) => limits(Object.fromEntries(Object.entries(ais).map(([ai, { five, week }]) => [ai, {
  fiveHour: { usedPercent: five, resetsAt: Date.now() + HOUR }, sevenDay: { usedPercent: week, resetsAt: Date.now() + DAY }, updatedAt: Date.now(),
}])));

test('the five hours turn red where routines pause, the week where it is nearly used up', async () => {
  const reading = usage({ claude: { five: 80, week: 80 }, codex: { five: 79, week: 90 } });
  const hot = (page: any) => all(page, '#rail .usage .hot').map(clean);
  const tips = (page: any) => all(page, '#rail .usage td[title]').map((cell) => cell.title.split('\n').slice(1));
  const routines = await openRoutines({ language: 'en', pauseAt: { claude: 80, codex: 80, gemini: 85 } });
  await routines.receive(reading);
  assert.deepEqual(hot(routines), ['80%', '90%']);
  assert.deepEqual(tips(routines), [['Routines pause at 80%'], [], ['Routines pause at 80%'], []]);
  await routines.receive({ type: 'flow_config', pauseAt: { claude: 95, codex: 70, gemini: 85 } });
  assert.deepEqual(hot(routines), ['79%', '90%']);
  const plain = await open();
  await plain.receive(reading);
  assert.deepEqual(hot(plain), ['90%']);
  assert.deepEqual(tips(plain), [[], [], [], []]);
});

const steps = (page: any) => all(page, '#stepsList > li');
const stepOf = (page: any, id: string) => page.$('#stepsList li[data-node="' + id + '"]');
const part = (page: any, id: string, selector: string) => [...stepOf(page, id).querySelectorAll(selector)].map(clean);

function workedRun() {
  const start = Date.now() - HOUR;
  const run = sddRun({ status: 'running', current: 'implement', createdAt: start });
  const call = (id: string, over: object = {}) => callOf(id, { role: 'implement', model: 'sonnet', ...over });
  Object.assign(run.steps.plan, {
    startedAt: start, endedAt: start + 15 * MINUTE,
    attempts: [
      callOf('p1', { model: 'haiku', fellBack: [{ ai: 'codex', model: 'gpt-6-sol', effort: 'xhigh', reason: 'limit' }] }),
      callOf('p2', { model: 'haiku', ignoredLimit: true, insteadOf: { ai: 'gemini', model: 'gemini-4-neon-xhigh' } }),
      callOf('h1', { model: 'fable', role: 'helper', side: true }),
    ],
  });
  Object.assign(run.steps.approve, { status: 'done', pause: undefined, endedAt: start + 20 * MINUTE });
  Object.assign(run.steps.implement, {
    status: 'running', startedAt: Date.now() - 7 * MINUTE,
    attempts: [
      call('t1', { taskId: 'T1' }), call('t2', { taskId: 'T2' }), call('t3', { taskId: 'T3' }), call('t4', { taskId: 'T4' }),
      call('t5', { taskId: 'T5', model: 'opus' }), call('t5f', { taskId: 'T5', role: 'fix' }),
      call('t6', { taskId: 'T6', model: 'opus' }), call('gone', { taskId: 'T9', model: 'opus' }),
      call('r1', { taskId: 'T1', role: 'review', model: 'haiku' }),
      call('c1', { role: 'conductor', model: 'fable', side: true }),
      call('t7', { taskId: 'T7', model: 'haiku', outcome: undefined, termination: 'running' }),
    ],
  });
  Object.assign(run.steps['final-review'], { status: 'skipped' });
  const tasks = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].map((id) => ({ id, title: id, body: '', done: '' }));
  run.artifacts.push({ id: 'plan-v2', nodeId: 'plan', version: 2, kind: 'plan', file: 'plan-v2.md', active: true, createdAt: start + MINUTE, tasks });
  const back = { visit: 1, action: 'reject', active: false, reworkTo: 'plan' };
  run.decisions = [{ ...back, nodeId: 'approve', at: start + 1 }, { ...back, nodeId: 'approve', at: start + 2 }];
  return run;
}

test('the steps say who worked, for how long and what came of it', async () => {
  const run = workedRun();
  const page = await openRoutines({ language: 'ko', runs: [run] });
  await page.click('[data-id="run:r1"]');
  assert.deepEqual(steps(page).map((li) => li.dataset.node), run.definition.nodes.map(({ id }) => id));
  assert.deepEqual(steps(page).slice(0, 5).map((li) => li.className.split(' ')[0]), ['done', 'done', 'done', 'run', 'skip']);
  assert.equal(page.text('#steps h2'), '단계');
  assert.deepEqual(steps(page).map((li) => clean(li.querySelector('.nm'))).slice(1, 5), ['Write plan, 완료', 'Approve plan, 완료', 'Implement, 진행', 'Final review'], 'the note says that it was skipped');
  assert.deepEqual(all(page, '#stepsList [aria-current="step"]').map((name) => name.closest('li').dataset.node), ['implement']);

  assert.deepEqual(part(page, 'plan', '.t'), ['15분']);
  assert.deepEqual(part(page, 'plan', '.by'), ['Haiku high']);
  assert.deepEqual(part(page, 'plan', '[data-doc]'), ['Write plan v2', 'v1']);
  assert.deepEqual(part(page, 'plan', '.note'), ['한도 때문에 Sol xhigh, Neon xhigh 대신 일함', '한도 기준을 무시함', '2번 되돌아옴']);
  assert.deepEqual(part(page, 'implement', '.by'), ['Sonnet high 5개 · Opus high 1개']);
  assert.deepEqual(part(page, 'implement', '.t'), ['7분']);
  assert.equal(all(page, '#stepsList li[data-node="implement"] .planned').length, 0);
  assert.deepEqual(part(page, 'final-review', '.note'), ['건너뜀']);
  assert.deepEqual(part(page, 'final-review', '.by'), []);
  assert.deepEqual([part(page, 'report', '.planned'), part(page, 'report', '.t')], [[], ['']]);

  wait(2 * MINUTE);
  assert.deepEqual(part(page, 'implement', '.t'), ['9분']);

  await page.click(stepOf(page, 'plan').querySelector('[data-doc="plan-v1"]'));
  const shown = () => page.state.reader.pages.at(-1);
  assert.deepEqual([shown().kind, shown().artifactId], ['doc', 'plan-v1']);
  await page.click('#readerClose');
  await page.click(stepOf(page, 'plan').querySelector('.note'));
  assert.deepEqual([shown().kind, shown().nodeId], ['run', 'plan']);
});

test('a step that waits says now, and one that has not started says who is to do it', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun()] });
  await page.click('[data-id="run:r1"]');
  assert.deepEqual([part(page, 'approve', '.t'), stepOf(page, 'approve').className.split(' ')[0]], [['now'], 'wait']);
  assert.deepEqual([part(page, 'approve', '.nm'), part(page, 'implement', '.nm')], [['Approve plan, Waiting for you'], ['Implement, Not started']]);
  assert.equal(stepOf(page, 'approve').querySelector('.nm').getAttribute('aria-current'), 'step');
  assert.equal(part(page, 'implement', '.planned').length, 1);
  assert.equal(part(page, 'implement', '.t')[0], '');
});

test('a step that was cut off says how', async () => {
  for (const [status, word] of [['cancelled', 'Cancelled'], ['aborted', 'Stopped']] as const) {
    const run = sddRun({ status, current: null, finishedAt: Date.now() });
    Object.assign(run.steps.approve, { status, pause: undefined });
    const page = await openRoutines({ language: 'en', runs: [run] });
    await page.click('[data-id="run:r1"]');
    assert.deepEqual([part(page, 'approve', '.nm'), part(page, 'implement', '.nm')], [[`Approve plan, ${word}`], ['Implement, Not started']]);
  }
});

test('the steps give way to the context of a session and to the other views', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun()], sessions: [session({ contextTokens: 96_000 })] });
  const shown = () => [!page.$('#steps').hidden, !page.$('#context').hidden];
  await page.click('[data-id="s1"]');
  assert.deepEqual(shown(), [false, true]);
  await page.click('[data-id="run:r1"]');
  assert.deepEqual(shown(), [true, false]);
  for (const name of ['new', 'routines', 'settings']) {
    await page.click('#' + name + 'Button');
    assert.deepEqual(shown(), [false, false], name);
    await page.click('#' + name + 'View [data-close]');
    assert.deepEqual(shown(), [true, false], name);
  }
  await page.receive({ type: 'hub_info', features: ['flow'] });
  assert.deepEqual(shown(), [false, false]);
});

test('a running call tells the size of its context, and the focus stays while it changes', async () => {
  const page = await openRoutines({ language: 'ko', runs: [workedRun()] });
  await page.click('[data-id="run:r1"]');
  assert.deepEqual(part(page, 'implement', '.live'), []);
  const name = stepOf(page, 'implement').querySelector('.nm');
  name.focus();
  await page.receive({ type: 'flow_tokens', tokens: { r1: { t7: 198_000, t1: 5_000, c1: 7_000 } } });
  assert.deepEqual(part(page, 'implement', '.live'), ['T7 · Haiku high198k']);
  same(focused(page), name, 'the first count');
  await page.receive({ type: 'flow_tokens', tokens: { r1: { t7: 412_000 } } });
  assert.deepEqual(part(page, 'implement', '.live'), ['T7 · Haiku high412k']);
  same(focused(page), name);
  await page.receive({ type: 'flow_tokens', tokens: {} });
  assert.deepEqual(part(page, 'implement', '.live'), []);
});
