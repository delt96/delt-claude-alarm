import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlowRun, StepNode } from '../src/flow/types.js';
import {
  CHAT_TEXT, chatFile, chatText, chatTurn, drawChat, drawChatEnd, readChatPress,
  type ChatEnd, type ChatSheet, type ChatView,
} from '../src/hub/chat-message.js';
import { visibleLength, type Keyboard } from '../src/hub/telegram-doc.js';

const TOKEN = '0123456789abcdef';
const START: ChatView = { at: 'start' };

const node = (id: string, kind: StepNode['kind'], label: string): StepNode => ({ id, kind, label, x: 0, y: 0 });
const ai = (text: string, at: number, nodeId = 'talk') => ({ nodeId, role: 'ai' as const, text, at, attemptId: 'a' });
const user = (text: string, at: number, nodeId = 'talk') => ({ nodeId, role: 'user' as const, text, at, attemptId: '' });

type Over = { chat?: FlowRun['chat']; startedAt?: number; nodes?: StepNode[]; defName?: string; repoId?: string };

function runOf({ chat = [ai('무엇을 만들까요?', 110)], startedAt = 100, nodes, defName = '내 작업 방식', repoId = 'sample-repo' }: Over = {}): FlowRun {
  const all = nodes ?? [node('talk', 'chat', '요구 정리'), node('plan', 'write', '계획 작성'), node('back', 'write', '되돌아온 곳')];
  return {
    id: 'run1', defId: 'mine', defName, repoId, chat,
    steps: { talk: { status: 'waiting', startedAt }, plan: { status: 'pending' } },
    definition: {
      id: 'mine', name: defName, preset: false, nodes: all,
      edges: [
        { from: 'talk', to: 'back', kind: 'reject' },
        ...all.slice(1, 2).map((to) => ({ from: all[0].id, to: to.id, kind: 'next' as const })),
        ...all.slice(2).map((to) => ({ from: all[1].id, to: to.id, kind: 'next' as const })),
      ],
    },
  } as unknown as FlowRun;
}

const sheetOf = (run: FlowRun, over: Partial<ChatSheet> = {}): ChatSheet =>
  ({ token: TOKEN, gen: 1, nodeId: 'talk', turn: chatTurn(run, 'talk'), ...over });
const draw = (run: FlowRun, view: ChatView = START, over: Partial<ChatSheet> = {}) => drawChat(run, sheetOf(run, over), view, 'ko');
const labels = (keyboard: Keyboard) => keyboard.map((row) => row.map(({ text }) => text));
const actions = (keyboard: Keyboard) => keyboard.map((row) => row.map(({ callback_data }) => readChatPress(callback_data)!.action));

const HEAD = '<b>[내 작업 방식] 대화 답을 기다립니다</b>\nsample-repo · 요구 정리';
const ENDED_HEAD = '<b>[내 작업 방식]</b>\nsample-repo · 요구 정리';
const LONG = Array.from({ length: 600 }, (_, i) => `${i + 1}번째 줄 내용입니다 🙂`).join('\n');
const ENDS: ChatEnd[] = [
  { state: 'confirmed', via: 'telegram' },
  { state: 'confirmed', via: 'dashboard' },
  { state: 'replied', via: 'telegram' },
  { state: 'replied', via: 'dashboard' },
  { state: 'stopped' },
  { state: 'failed', stopText: 'routine.failure' },
];
const STATUS = [
  '✅ 텔레그램에서 대화 확정함.',
  '✅ 대시보드에서 대화 확정함.',
  '💬 텔레그램에서 답장함.',
  '💬 대시보드에서 답장함.',
  '실행이 중단되어 대화를 마쳤습니다.',
  '진행하지 못했습니다: 실패해서 멈췄습니다',
];

