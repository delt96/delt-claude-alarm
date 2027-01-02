import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { WORK_KINDS } from '../src/flow/definition.js';
import { canReworkTo, defaultReworkTo, fixReworkTo, nodesBefore } from '../src/flow/job-rules.js';
import { decisionsAt, formerChoices, keptForPush, leftDecisions, skippedDecisions } from '../src/flow/push-decisions.js';
import type { JobDecision, RuledFinding } from '../src/flow/types.js';
import { NODES, PREVIEW, act, answerOf, answers, jobRun, later, openRun, partOf, press, previewOf, repoOf, resultOf, row, sections, unfold } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import * as model from '../src/dashboard/js/flow-model.js';

mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 30, 13, 0).getTime() });

const FIX: JobDecision = { id: 'D1', repoId: 'be', title: '다른 요청이 허용될 수 있음', impact: '갱신 직전에 누르면 생김', recommend: 'fix', why: '의도하지 않은 명령이 실행됨' };
const KEEP: JobDecision = {
  id: 'D2', repoId: 'fe', title: '이전 채팅에 버튼이 남음', impact: '채팅을 바꿀 때만 생김', recommend: 'keep', why: '눌러도 동작하지 않음', ref: 'R1',
  ruled: { by: '지휘자', reason: '이번 범위 밖', nodeId: 'final', keptId: 'K1' },
};
const askingRun = (answer: object = {}, over: object = {}) => jobRun({ result: resultOf({ ...over, answer: { decisions: [FIX, KEEP], ...answer } }) });
const ruled = (title: string, over: Partial<RuledFinding> = {}): RuledFinding => ({ finding: { severity: 'minor', title, detail: 'x' }, action: 'keep', by: '지휘자', ...over });

const title = (page: any): string => page.text('#runWaitTitle');
const mainButton = (page: any): string => page.text('#runCards .acts .btn.go');
const pressed = (page: any) => Object.fromEntries([...page.document.querySelectorAll('#runCards [data-choice][aria-pressed="true"]')].map((el: any) => el.dataset.choice.split(':')));
const choose = (page: any, choice: string) => press(page, `#runCards [data-choice="${choice}"]`);
const SEEN = { be: { head: 'be-head', remote: 'be-remote' }, fe: { head: 'fe-head', remote: 'fe-remote' } };
const DECISION = { type: 'flow_decision', runId: 'r1', nodeId: 'ok', visit: 3, artifactVersion: 1 };

test('what to decide stands first, with the recommendation chosen', async () => {
  const page = await openRun(askingRun(), { language: 'ko' });
  assert.equal(title(page), '반영하기 전에 정할 것 2건');
  assert.deepEqual(sections(page), ['decide', 'checked', 'more']);
  assert.deepEqual(pressed(page), { D1: 'fix', D2: 'keep' });
  assert.equal(mainButton(page), '1건 고치고 다시 확인');
  assert.equal(page.text('#runCards .next'), '다시 하는 단계: Implement → Final review → Merge and test → Approve the push');
  const text = partOf(page, 'decide');
  assert.match(text, /be: 다른 요청이 허용될 수 있음 ?갱신 직전에 누르면 생김 추천: 고친 뒤 반영\. 의도하지 않은 명령이 실행됨 고친 뒤 반영그대로 반영/);
  assert.match(text, /fe: 이전 채팅에 버튼이 남음 ?채팅을 바꿀 때만 생김 추천: 그대로 반영\. 눌러도 동작하지 않음 지휘자는 두기로 했음: 이번 범위 밖/);
  assert.doesNotMatch(text, /R1|D1|K1/);
  const single = askingRun();
  delete single.repos;
  assert.doesNotMatch(partOf(await openRun(single), 'decide'), /be: 다른/);
});

const LEFT: JobDecision = {
  id: 'D3', repoId: '', title: '토큰이 남음', impact: '로그아웃해도 남음', recommend: 'fix', why: '', ref: 'R1',
  ruled: { by: '검토자', nodeId: 'final', keptId: 'K1', left: true },
};

test('a finding of no known repository has no name before it', async () => {
  for (const [language, told] of [['ko', '추천: 고친 뒤 반영 ?검토에서 고치지 못하고 남음'], ['en', 'Recommended: Fix, then push ?Left unfixed by the review']]) {
    const page = await openRun(askingRun({ decisions: [LEFT] }), { language });
    assert.equal(page.text('#runCards .decide li > b'), '토큰이 남음');
    assert.equal(page.$('#runCards .decide [role="group"]').getAttribute('aria-label'), '토큰이 남음');
    assert.match(partOf(page, 'decide'), new RegExp(told));
    assert.doesNotMatch(partOf(page, 'decide'), /검토자|reviewer/);
  }
});

