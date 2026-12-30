import assert from 'node:assert/strict';
import test from 'node:test';
import type { Choices } from '../src/flow/push-decisions.js';
import type { PushPreview } from '../src/flow/push-preview.js';
import type { FlowRun, JobDecision } from '../src/flow/types.js';
import { drawPush } from '../src/hub/approval-message.js';
import { drawMore, drawPick, drawPicked } from '../src/hub/push-choice-message.js';
import { visibleLength } from '../src/hub/telegram-doc.js';
import { NODES, SHIP, actions, doc, fits, inOrder, labels, previewOf, repoOf, resultOf, reviewDoc, runOf, type Over } from './helpers/approval-screens.js';

const decisionOf = (id: string, over: Partial<JobDecision> = {}): JobDecision =>
  ({ id, repoId: 'repo', title: `문제 ${id}`, impact: `${id}를 겪는 일`, recommend: 'fix', why: `${id}의 이유`, ...over });
const TWO = [
  decisionOf('D1', { title: '다른 <권한> 요청이 허용됨' }),
  decisionOf('D2', { recommend: 'keep', ruled: { by: '지휘자', reason: '드문 일', nodeId: 'check', keptId: 'K1' } }),
];
const TESTS = [
  { repoId: 'repo', name: '통과한 이름', result: 'pass' as const, note: '' },
  { repoId: 'repo', name: '깨진 이름', result: 'fail' as const, note: '' },
  { repoId: 'repo', name: '못 돌린 이름', result: 'not_run' as const, note: '' },
];

/** Waits before the push with this to decide. preview: what is there to push, with the result of the same step */
function deciding(decisions: JobDecision[], answer: Parameters<typeof resultOf>[0] = {}, over: Over = {}): { run: FlowRun; preview: PushPreview } {
  const result = resultOf({ decisions, ...answer });
  const run = runOf({ ...over, artifacts: [...(over.artifacts ?? [doc({})]), doc({ id: 'm1', nodeId: 'merge', kind: 'doc', createdAt: 200, job: result })] });
  return { run, preview: previewOf({ result }) };
}

const commitsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ hash: `${i}`.padStart(40, '0'), subject: `커밋 제목 *${i}* _끝_` }));
const KEEP: Choices = { D1: 'keep', D2: 'keep' };
const UNFINISHED = { merging: true, files: ['secret.txt'], fileCount: 1 };

test('the message has the decisions first and only counts the commits and the passed tests', () => {
  const { run, preview } = deciding(TWO, { tests: TESTS }, { decisions: [{ nodeId: 'ship', action: 'approval_lapsed', detail: 'repo: HEAD가 바뀜', at: 1, active: true }] });
  preview.repos = [repoOf({ unfinished: UNFINISHED, newUpstream: [{ hash: 'd'.repeat(40), subject: '남의 커밋' }] })];
  const screen = drawPush(run, SHIP, preview, 'ko');
  inOrder(screen.html, [
    '<b>[내 작업 방식] 반영하기 전에 정할 것 2건</b>', '⛔', '커밋하지 않은 변경이나 끝나지 않은 병합',
    '<b>1. 다른 &lt;권한&gt; 요청이 허용됨</b>\nD1를 겪는 일\n추천: 고친 뒤 반영. D1의 이유',
    '<b>2. 문제 D2</b>\nD2를 겪는 일\n추천: 그대로 반영. D2의 이유\n지휘자는 두기로 했음: 드문 일',
    '승인을 거둔 이유', '⚠️ repo의 원격에 새 커밋 1개', '<b>repo → origin/main</b>\n커밋 1개',
    '<b>확인한 것</b>\n❌ 실패 1개\n· 깨진 이름\n❔ 실행하지 못했거나 확인할 항목 1개\n· 못 돌린 이름\n테스트 1개 항목 통과, 1개 실패 · 충돌 없음 · 커밋 1개',
  ]);
  for (const hidden of ['버튼 추가', '남의 커밋', '통과한 이름', 'secret']) assert.ok(!screen.html.includes(hidden), hidden);
  fits(screen);
  const en = drawPush(run, SHIP, preview, 'en').html;
  inOrder(en, ['Decide before pushing: 2', 'Recommended: Fix, then push. D1의 이유', 'The conductor let it be: 드문 일']);
});

