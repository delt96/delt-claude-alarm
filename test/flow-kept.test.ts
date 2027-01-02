import assert from 'node:assert/strict';
import test from 'node:test';
import {
  earlierSection, formatRounds, isRepeat, isUnjudged, judgeSection, keptAs, keptGroups, keptLines, leftOf, markRepeats, numberRuled,
  repeatCount, roundOf, saveRulings, type RuledItem,
} from '../src/flow/kept.js';
import type { FlowRun, RuledFinding, Ruling, StepState } from '../src/flow/types.js';
import { emptyStep } from './helpers/flow-engine-fixture.js';

const f = (title: string, id?: string) => ({ severity: 'minor' as const, title, detail: '내용', ...(id && { id }) });
const r = (id: string, over: Partial<Ruling> = {}): Ruling => ({ id, action: 'ask', reason: '', ...over });
const keep = (title: string, id: string, over: Partial<RuledItem> = {}): RuledItem => ({ finding: f(title, id), action: 'keep', ...over });
const fix = (title: string, id: string, over: Partial<RuledItem> = {}): RuledItem => ({ finding: f(title, id), action: 'fix', ...over });
const titles = (list: RuledFinding[] | undefined) => list?.map(({ id, finding, action }) => [id, finding.title, action]);

function keptOne(title = '느린 조회'): StepState {
  const step = emptyStep('review');
  saveRulings(step, { round: 1, by: '지휘자', items: [keep(title, 'F1', { reason: '범위 밖' })] });
  return step;
}

test('a kept finding gets a number, and a repeat only adds its round', () => {
  const s = emptyStep('review');
  saveRulings(s, { round: 1, by: '지휘자', items: [{ finding: f('느린 조회', 'F1'), action: 'keep', reason: '범위 밖' }] });
  assert.deepEqual(s.ruled, [{ id: 'K1', finding: f('느린 조회'), action: 'keep', reason: '범위 밖', by: '지휘자', rounds: [1] }]);
  for (let i = 0; i < 2; i++) saveRulings(s, { round: 2, by: '사람', items: [{ finding: f('조회가 느림', 'F3'), action: 'keep', sameAs: 'K1' }] });
  assert.deepEqual([s.ruled!.length, s.ruled![0].rounds, s.ruled![0].by], [1, [1, 2], '지휘자']);
  assert.deepEqual([s.ruled![0].finding.title, s.ruled![0].reason, s.ruled![0].at], ['느린 조회', '범위 밖', undefined]);
  saveRulings(s, { round: 3, by: '사람', items: [
    { finding: f('대표', 'F1'), action: 'keep' }, { finding: f('묶인 것', 'F2'), action: 'fix', dupOf: 'F1', sameAs: 'K1' }] });
  assert.deepEqual(s.ruled!.map((x) => [x.finding.title, x.action]), [['묶인 것', 'fix']]);
  saveRulings(s, { round: 4, by: '지휘자', items: [{ finding: f('새것', 'F1'), action: 'keep' }] });
  assert.equal(s.ruled![0].id, 'K2');
  assert.equal(s.ruled!.length, 1);
});

test('repeats are marked by the number the conductor names', () => {
  const known = new Set(['K1']);
  assert.deepEqual(markRepeats([r('F1', { sameAs: 'K1' }), r('F2', { action: 'keep', dupOf: 'F1' })], known).map(({ action }) => action), ['keep', 'keep']);
  assert.deepEqual(markRepeats([r('F1', { sameAs: 'K9', changed: '새 사실' })], known), [r('F1')]);
  assert.deepEqual(markRepeats([r('F1', { sameAs: 'K1' }), r('F2', { dupOf: 'F1', changed: '새 사실' })], known)[1], r('F2', { sameAs: 'K1', changed: '새 사실' }));
  assert.deepEqual(markRepeats([r('F1', { sameAs: ' k1 ', changed: ' \u3000\u200B ' })], known), [r('F1', { action: 'keep', sameAs: 'K1' })]);
  assert.deepEqual(markRepeats([r('F1', { action: 'fix', sameAs: 'K1', changed: ' 새 사실 ' })], known), [r('F1', { action: 'fix', sameAs: 'K1', changed: '새 사실' })]);
  assert.deepEqual(markRepeats([r('F1', { sameAs: '' , changed: '' }), r('F2', { action: 'keep', dupOf: 'F1', sameAs: 'K1' })], known),
    [r('F1'), r('F2', { action: 'keep', dupOf: 'F1', sameAs: 'K1' })]);
});

