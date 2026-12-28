import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowRun, TaskState } from '../src/flow/types.js';
import { session } from './helpers/dashboard.js';
import { callOf, endedRun, openRoutines, questionOf, sddRun, talkingRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { refreshTimes } from '../src/dashboard/js/dom.js';
// @ts-expect-error plain browser module without types
import { markCut } from '../src/dashboard/js/run-view.js';

// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const clean = (el: any) => el.textContent.replace(/\s+/g, ' ').trim();
const entries = (page: any): any[] => [...page.$('#runEntries').children];
const last = (page: any) => clean(entries(page).at(-1));
const later = (run: FlowRun): FlowRun => Object.assign(run, { rev: run.rev + 1, updatedAt: run.updatedAt + 1 });

async function openRun(run: FlowRun, options: Parameters<typeof openRoutines>[0] = {}) {
  const page = await openRoutines({ language: 'en', runs: [run], ...options });
  await page.click('[data-id="run:r1"]');
  return page;
}

test('an update keeps what did not change on the page', async () => {
  const run = talkingRun('x'.repeat(20_000)); // the design step has answered and waits
  const page = await openRoutines({ runs: [run] });
  await page.click('[data-id="run:r1"]');
  const answer = page.$('#runEntries .md');
  run.rev += 1;
  run.updatedAt += 1;
  await page.push(run);
  same(page.$('#runEntries .md'), answer);
});

test('only the answer that is waited on is shown whole', async () => {
  const run = talkingRun('first');
  const at = run.chat[0].at;
  run.chat.push({ nodeId: 'chat', role: 'user', text: 'and?', at: at + 1, attemptId: '' }, { nodeId: 'chat', role: 'ai', text: 'second', at: at + 2, attemptId: 'a1' });
  const page = await openRun(run);
  const answers = () => entries(page).filter((entry) => entry.querySelector('.md')).map((entry) => [clean(entry.querySelector('.md')), entry.querySelector('.clip') !== null]);
  assert.deepEqual(answers(), [['first', true], ['second', false]]);
  assert.equal(clean(entries(page).at(-1).querySelector('.who')), 'DesignOpus highOpen');
  assert.equal(clean(entries(page)[2].querySelector('.me')), 'and?');
  delete run.steps.chat.pause;
  await page.push(later(run));
  assert.deepEqual(answers(), [['first', true], ['second', true]]);
});

test('what holds more than it shows is marked', async () => {
  const page = await openRun(talkingRun('x'));
  const box = page.$('#runEntries .clip.lines');
  for (const [height, cut] of [[300, true], [100, false]] as const) {
    Object.defineProperties(box, { clientHeight: { value: 100, configurable: true }, scrollHeight: { value: height, configurable: true } });
    markCut(page.$('#runEntries'));
    assert.equal(box.classList.contains('cut'), cut);
  }
  assert.equal(clean(box.nextElementSibling), 'Show the whole request');
});

test('each thing that was done is one line', async () => {
  const run = sddRun();
  const at = run.updatedAt;
  const own = { nodeId: 'approve', visit: 3, active: true };
  run.decisions = [
    { ...own, action: 'reject', reworkTo: 'plan', comment: 'split T2', at: at + 1 },
    { ...own, nodeId: 'implement', taskId: 'T1', action: 'extra_rework', comment: 'F1', at: at + 2 },
    { ...own, action: 'rule_findings', at: at + 3 },
  ];
  const by = { by: 'opus high', reason: 'because' };
  run.conductor = { log: [
    { ...by, nodeId: 'plan', kind: 'findings', decision: '고침 1 · 둠 2 · 사람에게 3', applied: 'auto', at: at + 4 },
    { ...by, nodeId: 'implement', taskId: 'T1', kind: 'failure', decision: 'tier_up:상', applied: 'opinion', at: at + 5 },
    { ...by, nodeId: 'plan', kind: 'failure', decision: 'ask', applied: 'failed', at: at + 6 },
  ] };
  run.artifacts.push({
    id: 'final-review-v2', nodeId: 'final-review', version: 2, kind: 'doc', file: 'x', active: true, createdAt: at + 7,
    review: { verdict: 'skipped', findings: 2, by: ['opus high', 'opus high'] },
  });
  const page = await openRun(run);
  const lines = entries(page).slice(1).map((entry) => clean(entry.querySelector('.log-line')));
  assert.deepEqual(lines, [
    'Write plan written · Write plan v1',
    'Approve plan You sent it back to Write plansplit T2',
    'Implement · T1 You allowed one more rework',
    'Approve plan Findings ruled on (by you)',
    'Write plan Conductor ruled: fix 1, keep 2, left to you 3 · Whybecause',
    'Implement · T1 Conductor: Again, one tier up (상) (opinion only) · Whybecause',
    'Write plan The conductor could not decide · Whybecause',
    'Final review round 2 skipped, partly reviewed · 2 findings · Opus high · Final review v2',
  ]);
  assert.equal(page.text('#runTitle'), 'Show the last activity');
  assert.match(page.text('#runSub'), /^SDD · app · started /);
  assert.equal(page.$('#runStrip [aria-current]').textContent, 'Approve plan');
});

test('the tasks are a table that is brought up to date in its place', async () => {
  const run = sddRun({ status: 'running', current: 'implement' });
  Object.assign(run.steps.implement, { status: 'running', startedAt: run.updatedAt + 1, tasksDone: ['T1'] });
  run.steps.implement.attempts = [callOf('a1', { taskId: 'T1', role: 'implement' }), callOf('a2', { taskId: 'T2', role: 'implement', termination: 'running' })];
  const page = await openRun(run);
  const table = () => [...page.document.querySelectorAll('#runEntries .tasks tbody tr')].map((row: any) => [...row.cells].map(clean).concat(row.querySelector('.tag').className));
  assert.match(clean(page.$('#runEntries .who')), /tasks 1\/2$/);
  assert.deepEqual(table(), [['T1', 'Task T1', 'Opus high', 'Done', '1', 'tag done'], ['T2', 'Task T2', 'Opus high', 'Running', '1', 'tag run']]);
  const request = entries(page)[0];
  run.steps.implement.attempts[1].termination = 'confirmed';
  run.steps.implement.pause = { kind: 'failure', error: 'x', visit: 4, since: Date.now(), judging: true };
  await page.push(later(run));
  assert.equal(table()[1].at(-1), 'tag run', 'the conductor looks at it');
  delete run.steps.implement.pause.judging;
  await page.push(later(run));
  assert.equal(table()[1].at(-1), 'tag wait');
  same(entries(page)[0], request);

  const failedCheck = { ok: false, code: 2, tail: '', timedOut: false };
  run.definition.nodes.find(({ id }) => id === 'implement')!.implement = { mode: 'loop', loop: { goal: { text: 'x' } } };
  run.steps.implement.loop = { roleIndex: 0, budget: 5, remaining: [], rounds: [
    { no: 1, commit: '0123456789ab', check: failedCheck, judge: { achieved: false, remaining: ['a', '<b>'] }, outcome: 'not_yet' }, { no: 2 },
  ] };
  await page.push(later(run));
  const rounds = [...page.document.querySelectorAll('#runEntries .tasks tbody tr')].map((row: any) => [...row.cells].map((cell: any) => cell.textContent));
  assert.deepEqual(rounds, [['1', '–', '01234567', 'failed (code 2)', 'not yet', 'a<b>'], ['2', '–', '–', '–', '–', '']]);
});

test('tasks that run at the same time tell their tier and why one has stopped', async () => {
  const run = sddRun({ status: 'running', current: 'implement' });
  run.artifacts[0].tasks!.push({ id: 'T3', title: 'Task T3', body: '', done: '' });
  run.definition.nodes.find(({ id }) => id === 'implement')!.implement = { mode: 'parallel' };
  const task = (status: TaskState['status'], pause?: TaskState['pause']): TaskState => ({ status, failures: 0, conflictRounds: 0, keptBranches: [], ...(pause && { pause }) });
  Object.assign(run.steps.implement, {
    status: 'running', startedAt: run.updatedAt + 1, taskTiers: { T1: { tier: '상', by: 'rule' } },
    tasks: { T1: task('awaiting', { kind: 'merge_conflict', files: [], visit: 4 }), T2: task('failed'), T3: task('running') },
  });
  const page = await openRun(run);
  const table = [...page.document.querySelectorAll('#runEntries .tasks tr')].map((row: any) => [...row.cells].map(clean).concat(row.querySelector('.tag')?.className ?? ''));
  assert.deepEqual(table, [
    ['Task', 'Tier', 'By', 'Status', 'Calls', ''],
    ['T1', 'Task T1', '상', '–', 'Merge conflict', '–', 'tag wait'],
    ['T2', 'Task T2', '–', '–', 'Failed', '–', 'tag fail'],
    ['T3', 'Task T3', '–', '–', 'Running', '–', 'tag run'],
  ]);
});

test('a round names the model that ran it', async () => {
  const run = sddRun({ status: 'running', current: 'implement' });
  const node = run.definition.nodes.find(({ id }) => id === 'implement')!;
  Object.assign(node, { roles: [{ ai: 'claude', model: 'haiku' }, { ai: 'claude', model: 'sonnet' }], implement: { mode: 'loop', loop: { goal: { text: 'x' } } } });
  const start = run.updatedAt + 100;
  const call = (id: string, round: number, model: string, over: object = {}) => callOf(id, { role: 'implement', round, model, effort: undefined, startedAt: start + round, ...over });
  Object.assign(run.steps.implement, {
    status: 'running', startedAt: start,
    attempts: [
      call('kept', 1, 'fable', { startedAt: start - 2, checkpoint: { commits: ['c1'], artifactIds: [] } }),
      call('older', 2, 'fable', { startedAt: start - 1 }),
      call('picked', 3, 'opus', { roleIndex: 0 }),
      call('next', 4, 'sonnet', { termination: 'running', outcome: undefined }), call('judge', 4, 'opus', { role: 'judge' }),
    ],
    loop: { roleIndex: 1, budget: 5, remaining: [], rounds: [{ no: 1, roleIndex: 0, commit: 'c1' }, { no: 2, roleIndex: 1 }, { no: 3, roleIndex: 0 }, { no: 4 }, { no: 5 }] },
  });
  const page = await openRun(run);
  const names = [...page.document.querySelectorAll('#runEntries .tasks tbody tr')].map((row: any) => row.cells[1].textContent);
  assert.deepEqual(names, ['Fable', 'Sonnet', 'Opus', 'Sonnet', '–']);
});

test('every line shows the clock, and the first one of another day its date', async (tc) => {
  tc.mock.timers.enable({ apis: ['setInterval', 'Date'], now: new Date(2026, 11, 24, 15, 0).getTime() });
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 5).getTime();
  const run = talkingRun('x', { createdAt: at(22, 13) });
  run.chat = [at(22, 14), at(23, 9), at(23, 10), at(24, 8)].map((time) => ({ nodeId: 'chat', role: 'user' as const, text: 'y', at: time, attemptId: '' }));
  const page = await openRun(run);
  const times = (of = page) => entries(of).map((entry) => [...entry.querySelectorAll('time span')].map((el) => el.textContent).filter(Boolean).join(' '));
  assert.deepEqual(times(), ['12/22 13:05', '14:05', '12/23 09:05', '10:05', '12/24 08:05'], 'today too, after an earlier day');
  assert.match(page.text('#runSub'), /started 12\/22 13:05$/);

  tc.mock.timers.setTime(at(22, 15));
  run.chat = run.chat.slice(0, 1);
  const today = await openRun(run);
  assert.deepEqual(times(today), ['13:05', '14:05'], 'a run of today alone');
  assert.match(today.text('#runSub'), /started 13:05$/);
  refreshTimes(today.document, at(23, 0));
  tc.mock.timers.setTime(at(23, 0));
  tc.mock.timers.tick(30_000);
  assert.match(today.text('#runSub'), /started 12\/22 13:05$/);
  assert.deepEqual(times(today), ['12/22 13:05', '14:05'], 'after midnight');
});

