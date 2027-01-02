import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { flowCard } from '../src/flow/card.js';
import { DEFAULT_PAUSE_AT } from '../src/flow/limits.js';
import { unreadableRun } from '../src/flow/run-store.js';
import type { Attempt, ConductorEntry, FlowRun } from '../src/flow/types.js';
import { session } from './helpers/dashboard.js';
import { callOf, openRoutines, questionOf, sddRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { openReader } from '../src/dashboard/js/reader.js';

// Clicks are not taken right after the buttons have changed, so every test says when time passes.
const REST = 400;
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 24, 13, 0).getTime() });
const press = (page: any, target: any) => { mock.timers.tick(REST); return page.click(target); };

const two = () => [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })];
const later = (run: FlowRun): FlowRun => Object.assign(run, { rev: run.rev + 1, updatedAt: run.updatedAt + 1 });
const rowsOfPast = (page: any): any[] => [...page.document.querySelectorAll('#pastRows [data-run]')];
const texts = (page: any, selector: string): string[] => [...page.document.querySelectorAll(selector)].map((el: any) => el.textContent.replace(/\s+/g, ' ').trim());
const posts = (page: any): any[] => page.calls.filter(({ method }: any) => method === 'POST').map(({ url, body }: any) => [url, body]);
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);

function finishedRun(over: Partial<FlowRun> = {}): FlowRun {
  const run = sddRun({ branch: `flow/${over.id}`, ...over });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  return Object.assign(run, { status: 'done', current: null, finishedAt: run.createdAt + 47 * 60_000 }, over);
}

/** Its plan call was never confirmed to have ended */
function withLeftCall(run: FlowRun, over: Partial<Attempt> = {}): FlowRun {
  run.steps.plan.attempts = [callOf('a1', { outcome: 'interrupted', termination: 'unconfirmed', handles: [{ kind: 'process', pid: 4321, parentPid: 0, creationTime: null }], ...over })];
  return run;
}

const ruled = (over: Partial<ConductorEntry> = {}): ConductorEntry =>
  ({ at: Date.now(), nodeId: 'implement', taskId: 'T1', kind: 'brief', decision: 'added', reason: 'because', by: 'opus', applied: 'auto', ...over });

test('the past runs lead into one run and back', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun({ id: 'r1' }), finishedRun({ id: 'r2', card: 'closed', repoId: 'other' })], sessions: two() });
  assert.equal(page.text('#pastButton'), 'Past runs 2');
  await page.click('#pastButton');
  same(page.document.activeElement, page.$('#readerBody'));
  assert.deepEqual(texts(page, '#reader h1'), ['Past runs']);
  assert.equal(rowsOfPast(page).length, 2);
  assert.match(page.text('#pastRows'), /Approve plan/);
  page.$('#pastRepo').value = 'other';
  page.$('#pastRepo').dispatchEvent(new page.window.Event('change', { bubbles: true }));
  assert.equal(rowsOfPast(page).length, 1);
  assert.match(rowsOfPast(page)[0].textContent, /Done.*47/);
  await page.click(rowsOfPast(page)[0]);
  assert.match(page.text('#readerBody'), /flow\/r2/);
  await page.click('#readerPath button');
  assert.equal(rowsOfPast(page).length, 1, 'the filter is kept');
});

test('the table of past runs keeps the count of an implementation after its step', async () => {
  const run = sddRun({ status: 'running', current: 'implement' });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  run.steps.implement.status = 'running';
  const page = await openRoutines({ language: 'en', runs: [run] });
  await page.click('#pastButton');
  assert.deepEqual(texts(page, '#pastRows .past-state'), ['Implement in progress · tasks 0/2']);
});