test('a repeat is told by its representative and counted as far as it stays kept', () => {
  const rulings = [
    r('F1', { action: 'keep', sameAs: 'K1' }), r('F2', { action: 'keep', dupOf: 'F1' }),
    r('F3', { sameAs: 'K2', changed: '새 사실' }), r('F4', { action: 'keep', dupOf: 'F5', sameAs: 'K1' }), r('F5'),
  ];
  assert.deepEqual(rulings.map(({ id }) => isRepeat(rulings, id)), [true, true, false, false, false]);
  assert.equal(repeatCount(rulings), 2);
  assert.equal(repeatCount(rulings, { F1: 'fix', F2: 'keep' }), 1);
  assert.equal(isUnjudged(rulings), false);
  assert.equal(isUnjudged([r('F1'), r('F2', { reason: ' ' })]), true);
  assert.equal(isUnjudged([r('F1', { reason: '무엇으로 할지' })]), false);
  assert.equal(isUnjudged([]), false);
  const late = r('F2', { action: 'keep', reason: '첫 검토 뒤에 찾은 것', unasked: true });
  assert.deepEqual([[r('F1'), late], [r('F1', { reason: '무엇으로 할지' }), late], [late]].map(isUnjudged), [true, false, false]);
});

test('a K entry that one finding repeats and another fixes is dropped', () => {
  for (const items of [
    [keep('또 느림', 'F1', { sameAs: 'K1' }), fix('여전히 느림', 'F2', { sameAs: 'K1' })],
    [fix('여전히 느림', 'F2', { sameAs: 'K1' }), keep('또 느림', 'F1', { sameAs: 'K1', changed: '새 사실' })],
  ]) {
    const s = keptOne();
    saveRulings(s, { round: 2, by: '사람', items });
    assert.deepEqual(titles(s.ruled), [[undefined, '여전히 느림', 'fix']]);
  }
});

test('kept again with a new fact changes the text and the reason of the same entry', () => {
  const s = keptOne();
  saveRulings(s, { round: 3, by: '사람', items: [keep('더 느려짐', 'F2', { sameAs: 'K1', changed: '새 사실', reason: '다음에' })] });
  assert.deepEqual(s.ruled, [{ id: 'K1', finding: f('더 느려짐'), action: 'keep', reason: '다음에', by: '사람', rounds: [1, 3], at: 3 }]);
  saveRulings(s, { round: 4, by: '지휘자', items: [keep('더 느려짐', 'F1', { sameAs: 'K1' })] });
  assert.deepEqual([s.ruled![0].rounds, s.ruled![0].at, s.ruled![0].reason], [[1, 3, 4], 3, '다음에']);
});

test('a duplicate follows its representative even when it names a K itself', () => {
  const s = keptOne();
  saveRulings(s, { round: 2, by: '지휘자', items: [keep('새 문제', 'F1'), keep('느린 조회 다시', 'F2', { dupOf: 'F1', sameAs: 'K1' })] });
  assert.deepEqual(titles(s.ruled), [['K1', '느린 조회', 'keep'], ['K2', '새 문제', 'keep']]);
  assert.deepEqual(s.ruled![0].rounds, [1]);
});

test('a kept finding that comes back word for word and is to be fixed leaves only the fix', () => {
  const left = emptyStep('review');
  saveRulings(left, { round: 1, by: '사람', items: [keep('잠금 없음', 'F1')] });
  saveRulings(left, { round: 2, by: '사람', items: [fix('잠금 없음', 'F1')] });
  assert.deepEqual(titles(left.ruled), [[undefined, '잠금 없음', 'fix']]);

  const grouped = keptOne('잠금 없음');
  saveRulings(grouped, { round: 2, by: '지휘자', items: [fix('다른 글', 'F1'), keep('잠금 없음', 'F2', { dupOf: 'F1' })] });
  assert.deepEqual(titles(grouped.ruled), [[undefined, '다른 글', 'fix']]);
});

