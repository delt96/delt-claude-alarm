import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { flowCard } from '../src/flow/card.js';
import type { FlowRun, LimitWait, Pause, TaskPause } from '../src/flow/types.js';
import { openDashboard, session } from './helpers/dashboard.js';
import { flowDefs, flowMeta, rename } from './helpers/editor.js';
import { endedRun, openRoutines, questionOf, sddRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { chosenRun, routineName, selectRun } from '../src/dashboard/js/runs.js';
// @ts-expect-error plain browser module without types
import { miniStripHtml, phasesOf, stripHtml } from '../src/dashboard/js/strip.js';
// @ts-expect-error plain browser module without types
import { closeView, openView, runVisible } from '../src/dashboard/js/views.js';

const META = 'claude-alarm-session-meta';
const MINUTE = 60_000;
const REST = 400;

const two = () => [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })];
const ask = (requestId: string, over: object = {}) => ({
  type: 'permission_request', sessionId: 's1', requestId, toolName: 'Bash', description: '', inputPreview: '{}', timestamp: Date.now(), ...over,
});
const updated = (over: object) => ({ type: 'session_updated', session: session(over) });
const row = (page: any, id: string) => page.$(`[data-id="${id}"]`);
const ids = (page: any, list: string) => [...page.$(list).children].map((r: any) => r.dataset.id);
const clean = (el: any) => el.textContent.replace(/\s+/g, ' ').trim();
const told = (page: any, id: string) => clean(row(page, id).querySelector('.row-state, .row-line'));
const notes = (page: any): any[] => [...page.$('#notesList').children];
const titles = (page: any) => notes(page).map((note) => clean(note.querySelector('.note-title')));
const order = (page: any) => JSON.parse(page.window.localStorage.getItem(META) ?? '{}').order;
const dblclick = (page: any, id: string) =>
  row(page, id).querySelector('.row-name').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);

const later = (run: FlowRun, over: Partial<FlowRun> = {}): FlowRun => ({ ...run, rev: run.rev + 1, updatedAt: Date.now(), ...over });

/** The implementation runs */
function working(over: Partial<FlowRun> = {}): FlowRun {
  const run = sddRun({ status: 'running', current: 'implement', ...over });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  run.steps.implement.status = 'running';
  return run;
}

function stopped(pause: Omit<Extract<Pause, { kind: 'limit_wait' }>, 'visit'> | Pick<Pause, 'kind'>, over: Partial<FlowRun> = {}): FlowRun {
  const run = working({ status: 'awaiting', ...over });
  Object.assign(run.steps.implement, { status: 'awaiting', pause: { visit: 5, since: Date.now() - MINUTE, ...pause } });
  return run;
}

/** Two tasks run at the same time, and those that are named here have stopped */
function parallel(pauses: Record<string, Partial<TaskPause>>): FlowRun {
  const run = working();
  run.definition.nodes.find(({ id }) => id === 'implement')!.implement!.mode = 'parallel';
  run.steps.implement.tasks = Object.fromEntries(['T1', 'T2'].map((id, at) => [id, {
    status: pauses[id] ? 'awaiting' : 'running', failures: 0, conflictRounds: 0, keptBranches: [],
    ...(pauses[id] && { pause: { visit: 5 + at, since: Date.now() - (at + 1) * MINUTE, ...pauses[id] } as TaskPause }),
  }])) as any;
  return run;
}

const finished = (over: Partial<FlowRun> = {}) => sddRun({ status: 'done', current: null, finishedAt: Date.now(), ...over });
const limit = (over: Partial<LimitWait> = {}): LimitWait =>
  ({ kind: 'limit_wait', ai: 'codex', reason: 'r', threshold: 't', resetsAt: Date.now() + 60 * MINUTE, blocked: [], autoResume: true, ...over });

