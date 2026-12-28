import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countProblems, findingsText, GUIDE_MARK, GUIDE_RULE, settleRulings } from '../src/flow/guide.js';
import { findingsText as fromSteps } from '../src/flow/steps.js';
import type { ReviewFinding, Ruling } from '../src/flow/types.js';

const found = (id: string) => ({ id, by: 'opus high', severity: 'minor' as const, title: id + ' 제목', detail: id + ' 내용' });
const ruled = (id: string, action: Ruling['action'], reason = id + ' 이유', over: Partial<Ruling> = {}): Ruling => ({ id, action, reason, ...over });

test('the way to fix goes only with a fix the conductor asked for', () => {
  const guideOf = (action: Ruling['action'], reason?: string) =>
    settleRulings([found('F1')], [ruled('F1', action, reason)], { F1: 'fix' }).fix[0].guide;
  assert.equal(settleRulings([found('F1')], [ruled('F1', 'fix')]).fix[0].guide, 'F1 이유');
  assert.deepEqual([guideOf('fix'), guideOf('keep'), guideOf('ask'), guideOf('ask', '')], ['F1 이유', undefined, undefined, undefined]);
  assert.equal(guideOf('fix', ' \n '), undefined);
  assert.equal(guideOf('fix', '\r\n첫 줄\r\n\r\n둘째 줄\n'), '첫 줄 둘째 줄');
});

test('a finding the person let be is named at the end of what stays, and a duplicate goes with its representative', () => {
  const all = [found('F1'), found('F2'), found('F3')];
  const { fix, items } = settleRulings(all, [ruled('F1', 'fix', '첫 줄\n둘째 줄'), ruled('F2', 'keep', '', { dupOf: 'F1' }), ruled('F3', 'fix')], { F1: 'fix', F2: 'keep', F3: 'keep' });
  assert.equal(fix[0].guide, '첫 줄 둘째 줄 지휘자가 함께 고치라고 한 F3(F3 제목)는 사용자가 두기로 했다.');
  assert.deepEqual(fix[0].same!.map(({ id }) => id), ['F2']);
  assert.deepEqual(items.filter((i) => i.action === 'fix').map((i) => i.finding), fix);
  // Picked against the recommendation, so the reason is not stored.
  assert.equal(items.find(({ finding }) => finding.id === 'F3')!.reason, undefined);
  const text = findingsText(fix);
  assert.equal(text.split('\n').length, 1);
  assert.ok(text.startsWith('- F1 [minor] F1 제목 — opus high: F1 내용' + GUIDE_MARK + '첫 줄 둘째 줄'));
  assert.ok(text.endsWith(' / 같은 문제를 적은 다른 지적: F2 [minor] F2 제목: F2 내용'));
  assert.equal(all[0].hasOwnProperty('guide'), false);
  assert.equal(all[0].hasOwnProperty('same'), false);
});

test('reports of one problem count once, by a duplicate or by the same one let be before', () => {
  const all = [found('F1'), found('F2'), found('F3'), found('F4'), found('F5')];
  const { items } = settleRulings(all, [
    ruled('F1', 'keep'), ruled('F2', 'keep', '', { dupOf: 'F1' }), ruled('F3', 'keep', '', { sameAs: 'K1' }), ruled('F4', 'keep', '', { sameAs: 'K1' }), ruled('F5', 'keep'),
  ]);
  assert.deepEqual([countProblems(items), countProblems([])], [3, 0]);
});