test('the turn is the last AI message of this visit of this step', () => {
  const chat = [ai('이전 방문', 50), user('답', 105), ai('첫 질문', 110), user('답', 120), ai('두 번째', 130), ai('다른 단계', 140, 'other')];
  assert.equal(chatTurn(runOf({ chat }), 'talk'), 4);
  assert.equal(chatTurn(runOf({ chat: [ai('시각이 같음', 100)] }), 'talk'), 0);
  assert.equal(chatTurn(runOf({ chat: [ai('이전 방문', 50), ai('다른 단계', 140, 'other')] }), 'talk'), null);
  assert.equal(chatTurn(runOf({ chat: [] }), 'talk'), null);
  assert.equal(chatTurn(runOf(), 'plan'), null);
  assert.equal(chatTurn(runOf(), 'nowhere'), null);
});

test('a short message shows whole with only the button that confirms', () => {
  const { html, keyboard } = draw(runOf({ chat: [ai('**무엇**을 만들까요? <태그> & 값', 110)] }));
  assert.equal(html, `${HEAD}\n\n<b>무엇</b>을 만들까요? &lt;태그&gt; &amp; 값`);
  assert.deepEqual(labels(keyboard), [['✅ 대화 확정']]);
  assert.deepEqual(actions(keyboard), [['ok']]);
});

test('a long message is cut, says so and offers the whole text', () => {
  const { html, keyboard } = draw(runOf({ chat: [ai(LONG, 110)] }));
  assert.ok(html.startsWith(`${HEAD}\n\n1번째 줄`));
  assert.ok(html.endsWith('\n\n글이 길어 앞부분만 보였습니다. 아래 버튼으로 전문을 확인하세요.'));
  assert.ok(!html.includes('600번째'));
  assert.ok(html.isWellFormed());
  // What is left is for the status line that is added later.
  assert.ok(visibleLength(html) > 3000 && visibleLength(html) <= 3700);
  assert.deepEqual(labels(keyboard), [['✅ 대화 확정'], ['📖 전문 보기', '📎 파일 받기']]);
  assert.deepEqual(actions(keyboard), [['ok'], ['full', 'file']]);
});

test('before the AI has spoken the message says how to start', () => {
  const run = runOf({ chat: [ai('이전 방문', 50)] });
  for (const view of [START, { at: 'full', page: 0 } as const]) {
    const { html, keyboard } = draw(run, view);
    assert.equal(html, `${HEAD}\n\n대화를 시작하려면 이 메시지에 답장하세요. 바로 확정할 수도 있습니다.`);
    assert.deepEqual(actions(keyboard), [['ok']]);
  }
});

test('the whole text is read page by page', () => {
  const run = runOf({ chat: [ai(LONG, 110)] });
  const first = draw(run, { at: 'full', page: 0 });
  const total = Number(/^1\/(\d+)$/.exec(first.keyboard[0][0].text)![1]);
  assert.ok(total > 2);
  assert.deepEqual(labels(first.keyboard), [[`1/${total}`, '다음 ▶'], ['대화 화면으로']]);
  assert.deepEqual(actions(first.keyboard), [['nop', { page: 1 }], ['back']]);

  const middle = draw(run, { at: 'full', page: 1 });
  assert.deepEqual(labels(middle.keyboard), [['◀ 이전', `2/${total}`, '다음 ▶'], ['대화 화면으로']]);
  assert.deepEqual(actions(middle.keyboard), [[{ page: 0 }, 'nop', { page: 2 }], ['back']]);

  const last = draw(run, { at: 'full', page: total - 1 });
  assert.deepEqual(labels(last.keyboard), [['◀ 이전', `${total}/${total}`], ['대화 화면으로']]);
  assert.ok(last.html.includes('600번째'));

  let all = '';
  for (let page = 0; page < total; page++) {
    const { html } = draw(run, { at: 'full', page });
    assert.ok(html.startsWith(`${HEAD}\n\n`));
    assert.ok(visibleLength(html) <= 4000);
    all += `${html.slice(HEAD.length + 2)}\n`;
  }
  assert.equal(all, `${LONG}\n`);

  assert.deepEqual(draw(run, { at: 'full', page: 9999 }), last);
  assert.deepEqual(draw(run, { at: 'full', page: -3 }), first);
});