test('a run that cannot be read says why and can be read again', async () => {
  const run = sddRun();
  let body: object = { error: 'broken <file>' };
  const page = await openRun(run, { replies: { 'GET /api/flows/runs/r1': () => ('error' in body ? { status: 500, body } : { body }) } });
  assert.equal(page.text('#runEntries'), 'The run could not be read: broken <file>Read again');
  assert.equal(page.text('#runTitle'), 'Show the last activity');
  body = { run };
  page.$('#runEntries [data-again]').click();
  assert.equal(page.text('#runEntries'), 'Reading the run…');
  await page.click('#runTitle');
  assert.equal(entries(page).length, 2);
});

test('the report is read once and shown in the conversation', async () => {
  const run = sddRun({ status: 'done', current: null, finishedAt: Date.now() });
  run.artifacts.push({ id: 'report-v1', nodeId: 'report', version: 1, kind: 'report', file: 'x', active: true, createdAt: Date.now() });
  const url = '/api/flows/artifacts/r1/report-v1';
  const page = await openRun(run, { replies: { [url]: () => ({ status: 404, body: { error: 'gone' } }) }, sessions: [session()] });
  assert.match(last(page), /Report.*The document could not be read: gone$/);
  page.reply(url, () => ({ text: '# All done' }));
  await page.click('[data-id="s1"]');
  assert.equal(entries(page).length, 0);
  await page.click('[data-id="run:r1"]');
  assert.equal(page.text('#runEntries .clip h1'), 'All done');
  await page.push(later(run));
  assert.equal(page.calls.filter((call) => call.url === url).length, 2);
});

