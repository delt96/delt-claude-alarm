import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { flowCard } from '../src/flow/card.js';
import { finishOf, finishTitleText, type FinishTitle } from '../src/flow/finish.js';
import type { FlowRun } from '../src/flow/types.js';
import { jobRun, later, openRoutines, openRun, press, resultOf } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { finishTitle } from '../src/dashboard/js/run-finish.js';
// @ts-expect-error plain browser module without types
import { setLanguageSetting } from '../src/dashboard/js/i18n.js';

mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 30, 13, 0).getTime() });

const DEPLOY = { repoId: 'be', kind: 'deploy', label: 'npm 배포', detail: '지금 설치된 1.29.1에는 없음' };
const RESTART = { repoId: 'be', kind: 'restart', label: '허브 재시작', detail: '배포한 뒤' };
const testOf = (name: string, result: string, note = '') => ({ repoId: 'be', name, result, note });
const pushed = (repoId: string, status = 'pushed') => ({ repoId, status, head: `${repoId}c3d863d9999`, remote: null });

/** Has pushed both repositories. answer: of the push step, which is skipped with null */
function finishedRun({ answer = {}, result = resultOf({ answer: { tests: [testOf('unit', 'pass')] } }), push = [pushed('be'), pushed('fe', 'none')], over = {} }: any = {}): any {
  const run = jobRun({ result });
  const at = run.createdAt + 40;
  Object.assign(run.steps.ok, { status: 'done', pause: undefined });
  Object.assign(run.steps.push, { status: answer ? 'done' : 'skipped', startedAt: at, endedAt: at + 1, ...(push && { job: { startHeads: {}, push } }) });
  if (answer) {
    run.artifacts.push({ id: 'push-v1', nodeId: 'push', version: 1, kind: 'doc', file: 'push-v1.md', active: true, createdAt: at, job: resultOf({ answer, push, merges: [] }) });
    if (push[0].status === 'pushed') run.repos[0].pushed = push[0].head;
  }
  run.artifacts.push({ id: 'report-v1', nodeId: 'report', version: 1, kind: 'report', file: 'report.md', active: true, createdAt: at + 2 });
  return Object.assign(run, { status: 'done', current: null, finishedAt: run.updatedAt + 60_000, updatedAt: run.updatedAt + 60_000, ...over });
}

const KO = { language: 'ko' };
const spaced = (el: any): string => { const body = el.cloneNode(true); for (const p of body.querySelectorAll('p')) p.before(' '); for (const block of body.querySelectorAll('b, p, li, div, span, button, h3')) block.append(' '); return body.textContent.replace(/\s+/g, ' ').trim(); };
const title = (page: any): string => page.text('#runCards .ended > b');
const stages = (page: any): [string, string][] => [...page.document.querySelectorAll('.stages > li')].map((el: any) => [el.className, spaced(el)]);
const left = (page: any): string[] => [...page.document.querySelectorAll('.finish-left > li')].map(spaced);

test('a finished run says how far it came instead of 끝났습니다', async () => {
  const run = finishedRun({ answer: { remaining: [DEPLOY, RESTART] } });
  const page = await openRun(run, KO);
  assert.equal(title(page), '원격 push까지 완료 · 남음: npm 배포, 허브 재시작');
  assert.doesNotMatch(page.text('#runCards'), /끝났습니다/);
  // An older run that is read must not take the summary of the newer one along.
  let arrive: (value: any) => void = () => {};
  page.reply('GET /api/flows/runs/r1', () => new Promise((resolve) => { arrive = resolve; }));
  const old = structuredClone(run);
  const newer = later(finishedRun({ answer: { remaining: [DEPLOY] } }));
  await page.receive({ type: 'flow_runs', runs: [flowCard(run)], pauseAt: page.state.pauseAt, problems: [] });
  await page.receive({ type: 'flow_run', run: newer, card: flowCard(newer), finish: finishOf(newer) });
  arrive({ body: { run: old, finish: finishOf(old) } });
  await page.click('#runTitle');
  assert.equal(title(page), '원격 push까지 완료 · 남음: npm 배포');
});

test('the words of the title are those of the hub', () => {
  const titles: FinishTitle[] = (['all', 'some', 'skipped', 'unread', 'nothing'] as const).flatMap((push) => [[], ['npm 배포', '{total} $&'], [{ kind: 'deploy' as const }, '재시작', { kind: 'restart' as const }, { kind: 'deploy' as const }]].flatMap((what) => [{ push, pushed: 1, total: 3, left: what }, { push, pushed: 1, total: 3, unapproved: true as const, left: what }]));
  for (const language of ['ko', 'en'] as const) {
    setLanguageSetting(language);
    for (const one of titles) assert.equal(finishTitle(one), finishTitleText(language, one));
  }
});

