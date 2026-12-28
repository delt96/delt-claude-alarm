import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { canReworkTo, pushJobAfter, retestJobBefore } from '../src/flow/job-rules.js';
import type { PushStatus, RepoPush } from '../src/flow/types.js';
import { callOf, openRoutines, sddRun } from './helpers/routines.js';
import { emptyStep } from './helpers/flow-engine-fixture.js';
// @ts-expect-error plain browser module without types
import * as model from '../src/dashboard/js/flow-model.js';

const REST = 400;
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 28, 13, 0).getTime() });
const press = (page: any, target: any) => { mock.timers.tick(REST); return page.click(target); };
const later = (run: any) => Object.assign(run, { rev: run.rev + 1, updatedAt: run.updatedAt + 1 });
const answers = (page: any): any[] => page.sent.filter(({ type }: any) => type === 'flow_decision');
const posts = (page: any): any[] => page.calls.filter(({ method }: any) => method === 'POST').map(({ url, body }: any) => [url, body]);
const reads = (page: any): string[] => page.calls.map(({ url }: any) => url).filter((url: string) => url.includes('/push-preview'));
const act = (id: string) => `#runCards [data-act="${id}"]`;
const acts = (page: any): string[] => [...page.document.querySelectorAll('#runCards .acts [data-act]')].map((button: any) => button.dataset.act);
const row = (page: any, name: string, root = '#runCards'): string => {
  const dt = [...page.document.querySelectorAll(`${root} dt`)].find((el: any) => el.textContent === name) as any;
  if (!dt) return '';
  const body = dt.nextElementSibling.cloneNode(true);
  for (const br of body.querySelectorAll('br')) br.replaceWith(' ');
  return body.textContent.replace(/\s+/g, ' ').trim();
};
const names = (page: any) => [...page.document.querySelectorAll('#runCards dt')].map((el: any) => el.textContent);

const CLAUDE = [{ ai: 'claude', model: 'opus', effort: 'high' }];
const NODES: any[] = [
  { id: 'impl', kind: 'implement', label: 'Implement', roles: CLAUDE, implement: { mode: 'sequential' } },
  { id: 'final', kind: 'review', label: 'Final review', roles: CLAUDE, review: { reworkTo: 'impl' } },
  { id: 'test', kind: 'job', label: 'Merge and test', roles: CLAUDE, instruction: 'x', job: { push: false } },
  { id: 'ok', kind: 'approve', label: 'Approve the push', approve: { reworkTo: 'impl' } },
  { id: 'push', kind: 'job', label: 'Push', roles: CLAUDE, instruction: 'x', job: { push: true } },
  { id: 'report', kind: 'report', label: 'Report' },
];
const defOf = (nodes: any[]): any => ({
  id: 'mine', name: 'Mine', preset: false, nodes: nodes.map((node, i) => ({ x: i, y: 0, ...structuredClone(node) })),
  edges: nodes.slice(1).map(({ id }, i) => ({ from: nodes[i].id, to: id, kind: 'next' })),
});

const answerOf = (over: object = {}): any => ({ status: 'done', summary: 'Merged **both**.', reason: null, tests: [], unchecked: [], documents: [], ...over });
const resultOf = (over: any = {}): any => ({
  push: [], merges: [{ repoId: 'be', conflicts: 0, merged: true }, { repoId: 'fe', conflicts: 1, merged: true }], review: { verdict: 'pass', findings: 0 },
  ...over, answer: answerOf(over.answer),
});
const pushOf = (repoId: string, status: PushStatus, over: Partial<RepoPush> = {}): RepoPush => ({ repoId, status, head: `${repoId}head01234`, remote: `${repoId}remote012`, ...over });

/** Waits at the approval before the push. result: null when nothing was merged and tested */
function jobRun({ nodes = NODES, result = resultOf() as any, over = {} as any } = {}): any {
  const run: any = sddRun({ definition: defOf(nodes), current: 'ok', defId: 'mine', defName: 'Mine', repoId: 'be', repoPath: 'C:/src/be', ...over });
  const at = run.createdAt;
  run.repos = ['be', 'fe'].map((repoId) => ({
    repoId, repoKey: repoId, repoPath: `C:/src/${repoId}`, state: 'ready', worktree: `C:/wt/${repoId}`, branch: 'flow/r1', baseCommit: 'b',
    target: { remote: 'origin', branch: 'main' },
  }));
  run.steps = Object.fromEntries(nodes.map(({ id }) => [id, emptyStep(id)]));
  for (const id of ['impl', 'final', 'test']) if (run.steps[id]) Object.assign(run.steps[id], { status: 'done', startedAt: at, endedAt: at + 1 });
  run.artifacts = [{ id: 'impl-v1', nodeId: 'impl', version: 1, kind: 'doc', file: 'impl-v1.md', active: true, createdAt: at + 10 }];
  if (run.steps.test && result) {
    run.steps.test.attempts = [callOf('t1', { startedAt: at + 11, endedAt: at + 19 })];
    run.artifacts.push({ id: 'test-v1', nodeId: 'test', version: 1, kind: 'doc', file: 'test-v1.md', active: true, createdAt: at + 20, job: result });
  }
  Object.assign(run.steps.ok ?? {}, { status: 'awaiting', startedAt: at + 30, pause: { kind: 'approve', visit: 3, since: at + 30, artifactId: 'impl-v1', artifactVersion: 1 } });
  return run;
}

/** The step that pushes, or another one, has stopped. */
function stoppedAt(nodeId: string, pause: object, job: object | undefined, run = jobRun()): any {
  Object.assign(run.steps.ok, { status: 'done', pause: undefined });
  Object.assign(run.steps[nodeId], {
    status: 'awaiting', startedAt: run.createdAt + 40, attempts: [callOf('p1', { startedAt: run.createdAt + 41, endedAt: run.createdAt + 50 })],
    pause: { visit: 5, since: run.updatedAt, ...pause }, ...(job && { job: { startHeads: {}, attemptId: 'p1', ...job } }),
  });
  run.current = nodeId;
  return run;
}

const line = (hash: string, subject: string) => ({ hash: hash.padEnd(40, '0'), subject });
const repoOf = (repoId: string, over: object = {}): any => ({
  repoId, target: { remote: 'origin', branch: 'main' }, head: `${repoId}-head`, remote: `${repoId}-remote`, status: 'not_pushed',
  commits: [line('a1', `${repoId} one`)], before: [], newUpstream: [], ...over,
});
const previewOf = (over: object = {}): any => ({ pushStep: 'push', retest: 'test', result: null, repos: [repoOf('be'), repoOf('fe')], ...over });
const PREVIEW = 'GET /api/flows/runs/r1/push-preview';

async function openRun(run: any, { preview = previewOf() as any, ...options }: any = {}) {
  const page: any = await openRoutines({ language: 'en', runs: [run], replies: { [PREVIEW]: () => ({ body: { preview } }) }, ...options });
  await page.click('[data-id="run:r1"]');
  return page;
}
const refused = (error: string) => ({ type: 'flow_decision_result', runId: 'r1', nodeId: 'ok', ok: false, error });

test('the page knows the places of AI tasks the way the hub does', () => {
  const kinds = [NODES, NODES.filter(({ id }) => id !== 'test'), [...NODES.slice(0, 5), { ...NODES[2], id: 'after', label: 'After' }, { ...NODES[3], id: 'ok2' }],
    [NODES[2], NODES[0], NODES[3], NODES[4]], NODES.slice(0, 4)];
  for (const nodes of kinds) {
    const def = defOf(nodes);
    for (const { id } of nodes) {
      assert.equal(model.pushJobAfter(def, id), pushJobAfter(def, id), `push after ${id}`);
      assert.equal(model.retestJobBefore(def, id), retestJobBefore(def, id), `retest before ${id}`);
      for (const { id: to } of nodes) assert.equal(model.canReworkTo(def, id, to), canReworkTo(def, id, to), `${id} to ${to}`);
    }
  }
});