test('a report that could not be read is read again once the hub is back', async () => {
  const run = sddRun({ status: 'done', current: null, finishedAt: Date.now() });
  run.artifacts.push({ id: 'report-v1', nodeId: 'report', version: 1, kind: 'report', file: 'x', active: true, createdAt: Date.now() });
  const url = '/api/flows/artifacts/r1/report-v1';
  const page = await openRun(run, { replies: { [url]: () => ({ status: 500, body: { error: 'gone' } }) } });
  assert.match(last(page), /could not be read: gone$/);
  page.reply(url, () => ({ text: '# All done' }));
  await page.drop();
  await page.reconnect();
  assert.equal(page.text('#runEntries .clip h1'), 'All done');
});

test('the conversation of a run is followed only when something was added near its end', async () => {
  const run = talkingRun('x');
  const page = await openRoutines({ runs: [run] });
  const stream = page.$('#runStream');
  let top = 0;
  const height = () => 800 * entries(page).length;
  Object.defineProperties(stream, {
    clientHeight: { get: () => (page.$('#runView').hidden ? 0 : 600) },
    scrollHeight: { get: height },
    scrollTop: { get: () => top, set: (value) => { top = Math.max(0, Math.min(value, height() - 600)); } },
  });
  await page.click('[data-id="run:r1"]');
  assert.equal(top, 1000, 'it opens at the end');
  const say = async () => {
    run.chat.push({ nodeId: 'chat', role: 'user', text: 'y', at: Date.now(), attemptId: '' });
    await page.push(later(run));
  };
  top = 900;
  await page.push(later(run));
  assert.equal(top, 900, 'nothing was added');
  await say();
  assert.equal(top, 1800);
  assert.equal(page.$('#runToBottom').hidden, true);
  top = 500;
  await say();
  assert.equal(top, 500);
  assert.equal(page.$('#runToBottom').hidden, false);
});