test('what the AI gave no name is named after its kind, in the language of the page', async () => {
  const run = finishedRun({ answer: { remaining: [{ ...DEPLOY, label: ' ' }, { ...RESTART, label: '' }, { repoId: 'fe', kind: 'other', label: '', detail: '' }] } });
  const named = async (options?: any) => { const page = await openRun(run, options); return [title(page), stages(page).slice(3), left(page)]; };
  assert.deepEqual(await named(KO), ['원격 push까지 완료 · 남음: 배포, 재시작', [['wait', '배포 직접 하실 일'], ['wait', '재시작 직접 하실 일']],
    ['be: 배포 지금 설치된 1.29.1에는 없음', 'be: 재시작 배포한 뒤', 'fe: 내용 없음']]);
  assert.deepEqual(await named(), ['Pushed to the remote · Left to do: deployment, restart', [['wait', 'deployment for you to do'], ['wait', 'restart for you to do']],
    ['be: deployment 지금 설치된 1.29.1에는 없음', 'be: restart 배포한 뒤', 'fe: no details']]);
});

test('what is left for me stands beside what is done, in the colour of waiting', async () => {
  const page = await openRun(finishedRun({ answer: { remaining: [DEPLOY, RESTART] } }), KO);
  assert.deepEqual(stages(page), [
    ['done', '합치기 충돌한 파일 1개를 AI가 해결'], ['done', '테스트 AI 보고: 통과 1개'], ['done', '원격 push be origin main bec3d863 fe 푸시 안 함'],
    ['wait', 'npm 배포 직접 하실 일'], ['wait', '허브 재시작 직접 하실 일'],
  ]);
  const single = finishedRun();
  delete single.repos;
  Object.assign(single, { repoGit: { target: { remote: 'origin', branch: 'main' }, pushed: 'bec3d863d9999' } });
  single.steps.push.job.push = [pushed('be')];
  assert.equal(stages(await openRun(single, KO))[2][1], '원격 push origin main bec3d863');
});

test('a stage that failed, was skipped or is not known is not painted as done', async () => {
  const tests = [testOf('unit', 'pass'), testOf('e2e', 'fail', '2 of 40'), testOf('화면', 'not_run', '브라우저 없음')];
  const some = await openRun(finishedRun({ answer: null, push: [pushed('be'), pushed('fe', 'not_pushed')], result: resultOf({ merges: [{ repoId: 'be', conflicts: 0, merged: false }], answer: { tests } }) }), KO);
  assert.equal(title(some), '저장소 2개 중 1개만 push됨');
  assert.deepEqual(stages(some), [
    ['todo', '합치기 새로 합친 것 없음'], ['fail', '테스트 AI 보고: 통과 1개 · 실패 1개 · 실행 못 함 1개'],
    ['fail', '원격 push 일부만 올라감 be 올라감 origin main bec3d863 fe 올라가지 않음 origin main'],
  ]);
  // Which tests they are is in sight at once.
  assert.equal(spaced(some.$('#runCards .finish-open')), '실패 1개 be: e2e (2 of 40) 실행 못 함 1개 be: 화면 (브라우저 없음)');

  const unread = await openRun(finishedRun({ push: [pushed('be', 'unread')], result: resultOf() }), KO);
  assert.deepEqual(stages(unread).slice(1), [['todo', '테스트 AI 보고: 테스트 결과 없음'], ['todo', '원격 push 확인 못 함 be 확인 못 함 origin main']]);
  assert.equal(unread.$('#runCards .finish-open'), null);
  // Skipped before its first call, there is nothing to say of the repositories.
  const early = finishedRun({ answer: null, push: null, result: null });
  Object.assign(early.steps.test, { status: 'skipped' });
  const skipped = await openRun(early, KO);
  assert.deepEqual([title(skipped), stages(skipped)], ['push 안 함', [['todo', '합치기 건너뜀'], ['todo', '테스트 건너뜀'], ['todo', '원격 push 건너뜀']]]);
  assert.doesNotMatch(skipped.text('#runCards'), /확인하지 못함/);
  const nothing = await openRun(finishedRun({ push: [pushed('be', 'none')] }), KO);
  assert.deepEqual(stages(nothing)[2], ['todo', '원격 push push할 변경 없음']);
});