test('what waits for a person is gathered on top, the longest first', async () => {
  const now = Date.now();
  const page = await openRoutines({ language: 'ko', sessions: two(), runs: [sddRun({ createdAt: now - 6 * MINUTE })] });
  await page.receive(ask('r9', { sessionId: 's2', timestamp: now - 2 * MINUTE }));
  assert.deepEqual([ids(page, '#waitingList'), ids(page, '#sessionsList')], [['run:r1', 's2'], ['s1']]);
  assert.equal(page.text('#waitingTitle'), '답을 기다림 2');
  assert.match(row(page, 'run:r1').textContent, /Approve plan 대기/);
  assert.match(row(page, 'run:r1').textContent, /5분째/);
  assert.match(row(page, 'run:r1').textContent, /3\/6/);
  assert.equal(row(page, 'run:r1').querySelectorAll('.mini b').length, 6);
  assert.equal(page.document.querySelectorAll('#waitingList .row-grip').length, 0);
  await page.receive({ type: 'permission_resolved', sessionId: 's2', requestId: 'r9', state: 'resolved' });
  assert.deepEqual(ids(page, '#sessionsList'), ['s1', 's2']);
  await page.push(later(working()));
  assert.equal(page.$('#waitingGroup').hidden, true);
  assert.deepEqual(ids(page, '#sessionsList'), ['s1', 's2', 'run:r1']);
  assert.equal(page.text('#pastButton'), '지난 실행 1');
});

test('without routines the list is what it was', async () => {
  const page = await openDashboard({ language: 'ko', sessions: two() });
  await page.receive(ask('r9', { sessionId: 's2' }));
  assert.equal(page.$('#waitingGroup').hidden, true);
  assert.equal(page.$('#pastButton').hidden, true);
  assert.deepEqual(ids(page, '#sessionsList'), ['s1', 's2']);
  assert.ok(row(page, 's2').classList.contains('wait'));
  assert.ok(row(page, 's2').querySelector('.row-grip'));
});

test('a hub from before cards changes nothing here', async () => {
  const old = sddRun();
  const { path, waits, ...summary } = flowCard(old);
  const page = await openDashboard({ sessions: two(), features: ['flow'], greet: () => [{ type: 'flow_runs', runs: [summary] }] });
  await page.receive({ type: 'flow_run', run: old });
  await page.receive(ask('r9'));
  assert.deepEqual([page.$('#waitingGroup').hidden, page.$('#pastButton').hidden], [true, true]);
  assert.deepEqual(ids(page, '#sessionsList'), ['s1', 's2']);
  assert.equal(notes(page).length, 0, 'the request is in sight');
  await page.click('#routinesButton');
  assert.equal(page.state.view, 'routines');
});

test('a row that is renamed or dragged stays in its group until that is over', async () => {
  const page = await openRoutines({ sessions: two(), runs: [working()] });
  dblclick(page, 's1');
  const input = page.$('.row-rename');
  await page.receive(ask('r1'));
  assert.deepEqual([ids(page, '#waitingList'), ids(page, '#sessionsList')], [[], ['s1', 's2', 'run:r1']]);
  same(page.$('.row-rename'), input);
  await page.key('Escape');
  assert.deepEqual(ids(page, '#waitingList'), ['s1']);

  const event = (type: string) => Object.assign(new page.window.Event(type, { bubbles: true, cancelable: true }), { clientY: 0, dataTransfer: { setData() {} } });
  row(page, 's2').querySelector('.row-grip').dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }));
  row(page, 's2').dispatchEvent(event('dragstart'));
  await page.receive(ask('r2', { sessionId: 's2' }));
  assert.deepEqual(ids(page, '#sessionsList'), ['s2', 'run:r1']);
  row(page, 'run:r1').getBoundingClientRect = () => ({ top: -100, height: 40 });
  row(page, 'run:r1').dispatchEvent(event('drop'));
  assert.deepEqual(ids(page, '#waitingList'), ['s1', 's2']);
  assert.deepEqual(order(page), ['s1', 'run:r1', 's2'], 'a run has a place among the sessions');
});

test('the order of runs survives a hub that knows no session yet', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const page = await openRoutines({ storage: { [META]: { names: {}, order: ['run:r1', 's1'] } }, features: [], runs: [working()] });
  await page.receive({ type: 'sessions_list', sessions: [] });
  tc.mock.timers.tick(MINUTE);
  assert.deepEqual(order(page), ['run:r1']);
  await page.receive(updated({ id: 's1' }));
  assert.deepEqual(ids(page, '#sessionsList'), ['run:r1', 's1']);

  const plain = await openDashboard({ storage: { [META]: { names: {}, order: ['run:r1', 's1'] } } });
  tc.mock.timers.tick(MINUTE);
  assert.deepEqual(order(plain), ['run:r1'], 'the list of runs has not come');
  await plain.receive({ type: 'hub_info', features: ['flow', 'flow_cards'] });
  await plain.receive({ type: 'flow_runs', runs: [flowCard(working({ id: 'r2' }))], pauseAt: null, problems: [] });
  assert.deepEqual(order(plain), ['run:r2'], 'and now r1 is known to be gone');
});