test('confirming is asked again and names the next step', () => {
  const run = runOf();
  const { html, keyboard } = draw(run, { at: 'confirm' });
  assert.equal(html, `${HEAD}\n\n이 단계의 대화를 확정할까요? 확정하면 대화를 정리해 계획 작성 단계로 넘어갑니다.`);
  assert.deepEqual(labels(keyboard), [['✅ 대화 확정', '◀ 돌아가기']]);
  assert.deepEqual(actions(keyboard), [['c_ok', 'back']]);
  // The second button is another action than the first, so that one tap twice confirms nothing.
  assert.notDeepEqual(actions(keyboard)[0][0], actions(draw(run).keyboard)[0][0]);

  const unnamed = runOf({ nodes: [node('talk', 'chat', '요구 정리'), node('plan', 'write', ' ')] });
  assert.match(draw(unnamed, { at: 'confirm' }).html, /plan 단계로 넘어갑니다\.$/);
  const only = runOf({ nodes: [node('talk', 'chat', '요구 정리')] });
  assert.equal(draw(only, { at: 'confirm' }).html, `${HEAD}\n\n이 단계의 대화를 확정할까요? 확정하면 대화를 정리해 루틴을 마칩니다.`);
  // The step can be confirmed before the AI has spoken.
  assert.match(draw(runOf({ chat: [] }), { at: 'confirm' }).html, /확정할까요\?/);
});

test('the buttons carry the token and the generation of the screen', () => {
  const { keyboard } = draw(runOf(), START, { gen: 42 });
  assert.equal(keyboard[0][0].callback_data, `rc:${TOKEN}:42:ok`);
  assert.deepEqual(readChatPress(`rc:${TOKEN}:42:ok`), { token: TOKEN, gen: 42, action: 'ok' });
  for (const action of ['ok', 'c_ok', 'back', 'full', 'file', 'nop']) {
    assert.deepEqual(readChatPress(`rc:${TOKEN}:1:${action}`), { token: TOKEN, gen: 1, action });
  }
  assert.deepEqual(readChatPress(`rc:${TOKEN}:999999:p:9999`), { token: TOKEN, gen: 999999, action: { page: 9999 } });
  for (const data of [
    `rf:${TOKEN}:1:ok`, `rc:${TOKEN}:0:ok`, `rc:${TOKEN}:01:ok`, `rc:${TOKEN}:1234567:ok`, `rc:${TOKEN}:ok`, `rc:${TOKEN}:1:send`,
    `rc:${TOKEN}:1:p:`, `rc:${TOKEN}:1:p:12345`, `rc:${TOKEN}:1:ok:x`, `rc:${TOKEN.slice(1)}:1:ok`, `rc:${TOKEN.toUpperCase()}:1:ok`, '',
  ]) assert.equal(readChatPress(data), null, data);
});

test('the end keeps the message and adds what happened', () => {
  const run = runOf();
  const saved = { nodeId: 'talk', turn: 0 };
  assert.deepEqual(ENDS.map((end) => drawChatEnd(run, saved, end, 'ko')), STATUS.map((status) => `${ENDED_HEAD}\n\n무엇을 만들까요?\n\n${status}`));
  assert.equal(drawChatEnd(run, { nodeId: 'talk', turn: null }, ENDS[4], 'ko'), `${ENDED_HEAD}\n\n${STATUS[4]}`);
  assert.equal(
    drawChatEnd(run, saved, { state: 'failed', stopText: 'routine.needs_person' }, 'en'),
    '<b>[내 작업 방식]</b>\nsample-repo · 요구 정리\n\n무엇을 만들까요?\n\nCould not go on: Needs something from you to go on',
  );
  assert.deepEqual(ENDS.map((end) => drawChatEnd(null, saved, end, 'ko')), STATUS);
});

