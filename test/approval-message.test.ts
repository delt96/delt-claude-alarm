import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPROVAL_TEXT, approvalText, docFile, drawDoc, drawEnd, drawPush, drawPushConfirm, drawResendFailed, drawResent, drawRetest,
  drawReworkConfirm, drawReworkInput, drawReworkPick, readApprovalPress, reworkSteps,
  type ApprovalEnd, type DocView,
} from '../src/hub/approval-message.js';
import {
  NODES, SHIP, TOKEN, actions, doc, fits, inOrder, labels, previewOf, repoOf, resultOf, reviewDoc, runOf, sheetOf, type Over, type Repo,
} from './helpers/approval-screens.js';

const START: DocView = { at: 'start' };
const DOC_HEAD = '<b>[내 작업 방식] 승인을 기다립니다</b>\nrepo · 계획 승인 · 계획 작성 v2';
const PUSH_HEAD = '<b>[내 작업 방식] 반영(푸시) 승인을 기다립니다</b>\nrepo · 반영 승인 · 계획 작성 v2';

test('the callback data names the token, the generation and the action', () => {
  for (const action of ['ok', 'c_ok', 'retest', 'c_retest', 'fix', 'c_fix', 'again', 'cancel', 'back', 'full', 'file', 'nop', 'reread', 'resend', 'go', 'pick', 'more', 'c_pick']) {
    assert.deepEqual(readApprovalPress(`ra:${TOKEN}:3:${action}`), { token: TOKEN, gen: 3, action });
  }
  assert.deepEqual(readApprovalPress(`ra:${TOKEN}:999999:p:9999`), { token: TOKEN, gen: 999999, action: { page: 9999 } });
  assert.deepEqual(readApprovalPress(`ra:${TOKEN}:1:s:0`), { token: TOKEN, gen: 1, action: { step: 0 } });
  assert.deepEqual(readApprovalPress(`ra:${TOKEN}:1:d:0:f`), { token: TOKEN, gen: 1, action: { choose: 0, as: 'fix' } });
  assert.deepEqual(readApprovalPress(`ra:${TOKEN}:999999:d:999:k`), { token: TOKEN, gen: 999999, action: { choose: 999, as: 'keep' } });
  assert.deepEqual(readApprovalPress(`ra:${TOKEN}:1:q:12`), { token: TOKEN, gen: 1, action: { decision: 12 } });
  for (const data of [
    `rc:${TOKEN}:1:ok`, `ra:${TOKEN}:0:ok`, `ra:${TOKEN}:01:ok`, `ra:${TOKEN}:1234567:ok`, `ra:${TOKEN}:ok`, `ra:${TOKEN}:1:send`,
    `ra:${TOKEN}:1:p:`, `ra:${TOKEN}:1:s:1234`, `ra:${TOKEN}:1:d:0`, `ra:${TOKEN}:1:d:0:x`, `ra:${TOKEN}:1:q:`, `ra:${TOKEN}:1:ok:x`, `ra:${TOKEN.slice(1)}:1:ok`, `ra:${TOKEN.toUpperCase()}:1:ok`, '',
  ]) assert.equal(readApprovalPress(data), null, data);
});

test('a plan shows its reviews and tasks above two rows of buttons', () => {
  const tasks = [{ id: 'T1', title: '<화면> 만들기', body: '', done: '' }, { id: 'T2', title: '테스트', body: '', done: '' }];
  const artifacts = [doc({ tasks }), reviewDoc('r1', 1, 110, 'reject', 5), reviewDoc('r2', 2, 120, 'pass')];
  const screen = drawDoc(runOf({ artifacts }), sheetOf({ gen: 7 }), '# 계획', START, 'ko');
  assert.equal(screen.html, `${DOC_HEAD}\n\n<b>검토</b>\n· 계획 검토 1회차 반려 · 지적 5건\n· 계획 검토 2회차 통과\n\n<b>작업 2개</b>\nT1 &lt;화면&gt; 만들기\nT2 테스트`);
  assert.deepEqual(labels(screen.keyboard), [['✅ 승인', '✏️ 고칠 점 적기'], ['📖 전문 보기', '📎 파일 받기']]);
  assert.deepEqual(actions(screen.keyboard), [['ok', 'fix'], ['full', 'file']]);
  assert.equal(screen.keyboard[0][0].callback_data, `ra:${TOKEN}:7:ok`);
  fits(screen);
});

const leftBy = (findings: Array<{ title: string; detail: string; file?: string; reason?: string }>) =>
  ({ check: { ruled: findings.map(({ reason, ...said }, i) => ({ id: `K${i + 1}`, finding: { severity: 'important', ...said }, action: 'keep', by: '지휘자', reason, left: true })) } });

test('what the review of a plan left stands before its reviews and tasks', () => {
  const tasks = [{ id: 'T1', title: '화면', body: '', done: '' }];
  const artifacts = [doc({ tasks }), reviewDoc('r1', 1, 110, 'reject', 2)];
  const steps = leftBy([{ title: '<b>순서</b>', detail: '첫 줄\n둘째 줄', file: 'a.ts' }, { title: '오류 처리', detail: '없음' }]);
  const { html } = drawDoc(runOf({ artifacts, steps }), sheetOf(), '# 계획', START, 'ko');
  assert.equal(html, `${DOC_HEAD}\n\n<b>고치지 못하고 남은 지적 2건</b>\n· &lt;b&gt;순서&lt;/b&gt; (a.ts)\n  첫 줄 둘째 줄\n· 오류 처리\n  없음\n\n`
    + '<b>검토</b>\n· 계획 검토 1회차 반려 · 지적 2건\n\n<b>작업 1개</b>\nT1 화면');
  assert.ok(drawDoc(runOf({ artifacts, steps }), sheetOf(), '', START, 'en').html.includes('<b>Findings left unfixed: 2</b>'));
});