test('releasing shows the calls that are left and names the run as it is', async () => {
  const stopped = withLeftCall(sddRun({ current: 'plan' }));
  Object.assign(stopped.steps.plan, { status: 'awaiting', pause: { kind: 'failure', error: 'x', visit: 3 } });
  stopped.steps.approve = { ...stopped.steps.approve, status: 'pending', pause: undefined };
  const cases = [[withLeftCall(finishedRun({ id: 'r1', status: 'cancelled', pauseSeq: 9 })), 9], [stopped, 3]] as const;
  for (const [run, visit] of cases) {
    const page = await openRoutines({ language: 'en', runs: [run] });
    await page.click('[data-id="run:r1"]');
    await press(page, '#runCards [data-details]');
    await press(page, '#readerBody [data-node="plan"]');
    assert.match(page.text('#detailStep'), /Calls not confirmed to have ended/);
    assert.match(page.text('#detailFolder'), /Cannot be cleaned up|Can be cleaned up once/);
    assert.equal(page.$('#detailFolder [data-act="cleanup"]').disabled, true);
    await press(page, '#detailFolder [data-act="askRelease"]');
    assert.match(page.text('#detailFolder'), /Releases 1 AI call that is .*process 4321/);
    await press(page, '#detailFolder [data-act="keep"]');
    assert.equal(page.$('#detailFolder [data-act="release"]'), null);
    await press(page, '#detailFolder [data-act="askRelease"]');
    await press(page, '#detailFolder [data-act="release"]');
    assert.deepEqual(page.sent.at(-1), { type: 'flow_decision', runId: 'r1', nodeId: 'plan', visit, action: 'release' });
    const sent = page.sent.length;
    await press(page, '#detailFolder [data-act="release"]');
    assert.equal(page.sent.length, sent, 'not twice');
    await page.receive({ type: 'flow_decision_result', runId: 'r1', nodeId: 'plan', ok: false, error: 'changed <b>' });
    assert.equal(page.text('#readerError'), 'changed <b>');

    run.steps.plan.attempts[0].termination = 'abandoned';
    await page.push(later(run));
    assert.equal(page.$('#detailFolder [data-act="release"]'), null);
    assert.match(page.text('#detailStep'), /Released calls.*released/);
    assert.doesNotMatch(page.text('#detailStep'), /Calls not confirmed/);
  }
});

test('the question about releasing is for one stop of one run', async () => {
  const runs = ['r1', 'r2'].map((id) => withLeftCall(finishedRun({ id, status: 'cancelled', pauseSeq: 9 })));
  const page = await openRoutines({ language: 'en', runs });
  const asked = () => page.$('#detailFolder [data-act="release"]') !== null;
  openReader({ kind: 'run', runId: 'r1', nodeId: 'plan' });
  await page.click('#readerTitle');
  await press(page, '#detailFolder [data-act="askRelease"]');
  assert.equal(asked(), true);
  await page.push(later(Object.assign(runs[0], { pauseSeq: 10 })));
  assert.equal(asked(), false, 'another stop');
  await press(page, '#detailFolder [data-act="askRelease"]');
  assert.equal(asked(), true);
  openReader({ kind: 'run', runId: 'r2', nodeId: 'plan' });
  await page.click('#readerTitle');
  assert.equal(asked(), false, 'another run');
  await press(page, '#readerPath button');
  assert.equal(asked(), false, 'and back');
});

test('cleaning up asks once more and a refusal stays in the window', async () => {
  const run = finishedRun({ id: 'r1', baseCommit: 'abc1234' });
  const page = await openRoutines({ language: 'en', runs: [run], replies: { 'POST /api/flows/runs/r1/cleanup': () => ({ status: 409, body: { error: 'in use' } }) } });
  await page.click('[data-id="run:r1"]');
  assert.equal(page.text('#runCards [data-details]'), 'Clean up the worktree');
  await press(page, '#runCards [data-details]');
  const cleanup = '#detailFolder [data-act="cleanup"]';
  await press(page, cleanup);
  assert.deepEqual([page.text(cleanup), posts(page)], ['Delete them?', []]);
  await press(page, cleanup);
  assert.deepEqual(posts(page), [['/api/flows/runs/r1/cleanup', {}]]);
  assert.equal(page.$('#reader').open, true);
  assert.equal(page.text('#readerError'), 'in use');
  page.reply('POST /api/flows/runs/r1/cleanup', () => ({ body: {} }));
  await press(page, cleanup);
  await press(page, cleanup);
  delete run.worktree;
  delete run.branch;
  await page.push(later(run));
  assert.equal(page.text('#detailFolder'), 'WorktreeCleaned up');
  assert.equal(page.$('#readerError').hidden, true);
});