test('a run the conductor looks at is not yellow', async () => {
  const run = stopped({ kind: 'failure', error: 'x', judging: true } as any);
  const page = await openRoutines({ language: 'en', runs: [run] });
  assert.equal(page.$('#waitingGroup').hidden, true);
  assert.equal(row(page, 'run:r1').matches('.wait'), false);
  assert.equal(row(page, 'run:r1').querySelectorAll('.wait').length, 0);
  assert.equal(told(page, 'run:r1'), 'Implement: the conductor is deciding · step 4 of 6');
  assert.equal(notes(page).length, 0);
  await page.push(later(working()));
  assert.equal(told(page, 'run:r1'), 'Implement in progress · step 4 of 6');
  assert.equal(row(page, 'run:r1').querySelector('[role="img"]').getAttribute('aria-label'), '0 of 2 tasks done, step 4 of 6');
});

test('two stopped tasks are one line', async () => {
  const page = await openRoutines({ language: 'en', runs: [parallel({ T1: { kind: 'merge_conflict' } })] });
  assert.equal(told(page, 'run:r1'), 'T1: merge conflict');
  const both = later(parallel({ T1: { kind: 'merge_conflict' }, T2: { kind: 'failure' } }));
  await page.push(both);
  assert.equal(told(page, 'run:r1'), '2 tasks need you');
  assert.equal(row(page, 'run:r1').querySelector('[data-wait]').textContent, '2m', 'since the earlier one');
  assert.deepEqual(titles(page), ['T2 failed', 'T1: merge conflict']);
  assert.deepEqual(notes(page).map((n) => n.dataset.level), ['error', 'error']);
  Object.assign(both.steps.implement, { status: 'failed', pause: { visit: 9, kind: 'failure', permission: true, error: 'x' } });
  await page.push(later(both));
  assert.equal(told(page, 'run:r1'), 'Implement: not allowed', 'the stop of the step comes first');
});

test('a wait that goes on by itself says when', async () => {
  const at = new Date().setHours(23, 59, 0, 0);
  const page = await openRoutines({ language: 'en', runs: [stopped(limit({ resetsAt: at }))] });
  assert.equal(told(page, 'run:r1'), 'Implement: usage limit · continues at 23:59');
  await page.push(later(stopped(limit({ resetsAt: null }), { rev: 2 })));
  assert.equal(told(page, 'run:r1'), 'Implement: usage limit · reset time unknown');
  await page.push(later(stopped(limit({ autoResume: false }), { rev: 3 })));
  assert.equal(told(page, 'run:r1'), 'Implement: usage limit');
  assert.deepEqual(titles(page), ['Implement: usage limit'], 'the reason alone');
});

test('a finished card closes with one press and stays when the hub refuses', async () => {
  const run = finished();
  run.createdAt = run.finishedAt! - 47 * MINUTE;
  const other = finished({ id: 'r2', status: 'aborted' });
  const page = await openRoutines({ language: 'en', runs: [run, other], replies: { 'POST /api/flows/runs/r1/close': () => ({ status: 409, body: { error: 'no' } }) } });
  const close = () => page.click(row(page, 'run:r1').querySelector('.row-close'));
  const closes = () => page.calls.filter(({ method }) => method === 'POST').map(({ url }) => url);
  assert.deepEqual(['run:r1', 'run:r2'].map((id) => clean(row(page, id).querySelector('.row-side'))), ['Done', 'Stopped']);
  assert.equal(told(page, 'run:r1'), 'SDD · app · 47m');
  assert.equal(row(page, 'run:r1').matches('.wait'), false);
  await close();
  assert.deepEqual(closes(), ['/api/flows/runs/r1/close']);
  assert.equal(clean(row(page, 'run:r1').querySelector('[role="alert"]')), 'The card could not be closed: no');
  assert.equal(row(page, 'run:r2').querySelector('[role="alert"]'), null);
  assert.equal(page.state.selectedRun, null, 'the button does not choose the run');

  selectRun('r1');
  row(page, 'run:r1').querySelector('.row-close').focus();
  await page.push(later(run, { card: 'closed' }));
  same(row(page, 'run:r1'), null);
  assert.deepEqual(order(page), ['run:r2']);
  assert.equal(page.state.selectedRun, 'r1', 'its conversation stays');
  assert.equal(page.text('#pastButton'), 'Past runs 2');
  same(page.document.activeElement, row(page, 'run:r2').querySelector('.row-name'), 'not the page, where Enter answers a request');
});