test('the document is cut before what its review left', () => {
  const long = Array.from({ length: 600 }, (_, i) => `${i + 1}번째 줄 내용입니다`).join('\n');
  const tasks = Array.from({ length: 200 }, (_, i) => ({ id: `T${i + 1}`, title: '긴 작업 이름입니다 '.repeat(5), body: '', done: '' }));
  const detail = '가'.repeat(900);
  const steps = leftBy([{ title: '하나', detail }, { title: '둘', detail }, { title: '셋', detail }]);
  for (const work of [doc({ kind: 'doc' }), doc({ tasks })]) {
    const screen = drawDoc(runOf({ artifacts: [work, reviewDoc('r1', 1, 110, 'reject', 3)], steps }), sheetOf(), long, START, 'ko');
    assert.equal(screen.html.split(detail).length, 4);
    assert.ok(screen.html.endsWith('아래 버튼으로 전문을 확인하세요.'));
    fits(screen);
  }
  const many = leftBy(Array.from({ length: 60 }, (_, i) => ({ title: `지적 ${i + 1}`, detail })));
  for (const markdown of [long, null]) fits(drawDoc(runOf({ artifacts: [doc({ kind: 'doc' }), reviewDoc('r1', 1, 110, 'reject', 60)], steps: many }), sheetOf(), markdown, START, 'ko'));
});

test('a question the conductor left stands below its finding, and the document is cut before it', () => {
  const steps = leftBy([{ title: '순서', detail: '내용', reason: '<b>어느</b>\n쪽인가요?' }, { title: '오류', detail: '없음', reason: ' ' }]);
  const artifacts = [doc({ kind: 'doc' }), reviewDoc('r1', 1, 110, 'reject', 2)];
  const draw = (over: object, language: 'ko' | 'en' = 'ko', markdown = '') => drawDoc(runOf({ artifacts, steps: over as typeof steps }), sheetOf(), markdown, START, language);
  assert.ok(draw(steps).html.includes('· 순서\n  내용\n  지휘자: &lt;b&gt;어느&lt;/b&gt; 쪽인가요?\n· 오류\n  없음\n\n'));
  assert.ok(draw(steps, 'en').html.includes('\n  Conductor: &lt;b&gt;'));

  const long = Array.from({ length: 600 }, (_, i) => `${i + 1}번째 줄 내용입니다`).join('\n');
  const reason = '물'.repeat(900);
  const fitting = draw(leftBy([{ title: '하나', detail: '가'.repeat(900), reason }, { title: '둘', detail: '나'.repeat(600), reason }]), 'ko', long);
  assert.equal(fitting.html.split(reason).length, 3);
  const over = draw(leftBy([{ title: '하나', detail: '가'.repeat(2500), reason: '물'.repeat(2500) }]), 'ko', long);
  assert.ok(!over.html.includes('번째 줄'), 'nothing of the document while a question is cut');
  assert.ok(over.html.split('물').length > 1000, String(over.html.split('물').length));
  for (const screen of [fitting, over]) fits(screen);
});

test('the tasks of a run over several repositories name their repository', () => {
  const tasks = [{ id: 'T1', title: '응답 추가', body: '', done: '', repoId: 'be' }, { id: 'T2', title: '화면', body: '', done: '', repoId: 'fe' }];
  const { html } = drawDoc(runOf({ artifacts: [doc({ tasks })], repoIds: ['be', 'fe'] }), sheetOf(), '', START, 'ko');
  inOrder(html, ['be 외 1개', 'T1 [be] 응답 추가', 'T2 [fe] 화면']);
});

test('the review history covers what the dashboard shows', () => {
  const artifacts = [
    reviewDoc('old', 1, 50, 'reject', 9, false),
    doc({}),
    reviewDoc('r1', 2, 110, 'reject', 3, false),
    reviewDoc('skip', 3, 130, 'skipped'),
  ];
  const decisions = [
    { nodeId: 'ok', action: 'reject', reworkTo: 'talk', at: 60, active: false },
    { nodeId: 'ok', action: 'reject', reworkTo: 'plan', at: 115, active: false },
    { nodeId: 'check', action: 'skip', detail: '실패: C:\\work\\sample\\repo 를 열 수 없음', at: 135, active: true },
  ];
  const { html } = drawDoc(runOf({ artifacts, decisions }), sheetOf(), null, START, 'ko');
  inOrder(html, ['· 계획 검토 2회차 반려 · 지적 3건', '· 내가 되돌림 → 계획 작성', '· 계획 검토 건너뜀']);
  assert.ok(!html.includes('1회차'));
  assert.ok(!html.includes('3회차'));
  assert.ok(!html.includes('work'));
});

test('another document shows its headings, or its start when it has none', () => {
  const run = runOf({ artifacts: [doc({ kind: 'doc' })] });
  const outline = drawDoc(run, sheetOf(), '# 개요\n본문\n## **범위** `x`\n```\n# not a heading\n```\n', START, 'ko');
  assert.equal(outline.html, `${DOC_HEAD}\n\n<b>목차</b>\n· 개요\n  · 범위 x`);
  const plain = drawDoc(run, sheetOf(), '**짧은** <글>', START, 'ko');
  assert.equal(plain.html, `${DOC_HEAD}\n\n<b>짧은</b> &lt;글&gt;`);
});

test('a cut document says so and keeps the button that approves', () => {
  const long = Array.from({ length: 600 }, (_, i) => `${i + 1}번째 줄 내용입니다 🙂`).join('\n');
  const tasks = Array.from({ length: 200 }, (_, i) => ({ id: `T${i + 1}`, title: '긴 작업 이름입니다 '.repeat(5), body: '', done: '' }));
  for (const [artifacts, markdown] of [[[doc({ kind: 'doc' })], long], [[doc({ tasks })], ''], [[doc({ tasks })], null]] as const) {
    const screen = drawDoc(runOf({ artifacts: [...artifacts] }), sheetOf(), markdown, START, 'ko');
    assert.ok(screen.html.endsWith('내용이 길어 일부를 생략했습니다. 아래 버튼으로 전문을 확인하세요.'), screen.html.slice(-200));
    assert.deepEqual(actions(screen.keyboard)[0], ['ok', 'fix']);
    fits(screen);
  }
  const whole = drawDoc(runOf({ artifacts: [doc({ kind: 'doc' })] }), sheetOf(), '짧음', START, 'ko');
  assert.ok(!whole.html.includes('생략'));
});