test('the findings of the final review that were let be are counted, and a review with findings left is a caution', () => {
  const nodes = NODES.flatMap((one) => (one.id === 'merge' ? [{ ...one, id: 'final', kind: 'review' as const, label: '최종 검토', job: undefined }, one] : [one]));
  const ruled = [{ action: 'keep', by: '지휘자', finding: { severity: 'minor', title: '남긴 지적', detail: '' } }];
  const { run, preview } = deciding(TWO, {}, { nodes, steps: { final: { ruled } } });
  assert.ok(drawPush(run, SHIP, preview, 'ko').html.includes('최종 검토에서 고치지 않기로 한 지적 1건'));
  run.steps.final.ruled = [];
  assert.ok(drawPush(run, SHIP, preview, 'ko').html.includes('최종 검토에서 고치지 않기로 한 지적 0건'));
  preview.result!.review = { verdict: 'left', findings: 3 };
  inOrder(drawPush(run, SHIP, preview, 'ko').html, ['<b>최신 main</b>\nrepo: 충돌 없음', '지적 3건 남긴 채 진행', '<b>repo → origin/main</b>']);
});

test('the buttons for each state', () => {
  const { run, preview } = deciding(TWO);
  const open = drawPush(run, SHIP, preview, 'ko');
  assert.deepEqual(actions(open.keyboard), [['go', 'pick'], ['more', 'fix'], ['retest']]);
  assert.deepEqual(labels(open.keyboard), [['✅ 추천대로 진행', '☑️ 하나씩 고르기'], ['📖 자세히 보기', '✏️ 고칠 점 적기'], ['🔁 최신 main 받아 다시 테스트']]);
  assert.equal(open.canApprove, true);
  const chosen = drawPush(run, SHIP, preview, 'ko', { choices: { D2: 'fix' } });
  assert.equal(chosen.keyboard[0][0].text, '✅ 고른 대로 진행');
  inOrder(chosen.html, ['문제 D2', '고른 것: 고친 뒤 반영']);
  // What was chosen for another document does not count.
  assert.equal(drawPush(run, SHIP, preview, 'ko', { choices: { D9: 'fix' } }).keyboard[0][0].text, '✅ 추천대로 진행');

  for (const blocked of [null, { ...preview, repos: [repoOf({ remote: null })] }]) {
    const screen = drawPush(run, SHIP, blocked, 'ko');
    assert.deepEqual(actions(screen.keyboard), [['go', 'pick'], ['more', 'fix'], ['retest'], ['reread']]);
    assert.equal(screen.canApprove, false);
    assert.ok(screen.html.includes('다른 &lt;권한&gt;'));
  }

  const none = deciding([]);
  assert.deepEqual(actions(drawPush(none.run, SHIP, none.preview, 'ko').keyboard), [['ok', 'fix'], ['retest'], ['more']]);
  assert.deepEqual(actions(drawPush(none.run, SHIP, null, 'ko').keyboard), [['fix', 'reread'], ['retest'], ['more']]);

  const long = deciding(Array.from({ length: 12 }, (_, i) => decisionOf(`D${i + 1}`, { impact: '긴 설명 '.repeat(100) })));
  const cut = drawPush(long.run, SHIP, long.preview, 'ko');
  assert.deepEqual(actions(cut.keyboard), [['pick'], ['more', 'fix'], ['retest'], ['reread']]);
  assert.deepEqual([cut.canApprove, cut.truncated, cut.blockReason], [false, true, ['truncated']]);
  fits(cut);
});