test('what the review left is not counted as let be, and the list of both tells them apart', async () => {
  const run = askingRun();
  run.steps.final.ruled = [ruled('let be'), ruled('left', { left: true, rounds: [3] })];
  const page = await openRun(run);
  assert.match(partOf(page, 'checked'), /1 finding of the final review let be/);
  await press(page, '#runCards [data-kept]');
  assert.match(page.text('#readerBody'), /let be ?kept by the conductor[^]*left ?Left unfixed by the review/);
});

test('a skipped test step tells what was left', async () => {
  const run = jobRun({ result: null });
  run.steps.test.status = 'skipped';
  const evil = '<b data-evil>';
  run.steps.final.ruled = [ruled('let be'), ruled(evil, { left: true }), ruled('of fe', { left: true, finding: { severity: 'critical', title: 'of fe', detail: 'y', file: 'fe/a.ts' } })];
  const page = await openRun(run);
  assert.equal(row(page, 'Problems the AI named'), `${evil}x fe: of fey`);
  assert.equal(page.$('[data-evil]'), null);
});

test('the button follows the choice, and sends all of it', async () => {
  const page = await openRun(askingRun(), { language: 'ko' });
  await choose(page, 'D1:keep');
  assert.deepEqual([pressed(page), mainButton(page)], [{ D1: 'keep', D2: 'keep' }, '반영 승인']);
  await press(page, act('approve'));
  assert.deepEqual(answers(page), [{ ...DECISION, action: 'approve', seen: SEEN, choices: { D1: 'keep', D2: 'keep' } }]);
  assert.equal(page.$('#runCards [data-choice="D1:fix"]').disabled, true, 'nothing is chosen while the answer is on its way');

  const fixing = await openRun(askingRun(), { language: 'ko' });
  await choose(fixing, 'D1:keep');
  await choose(fixing, 'D1:fix');
  await press(fixing, act('fixChosen'));
  assert.deepEqual(answers(fixing), [{ ...DECISION, action: 'reject', reworkTo: 'impl', choices: { D1: 'fix', D2: 'keep' } }]);
});

const DOC = { id: 'notes', kind: 'write', label: 'Notes', roles: NODES[0].roles };
/** A document is written between the test and the approval, and the approval names no other step. */
const withDoc = (approve?: object) => NODES.flatMap((node) => (node.id === 'ok' ? [DOC, { ...node, approve }] : [node]));

test('what is to be fixed goes back to where it can be, and a written comment to the usual step', async () => {
  const page = await openRun(jobRun({ nodes: withDoc(), result: resultOf({ answer: { decisions: [FIX, KEEP] } }) }), { language: 'ko' });
  assert.match(page.text('#runCards .next'), /^다시 하는 단계: Implement → /);
  await press(page, act('fix'));
  assert.equal(page.$('#fixTo').value, 'notes');
  await press(page, '#fixBox [data-act="closeFix"]');
  await press(page, act('fixChosen'));
  assert.deepEqual(answers(page).map(({ reworkTo }) => reworkTo), ['impl']);
});

test('what the AI named in a skipped step is a caution that locks nothing', async () => {
  const skipped = (answer: object) => {
    const run = jobRun({ result: null });
    Object.assign(run.steps.test, { status: 'skipped', job: { startHeads: {}, answer: answerOf(answer) } });
    return run;
  };
  const evil = { ...KEEP, title: '<b data-evil>', impact: '<b data-evil>' };
  const page = await openRun(skipped({ decisions: [FIX, evil] }), { language: 'ko' });
  assert.deepEqual([title(page), sections(page), mainButton(page)], ['반영할까요?', ['caution', 'checked', 'more'], '반영 승인']);
  assert.equal(row(page, 'AI가 알린 문제'), 'be: 다른 요청이 허용될 수 있음갱신 직전에 누르면 생김 fe: <b data-evil><b data-evil>');
  assert.deepEqual([page.$('#runCards [data-choice]'), page.$('[data-evil]')], [null, null]);
  await press(page, act('approve'));
  assert.deepEqual(answers(page), [{ ...DECISION, action: 'approve', seen: SEEN }]);
  for (const answer of [{}, { decisions: [] }]) assert.equal(row(await openRun(skipped(answer), { language: 'ko' }), 'AI가 알린 문제'), '');
  assert.equal(row(await openRun(askingRun(), { language: 'ko' }), 'AI가 알린 문제'), '', 'they are asked there');
});