test('choosing a run shows it in place of the session, and × leads back to it', async () => {
  const page = await openRoutines({
    sessions: two(), runs: [sddRun(), working({ id: 'r2' })],
    replies: { 'GET /api/flows/definitions': () => ({ body: flowDefs() }), 'GET /api/flows/meta': () => ({ body: flowMeta() }) },
  });
  await page.click('[data-id="s1"]');
  await page.click('[data-id="run:r1"]');
  assert.deepEqual([page.state.selectedSession, page.state.selectedRun, page.state.view], [null, 'r1', 'run']);
  assert.deepEqual([page.$('#chatView').hidden, page.$('#runView').hidden], [true, false]);
  assert.deepEqual([row(page, 'run:r1').matches('.sel'), row(page, 's1').matches('.sel')], [true, false]);
  assert.equal(row(page, 'run:r1').querySelector('.row-name').getAttribute('aria-current'), 'true');
  await page.receive(ask('r9'));
  assert.equal(page.state.selectedSession, null, 'a request does not take its place');
  openView('settings');
  assert.equal(runVisible('r1'), false);
  assert.equal(page.document.querySelectorAll('.row.sel, .row [aria-current]').length, 0, 'the button of the page is marked instead');
  closeView();
  assert.deepEqual([page.state.view, runVisible('r1')], ['run', true]);
  await page.click('[data-id="s1"]');
  assert.deepEqual([page.state.selectedSession, page.state.selectedRun, page.state.view], ['s1', null, 'chat']);

  await page.click('#routinesButton');
  await rename(page as any, 'Changed');
  page.window.confirm = () => false;
  assert.equal(selectRun('r1'), false);
  assert.deepEqual([page.state.selectedSession, page.state.selectedRun], ['s1', null], 'an unsaved edit keeps what was chosen');
});

test('a Codex chat that was created does not take the place of a run', async () => {
  const page = await openRoutines({ sessions: two(), runs: [sddRun()] });
  page.state.opensCreated = true;
  await page.click('[data-id="run:r1"]');
  assert.equal(page.state.opensCreated, false);
  page.state.pendingSelect = 'codex:t1';
  await page.receive({ type: 'session_connected', session: session({ id: 'codex:t1', agentKind: 'codex' }) });
  assert.deepEqual([page.state.selectedRun, page.state.selectedSession, page.state.view], ['r1', null, 'run']);
  openView('settings');
  page.state.pendingSelect = 'codex:t1';
  await page.receive(updated({ id: 'codex:t1', agentKind: 'codex' }));
  assert.deepEqual([page.state.selectedRun, page.state.selectedSession], [null, 'codex:t1'], 'behind another page it waits as before');
});