test('an approval before a push asks 반영할까요?', async () => {
  const page = await openRun(jobRun(), { language: 'ko' });
  assert.equal(page.text('#runWaitTitle'), '반영할까요?');
  assert.deepEqual(reads(page), ['/api/flows/runs/r1/push-preview?node=ok']);
  assert.deepEqual(acts(page), ['approve', 'job_retest', 'fix']);
  assert.match(row(page, '승인할 것'), /Implement v1 .*저장소 2개 · 커밋 2개/);

  const plain = await openRun(jobRun({ nodes: NODES.filter(({ id }) => id !== 'push') }), { language: 'ko' });
  assert.equal(plain.text('#runWaitTitle'), '승인할까요? Implement v1');
  assert.deepEqual([reads(plain), acts(plain), names(plain)], [[], ['approve', 'fix'], ['승인할 것']]);
  assert.equal(plain.$(act('approve')).disabled, false);
});

test('the rest is drawn while the remote is read', async () => {
  let answer: (value: any) => void = () => {};
  const page = await openRun(jobRun({ result: resultOf({ answer: { tests: [{ repoId: 'be', name: 'build', result: 'pass', note: '' }] } }) }), {
    replies: { [PREVIEW]: () => new Promise((resolve) => { answer = resolve; }) },
  });
  assert.match(row(page, 'Latest main'), /be no conflicts.*fe the AI solved conflicts in 1 file, review passed/);
  assert.match(row(page, 'Tests'), /1 passed/);
  assert.equal(row(page, 'Commits to push'), 'Reading the remotes…');
  assert.deepEqual([page.$(act('approve')).disabled, page.$(act('job_retest')), page.$(act('fix')).disabled], [true, null, false]);
  answer({ body: { preview: previewOf() } });
  await page.click('#runTitle');
  assert.match(row(page, 'Commits to push'), /be 1 commit.*fe 1 commit/);
  assert.equal(page.$(act('approve')).disabled, false);
});

test('a preview that cannot be read says why and can be read again', async () => {
  const page = await openRun(jobRun(), { replies: { [PREVIEW]: () => ({ status: 409, body: { error: '작업 폴더가 없음' } }) } });
  assert.match(row(page, 'Commits to push'), /작업 폴더가 없음/);
  assert.equal(page.$(act('approve')).disabled, true);
  page.reply(PREVIEW, () => ({ body: { preview: previewOf() } }));
  await press(page, act('readPush'));
  assert.equal(page.$(act('approve')).disabled, false);
});

test('a failed test comes first and unchecked is never shown as passed', async () => {
  const tests = [
    { repoId: 'be', name: 'build', result: 'pass', note: '' }, { repoId: 'fe', name: 'unit', result: 'fail', note: '2 of 40' },
    { repoId: 'fe', name: 'e2e', result: 'not_run', note: 'no browser' },
  ];
  const page = await openRun(jobRun({ result: resultOf({ answer: { tests, unchecked: [{ repoId: 'fe', item: 'badge in the list', how: 'open it' }] } }) }));
  const text = row(page, 'Tests');
  assert.match(text, /^1 failed fe: unit \(2 of 40\)/);
  const [failed, passed, unknown] = ['1 failed', '1 passed', '2 not checked'].map((part) => text.indexOf(part));
  assert.ok(failed === 0 && failed < passed && passed < unknown, text);
  assert.doesNotMatch(text.slice(passed, unknown), /e2e|badge/);
  assert.match(text.slice(unknown), /fe: e2e \(no browser\).*fe: badge in the list How to check: open it/);
  const plain = resultOf({ answer: { unchecked: [{ repoId: 'fe', item: 'badge', how: ' ' }] } });
  assert.match(row(await openRun(jobRun({ result: plain })), 'Tests'), /fe: badge$/);
  assert.equal(row(await openRun(jobRun()), 'Tests'), 'no test results');
});

test('solved conflicts say passed, left with N findings or not reviewed', async () => {
  const told = async (review: object, conflicts = 1) => row(await openRun(jobRun({
    result: resultOf({ review, merges: [{ repoId: 'be', conflicts, merged: true }, { repoId: 'fe', conflicts: 0, merged: false }] }),
  })), 'Latest main');
  assert.match(await told({ verdict: 'pass', findings: 0 }), /conflicts in 1 file, review passed/);
  assert.match(await told({ verdict: 'left', findings: 3 }), /conflicts in 1 file, went on with 3 findings left/);
  assert.match(await told({ verdict: 'none', findings: 0, noReviewer: true }), /conflicts in 1 file, not reviewed/);
  assert.match(await told({ verdict: 'none', findings: 0, noReviewer: true }, 0), /be no conflicts.*fe nothing newly merged.*not reviewed/);
  const nothing = await told({ verdict: 'none', findings: 0 }, 0);
  assert.doesNotMatch(nothing, /review/);
});

test('a conflict solved by the step that pushes says that nobody reviewed it', async () => {
  const merges = [{ repoId: 'be', conflicts: 2, merged: true }, { repoId: 'fe', conflicts: 0, merged: true }];
  const page = await openRun(stoppedAt('push', NOT_PUSHED, { answer: answerOf(), merges, review: { verdict: 'none', findings: 0 } }));
  const entry = page.$('#runEntries').lastElementChild;
  assert.match(entry.textContent, /be the AI solved conflicts in 2 files, not reviewed/);
  assert.match(entry.textContent, /fe no conflicts(?!, not reviewed)/);
});

test('the commits that were not seen at the approval are counted by the hub', async () => {
  const took = { count: 45, unseen: 23, commits: [{ hash: 'c1', subject: 'x', unseen: true }] };
  const merges = [{ repoId: 'be', conflicts: 0, merged: true, took }, { repoId: 'fe', conflicts: 0, merged: true, took: { ...took, unseen: 0 } }];
  const page = await openRun(stoppedAt('push', NOT_PUSHED, { answer: answerOf(), merges }));
  const text = page.$('#runEntries').lastElementChild.textContent;
  assert.match(text, /be no conflicts · with 23 commits you had not seen/);
  assert.doesNotMatch(text, /fe no conflicts ·/);
});

test('what the step that pushes made by itself is told as not reviewed', async () => {
  const made = { commits: [{ hash: 'f1'.padEnd(40, '0'), subject: 'fix <b data-evil>' }], count: 3, edited: true };
  const merges = [{ repoId: 'be', conflicts: 0, merged: false, made }, { repoId: 'fe', conflicts: 0, merged: false, made: { commits: [], count: 0, edited: false } }];
  const told = async (list: object[]) => {
    const page = await openRun(stoppedAt('push', NOT_PUSHED, { answer: answerOf(), merges: list }));
    assert.equal(page.$('[data-evil]'), null);
    return row(page, 'Made after your approval', '#runEntries');
  };
  assert.match(await told(merges), /^be 3 commits of this step, not reviewed ?f1000000 fix <b data-evil> ?2 more ?a merge changed more than Git would have, not reviewed$/);
  assert.equal(await told(merges.slice(1)), '');
});

test('results from before the commits that go up are marked', async () => {
  const result = resultOf({ push: [pushOf('be', 'not_pushed', { head: 'be-tested' }), pushOf('fe', 'not_pushed', { head: 'fe-head' })], answer: { tests: [{ repoId: 'be', name: 'unit', result: 'pass', note: '' }] } });
  const page = await openRun(jobRun({ result }));
  for (const name of ['Latest main', 'Tests']) assert.match(row(page, name), /^HEAD has changed since this result: be\. It does not cover what would be pushed now/, name);
  assert.match(row(page, 'Tests'), /1 passed be: unit$/);
  assert.equal(page.$(act('approve')).disabled, false);
  result.push[0].head = 'be-head';
  assert.doesNotMatch((await openRun(jobRun({ result }))).text('#runCards'), /HEAD has changed/);
});

