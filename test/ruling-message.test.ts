import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlowRun, ReviewFinding, Ruling } from '../src/flow/types.js';
import {
  drawEnd, drawRuling, fullRulings, idsToPick, readPress, RULING_TEXT, rulingSheet, rulingText, suggested,
  type RulingEnd, type RulingPicks, type RulingSheet, type RulingSpot, type RulingView, type SheetItem,
} from '../src/hub/ruling-message.js';
import { visibleLength } from '../src/hub/telegram.js';

const TOKEN = '0123456789abcdef';
const SPOT: RulingSpot = { runId: 'run1', nodeId: 'review', visit: 3 };

const item = (id: string, over: Partial<SheetItem> = {}): SheetItem => ({ id, severity: 'minor', title: `제목 ${id}`, action: 'keep', reason: `이유 ${id}`, ...over });
const sheetWith = (items: SheetItem[], over: Partial<RulingSheet> = {}): RulingSheet => ({
  token: TOKEN, title: '내 작업 방식', name: '최종 검토', place: 'sample-repo', round: 4, items, repeats: [], unjudged: false, ...over,
});
const sheetOf = (count: number, over: Partial<SheetItem> = {}) => sheetWith(Array.from({ length: count }, (_, i) => item(`F${i + 1}`, over)));

const REPEATS = ['F1', 'F2', 'F3', 'F4', 'F6', 'F7', 'F8', 'F11'];
const sheet = sheetWith([
  item('F5', { title: '날짜 형식이 화면마다 다르게 보인다', action: 'fix', reason: '목록과 상세의 날짜 형식을 하나로 맞춘다.' }),
  item('F9', { severity: 'important', title: '목록의 날짜에 연도가 빠짐', dupOf: 'F5' }),
  item('F10', { severity: 'important', title: '확인 버튼의 이름이 어색함', reason: '뜻은 통하므로 그대로 둔다.' }),
], { repeats: REPEATS });
const withAsk = sheetWith(sheet.items.map((one) => (one.id === 'F10' ? { ...one, action: 'ask' as const, reason: '새 이름으로 바꿀까?' } : one)), { repeats: REPEATS });
const allAsked = sheetWith([item('F1', { action: 'ask' }), item('F2', { action: 'ask' })]);
const single = sheetWith([item('F1', { action: 'fix' })]);

const labels = (of: RulingSheet, view: RulingView = { at: 'start' }, picks: RulingPicks = {}) =>
  drawRuling(of, view, picks, 'ko').keyboard.map((row) => row.map(({ text }) => text));
const actions = (of: RulingSheet, view: RulingView = { at: 'start' }) =>
  drawRuling(of, view, {}, 'ko').keyboard.map((row) => row.map(({ callback_data }) => readPress(callback_data)!.action));
const html = (of: RulingSheet, view: RulingView = { at: 'start' }, picks: RulingPicks = {}) => drawRuling(of, view, picks, 'ko').html;

test('the first screen lists the new findings with what is suggested', () => {
  assert.equal(html(sheet), [
    '<b>[내 작업 방식] 지적 판정을 기다립니다</b>',
    'sample-repo · 최종 검토 · 4회차',
    '새 지적 3건 · 이미 두기로 한 지적 8건',
    '',
    '<b>F5 [사소] 날짜 형식이 화면마다 다르게 보인다</b>',
    '추천: <b>고침</b>',
    '목록과 상세의 날짜 형식을 하나로 맞춘다.',
    '',
    '<b>F9 [중요] 목록의 날짜에 연도가 빠짐</b>',
    'F5와 같은 지적이라 함께 처리합니다',
    '',
    '<b>F10 [중요] 확인 버튼의 이름이 어색함</b>',
    '추천: <b>둠</b>',
    '뜻은 통하므로 그대로 둔다.',
  ].join('\n'));
  assert.match(html(withAsk), /\n정해 주세요: 새 이름으로 바꿀까\?$/);
  assert.match(html(sheetWith([item('F1'), item('F2', { dupOf: 'F1' })])), /\nF1과 같은 지적이라 함께 처리합니다$/);
  assert.match(html(sheetWith([item('F1', { changed: '다른 화면에서도 남' })])), /\n전에 둔 지적, 새로 확인된 사실: 다른 화면에서도 남\n/);
  assert.match(html(sheetWith([item('F1')], { shownTask: 'T11' })), /sample-repo · 최종 검토 · 작업 T11 · 4회차\n새 지적 1건/);
});