test('a clean-up that takes long is asked for once, and one that worked leaves no refusal', async () => {
  const run = finishedRun({ id: 'r1', baseCommit: 'abc1234' });
  const cleaned = later(structuredClone(run));
  delete cleaned.worktree;
  delete cleaned.branch;
  let answer: (value: object) => void = () => {};
  const replies = { 'POST /api/flows/runs/r1/cleanup': () => new Promise((resolve) => { answer = resolve; }) as any };
  const cleanup = '#detailFolder [data-act="cleanup"]';
  const open = async () => {
    const page = await openRoutines({ language: 'en', runs: [run], replies });
    openReader({ kind: 'run', runId: 'r1' });
    await page.click('#readerTitle');
    await press(page, cleanup);
    await press(page, cleanup);
    return page;
  };
  const page = await open();
  mock.timers.tick(20_000);
  assert.equal(page.$(cleanup).disabled, true);
  answer({ body: { ok: true } });
  await page.click('#readerTitle');
  assert.equal(page.$(cleanup).disabled, true, 'the run has not changed yet');
  mock.timers.tick(5000);
  assert.equal(page.$(cleanup).disabled, false);

  const other = await open();
  answer({ status: 409, body: { error: 'in use' } });
  await other.click('#readerTitle');
  assert.equal(other.text('#readerError'), 'in use');
  await other.push(cleaned);
  assert.equal(other.$('#readerError').hidden, true, 'it was cleaned up elsewhere');
});

test('a run whose card was closed can be read again as a conversation', async () => {
  const page = await openRoutines({ language: 'en', runs: [finishedRun({ id: 'r2', card: 'closed' })], sessions: two() });
  await page.click('[data-id="s1"]');
  await page.click('#pastButton');
  await page.click(rowsOfPast(page)[0]);
  assert.equal(page.$('#readerCancel').hidden, true);
  assert.equal(page.document.querySelectorAll('#reader [data-act="approve"]').length, 1, 'only the one of a document');
  assert.equal(page.$('#readerFoot').hidden, true);
  await press(page, '#readerTalk');
  assert.equal(page.$('#reader').open, false);
  assert.equal(page.$('#runView').hidden, false);
  assert.equal(page.text('#runTitle'), 'Show the last activity');
  assert.equal(page.document.querySelectorAll('.row.sel').length, 0);
  assert.ok(page.$('#runEntries').children.length > 0);
});

test('an update keeps the chosen step and what was opened', async () => {
  const run = sddRun({ status: 'running', current: 'implement', conductor: { log: [ruled()] } });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  Object.assign(run.steps.implement, { status: 'running', startedAt: Date.now(), attempts: [callOf('a1', { taskId: 'T1', role: 'implement', outcome: undefined, termination: 'running' })], currentAttemptIds: ['a1'] });
  const page = await openRoutines({ language: 'en', runs: [run], sessions: two() });
  await page.click('[data-id="s1"]');
  openReader({ kind: 'run', runId: 'r1' });
  await page.receive({ type: 'sessions_list', sessions: two() });
  assert.equal(page.text('#detailStep h2'), 'Implement');
  assert.match(page.text('#detailStep'), /T1 Implement Opus high running/i);
  await press(page, '#readerBody [data-node="plan"]');
  assert.equal(page.text('#detailStep h2'), 'Write plan');
  await press(page, '#readerBody [data-node="implement"]');
  const why = page.$('#detailStep details');
  assert.match(why.textContent, /because/);
  why.open = true;
  page.$('#readerBody').scrollTop = 70;

  run.steps.implement.status = 'done';
  Object.assign(run.steps.implement.attempts[0], { outcome: 'completed', termination: 'confirmed', endedAt: run.steps.implement.attempts[0].startedAt + 60_000 });
  run.conductor!.log.push(ruled({ at: Date.now() + 1, reason: 'more' }));
  run.current = 'review';
  await page.push(later(run));
  assert.equal(page.text('#readerBody .seg[aria-pressed="true"]'), 'Implement');
  same(page.$('#detailStep details'), why);
  assert.equal(why.open, true);
  assert.equal(page.$('#readerBody').scrollTop, 70);
  assert.match(page.text('#detailStep'), /Done 1m/);

  await press(page, '#readerBody [data-doc="plan-v1"]');
  assert.equal(page.text('#readerTitle'), 'Write plan');
  await page.click('#readerPath button');
  assert.equal(page.text('#readerBody .seg[aria-pressed="true"]'), 'Implement');
  await page.click('#readerClose');
  assert.deepEqual(Object.keys(page.state.fullRuns), [], 'a run that nobody looks at is not kept');
});