test('choices pressed one right after the other all count, the main button rests', async () => {
  const page = await openRun(askingRun(), { language: 'ko' });
  mock.timers.tick(400);
  await page.click('#runCards [data-choice="D1:keep"]');
  await page.click('#runCards [data-choice="D2:fix"]');
  assert.deepEqual(pressed(page), { D1: 'keep', D2: 'fix' });
  await page.click(act('fixChosen'));
  assert.deepEqual(answers(page), [], 'it has only just changed');
  await press(page, act('fixChosen'));
  assert.deepEqual(answers(page).map(({ choices }) => choices), [{ D1: 'keep', D2: 'fix' }]);
});

test('what the person writes instead is sent without the choices', async () => {
  const page = await openRun(askingRun());
  await press(page, act('fix'));
  page.type('#fixInput', 'another way');
  await press(page, '#fixSend');
  assert.deepEqual(answers(page), [{ ...DECISION, action: 'reject', comment: 'another way', reworkTo: 'impl' }]);
});

test('while the commits are read only the approval is locked', async () => {
  const replies = { [PREVIEW]: () => new Promise(() => {}) };
  const page = await openRun(askingRun(), { replies });
  assert.equal(page.$(act('fixChosen')).disabled, false);
  await choose(page, 'D1:keep');
  assert.equal(page.$(act('approve')).disabled, true);
  await choose(page, 'D2:fix');
  await press(page, act('fixChosen'));
  assert.deepEqual(answers(page)[0].choices, { D1: 'keep', D2: 'fix' });

  const broken = await openRun(askingRun(), { replies: { [PREVIEW]: () => ({ status: 409, body: { error: 'gone' } }) } });
  assert.deepEqual([sections(broken)[0], broken.$(act('fixChosen')).disabled], ['blocked', false]);
});

test('a choice stays when the card is drawn again', async () => {
  let arrive: (value: any) => void = () => {};
  const run = askingRun();
  const page = await openRun(run, { replies: { [PREVIEW]: () => new Promise((resolve) => { arrive = resolve; }) } });
  await choose(page, 'D1:keep');
  page.$('#runCards [data-choice="D2:fix"]').focus();
  await choose(page, 'D2:fix');
  assert.equal(page.document.activeElement.dataset.choice, 'D2:fix', 'the focus stays on what was pressed');
  await page.push(later(run));
  arrive({ body: { preview: previewOf() } });
  await page.click('#runTitle');
  assert.match(partOf(page, 'checked'), /2 commits/);
  assert.deepEqual(pressed(page), { D1: 'keep', D2: 'fix' });
});

test('an approval that was taken back starts from what was chosen before', async () => {
  const run = askingRun();
  const chosen = [FIX, KEEP].map(({ id, repoId, title: what, impact }) => ({ id, artifactId: 'test-v1', repoId, title: what, impact, choice: 'keep' }));
  run.decisions = [
    { nodeId: 'ok', visit: 2, action: 'approve', active: false, chosen, at: run.createdAt + 25 },
    { nodeId: 'ok', visit: 2, action: 'approval_lapsed', by: 'auto', active: true, detail: 'be: HEAD', at: run.createdAt + 26 },
  ];
  const page = await openRun(run);
  assert.deepEqual([pressed(page), mainButton(page)], [{ D1: 'keep', D2: 'keep' }, 'Approve push']);
  assert.deepEqual(sections(page), ['decide', 'caution', 'checked', 'more']);
  await choose(page, 'D1:fix');
  assert.deepEqual(pressed(page), { D1: 'fix', D2: 'keep' });
  for (const one of chosen) one.artifactId = 'test-v0';
  assert.deepEqual(pressed(await openRun(run)), { D1: 'fix', D2: 'keep' }, 'that was about another document');
});

test('what blocks stands above the decisions, what speaks against below', async () => {
  const repos = [repoOf('be', { unfinished: { merging: true, files: ['a.txt'], fileCount: 1 } }), repoOf('fe', { status: 'unread', remote: null, error: 'timed out' })];
  const page = await openRun(askingRun(), { preview: previewOf({ repos }) });
  assert.deepEqual(sections(page), ['blocked', 'decide', 'caution', 'checked', 'more']);
  assert.match(partOf(page, 'blocked'), /a merge that is not finished/);
  assert.match(partOf(page, 'caution'), /timed out/);
  await choose(page, 'D1:keep');
  assert.equal(page.$(act('approve')).disabled, true);
});