test('the buttons follow what is suggested', () => {
  assert.deepEqual(labels(sheet), [['추천대로 진행'], ['하나씩 고르기', '모두 둠']]);
  assert.deepEqual(labels(withAsk), [['나머지는 추천대로, 1건 고르기'], ['하나씩 고르기', '모두 둠']]);
  assert.deepEqual(labels(allAsked), [['하나씩 고르기', '모두 둠']]);
  assert.deepEqual(labels(single), [['고침(추천)', '둠']]);
  assert.deepEqual(labels(sheetWith([item('F1', { action: 'ask' }), item('F2', { dupOf: 'F1' })])), [['고침', '둠']]);
  assert.deepEqual(actions(sheet), [['go'], ['one', 'keep']]);
  assert.deepEqual(actions(withAsk), [['rest'], ['one', 'keep']]);
  assert.deepEqual(actions(single), [[{ index: 0, pick: 'fix' }, { index: 0, pick: 'keep' }]]);
});

test('one by one shows a finding and what has been picked', () => {
  const view: RulingView = { at: 'pick', index: 1, only: 'all' };
  assert.equal(html(withAsk, view, { F5: 'fix' }), [
    '<b>[내 작업 방식] 최종 검토 · 4회차</b>',
    '고르는 중 2/2',
    '',
    '<b>F10 [중요] 확인 버튼의 이름이 어색함</b>',
    '정해 주세요: 새 이름으로 바꿀까?',
    '',
    '지금까지: F5 고침',
  ].join('\n'));
  assert.deepEqual(labels(withAsk, view), [['고침', '둠'], ['처음으로']]);
  assert.deepEqual(labels(sheet, view), [['고침', '둠(추천)'], ['처음으로']]);
  assert.deepEqual(actions(sheet, view), [[{ index: 1, pick: 'fix' }, { index: 1, pick: 'keep' }], ['back']]);
  assert.match(html(withAsk, { at: 'pick', index: 0, only: 'open' }, { F5: 'fix' }), /고르는 중 1\/1\n\n<b>F10 [\s\S]*지금까지: F5 고침$/);
  assert.doesNotMatch(html(sheet, { at: 'pick', index: 0, only: 'all' }), /지금까지/);
});

test('what was picked is looked at before it is sent', () => {
  assert.equal(html(sheet, { at: 'confirm' }, { F5: 'fix', F10: 'keep' }), [
    '<b>[내 작업 방식] 최종 검토 · 4회차</b>',
    '이대로 보낼까요?',
    '',
    'F5 고침',
    'F9 F5와 함께 처리',
    'F10 둠',
    '이미 두기로 한 지적 8건 둠',
  ].join('\n'));
  assert.deepEqual(labels(sheet, { at: 'confirm' }), [['보내기', '다시 고르기']]);
  assert.deepEqual(actions(sheet, { at: 'confirm' }), [['send', 'one']]);
});

test('the question before keeping all names what would not be fixed', () => {
  assert.equal(html(withAsk, { at: 'keepAll' }), [
    '<b>[내 작업 방식] 최종 검토 · 4회차</b>',
    '모두 그대로 둘까요?',
    '',
    '고치라고 추천한 1건(F5)과 정해 달라고 물은 1건(F10)도 고치지 않습니다.',
  ].join('\n'));
  assert.match(html(sheet, { at: 'keepAll' }), /\n고치라고 추천한 1건\(F5\)도 고치지 않습니다\.$/);
  assert.match(html(allAsked, { at: 'keepAll' }), /\n정해 달라고 물은 2건\(F1, F2\)도 고치지 않습니다\.$/);
  assert.deepEqual(labels(sheet, { at: 'keepAll' }), [['모두 둠', '돌아가기']]);
  assert.deepEqual(actions(sheet, { at: 'keepAll' }), [['all', 'back']]);
});

