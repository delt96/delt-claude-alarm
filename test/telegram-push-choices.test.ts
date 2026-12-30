import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { type TestContext } from 'node:test';
import type { JobDecision } from '../src/flow/types.js';
import { repoOf, seenOf, settle, setup, type FakeRun, type Repo } from './helpers/telegram-approvals.js';

const GO = '✅ 추천대로 진행';
const GO_CHOSEN = '✅ 고른 대로 진행';
const PICK = '☑️ 하나씩 고르기';
const MORE = '📖 자세히 보기';
const FIX = '✏️ 고칠 점 적기';
const RETEST = '🔁 최신 main 받아 다시 테스트';
const REREAD = '🔄 다시 읽기';
const PUSH_SURE = '✅ 반영 승인 확정';
const FIX_ONE = '✅ 1건 고치고 다시 확인';
const BACK = '◀ 돌아가기';
const TO_START = '승인 화면으로';
const FIX_IT = '고친 뒤 반영';
const KEEP_IT = '그대로 반영';
const FIX_ADVISED = `${FIX_IT} (추천)`;
const KEEP_ADVISED = `${KEEP_IT} (추천)`;
const CHANGED = '화면이 바뀌었습니다. 최신 버튼을 눌러 주세요.';
const CHECKING = '확인하는 중입니다';
const BLOCKED = /^텔레그램에서는 승인할 수 없습니다\./;
const SPOT = { runId: 'run1', nodeId: 'ship', visit: 1 };
const KEEP = { D1: 'keep', D2: 'keep' };

const decisionOf = (id: string, recommend: 'fix' | 'keep'): JobDecision =>
  ({ id, repoId: 'sample', title: `비밀 문제 ${id}`, impact: '겪는 일', recommend, why: '이유' });

/** Message 100 asks what to do with two problems. */
async function deciding(t: TestContext, recommend: Array<'fix' | 'keep'>, repo: Partial<Repo> = {}, before?: (run: FakeRun) => void) {
  const s = await setup(t);
  s.flow.repo = repoOf(repo);
  const run = s.newRun();
  run.tested(recommend.map((one, i) => decisionOf(`D${i + 1}`, one)));
  before?.(run);
  await s.open(run.asks('ship'));
  assert.deepEqual(s.asked(), [100]);
  return { ...s, run, restart: () => s.restart(), html: () => s.bot.screen(100)!.html, view: () => s.saved().at(-1)!.view };
}

/** Both problems are to stay as they are, the first one against the recommendation. */
async function keeping(t: TestContext) {
  const s = await deciding(t, ['fix', 'keep']);
  await s.tap(100, PICK);
  await s.tap(100, KEEP_IT);
  await s.tap(100, KEEP_ADVISED);
  assert.deepEqual(s.view(), { at: 'picked', choices: KEEP });
  return s;
}

test('going with the recommendation asks once more and then sends the choices', async (t) => {
  const s = await deciding(t, ['fix', 'keep']);
  assert.deepEqual(s.labels(100), [GO, PICK, MORE, FIX, RETEST]);
  // An approval without the choices is not to be had here.
  assert.equal(await s.pressData(s.bot.button(100, GO).replace(/go$/, 'ok'), 100), CHANGED);
  await s.tap(100, GO);
  assert.match(s.html(), /1건 고치고 다시 확인할까요\?[^]*다시 실행할 단계: 구현 → 합치기·테스트 → 반영 승인/);
  assert.deepEqual([s.flow.rejections, s.view()], [[], { at: 'picked', choices: { D1: 'fix', D2: 'keep' } }]);
  const sure = s.bot.button(100, FIX_ONE);
  assert.equal(await s.pressData(sure.replace(/c_pick$/, 'c_ok'), 100), CHANGED);
  assert.deepEqual(await Promise.all([s.pressData(sure, 100), s.pressData(sure, 100)]), [undefined, '이미 되돌린 항목입니다']);
  assert.deepEqual(s.flow.rejections, [{ spot: SPOT, input: { artifactVersion: 1, reworkTo: 'build', choices: { D1: 'fix', D2: 'keep' } } }]);
  assert.match(s.html(), /텔레그램에서 되돌림 → 구현$/);
  assert.deepEqual(s.flow.approvals, []);

  const keep = await deciding(t, ['keep', 'keep']);
  await keep.tap(100, GO);
  assert.match(keep.html(), /정말 반영\(푸시\)을 승인할까요\?[^]*그대로 두는 문제 2건/);
  assert.equal(keep.flow.approvals.length, 0);
  assert.equal(await keep.pressData(keep.bot.button(100, PUSH_SURE).replace(/c_ok$/, 'c_pick'), 100), CHANGED);
  assert.equal(await keep.tap(100, PUSH_SURE), CHECKING);
  assert.deepEqual(keep.flow.approvals, [{ spot: SPOT, input: { artifactVersion: 1, seen: seenOf(repoOf()), choices: KEEP } }]);
  assert.match(keep.html(), /텔레그램에서 승인함\.$/);
  assert.deepEqual(keep.flow.rejections, []);
});