test('failed, not run and unchecked are never folded, commits and passed tests are', async () => {
  const tests = [['build', 'pass', '4519 tests'], ['unit', 'fail', '2 of 40'], ['e2e', 'not_run', 'no browser']].map(([name, result, note]) => ({ repoId: 'be', name, result, note }));
  const run = askingRun({ tests, unchecked: [{ repoId: 'fe', item: 'real bot', how: 'after the deployment' }] });
  run.steps.final.ruled = [ruled('left as it is'), ruled('fixed', { action: 'fix' })];
  const page = await openRun(run);
  assert.match(partOf(page, 'checked'), /1 test passed, 1 failed · the AI solved conflicts in 1 file · 2 commits · 1 finding of the final review let be 1 failed be: unit \(2 of 40\) 2 not checked be: e2e \(no browser\) fe: real bot How to check: after the deployment$/);
  assert.equal(partOf(page, 'more'), 'Details');
  assert.doesNotMatch(page.text('#runCards'), /be one|be: build|To approve/);
  const fold = () => page.$('#runCards [data-show="more"]').getAttribute('aria-expanded');
  assert.equal(fold(), 'false');
  await unfold(page);
  assert.equal(fold(), 'true');
  assert.match(partOf(page, 'more'), /To approve Implement v1.*Commits to push be 1 commit.*Latest main.*Tests 1 passed be: build \(4519 tests\)/);
  assert.doesNotMatch(partOf(page, 'more'), /unit|e2e|real bot/);
  await page.push(later(run));
  assert.equal(fold(), 'true');
  await unfold(page);
  assert.equal(partOf(page, 'more'), 'Details');
  await press(page, '#runCards [data-kept]');
  assert.match(page.text('#readerBody'), /left as it is/);
});

test('without a passed test the records have the document alone', async () => {
  const run = askingRun({ tests: [{ repoId: 'be', name: 'unit', result: 'fail', note: '' }], documents: [{ title: 'Work', path: 'C:/v/work.md' }] });
  run.artifacts.push({ id: 'copy1', nodeId: 'test', version: 2, kind: 'doc', file: 'copy1.md', active: true, copyOf: 'C:/v/work.md', createdAt: run.createdAt + 21 });
  const page = await openRun(run, { language: 'ko' });
  await unfold(page);
  assert.ok(page.$('#runCards [data-part="more"] [data-doc="copy1"]'));
  assert.doesNotMatch(partOf(page, 'more'), /통과 \d+개/);
});

test('the findings let be are counted where a review has seen the changes', async () => {
  const none = await openRun(jobRun());
  assert.match(partOf(none, 'checked'), /0 findings of the final review let be$/);
  assert.equal(none.$('#runCards [data-kept]'), null);
  const unseen = await openRun(jobRun({ nodes: NODES.filter(({ id }) => id !== 'final') }));
  assert.doesNotMatch(partOf(unseen, 'checked'), /final review/);
});

test('without decisions the card asks 반영할까요? and has no such section', async () => {
  const old = jobRun();
  for (const run of [old, askingRun({ decisions: [] })]) {
    const page = await openRun(run, { language: 'ko' });
    assert.deepEqual([title(page), mainButton(page), sections(page)], ['반영할까요?', '반영 승인', ['checked', 'more']]);
    await press(page, act('approve'));
    assert.deepEqual(answers(page), [{ ...DECISION, action: 'approve', seen: SEEN }]);
  }
});