test('bundled and repeated findings are not asked and go as kept', () => {
  assert.deepEqual(idsToPick(sheet, 'all'), ['F5', 'F10']);
  assert.deepEqual(idsToPick(sheet, 'open'), []);
  assert.deepEqual(idsToPick(withAsk, 'open'), ['F10']);
  assert.deepEqual(suggested(sheet), { F5: 'fix', F10: 'keep' });
  assert.deepEqual(suggested(withAsk), { F5: 'fix' });
  assert.deepEqual(fullRulings(withAsk, { F5: 'keep', F10: 'fix' }),
    { F5: 'keep', F9: 'keep', F10: 'fix', ...Object.fromEntries(REPEATS.map((id) => [id, 'keep'])) });
});

test('a press is read and anything else is not', () => {
  assert.deepEqual(readPress('rf:0123456789abcdef:p:1:f'), { token: TOKEN, action: { index: 1, pick: 'fix' } });
  assert.deepEqual(readPress(`rf:${TOKEN}:p:12:k`), { token: TOKEN, action: { index: 12, pick: 'keep' } });
  assert.deepEqual(readPress(`rf:${TOKEN}:send`), { token: TOKEN, action: 'send' });
  for (const data of ['', 'rf:short:go', `rf:${TOKEN}:approve`, `rf:${TOKEN}:p:1:x`, `rf:${TOKEN}:go:1`, `perm:${TOKEN}:go`]) {
    assert.equal(readPress(data), null, data);
  }
});

test('every button fits into 64 bytes', () => {
  const many = sheetOf(40, { action: 'ask' });
  const views: RulingView[] = [{ at: 'start' }, { at: 'pick', index: 39, only: 'all' }, { at: 'confirm' }, { at: 'keepAll' }];
  for (const of of [sheet, withAsk, single, many]) {
    for (const view of views) {
      for (const { callback_data } of drawRuling(of, view, {}, 'en').keyboard.flat()) {
        assert.ok(Buffer.byteLength(callback_data) <= 64);
        assert.ok(readPress(callback_data));
      }
    }
  }
});

test('forty long findings stay inside the message and lose the buttons for all', () => {
  const forty = drawRuling(sheetOf(40, { title: '가'.repeat(300), reason: '나'.repeat(500) }), { at: 'start' }, {}, 'ko');
  assert.ok(visibleLength(forty.html) <= 3600);
  assert.match(forty.html, /외 \d+건/);
  assert.deepEqual(forty.keyboard.map((row) => row.map(({ text }) => text)), [['하나씩 고르기']]);
  const shown = forty.html.match(/<b>F\d+ /g)!.length;
  assert.equal(Number(/외 (\d+)건/.exec(forty.html)![1]), 40 - shown);
});

test('text is shortened in the order of the design', () => {
  // Each count is the first that no longer fits with the step before.
  const lengths = (count: number) => {
    const text = html(sheetOf(count, { title: 'q'.repeat(300), reason: 'w'.repeat(500), changed: 'z'.repeat(300) }));
    const run = (letter: string) => new RegExp(`${letter}+`).exec(text)?.[0].length ?? 0;
    assert.ok(visibleLength(text) <= 3600);
    return [run('q'), run('w'), run('z'), /외 \d+건/.test(text)];
  };
  assert.deepEqual(lengths(7), [120, 200, 120, false]);
  assert.deepEqual(lengths(8), [120, 200, 80, false]);
  assert.deepEqual(lengths(10), [120, 80, 80, false]);
  assert.deepEqual(lengths(15), [120, 0, 0, false]);
  assert.deepEqual(lengths(30), [120, 0, 0, true]);
});

test('text of a finding cannot make markup and is never cut inside an emoji', () => {
  const marked = html(sheetWith([item('F1', { title: '<b>a & b</b>', reason: '&lt; <a href="x">', changed: '1 > 0' })], { title: '<루틴>' }));
  assert.match(marked, /\[&lt;루틴&gt;\]/);
  assert.match(marked, /&lt;b&gt;a &amp; b&lt;\/b&gt;<\/b>/);
  assert.match(marked, /&amp;lt; &lt;a href="x"&gt;/);
  assert.match(marked, /1 &gt; 0/);
  for (const emoji of ['😀', '👩‍💻', '🇰🇷']) {
    for (let pad = 0; pad < 8; pad++) {
      const cut = html(sheetWith([item('F1', { title: 'a'.repeat(120 - pad) + emoji.repeat(9), reason: 'x' })]));
      const title = /\] (.*)…<\/b>/.exec(cut)![1];
      assert.match(title, new RegExp(`^a+(${emoji})*$`, 'u'));
      assert.ok(title.length <= 120);
    }
  }
});