test('what is to be fixed goes back to where it can be, not to a document written after the test', async (t) => {
  const s = await deciding(t, ['fix', 'keep'], {}, ({ run: { definition } }) => {
    const at = definition.nodes.findIndex(({ id }) => id === 'ship');
    definition.nodes[at].approve = { reworkTo: 'notes' };
    definition.nodes.splice(at, 0, { id: 'notes', kind: 'write', label: '문서 작성', x: 0, y: 0 });
    definition.edges = definition.nodes.slice(1).map((to, i) => ({ from: definition.nodes[i].id, to: to.id, kind: 'next' }));
  });
  await s.tap(100, GO);
  assert.match(s.html(), /되돌릴 단계: 구현\n다시 실행할 단계: 구현 → 합치기·테스트 → 문서 작성 → 반영 승인/);
  await s.tap(100, BACK);
  await s.tap(100, FIX);
  assert.ok(s.labels(100)!.includes('문서 작성 (기본)'));
  await s.tap(100, BACK);
  await s.tap(100, GO_CHOSEN);
  await s.tap(100, FIX_ONE);
  assert.deepEqual(s.flow.rejections.map(({ input }) => input.reworkTo), ['build']);
});

test('choosing one by one goes on after a restart of the hub', async (t) => {
  const s = await deciding(t, ['fix', 'fix']);
  await s.tap(100, PICK);
  await s.tap(100, KEEP_IT);
  assert.deepEqual(s.view(), { at: 'pick', index: 1, choices: { D1: 'keep' } });
  assert.ok(!fs.readFileSync(s.file, 'utf8').includes('비밀 문제'));
  await s.restart();
  await s.tap(100, '◀ 이전');
  assert.deepEqual(s.labels(100), [FIX_ADVISED, `● ${KEEP_IT}`, '1/2', '다음 ▶', TO_START]);
  await s.tap(100, '다음 ▶');
  assert.equal(s.flow.previews, 1);
  // The same commits as before stand there, so what was shown of them still holds.
  assert.equal(await s.tap(100, KEEP_IT), CHECKING);
  assert.equal(s.flow.previews, 2);
  assert.deepEqual(s.view(), { at: 'picked', choices: KEEP });
  await s.restart();
  await s.tap(100, PUSH_SURE);
  assert.deepEqual(s.flow.approvals.map(({ input }) => [input.seen, input.choices]), [[seenOf(repoOf()), KEEP]]);
});

test('a decision cannot be passed over', async (t) => {
  const s = await deciding(t, ['fix', 'fix']);
  await s.tap(100, PICK);
  for (const action of ['q:1', 'd:1:k', 'q:7', 'c_pick', 'c_ok']) {
    assert.equal(await s.pressData(s.bot.button(100, KEEP_IT).replace(/d:0:k$/, action), 100), CHANGED, action);
    assert.deepEqual(s.view(), { at: 'pick', index: 0, choices: {} });
  }
  await s.tap(100, KEEP_IT);
  await s.tap(100, TO_START);
  // What is not chosen yet goes with the recommendation.
  assert.match(s.html(), /고른 것: 그대로 반영/);
  await s.tap(100, GO_CHOSEN);
  assert.deepEqual(s.view(), { at: 'picked', choices: { D1: 'keep', D2: 'fix' } });
  await s.tap(100, BACK);
  assert.deepEqual(s.view(), { at: 'start', choices: { D1: 'keep', D2: 'fix' } });
});