test('a merge step that was skipped after a call is not told as never done', async () => {
  const cut = async (job: object) => {
    const run = jobRun({ result: null });
    Object.assign(run.steps.test, { status: 'skipped', job: { startHeads: {}, ...job } });
    return openRun(run);
  };
  const page = await cut({});
  assert.match(row(page, 'Latest main'), /^Skipped after the AI had begun\. Whatever it merged was neither checked nor reviewed to the end$/);
  assert.doesNotMatch(page.text('#runCards'), /not merged or tested/);
  const finding = { severity: 'important', title: 'one side is gone <b data-evil>', detail: 'x' };
  for (const left of [{ fixing: [finding] }, { fix: [finding], fixing: [] }]) {
    const found = await cut(left);
    assert.match(row(found, 'Latest main'), /1 finding not fixed Important one side is gone <b data-evil>$/);
    assert.equal(found.$('[data-evil]'), null);
  }
});

test('what the AI had said when it stopped stays readable', async () => {
  const asked = { reason: 'Which side <b data-evil>?', tests: [{ repoId: 'be', name: 'lint', result: 'pass', note: '' }, { repoId: 'be', name: 'unit', result: 'fail', note: '3 of 40' }] };
  const said = /1 failed be: unit \(3 of 40\) 1 passed be: lint Which side <b data-evil>\?$/;
  const run = jobRun();
  const lapsed = { nodeId: 'ok', visit: 2, action: 'approval_lapsed', by: 'auto', active: true, detail: 'be: HEAD', asked, at: run.createdAt + 28 };
  const texts = (page: any) => [...page.document.querySelectorAll('#runEntries .log')].map((entry: any) => {
    for (const br of entry.querySelectorAll('br')) br.replaceWith(' ');
    return entry.textContent;
  }).filter((text: string) => text.includes('When the AI stopped'));
  run.decisions = [{ nodeId: 'push', visit: 2, action: 'job_answer', comment: 'left', active: false, asked, at: run.createdAt + 27 }, lapsed];
  const page = await openRun(run);
  assert.match(row(page, 'When the AI stopped'), said);
  const [told, ...more] = texts(page);
  assert.match(told, /You answered the AI and it went on.*When the AI stopped.*3 of 40.*Which side.*left$/);
  assert.equal(more.length, 0, 'the same is not told twice');
  assert.equal(page.$('[data-evil]'), null);

  run.decisions = [{ ...lapsed, asked: { reason: null, tests: asked.tests } }];
  const finished = await openRun(run);
  assert.match(row(finished, 'Result of the call before'), /3 of 40/, 'it had not stopped');
  assert.match(finished.text('#runEntries'), /Hub: approval taken back.*Result of the call before.*3 of 40/);
  assert.deepEqual([row(finished, 'When the AI stopped'), texts(finished)], ['', []]);
  run.decisions = [{ nodeId: 'push', visit: 2, action: 'job_retest', reworkTo: 'test', active: true, asked: { reason: 'only this', tests: [] }, at: run.createdAt + 27 }];
  assert.match(texts(await openRun(run))[0], /tested again.*When the AI stoppedonly this/);
  run.decisions[0].asked = { reason: null, tests: [] };
  assert.deepEqual(texts(await openRun(run)), []);
});

test('why the approval is locked, or asked again, stands first', async () => {
  const run = jobRun();
  run.decisions = [{ nodeId: 'ok', visit: 2, action: 'approval_lapsed', by: 'auto', active: true, detail: 'be: HEAD', asked: { reason: 'x', tests: [] }, at: run.createdAt + 28 }];
  const page = await openRun(run, { preview: previewOf({ repos: [repoOf('be', { unfinished: { merging: false, files: ['a.txt'], fileCount: 1 } }), repoOf('fe')] }) });
  assert.deepEqual(names(page).slice(0, 4), ['Left uncommitted', 'Approval taken back', 'When the AI stopped', 'To approve']);
});

test('what speaks against approving stands before what is approved', async () => {
  const against = (page: any) => names(page).slice(0, names(page).indexOf('To approve'));
  const failed = resultOf({ answer: { tests: [{ repoId: 'be', name: 'unit', result: 'fail', note: '' }] } });
  const revived = [line('d1', 'gone <b data-evil>')];
  const repos = [repoOf('be', { revived, newUpstream: [line('c1', 'team')] }), repoOf('fe', { status: 'unread', remote: null, error: 'x' })];
  const all = await openRun(jobRun({ result: failed }), { preview: previewOf({ repos }) });
  assert.deepEqual(against(all), ['Comes back to the remote', 'main since then', 'Target branch', 'Tests']);
  assert.equal(names(all).filter((name) => name === 'Tests').length, 1, 'nothing is told twice');
  assert.deepEqual(against(await openRun(jobRun())), []);

  const older = resultOf({ push: [pushOf('be', 'not_pushed', { head: 'other' })] });
  assert.deepEqual(against(await openRun(jobRun({ result: older }))), ['Tests']);
  for (const review of [{ verdict: 'left', findings: 2 }, { verdict: 'none', findings: 0, noReviewer: true }]) {
    assert.deepEqual(against(await openRun(jobRun({ result: resultOf({ review }) }))), ['Latest main']);
  }
  const cut = jobRun({ result: null });
  Object.assign(cut.steps.test, { status: 'skipped', job: { startHeads: {} } });
  assert.deepEqual(against(await openRun(cut)), ['Latest main']);
  const broken = await openRun(jobRun(), { replies: { [PREVIEW]: () => ({ status: 409, body: { error: 'gone' } }) } });
  assert.deepEqual(against(broken), ['Commits to push'], 'it is why the approval is locked');
});

test('commits that would come back to the remote have a row of their own', async () => {
  const revived = [line('d1', 'gone <b data-evil>'), line('d2', 'gone two')];
  const page = await openRun(jobRun(), { preview: previewOf({ repos: [repoOf('be', { revived }), repoOf('fe')] }) });
  assert.equal(row(page, 'Comes back to the remote'), '2 commits that were gone from be go up again with this push');
  assert.match(row(page, 'Commits to push'), /^be 3 commits · 2 of them were gone from the remote ?fe 1 commit$/);
  assert.match(row(page, 'To approve'), /2 repositories · 4 commits/);
  await press(page, '#runCards [data-show="revived"]');
  assert.match(row(page, 'Comes back to the remote'), /d1000000 gone <b data-evil> ?d2000000 gone two$/);
  await press(page, '#runCards [data-show="commits"]');
  assert.match(row(page, 'Commits to push'), /a1000000 be one.*Were gone from the remote ?d1000000 gone/);
  assert.equal(page.$('[data-evil]'), null);
});

test('an answer that the AI has not had yet stands on the approval', async () => {
  const run = jobRun();
  run.steps.push.unheard = { reason: 'Which side?', comment: 'the <b data-evil>left</b>', at: run.createdAt + 27 };
  const page = await openRun(run);
  assert.equal(row(page, 'Your answer'), 'the <b data-evil>left</b> The AI gets it once you approve');
  assert.equal(page.$('[data-evil]'), null);
  assert.equal(names(page)[0], 'Your answer');
  assert.equal(row(await openRun(jobRun()), 'Your answer'), '');
});