function runWith(findings: ReviewFinding[], rulings: Ruling[], over: { taskId?: string; side?: boolean } = {}): FlowRun {
  const pause = { kind: 'conductor_ask' as const, visit: 3, findings, rulings, summary: '' };
  return {
    id: 'run1', defId: 'mine', defName: '내 작업 방식', repoId: 'sample-repo', repoKey: 'sample-repo',
    definition: {
      id: 'mine', name: '내 작업 방식', preset: false, edges: [{ from: 'build', to: 'review', kind: 'next' }],
      nodes: [
        { id: 'build', kind: 'implement', label: '구현', x: 0, y: 0 },
        { id: 'review', kind: 'review', label: '최종 검토', x: 1, y: 0, review: { reworkTo: 'build' } },
      ],
    },
    steps: {
      review: { taskRework: {}, ...(!over.side && { pause: { ...pause, ...(over.taskId && { taskId: over.taskId }) } }) },
      build: { taskRework: { T2: { count: 2, extra: 0 } }, ...(over.side && { tasks: { T2: { pause } } }) },
    },
    artifacts: [{ nodeId: 'review', version: 4, active: true, kind: 'report' }],
    decisions: [],
  } as unknown as FlowRun;
}

const finding = (id: string): ReviewFinding => ({ id, severity: 'critical', title: `제목 ${id}`, detail: '긴 설명은 보내지 않는다', file: 'src/secret/Path.ts' });
const FINDINGS = [finding('F1'), finding('F2'), finding('F3')];
const RULINGS: Ruling[] = [
  { id: 'F1', action: 'keep', reason: '', sameAs: 'K1' },
  { id: 'F2', action: 'fix', reason: '고쳐야 함', sameAs: 'K2', changed: '새 사실' },
  { id: 'F3', action: 'keep', reason: '', dupOf: 'F2' },
];

test('the sheet is read from the stop that waits', () => {
  const run = runWith(FINDINGS, RULINGS);
  assert.deepEqual(rulingSheet(run, SPOT, TOKEN, 'ko'), {
    token: TOKEN, title: '내 작업 방식', name: '최종 검토', place: 'sample-repo', round: 4, repeats: ['F1'], unjudged: false,
    items: [
      { id: 'F2', severity: 'critical', title: '제목 F2', action: 'fix', reason: '고쳐야 함', changed: '새 사실' },
      { id: 'F3', severity: 'critical', title: '제목 F3', action: 'keep', reason: '', dupOf: 'F2' },
    ],
  });
  assert.equal(rulingSheet(run, { ...SPOT, visit: 2 }, TOKEN, 'ko'), null);
  assert.equal(rulingSheet(run, { ...SPOT, nodeId: 'build' }, TOKEN, 'ko'), null);
  assert.equal(rulingSheet(run, { ...SPOT, taskId: 'T2' }, TOKEN, 'ko'), null);
  assert.equal(rulingSheet({ ...run, finishedAt: 1 }, SPOT, TOKEN, 'ko'), null);

  const inOrder = rulingSheet(runWith(FINDINGS, RULINGS, { taskId: 'T2' }), SPOT, TOKEN, 'ko')!;
  assert.equal(inOrder.shownTask, 'T2');
  const side = rulingSheet(runWith(FINDINGS, RULINGS, { side: true }), { runId: 'run1', nodeId: 'build', visit: 3, taskId: 'T2' }, TOKEN, 'ko')!;
  assert.deepEqual([side.name, side.shownTask, side.round], ['구현', 'T2', 3]);
});

test('neither the path nor the detail is sent', () => {
  const read = rulingSheet(runWith(FINDINGS, RULINGS), SPOT, TOKEN, 'ko')!;
  for (const view of [{ at: 'start' }, { at: 'pick', index: 0, only: 'all' }, { at: 'confirm' }, { at: 'keepAll' }] as RulingView[]) {
    assert.doesNotMatch(html(read, view), /secret|Path\.ts|긴 설명/);
  }
});