test('what changed since is shown again before an approval, with the choices kept', async (t) => {
  const s = await keeping(t);
  const old = s.bot.button(100, PUSH_SURE);
  s.flow.repo = repoOf({ head: 'head2' });
  await s.restart();
  // A button of the first screen has the last one drawn again, which takes another look at the repositories.
  await s.pressData(s.bot.sent[0].keyboard![0][0].callback_data, 100);
  assert.deepEqual([s.view(), s.saved()[0].seen], [{ at: 'start', choices: KEEP }, seenOf(s.flow.repo)]);
  assert.deepEqual(s.labels(100), [GO_CHOSEN, PICK, MORE, FIX, RETEST]);
  assert.equal(await s.pressData(old, 100), CHANGED);
  assert.equal(s.flow.approvals.length, 0);
  await s.tap(100, GO_CHOSEN);
  await s.tap(100, PUSH_SURE);
  assert.deepEqual(s.flow.approvals.map(({ input }) => [input.seen, input.choices]), [[seenOf(s.flow.repo), KEEP]]);
});

test('what the engine finds changed is asked anew with the choices kept', async (t) => {
  const s = await keeping(t);
  s.flow.repo = repoOf({ head: 'head2' });
  const old = s.bot.button(100, PUSH_SURE);
  await s.pressData(old, 100);
  await settle();
  assert.deepEqual([s.asked(), s.view(), s.labels(101)], [[100, 101], { at: 'start', choices: KEEP }, [GO_CHOSEN, PICK, MORE, FIX, RETEST]]);
  await s.pressData(old, 100);
  assert.equal(s.flow.approvals.length, 1);
  await s.tap(101, GO_CHOSEN);
  await s.tap(101, PUSH_SURE);
  assert.deepEqual(s.flow.approvals.at(-1)!.input, { artifactVersion: 1, seen: seenOf(s.flow.repo), choices: KEEP });
});

test('an approval that the hub has taken back is asked for with what was chosen then', async (t) => {
  const chosen = ['D1', 'D2'].map((id) => ({ id, artifactId: 'm1', repoId: 'sample', title: id, impact: '', choice: 'keep' as const }));
  const s = await deciding(t, ['fix', 'fix'], {}, ({ run }) => run.decisions.push({ nodeId: 'ship', visit: 0, action: 'approve', active: false, at: 1, chosen }));
  assert.deepEqual([s.view(), s.labels(100)![0]], [{ at: 'start', choices: KEEP }, GO_CHOSEN]);
  assert.deepEqual(s.flow.approvals, []);
});

test('a fix can be sent while the push is blocked', async (t) => {
  const s = await deciding(t, ['fix', 'keep'], { remote: null });
  assert.deepEqual(s.labels(100), [GO, PICK, MORE, FIX, RETEST, REREAD]);
  await s.tap(100, GO);
  await s.tap(100, FIX_ONE);
  assert.deepEqual(s.flow.rejections.map(({ input }) => input), [{ artifactVersion: 1, reworkTo: 'build', choices: { D1: 'fix', D2: 'keep' } }]);

  const keep = await deciding(t, ['keep', 'keep'], { unfinished: { merging: true, files: ['secret.txt'], fileCount: 1 } });
  await keep.tap(100, GO);
  assert.deepEqual(keep.labels(100), [REREAD, BACK]);
  assert.match(keep.html(), /끝나지 않은 병합/);
  assert.match((await keep.pressData(keep.bot.button(100, REREAD).replace(/reread$/, 'c_ok'), 100))!, BLOCKED);
  assert.deepEqual([keep.flow.approvals, keep.view()], [[], { at: 'picked', choices: KEEP }]);
  await keep.tap(100, REREAD);
  assert.deepEqual(keep.labels(100), [REREAD, BACK]);
  // Nothing but the folder has changed, so the choices can be confirmed right there.
  keep.flow.repo = repoOf();
  assert.equal(await keep.tap(100, REREAD), CHECKING);
  assert.deepEqual(keep.labels(100), [PUSH_SURE, BACK]);
  await keep.tap(100, PUSH_SURE);
  assert.deepEqual(keep.flow.approvals.map(({ input }) => input.choices), [KEEP]);

  // A remote that is read for the first time has not been shown yet.
  const unread = await deciding(t, ['keep', 'keep'], { remote: null });
  await unread.tap(100, GO);
  unread.flow.repo = repoOf();
  await unread.tap(100, REREAD);
  assert.deepEqual([unread.view(), unread.labels(100)![0]], [{ at: 'start', choices: KEEP }, GO_CHOSEN]);
});