test('a document that could not be read still draws', () => {
  const run = runOf({ artifacts: [doc({ kind: 'doc' })] });
  const screen = drawDoc(run, sheetOf(), null, START, 'ko');
  assert.equal(screen.html, `${DOC_HEAD}\n\n문서를 읽지 못했습니다. 대시보드에서 확인하세요.`);
  assert.deepEqual(actions(screen.keyboard), [['ok', 'fix'], ['full', 'file']]);
  const full = drawDoc(run, sheetOf(), null, { at: 'full', page: 0 }, 'ko');
  assert.ok(full.html.includes('읽지 못했습니다'));
  assert.deepEqual(actions(full.keyboard), [['back']]);
});

test('the whole document is read page by page and sent as a file', () => {
  const long = Array.from({ length: 600 }, (_, i) => `${i + 1}번째 줄 내용입니다`).join('\n');
  const run = runOf();
  const first = drawDoc(run, sheetOf(), long, { at: 'full', page: 0 }, 'ko');
  const total = Number(/^1\/(\d+)$/.exec(first.keyboard[0][0].text)![1]);
  assert.ok(total > 2);
  assert.deepEqual(actions(first.keyboard), [['nop', { page: 1 }], ['back']]);
  const last = drawDoc(run, sheetOf(), long, { at: 'full', page: 999 }, 'ko');
  assert.deepEqual(labels(last.keyboard), [['◀ 이전', `${total}/${total}`], ['승인 화면으로']]);
  assert.ok(last.html.startsWith(DOC_HEAD) && last.html.includes('600번째'));
  fits(first);
  fits(last);
  assert.deepEqual(docFile(run, sheetOf(), long), { name: '계획 작성-v2.md', content: long });
});

test('a push shows its targets, how many commits, and the test results, with the approval in two presses', () => {
  const repo = repoOf({
    before: [{ hash: 'bbbbbbbbbbbb', subject: '시작 전 커밋' }],
    revived: [{ hash: 'cccccccccccc', subject: '사라졌던 커밋' }],
    newUpstream: [{ hash: 'dddddddddddd', subject: '남의 커밋' }],
  });
  const result = resultOf({
    tests: [
      { repoId: 'repo', name: '통과한 것', result: 'pass', note: '' },
      { repoId: 'repo', name: '못 돌린 것', result: 'not_run', note: '장비 없음' },
      { repoId: 'repo', name: '깨진 것', result: 'fail', note: '<오류>' },
    ],
    unchecked: [{ repoId: 'repo', item: '화면 확인', how: '직접 열기' }],
  });
  const screen = drawPush(runOf(), SHIP, previewOf({ repos: [repo], result }), 'ko');
  assert.ok(screen.html.startsWith(PUSH_HEAD));
  inOrder(screen.html, [
    '⚠️ repo에서 사라졌던 커밋 1개', '⚠️ repo: 시작 전부터 푸시하지 않은 커밋 1개', '⚠️ repo의 원격에 새 커밋 1개',
    '<b>repo → origin/main</b>\n커밋 3개\n\n<b>확인한 것</b>\n❌ 실패 1개\n· 깨진 것 (&lt;오류&gt;)\n❔ 실행하지 못했거나 확인할 항목 2개\n· 못 돌린 것 (장비 없음)\n· 화면 확인 (확인 방법: 직접 열기)',
    '\n테스트 1개 항목 통과, 1개 실패 · 충돌 없음 · 커밋 3개',
  ]);
  for (const elsewhere of ['버튼 추가', '시작 전 커밋', '사라졌던 커밋:', '남의 커밋', '통과한 것']) assert.ok(!screen.html.includes(elsewhere), elsewhere);
  assert.equal(screen.canApprove, true);
  assert.equal(screen.truncated, false);
  assert.deepEqual(screen.blockReason, []);
  assert.deepEqual(labels(screen.keyboard), [['✅ 반영 승인', '✏️ 고칠 점 적기'], ['🔁 최신 main 받아 다시 테스트'], ['📖 자세히 보기']]);
  assert.deepEqual(actions(screen.keyboard), [['ok', 'fix'], ['retest'], ['more']]);
  fits(screen);
});

test('a repository with nothing to push says so', () => {
  const repos = [
    repoOf({ repoId: 'be', status: 'none', commits: [], newUpstream: [{ hash: 'd'.repeat(40), subject: '남의 커밋' }] }),
    repoOf({ repoId: 'fe', status: 'pushed', commits: [] }),
  ];
  const { html } = drawPush(runOf({ repoIds: ['be', 'fe'] }), SHIP, previewOf({ repos }), 'ko');
  inOrder(html, ['<b>be → origin/main</b>\n푸시 안 함', '<b>fe → origin/main</b>\n이미 올라감']);
  assert.ok(!html.includes('남의 커밋'));
});

test('every test names its repository where there are several', () => {
  const tests = [
    { repoId: 'be', name: '통합 테스트', result: 'fail' as const, note: '' },
    { repoId: 'fe', name: '통합 테스트', result: 'not_run' as const, note: '' },
    { repoId: 'fe', name: '빌드', result: 'pass' as const, note: '' },
  ];
  const preview = previewOf({ repos: [repoOf({ repoId: 'be' }), repoOf({ repoId: 'fe' })], result: resultOf({ tests, unchecked: [{ repoId: 'be', item: '배치', how: '' }] }) });
  const run = runOf({ repoIds: ['be', 'fe'] });
  inOrder(drawPush(run, SHIP, preview, 'ko').html, ['❌ 실패 1개\n· be: 통합 테스트', '· fe: 통합 테스트', '· be: 배치', '테스트 1개 항목 통과, 1개 실패']);
  inOrder(drawPushConfirm(run, SHIP, preview, 'ko').html, ['❌ 실패 1개\n· be: 통합 테스트', '· fe: 통합 테스트', '· be: 배치']);

  const single = previewOf({ result: resultOf({ tests: [tests[0]] }) });
  assert.match(drawPush(runOf(), SHIP, single, 'ko').html, /\n· 통합 테스트\n/);
  assert.match(drawPushConfirm(runOf(), SHIP, single, 'ko').html, /\n· 통합 테스트$/);
});