test('a narrow window has the way back to the list and the right column', async () => {
  const page = await openRun(sddRun(), { width: 390 });
  assert.equal(page.state.pane, 'main');
  await page.click('#runRailOpen');
  assert.equal(page.state.railOpen, true);
  await page.click('#railClose');
  same(page.document.activeElement, page.$('#runRailOpen'));
  await page.click('#runBack');
  assert.equal(page.state.pane, 'list');
});

test('an answer tells what was read and which model gave it', async () => {
  const run = endedRun({ questions: [
    questionOf('q1', { answer: '첫 답' }),
    questionOf('q2', { answer: '**둘째** <img src=x onerror=alert(1)>', read: { code: 'repo', changes: 'lost' } }),
  ] });
  const page = await openRoutines({ language: 'ko', runs: [run] });
  await page.click('[data-id="run:r1"]');
  const last = page.$('#runEntries').lastElementChild;
  assert.match(last.textContent, /질문의 답.*Opus high.*저장소의 지금 코드를 읽음 · 코드 변경은 되살리지 못함/s);
  assert.equal(last.querySelector('img'), null);
  assert.equal(last.querySelector('strong').textContent, '둘째');
  assert.equal(last.querySelector('.clip'), null);
  const first = page.$('#runEntries [data-reply="q1"]').closest('.ent');
  assert.equal(clean(first.querySelector('.clip')), '첫 답', 'an earlier answer is folded');
});