test('a push that gets blocked while the hub is away cannot be approved from the last page', async (t) => {
  const s = await deciding(t, ['keep', 'keep']);
  s.flow.repo = repoOf({ unfinished: { merging: true, files: [], fileCount: 0 } });
  await s.restart();
  assert.equal(await s.tap(100, GO), CHECKING);
  assert.deepEqual([s.labels(100), s.saved()[0].canApprove, s.saved()[0].blockReason], [[REREAD, BACK], false, ['unfinished']]);
});

test('the details turn their pages, also after a restart, and lead back with the choices', async (t) => {
  const commits = Array.from({ length: 200 }, (_, i) => ({ hash: `${i}`.padStart(16, '0'), subject: `긴 커밋 제목 ${i}` }));
  const s = await deciding(t, ['fix', 'keep'], { commits });
  await s.tap(100, PICK);
  await s.tap(100, KEEP_IT);
  await s.tap(100, TO_START);
  await s.tap(100, MORE);
  assert.match(s.html(), /긴 커밋 제목 0\n/);
  await s.restart();
  assert.equal(await s.tap(100, '다음 ▶'), CHECKING);
  assert.deepEqual(s.view(), { at: 'more', page: 1, choices: { D1: 'keep' } });
  assert.doesNotMatch(s.html(), /긴 커밋 제목 0\n/);
  await s.tap(100, TO_START);
  assert.deepEqual([s.view(), s.flow.previews], [{ at: 'start', choices: { D1: 'keep' } }, 2]);

  const failed = await deciding(t, ['fix', 'keep']);
  await failed.restart();
  failed.flow.unread.push({ ok: false, error: 'C:/secret https://example.com' });
  await failed.tap(100, MORE);
  assert.match(failed.html(), /푸시할 내용을 읽지 못했습니다[^]*✅ 통과 1개\n· 단위 테스트/);
  assert.doesNotMatch(failed.html(), /secret|example/);
});

test('a button of an earlier screen changes nothing', async (t) => {
  const s = await deciding(t, ['fix', 'fix']);
  const go = s.bot.button(100, GO);
  await s.tap(100, PICK);
  const [fix, keep] = [s.bot.button(100, FIX_ADVISED), s.bot.button(100, KEEP_IT)];
  await s.pressData(fix, 100);
  for (const old of [go, fix, keep]) {
    assert.equal(await s.pressData(old, 100), CHANGED);
    assert.deepEqual(s.view(), { at: 'pick', index: 1, choices: { D1: 'fix' } });
  }
  await s.tap(100, KEEP_IT);
  const sure = s.bot.button(100, FIX_ONE);
  await s.tap(100, BACK);
  assert.equal(await s.pressData(sure, 100), CHANGED);
  assert.deepEqual([s.flow.rejections, s.flow.approvals], [[], []]);
});

test('choices that were saved in another form, or for other problems, are dropped', async (t) => {
  for (const view of [
    { at: 'picked', choices: { D1: 'keep', D2: 'yes' } }, { at: 'picked', choices: ['keep'] }, { at: 'picked', choices: { D1: 'keep' } }, { at: 'picked' },
    { at: 'picked', choices: { D1: 'keep', D9: 'keep' } }, { at: 'pick', index: 1, choices: {} }, { at: 'pick', index: 2, choices: KEEP }, { at: 'pick', index: 0 },
    { at: 'start', choices: null }, { at: 'picked', choices: null }, { at: 'more', page: 0, choices: null }, { at: 'confirm_retest', choices: 'keep' }, { at: 'reject_pick', choices: { D1: 1 } },
  ]) {
    const s = await deciding(t, ['keep', 'keep']);
    await s.tap(100, GO);
    const button = s.bot.button(100, PUSH_SURE);
    fs.writeFileSync(s.file, JSON.stringify({ messages: [{ ...s.saved()[0], view }] }));
    await s.restart();
    await s.pressData(button, 100);
    assert.deepEqual([s.view(), s.flow.approvals, s.labels(100)![0]], [{ at: 'start' }, [], GO], JSON.stringify(view));
  }
});