test('files that could not be read are named', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun()] });
  await page.receive({ type: 'flow_runs', runs: [flowCard(sddRun())], pauseAt: DEFAULT_PAUSE_AT, problems: [unreadableRun('a<b>')] });
  await page.click('#pastButton');
  assert.match(page.text('#readerBody'), /^Some run files could not be read: a<b>\.json/);
});

test('a run is opened from its conversation, and one that cannot be read says why', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun()] });
  await page.click('[data-id="run:r1"]');
  await page.click('#runDetails');
  assert.equal(page.text('#readerTitle'), 'Show the last activity');
  assert.equal(page.text('#detailStep h2'), 'Approve plan');
  await press(page, '#readerCancel');
  assert.equal(page.text('#readerCancel'), 'Cancel it?');
  await press(page, '#readerCancel');
  assert.deepEqual(posts(page), [['/api/flows/runs/r1/cancel', {}]]);
  await page.click('#readerClose');
  await page.click('#runStrip [data-node="plan"]');
  assert.equal(page.text('#detailStep h2'), 'Write plan');

  const other = await openRoutines({ language: 'en', runs: [sddRun()], replies: { 'GET /api/flows/runs/r1': () => ({ status: 500, body: { error: 'broken' } }) } });
  await other.click('#pastButton');
  await other.click(rowsOfPast(other)[0]);
  assert.match(other.text('#readerBody'), /The run could not be read: broken/);
  openReader({ kind: 'doc', runId: 'r1', artifactId: 'plan-v1' });
  assert.notEqual(other.text('#readerTitle'), '');
});

test('rulings of the same time stay open by themselves, and every time is written the same way', async () => {
  const at = Date.now();
  const run = sddRun({ status: 'running', current: 'implement', conductor: { log: [ruled({ at, reason: 'first' }), ruled({ at, reason: 'second' })] } });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  const page = await openRoutines({ language: 'en', runs: [run] });
  openReader({ kind: 'run', runId: 'r1' });
  await page.click('#readerTitle');
  const rulings = () => [...page.document.querySelectorAll('#detailConductor details')] as any[];
  const shown = () => rulings().map((el) => [el.querySelector('p').textContent, el.open]);
  rulings()[1].open = true;
  run.conductor!.log.push(ruled({ at: at - 60_000, reason: 'earlier' }));
  await page.push(later(run));
  assert.deepEqual(shown(), [['earlier', false], ['first', false], ['second', true]]);
  assert.deepEqual(texts(page, '#detailConductor time'), ['12:59', '13:00', '13:00']);
  assert.deepEqual(texts(page, '#detailHistory time').slice(-3), ['12:59', '13:00', '13:00']);
});