test('a wait is noted once, hidden while its run is in sight, and goes when it is over', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 24, 13, 0).getTime() });
  const since = Date.now() - MINUTE;
  let run = working();
  const page = await openRoutines({ language: 'en', sessions: two(), runs: [run] });
  const push = (next: FlowRun) => page.push(run = { ...next, rev: run.rev + 1 });
  assert.equal(notes(page).length, 0);
  await push(stopped({ ...limit(), since } as any));
  assert.deepEqual(titles(page), ['Implement: usage limit']);
  assert.equal(notes(page)[0].dataset.level, 'warning');
  assert.match(clean(notes(page)[0]), /Show the last activity ?SDD · app$/);
  assert.equal(notes(page)[0].querySelectorAll('.btn').length, 0);
  tc.mock.timers.tick(500);
  assert.equal(page.document.title, '** Implement: usage limit **');

  await push(working());
  assert.equal(notes(page).length, 0, 'it is checked again');
  await push(stopped({ ...limit(), since, visit: 8 } as any));
  assert.equal(notes(page).length, 1);
  await push(stopped({ ...limit(), since } as any));
  assert.equal(notes(page).length, 1);

  const off = stopped({ ...limit({ autoResume: false }), since } as any);
  off.steps.implement.limitAuto = { checks: 3, off: true };
  await push(off);
  assert.deepEqual(titles(page), ['Implement: could not continue by itself']);
  assert.equal(told(page, 'run:r1'), 'Implement: could not continue by itself');

  tc.mock.timers.tick(REST);
  await page.click(notes(page)[0]);
  assert.deepEqual([page.state.selectedRun, page.state.view, notes(page).length], ['r1', 'run', 0]);
  await page.click('[data-id="s1"]');
  assert.equal(notes(page).length, 1, 'nobody has answered');
  await push(working());
  assert.equal(notes(page).length, 0);
});

test('a run that was seen at work tells that it is done until it is opened', async () => {
  const page = await openRoutines({ language: 'en', sessions: two(), runs: [working(), finished({ id: 'r2' }), working({ id: 'r3' })] });
  assert.equal(notes(page).length, 0, 'r2 had ended before');
  await page.push(later(finished()));
  await page.push(later(finished({ id: 'r3', status: 'cancelled' })));
  assert.deepEqual(titles(page), ['Routine finished']);
  assert.equal(notes(page)[0].dataset.level, 'success');
  await page.click('[data-id="run:r1"]');
  await page.click('[data-id="s1"]');
  assert.equal(notes(page).length, 0);
});

test('turning routines off takes everything about them away', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 24, 13, 0).getTime() });
  const page = await openRoutines({ sessions: two(), runs: [sddRun(), sddRun({ id: 'r2' })] });
  tc.mock.timers.tick(500);
  assert.match(page.document.title, /^\*\*/);
  await page.click('[data-id="run:r1"]');
  assert.equal(notes(page).length, 1);
  await page.receive({ type: 'hub_info', features: [] });
  assert.deepEqual([page.$('#waitingGroup').hidden, page.$('#pastButton').hidden, ids(page, '#sessionsList')], [true, true, ['s1', 's2']]);
  assert.equal(notes(page).length, 0);
  tc.mock.timers.tick(5000);
  assert.doesNotMatch(page.document.title, /\*\*/);
  assert.deepEqual([page.state.view, page.$('#runView').hidden, page.state.selectedRun], ['chat', true, null]);
  assert.deepEqual([page.state.runs, page.state.fullRuns], [{}, {}]);
  await page.receive({ type: 'flow_run', run: sddRun(), card: flowCard(sddRun()) });
  assert.deepEqual(ids(page, '#sessionsList'), ['s1', 's2'], 'one that was on its way');
  assert.deepEqual(order(page), ['s1', 's2', 'run:r1', 'run:r2']);
});

test('an older update does not replace a newer one', async () => {
  const run = sddRun({ rev: 5 });
  const page = await openRoutines({ runs: [run] });
  await page.click('[data-id="run:r1"]');
  await page.receive({ type: 'flow_run', run: { ...run, rev: 4 }, card: flowCard(working({ rev: 4 })) });
  assert.deepEqual([page.state.runs.r1.rev, chosenRun().rev, ids(page, '#waitingList')], [5, 5, ['run:r1']]);
  await page.push(working({ rev: 6 }));
  assert.deepEqual([page.state.runs.r1.rev, chosenRun().rev, ids(page, '#waitingList')], [6, 6, []]);
});