test('the page reads decisions the way the hub does', () => {
  const kept = askingRun();
  Object.assign(kept.steps.final, { keptSeq: 4, ruled: [ruled('old'), ruled('fixed', { action: 'fix' }), ruled('named', { id: 'K2' }), ruled('old too')] });
  const chosen = [{ id: 'D1', artifactId: 'test-v1', repoId: 'be', title: 'x', impact: 'y', choice: 'keep' }, { id: 'D2', artifactId: 'test-v1', repoId: 'fe', title: 'x', impact: 'y', choice: 'fix' }];
  const taken = askingRun();
  taken.decisions = [{ nodeId: 'ok', visit: 1, action: 'approve', active: false, chosen, at: 1 }, { nodeId: 'ok', visit: 2, action: 'reject', active: true, chosen: [{ ...chosen[0], choice: 'fix' }], at: 2 },
    { nodeId: 'ok', visit: 3, action: 'reject', active: true, chosen: [{ ...chosen[0], artifactId: 'test-v0' }], at: 3 }];
  const dropped = askingRun();
  dropped.artifacts.at(-1).active = false;
  const second = askingRun();
  second.artifacts.push({ ...structuredClone(second.artifacts.at(-1)), id: 'test-v2', version: 2 }, { id: 'copy', nodeId: 'test', version: 3, kind: 'doc', active: true, copyOf: 'x' });
  const unnamed = askingRun();
  delete unnamed.definition.nodes.find(({ id }: any) => id === 'ok').approve;
  const shapes = [NODES.filter(({ id }) => id !== 'push'), NODES.filter(({ id }) => id !== 'test'), NODES.filter(({ id }) => id !== 'final'), [NODES[2], NODES[3], NODES[4]],
    [NODES[0], { ...NODES[1], review: { target: 'artifact' } }, ...NODES.slice(2)], withDoc(), withDoc({ reworkTo: 'notes' }), withDoc({ reworkTo: 'test' })];
  const skipped = jobRun({ result: null });
  Object.assign(skipped.steps.test, { status: 'skipped', job: { startHeads: {}, answer: answerOf({ decisions: [FIX, KEEP] }) } });
  const entries = [ruled('let be'), ruled('left', { left: true, reason: 'why' }), ruled('of fe', { left: true, finding: { severity: 'minor', title: 'of fe', detail: 'y', file: 'fe\\a.ts' } })];
  const leftIn = (run: any) => { run.steps.final.ruled = entries; return run; };
  const unanswered = leftIn(jobRun({ result: null }));
  const named = leftIn(structuredClone(skipped));
  named.steps.test.job.answer.decisions = [{ ...LEFT, ruled: { ...LEFT.ruled, keptId: 'K2' } }];
  const single = leftIn(jobRun({ result: null }));
  delete single.repos;
  const runs = [askingRun(), jobRun(), jobRun({ result: null }), skipped, unanswered, named, single, kept, taken, dropped, second, unnamed,
    ...shapes.map((nodes) => jobRun({ nodes, result: resultOf({ answer: { decisions: [FIX, KEEP] } }) }))];
  for (const [at, run] of runs.entries()) {
    const def = run.definition;
    for (const { id } of def.nodes) {
      const about = `run ${at}, ${id}`;
      assert.deepEqual(model.decisionsAt(run, id), decisionsAt(run, id), about);
      assert.deepEqual(model.formerChoices(run, id), formerChoices(run, id), about);
      assert.deepEqual(model.keptForPush(run, id), keptForPush(run, id), about);
      assert.equal(model.defaultReworkTo(run, id), defaultReworkTo(def, id), about);
      assert.equal(model.fixReworkTo(run, id), fixReworkTo(def, id), about);
      assert.deepEqual(model.skippedDecisions(run, id), skippedDecisions(run, id), about);
      assert.deepEqual(model.reworkSteps(run, id), nodesBefore(def, id).filter((node) => WORK_KINDS.has(node.kind) && canReworkTo(def, id, node.id)).map((node) => node.id), about);
    }
  }
  assert.deepEqual(model.keptForPush(kept, 'ok').map(({ ref, keptId }: any) => [ref, keptId]), [['R1', 'K5'], ['R2', 'K2'], ['R3', 'K6']]);
  assert.deepEqual(model.formerChoices(taken, 'ok'), { D1: 'fix' });
  assert.equal(model.decisionsAt(dropped, 'ok'), null);
  assert.deepEqual([model.skippedDecisions(skipped, 'ok').length, model.skippedDecisions(skipped, 'final').length], [2, 0]);
  const told = (run: any) => model.skippedDecisions(run, 'ok').map(({ id, repoId, title: what, ruled: by }: any) => [id, repoId, what, by.keptId]);
  assert.deepEqual(told(unanswered), [['D1', '', 'left', 'K2'], ['D2', 'fe', 'of fe', 'K3']]);
  assert.deepEqual(told(named), [['D3', '', LEFT.title, 'K2'], ['D2', 'fe', 'of fe', 'K3']]);
  assert.deepEqual(told(single).map(([, repoId]: string[]) => repoId), ['be', 'be']);
  for (const run of [unanswered, named, single]) assert.deepEqual(model.leftDecisions(run, 'test', []), leftDecisions(run, 'test', []));
});

test('text of a decision is escaped', async () => {
  const EVIL = '<b data-evil>"\' data-evil="x">';
  const evil = { ...KEEP, repoId: EVIL, title: EVIL, impact: EVIL, why: EVIL, ruled: { ...KEEP.ruled!, reason: EVIL } };
  const page = await openRun(askingRun({ decisions: [FIX, evil] }));
  assert.equal(page.document.querySelectorAll('[data-evil]').length, 0);
  assert.equal(partOf(page, 'decide').split(EVIL).length, 6);
});