test('a person who agrees keeps the reason of the conductor', () => {
  const all = [found('F1'), found('F2'), found('F3'), found('F4')];
  const rulings = [ruled('F1', 'fix'), ruled('F2', 'keep'), ruled('F3', 'ask'), ruled('F4', 'keep', '')];
  const reasons = (picks?: Record<string, 'fix' | 'keep'>) =>
    settleRulings(all, rulings, picks).items.map(({ finding, action, reason }) => [finding.id, action, reason]);
  assert.deepEqual(reasons({ F1: 'fix', F2: 'keep', F3: 'keep', F4: 'keep' }), [
    ['F1', 'fix', 'F1 이유'], ['F2', 'keep', 'F2 이유'], ['F3', 'keep', undefined], ['F4', 'keep', undefined],
  ]);
  assert.deepEqual(reasons({ F1: 'keep', F2: 'fix', F3: 'fix', F4: 'fix' }), [
    ['F1', 'keep', undefined], ['F2', 'fix', undefined], ['F3', 'fix', undefined], ['F4', 'fix', undefined],
  ]);
  assert.deepEqual(reasons(), [['F1', 'fix', 'F1 이유'], ['F2', 'keep', 'F2 이유'], ['F4', 'keep', undefined]]);
  assert.deepEqual(settleRulings(all, rulings).fix.map(({ id }) => id), ['F1']);
});

test('a duplicate that is fixed by itself is not attached to another', () => {
  const all = [found('F1'), found('F2')];
  const rulings = [ruled('F1', 'fix'), ruled('F2', 'keep', '', { dupOf: 'F1' })];
  const both = settleRulings(all, rulings, { F1: 'fix', F2: 'fix' }).fix;
  assert.deepEqual(both.map(({ id, guide, same }) => [id, guide, same]), [['F1', 'F1 이유', undefined], ['F2', undefined, undefined]]);
  const alone = settleRulings(all, rulings, { F1: 'keep', F2: 'fix' }).fix;
  assert.deepEqual(alone, [found('F2')]);
});

test('every duplicate and every finding let be is told on the one line', () => {
  const second = { ...found('F2'), file: 'a.ts', title: '둘째\n제목', detail: '첫 줄\r\n둘째 줄' };
  const all = [found('F1'), second, found('F3'), found('F4'), found('F5')];
  const { fix } = settleRulings(all, [
    ruled('F1', 'fix'), ruled('F2', 'keep', '', { dupOf: 'F1' }), ruled('F3', 'keep', '', { dupOf: 'F1' }), ruled('F4', 'fix'), ruled('F5', 'fix'),
  ], { F1: 'fix', F2: 'keep', F3: 'keep', F4: 'keep', F5: 'keep' });
  assert.equal(fix[0].guide, 'F1 이유 지휘자가 함께 고치라고 한 F4(F4 제목), F5(F5 제목)는 사용자가 두기로 했다.');
  assert.equal(findingsText(fix), '- F1 [minor] F1 제목 — opus high: F1 내용' + GUIDE_MARK + fix[0].guide
    + ' / 같은 문제를 적은 다른 지적: F2 [minor] 둘째 제목 (a.ts): 첫 줄 둘째 줄; F3 [minor] F3 제목: F3 내용');
});

test('findings without a guide read as before', () => {
  const plain: ReviewFinding = { severity: 'important', title: '제목', detail: '내용', file: 'a.ts' };
  assert.equal(findingsText([plain, found('F1')]), '- [important] 제목 (a.ts): 내용\n- F1 [minor] F1 제목 — opus high: F1 내용');
  assert.equal(findingsText([]), '(지적 목록 없음)');
  assert.equal(fromSteps, findingsText);
  assert.ok(GUIDE_RULE.startsWith('고치는 방향이 적힌 지적은'));
});

test('repeats are counted as far as they stay kept', () => {
  const all = [found('F1'), found('F2'), found('F3')];
  const rulings = [
    ruled('F1', 'keep', '', { sameAs: 'K1' }), ruled('F2', 'keep', '', { dupOf: 'F1' }),
    ruled('F3', 'keep', '', { sameAs: 'K2', changed: '새 사실' }),
  ];
  assert.equal(settleRulings(all, rulings).repeats, 2);
  assert.equal(settleRulings(all, rulings, { F1: 'keep', F2: 'fix', F3: 'keep' }).repeats, 1);
  assert.deepEqual(settleRulings(all, rulings).items.map(({ finding: _finding, action: _action, ...rest }) => rest),
    [{ sameAs: 'K1' }, { dupOf: 'F1' }, { sameAs: 'K2', changed: '새 사실' }]);
});