test('only the chosen run is kept whole', async () => {
  const reads = (page: any) => page.calls.filter(({ url }: any) => /^\/api\/flows\/runs\//.test(url)).map(({ url }: any) => url.split('/').at(-1));
  const page = await openRoutines({ sessions: two(), runs: [sddRun(), working({ id: 'r2' })] });
  await page.push(later(working({ id: 'r2' })));
  assert.deepEqual([page.state.fullRuns, reads(page)], [{}, []]);
  await page.click('[data-id="run:r1"]');
  assert.equal(chosenRun().id, 'r1');
  await page.click('[data-id="run:r2"]');
  assert.deepEqual([Object.keys(page.state.fullRuns), reads(page)], [['r2'], ['r1', 'r2']]);
  await page.drop();
  await page.reconnect();
  assert.deepEqual(reads(page), ['r1', 'r2', 'r2']);
  await page.click('[data-id="s1"]');
  assert.deepEqual(page.state.fullRuns, {});
  page.reply('GET /api/flows/runs/r1', () => ({ status: 500, body: { error: 'broken' } }));
  await page.click('[data-id="run:r1"]');
  assert.equal(chosenRun(), null);
  assert.deepEqual(page.state.fullRuns.r1, { run: null, error: { text: 'broken' }, reading: false });
  await page.push(later(sddRun()));
  assert.deepEqual([chosenRun().rev, page.state.fullRuns.r1.error], [2, null], 'an update brings what could not be read');
});

test('steps next to each other with the same phase stand together', () => {
  const path = [['a', 'Design'], ['b', 'Design'], ['c', undefined], ['d', 'Build'], ['e', 'Design']]
    .map(([id, phase], at) => ({ id, label: id, phase, kind: 'write', fill: at === 1 ? 'wait' : 'todo' }));
  assert.deepEqual(phasesOf(path).map(({ phase, steps }: any) => [phase, steps.length]), [['Design', 2], [undefined, 1], ['Build', 1], ['Design', 1]]);
  assert.deepEqual(stripHtml(path).match(/<button[^>]*aria-current="step"[^>]*>/g)?.map((tag: string) => /data-node="(\w)"/.exec(tag)![1]), ['b']);
});

// Tasks T1 to T<total>; the first <done> of them are done
function counted(done: number, total: number, run = working()): FlowRun {
  run.artifacts[0].tasks = Array.from({ length: total }, (_, at) => ({ id: `T${at + 1}`, title: `Task ${at + 1}`, body: '', done: '' }));
  run.steps.implement.tasksDone = run.artifacts[0].tasks.slice(0, done).map(({ id }) => id);
  return run;
}
// Routines without a plan: the hub counts the whole work as one task, and tells no count for a loop
const noPlan = (over: Partial<FlowRun> = {}) => working({ artifacts: [], ...over });
function looping(over: Partial<FlowRun> = {}): FlowRun {
  const run = structuredClone(working(over));
  const node: any = run.definition.nodes.find(({ id }) => id === 'implement');
  node.implement = { ...node.implement, mode: 'loop' };
  return run;
}
const cells = (page: any, id = 'run:r1') => [...row(page, id).querySelectorAll('.mini b')].map((b: any) => [b.className, b.getAttribute('style') ?? '']);

test('the implementation is five times as wide in the list and fills with its tasks', async () => {
  const page = await openRoutines({ language: 'ko', runs: [counted(5, 12)] });
  assert.deepEqual(cells(page).filter(([look]) => look.includes('run')), [['run part', '--w:5;--p:42%']]);
  await page.push(later(counted(0, 12)));
  assert.deepEqual(cells(page).filter(([look]) => look.includes('run')), [['run part', '--w:5;--p:0%']]);
});

// happy-dom lays nothing out, so a box that a rule of another sheet adds to the cell shows only in the CSS
test('the partly filled cell takes no padding or border from the global .part', () => {
  const css = fs.readFileSync(new URL('../src/dashboard/css/run.css', import.meta.url), 'utf8');
  const rule = /^\.mini b\.part \{([^}]*)\}/m.exec(css)![1];
  assert.match(rule, /(^|;)\s*padding:\s*0\s*;/);
  assert.match(rule, /(^|;)\s*border:\s*0\s*;/);
});

test('without a count the whole implementation is painted', async () => {
  assert.deepEqual(flowCard(noPlan()).tasks, { done: 0, total: 1 });
  assert.equal(flowCard(looping()).tasks, undefined);
  const page = await openRoutines({ language: 'ko', runs: [noPlan(), looping({ id: 'r2' })] });
  for (const id of ['run:r1', 'run:r2']) assert.deepEqual(cells(page, id).filter(([look]) => look.includes('run')), [['run', '--w:5']]);
});