test('a push with commits nobody approved is not painted as done, and says how many there are', async () => {
  const unapproved = ['a', 'b'].map((hash) => ({ hash, subject: '<b data-evil>' }));
  const page = await openRun(finishedRun({ push: [pushed('be'), { ...pushed('fe', 'none'), unapproved }] }), KO);
  assert.equal(title(page), '원격 push까지 완료 · 승인하지 않은 커밋이 올라가 있음');
  assert.deepEqual(stages(page)[2], ['todo', '원격 push 승인하지 않은 커밋이 올라가 있음 be 올라감 origin main bec3d863 fe 승인하지 않은 커밋 2개 origin main']);
  const own = finishedRun({ push: [{ ...pushed('be'), unapproved }] });
  assert.match(stages(await openRun(own, KO))[2].join(' '), /^todo .*be 올라감, 승인하지 않은 커밋 2개 origin main bec3d863$/);
  const nothing = await openRun(finishedRun({ push: [{ ...pushed('be', 'none'), unapproved }] }), KO);
  assert.deepEqual(stages(nothing)[2], ['todo', '원격 push 승인하지 않은 커밋이 올라가 있음 be 승인하지 않은 커밋 2개 origin main']);
});

test('what is left is one list, and the checks unfold with how to check them', async () => {
  const run = finishedRun({ answer: {
    remaining: [DEPLOY, { repoId: 'fe', kind: 'other', label: '설정 켜기', detail: '' }], unchecked: [{ repoId: 'be', item: '실제 봇', how: '버튼을 눌러 본다' }, { repoId: 'fe', item: '화면', how: '' }],
    decisions: [{ id: 'D1', repoId: 'fe', title: '새 문제', impact: '늘 생김', recommend: 'fix', why: '' }],
  } });
  run.decisions = [{ nodeId: 'ok', visit: 3, action: 'approve', active: true, at: run.createdAt + 35, chosen: [{ id: 'D1', artifactId: 'test-v1', repoId: 'be', title: '버튼이 남음', impact: '드물게', choice: 'keep' },
    { id: 'D2', artifactId: 'test-v1', repoId: '', title: '토큰이 남음', impact: '', choice: 'keep' }] }];
  const page = await openRun(run, KO);
  const checks = '확인할 것 2가지 확인 방법 보기 be: 실제 봇 fe: 화면';
  const others = ['be: npm 배포 지금 설치된 1.29.1에는 없음', 'fe: 설정 켜기', 'AI가 알린 문제: fe: 새 문제 늘 생김', checks, '그대로 두기로 한 문제: be: 버튼이 남음 드물게', '그대로 두기로 한 문제: 토큰이 남음'];
  assert.deepEqual(left(page), others);
  const how = () => page.$('#runCards [data-show="how"]');
  how().focus();
  await press(page, how());
  assert.equal(left(page)[3], '확인할 것 2가지 확인 방법 접기 be: 실제 봇 확인 방법: 버튼을 눌러 본다 fe: 화면');
  assert.deepEqual([how().getAttribute('aria-expanded'), page.document.activeElement === how()], ['true', true]);
  await page.push(later(run));
  assert.match(left(page)[3], /버튼을 눌러 본다/, 'it stays open');
  await press(page, how());
  assert.deepEqual(left(page), others);

  const none = await openRun(finishedRun({ answer: { unchecked: [{ repoId: 'be', item: '실제 봇', how: ' ' }] } }), KO);
  assert.deepEqual([left(none), none.$('#runCards [data-show]')], [['확인할 것 1가지 be: 실제 봇'], null]);
  assert.match((await openRun(finishedRun(), KO)).text('#runCards .finish'), /남은 일 ?AI가 알린 것 없음/);
});

test('one document has a button of its own, several are named, one without a copy is a path', async () => {
  const open = (names: string[], copied: string[]) => {
    const run = finishedRun({ answer: { documents: names.map((name) => ({ title: name, path: `C:/v/${name}.md` })) } });
    for (const name of copied) run.artifacts.push({ id: `copy-${name}`, nodeId: 'push', version: 2, kind: 'doc', file: 'x', active: true, copyOf: `C:/v/${name}.md`, createdAt: run.updatedAt });
    return openRun(run, KO);
  };
  const buttons = (page: any) => [...page.document.querySelectorAll('#runCards .finish-docs [data-doc]')].map((el: any) => [el.dataset.doc, el.textContent]);
  const one = await open(['작업', '메모'], ['작업']);
  assert.deepEqual(buttons(one), [['copy-작업', '마무리 문서 열기']]);
  assert.equal(one.text('#runCards .finish-docs p'), '메모 C:/v/메모.md');
  one.reply('/api/flows/artifacts/r1/copy-작업', () => ({ text: '# 작업 문서' }));
  await press(one, '#runCards .finish-docs [data-doc]');
  assert.equal(one.state.reader.pages.at(-1).artifactId, 'copy-작업');
  assert.deepEqual(buttons(await open(['작업', '메모'], ['작업', '메모'])), [['copy-작업', '작업'], ['copy-메모', '메모']]);
  assert.equal((await open([], [])).$('#runCards .finish-docs'), null);
});