test('what was chosen does not change whether the push can be approved', () => {
  const states = new Set<string>();
  for (let n = 300; n < 420; n++) {
    const items = Array.from({ length: 8 }, (_, i) => decisionOf(`D${i + 1}`, { impact: '가'.repeat(n) }));
    const { run, preview } = deciding(items);
    const all = Object.fromEntries(items.map(({ id }) => [id, 'keep' as const]));
    const [before, after] = [undefined, all].map((choices) => drawPush(run, SHIP, preview, 'ko', { choices, reason: '이유 '.repeat(200) }));
    assert.deepEqual([after.canApprove, after.blockReason], [before.canApprove, before.blockReason], String(n));
    assert.equal(actions(before.keyboard).flat().includes('go'), actions(after.keyboard).flat().includes('go'));
    for (const screen of [before, after]) fits(screen, String(n));
    states.add(`${before.canApprove} ${actions(before.keyboard).flat().includes('go')}`);
  }
  // From all of it shown to too much for the decisions alone.
  assert.ok(states.has('true true') && states.has('false false'), [...states].join());
});

test('many commits do not block the approval', () => {
  const { run, preview } = deciding(TWO);
  preview.repos = [repoOf({ commits: commitsOf(200) })];
  const screen = drawPush(run, SHIP, preview, 'ko');
  assert.equal(screen.canApprove, true);
  assert.ok(screen.html.includes('커밋 200개') && !screen.html.includes('커밋 제목'));

  let all = '';
  for (let page = 0, more = true; more; page++) {
    const shown = drawMore(run, SHIP, preview, page, 'ko');
    fits(shown, `page ${page}`);
    assert.deepEqual(actions(shown.keyboard).at(-1), ['back']);
    all += `${shown.html}\n`;
    more = actions(shown.keyboard)[0].some((action) => typeof action === 'object' && 'page' in action && action.page === page + 1);
  }
  for (const { hash, subject } of preview.repos[0].commits) assert.ok(all.includes(`· ${hash.slice(0, 8)} ${subject}\n`), subject);
  assert.equal(drawMore(run, SHIP, preview, 999, 'ko').html, drawMore(run, SHIP, preview, 2, 'ko').html);
});

test('the details have the records, and without a preview what is known of them', () => {
  const documents = [{ title: '작업 문서', path: 'C:/Users/someone/vault/task.md' }, { title: ' ', path: 'C:\\secret\\notes.md' }];
  const { run, preview } = deciding(TWO, { tests: TESTS, documents }, { artifacts: [doc({}), reviewDoc('r1', 1, 110, 'pass', 2)] });
  preview.repos = [repoOf({
    before: [{ hash: 'b'.repeat(40), subject: '시작 전 커밋' }], revived: [{ hash: 'c'.repeat(40), subject: '사라졌던 커밋' }], newUpstream: [{ hash: 'd'.repeat(40), subject: '남의 커밋' }],
  })];
  const { html } = drawMore(run, SHIP, preview, 0, 'ko');
  const known = ['<b>검토</b>\n· 계획 검토 1회차 통과 · 지적 2건'];
  const rest = ['<b>최신 main</b>\nrepo: 충돌 없음', '<b>테스트</b>\n❌ 실패 1개\n· 깨진 이름', '· 못 돌린 이름', '✅ 통과 1개\n· 통과한 이름', '<b>문서</b>\n· 작업 문서 (task.md)\n· notes.md'];
  inOrder(html, [
    ...known, '<b>repo → origin/main</b>\n커밋 3개\n· 12345678 버튼 추가', '시작 전부터 푸시하지 않은 커밋:\n· bbbbbbbb 시작 전 커밋',
    '원격에서 사라졌던 커밋:\n· cccccccc 사라졌던 커밋', '원격의 새 커밋:\n· dddddddd 남의 커밋', ...rest,
  ]);
  const unread = drawMore(run, SHIP, null, 0, 'ko');
  inOrder(unread.html, ['\n\n푸시할 내용을 읽지 못했습니다', ...known, ...rest]);
  for (const shown of [html, unread.html]) for (const hidden of ['someone', 'secret']) assert.ok(!shown.includes(hidden));
});