test('an implementation that waits fills in the colour of waiting', async () => {
  const run = parallel({ T2: { kind: 'merge_conflict', files: ['a'] } as any });
  run.steps.implement.tasks!.T1.status = 'merged';
  const page = await openRoutines({ language: 'ko', runs: [run] });
  assert.deepEqual(cells(page).filter(([look]) => look.includes('wait')), [['wait part', '--w:5;--p:50%']]);
});

test('of two implementations both are wide and only the present one fills', () => {
  const path = [['a', 'Design', 'write', 'done'], ['b', 'Build', 'implement', 'done'], ['c', 'Build', 'implement', 'run']]
    .map(([id, phase, kind, fill]) => ({ id, label: id, phase, kind, fill }));
  assert.equal(miniStripHtml(path, { done: 1, total: 4 }), '<span class="mini" aria-hidden="true">'
    + '<i style="--n:1"><b class="done"></b></i>'
    + '<i style="--n:10"><b class="done" style="--w:5"></b><b class="run part" style="--w:5;--p:25%"></b></i></span>');
});

const side = (page: any, id = 'run:r1') => row(page, id).querySelector('[role="img"]');

test('an implementation tells its tasks first and its step below', async () => {
  const page = await openRoutines({ language: 'ko', runs: [counted(5, 12)] });
  assert.equal(clean(side(page)), '작업 5/12');
  assert.equal(side(page).getAttribute('aria-label'), '작업 12개 가운데 5개 끝남, 6단계 가운데 4번째');
  assert.equal(told(page, 'run:r1'), 'Implement 진행 중 · 6단계 중 4번째');
  // Two parts, so that a narrow list cuts what is being done and never the step
  assert.deepEqual([...row(page, 'run:r1').querySelector('.row-doing').children].map((el: any) => el.textContent), ['Implement 진행 중', ' · 6단계 중 4번째']);
});

test('any other step, and an implementation without a count, tells its step', async () => {
  const page = await openRoutines({ language: 'ko', runs: [sddRun(), noPlan({ id: 'r2' }), looping({ id: 'r3' })] });
  assert.deepEqual(['run:r1', 'run:r2', 'run:r3'].map((id) => clean(side(page, id))), ['3/6단계', '4/6단계', '4/6단계']);
  for (const id of ['run:r2', 'run:r3']) {
    assert.equal(side(page, id).getAttribute('aria-label'), '6단계 가운데 4번째');
    assert.equal(told(page, id), 'Implement 진행 중');
  }
});

test('an implementation that waits keeps the reason and tells its tasks', async () => {
  const run = parallel({ T2: { kind: 'merge_conflict', files: ['a'] } as any });
  const page = await openRoutines({ language: 'ko', runs: [run] });
  assert.equal(clean(side(page)), '작업 0/2');
  assert.equal(told(page, 'run:r1'), 'T2 합치기 충돌');
  assert.ok(row(page, 'run:r1').querySelector('[data-wait]'));
});

test('a built-in routine is called by its name in the language of the page', async () => {
  await openRoutines({ language: 'en' });
  assert.equal(routineName({ defId: 'flow', defName: '오케스트레이션' }), 'Orchestration');
  assert.equal(routineName({ defId: 'mine', defName: 'My way' }), 'My way');
});

test('an answer to a read of a run that nobody looks at any more is dropped', async () => {
  const answers: ((answer: object) => void)[] = [];
  const page = await openRoutines({
    sessions: two(), runs: [sddRun()], replies: { 'GET /api/flows/runs/r1': () => new Promise((resolve) => { answers.push(resolve); }) as any },
  });
  const answer = async (value: object) => { answers.at(-1)!(value); await page.receive({ type: 'nobody_listens' }); };
  await page.click('[data-id="run:r1"]');
  await page.click('[data-id="s1"]');
  await answer({ body: { run: sddRun() } });
  assert.deepEqual(page.state.fullRuns, {}, 'another one is chosen');

  await page.click('[data-id="run:r1"]');
  await page.receive({ type: 'hub_info', features: [] });
  await page.receive({ type: 'hub_info', features: ['flow', 'flow_cards'] });
  await page.receive({ type: 'flow_runs', runs: [flowCard(sddRun())], pauseAt: null, problems: [] });
  await answer({ status: 404, body: { error: 'Not found' } });
  assert.deepEqual([answers.length, page.state.fullRuns, page.state.view], [2, {}, 'chat'], 'routines were off meanwhile');
});