test('the report, what was let be, the clean-up and git pull stay', async () => {
  const run = finishedRun({ over: { card: 'open' } });
  run.steps.final.ruled = [{ finding: { severity: 'minor', title: 'x', detail: 'x' }, action: 'keep', by: '지휘자' }];
  const page = await openRun(run, KO);
  assert.match(page.text('#runCards .ended-acts'), /보고 읽기.*남겨 둔 지적 1건.*카드 닫기.*작업 폴더 정리/);
  assert.match(page.text('#runCards .ended'), /git pull.*C:\/src\/be$/);
  await press(page, '#runCards [data-kept]');
  assert.equal(page.state.reader.pages.at(-1).kind, 'kept');
});

test('a cancelled run and one without a summary look as before', async () => {
  const cancelled = await openRun(finishedRun({ over: { status: 'cancelled' } }), KO);
  const run = finishedRun({ answer: null, push: [pushed('be', 'not_pushed')] });
  const older = await openRoutines({ language: 'ko', runs: [run], replies: { 'GET /api/flows/runs/r1': () => ({ body: { run } }) } });
  await older.click('[data-id="run:r1"]');
  assert.deepEqual([title(cancelled), title(older)], ['취소했습니다', '끝났습니다']);
  assert.match(older.text('#runCards .ended'), /올라가지 않음: be/);
  for (const page of [cancelled, older]) assert.equal(page.$('#runCards .finish'), null);
});

test('the notice of a finished run says how far it came', async () => {
  const running = (id: string) => jobRun({ over: { id } });
  const page = await openRoutines({ language: 'ko', runs: [running('r1'), running('r2')] });
  const notes = () => [...page.document.querySelectorAll('#notesList .note')].map(spaced);
  const done = finishedRun({ answer: { remaining: [DEPLOY] } }) as FlowRun;
  await page.push(Object.assign(done, { rev: 2 }));
  assert.match(notes()[0], /^작업 루틴 완료.*Show the last activity 원격 push까지 완료 · 남음: npm 배포 Mine · /);
  const plain = Object.assign(finishedRun({ over: { id: 'r2' } }), { rev: 2 });
  await page.receive({ type: 'flow_run', run: plain, card: { ...flowCard(plain), finish: undefined } });
  assert.match(notes()[0], /^작업 루틴 완료.*Show the last activity Mine · /);
});

test('text of the AI is escaped', async () => {
  const EVIL = '<b data-evil>"\' data-evil="x">';
  const answer = {
    remaining: [{ repoId: EVIL, kind: 'deploy', label: EVIL, detail: EVIL }], unchecked: [{ repoId: EVIL, item: EVIL, how: EVIL }], documents: [{ title: EVIL, path: EVIL }, { title: 'copied', path: 'x' }, { title: EVIL, path: 'y' }],
    decisions: [{ id: 'D1', repoId: EVIL, title: EVIL, impact: EVIL, recommend: 'fix', why: '' }], tests: [{ repoId: EVIL, name: EVIL, result: 'fail', note: EVIL }],
  };
  const run = finishedRun({ answer });
  run.decisions = [{ nodeId: 'ok', visit: 3, action: 'approve', active: true, at: run.createdAt + 35, chosen: [{ id: 'D1', artifactId: 'test-v1', repoId: EVIL, title: EVIL, impact: EVIL, choice: 'keep' }] }];
  run.repos[0].target = { remote: EVIL, branch: EVIL };
  for (const [id, copyOf] of [['c1', 'x'], [EVIL, 'y']]) run.artifacts.push({ id, nodeId: 'push', version: 2, kind: 'doc', file: 'x', active: true, copyOf, createdAt: run.updatedAt });
  const page = await openRun(run);
  await press(page, '#runCards [data-show="how"]');
  assert.equal(page.document.querySelectorAll('[data-evil]').length, 0);
  assert.ok(page.text('#runCards .finish').split(EVIL).length > 15);
});