test('the cards of AI tasks may take more of a phone, and the others stay as they are', async () => {
  const isTall = (page: any) => page.$('#runCards .ask').classList.contains('tall');
  assert.equal(isTall(await openRun(jobRun())), true);
  assert.equal(isTall(await openRun(stoppedAt('push', STOPPED, {}))), true);
  assert.equal(isTall(await openRun(stoppedAt('impl', { kind: 'failure', error: 'x' }, undefined))), false);
  assert.equal(isTall(await openRun(jobRun({ nodes: NODES.filter(({ id }) => id !== 'push') }))), false);
  const css = fs.readFileSync(new URL('../src/dashboard/css/run.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(max-width: 720px\) \{\s+(?:\/\*[^*]+\*\/\s+)?#runDock:has\(\.tall\) \{ max-height: 75vh; max-height: 75dvh; \}/);
});

test('a push without a merge step before it says so', async () => {
  const page = await openRun(jobRun({ nodes: NODES.filter(({ id }) => id !== 'test') }), { preview: previewOf({ retest: null }) });
  assert.equal(row(page, 'Latest main'), 'not merged or tested');
  assert.deepEqual(acts(page), ['approve', 'fix']);
  const skipped = jobRun({ result: null });
  skipped.steps.test.status = 'skipped';
  assert.equal(row(await openRun(skipped), 'Latest main'), 'not merged or tested');
});

test('commits from before the run and new ones on main have their own lines', async () => {
  const preview = previewOf({ repos: [
    repoOf('be', { status: 'none', commits: [], newUpstream: [line('c9', 'not for this run')] }),
    repoOf('fe', { before: [line('b1', 'old <b data-evil>')], newUpstream: [line('c1', 'team one'), line('c2', 'team two')] }),
  ] });
  const page = await openRun(jobRun(), { preview });
  assert.match(row(page, 'Commits to push'), /^be Nothing to push\s*fe 2 commits · 1 of them not pushed since before the run$/);
  assert.equal(row(page, 'main since then'), '2 new commits on fe');
  assert.match(row(page, 'To approve'), /1 repository · 2 commits/);
  await press(page, '#runCards [data-show="commits"]');
  assert.match(row(page, 'Commits to push'), /a1000000 fe one.*Not pushed since before the run.*b1000000 old <b data-evil>/);
  assert.equal(page.$('[data-evil]'), null);
  await press(page, '#runCards [data-show="moved"]');
  assert.match(row(page, 'main since then'), /c1000000 team one.*c2000000 team two/);
  await press(page, '#runCards [data-show="commits"]');
  assert.doesNotMatch(row(page, 'Commits to push'), /fe one/);
  assert.ok(!names(await openRun(jobRun())).includes('main since then'));

  const unread = await openRun(jobRun(), { preview: previewOf({ repos: [repoOf('be'), repoOf('fe', { status: 'unread', remote: null, error: 'timed out' })] }) });
  assert.equal(row(unread, 'main since then'), '');
  assert.match(row(unread, 'Target branch'), /^fe Not known \(timed out\).*counted from the remote as it was last read/);
  const reread = reads(unread).length;
  await press(unread, act('readPush'));
  assert.equal(reads(unread).length, reread + 1, 'it can be read again there');
  await press(unread, act('approve'));
  assert.deepEqual(answers(unread)[0].seen.fe, { head: 'fe-head', remote: null }, 'it can be approved as not known');
});

test('what is left uncommitted is told, and locks the approval until it is gone', async () => {
  const unfinished = { merging: true, files: ['a.txt', '<b data-evil>'], fileCount: 5 };
  const left = (over: object = {}) => previewOf({ repos: [repoOf('be', { status: 'none', commits: [], unfinished }), repoOf('fe')], ...over });
  const page = await openRun(jobRun(), { preview: left() });
  const text = row(page, 'Left uncommitted');
  assert.match(text, /^be C:\/wt\/be a merge that is not finished a\.txt <b data-evil> 3 more/);
  assert.match(text, /cannot be approved.*Merge the latest main and test again/);
  assert.doesNotMatch(text, /request changes/i, 'the implementation would not start with a merge half done');
  assert.equal(page.$('[data-evil]'), null);
  assert.deepEqual([page.$(act('approve')).disabled, page.$(act('job_retest')).disabled, page.$(act('fix')).disabled], [true, false, false]);
  page.reply(PREVIEW, () => ({ body: { preview: previewOf() } }));
  await press(page, act('readPush'));
  assert.deepEqual([row(page, 'Left uncommitted'), page.$(act('approve')).disabled], ['', false]);

  const both = await openRun(jobRun(), { preview: left({ repos: [repoOf('be', { unfinished: { merging: false, files: ['a.txt'], fileCount: 1 } }), repoOf('fe')] }) });
  assert.match(row(both, 'Left uncommitted'), /Merge the latest main and test again, or request changes/);
  const alone = await openRun(jobRun(), { preview: left({ retest: null }) });
  assert.match(row(alone, 'Left uncommitted'), /finish the merge or call it off in that folder/);
  assert.doesNotMatch(row(alone, 'Left uncommitted'), /test again/);
  const files = { merging: false, files: ['a.txt'], fileCount: 1 };
  const changed = await openRun(jobRun(), { preview: left({ retest: null, repos: [repoOf('be', { unfinished: files }), repoOf('fe')] }) });
  assert.match(row(changed, 'Left uncommitted'), /^be C:\/wt\/be a\.txt It cannot be approved.*Request changes/);
  assert.doesNotMatch(row(changed, 'Left uncommitted'), /merge/);

  const leaving = await openRun(stoppedAt('push', NOT_PUSHED, {}), { preview: left() });
  await press(leaving, act('askLeave'));
  assert.match(row(leaving, 'Left uncommitted'), /a\.txt/);
  assert.equal(leaving.$(act('skip')).disabled, false);
});

test('an approval that the hub took back says so in the conversation and on the card', async () => {
  const run = jobRun();
  const lapsed = { nodeId: 'ok', visit: 2, action: 'approval_lapsed', by: 'auto', active: true, detail: 'be: HEAD <b data-evil> · fe: 커밋하지 않은 변경이 있음: a.txt' };
  run.decisions = [
    { nodeId: 'ok', visit: 2, action: 'approve', active: false, at: run.createdAt + 25 },
    { ...lapsed, at: run.createdAt + 26 },
  ];
  const page = await openRun(run);
  const told = [...page.document.querySelectorAll('#runEntries .log-line')].slice(-1).map((entry: any) => entry.textContent)[0];
  assert.match(told, /^Approve the push Hub: approval taken back, a repository changed after it · be: HEAD <b data-evil> · fe: 커밋하지 않은 변경이 있음: a\.txt$/);
  assert.equal(row(page, 'Approval taken back'), 'be: HEAD <b data-evil> fe: 커밋하지 않은 변경이 있음: a.txt');
  assert.equal(page.$('[data-evil]'), null);
  run.decisions[1].detail = 'be: a · b.txt · fe: c.txt';
  const reasons = (await openRun(run)).$('#runCards .facts').innerHTML;
  assert.match(reasons, />be: a · b\.txt<.*<br>.*>fe: c\.txt</, 'a file name is not a reason of its own');

  run.decisions.push({ nodeId: 'ok', visit: 3, action: 'job_retest', reworkTo: 'test', active: true, at: run.createdAt + 27 });
  assert.equal(row(await openRun(run), 'Approval taken back'), '', 'something has been decided since');
  run.decisions.pop();
  run.decisions[1].active = false;
  assert.equal(row(await openRun(run), 'Approval taken back'), '');
});

test('approve sends what was shown', async () => {
  const page = await openRun(jobRun());
  await press(page, act('approve'));
  assert.deepEqual(answers(page), [{
    type: 'flow_decision', runId: 'r1', nodeId: 'ok', visit: 3, action: 'approve', artifactVersion: 1,
    seen: { be: { head: 'be-head', remote: 'be-remote' }, fe: { head: 'fe-head', remote: 'fe-remote' } },
  }]);
  mock.timers.tick(20_000);
  assert.equal(page.$(act('approve')).disabled, true, 'the hub reads the remotes before it answers');
});

test('a refusal because main moved draws the new contents', async () => {
  const page = await openRun(jobRun());
  page.reply(PREVIEW, () => ({ body: { preview: previewOf({ repos: [repoOf('be'), repoOf('fe', { remote: 'fe-new', newUpstream: [line('c1', 'team one')] })] }) } }));
  await press(page, act('approve'));
  await page.receive(refused('화면을 연 뒤 저장소가 바뀌어 승인하지 않음: fe'));
  assert.equal(page.text('#runError'), '화면을 연 뒤 저장소가 바뀌어 승인하지 않음: fe');
  assert.equal(row(page, 'main since then'), '1 new commit on fe');
  await page.click(act('approve'));
  assert.equal(answers(page).length, 1, 'what is there now has only just come');
  await press(page, act('approve'));
  assert.equal(answers(page)[1].seen.fe.remote, 'fe-new');
});

test('what is to be pushed is read anew when the run is opened again', async () => {
  const run = jobRun();
  const page: any = await openRoutines({ language: 'en', runs: [run, sddRun({ id: 'r2' })], replies: { [PREVIEW]: () => ({ body: { preview: previewOf() } }) } });
  for (const id of ['r1', 'r2', 'r1']) await page.click(`[data-id="run:${id}"]`);
  assert.equal(reads(page).length, 2);
  await page.push(later(run));
  assert.equal(reads(page).length, 2, 'an update of the run is no reason');
});

test('retest is offered only when the hub names a step', async () => {
  const page = await openRun(jobRun());
  await press(page, act('job_retest'));
  assert.deepEqual(answers(page), [{ type: 'flow_decision', runId: 'r1', nodeId: 'ok', visit: 3, action: 'job_retest' }]);
  assert.equal((await openRun(jobRun(), { preview: previewOf({ retest: null }) })).$(act('job_retest')), null);
});

test('work can go back to an AI task, but not by default and never past a push', async () => {
  const run = jobRun();
  delete run.definition.nodes.find(({ id }: any) => id === 'ok').approve;
  const page = await openRun(run);
  await press(page, act('fix'));
  assert.deepEqual([...page.$('#fixTo').options].map((o: any) => o.value), ['impl', 'test']);
  assert.equal(page.$('#fixTo').value, 'impl');
});

const STOPPED = { kind: 'job', why: 'stopped', reason: 'Which side is <b data-evil>right</b>?' };
const NOT_PUSHED = { kind: 'job', why: 'not_pushed', push: [pushOf('be', 'pushed'), pushOf('fe', 'not_pushed')] };
const REWRITTEN = {
  kind: 'job', why: 'rewritten', push: [pushOf('fe', 'pushed')],
  lost: [{ repoId: 'fe', commits: [{ hash: 'd1'.padEnd(40, '0'), subject: 'team <b data-evil>' }], count: 23 }],
};
const EARLY = { kind: 'job', why: 'pushed_early', reason: 'x', push: [pushOf('fe', 'pushed')] };

test('each stop has the buttons of the design', async () => {
  const resolve = (action: string) => ['/api/flows/runs/r1/resolve', { nodeId: 'push', action, visit: 5 }];
  const decision = (action: string) => ({ type: 'flow_decision', runId: 'r1', nodeId: 'push', visit: 5, action });
  const table: [object, string[], Record<string, unknown>][] = [
    [STOPPED, ['job_retest', 'askLeave', 'abort'], { job_retest: decision('job_retest') }],
    [NOT_PUSHED, ['recheck', 'retry', 'askLeave', 'abort'], { recheck: resolve('recheck'), retry: resolve('retry') }],
    [EARLY, ['continue', 'abort'], { continue: decision('continue') }],
    [REWRITTEN, ['recheck', 'continue', 'abort'], { recheck: resolve('recheck'), continue: decision('continue') }],
  ];
  for (const [pause, buttons, sends] of table) {
    for (const [id, sent] of Object.entries(sends)) {
      const page = await openRun(stoppedAt('push', pause, { answer: answerOf() }));
      assert.deepEqual(acts(page), buttons);
      assert.equal(page.$('#sayBox').hidden, pause !== STOPPED);
      await press(page, act(id));
      assert.deepEqual(posts(page).at(-1) ?? answers(page).at(-1), sent);
    }
  }
  const alone = jobRun({ nodes: NODES.filter(({ id }) => id !== 'test') });
  assert.deepEqual(acts(await openRun(stoppedAt('push', STOPPED, {}, alone))), ['askLeave', 'abort']);
  const testing = stoppedAt('test', STOPPED, {});
  assert.deepEqual(acts(await openRun(testing)), ['skip', 'abort'], 'nothing is pushed there');
});

test('commits that are gone from the remote are listed', async () => {
  const page = await openRun(stoppedAt('push', REWRITTEN, { push: [pushOf('be', 'unread', { remote: null, error: 'timed out' }), pushOf('fe', 'pushed')] }));
  assert.equal(page.text('#runWaitTitle'), 'Push: commits are gone from the remote');
  assert.match(row(page, 'Gone from the remote'), /^fe origin\/main feremote · 23 commits ?d1000000 team <b data-evil> ?22 more/);
  assert.match(page.text('#runCards'), /were there before this step.*It is not known who removed them.*a later push brings them back where the run branch has them/);
  assert.match(row(page, 'Target branch'), /Remote not read: be \(timed out\)/);
  assert.equal(page.$('[data-evil]'), null);
  assert.equal(page.text(act('recheck')), 'Only check the remotes again');
});

test('commits that nobody approved are listed where they are told', async () => {
  const unapproved = [{ hash: 'e1'.padEnd(40, '0'), subject: 'sneaky <b data-evil>' }];
  const push = [pushOf('be', 'none', { unapproved } as object), pushOf('fe', 'unread', { remote: null, error: 'timed out' })];
  const early = await openRun(stoppedAt('push', { ...EARLY, push: push.slice(0, 1) }, { push }));
  assert.match(row(early, 'Repository'), /^be origin\/main beremote ?e1000000 sneaky <b data-evil>$/);
  assert.match(row(early, 'Target branch'), /Remote not read: fe \(timed out\)/, 'the other remote is not passed over in silence');
  assert.equal(early.$('[data-evil]'), null);

  const pushing = await openRun(stoppedAt('push', NOT_PUSHED, { answer: answerOf(), push }));
  const [first] = pushing.$('#runEntries').lastElementChild.querySelectorAll('tbody tr');
  assert.match(first.textContent, /^beNothing to push1 commit nobody approvede1000000 sneaky/);
  const testing = await openRun(jobRun({ result: resultOf({ push }) }));
  assert.match(testing.$('#runEntries [data-doc="test-v1"]').closest('.ent').textContent, /There without approvalbe origin\/main beremote ?e1000000 sneaky/);
  const changed = { kind: 'repo_changed', before: 'a', after: 'b', pushedEarly: push.slice(0, 1) };
  assert.match(row(await openRun(stoppedAt('test', changed, { push })), 'There without approval'), /e1000000 sneaky/);
});

test('each stop says what was seen, and never who pushed', async () => {
  const early = await openRun(stoppedAt('test', EARLY, { answer: answerOf() }));
  assert.equal(early.text('#runWaitTitle'), 'Merge and test: commits that nobody approved are on the target branch');
  assert.match(early.text('#runCards'), /fe.*origin\/main.*It is not known who pushed them/);
  const left = await openRun(stoppedAt('push', { ...NOT_PUSHED, push: [...NOT_PUSHED.push, pushOf('db', 'unread', { remote: null, error: 'no answer' })] }, {}));
  assert.equal(left.text('#runWaitTitle'), 'Push: the push is not confirmed');
  assert.deepEqual([row(left, 'Not there yet'), row(left, 'On the target branch'), row(left, 'Not known')], ['fe', 'be', 'db (no answer)']);
});

test('a question of the AI comes with the remotes that could not be read', async () => {
  const card = async (push: RepoPush[]) => openRun(stoppedAt('push', STOPPED, { push }));
  const unread = await card([pushOf('be', 'not_pushed'), pushOf('fe', 'unread', { remote: null, error: 'timed out' })]);
  assert.deepEqual([row(unread, 'Not known'), row(unread, 'Not there yet')], ['fe (timed out)', 'be']);
  assert.deepEqual(names(await card([pushOf('be', 'not_pushed'), pushOf('fe', 'none')])), ['Reason']);
});

test('a changed source folder comes with what is on the remotes', async () => {
  const changed = { kind: 'repo_changed', before: 'a', after: 'b', repos: [{ repoId: 'be', repoPath: 'C:/src/be' }] };
  const early = await openRun(stoppedAt('test', { ...changed, pushedEarly: [pushOf('fe', 'pushed')] }, { push: [pushOf('fe', 'pushed')] }));
  assert.equal(row(early, 'There without approval'), 'fe origin/main feremote Going on asks about these commits once more');
  assert.match(early.text('#runCards'), /C:\/src\/be/);
  assert.doesNotMatch(early.text('#runCards'), /AI pushed/);
  const lost = [pushOf('fe', 'unread', { remote: null, error: 'timed out <b data-evil>' })];
  const unread = await openRun(stoppedAt('test', { ...changed, unread: lost }, { push: [pushOf('be', 'none'), ...lost] }));
  assert.equal(row(unread, 'There without approval'), '');
  assert.equal(row(unread, 'Target branch'), 'Remote not read: fe (timed out <b data-evil>)');
  assert.equal(unread.$('[data-evil]'), null);
  assert.match((await openRun(stoppedAt('test', changed, {}))).text('#runCards'), /Not known whether anything was pushed/);
  const plain = await openRun(stoppedAt('impl', changed, undefined));
  assert.deepEqual(names(plain), ['Repository']);
});

test('commits gone from a remote are told also where a source folder has changed', async () => {
  const lost = [{ repoId: 'fe', commits: [line('d1', 'team <b data-evil>')], count: 3 }];
  const page = await openRun(stoppedAt('test', { kind: 'repo_changed', before: 'a', after: 'b', lost }, { push: [] }));
  assert.match(row(page, 'Gone from the remote'), /^fe origin\/main · 3 commits ?d1000000 team <b data-evil> ?2 more$/);
  assert.equal(page.$('[data-evil]'), null);
  assert.match(page.text('#runCards'), /^How the files changed is not kept\. Check the folder yourself/);
  const plain = await openRun(stoppedAt('impl', { kind: 'repo_changed', before: 'a', after: 'b' }, undefined));
  assert.match(plain.text('#runCards'), /^What changed is not kept/);
});

test('a source folder that is on another branch names both', async () => {
  const branches = [{ repoId: 'be', from: 'main', to: '<b data-evil>' }, { repoId: 'fe', from: 'main', to: null }];
  const page = await openRun(stoppedAt('test', { kind: 'repo_changed', before: 'a', after: 'b', branches }, { push: [] }));
  assert.equal(row(page, 'Branch of the source folder'), 'be main → <b data-evil> fe main → no branch');
  assert.equal(page.$('[data-evil]'), null);
});

test('going on with findings left says how many that will be', async () => {
  const finding = { severity: 'minor', title: 'x', detail: '' };
  const card = async (over: object) => (await openRun(stoppedAt('test', { kind: 'review_exhausted', findings: [finding], reworkCount: 2, maxRework: 2, ...over }, {}))).text('#runCards');
  assert.match(await card({ problems: 3 }), /The conductor let 2 more findings be\. Going on leaves 3 in all/);
  for (const over of [{ problems: 1 }, {}]) assert.doesNotMatch(await card(over), /in all/);
});

test('an unsent answer stays in the box', async () => {
  const run = stoppedAt('push', STOPPED, { answer: answerOf({ status: 'stopped' }) });
  const page = await openRun(run);
  assert.match(row(page, 'Reason'), /Which side is <b data-evil>right<\/b>\?/);
  assert.equal(page.$('[data-evil]'), null);
  assert.deepEqual([page.$('#sayConfirm').hidden, page.text('#saySend'), page.$('#saySend').disabled], [true, 'Send and go on', true]);
  page.type('#sayInput', 'the left one');
  await page.push(later(run));
  assert.equal(page.$('#sayInput').value, 'the left one');
  await press(page, '#saySend');
  assert.deepEqual(answers(page), [{ type: 'flow_decision', runId: 'r1', nodeId: 'push', visit: 5, action: 'job_answer', comment: 'the left one' }]);
  await page.receive({ ...refused('안 됨'), nodeId: 'push' });
  assert.equal(page.$('#sayInput').value, 'the left one');
  mock.timers.tick(REST);
  page.$('#sayInput').focus();
  await page.key('Enter');
  await page.receive({ ...refused(''), nodeId: 'push', ok: true });
  assert.deepEqual([answers(page).length, page.$('#sayInput').value], [2, '']);
});

test('leaving a push out lists what is not up yet', async () => {
  const preview = previewOf({ repos: [repoOf('be', { status: 'pushed', commits: [] }), repoOf('fe', { before: [line('b1', 'old')] })] });
  for (const pause of [NOT_PUSHED, STOPPED, { kind: 'failure', error: 'x' }]) {
    const page = await openRun(stoppedAt('push', pause, {}), { preview });
    assert.deepEqual(reads(page), []);
    await press(page, act('askLeave'));
    assert.equal(posts(page).length, 0);
    assert.deepEqual(reads(page), ['/api/flows/runs/r1/push-preview?node=push']);
    assert.match(page.text('#runCards'), /the commits below stay unpushed.*fe 2 commits.*fe one.*old/);
    assert.deepEqual(acts(page), ['skip', 'keepPush']);
    await press(page, act('keepPush'));
    assert.ok(acts(page).includes('askLeave'));
    await press(page, act('askLeave'));
    await press(page, act('skip'));
    assert.deepEqual(posts(page), [['/api/flows/runs/r1/resolve', { nodeId: 'push', action: 'skip', visit: 5 }]]);
  }
  const broken = await openRun(stoppedAt('push', NOT_PUSHED, { push: NOT_PUSHED.push }), { replies: { [PREVIEW]: () => ({ status: 409, body: { error: 'gone' } }) } });
  await press(broken, act('askLeave'));
  assert.match(broken.text('#runCards'), /gone.*Not pushed: fe/);
  assert.equal(broken.$(act('skip')).disabled, false);
});

const DOCS = [{ title: 'Checks <i data-evil>', path: 'C:/vault/checks.md' }, { title: 'Plan', path: 'C:/vault/plan.md' }];
function withDocuments(documents: object[]): any {
  const run = jobRun({ result: resultOf({ answer: { documents } }) });
  run.artifacts.push({ id: 'test-v2', nodeId: 'test', version: 2, kind: 'doc', file: 'test-v2.md', active: true, createdAt: run.createdAt + 21, copyOf: 'C:/vault/checks.md' });
  return run;
}

test('documents open from their copies, the others show the path', async () => {
  const page = await openRun(withDocuments(DOCS), { language: 'en' });
  const documents = row(page, 'Documents');
  assert.match(documents, /Checks <i data-evil>.*Plan C:\/vault\/plan\.md/);
  assert.doesNotMatch(documents, /checks\.md/);
  assert.equal(page.$('[data-evil]'), null);
  assert.match(page.text('#stepsList li[data-node="test"]'), /Merge and test v1, Checks <i data-evil>/);
  assert.equal(page.document.querySelectorAll('#runEntries .log [data-doc="test-v2"]').length, 0, 'a copy is no result of the step');
  page.reply('/api/flows/artifacts/r1/test-v2', () => ({ text: '# Checks' }));
  await press(page, '#runCards [data-doc="test-v2"]');
  assert.equal(page.text('#readerTitle'), 'Checks <i data-evil>');
  assert.equal(page.$('#readerVersion').hidden, true, 'nor a version of it');

  const one = await openRun(withDocuments(DOCS.slice(0, 1)));
  assert.equal(row(one, 'Documents'), '');
  assert.equal(one.text('#runCards [data-doc="test-v2"]'), 'Test document');
});

test('the conversation shows the answer of the AI beside what the hub found', async () => {
  const push = [pushOf('be', 'pushed'), pushOf('fe', 'not_pushed')];
  const run = stoppedAt('push', { ...NOT_PUSHED, push }, { answer: answerOf({ summary: 'Pushed both <b data-evil>.' }), push });
  const page = await openRun(run);
  const last = page.$('#runEntries').lastElementChild;
  assert.match(last.textContent, /PushOpus high.*Pushed both <b data-evil>\./s);
  assert.deepEqual([...last.querySelectorAll('tbody tr')].map((tr: any) => [...tr.cells].map((td: any) => td.textContent)), [
    ['be', 'On the target branch', 'behead01'], ['fe', 'Not there yet', 'fehead01'],
  ]);
  assert.match(last.textContent, /This differs from what the AI said\. Check fe/);
  const entry = page.$('#runEntries [data-doc="test-v1"]').closest('.ent');
  assert.match(entry.textContent, /Merge and test.*Merged both\./s);
  assert.equal(entry.querySelector('table'), null, 'nothing is pushed there');
});

test('an answer that was reviewed before the step was skipped is no result', async () => {
  const run = jobRun({ result: null });
  run.steps.test.status = 'skipped';
  run.artifacts.push({ id: 'test-v1', nodeId: 'test', version: 1, kind: 'doc', file: 'x', active: true, createdAt: run.createdAt + 20, review: { verdict: 'skipped', findings: 1, by: ['opus high'] } });
  const page = await openRun(run);
  assert.match(page.text('#runEntries'), /round 1 skipped, partly reviewed/);
  assert.equal(row(page, 'Latest main'), 'not merged or tested');
});

test('a remote that could not be read is told where the step was skipped or failed', async () => {
  const push = [pushOf('be', 'pushed'), pushOf('fe', 'unread', { remote: null, error: 'timed out' })];
  const failed = await openRun(stoppedAt('push', { kind: 'failure', error: 'broke' }, { push }));
  assert.match(failed.text('#runCards'), /broke.*Remote not read: fe/);
  const run = jobRun();
  Object.assign(run.steps.ok, { status: 'done', pause: undefined });
  Object.assign(run.steps.push, { status: 'skipped', job: { startHeads: {}, push: [pushOf('be', 'not_pushed'), push[1]] } });
  run.decisions = [{ nodeId: 'push', visit: 5, action: 'skip', active: true, at: run.createdAt + 60 }];
  Object.assign(run, { status: 'done', current: null, finishedAt: run.updatedAt + 5 });
  const page = await openRun(run);
  for (const place of ['#runEntries', '#runCards .ended', '#stepsList li[data-node="push"]']) {
    assert.match(page.text(place), /Not pushed: be.*Remote not read: fe/, place);
  }
});

test('a skipped push that nobody has looked at is told as not known', async () => {
  const ended = (nodeId: string, job: object | undefined) => {
    const run = jobRun();
    Object.assign(run.steps.ok, { status: 'done', pause: undefined });
    Object.assign(run.steps[nodeId], { status: 'skipped', ...(job && { job }) });
    run.decisions = [{ nodeId, visit: 5, action: 'skip', active: true, at: run.createdAt + 60 }];
    return Object.assign(run, { status: 'done', current: null, finishedAt: run.updatedAt + 5 });
  };
  const told = /Not known whether anything was pushed/;
  for (const job of [undefined, { startHeads: {} }]) {
    const page = await openRun(ended('push', job));
    for (const place of ['#runEntries', '#runCards .ended', '#stepsList li[data-node="push"]']) assert.match(page.text(place), told, `${place} ${JSON.stringify(job)}`);
  }
  const early = await openRun(ended('test', { startHeads: {} }));
  assert.match(early.text('#stepsList li[data-node="test"]'), told, 'a call was made that could have pushed');
  assert.doesNotMatch((await openRun(ended('test', undefined))).text('#app'), told, 'no call was made');
  const checked = await openRun(ended('push', { startHeads: {}, push: [pushOf('be', 'pushed')] }));
  assert.doesNotMatch(checked.text('#app'), told);

  for (const pause of [{ kind: 'failure', error: 'broke' }, { kind: 'recovery', reason: 'restarted' }]) {
    assert.match((await openRun(stoppedAt('push', pause, {}))).text('#runCards'), told, pause.kind);
    assert.doesNotMatch((await openRun(stoppedAt('push', pause, undefined))).text('#runCards'), told, `${pause.kind} before the first call`);
  }
});

test('what the hub recorded with the end of an AI task stands where the person looks for it', async () => {
  const at = (action: string, detail: string | undefined, nodeId = 'push') => ({ nodeId, visit: 5, action, active: true, ...(detail && { detail }) });
  const told = async (decision: any) => {
    const run = stoppedAt('push', NOT_PUSHED, {});
    run.decisions = [{ ...decision, at: run.createdAt + 60 }];
    const page = await openRun(run);
    return [...page.document.querySelectorAll('#runEntries .log-line')].at(-1).textContent;
  };
  for (const [action, did] of [['skip', 'You skipped it'], ['abort', 'You stopped the run'], ['cancel', 'You cancelled the run'], ['release', 'You released the calls that were left'], ['continue', 'You checked it and went on']]) {
    assert.equal(await told(at(action, 'be <i data-evil>')), `Push ${did} · be <i data-evil>`);
  }
  assert.equal(await told(at('skip', 'why', 'final')), 'Final review You skipped it', 'as in a routine without an AI task');

  const ended = async (stepStatus: string, job: object | undefined, nodeId = 'push', action = stepStatus === 'cancelled' ? 'cancel' : 'abort') => {
    const run = stoppedAt(nodeId, NOT_PUSHED, job);
    delete run.steps[nodeId].pause;
    run.steps[nodeId].status = stepStatus;
    run.decisions = [{ ...at(action, undefined, nodeId), at: run.createdAt + 60 }];
    Object.assign(run, { status: action === 'cancel' ? 'cancelled' : 'aborted', current: null, finishedAt: run.updatedAt + 5 });
    const page = await openRun(run);
    return [page.text('#runCards .ended'), page.text(`#stepsList li[data-node="${nodeId}"]`)];
  };
  // The engine leaves a step that has failed as it is when the run is ended there.
  for (const [status, action] of [['cancelled', 'cancel'], ['aborted', 'abort'], ['failed', 'abort'], ['failed', 'cancel'], ['failed', 'release']]) {
    const why = `${status} ${action}`;
    const push = [pushOf('be', 'not_pushed'), pushOf('fe', 'unread', { remote: null })];
    for (const text of [...await ended(status, {}, 'push', action), ...await ended(status, {}, 'test', action)]) assert.match(text, /Not known whether anything was pushed/, why);
    for (const text of await ended(status, { push }, 'push', action)) assert.match(text, /Not pushed: be.*Remote not read: fe/, why);
    for (const text of await ended(status, undefined, 'push', action)) assert.doesNotMatch(text, /Not known/, why);
  }
});

test('a stop of the push says that the approval can be asked again', async () => {
  const again = /If a repository has changed meanwhile, trying again asks for your approval first/;
  const failure = { kind: 'failure', error: 'x' };
  const card = async (nodeId: string, pause: object, job: object | undefined) => (await openRun(stoppedAt(nodeId, pause, job))).text('#runCards');
  for (const pause of [NOT_PUSHED, failure, { kind: 'recovery', reason: 'x' }]) assert.match(await card('push', pause, { leftAt: {} }), again);
  assert.match(await card('push', failure, undefined), again, 'before the first call it is compared with the approval');
  assert.doesNotMatch(await card('push', failure, {}), again, 'the hub died in the call, so there is nothing to compare with');
  const saved = { leftAt: {}, answer: answerOf() };
  assert.doesNotMatch(await card('push', failure, saved), again, 'only the checks are done again');
  for (const more of [{ fix: [] }, { resume: { reason: 'x' } }]) assert.match(await card('push', failure, { ...saved, ...more }), again);
  assert.match(await card('push', NOT_PUSHED, saved), again, 'here trying again always calls the AI');
  assert.doesNotMatch(await card('test', failure, { leftAt: {} }), again);
  assert.doesNotMatch(await card('push', STOPPED, { leftAt: {} }), again, 'there is nothing to try again');

  const note = async (nodeId: string) => (await openRun(stoppedAt(nodeId, STOPPED, { leftAt: {} }))).text('#sayNext');
  assert.equal(await note('push'), 'The AI goes on with your answer. If a repository has changed meanwhile, your approval is asked for first, and the AI gets the answer after it');
  assert.equal(await note('test'), 'The AI goes on in the same session with your answer');
});

test('a skip says once that the push state is not known', async () => {
  const times = (text: string) => text.split('Not known whether anything was pushed').length - 1;
  const gone = { replies: { [PREVIEW]: () => ({ status: 409, body: { error: 'gone' } }) } };
  const page = await openRun(stoppedAt('push', { kind: 'failure', error: 'x' }, {}), gone);
  await press(page, act('askLeave'));
  assert.equal(times(page.text('#runCards')), 1);
  const run = jobRun();
  Object.assign(run.steps.ok, { status: 'done', pause: undefined });
  Object.assign(run, { status: 'done', current: null, finishedAt: run.updatedAt + 5 });
  Object.assign(run.steps.push, { status: 'skipped', job: { startHeads: {} } });
  run.decisions = [{ nodeId: 'push', visit: 5, action: 'skip', active: true, at: run.createdAt + 60, detail: '실패해 건너뜀(x) · 푸시 상태를 확인하지 못함' }];
  const line = (shown: any) => [...shown.document.querySelectorAll('#runEntries .log-line')].at(-1).textContent;
  assert.equal(line(await openRun(run)), 'Push You skipped it · 실패해 건너뜀(x) · 푸시 상태를 확인하지 못함');
  delete run.steps.push.job;
  run.decisions[0].detail = '실패해 건너뜀(x)';
  assert.equal(line(await openRun(run)), 'Push You skipped it · 실패해 건너뜀(x) · Not known whether anything was pushed');
});

test('a finished run says which source folders need git pull', async () => {
  const run = jobRun();
  Object.assign(run.steps.ok, { status: 'done', pause: undefined });
  Object.assign(run, { status: 'done', current: null, finishedAt: run.updatedAt + 5 });
  run.repos[1].pushed = 'abc';
  const page = await openRun(run);
  assert.match(page.text('#runCards .ended'), /git pull.*C:\/src\/fe/);
  assert.doesNotMatch(page.text('#runCards .ended'), /C:\/src\/be/);
  const single = structuredClone(run);
  delete single.repos;
  single.repoGit = { pushed: 'abc' };
  assert.match((await openRun(single)).text('#runCards .ended'), /git pull.*C:\/src\/be/);
  delete single.repoGit;
  assert.doesNotMatch((await openRun(single)).text('#runCards .ended'), /git pull/);
});

test('the reader does not approve a push, whose commits it does not show', async () => {
  const page = await openRun(jobRun(), { replies: { [PREVIEW]: () => ({ body: { preview: previewOf() } }), '/api/flows/artifacts/r1/impl-v1': () => ({ text: '# Done' }) } });
  await press(page, '#runCards [data-doc="impl-v1"]');
  assert.equal(page.$('#readerAsk [data-act="approve"]').hidden, true);
  assert.equal(page.$('#readerFixOpen').hidden, false);
  assert.match(page.text('#readerQuestion'), /below the conversation/);
});

test('the conversation tells what the person answered an AI task', async () => {
  const run = stoppedAt('push', NOT_PUSHED, {});
  const own = { nodeId: 'push', visit: 4, active: true };
  run.decisions = [
    { ...own, action: 'job_answer', comment: 'the <b data-evil>left</b> one', at: run.createdAt + 51 },
    { ...own, action: 'job_retest', reworkTo: 'test', at: run.createdAt + 52 }, { ...own, action: 'continue', at: run.createdAt + 53 },
  ];
  const page = await openRun(run);
  const told = [...page.document.querySelectorAll('#runEntries .log')].slice(-3).map((entry: any) => entry.querySelector('.log-line').textContent);
  assert.deepEqual(told, [
    'Push You answered the AI and it went onthe <b data-evil>left</b> one',
    'Push You had the latest main merged and tested again, back to Merge and test', 'Push You checked it and went on',
  ]);
  assert.equal(page.$('[data-evil]'), null);
});

test('text from the AI is escaped', async () => {
  const EVIL = '<b data-evil>"\' data-evil="x">';
  const answer = {
    summary: EVIL, tests: ['pass', 'fail', 'not_run'].map((result) => ({ repoId: EVIL, name: EVIL, result, note: EVIL })),
    unchecked: [{ repoId: EVIL, item: EVIL, how: EVIL }], documents: [{ title: EVIL, path: EVIL }, { title: '', path: EVIL }],
  };
  const push = [pushOf(EVIL, 'unread', { head: EVIL, error: EVIL }), pushOf('fe', 'not_pushed')];
  const run = jobRun({ result: resultOf({ answer, push }) });
  run.artifacts.push({ id: 'test-v2', nodeId: 'test', version: 2, kind: 'doc', file: 'x', active: true, createdAt: run.createdAt + 21, copyOf: EVIL });
  const repos = [repoOf('be', { commits: [line(EVIL, EVIL)], before: [line('b', EVIL)], newUpstream: [line('c', EVIL)] }), repoOf('fe', { status: 'unread', remote: null, error: EVIL })];
  const approving = await openRun(run, { preview: previewOf({ repos }) });
  for (const name of ['commits', 'moved']) await press(approving, `#runCards [data-show="${name}"]`);
  assert.equal(approving.document.querySelectorAll('[data-evil]').length, 0);
  for (const why of ['stopped', 'not_pushed', 'pushed_early', 'rewritten']) {
    const page = await openRun(stoppedAt('push', { kind: 'job', why, reason: EVIL, push, lost: [{ repoId: EVIL, commits: [line(EVIL, EVIL)], count: 1 }] }, { answer: answerOf(answer), push }), { preview: previewOf({ repos }) });
    if (page.$(act('askLeave'))) await press(page, act('askLeave'));
    assert.equal(page.document.querySelectorAll('[data-evil]').length, 0, why);
  }
});