test('the end shows the text the message was sent with', () => {
  const before = runOf();
  const saved = { nodeId: 'talk', turn: chatTurn(before, 'talk') };
  const answered = runOf({ chat: [...before.chat, user('답', 120), ai('새 질문', 130)] });
  const reentered = runOf({ chat: [...before.chat, ai('다시 들어온 뒤의 글', 530)], startedAt: 500 });
  for (const run of [answered, reentered]) {
    const html = drawChatEnd(run, saved, ENDS[2], 'ko');
    assert.equal(html, `${ENDED_HEAD}\n\n무엇을 만들까요?\n\n${STATUS[2]}`);
    assert.equal(draw(run, { at: 'full', page: 0 }, saved).html, `${HEAD}\n\n무엇을 만들까요?`);
    assert.equal(chatFile(run, 'talk', saved.turn)!.content, '무엇을 만들까요?');
  }
  // A position that holds no AI message of the step draws no text.
  for (const turn of [1, 99]) assert.equal(drawChatEnd(answered, { nodeId: 'talk', turn }, ENDS[4], 'ko'), `${ENDED_HEAD}\n\n${STATUS[4]}`);
});

test('the end cuts a long text where the message did', () => {
  const run = runOf({ chat: [ai(LONG, 110)] });
  const sent = draw(run).html;
  const body = sent.slice(HEAD.length + 2, sent.lastIndexOf('\n\n'));
  for (const [i, end] of ENDS.entries()) {
    assert.equal(drawChatEnd(run, { nodeId: 'talk', turn: 0 }, end, 'ko'), `${ENDED_HEAD}\n\n${body}\n…(줄임)\n\n${STATUS[i]}`);
  }
});

test('every screen fits with very long names', () => {
  const name = '<이름&🙂>\n'.repeat(300);
  const nodes = [node('talk', 'chat', name), node('plan', 'write', name)];
  const run = runOf({ chat: [ai(LONG, 110)], nodes, defName: name, repoId: name });
  for (const language of ['ko', 'en'] as const) {
    for (const view of [START, { at: 'full', page: 0 }, { at: 'full', page: 1 }, { at: 'confirm' }] as ChatView[]) {
      const { html, keyboard } = drawChat(run, sheetOf(run, { gen: 999999 }), view, language);
      assert.ok(visibleLength(html) <= 4000, `${language} ${view.at} ${visibleLength(html)}`);
      assert.ok(html.isWellFormed());
      assert.ok(!html.includes('<이름'));
      assert.ok(keyboard.flat().every(({ callback_data }) => Buffer.byteLength(callback_data) <= 64));
    }
    for (const end of [...ENDS, { state: 'failed', stopText: 'routine.job.pushed_early' } as ChatEnd]) {
      const html = drawChatEnd(run, { nodeId: 'talk', turn: 0 }, end, language);
      assert.ok(visibleLength(html) <= 4000, `${language} ${end.state} ${visibleLength(html)}`);
    }
  }
});

test('the file holds the raw text of the turn', () => {
  const chat = [ai('다른 단계', 105, 'other'), ai('**첫 질문**', 110), user('답', 120), ai('두 번째', 130)];
  const run = runOf({ chat, nodes: [node('talk', 'chat', '요구/정리'), node('plan', 'write', '계획')] });
  assert.deepEqual(chatFile(run, 'talk', 1), { name: '요구정리-turn-1.md', content: '**첫 질문**' });
  assert.deepEqual(chatFile(run, 'talk', 3), { name: '요구정리-turn-2.md', content: '두 번째' });
  assert.equal(chatFile(run, 'talk', 2), null);
  assert.equal(chatFile(run, 'talk', null), null);
});

test('both languages take the same parameters', () => {
  const params = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
  for (const [key, [ko, en]] of Object.entries(CHAT_TEXT)) {
    assert.ok(ko && en, key);
    assert.deepEqual(params(ko), params(en), key);
  }
  assert.equal(chatText('ko', 'aiAnswering'), 'AI 답을 기다리는 중입니다.');
  assert.equal(chatText('en', 'off'), 'Routines are turned off');
});