test('what was chosen outlasts a comment and another test that are called off', async (t) => {
  const s = await deciding(t, ['fix', 'fix']);
  const choices = { D1: 'keep' };
  const start = { at: 'start', choices };
  await s.tap(100, PICK);
  await s.tap(100, KEEP_IT);
  await s.tap(100, TO_START);

  await s.tap(100, RETEST);
  assert.deepEqual(s.view(), { at: 'confirm_retest', choices });
  await s.restart();
  await s.tap(100, BACK);
  assert.deepEqual([s.view(), s.labels(100)![0]], [start, GO_CHOSEN]);

  await s.tap(100, FIX);
  assert.deepEqual(s.view(), { at: 'reject_pick', choices });
  await s.tap(100, BACK);
  assert.deepEqual(s.view(), start);
  await s.tap(100, FIX);
  await s.tap(100, '구현 (기본)');
  assert.deepEqual(s.view(), { at: 'reject_input', reworkTo: 'build', choices });
  await s.tap(100, '단계 다시 고르기');
  await s.tap(100, '구현 (기본)');
  await s.reply(100);
  const [first] = s.confirms();
  assert.deepEqual(s.view(), { at: 'reject_confirm', reworkTo: 'build', confirmMessageId: first, choices });
  await s.tap(first, '✏️ 다시 쓰기');
  assert.deepEqual(s.view(), { at: 'reject_input', reworkTo: 'build', choices });
  await s.reply(100);
  const second = s.confirms().at(-1)!;
  // Another reply takes the place of the one before.
  await s.reply(100, { text: '다른 글' });
  assert.deepEqual(s.view().choices, choices);
  await s.tap(s.confirms().at(-1)!, '취소');
  assert.notEqual(s.confirms().at(-1), second);
  assert.deepEqual([s.view(), s.labels(100)![0]], [start, GO_CHOSEN]);
  assert.match(s.html(), /고른 것: 그대로 반영/);
});

test('a written comment goes without the choices, also where it has to be written again', async (t) => {
  const s = await deciding(t, ['fix', 'fix']);
  await s.tap(100, PICK);
  await s.tap(100, KEEP_IT);
  await s.tap(100, TO_START);
  await s.tap(100, FIX);
  await s.tap(100, '구현 (기본)');
  await s.reply(100);
  await s.restart();
  await s.tap(s.confirms().at(-1)!, '✅ 이대로 되돌리기');
  assert.deepEqual([s.view(), s.flow.rejections], [{ at: 'reject_input', reworkTo: 'build', choices: { D1: 'keep' } }, []]);
  await s.reply(100);
  await s.tap(s.confirms().at(-1)!, '✅ 이대로 되돌리기');
  assert.deepEqual(s.flow.rejections.map(({ input }) => input), [{ artifactVersion: 1, comment: '고칠 점', reworkTo: 'build' }]);
});

test('a rejection that is refused says why and can be pressed again', async (t) => {
  const s = await deciding(t, ['fix', 'keep']);
  await s.tap(100, GO);
  s.flow.refusals.push({ ok: false, error: '저장 실패' });
  assert.equal(await s.tap(100, FIX_ONE), '저장 실패');
  assert.equal(await s.tap(100, FIX_ONE), undefined);
  assert.equal(s.flow.rejections.length, 2);
});

test('an approval settled in the dashboard meanwhile ends the message', async (t) => {
  const s = await deciding(t, ['fix', 'keep']);
  await s.tap(100, GO);
  const sure = s.bot.button(100, FIX_ONE);
  s.run.decide('approve');
  await settle();
  assert.match(s.html(), /대시보드에서 승인함\.$/);
  assert.equal(s.bot.screen(100)!.keyboard, null);
  assert.equal(await s.pressData(sure, 100), '이미 승인한 항목입니다');
  assert.deepEqual([s.flow.rejections, s.saved()[0].done], [[], true]);
});