test('the folder cannot be cleaned up while a question is answered, and a call that is left can be released', async () => {
  const run = finishedRun({ id: 'r1', pauseSeq: 9, questions: [questionOf('q1', { status: 'running', answer: undefined, endedAt: undefined, termination: 'running' })] });
  const page = await openRoutines({ language: 'en', runs: [run] });
  await page.click('[data-id="run:r1"]');
  await press(page, '#runDetails');
  const cleanup = '#detailFolder [data-act="cleanup"]';
  assert.match(page.text('#detailFolder'), /Clean up is not possible: a question is being answered/);
  assert.deepEqual([page.$(cleanup).disabled, page.$('#detailFolder [data-act="askRelease"]')], [true, null]);

  run.questions = [questionOf('q1', { status: 'failed', answer: undefined, error: 'cut <b>', termination: 'unconfirmed', handles: [{ kind: 'process', pid: 4321, parentPid: 0, creationTime: null }] })];
  await page.push(later(run));
  assert.equal(page.$(cleanup).disabled, true);
  await press(page, '#detailFolder [data-act="askRelease"]');
  assert.match(page.text('#detailFolder'), /Releases 1 AI call that is .*process 4321.*question 1 after the end: cut <b>/);
  await press(page, '#detailFolder [data-act="release"]');
  const nodeId = run.definition.nodes.at(-1)!.id;
  assert.deepEqual(page.sent.at(-1), { type: 'flow_decision', runId: 'r1', nodeId, visit: 9, action: 'release' });

  await page.receive({ type: 'flow_decision_result', runId: 'r1', nodeId, ok: true });
  run.questions[0].termination = 'abandoned';
  await page.push(later(run));
  assert.deepEqual([page.$(cleanup).disabled, page.$('#detailFolder [data-act="release"]')], [false, null]);
});

const CLEANUP = 'POST /api/flows/runs/r1/cleanup';
const WHOLE = '#detailFolder .acts [data-act="cleanup"]';
const ofRepo = (id: string) => `#detailFolder [data-act="cleanup"][data-repo="${id}"]`;
const reposShown = (page: any) => texts(page, '#detailFolder tr').map((text) => text.replace(/ ?(Clean up|정리)$/, ''));

/** Ended, over three repositories, with a commit in the first */
function reposRun(over: Partial<FlowRun> = {}): FlowRun {
  const run = finishedRun({
    id: 'r1', repoId: 'api',
    repos: ['api', 'web', 'app'].map((repoId, at) => ({
      repoId, repoKey: repoId, repoPath: `C:/src/${repoId}`, state: 'ready', worktree: `C:/wt/r1/${repoId}`, branch: 'flow/r1', baseCommit: String(at).repeat(40), confirmedHead: String(at).repeat(40),
    })), ...over,
  });
  run.steps.implement.attempts = [callOf('a1', { taskId: 'T1', role: 'implement', repoId: 'api', checkpoint: { commits: ['c'.repeat(40)], artifactIds: [] } })];
  return run;
}

function clean(run: FlowRun, ...ids: string[]): FlowRun {
  for (const repo of run.repos!) {
    if (!ids.includes(repo.repoId)) continue;
    repo.state = 'cleaned';
    delete repo.worktree;
    delete repo.branch;
  }
  return later(run);
}

const withoutRoot = (run: FlowRun) => {
  delete run.worktree;
  delete run.branch;
  delete run.leftovers;
  return later(run);
};

async function openFolder(run: FlowRun, options: Parameters<typeof openRoutines>[0] = {}) {
  const page = await openRoutines({ language: 'en', runs: [run], ...options });
  openReader({ kind: 'run', runId: run.id });
  await page.click('#readerTitle');
  return page;
}

test('a run over several repositories is named by its group or its first one, and found by any of them', async () => {
  const runs = [reposRun(), reposRun({ id: 'r2', repoGroupName: 'All <b>' }), finishedRun({ id: 'r3', repoId: 'other' })];
  const page = await openRoutines({ language: 'en', runs });
  const row = page.$('[data-id="run:r1"] .row-line');
  assert.match(row.textContent, / · api and 2 more · /);
  assert.deepEqual([row.title, page.$('[data-id="run:r3"] .row-line').title], ['api, web, app', '']);
  await page.click('[data-id="run:r2"]');
  assert.match(page.text('#runSub'), / · All <b> · /);
  assert.equal(page.$('#runSub').title, 'api, web, app');
  await page.click('[data-id="run:r3"]');
  assert.deepEqual([/ · other · /.test(page.text('#runSub')), page.$('#runSub').title], [true, '']);

  await page.click('#pastButton');
  assert.deepEqual(texts(page, '#pastRepo option'), ['All repositories', 'api', 'app', 'other', 'web']);
  const shown = () => rowsOfPast(page).map(({ dataset }) => dataset.run).sort();
  for (const [repo, ids] of [['web', ['r1', 'r2']], ['other', ['r3']], ['', ['r1', 'r2', 'r3']]] as const) {
    page.$('#pastRepo').value = repo;
    page.$('#pastRepo').dispatchEvent(new page.window.Event('change', { bubbles: true }));
    assert.deepEqual(shown(), ids);
  }
  assert.deepEqual([...page.document.querySelectorAll('#pastRows [title]')].map((el: any) => [el.textContent, el.title]).sort(),
    [['All <b>', 'api, web, app'], ['api and 2 more', 'api, web, app']]);
});