test('a failed judgment says so and suggests nothing', () => {
  const failed = rulingSheet(runWith(FINDINGS, FINDINGS.map(({ id }) => ({ id: id!, action: 'ask' as const, reason: '' }))), SPOT, TOKEN, 'ko')!;
  assert.equal(failed.unjudged, true);
  assert.match(html(failed), /\n지적 3건\n지휘자가 판정하지 못했습니다\n\n<b>F1 \[심각\] 제목 F1<\/b>\n\n<b>F2 /);
  assert.doesNotMatch(html(failed), /추천|정해 주세요/);
  assert.deepEqual(suggested(failed), {});
  assert.deepEqual(labels(failed), [['하나씩 고르기', '모두 둠']]);
});

test('a failed judgment says so beside a late finding, which stays kept unless it is picked', () => {
  const failed = rulingSheet(runWith(FINDINGS, FINDINGS.map(({ id }, i): Ruling => (i === 0
    ? { id: id!, action: 'keep', reason: '첫 검토 뒤에 찾은 것', unasked: true } : { id: id!, action: 'ask', reason: '' }))), SPOT, TOKEN, 'ko')!;
  assert.match(html(failed), /\n지적 3건\n지휘자가 판정하지 못했습니다\n/);
  assert.deepEqual(suggested(failed), { F1: 'keep' });
});

const SAVED = {
  nodeId: 'review', round: 4, items: [{ id: 'F5' }, { id: 'F9', dupOf: 'F5' }, { id: 'F10' }], repeats: REPEATS, picks: {} as RulingPicks,
};
const rulings = (fix: string[]): RulingPicks =>
  Object.fromEntries(['F5', 'F9', 'F10', ...REPEATS].map((id) => [id, fix.includes(id) ? 'fix' : 'keep']));

test('the result says where it was ruled and what comes next', () => {
  const run = runWith([], []);
  const end = (of: RulingEnd, saved: Parameters<typeof drawEnd>[1] = SAVED) => drawEnd(run, saved, of, 'ko');
  assert.equal(end({ state: 'ruled', via: 'telegram', rulings: rulings(['F5']), reworkTo: 'build' }, { ...SAVED, picks: { F5: 'fix' } }), [
    '<b>[내 작업 방식] 지적을 판정했습니다</b>',
    'sample-repo · 최종 검토 · 4회차',
    '',
    'F5 고침',
    'F9 F5와 함께 처리',
    'F10 둠',
    '이미 두기로 한 지적 8건 둠',
    '',
    '✅ 텔레그램에서 처리함. 고칠 지적 1건을 구현 단계로 보냈습니다.',
  ].join('\n'));

  const onDashboard = end({ state: 'ruled', via: 'dashboard', rulings: rulings([]) }, { ...SAVED, picks: { F5: 'fix' } });
  assert.match(onDashboard, /\nF9 둠\n/);
  assert.match(onDashboard, /\n✅ 대시보드에서 처리함\. 텔레그램에서 고르던 것은 보내지 않았습니다\. 다음 단계로 넘어갑니다\.$/);
  assert.match(end({ state: 'ruled', via: 'dashboard', rulings: rulings([]) }), /\n✅ 대시보드에서 처리함\. 다음 단계로 넘어갑니다\.$/);
  assert.match(end({ state: 'ruled', via: 'dashboard', rulings: rulings(['F1', 'F9']) }),
    /\nF9 고침\nF10 둠\nF1 고침\n이미 두기로 한 지적 7건 둠\n[\s\S]*고칠 지적 2건을 구현 단계로 보냈습니다\.$/);

  const task = { ...SAVED, shownTask: 'T11' };
  const sent = end({ state: 'ruled', via: 'telegram', rulings: rulings(['F5']) }, task);
  assert.match(sent, /sample-repo · 최종 검토 · 작업 T11 · 4회차/);
  assert.match(sent, /고칠 지적 1건을 작업 T11에 보냈습니다\.$/);
  assert.match(end({ state: 'ruled', via: 'telegram', rulings: rulings([]) }, task), /작업 T11의 리뷰를 끝냅니다\.$/);

  const job = structuredClone(run);
  Object.assign(job.definition.nodes.find(({ id }) => id === 'review')!, { kind: 'job', label: '합치기·테스트', review: undefined });
  assert.match(drawEnd(job, SAVED, { state: 'ruled', via: 'telegram', rulings: rulings(['F5']) }, 'ko'), /고칠 지적 1건을 합치기·테스트 단계로 보냈습니다\.$/);
  assert.match(drawEnd(job, SAVED, { state: 'ruled', via: 'telegram', rulings: rulings([]) }, 'ko'), /AI 작업의 남은 확인을 이어서 합니다\.$/);

  assert.equal(end({ state: 'ended' }), '<b>[내 작업 방식]</b>\nsample-repo · 최종 검토 · 4회차\n\n실행이 중단되어 판정하지 않았습니다.');
  assert.match(end({ state: 'refused', reason: '구현 허용이 <꺼짐>' }), /\n\n판정하지 못했습니다: 구현 허용이 &lt;꺼짐&gt;$/);
  assert.equal(drawEnd(null, SAVED, { state: 'ended' }, 'ko'), '실행이 중단되어 판정하지 않았습니다.');
});