test('each reason that blocks the approval has its code and fixed words', () => {
  const cases: Array<[Partial<Repo>, string, string]> = [
    [{ remote: null }, 'remoteUnread', '· 원격을 읽지 못한 저장소: repo'],
    [{ targetId: null }, 'targetUnknown', '· 푸시 대상을 확인하지 못했거나 푸시 주소가 따로 설정된 저장소: repo'],
    [{ unfinished: { merging: true, files: ['secret-name.txt'], fileCount: 1 } }, 'unfinished', '· 커밋하지 않은 변경이나 끝나지 않은 병합이 있는 저장소: repo'],
  ];
  for (const [over, code, line] of cases) {
    // A repository with nothing to push blocks all the same: the approval is sent with every one of them.
    for (const status of ['not_pushed', 'none'] as const) {
      const screen = drawPush(runOf(), SHIP, previewOf({ repos: [repoOf({ ...over, status })] }), 'ko');
      assert.deepEqual(screen.blockReason, [code]);
      assert.equal(screen.canApprove, false);
      assert.equal(screen.truncated, false);
      assert.ok(screen.html.includes(`${line}`), screen.html);
      assert.ok(screen.html.includes('대시보드에서 확인하세요'));
      assert.ok(!screen.html.includes('secret-name'));
      assert.deepEqual(actions(screen.keyboard), [['fix', 'reread'], ['retest'], ['more']]);
      fits(screen);
    }
  }
});

test('all the reasons are listed, and the text of an error is never shown', () => {
  const error = 'fatal: C:\\work\\sample\\repo: https://git.example.com/sample/repo.git not reachable';
  const repos = [repoOf({ remote: null, targetId: null, error, unfinished: { merging: false, files: ['a'], fileCount: 1 }, status: 'unread' })];
  const screen = drawPush(runOf(), SHIP, previewOf({ repos }), 'ko');
  assert.deepEqual(screen.blockReason, ['remoteUnread', 'targetUnknown', 'unfinished']);
  inOrder(screen.html, ['⛔ 텔레그램에서는 승인할 수 없습니다', '원격을 읽지 못한', '푸시 대상', '커밋하지 않은', '커밋 1개 · 원격 확인 못 함']);
  for (const shown of [screen.html, screen.blockReason.join(' ')]) {
    assert.ok(!shown.includes('work\\sample'), shown);
    assert.ok(!shown.includes('example.com'), shown);
  }
});

test('a preview that could not be read offers no approval', () => {
  const screen = drawPush(runOf(), SHIP, null, 'ko');
  assert.ok(screen.html.startsWith(PUSH_HEAD));
  assert.ok(screen.html.includes('· 푸시할 내용을 읽지 못했습니다'));
  assert.deepEqual(screen.blockReason, ['previewFailed']);
  assert.equal(screen.canApprove, false);
  assert.deepEqual(actions(screen.keyboard), [['fix', 'reread'], ['retest'], ['more']]);
  const untested = NODES.filter(({ id }) => id !== 'merge');
  assert.deepEqual(actions(drawPush(runOf({ nodes: untested }), SHIP, null, 'ko').keyboard), [['fix', 'reread'], ['more']]);
});

test('what does not fit whole blocks the approval', () => {
  const tests = Array.from({ length: 5 }, (_, i) => ({ repoId: 'repo', name: `테스트 ${i}`, result: 'fail' as const, note: '긴 설명 '.repeat(300) }));
  const many = Array.from({ length: 400 }, (_, i) => ({ repoId: 'repo', name: `깨진 테스트 ${i} <태그> & 🙂`, result: 'fail' as const, note: '' }));
  const unchecked = [{ repoId: 'repo', item: '화면 확인', how: '가'.repeat(5000) }];
  const previews = [
    previewOf({ result: resultOf({ tests: many }) }),
    previewOf({ result: resultOf({ tests }) }),
    previewOf({ result: resultOf({ unchecked }) }),
    previewOf({ repos: [repoOf({ remote: null })], result: resultOf({ tests: many }) }),
  ];
  for (const [i, preview] of previews.entries()) {
    const screen = drawPush(runOf(), SHIP, preview, 'ko', { reason: '이유 '.repeat(500), moved: ['repo'] });
    assert.equal(screen.truncated, true, String(i));
    assert.equal(screen.canApprove, false);
    assert.equal(screen.blockReason[0], 'truncated');
    inOrder(screen.html, ['원격 주소가 바뀐', '· 내용이 잘림', '…(줄임)', '이유 이유']);
    assert.ok(!actions(screen.keyboard).flat().includes('ok'));
    assert.deepEqual(actions(screen.keyboard), [['fix', 'reread'], ['retest'], ['more']]);
    fits(screen, String(i));
  }
  // The long notes are shortened, so that every failed test still shows.
  inOrder(drawPush(runOf(), SHIP, previews[1], 'ko').html, ['· 테스트 0', '· 테스트 4']);
  assert.deepEqual(drawPush(runOf(), SHIP, previews[3], 'ko').blockReason, ['truncated', 'remoteUnread']);
});

test('the reason of a failed approval stands at the end and does not change what is cut', () => {
  const failed = (n: number) => Array.from({ length: n }, (_, i) => testOf(`테스트 ${i}`, 'fail'));
  const draw = (n: number, reason?: string) => drawPush(runOf(), SHIP, previewOf({ result: resultOf({ tests: failed(n) }) }), 'ko', { reason });
  let most = 1;
  while (!draw(most + 1).truncated) most++;
  const reason = `<저장 실패> ${'가'.repeat(400)}`;
  const full = draw(most, reason);
  assert.equal(full.truncated, false);
  assert.equal(full.canApprove, true);
  assert.ok(full.html.includes('\n\n&lt;저장 실패&gt; 가가'));
  assert.ok(full.html.endsWith('가…'));
  fits(full);
  assert.equal(draw(most + 1, reason).truncated, true);
  const confirm = drawPushConfirm(runOf(), SHIP, previewOf(), 'ko', { reason: '잠시 뒤 다시 눌러 주세요' });
  assert.ok(confirm.html.endsWith('\n\n잠시 뒤 다시 눌러 주세요'));
});