test('one decision a page, whole, with the recommendation marked', () => {
  const impact = `${'긴 설명입니다 '.repeat(300)}끝까지 보임`;
  const { run } = deciding([TWO[0], decisionOf('D2', { ...TWO[1], impact }), decisionOf('D3')]);
  const first = drawPick(run, SHIP, { index: 0, choices: {} }, 'ko');
  inOrder(first.html, ['반영하기 전에 정할 것 3건', '<b>1/3. 다른 &lt;권한&gt; 요청이 허용됨</b>', 'D1를 겪는 일', '추천: 고친 뒤 반영. D1의 이유']);
  assert.ok(!first.html.includes('문제 D2'));
  assert.deepEqual(labels(first.keyboard), [['고친 뒤 반영 (추천)', '그대로 반영'], ['1/3'], ['승인 화면으로']]);
  assert.deepEqual(actions(first.keyboard), [[{ choose: 0, as: 'fix' }, { choose: 0, as: 'keep' }], ['nop'], ['back']]);

  const second = drawPick(run, SHIP, { index: 1, choices: { D1: 'fix', D2: 'fix' } }, 'ko');
  inOrder(second.html, ['끝까지 보임', '추천: 그대로 반영. D2의 이유', '지휘자는 두기로 했음: 드문 일']);
  assert.deepEqual(labels(second.keyboard), [['● 고친 뒤 반영', '그대로 반영 (추천)'], ['◀ 이전', '2/3', '다음 ▶'], ['승인 화면으로']]);
  assert.deepEqual(actions(second.keyboard)[1], [{ decision: 0 }, 'nop', { decision: 2 }]);
  for (const screen of [first, second]) fits(screen);

  const several = deciding([decisionOf('D1', { repoId: 'fe' })], {}, { repoIds: ['be', 'fe'] });
  assert.ok(drawPick(several.run, SHIP, { index: 0, choices: {} }, 'ko').html.includes('<b>1/1. fe: 문제 D1</b>'));
});

test('the last page sums up the choices', () => {
  const { run, preview } = deciding(TWO, { tests: TESTS });
  const fix = drawPicked(run, SHIP, null, { D1: 'fix', D2: 'keep' }, 'ko');
  inOrder(fix.html, [
    '1건 고치고 다시 확인할까요?', '되돌릴 단계: 구현', '다시 실행할 단계: 구현 → 합치기·테스트 → 반영 승인', '고칠 문제 1건', '· 다른 &lt;권한&gt; 요청이 허용됨', '그대로 두는 문제 1건', '· 문제 D2',
  ]);
  assert.deepEqual(labels(fix.keyboard), [['✅ 1건 고치고 다시 확인', '◀ 돌아가기']]);
  assert.deepEqual(actions(fix.keyboard), [['c_pick', 'back']]);

  const keep = drawPicked(run, SHIP, preview, KEEP, 'ko', { reason: '저장 실패' });
  inOrder(keep.html, ['반영(푸시) 승인을 기다립니다', '정말 반영(푸시)을 승인할까요?', '그대로 두는 문제 2건\n· 다른 &lt;권한&gt; 요청이 허용됨\n· 문제 D2', 'repo → origin/main: 커밋 1개', '❌ 실패 1개', '저장 실패']);
  assert.deepEqual(actions(keep.keyboard), [['c_ok', 'back']]);

  const blocked = drawPicked(run, SHIP, { ...preview, repos: [repoOf({ unfinished: UNFINISHED })] }, KEEP, 'ko');
  inOrder(blocked.html, ['⛔', '끝나지 않은 병합이 있는 저장소: repo', '그대로 두는 문제 2건']);
  assert.deepEqual(actions(blocked.keyboard), [['reread', 'back']]);
  assert.ok(!blocked.html.includes('정말'));
  const unread = drawPicked(run, SHIP, null, KEEP, 'ko');
  assert.ok(unread.html.includes('푸시할 내용을 읽지 못했습니다'));
  assert.deepEqual(actions(unread.keyboard), [['reread', 'back']]);
  for (const screen of [fix, keep, blocked, unread]) fits(screen);
});