test('a notification about several repositories lists them all', async () => {
  const run = reposRun({ status: 'running', finishedAt: undefined, current: 'implement' });
  const page = await openRoutines({ language: 'en', runs: [run], sessions: two() });
  await page.click('[data-id="s1"]');
  await page.push(later(Object.assign(run, { status: 'done', finishedAt: Date.now(), current: null })));
  const source = page.$('#notesList .note-text[title]');
  assert.deepEqual([source.textContent, source.title], ['SDD · api and 2 more', 'api, web, app']);
});

test('one repository is cleaned up by itself, asked for once more, and its state changes with the run', async () => {
  const run = reposRun();
  const page = await openFolder(run, { replies: { [CLEANUP]: () => ({ body: { ok: true } }) } });
  assert.deepEqual(reposShown(page), ['apiflow/r11 commit', 'webflow/r1no changes', 'appflow/r1no changes']);
  assert.match(page.text('#detailRun'), /Base commit ?api\s0{40}\sweb\s1{40}\sapp\s2{40}/);
  assert.deepEqual([page.text(WHOLE), page.$(ofRepo('web')).getAttribute('aria-label')], ['Clean up all', 'web: Clean up']);

  await press(page, ofRepo('api'));
  assert.equal(page.$(ofRepo('api')).getAttribute('aria-label'), 'api: Delete them?');
  await press(page, ofRepo('web'));
  assert.deepEqual([posts(page), page.text(ofRepo('api')), page.text(ofRepo('web'))], [[], 'Clean up', 'Delete them?'], 'each asks by itself');
  await press(page, ofRepo('web'));
  assert.deepEqual(posts(page), [['/api/flows/runs/r1/cleanup', { repoId: 'web' }]]);

  await page.push(later(Object.assign(run, { repos: run.repos!.map((repo) => ({ ...repo, ...(repo.repoId === 'web' && { lastCommit: repo.baseCommit }) })) })));
  assert.equal(page.$(ofRepo('api')).disabled, true, 'the save before the removal is not the end');
  await page.push(clean(run, 'web'));
  assert.deepEqual(reposShown(page), ['apiflow/r11 commit', 'webcleaned up', 'appflow/r1no changes']);
  assert.deepEqual([page.$(ofRepo('web')), page.$(ofRepo('api')).disabled, page.$(WHOLE).disabled], [null, false, false]);
});

test('what a clean-up leaves is told with its reason, also when the refusal comes before the update', async () => {
  const run = reposRun();
  const refusal = 'app: in use';
  const page = await openFolder(run, { replies: { [CLEANUP]: () => ({ status: 409, body: { error: refusal } }) } });
  await press(page, WHOLE);
  await press(page, WHOLE);
  assert.deepEqual(posts(page), [['/api/flows/runs/r1/cleanup', {}]]);
  assert.equal(page.text('#readerError'), refusal);
  run.leftovers = [{ repoId: 'app', folders: ['C:/wt/r1/app', 'C:/wt/r1-tasks/app'], reason: 'in use <b>: C:/wt/r1/app' }];
  await page.push(clean(run, 'api', 'web'));
  assert.equal(page.text('#readerError'), refusal, 'the ones that are done do not take it away');
  assert.deepEqual(reposShown(page), ['apicleaned up', 'webcleaned up', 'appflow/r1no changes']);
  assert.deepEqual(texts(page, '#detailFolder .kept li'), ['appin use <b>: C:/wt/r1/appFolders left: C:/wt/r1-tasks/app']);
  assert.equal(page.$(WHOLE).disabled, false);
});