test('a push that was not merged or tested says so', () => {
  const none = previewOf({ result: null, retest: null });
  assert.match(drawPush(runOf(), SHIP, none, 'ko').html, /<b>최신 main<\/b>\n합치기·테스트 안 함\n\n[^]*테스트 결과 없음 · 커밋 1개$/);
  assert.match(drawPushConfirm(runOf(), SHIP, none, 'ko').html, /합치기·테스트 안 함$/);

  const steps = { merge: { job: { fix: [{ severity: 'important', title: '빠진 처리', detail: '' }] } } };
  inOrder(drawPush(runOf({ steps }), SHIP, previewOf({ result: null }), 'ko').html, ['AI가 작업하다 멈췄습니다', '고치지 않은 지적 1건', '· [important] 빠진 처리']);

  const problem = { id: 'D1', repoId: 'repo', title: '다른 <권한>이\n허용됨', impact: '갱신 직전에 누르면 생김', recommend: 'fix', why: '' };
  const answered = runOf({ steps: { merge: { status: 'skipped', job: { answer: { decisions: [problem, { ...problem, id: 'D2', title: '둘째', impact: ' ' }] } } } } });
  const screen = drawPush(answered, SHIP, previewOf({ result: null }), 'ko');
  inOrder(screen.html, ['AI가 작업하다 멈췄습니다', '<b>AI가 알린 문제 2건</b>\n· 다른 &lt;권한&gt;이 허용됨\n갱신 직전에 누르면 생김\n· 둘째\n\n', '<b>repo → origin/main</b>']);
  assert.deepEqual([screen.canApprove, actions(screen.keyboard)], [true, [['ok', 'fix'], ['retest'], ['more']]], 'it locks nothing and offers no choice');
  inOrder(drawPushConfirm(answered, SHIP, previewOf({ result: null }), 'ko').html, ['AI가 알린 문제 2건\n· 다른 &lt;권한&gt;이 허용됨\n· 둘째']);
  assert.ok(drawPush(answered, SHIP, null, 'en').html.includes('Problems the AI named: 2'));
  assert.ok(!drawPush(runOf({ steps }), SHIP, previewOf({ result: null }), 'ko').html.includes('AI가 알린'));

  const empty = previewOf({ result: resultOf({ tests: [] }) });
  assert.ok(drawPush(runOf(), SHIP, empty, 'ko').html.includes('테스트 결과 없음'));
  assert.ok(drawPushConfirm(runOf(), SHIP, empty, 'ko').html.includes('테스트 결과 없음'));
});

test('a push shows what the merge and its review came to', () => {
  const solved = resultOf({}, { merges: [{ repoId: 'repo', conflicts: 2, merged: true }], review: { verdict: 'left', findings: 3 } });
  inOrder(drawPush(runOf(), SHIP, previewOf({ result: solved }), 'ko').html, [
    '<b>최신 main</b>\nrepo: 충돌한 파일 2개를 AI가 해결, 지적 3건 남긴 채 진행', '<b>확인한 것</b>', '충돌한 파일 2개를 AI가 해결 · 커밋 1개',
  ]);
  const unseen = resultOf({}, { review: { verdict: 'none', findings: 0, noReviewer: true } });
  assert.ok(drawPush(runOf(), SHIP, previewOf({ result: unseen }), 'ko').html.includes('합치면서 더 고친 내용: 검토 안 함'));
  // One that passed is only counted here.
  const passed = resultOf({}, { review: { verdict: 'pass', findings: 0 } });
  assert.ok(!drawPush(runOf(), SHIP, previewOf({ result: passed }), 'ko').html.includes('최신 main'));
});

test('what the final review left is to decide, and is not counted as let be', () => {
  const nodes = NODES.flatMap((one) => (one.id === 'merge' ? [{ ...one, id: 'final', kind: 'review' as const, label: '최종 검토', job: undefined }, one] : [one]));
  const entry = (title: string, over: object = {}) => ({ action: 'keep', by: '지휘자', finding: { severity: 'important', title, detail: `${title} 내용` }, ...over });
  const steps = { final: { ruled: [entry('둔 지적'), entry('<남은> 지적', { left: true })] }, merge: { status: 'skipped' } };
  const named = { id: 'D1', repoId: '', title: '<남은> 지적', impact: '', recommend: 'fix' as const, why: '', ruled: { by: '지휘자' as const, nodeId: 'final', keptId: 'K2', left: true as const } };
  const result = resultOf({ decisions: [named] });
  const over = { nodes, steps, repoIds: ['be', 'fe'] };
  const asking = runOf({ ...over, artifacts: [doc({}), doc({ id: 'm1', nodeId: 'merge', kind: 'doc', createdAt: 200, job: result })] });
  const { html } = drawPush(asking, SHIP, previewOf({ result }), 'ko');
  inOrder(html, ['<b>1. &lt;남은&gt; 지적</b>', '\n추천: 고친 뒤 반영\n검토에서 고치지 못하고 남음', '최종 검토에서 고치지 않기로 한 지적 1건']);
  assert.ok(!html.includes('두기로 했음'));
  inOrder(drawPush(asking, SHIP, previewOf({ result }), 'en').html, ['\nRecommended: Fix, then push\nLeft unfixed by the review', 'Findings of the final review let be: 1']);

  const skipped = drawPush(runOf(over), SHIP, previewOf({ result: null }), 'ko').html;
  inOrder(skipped, ['AI가 알린 문제 1건', '· &lt;남은&gt; 지적\n&lt;남은&gt; 지적 내용']);
});

test('a push tells why it is asked again and what happened since the tests', () => {
  const decisions = [{ nodeId: 'ship', action: 'approval_lapsed', detail: 'repo: HEAD가 바뀜 · repo: 커밋하지 않은 변경이 있음', at: 1, active: true }];
  const steps = { push: { unheard: { reason: 'r', comment: '계정은 <test>\n둘째 줄' } } };
  const result = resultOf({}, { push: [{ repoId: 'repo', status: 'not_pushed', head: 'other', remote: null }] });
  const run = runOf({ decisions, steps });
  const { html } = drawPush(run, SHIP, previewOf({ result }), 'ko');
  inOrder(html, [
    '<b>승인을 거둔 이유</b>\nrepo: HEAD가 바뀜\nrepo: 커밋하지 않은 변경이 있음', '계정은 &lt;test&gt;\n둘째 줄',
    '⚠️ 테스트 결과가 나온 뒤 HEAD가 바뀐 저장소: repo', '<b>repo → origin/main</b>',
  ]);
  assert.ok(drawPushConfirm(run, SHIP, previewOf({ result }), 'ko').html.includes('HEAD가 바뀐 저장소: repo'));
  // Only while the hub's own taking back is the last word on this step.
  const approved = runOf({ decisions: [...decisions, { nodeId: 'ship', action: 'approve', at: 2, active: true }] });
  assert.ok(!drawPush(approved, SHIP, previewOf(), 'ko').html.includes('승인을 거둔'));

  const long = runOf({ steps: { push: { unheard: { reason: 'r', comment: '긴 답 '.repeat(2000) } } } });
  assert.equal(drawPush(long, SHIP, previewOf(), 'ko').truncated, true);
});