test('decisions that never fit are not read again, but approved in the dashboard', () => {
  const pageOf = (decisions: JobDecision[], repo: Parameters<typeof repoOf>[0] = {}, answer = {}) => {
    const { run, preview } = deciding(decisions, answer);
    const all: Choices = Object.fromEntries(decisions.map(({ id }) => [id, 'keep']));
    const shown = { ...preview, repos: [repoOf(repo)] };
    return { first: drawPush(run, SHIP, shown, 'ko', { choices: all }), last: drawPicked(run, SHIP, shown, all, 'ko'), en: drawPicked(run, SHIP, shown, all, 'en') };
  };
  const long = Array.from({ length: 12 }, (_, i) => decisionOf(`D${i + 1}`, { impact: '긴 설명 '.repeat(100) }));
  for (const repo of [{}, { unfinished: UNFINISHED }, { remote: null }]) {
    const { last, en } = pageOf(long, repo);
    assert.deepEqual(actions(last.keyboard), [['back']]);
    inOrder(last.html, ['내용이 잘림', '정할 것이 메시지 하나에 다 들어가지 않습니다. 대시보드에서 승인하세요.', '그대로 두는 문제 12건']);
    assert.ok(en.html.includes('Approve it in the dashboard.'));
    fits(last);
  }
  // Something else is too long, or the decisions fit once the remote can be read: another look can change that.
  const other = pageOf(TWO, {}, { unchecked: [{ repoId: 'repo', item: '확인', how: '가'.repeat(5000) }] });
  assert.deepEqual([other.first.blockReason, actions(other.last.keyboard)], [['truncated'], [['reread', 'back']]]);
  let edges = 0;
  for (let n = 300; n < 420; n++) {
    const items = Array.from({ length: 8 }, (_, i) => decisionOf(`D${i + 1}`, { impact: '가'.repeat(n) }));
    const [open, blocked] = [pageOf(items), pageOf(items, { remote: null, targetId: null })];
    const goes = (screen: typeof open.first) => actions(screen.keyboard).flat().includes('go');
    if (!goes(open.first) || goes(blocked.first)) continue;
    edges++;
    assert.deepEqual(actions(blocked.last.keyboard), [['reread', 'back']], String(n));
  }
  assert.ok(edges > 0);
});

test('an emoji is never cut in two', () => {
  const family = '👨‍👩‍👧';
  for (let shift = 0; shift < family.length; shift++) {
    const long = `${'a'.repeat(shift)}${family.repeat(1200)}`;
    const items = Array.from({ length: 3 }, (_, i) => decisionOf(`D${i + 1}`, { title: long, impact: long, why: long, ruled: { by: '사람', reason: long, nodeId: 'check', keptId: 'K1' } }));
    const { run, preview } = deciding(items, { tests: [{ repoId: 'repo', name: long, result: 'pass', note: '' }] });
    preview.repos = [repoOf({ commits: [{ hash: 'a'.repeat(40), subject: long }] })];
    const all = { D1: 'fix', D2: 'fix', D3: 'keep' } as const;
    const screens = [
      drawPush(run, SHIP, preview, 'ko'), drawPick(run, SHIP, { index: 1, choices: all }, 'ko'), drawPicked(run, SHIP, preview, all, 'ko'),
      drawPicked(run, SHIP, preview, { D1: 'keep', D2: 'keep', D3: 'keep' }, 'ko'), drawMore(run, SHIP, preview, 0, 'ko'), drawMore(run, SHIP, preview, 1, 'ko'),
    ];
    for (const [i, screen] of screens.entries()) {
      fits(screen, `${shift} ${i}`);
      assert.doesNotMatch(screen.html.replaceAll(family, ''), /[👨👩👧\u200d]/u, `${shift} ${i}`);
    }
    // A decision too long for one message says that it is cut.
    assert.ok(screens[1].html.includes('전체는 대시보드에서 확인하세요'));
    assert.ok(visibleLength(screens[1].html) > 3000);
  }
});