const answering = (over: Partial<FlowRun> = {}) => endedRun({ questions: [questionOf('q1', { status: 'running', answer: undefined, endedAt: undefined })], ...over });
const withQuestion = (run: FlowRun, over: Parameters<typeof questionOf>[1] = {}) => later(run, { questions: [questionOf('q1', over)] });

test('an answer that comes while another run is looked at is counted and told once, without yellow', async () => {
  const run = endedRun({ questions: [questionOf('q1', { status: 'running', answer: undefined, endedAt: undefined })] });
  const page = await openRoutines({ language: 'ko', runs: [run, sddRun({ id: 'r2' })] });
  await page.click('[data-id="run:r2"]');
  const done = { ...run, rev: run.rev + 1, questions: [questionOf('q1')] };
  await page.push(done);
  await page.push({ ...done, rev: done.rev + 1 });
  assert.equal(page.state.notifications.filter(({ runId }: any) => runId === 'r1').length, 1);
  assert.deepEqual([titles(page)[0], notes(page)[0].dataset.level], ['질문의 답 도착', 'info']);
  assert.equal(page.text('[data-id="run:r1"] .row-unread'), '1');
  assert.equal(page.$('[data-id="run:r1"]').classList.contains('wait'), false);
  await page.click('[data-id="run:r1"]');
  assert.equal(page.$('[data-id="run:r1"] .row-unread').hidden, true);
  assert.equal(page.state.notifications.some(({ runId }: any) => runId === 'r1'), false);
});

test('an answer that came while the hub was away is told once, and one that is in sight is not', async () => {
  const run = answering();
  const page = await openRoutines({ language: 'en', runs: [run] });
  const done = withQuestion(run);
  const list = { type: 'flow_runs', runs: [flowCard(done)], pauseAt: null, problems: [] };
  await page.drop();
  await page.reconnect();
  await page.receive(list);
  await page.receive(list);
  await page.push(later(done));
  assert.deepEqual(titles(page), ['Your question was answered']);
  assert.equal(page.text('[data-id="run:r1"] .row-unread'), '1');

  const seen = await openRoutines({ language: 'en', runs: [run] });
  await seen.click('[data-id="run:r1"]');
  await seen.push(withQuestion(run));
  assert.equal(notes(seen).length, 0);
  assert.equal(seen.$('[data-id="run:r1"] .row-unread').hidden, true);
});

test('the answer to a run whose card is closed is only a notification', async (tc) => {
  tc.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const run = answering({ card: 'closed' });
  const page = await openRoutines({ language: 'en', sessions: two(), runs: [run] });
  await page.push(withQuestion(run));
  same(row(page, 'run:r1'), null);
  assert.deepEqual(titles(page), ['Your question was answered']);
  tc.mock.timers.tick(REST);
  await page.click(notes(page)[0]);
  assert.deepEqual([page.state.selectedRun, page.state.view, notes(page).length], ['r1', 'run', 0]);
  assert.ok(page.$('#runEntries [data-reply="q1"]'));
  same(row(page, 'run:r1'), null);
});

test('a question stopped by the person makes no notification, a failed one does', async () => {
  const runs = ['r1', 'r2'].map((id) => answering({ id }));
  const page = await openRoutines({ language: 'en', runs });
  await page.push(withQuestion(runs[0], { status: 'stopped', answer: undefined }));
  assert.equal(notes(page).length, 0);
  await page.push(withQuestion(runs[1], { status: 'failed', answer: undefined, error: 'x' }));
  assert.deepEqual(titles(page), ['Your question got no answer']);
  assert.equal(notes(page)[0].dataset.level, 'error');
  assert.deepEqual(['run:r1', 'run:r2'].map((id) => row(page, id).querySelector('.row-unread').hidden), [true, true], 'there is no answer to read');
});

test('turning routines off forgets the answers that were not read', async () => {
  const run = answering();
  const page = await openRoutines({ sessions: two(), runs: [run] });
  page.state.unread.s1 = 2;
  await page.push(withQuestion(run));
  assert.equal(page.state.unread['run:r1'], 1);
  await page.receive({ type: 'hub_info', features: [] });
  assert.deepEqual([page.state.unread, notes(page).length], [{ s1: 2 }, 0]);
});