const lapsedWith = (asked: unknown, over: Over = {}, detail?: string) =>
  runOf({ ...over, decisions: [{ nodeId: 'ship', action: 'approval_lapsed', by: 'auto', detail, asked, at: 1, active: true }] });
const testOf = (name: string, result: 'pass' | 'fail' | 'not_run', note = '', repoId = 'repo') => ({ repoId, name, result, note });

test('what the AI of the push had said last stands apart from the tests of the step before', () => {
  const asked = {
    reason: '테스트가 <실패>했다.\n계속할까요?',
    tests: [testOf('lint', 'pass'), testOf('e2e', 'not_run', '브라우저 없음'), testOf('unit', 'fail', '3 of 40')],
  };
  const steps = { push: { unheard: { reason: asked.reason, comment: '고쳤다' } } };
  const screen = drawPush(lapsedWith(asked, { steps }, 'repo: HEAD가 바뀜'), SHIP, previewOf(), 'ko');
  inOrder(screen.html, [
    '<b>승인을 거둔 이유</b>\nrepo: HEAD가 바뀜\n\n',
    '<b>AI가 멈췄을 때</b>\n테스트가 &lt;실패&gt;했다.\n계속할까요?\n❌ 실패 1개\n· unit (3 of 40)\n',
    '❔ 실행하지 못했거나 확인할 항목 1개\n· e2e (브라우저 없음)\n✅ 통과 1개\n\n',
    '고쳤다', '<b>확인한 것</b>\n테스트 1개 항목 통과, 0개 실패',
  ]);
  assert.equal(screen.canApprove, true);
  fits(screen);

  const done = drawPush(lapsedWith({ reason: null, tests: asked.tests }), SHIP, previewOf(), 'ko').html;
  inOrder(done, ['<b>앞 호출의 결과</b>\n❌ 실패 1개\n· unit (3 of 40)', '<b>확인한 것</b>']);
  assert.ok(!done.includes('승인을 거둔 이유'));
  assert.ok(!done.includes('AI가 멈췄을 때'));

  // Only while the hub's own taking back is the last word on this step.
  const run = lapsedWith(asked);
  run.decisions.push({ nodeId: 'ship', action: 'reject', reworkTo: 'build', at: 2, active: true, visit: 1 });
  for (const { html } of [drawPush(run, SHIP, previewOf(), 'ko'), drawPushConfirm(run, SHIP, previewOf(), 'ko')]) assert.ok(!html.includes('unit'), html);
});

test('the last tests of the push name their repository where there are several', () => {
  const asked = { reason: null, tests: [testOf('unit', 'pass', '', 'fe'), testOf('unit', 'not_run', '', 'be'), testOf('unit', 'fail', '', 'fe')] };
  const run = lapsedWith(asked, { repoIds: ['be', 'fe'] });
  const result = resultOf({ tests: [testOf('build', 'fail', '', 'be')] });
  const preview = previewOf({ result, repos: [repoOf({ repoId: 'be' }), repoOf({ repoId: 'fe' })] });
  inOrder(drawPush(run, SHIP, preview, 'ko').html, ['앞 호출의 결과', '실패 1개\n· fe: unit', '1개\n· be: unit', '통과 1개', '<b>확인한 것</b>\n❌ 실패 1개\n· be: build']);
  inOrder(drawPushConfirm(run, SHIP, preview, 'ko').html, ['앞 호출의 결과', '실패 1개\n· fe: unit', '1개\n· be: unit', '<b>테스트</b>\n❌ 실패 1개\n· be: build']);
});

test('what the AI had said last blocks the approval where it does not fit whole', () => {
  const cases = [
    { reason: '긴 이유 '.repeat(1500), tests: [testOf('unit', 'fail')] },
    { reason: null, tests: Array.from({ length: 400 }, (_, i) => testOf(`깨진 테스트 ${i}`, 'fail')) },
    { reason: null, tests: [testOf('unit', 'fail', '긴 설명 '.repeat(1500))] },
  ];
  for (const [i, asked] of cases.entries()) {
    const screen = drawPush(lapsedWith(asked), SHIP, previewOf(), 'ko');
    assert.deepEqual([screen.truncated, screen.canApprove, screen.blockReason], [true, false, ['truncated']], String(i));
    assert.ok(!actions(screen.keyboard).flat().includes('ok'));
    inOrder(screen.html, ['· 내용이 잘림', '❌ 실패', '…(줄임)']);
    fits(screen, String(i));
  }
});

test('the second look tells what failed or was not run in the push before', () => {
  const asked = { reason: '계속할까요?', tests: [testOf('lint', 'pass'), testOf('e2e', 'not_run'), testOf('unit', 'fail', '3 of 40')] };
  const screen = drawPushConfirm(lapsedWith(asked), SHIP, previewOf(), 'ko');
  inOrder(screen.html, ['<b>AI가 멈췄을 때</b>\n❌ 실패 1개\n· unit\n❔ 실행하지 못했거나 확인할 항목 1개\n· e2e']);
  assert.ok(!screen.html.includes('lint'));
  fits(screen);

  const many = { reason: null, tests: Array.from({ length: 300 }, (_, i) => testOf(`아주 긴 테스트 이름 ${i}`.repeat(3), 'fail')) };
  const counted = drawPushConfirm(lapsedWith(many), SHIP, previewOf(), 'ko');
  assert.ok(counted.html.includes('<b>앞 호출의 결과</b>\n❌ 실패 300개'), counted.html);
  assert.ok(!counted.html.includes('아주 긴'));
  fits(counted);

  const passed = drawPushConfirm(lapsedWith({ reason: null, tests: [testOf('lint', 'pass')] }), SHIP, previewOf(), 'ko');
  assert.ok(!passed.html.includes('앞 호출의 결과'));
});