test('the same text kept again stays one entry under the latest ruling', () => {
  const s = keptOne();
  saveRulings(s, { round: 2, by: '사람', items: [keep('느린 조회', 'F4')] });
  assert.deepEqual(s.ruled, [{ id: 'K1', finding: f('느린 조회'), action: 'keep', by: '사람', rounds: [1, 2], at: 2 }]);
  assert.equal(s.keptSeq, 1);
});

test('what is stored carries no id of its round, and only a fix keeps guide and duplicates', () => {
  const s = emptyStep('review');
  const extra = { by: 'opus high', guide: '이렇게', same: [{ ...f('또', 'F3'), by: 'gpt' }] };
  saveRulings(s, { round: 1, by: '지휘자', items: [
    { finding: { ...f('고칠 것', 'F1'), ...extra }, action: 'fix', reason: '이렇게' },
    { finding: { ...f('둘 것', 'F2'), ...extra }, action: 'keep' },
  ] });
  assert.deepEqual(s.ruled, [
    { id: 'K1', finding: f('둘 것'), action: 'keep', by: '지휘자', rounds: [1] },
    { finding: { ...f('고칠 것'), guide: '이렇게', same: [f('또')] }, action: 'fix', by: '지휘자' },
  ]);
});

test('the kind of a finding is stored with it, and its K number is found by the same words', () => {
  const s = emptyStep('review');
  const late = { ...f('늦은 것', 'F1'), why: 'other' as const };
  saveRulings(s, { round: 2, by: '지휘자', items: [{ finding: late, action: 'keep' }] });
  assert.equal(s.ruled![0].finding.why, 'other');
  assert.deepEqual([keptAs(s, f('늦은 것', 'F7')), keptAs(s, f('다른 것')), keptAs(s, late, 'T1')], ['K1', undefined, undefined]);
});

test('findings without an id are saved one by one', () => {
  const s = emptyStep('review');
  saveRulings(s, { round: 1, by: '검토자', items: [{ finding: f('하나'), action: 'fix' }, { finding: f('둘'), action: 'keep' }] });
  assert.deepEqual(titles(s.ruled), [['K1', '둘', 'keep'], [undefined, '하나', 'fix']]);
});

test('entries saved without a number get one, and no rounds even when they repeat', () => {
  const s = emptyStep('review', { ruled: [
    { finding: f('예전 고침'), action: 'fix', by: '지휘자' }, { finding: f('예전 것'), action: 'keep', by: '사람' },
  ] });
  assert.deepEqual(titles(numberRuled(s)), [['K1', '예전 것', 'keep']]);
  assert.equal(s.keptSeq, 1);
  saveRulings(s, { round: 2, by: '지휘자', items: [keep('다시 나옴', 'F1', { sameAs: 'K1' })] });
  assert.deepEqual(s.ruled, [{ id: 'K1', finding: f('예전 것'), action: 'keep', by: '사람' }]);
});

test('what one task keeps is not told to another task or to the step', () => {
  const s = emptyStep('implement');
  saveRulings(s, { round: 1, by: '지휘자', taskId: 'T1', items: [keep('작업의 것', 'F1')] });
  assert.equal(s.ruled, undefined);
  assert.deepEqual(titles(s.taskRuled!.T1), [['K1', '작업의 것', 'keep']]);
  assert.match(earlierSection(s, 'task', 'T1'), /작업의 것/);
  assert.match(judgeSection(s, 'T1'), /K1 \[minor\] 작업의 것/);
  for (const text of [earlierSection(s, 'task', 'T2'), judgeSection(s, 'T2'), earlierSection(s, 'changes'), judgeSection(s)]) assert.equal(text, '');
});

test('saving for the step clears the rejections, saving for a task does not', () => {
  const s = emptyStep('implement', { rejects: ['잠금을 넣을 것'] });
  saveRulings(s, { round: 1, by: '지휘자', taskId: 'T1', items: [] });
  assert.deepEqual(s.rejects, ['잠금을 넣을 것']);
  assert.equal(s.taskRuled, undefined);
  saveRulings(s, { round: 1, by: '지휘자', items: [] });
  assert.equal(s.rejects, undefined);
  assert.equal(s.ruled, undefined);
});