test('an answer about several repositories tells what was read of each', async () => {
  const repos = [
    { repoId: 'api', code: 'worktree', changes: 'whole' }, { repoId: 'web', code: 'repo', changes: 'lost', why: 'unread' },
    { repoId: '<img src=x>', code: 'gone', changes: 'lost', why: 'off_list' },
  ];
  const run = endedRun({ questions: [
    questionOf('q1', { read: { code: 'worktree', changes: 'cut', docsMissing: 1, repos } }),
    questionOf('q2', { read: { code: 'ai', changes: 'whole', repos: [{ repoId: 'api', code: 'ai', changes: 'none' }, { repoId: 'web', code: 'ai', changes: 'cut' }] } }),
    questionOf('q3', { read: { code: 'repo', changes: 'cut', repos: ['whole', 'none'].map((changes) => ({ repoId: changes, code: 'repo', changes, why: 'worktree' })) } }),
  ] });
  const page = await openRoutines({ language: 'ko', runs: [run] });
  await page.click('[data-id="run:r1"]');
  const told = (id) => page.$(`#runEntries [data-reply="${id}"]`).closest('.ent').querySelector('p.muted').innerHTML.split('<br>');
  assert.deepEqual(told('q1'), [
    '<b>api</b> 작업 폴더의 코드를 읽음 · 코드 변경 전체를 봄',
    '<b>web</b> 저장소의 지금 코드를 읽음 · 코드 변경은 되살리지 못함 · git에서 변경을 읽지 못함',
    '<b>&lt;img src=x&gt;</b> 저장소를 읽을 수 없어 기록만 봄 · 코드 변경은 되살리지 못함 · 설정에서 제거됨',
    '문서 1개는 읽지 못함',
  ]);
  assert.deepEqual(told('q2'), ['코드는 읽지 않고 기록만 봄', '<b>api</b> 코드 변경 없음', '<b>web</b> 코드 변경은 앞부분만 봄']);
  assert.deepEqual(told('q3'), [
    '<b>whole</b> 저장소의 지금 코드를 읽음 · 기록한 커밋까지의 코드 변경을 봄 · 작업 폴더를 확인하지 못함',
    '<b>none</b> 저장소의 지금 코드를 읽음 · 기록한 커밋까지는 코드 변경 없음 · 작업 폴더를 확인하지 못함',
  ]);
});

test('a question without an answer says why, and markup in it is text', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const at = Date.now() - 5000;
  const run = endedRun({ questions: [
    questionOf('q1', { at, text: `${evil}\nwhy?`, status: 'failed', answer: undefined, error: evil }),
    questionOf('q2', { at: at + 1, status: 'stopped', answer: undefined, endedAt: at + 30_001 }),
    questionOf('q3', { at: at + 2, endedAt: at + 30_002, model: evil, read: { code: 'gone', changes: 'cut', docsMissing: 2 } }),
    questionOf('q4', { at: at + 30_003, status: 'running', answer: undefined, endedAt: undefined }),
  ] });
  const page = await openRun(run);
  assert.equal(page.document.querySelectorAll('#runEntries img').length, 0);
  assert.equal(page.$('#runEntries .unanswered').textContent, `No answer: ${evil}`);
  const told = entries(page).slice(-4).map((entry) => clean(entry).replace(/^\d\d:\d\d /, ''));
  assert.match(told[1], /You stopped it$/);
  assert.match(told[2], /saw only the record, as the repository could not be read · saw only the first part of the changes · 2 documents could not be read ?Because of the plan$/);
  assert.match(told[3], /Why this way\?$/, 'no reply while it is being answered');
  assert.equal(entries(page).at(-2).querySelector('.clip'), null, 'the last answer stays open meanwhile');
});

test('an update keeps an answer that did not change', async () => {
  const run = endedRun({ questions: [questionOf('q1')] });
  const page = await openRun(run);
  const answer = page.$('#runEntries .md');
  await page.push(later({ ...run, questions: [...run.questions!, questionOf('q2', { at: Date.now(), status: 'running', answer: undefined, endedAt: undefined })] }));
  same(page.$('#runEntries .md'), answer);
});