test('a changed remote address is warned about at the top, without the address', () => {
  const run = runOf({ repoIds: ['be', 'fe'] });
  const preview = previewOf({ repos: [repoOf({ repoId: 'be' }), repoOf({ repoId: 'fe' })] });
  for (const screen of [drawPush(run, SHIP, preview, 'ko', { moved: ['be', 'fe'] }), drawPushConfirm(run, SHIP, preview, 'ko', { moved: ['be', 'fe'] })]) {
    assert.ok(screen.html.split('\n\n')[1].startsWith('⚠️ 원격 주소가 바뀐 저장소: be, fe'), screen.html);
  }
});

test('a long push target is shown whole, or blocks the approval', () => {
  const branch = `feature/${'long-name-'.repeat(15)}only-this-end`;
  const preview = previewOf({ repos: [repoOf({ target: { remote: 'origin', branch } })] });
  const screen = drawPush(runOf(), SHIP, preview, 'ko');
  assert.ok(screen.html.includes(`<b>repo → origin/${branch}</b>`), screen.html);
  assert.equal(screen.truncated, false);
  assert.equal(screen.canApprove, true);
  assert.ok(drawPushConfirm(runOf(), SHIP, preview, 'ko').html.includes(`repo → origin/${branch}: 커밋 1개`));

  const endless = previewOf({ repos: [repoOf({ target: { remote: 'origin', branch: 'a'.repeat(5000) } })] });
  const blocked = drawPush(runOf(), SHIP, endless, 'ko');
  assert.equal(blocked.truncated, true);
  assert.equal(blocked.canApprove, false);
  assert.deepEqual(blocked.blockReason, ['truncated']);
  assert.ok(!actions(blocked.keyboard).flat().includes('ok'));
  // The title is shortened too, so that it does not take everything after it along.
  inOrder(blocked.html, ['repo → origin/aaa', '커밋 1개', '테스트 1개 항목 통과', '…(줄임)']);
  fits(blocked);
});

test('a long list of repositories is shown whole, or blocks the approval', () => {
  const repoIds = Array.from({ length: 20 }, (_, i) => `sample-repository-${i + 10}`);
  const all = repoIds.join(', ');
  assert.ok(all.length > 300);
  const run = runOf({ repoIds });
  const repos = repoIds.map((repoId) => repoOf({ repoId }));
  const result = resultOf({}, { push: repoIds.map((repoId) => ({ repoId, status: 'not_pushed', head: 'other', remote: null })), merges: [] });

  const older = drawPush(run, SHIP, previewOf({ repos, result }), 'ko');
  assert.ok(older.html.includes(`HEAD가 바뀐 저장소: ${all}. `), older.html);
  assert.equal(older.canApprove, true);
  assert.ok(drawPushConfirm(run, SHIP, previewOf({ repos, result }), 'ko').html.includes(`HEAD가 바뀐 저장소: ${all}. `));

  const moved = drawPush(run, SHIP, previewOf({ repos }), 'ko', { moved: repoIds });
  assert.ok(moved.html.includes('원격 주소가 바뀐 저장소: sample-repository-10, '));
  assert.ok(!moved.html.split('\n\n')[1].includes(repoIds.at(-1)!));
  assert.equal(moved.truncated, true);
  assert.equal(moved.canApprove, false);
  assert.deepEqual(moved.blockReason, ['truncated']);
  assert.deepEqual(actions(moved.keyboard), [['fix', 'reread'], ['retest'], ['more']]);
  fits(moved);

  const few = drawPush(run, SHIP, previewOf({ repos }), 'ko', { moved: repoIds.slice(0, 5) });
  assert.equal(few.canApprove, true);
});

test('the second look repeats the targets and what speaks against', () => {
  const result = resultOf({ tests: [{ repoId: 'repo', name: '깨진 것', result: 'fail', note: '긴 설명' }] });
  const screen = drawPushConfirm(runOf(), SHIP, previewOf({ result, repos: [repoOf({ before: [{ hash: 'b'.repeat(40), subject: '전' }] })] }), 'ko');
  inOrder(screen.html, [PUSH_HEAD, '정말 반영(푸시)을 승인할까요?', 'repo → origin/main: 커밋 2개', '시작 전부터 푸시하지 않은 커밋 1개', '❌ 실패 1개\n· 깨진 것']);
  assert.ok(!screen.html.includes('긴 설명'));
  assert.ok(!screen.html.includes('버튼 추가'));
  assert.deepEqual(labels(screen.keyboard), [['✅ 반영 승인 확정', '◀ 돌아가기']]);
  assert.deepEqual(actions(screen.keyboard), [['c_ok', 'back']]);
  fits(screen);
});

test('the second look counts the tests when their names do not fit', () => {
  const tests = Array.from({ length: 300 }, (_, i) => ({ repoId: 'repo', name: `아주 긴 테스트 이름 ${i}`.repeat(3), result: 'fail' as const, note: '' }));
  const screen = drawPushConfirm(runOf(), SHIP, previewOf({ result: resultOf({ tests }) }), 'ko');
  assert.ok(screen.html.includes('❌ 실패 300개'));
  assert.ok(!screen.html.includes('아주 긴'));
  fits(screen);
});

test('testing again is asked once more and names the step', () => {
  const screen = drawRetest(runOf(), SHIP, 'ko');
  assert.equal(screen.html, `${PUSH_HEAD}\n\n최신 main을 받아 다시 테스트할까요? (합치기·테스트 단계로 되돌아갑니다)`);
  assert.deepEqual(actions(screen.keyboard), [['c_retest', 'back']]);
});

test('the steps to go back to run up to the approval', () => {
  assert.deepEqual(reworkSteps(runOf(), 'ok'), [
    { id: 'talk', isDefault: false, again: ['talk', 'plan', 'check', 'ok'] },
    { id: 'plan', isDefault: true, again: ['plan', 'check', 'ok'] },
  ]);
  assert.deepEqual(reworkSteps(runOf(), 'ship').map(({ id }) => id), ['talk', 'plan', 'build', 'merge']);
  assert.deepEqual(reworkSteps(runOf(), 'nowhere'), []);
});