test('a run whose repositories are all cleaned up can be finished once its folder is free', async () => {
  const run = clean(reposRun(), 'api', 'web', 'app');
  run.leftovers = [{ folders: ['C:/wt/r1'], reason: 'busy' }];
  let answer: (value: object) => void = () => {};
  const page = await openRoutines({ language: 'ko', runs: [run], replies: { [CLEANUP]: () => new Promise((resolve) => { answer = resolve; }) as any } });
  await page.click('[data-id="run:r1"]');
  assert.equal(page.text('#runCards [data-details]'), '작업 폴더 정리');
  await press(page, '#runCards [data-details]');
  assert.match(page.text('#detailFolder'), /저장소는 모두 정리했지만 실행 폴더를 지우지 못했습니다/);
  assert.deepEqual(texts(page, '#detailFolder .kept li'), ['실행 폴더busy남은 폴더: C:/wt/r1']);
  assert.deepEqual([page.text(WHOLE), page.document.querySelectorAll('#detailFolder [data-repo]').length], ['전체 정리', 0]);
  await press(page, WHOLE);
  await press(page, WHOLE);
  answer({ body: { ok: true } });
  await page.push(withoutRoot(run));
  assert.deepEqual([page.$(WHOLE), page.$('#detailFolder .kept'), reposShown(page)], [null, null, ['api정리됨', 'web정리됨', 'app정리됨']]);
  assert.match(page.text('#detailFolder'), /정리했습니다/);
  await page.click('#readerClose');
  assert.equal(page.$('#runCards [data-details]'), null);
});

test('the folder around the repositories has not failed to go while it is being cleaned up', async () => {
  const run = reposRun();
  let answer: (value: object) => void = () => {};
  const page = await openFolder(run, { replies: { [CLEANUP]: () => new Promise((resolve) => { answer = resolve; }) as any } });
  await press(page, WHOLE);
  await press(page, WHOLE);
  await page.push(clean(run, 'api', 'web', 'app'));
  assert.doesNotMatch(page.text('#detailFolder'), /could not be deleted/);
  assert.equal(page.$(WHOLE).disabled, true);
  answer({ status: 409, body: { error: 'busy' } });
  await page.click('#readerTitle');
  assert.match(page.text('#detailFolder'), /could not be deleted/);
  assert.equal(page.$(WHOLE).disabled, false);
});

test('a run that goes on shows its repositories, but nothing of them can be cleaned up yet', async () => {
  const page = await openFolder(reposRun({ status: 'running', finishedAt: undefined, current: 'implement' }));
  assert.match(page.text('#detailFolder'), /Can be cleaned up once the run is stopped/);
  assert.deepEqual([ofRepo('api'), ofRepo('web'), WHOLE].map((selector) => page.$(selector).disabled), [true, true, true]);
});

test('the calls of a step tell their context and output', async () => {
  const run = sddRun({ status: 'running', current: 'implement' });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  Object.assign(run.steps.implement, { status: 'running', startedAt: Date.now(), attempts: [
    callOf('a1', { no: 1, taskId: 'T1', role: 'implement', tokens: { context: 241_000, output: 76_000 } }),
    callOf('a2', { no: 2, taskId: 'T2', role: 'implement' }),
    callOf('a3', { no: 3, taskId: 'T3', role: 'implement', outcome: undefined, termination: 'running' }),
  ] });
  const page = await openRoutines({ language: 'ko', runs: [run] });
  await page.receive({ type: 'flow_tokens', tokens: { r1: { a3: 198_000 } } });
  openReader({ kind: 'run', runId: 'r1' });
  await page.receive({ type: 'sessions_list', sessions: [] });
  const table = () => page.$('#detailStep .calls table');
  const ends = () => [...table().querySelectorAll('tr')].map((row: any) => [...row.children].slice(-2).map((cell: any) => cell.textContent));
  assert.deepEqual(ends(), [['컨텍스트', '출력'], ['241k', '76k'], ['–', '–'], ['198k', '–']]);
  const before = table();
  await page.receive({ type: 'flow_tokens', tokens: { r1: { a3: 412_000 } } });
  assert.deepEqual(ends().at(-1), ['412k', '–']);
  same(table(), before, 'drawn anew, a table that was scrolled sideways would jump back');
});