test('the table of tasks names their repositories only in a run over several', async () => {
  const run = sddRun({ status: 'running', current: 'implement' });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  Object.assign(run.steps.implement, { status: 'running', startedAt: Date.now() });
  const heads = (page: any) => [...page.document.querySelectorAll('#runEntries .tasks th')].map(clean);
  assert.equal(heads(await openRun(run)).includes('Repository'), false);
  run.repos = ['api', 'web'].map((repoId) => ({ repoId, repoKey: repoId, repoPath: repoId, state: 'ready' }));
  run.artifacts[0].tasks!.forEach((task, at) => { task.repoId = ['api', 'web'][at]; });
  const page = await openRun(run);
  assert.deepEqual(heads(page).slice(0, 2), ['Task', 'Repository']);
  assert.deepEqual([...page.document.querySelectorAll('#runEntries .task-repo')].map(clean), ['api', 'web']);
});

const photo = (id: string) => ({ id, mimeType: 'image/png' as const, size: 3 });

/** A request with two photos, a message of a photo alone and a rejection with one */
function photoRun(): FlowRun {
  const run = talkingRun('What for?', { instructionPhotos: [photo('a'), photo('b')] });
  const at = run.chat[0].at;
  run.chat.push({ nodeId: 'chat', role: 'user', text: '', at: at + 1, attemptId: '', photos: [photo('c')] });
  run.decisions = [{ nodeId: 'approve', visit: 1, action: 'reject', active: true, reworkTo: 'plan', comment: 'split T2', artifactId: 'plan-v1', photos: [photo('d')], at: at + 2 }];
  return run;
}

const pictures = (page: any): any[] => [...page.document.querySelectorAll('#runEntries .sent-photos img')];
const shown = (entry: any) => [...entry.querySelectorAll('.sent-photos [data-photo]')].map((item: any) => [
  item.querySelector('img').getAttribute('src'), item.querySelector('[data-photo-open]').getAttribute('aria-label'), clean(item),
]);
const at = (id: string, n: number) => [`/api/flows/photos/r1/${id}`, `사진 ${n} 크게 보기`, `사진 ${n}`];

test('the photos of a request, a message and a rejection stand below what was written', async () => {
  const page = await openRun(photoRun(), { language: 'ko' });
  const [request, , message, rejection] = entries(page);
  assert.deepEqual(shown(request), [at('a', 1), at('b', 2)]);
  assert.ok(request.querySelector('.me + .sent-photos'));
  assert.deepEqual(shown(message), [at('c', 1)], 'the numbers start anew with each message');
  assert.equal(message.querySelector('.me'), null, 'no empty box for a message without a text');
  assert.deepEqual(shown(rejection), [at('d', 1)]);
  assert.ok(rejection.querySelector('.log-line > .said + .sent-photos'));
  assert.ok(pictures(page).every((img) => img.getAttribute('draggable') === 'false'));
});

test('a run without photos has no place for them', async () => {
  const run = talkingRun('What for?');
  run.chat.push({ nodeId: 'chat', role: 'user', text: 'and?', at: run.chat[0].at + 1, attemptId: '' });
  const page = await openRun(run);
  assert.equal(page.document.querySelectorAll('#runEntries :is(.sent-photos, img)').length, 0);
});

test('a picture of the record that cannot be read says so, and is not opened', async () => {
  const page = await openRun(photoRun(), { language: 'ko' });
  const button = page.$('#runEntries [data-photo-open]');
  button.querySelector('img').dispatchEvent(new page.window.Event('error'));
  assert.equal(clean(button), '사진을 찾지 못함');
  assert.equal(button.hasAttribute('aria-label'), false, 'its name is what it says');
  await page.click(button);
  assert.equal(page.$('#photoView').open, false);
});

test('an update does not read the photos again', async () => {
  const run = photoRun();
  const page = await openRun(run);
  const before = pictures(page);
  assert.equal(before.length, 4);
  run.chat.push({ nodeId: 'chat', role: 'ai', text: 'second', at: run.chat[0].at + 3, attemptId: 'a1' });
  await page.push(later(run));
  assert.equal(entries(page).some((entry) => clean(entry).includes('second')), true);
  pictures(page).forEach((img, no) => same(img, before[no]));
});