test('a rejection picks its step, waits for the text and shows it once more', () => {
  const run = runOf();
  const pick = drawReworkPick(run, sheetOf(), 'ko');
  assert.deepEqual(labels(pick.keyboard), [['요구 정리'], ['계획 작성 (기본)'], ['◀ 돌아가기']]);
  assert.deepEqual(actions(pick.keyboard), [[{ step: 0 }], [{ step: 1 }], ['back']]);

  const input = drawReworkInput(run, sheetOf(), 'plan', 'ko');
  inOrder(input.html, ['되돌릴 단계: 계획 작성', '다시 실행할 단계: 계획 작성 → 계획 검토 → 계획 승인', '답장(Reply)']);
  assert.deepEqual(actions(input.keyboard), [['fix', 'back']]);
  const one = runOf({ nodes: NODES.slice(1) });
  assert.deepEqual(actions(drawReworkInput(one, sheetOf(), 'plan', 'ko').keyboard), [['back']]);

  const confirm = drawReworkConfirm(run, sheetOf(), { reworkTo: 'plan', comment: '<범위>를 좁혀 주세요' }, 'ko');
  inOrder(confirm.html, ['되돌릴 단계: 계획 작성', '적은 글', '&lt;범위&gt;를 좁혀 주세요']);
  assert.ok(!confirm.html.includes('앞부분만') && !confirm.html.includes('사진'));
  assert.deepEqual(actions(confirm.keyboard), [['c_fix', 'again'], ['cancel']]);

  const long = drawReworkConfirm(run, sheetOf(), { reworkTo: 'plan', comment: '🙂'.repeat(5000), photo: true }, 'ko');
  inOrder(long.html, ['🙂…', '글이 길어 앞부분만 보였습니다', '사진은 전달하지 않습니다']);
  fits(long);
});

test('the old message says whether the new one went out', () => {
  const failed = drawResendFailed(runOf(), SHIP, 'ko');
  assert.ok(failed.html.includes('새 내용을 보내지 못했습니다') && !failed.html.includes('다시 보냈습니다'));
  assert.deepEqual(actions(failed.keyboard), [['resend']]);
  assert.ok(drawResent(runOf(), SHIP, 'ko').endsWith('새 내용으로 다시 보냈습니다.'));
  assert.equal(drawResent(null, SHIP, 'ko'), APPROVAL_TEXT.resent[0]);
});

const ENDS: Array<[ApprovalEnd, string]> = [
  [{ state: 'approved', via: 'telegram' }, '✅ 텔레그램에서 승인함.'],
  [{ state: 'approved', via: 'dashboard' }, '✅ 대시보드에서 승인함.'],
  [{ state: 'rejected', via: 'telegram', reworkTo: 'plan' }, '↩️ 텔레그램에서 되돌림 → 계획 작성'],
  [{ state: 'rejected', via: 'dashboard', reworkTo: 'plan', unsent: true }, '↩️ 대시보드에서 되돌림 → 계획 작성\n텔레그램에서 쓰던 글은 보내지 않았습니다.'],
  [{ state: 'retested', via: 'telegram' }, '🔁 텔레그램에서 다시 테스트를 시킴.'],
  [{ state: 'retested', via: 'dashboard' }, '🔁 대시보드에서 다시 테스트를 시킴.'],
  [{ state: 'stopped' }, '실행이 중단되어 승인을 마쳤습니다.'],
  [{ state: 'failed', stopText: 'routine.failure' }, '진행하지 못했습니다: 실패해서 멈췄습니다'],
];

test('the end says what happened, also without the run', () => {
  for (const [end, status] of ENDS) {
    assert.equal(drawEnd(runOf(), sheetOf(), end, 'ko'), `<b>[내 작업 방식]</b>\nrepo · 계획 승인 · 계획 작성 v2\n\n${status}`);
    assert.ok(drawEnd(null, sheetOf(), end, 'ko'));
  }
  assert.equal(drawEnd(null, sheetOf(), ENDS[2][0], 'ko'), '↩️ 텔레그램에서 되돌림 → plan');
});

test('every screen fits with very long names', () => {
  const name = '<이름&🙂>\n'.repeat(300);
  const repoIds = Array.from({ length: 30 }, (_, i) => `${i}-${name}`);
  const nodes = NODES.map((one) => ({ ...one, label: name }));
  const tasks = [{ id: 'T1', title: name, body: '', done: '', repoId: repoIds[0] }];
  const run = runOf({ nodes, repoIds, defName: name, artifacts: [doc({ tasks }), reviewDoc('r1', 1, 110, 'reject', 2)] });
  const unfinished = { merging: true, files: [], fileCount: 0 };
  const repos = repoIds.map((repoId) => repoOf({ repoId, remote: null, targetId: null, unfinished, target: { remote: name, branch: name } }));
  const preview = previewOf({ repos });
  const options = { moved: repoIds, reason: name };
  for (const language of ['ko', 'en'] as const) {
    const screens = [
      drawDoc(run, sheetOf({ gen: 999999 }), name, START, language),
      drawDoc(run, sheetOf(), name, { at: 'full', page: 1 }, language),
      drawPush(run, SHIP, preview, language, options),
      drawPush(run, SHIP, null, language, options),
      drawPushConfirm(run, SHIP, preview, language, options),
      drawRetest(run, SHIP, language),
      drawReworkPick(run, SHIP, language),
      drawReworkInput(run, SHIP, 'build', language),
      drawReworkConfirm(run, SHIP, { reworkTo: 'build', comment: name, photo: true }, language),
      drawResendFailed(run, SHIP, language),
      { html: drawResent(run, SHIP, language), keyboard: [] },
      ...ENDS.map(([end]) => ({ html: drawEnd(run, SHIP, end, language), keyboard: [] })),
    ];
    for (const [i, screen] of screens.entries()) {
      fits(screen, `${language} ${i}`);
      assert.ok(!screen.html.includes('<이름'), `${language} ${i}`);
    }
  }
});

test('both languages take the same parameters', () => {
  const params = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
  for (const [key, [ko, en]] of Object.entries(APPROVAL_TEXT)) {
    assert.ok(ko && en, key);
    assert.deepEqual(params(ko), params(en), key);
  }
  assert.equal(approvalText('ko', 'checking'), '확인하는 중입니다');
  assert.equal(approvalText('en', 'off'), 'Routines are turned off');
});