test('large ruling screens fit Telegram and preserve the current question and buttons', async (t) => {
  for (const language of ['ko', 'en'] as const) {
    for (const count of [200, 600]) {
      for (const at of ['pick', 'confirm', 'keepAll', 'result'] as const) {
        await t.test(`${language} ${count} ${at}`, () => {
          const items = Array.from({ length: count }, (_, i) => item(`F${1000 + i}`, {
            action: 'fix', ...(count === 200 && i > 0 && { dupOf: 'F1000' }),
          }));
          const sheet = sheetWith(items);
          const picks: RulingPicks = Object.fromEntries(items.map(({ id }) => [id, 'keep']));
          const more = language === 'ko' ? /외 \d+건/ : /and \d+ more/;
          if (at === 'result') {
            const result = drawEnd(runWith([], []), { ...SAVED, repeats: [], items }, { state: 'ruled', via: 'telegram', rulings: picks }, language);
            assert.ok(visibleLength(result) <= 4000, `result length: ${visibleLength(result)}`);
            assert.match(result, /텔레그램에서 처리함|Ruled on Telegram/);
            if (count === 200 && language === 'en') assert.ok(result.includes('199 bundled findings'));
            if (count === 600) assert.match(result, more);
            return;
          }
          const view = at === 'pick' ? { at, index: 0, only: 'all' as const } : { at };
          const screen = drawRuling(sheet, view, picks, language);
          assert.ok(visibleLength(screen.html) <= 4000, `${at} length: ${visibleLength(screen.html)}`);
          if (count === 600) assert.match(screen.html, more);
          assert.deepEqual(screen.keyboard.flat().map(({ callback_data }) => callback_data.slice(TOKEN.length + 4)),
            at === 'pick' ? ['p:0:f', 'p:0:k', 'back'] : at === 'confirm' ? ['send', 'one'] : ['all', 'back']);
          if (at === 'pick') assert.match(screen.html, /<b>F1000 /);
          if (at === 'confirm') {
            assert.match(screen.html, /이대로 보낼까요\?|Send this\?/);
            if (count === 200 && language === 'en') assert.ok(screen.html.includes('199 bundled findings'));
          }
          if (at === 'keepAll') assert.match(screen.html, /모두 그대로 둘까요\?|Keep every finding as it is\?/);
        });
      }
    }
  }
});

test('every text has both languages with the same parameters', () => {
  // {particle} is Korean grammar: the English sentence has no place for it.
  const params = (text: string) => (text.match(/\{\w+\}/g) ?? []).filter((name) => name !== '{particle}').sort();
  for (const [key, [ko, en]] of Object.entries(RULING_TEXT)) {
    assert.ok(ko && en, key);
    assert.deepEqual(params(en), params(ko), key);
    assert.doesNotMatch(en, /[가-힣]/, key);
  }
  assert.deepEqual((['already', 'busy', 'off', 'picked', 'useButtons'] as const).map((key) => rulingText('ko', key)),
    ['이미 처리한 판정입니다', '잠시 뒤 다시 눌러 주세요', '작업 루틴이 꺼져 있습니다', '선택했습니다', '버튼으로 골라 주세요']);
  assert.match(drawRuling(withAsk, { at: 'start' }, {}, 'en').html, /Waiting for your ruling[\s\S]*new findings: 3 · already kept: 8[\s\S]*\[Minor\][\s\S]*Suggested: <b>Fix<\/b>[\s\S]*Your call: /);
});