test('the sections say what was fixed and what was let be', () => {
  const s = emptyStep('review', { rejects: ['잠금을 넣을 것'] });
  s.ruled = [
    { id: 'K1', finding: { ...f('둔 것'), file: 'a.ts' }, action: 'keep', reason: '범위\n밖', by: '사람', rounds: [1, 2] },
    { finding: { ...f('고칠 것'), guide: '잠근다', same: [{ severity: 'important', title: '같은 것', detail: '덮어씀', file: 'b.ts' }] }, action: 'fix', by: '지휘자' },
  ];
  assert.equal(earlierSection(s, 'changes'), [
    '# 앞선 검토\n이 변경은 아래 지적을 받고 고친 것이다. 전체 변경을 다시 검토한다.',
    '## 고치기로 한 지적\n고쳐졌는지, 고치는 방향이 적혀 있으면 그대로 했는지 먼저 확인한다. 방향이 잘못됐다고 보면 이유를 적는다.\n- [minor] 고칠 것: 내용 (고치는 방향: 잠근다) (같은 문제를 적은 다른 지적: [important] 같은 것 (b.ts): 덮어씀)',
    '## 그대로 두기로 한 지적\n새로 확인한 사실이 없으면 다시 적지 않는다. 실행하거나 확인하지 못했다는 지적도 마찬가지다.\n- [minor] 둔 것 (a.ts): 내용 (이유: 범위 밖)',
    '# 사람이 반려하며 쓴 의견\n이 의견이 고치라고 한 문제가 고쳐졌는지 확인한다.\n잠금을 넣을 것',
  ].join('\n\n'));
  assert.match(earlierSection(s, 'document'), /^# 앞선 검토\n이 문서는 아래 지적을 받고 고친 것이다\. 문서 전체를 다시 검토한다\./);
  assert.match(earlierSection(s, 'task'), /이 작업은 아래 지적을 받고 고친 것이다\. 작업의 변경 전체를 다시 검토한다\./);
  assert.equal(judgeSection(s), [
    '# 이미 두기로 한 지적\n- K1 [minor] 둔 것 (a.ts): 내용 / 이유: 범위 밖 / 1회차에 사람이 둠',
    '# 지난번에 고치기로 한 지적\n- [minor] 고칠 것: 내용',
    [
      '# 이미 둔 지적과 같은 문제인지 가리는 기준',
      '- 고칠 곳과 까닭이 같으면 제목이나 심각도가 달라도 같은 문제다. sameAs에 그 K 번호를 적는다.',
      '- 실행하거나 확인하지 못했다는 지적은 확인하지 못한 대상이 같으면 같은 문제다.',
      '- 지난번에 고치기로 한 지적이 다시 나왔으면 sameAs를 비우고 새로 판정한다. 두 목록에 모두 맞는 문제도 그렇게 한다.',
      '- 같은 문제라도 그때의 판단을 바꿀 만한 사실이 새로 나왔으면 changed에 적는다.',
      '- 확실하지 않으면 sameAs를 비운다.',
      '- 이유에 나오는 F 번호는 그 회차의 번호다.',
    ].join('\n'),
    '# 사람이 반려하며 쓴 의견\n잠금을 넣을 것\n이 의견이 고치라고 한 문제는 sameAs를 비운다.',
  ].join('\n\n'));
});

test('what was left is kept apart from what was let be', () => {
  const s = emptyStep('review');
  saveRulings(s, { round: 1, by: '지휘자', items: [keep('둔 것', 'F1', { reason: '범위 밖' }), keep('남은 것', 'F2', { reason: '잠근다', left: true }), keep('겹친 것', 'F3', { dupOf: 'F2' })] });
  assert.deepEqual(titles(leftOf(s)), [['K2', '남은 것', 'keep']]);
  assert.deepEqual(leftOf(undefined), []);
  assert.match(earlierSection(s, 'changes'), /## 그대로 두기로 한 지적\n[^\n]*\n- \[minor\] 둔 것: 내용 \(이유: 범위 밖\)\n\n## 고치지 못하고 남은 지적\n[^\n]*\n- \[minor\] 남은 것: 내용 \(이유: 잠근다\)$/);
  assert.match(judgeSection(s), /K1 \[minor\] 둔 것/);
  assert.doesNotMatch(judgeSection(s), /남은 것/);
  assert.ok(keptLines(runWith([emptyStep('check', { ruled: s.ruled })])).includes('  고치지 못하고 남음 · 1회차에 나옴 · 이유: 잠근다'));
});

test('one that was left stays so until somebody decides on it', () => {
  const s = emptyStep('review');
  saveRulings(s, { round: 1, by: '검토자', items: [keep('남은 것', 'F1', { left: true })] });
  saveRulings(s, { round: 2, by: '지휘자', items: [keep('남은 것', 'F1', { sameAs: 'K1' })] });
  assert.deepEqual(leftOf(s).map(({ by, rounds }) => [by, rounds]), [['검토자', [1, 2]]]);
  saveRulings(s, { round: 3, by: '사람', items: [keep('남은 것', 'F1')] });
  assert.deepEqual([leftOf(s).length, s.ruled!.length, s.ruled![0].by], [0, 1, '사람']);
  saveRulings(s, { round: 4, by: '지휘자', items: [keep('다르게 적음', 'F1', { sameAs: 'K1', left: true })] });
  assert.equal(leftOf(s).length, 0, 'a repeat of one let be');
  saveRulings(s, { round: 5, by: '지휘자', items: [keep('다르게 적음', 'F1', { sameAs: 'K1', changed: '새 사실', left: true })] });
  assert.deepEqual(titles(leftOf(s)), [['K1', '다르게 적음', 'keep']]);
});

test('one left stays so beside a let-be twin in the same words, whichever comes first', () => {
  const twins = [keep('남은 것', 'F1', { reason: '잠근다', left: true }), keep('남은 것', 'F2', { reason: 'F1과 같음' })];
  for (const items of [twins, [...twins].reverse()]) {
    const s = emptyStep('review');
    saveRulings(s, { round: 1, by: '지휘자', items });
    assert.deepEqual([s.ruled!.length, leftOf(s).map(({ reason }) => reason)], [1, ['잠근다']]);
    saveRulings(s, { round: 2, by: '지휘자', items: [keep('남은 것', 'F1', { reason: '범위 밖' })] });
    assert.equal(leftOf(s).length, 0);
  }
});

test('a section leaves out the empty lists, and the rejections stand alone', () => {
  const fixed = emptyStep('review', { ruled: [{ finding: f('고칠 것'), action: 'fix', by: '검토자' }] });
  assert.doesNotMatch(judgeSection(fixed), /이미 두기로|가리는 기준/);
  assert.doesNotMatch(earlierSection(fixed, 'changes'), /그대로 두기로|반려/);
  const rejected = emptyStep('review', { rejects: ['다시'] });
  assert.match(earlierSection(rejected, 'changes'), /^# 사람이 반려하며 쓴 의견\n/);
  assert.match(judgeSection(rejected), /^# 사람이 반려하며 쓴 의견\n다시\n/);
});

test('the question shows the numbers that saving will give, without changing the step', () => {
  const s = emptyStep('review', { ruled: [{ finding: f('예전 것'), action: 'keep', by: '사람' }] });
  assert.match(judgeSection(s), /- K1 \[minor\] 예전 것: 내용 \/ 사람이 둠/);
  assert.deepEqual([s.ruled![0].id, s.keptSeq], [undefined, undefined]);
});

test('a long section keeps title, file and reason and cuts the detail to 200', () => {
  const long = (ch: string) => ch.repeat(5000);
  const s = emptyStep('review', { ruled: [
    { id: 'K1', finding: { ...f('긴 것'), detail: long('가'), file: 'a.ts' }, action: 'keep', reason: '범위 밖', by: '사람' },
    { finding: { ...f('고칠 것'), detail: long('나') }, action: 'fix', by: '지휘자' },
  ] });
  const text = earlierSection(s, 'changes');
  assert.ok(text.includes(`- [minor] 긴 것 (a.ts): ${'가'.repeat(200)}… (이유: 범위 밖)`), text.slice(-400));
  assert.ok(text.includes(long('나')));
  s.ruled = [{ id: 'K1', finding: { ...f('짧은 절'), detail: '가'.repeat(300) }, action: 'keep', by: '사람' }];
  assert.ok(earlierSection(s, 'changes').includes('가'.repeat(300)));
  s.ruled = [{ id: 'K1', finding: { ...f('그림 문자'), detail: `${'a'.repeat(199)}${'😀'.repeat(5000)}` }, action: 'keep', by: '사람' }];
  assert.ok(earlierSection(s, 'changes').endsWith(`: ${'a'.repeat(199)}…`));
});

test('the sections are empty when nothing was ruled', () => {
  for (const s of [emptyStep('review'), emptyStep('review', { ruled: [], rejects: [] })]) {
    assert.equal(earlierSection(s, 'document'), '');
    assert.equal(judgeSection(s), '');
  }
});

const runWith = (steps: StepState[], over: Partial<FlowRun> = {}) => ({
  definition: {
    nodes: [{ id: 'report', label: '보고' }, { id: 'impl', label: '구현' }, { id: 'check', label: '최종 검토' }],
    edges: [{ from: 'impl', to: 'check', kind: 'next' }, { from: 'check', to: 'report', kind: 'next' }],
  },
  steps: Object.fromEntries(steps.map((s) => [s.nodeId, s])),
  artifacts: [],
  ...over,
}) as unknown as FlowRun;

test('the round is that of the review document or of the rework of the task', () => {
  const impl = emptyStep('impl', { taskRework: { T2: { count: 2, extra: 0 } } });
  const artifacts = [
    { nodeId: 'check', version: 2, active: false, kind: 'doc' },
    { nodeId: 'check', version: 3, active: true, kind: 'doc' },
  ] as unknown as FlowRun['artifacts'];
  const run = runWith([impl, emptyStep('check')], { artifacts });
  assert.equal(roundOf(run, 'check'), 3);
  assert.equal(roundOf(run, 'impl'), 1);
  assert.equal(roundOf(run, 'impl', 'T2'), 3);
  assert.equal(roundOf(run, 'impl', 'T1'), 1);
});

test('the rounds of an AI task go on over its passes, also over one that was skipped', () => {
  const step = emptyStep('impl', { reworkCount: 2, job: { startHeads: {} } });
  const doc = (over: object) => ({ nodeId: 'impl', active: false, kind: 'doc', ...over });
  const artifacts = [
    doc({ version: 1, job: {} }), doc({ version: 2, review: { verdict: 'skipped', findings: 1, by: [] } }), doc({ version: 3, copyOf: 'C:/notes/a.md' }),
  ] as unknown as FlowRun['artifacts'];
  assert.equal(roundOf(runWith([step]), 'impl'), 3);
  assert.equal(roundOf(runWith([step], { artifacts }), 'impl'), 5);
});

test('rounds in a row are written as a span', () => {
  assert.equal(formatRounds([1, 2, 3, 4]), '1~4');
  assert.equal(formatRounds([1, 3]), '1, 3');
  assert.equal(formatRounds([5, 1, 2, 2]), '1~2, 5');
  assert.equal(formatRounds([2]), '2');
});

test('kept findings are listed by step, tasks under their number', () => {
  const kept = (title: string, over: Partial<RuledFinding> = {}): RuledFinding => ({ finding: f(title), action: 'keep', by: '사람', ...over });
  const impl = emptyStep('impl', { taskRuled: { T10: [kept('열째')], T9: [kept('아홉째', { by: '지휘자', rounds: [2] })], T11: [] } });
  const check = emptyStep('check', { ruled: [
    kept('둔 것', { rounds: [1, 2, 3, 4], reason: '범위 밖', finding: { ...f('둔 것'), file: 'a.ts' } }),
    { finding: f('고친 것'), action: 'fix', by: '지휘자' },
  ] });
  const run = runWith([check, impl, emptyStep('report')]);
  assert.deepEqual(keptGroups(run).map(({ nodeId, label, taskId, items }) => [nodeId, label, taskId, items.length]),
    [['impl', '구현', 'T9', 1], ['impl', '구현', 'T10', 1], ['check', '최종 검토', undefined, 1]]);
  assert.deepEqual(keptLines(run), [
    '## 남겨 둔 지적', '',
    '### 구현 · 작업 T9', '', '- [사소] 아홉째', '  2회차에 지휘자가 둠 · 2회차에 나옴', '',
    '### 구현 · 작업 T10', '', '- [사소] 열째', '  사람이 둠', '',
    '### 최종 검토', '', '- [사소] 둔 것 (a.ts)', '  1회차에 사람이 둠 · 1~4회차에 나옴 · 이유: 범위 밖', '',
  ]);
  assert.deepEqual(keptLines(runWith([emptyStep('check')])), []);
});
