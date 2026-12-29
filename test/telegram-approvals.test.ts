import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PushPreview } from '../src/flow/push-preview.js';
import type { FlowRun, Pause, StepNode } from '../src/flow/types.js';
import { approvalEnd, TelegramApprovals } from '../src/hub/telegram-approvals.js';
import type { RoutineFailure, RoutineFlow, RoutineResult, RoutineSeen, RoutineSpot } from '../src/hub/telegram-doc.js';
import { FakeRoutineBot } from './helpers/routine-telegram.js';

const SECRET = '본문에만 있는 계획';
const LONG = Array.from({ length: 600 }, (_, i) => `${i + 1}번째 줄 내용입니다`).join('\n');
const NOTICE = { title: '[내 작업 방식] 승인을 기다립니다', message: 'sample · 계획 승인' };
const GROUP = '그룹 채팅에서는 텔레그램으로 승인할 수 없습니다. 대시보드에서 처리하세요.';
const CHANGED = '화면이 바뀌었습니다. 최신 버튼을 눌러 주세요.';
const DASHBOARD = '작업 루틴에는 대시보드에서 답하세요.';
const NO_DOCUMENT = '문서를 읽지 못했습니다. 대시보드에서 확인하세요.';
const USE_BUTTONS = /^버튼으로 골라 주세요\./;
const APPROVED = '이미 승인한 항목입니다';
const APPROVE = '✅ 승인';
const FULL = '📖 전문 보기';
const FILE = '📎 파일 받기';
const FIX = '✏️ 고칠 점 적기';
const SEND_BACK = '✅ 이대로 되돌리기';
const REWRITE = '✏️ 다시 쓰기';
const CANCEL = '취소';
const PICK = '단계 다시 고르기';
const WRITE_HERE = /이 메시지에 답장\(Reply\)으로 고칠 점을 적어 보내세요\.$/;
const NEED_TEXT = '고칠 점을 글로 적어 답장해 주세요.';
const DRAFT_LOST = '허브가 재시작되어 쓰던 글이 없어졌습니다. 다시 답장해 주세요.';
const SENT_BACK = /↩️ 텔레그램에서 되돌림 → 계획 작성$/;
const UNSENT = /텔레그램에서 쓰던 글은 보내지 않았습니다\.$/;
const BUSY: RoutineFailure = { ok: false, error: '다른 요청을 처리하는 중', why: 'busy' };
const PUSH = '✅ 반영 승인';
const PUSH_SURE = '✅ 반영 승인 확정';
const BACK = '◀ 돌아가기';
const REREAD = '🔄 다시 읽기';
const RETEST = '🔁 최신 main 받아 다시 테스트';
const RETEST_SURE = '✅ 다시 테스트';
const CHECKING = '확인하는 중입니다';
const BLOCKED = /^텔레그램에서는 승인할 수 없습니다\./;
const SURE = /정말 반영\(푸시\)을 승인할까요\?/;
const MOVED = /원격 주소가 바뀐 저장소: sample/;
const APPROVED_HERE = /✅ 텔레그램에서 승인함\.$/;
const REFUSED = '저장소나 원격이 바뀌어 승인하지 않았습니다.';
const RESENT = /새 내용으로 다시 보냈습니다\.$/;
const NOT_RESENT = /새 내용을 보내지 못했습니다\./;
const RESEND = '🔄 새 내용 다시 보내기';
const FOLDER = 'C:/secret/worktree';
const ADDRESS = 'https://example.com/repo.git';

const node = (id: string, kind: StepNode['kind'], label: string, more: Partial<StepNode> = {}): StepNode => ({ id, kind, label, x: 0, y: 0, ...more });

type Told = Parameters<TelegramApprovals['open']>[0];

/** A run that keeps the rules of the engine for approval steps. */
class FakeRun {
  private visit = 0;
  private clock = 100;
  readonly run: FlowRun;

  /** withChat: the approval of the document can go back to two steps instead of one. */
  constructor(private readonly changed: (run: FlowRun) => void, readonly id = 'run1', withChat = false) {
    const nodes = [
      ...(withChat ? [node('talk', 'chat', '대화')] : []),
      node('plan', 'write', '계획 작성'), node('ok', 'approve', '계획 승인', { approve: { reworkTo: 'plan' } }), node('build', 'implement', '구현'),
      node('merge', 'job', '합치기·테스트', { job: { push: false } } as Partial<StepNode>),
      node('ship', 'approve', '반영 승인', { approve: { reworkTo: 'build' } }), node('push', 'job', '반영', { job: { push: true } } as Partial<StepNode>),
    ];
    this.run = {
      id, defId: 'mine', defName: '내 작업 방식', repoId: 'sample', repoKey: 'sample', current: 'ok', status: 'running', chat: [], decisions: [],
      artifacts: [{ id: 'a1', nodeId: 'plan', version: 1, file: 'plan-v1.md', kind: 'doc', active: true, createdAt: 50 }],
      steps: Object.fromEntries(nodes.map(({ id: nodeId }) => [nodeId, { nodeId, status: 'pending' }])),
      definition: {
        id: 'mine', name: '내 작업 방식', preset: false, nodes,
        edges: nodes.slice(1).map((to, i) => ({ from: nodes[i].id, to: to.id, kind: 'next' })),
      },
    } as unknown as FlowRun;
  }

  tell = () => this.changed(structuredClone(this.run));

  pause(pause: Record<string, unknown>, nodeId = this.run.current!): Pause {
    this.run.current = nodeId;
    const step = this.run.steps[nodeId];
    step.status = 'awaiting';
    step.pause = { ...pause, visit: ++this.visit } as unknown as Pause;
    this.tell();
    return step.pause;
  }

  /** What the notice of a new wait carries */
  asks(nodeId = 'ok'): Told {
    const { visit } = this.pause({ kind: 'approve', artifactId: 'a1', artifactVersion: 1 }, nodeId);
    return { runId: this.id, nodeId, visit, artifactId: 'a1', artifactVersion: 1 };
  }

  decide(action: string, more: Partial<FlowRun['decisions'][number]> = {}) {
    const nodeId = this.run.current!;
    const step = this.run.steps[nodeId];
    this.run.decisions.push({ nodeId, visit: step.pause!.visit, action, active: true, at: ++this.clock, ...more });
    delete step.pause;
    step.status = 'done';
    this.tell();
  }

  cancel() {
    this.run.finishedAt = ++this.clock;
    delete this.run.steps[this.run.current!].pause;
    this.tell();
  }
}

type Repo = PushPreview['repos'][number];

const repoOf = (over: Partial<Repo> = {}): Repo => ({
  repoId: 'sample', target: { remote: 'origin', branch: 'main' }, head: 'head1', remote: 'remote1', status: 'not_pushed', targetId: 'target1',
  commits: [{ hash: '1234567890abcdef', subject: '첫 커밋' }], before: [], newUpstream: [], ...over,
});
const seenOf = ({ head, remote, targetId }: Repo) => ({ sample: { head, remote, targetId } });

class FakeFlow implements RoutineFlow {
  /** What stands in the repository now. An approval of a push has to have seen the same. */
  repo = repoOf();
  /** Answers given instead of a preview */
  readonly unread: RoutineFailure[] = [];
  previews = 0;
  readonly retests: RoutineSpot[] = [];
  private held: { arrive(): void; released: Promise<void> } | undefined;
  recovered: Promise<void> = Promise.resolve();
  document: string | null = SECRET;
  readonly runs: FakeRun[] = [];
  readonly approvals: Array<{ spot: RoutineSpot; input: { artifactVersion: number; seen?: unknown } }> = [];
  readonly rejections: Array<{ spot: RoutineSpot; input: { artifactVersion: number; comment: string; reworkTo: string } }> = [];
  /** Answers given instead of what the engine would do */
  readonly refusals: RoutineResult[] = [];

  readRun = (runId: string) => structuredClone(this.runs.find(({ id }) => id === runId)?.run ?? null);
  readArtifact = (_runId: string, artifactId: string) => (artifactId === 'a1' ? this.document : null);

  /** Keeps the next preview from returning until release is called. It shows what stood there when it was asked for. */
  holdPreview() {
    let arrive!: () => void;
    const reached = new Promise<void>((resolve) => { arrive = resolve; });
    const { closed, release } = gate();
    this.held = { arrive, released: closed };
    return { reached, release };
  }

  async pushPreview(): Promise<{ ok: true; preview: PushPreview } | RoutineFailure> {
    this.previews++;
    const answer = this.unread.shift() ?? { ok: true as const, preview: { pushStep: 'push', retest: 'merge', result: null, repos: [structuredClone(this.repo)] } };
    const { held } = this;
    this.held = undefined;
    held?.arrive();
    await held?.released;
    return answer;
  }

  async retest(spot: RoutineSpot): Promise<RoutineResult> {
    this.retests.push(spot);
    return this.settle(spot, 'job_retest', { reworkTo: 'merge' });
  }

  async approve(spot: RoutineSpot, input: { artifactVersion: number; seen?: RoutineSeen }): Promise<RoutineResult> {
    this.approvals.push({ spot, input });
    if (spot.nodeId === 'ship' && this.refusals.length === 0) {
      const saw = input.seen?.sample;
      const { head, remote, targetId, unfinished } = this.repo;
      if (saw?.head !== head || saw.remote !== remote || saw.targetId !== targetId || unfinished) {
        return { ok: false, error: '저장소나 원격이 바뀌어 승인하지 않음', why: 'changed' };
      }
    }
    return this.settle(spot, 'approve');
  }

  async reject(spot: RoutineSpot, input: { artifactVersion: number; comment: string; reworkTo: string }): Promise<RoutineResult> {
    this.rejections.push({ spot, input });
    return this.settle(spot, 'reject', { comment: input.comment, reworkTo: input.reworkTo });
  }

  private settle(spot: RoutineSpot, action: string, more = {}): RoutineResult {
    const refusal = this.refusals.shift();
    if (refusal) return refusal;
    const found = this.runs.find(({ id }) => id === spot.runId)!;
    const pause = found.run.steps[spot.nodeId].pause;
    if (pause?.kind !== 'approve' || pause.visit !== spot.visit) return { ok: false, error: '승인을 기다리는 정지가 아님' };
    found.decide(action, { via: 'telegram', ...more });
    return { ok: true };
  }

  private never(): never {
    throw new Error('not a part of an approval');
  }
  openRuns = () => this.never();
  chatSend = () => this.never();
  chatConfirm = () => this.never();
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

function gate() {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => { release = resolve; });
  return { closed, release };
}

type Saved = Array<Record<string, any>>;

async function setup(t: TestContext, { bot = new FakeRoutineBot() }: { bot?: FakeRoutineBot } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-approvals-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'telegram-approvals.json');
  const flow = new FakeFlow();
  const waits: number[] = [];
  const timers: Array<{ job: () => void; ms: number }> = [];
  const on: { bot: FakeRoutineBot | undefined; flow: FakeFlow | undefined; wait: () => Promise<void> } = { bot, flow, wait: async () => {} };
  const make = () => new TelegramApprovals(file, {
    bot: () => on.bot, flow: () => on.flow, language: () => 'ko', wait: async (ms) => { waits.push(ms); await on.wait(); },
    later: (job, ms) => { timers.push({ job, ms }); },
  });
  let approvals = make();
  let query = 0;
  const pressData = async (data: string, messageId: number | undefined, { from = bot, isPrivate = true } = {}) => {
    const queryId = `q${++query}`;
    await approvals.press({ queryId, data, messageId, isPrivate, bot: from });
    return bot.answers.find((a) => a.queryId === queryId)?.text;
  };
  return {
    file, flow, bot, on, waits, timers, pressData,
    newRun(id?: string, withChat?: boolean) {
      const run = new FakeRun((changed) => approvals.runChanged(changed), id, withChat);
      flow.runs.push(run);
      return run;
    },
    open: (approval: Told) => approvals.open(approval, NOTICE),
    reply: (messageId: number, over: Partial<Parameters<TelegramApprovals['reply']>[0]> = {}) =>
      approvals.reply({ messageId, buttons: [], incomingId: 900, text: '고칠 점', isPrivate: true, bot, ...over }),
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')).messages as Saved,
    tap: (messageId: number, label: string) => pressData(bot.button(messageId, label), messageId),
    /** What was sent as an answer under a reply */
    told: () => bot.sent.filter((m) => m.replyTo !== undefined).map((m) => m.html),
    /** The messages that ask to confirm a comment, by number */
    confirms: () => bot.sent.filter((m) => m.replyTo !== undefined && m.keyboard).map((m) => m.messageId),
    labels: (messageId: number) => bot.screen(messageId)!.keyboard?.flat().map((b) => b.text),
    /** The approval messages sent, by number */
    asked: (of = bot) => of.sent.filter((m) => m.replyTo === undefined).map((m) => m.messageId),
    get approvals() { return approvals; },
    /** The former object is left behind with whatever it still waits for. */
    restart() { approvals = make(); return approvals.reconcile(); },
    /** Of the object that is used now */
    reconcile: () => approvals.reconcile(),
  };
}

async function waiting(t: TestContext, { withChat, ...options }: Parameters<typeof setup>[1] & { withChat?: boolean } = {}) {
  const s = await setup(t, options);
  const run = s.newRun(undefined, withChat);
  const approval = run.asks();
  await s.open(approval);
  return { ...s, run, approval };
}

/** Message 100 asks for a reply. */
async function writing(t: TestContext, options?: Parameters<typeof waiting>[1]) {
  const s = await waiting(t, options);
  await s.tap(100, FIX);
  return s;
}

/** Message 101 asks whether the comment is to be sent. */
async function written(t: TestContext, over?: Parameters<Awaited<ReturnType<typeof setup>>['reply']>[1]) {
  const s = await writing(t);
  await s.reply(100, over);
  assert.deepEqual(s.confirms(), [101]);
  return s;
}

test('a document is approved with one press', async (t) => {
  const s = await waiting(t);
  assert.deepEqual(s.asked(), [100]);
  assert.match(s.bot.sent[0].html, new RegExp(SECRET));
  assert.deepEqual(s.saved().map(({ messageId, pendingSend, kind }) => [messageId, pendingSend, kind]), [[100, undefined, 'doc']]);
  await s.open(s.approval);
  await s.approvals.reconcile();
  assert.deepEqual(s.asked(), [100]);

  assert.equal(await s.tap(100, APPROVE), undefined);
  assert.deepEqual(s.flow.approvals, [{ spot: { runId: 'run1', nodeId: 'ok', visit: 1 }, input: { artifactVersion: 1 } }]);
  assert.match(s.bot.screen(100)!.html, /✅ 텔레그램에서 승인함\.$/);
  assert.equal(s.bot.screen(100)!.keyboard, null);
  assert.equal(s.saved()[0].done, true);
});

test('a second press does nothing but say so', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  const answers = await Promise.all([s.pressData(button, 100), s.pressData(button, 100)]);
  assert.deepEqual(answers, [undefined, APPROVED]);
  assert.equal(await s.pressData(button, 100), APPROVED);
  assert.equal(s.flow.approvals.length, 1);
  assert.equal(s.bot.edits.length, 1);
});

test('the entry is saved before anything is awaited', async (t) => {
  const s = await setup(t);
  const approval = s.newRun().asks();
  const opened = s.open(approval);
  assert.equal(s.saved()[0].pendingSend, true);
  assert.deepEqual(s.bot.sent, []);
  await opened;
});

test('the state file holds no text, path, address or token', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push({ ok: false, error: 'C:/secret/repo https://example.com/repo.git' });
  await s.tap(100, APPROVE);
  await s.reply(100, { text: '사용자가 쓴 글' });
  await s.tap(100, FULL);
  const text = fs.readFileSync(s.file, 'utf8');
  for (const word of [SECRET, '사용자가 쓴 글', '내 작업 방식', '계획 승인', 'secret', 'example.com', 'plan-v1.md']) assert.ok(!text.includes(word), word);
  assert.deepEqual(Object.keys(s.saved()[0]).sort(), [
    'artifactId', 'artifactVersion', 'bot', 'gen', 'kind', 'messageId', 'nodeId', 'runId', 'token', 'view', 'visit',
  ]);
});

test('the end of an approval is told apart by its own decision', () => {
  const run = new FakeRun(() => {});
  const { nodeId, visit } = run.asks();
  const end = () => approvalEnd(run.run, { nodeId, visit });
  assert.equal(end(), null);
  assert.deepEqual(approvalEnd(null, { nodeId, visit }), { state: 'stopped' });

  run.pause({ kind: 'failure', error: 'C:/secret' });
  assert.deepEqual(end(), { state: 'failed', stopText: 'routine.failure' });
  run.pause({ kind: 'approve', artifactId: 'a2', artifactVersion: 2 });
  assert.deepEqual(end(), { state: 'failed', stopText: 'routine.approve' });
  run.cancel();
  assert.deepEqual(end(), { state: 'stopped' });

  const settled = (action: string, more = {}) => {
    run.run.decisions = [
      { nodeId, visit: visit + 1, action: 'approve', active: true, at: 1 }, { nodeId: 'plan', visit, action: 'reject', active: true, at: 1 },
      { nodeId, visit, action, active: false, at: 1, ...more },
    ];
    return end();
  };
  assert.deepEqual(settled('approve'), { state: 'approved', via: 'dashboard' });
  assert.deepEqual(settled('reject', { reworkTo: 'plan', via: 'telegram' }), { state: 'rejected', via: 'telegram', reworkTo: 'plan' });
  assert.deepEqual(settled('job_retest', { reworkTo: 'build' }), { state: 'retested', via: 'dashboard' });
  assert.deepEqual(settled('approval_lapsed'), { state: 'stopped' });
});

for (const [name, act, shown, already] of [
  ['approved in the dashboard', (run: FakeRun) => run.decide('approve'), /대시보드에서 승인함\.$/, APPROVED],
  ['sent back in the dashboard', (run: FakeRun) => run.decide('reject', { reworkTo: 'plan' }), /대시보드에서 되돌림 → 계획 작성$/, '이미 되돌린 항목입니다'],
  ['stopped', (run: FakeRun) => run.cancel(), /실행이 중단되어 승인을 마쳤습니다\.$/, '이미 중단된 실행입니다'],
  ['turned into another stop', (run: FakeRun) => { run.pause({ kind: 'failure', error: 'C:/secret' }); }, /진행하지 못했습니다: 실패해서 멈췄습니다$/, '이미 지난 승인입니다'],
] as const) {
  test(`an approval ${name} shows it and takes no press or reply`, async (t) => {
    const s = await waiting(t);
    const button = s.bot.button(100, APPROVE);
    act(s.run);
    await settle();
    assert.match(s.bot.screen(100)!.html, shown);
    assert.equal(s.bot.screen(100)!.keyboard, null);
    assert.equal(await s.pressData(button, 100), already);
    await s.reply(100);
    assert.deepEqual(s.told(), [already]);
    assert.deepEqual(s.flow.approvals, []);
    assert.ok(s.approvals.owns(100, '1:111') && s.approvals.ownsButton(button, '1:111'));
    assert.ok(!s.approvals.owns(100, '1:222') && !s.approvals.ownsButton(button, '1:222'));
  });
}

test('an approval that is asked again has a message of its own', async (t) => {
  const s = await waiting(t);
  const old = s.bot.button(100, APPROVE);
  s.run.decide('reject', { reworkTo: 'plan' });
  s.run.run.decisions[0].active = false;
  await s.open(s.run.asks());
  const second = s.asked()[1];
  assert.equal(await s.pressData(old, 100), '이미 되돌린 항목입니다');
  await s.tap(second, APPROVE);
  assert.deepEqual(s.flow.approvals.map(({ spot }) => spot.visit), [2]);
});

test('a long document is read page by page, and an older screen has no working buttons', async (t) => {
  const s = await setup(t);
  s.flow.document = LONG;
  await s.open(s.newRun().asks());
  const [start, approve] = [s.bot.screen(100)!.html, s.bot.button(100, APPROVE)];
  await s.tap(100, FULL);
  const first = s.bot.screen(100)!.html;
  assert.match(first, /1번째 줄/);
  await s.tap(100, '다음 ▶');
  assert.notEqual(s.bot.screen(100)!.html, first);
  const edits = s.bot.edits.length;
  await s.tap(100, s.bot.screen(100)!.keyboard![0][1].text);
  assert.equal(s.bot.edits.length, edits);
  await s.tap(100, '◀ 이전');
  assert.equal(s.bot.screen(100)!.html, first);

  assert.equal(await s.pressData(approve, 100), CHANGED);
  // Made up for the generation of now, but on the wrong screen
  const back = s.bot.button(100, '승인 화면으로');
  for (const action of ['ok', 'fix', 'file', 'c_ok', 'c_fix', 'retest', 's:0']) {
    assert.equal(await s.pressData(back.replace(/back$/, action), 100), CHANGED, action);
  }
  assert.equal(s.bot.screen(100)!.html, first);
  await s.pressData(back, 100);
  assert.equal(s.bot.screen(100)!.html, start);
  // The same screen again, but the button of its first showing
  assert.equal(await s.pressData(approve, 100), CHANGED);
  assert.equal(await s.pressData(s.bot.button(100, APPROVE).replace(/ok$/, 'p:1'), 100), CHANGED);
  assert.deepEqual(s.flow.approvals, []);
  await s.tap(100, APPROVE);
  assert.equal(s.flow.approvals.length, 1);
});

test('the document goes out as a file', async (t) => {
  const s = await waiting(t);
  assert.equal(await s.tap(100, FILE), undefined);
  assert.deepEqual(s.bot.files, [{ filename: '계획 작성-v1.md', content: SECRET, caption: undefined, replyTo: 100 }]);
  s.bot.fail('document');
  assert.equal(await s.tap(100, FILE), '파일을 보내지 못했습니다');
  assert.equal(s.saved()[0].gen, 1);
});

test('a document that cannot be read leaves the screen as it is', async (t) => {
  const s = await waiting(t);
  s.flow.document = null;
  assert.equal(await s.tap(100, FULL), NO_DOCUMENT);
  assert.equal(await s.tap(100, FILE), NO_DOCUMENT);
  assert.deepEqual([s.bot.edits, s.bot.files, s.saved()[0].gen], [[], [], 1]);
  await s.tap(100, APPROVE);
  assert.equal(s.flow.approvals.length, 1);
});

test('a comment sends the run back once it is confirmed', async (t) => {
  const s = await waiting(t);
  await s.reply(100);
  assert.match(s.told()[0], USE_BUTTONS);
  await s.tap(100, FIX);
  assert.match(s.bot.screen(100)!.html, WRITE_HERE);
  assert.deepEqual(s.labels(100), [CANCEL]);
  await s.reply(100, { text: '제목을 <고친다>' });

  const [confirm] = s.confirms();
  assert.equal(s.bot.sent.at(-1)!.replyTo, 900);
  assert.match(s.bot.screen(confirm)!.html, /되돌릴 단계: 계획 작성[^]*제목을 &lt;고친다&gt;$/);
  assert.deepEqual(s.flow.rejections, []);
  assert.deepEqual(s.saved()[0].view, { at: 'reject_confirm', reworkTo: 'plan', confirmMessageId: confirm });
  const button = s.bot.button(confirm, SEND_BACK);
  assert.deepEqual(await Promise.all([s.pressData(button, confirm), s.pressData(button, confirm)]), [undefined, '이미 되돌린 항목입니다']);
  assert.deepEqual(s.flow.rejections, [
    { spot: { runId: 'run1', nodeId: 'ok', visit: 1 }, input: { artifactVersion: 1, comment: '제목을 <고친다>', reworkTo: 'plan' } },
  ]);
  for (const id of [100, confirm]) {
    assert.match(s.bot.screen(id)!.html, SENT_BACK);
    assert.equal(s.bot.screen(id)!.keyboard, null);
  }
  assert.equal(s.saved()[0].done, true);
  assert.ok(s.approvals.owns(confirm, '1:111'));
  await s.reply(confirm);
  assert.equal(s.told().at(-1), '이미 되돌린 항목입니다');
});

test('with several steps one is picked first and can be picked again', async (t) => {
  const s = await writing(t, { withChat: true });
  assert.deepEqual(s.labels(100), ['대화', '계획 작성 (기본)', '◀ 돌아가기']);
  await s.reply(100);
  assert.match(s.told()[0], USE_BUTTONS);
  const plan = s.bot.button(100, '계획 작성 (기본)');
  assert.equal(await s.pressData(plan.replace(/s:1$/, 's:2'), 100), CHANGED);
  await s.pressData(plan, 100);
  assert.match(s.bot.screen(100)!.html, /되돌릴 단계: 계획 작성/);
  assert.deepEqual(s.labels(100), [PICK, CANCEL]);

  // Picking again also takes back a comment that waits for its confirmation.
  await s.reply(100);
  const [first] = s.confirms();
  const old = s.bot.button(first, SEND_BACK);
  await s.tap(100, PICK);
  assert.equal(s.bot.screen(first)!.keyboard, null);
  await s.pressData(old, first);
  await s.tap(100, '대화');
  await s.reply(100, { text: '다시 이야기하자' });
  await s.tap(s.confirms()[1], SEND_BACK);
  assert.deepEqual(s.flow.rejections.map(({ input }) => input), [{ artifactVersion: 1, comment: '다시 이야기하자', reworkTo: 'talk' }]);
});

for (const [name, cancel] of [
  ['under the comment', (s: Awaited<ReturnType<typeof written>>) => s.tap(101, CANCEL)],
  ['on the approval', (s: Awaited<ReturnType<typeof written>>) => s.tap(100, CANCEL)],
] as const) {
  test(`canceling ${name} goes back to the approval`, async (t) => {
    const s = await written(t);
    const old = s.bot.button(101, SEND_BACK);
    // The button that is left when its removal fails has to be dead as well.
    s.bot.fail('edit');
    await cancel(s);
    assert.ok(s.bot.screen(101)!.keyboard);
    assert.ok(s.labels(100)!.includes(APPROVE));
    await s.pressData(old, 101);
    assert.equal(s.bot.screen(101)!.keyboard, null);
    await s.reply(100);
    assert.match(s.told().at(-1)!, USE_BUTTONS);
    assert.deepEqual(s.flow.rejections, []);
    await s.tap(100, APPROVE);
    assert.equal(s.flow.approvals.length, 1);
    assert.doesNotMatch(s.bot.screen(100)!.html, UNSENT);
  });
}

test('canceling before anything is written goes back to the approval', async (t) => {
  const s = await writing(t);
  const approval = s.bot.sent[0].html;
  await s.tap(100, CANCEL);
  assert.equal(s.bot.screen(100)!.html, approval);
});

test('a comment can be written again', async (t) => {
  const s = await written(t, { text: '처음 글' });
  const old = s.bot.button(101, SEND_BACK);
  await s.tap(101, REWRITE);
  assert.match(s.bot.screen(101)!.html, /처음 글/);
  assert.equal(s.bot.screen(101)!.keyboard, null);
  assert.match(s.bot.screen(100)!.html, WRITE_HERE);
  await s.pressData(old, 101);
  assert.equal(s.flow.rejections.length, 0);
  await s.reply(100, { text: '새 글' });
  await s.pressData(old, 101);
  await s.tap(s.confirms()[1], SEND_BACK);
  assert.deepEqual(s.flow.rejections.map(({ input }) => input.comment), ['새 글']);
});

test('of two replies the later one counts', async (t) => {
  const s = await writing(t);
  await Promise.all([s.reply(100, { text: '처음 글' }), s.reply(100, { text: '나중 글', incomingId: 901 })]);
  const [first, second] = s.confirms();
  assert.equal(s.bot.screen(first)!.keyboard, null);
  assert.deepEqual(s.bot.sent.filter((m) => m.replyTo !== undefined).map((m) => m.replyTo), [900, 901]);
  await s.reply(second);
  assert.match(s.told().at(-1)!, USE_BUTTONS);
  await s.tap(second, SEND_BACK);
  assert.deepEqual(s.flow.rejections.map(({ input }) => input.comment), ['나중 글']);
});

test('a second reply whose confirmation cannot be sent takes back the first one too', async (t) => {
  const s = await written(t, { text: '처음 글' });
  const old = s.bot.button(101, SEND_BACK);
  s.bot.fail('send');
  await s.reply(100, { text: '나중 글' });
  assert.deepEqual(s.saved()[0].view, { at: 'reject_input', reworkTo: 'plan' });
  assert.equal(s.bot.screen(101)!.keyboard, null);
  await s.pressData(old, 101);
  assert.deepEqual(s.flow.rejections, []);
  await s.tap(100, CANCEL);
  assert.ok(s.labels(100)!.includes(APPROVE));
});

test('buttons only work on the message they belong to', async (t) => {
  const s = await written(t);
  const [send, cancel] = [s.bot.button(101, SEND_BACK), s.bot.button(100, CANCEL)];
  assert.equal(await s.pressData(send, 100), CHANGED);
  assert.equal(await s.pressData(cancel, 101), CHANGED);
  await s.pressData(send, 555);
  assert.deepEqual(s.bot.expired.map(({ messageId }) => messageId), [555]);
  assert.equal(await s.pressData(cancel.replace(/back$/, 'ok'), 100), CHANGED);
  assert.deepEqual([s.flow.rejections, s.flow.approvals, s.saved()[0].view.at], [[], [], 'reject_confirm']);
  await s.pressData(send, 101);
  assert.equal(s.flow.rejections.length, 1);
});

test('a reply without text is asked for in text, and a photo with a caption only gives its caption', async (t) => {
  const s = await writing(t);
  await s.reply(100, { text: '', photo: { fileId: 'p' } });
  await s.reply(100, { text: ' \n ' });
  assert.deepEqual(s.told(), [NEED_TEXT, NEED_TEXT]);
  assert.deepEqual(s.confirms(), []);
  await s.reply(100, { text: '사진처럼 고친다', photo: { fileId: 'p' } });
  const [confirm] = s.confirms();
  assert.match(s.bot.screen(confirm)!.html, /사진은 전달하지 않습니다/);
  assert.deepEqual(s.bot.downloads, []);
  await s.tap(confirm, SEND_BACK);
  assert.equal(s.flow.rejections[0].input.comment, '사진처럼 고친다');
});

test('a long comment is only shortened on the screen', async (t) => {
  const comment = '가나다라'.repeat(1024);
  const s = await written(t, { text: comment });
  assert.ok(!s.bot.screen(101)!.html.includes(comment));
  assert.match(s.bot.screen(101)!.html, /글이 길어 앞부분만 보였습니다/);
  await s.tap(101, SEND_BACK);
  assert.equal(s.flow.rejections[0].input.comment, comment);
});

test('a rejection the engine refuses says why and can be pressed again', async (t) => {
  const s = await written(t);
  const button = s.bot.button(101, SEND_BACK);
  s.flow.refusals.push({ ok: false, error: '저장 실패' }, BUSY, BUSY, BUSY, BUSY);
  assert.equal(await s.pressData(button, 101), '저장 실패');
  assert.equal(await s.pressData(button, 101), '잠시 뒤 다시 눌러 주세요');
  assert.equal(s.bot.edits.length, 2);
  await s.pressData(button, 101);
  assert.equal(s.flow.rejections.length, 6);
  assert.ok(s.flow.rejections.every(({ input }) => input.comment === '고칠 점'));
  assert.match(s.bot.screen(101)!.html, SENT_BACK);
});

test('after a restart the comment has to be written again', async (t) => {
  const s = await written(t, { text: '사용자가 쓴 글' });
  assert.ok(!fs.readFileSync(s.file, 'utf8').includes('사용자가 쓴 글'));
  const button = s.bot.button(101, SEND_BACK);
  await s.restart();
  assert.equal(await s.pressData(button, 101), DRAFT_LOST);
  assert.deepEqual(s.bot.screen(101), { html: DRAFT_LOST, keyboard: null });
  assert.match(s.bot.screen(100)!.html, WRITE_HERE);
  await s.pressData(button, 101);
  assert.equal(s.flow.rejections.length, 0);
  await s.reply(100, { text: '다시 쓴 글' });
  await s.tap(s.confirms()[1], SEND_BACK);
  assert.equal(s.flow.rejections[0].input.comment, '다시 쓴 글');
});

test('after a restart canceling still works', async (t) => {
  const s = await written(t);
  await s.restart();
  await s.tap(101, CANCEL);
  assert.deepEqual(s.bot.screen(101), { html: CHANGED, keyboard: null });
  assert.ok(s.labels(100)!.includes(APPROVE));
});

test('an approval settled in the dashboard while a comment is written says that it was not sent', async (t) => {
  const early = await writing(t);
  early.run.decide('approve');
  await settle();
  assert.match(early.bot.screen(100)!.html, /대시보드에서 승인함\.\n/);
  assert.match(early.bot.screen(100)!.html, UNSENT);
  await early.reply(100);
  assert.deepEqual(early.told(), [APPROVED]);

  const late = await written(t);
  const button = late.bot.button(101, SEND_BACK);
  late.run.decide('reject', { reworkTo: 'plan' });
  await settle();
  for (const id of [100, 101]) {
    assert.match(late.bot.screen(id)!.html, /대시보드에서 되돌림 → 계획 작성\n/);
    assert.match(late.bot.screen(id)!.html, UNSENT);
    assert.equal(late.bot.screen(id)!.keyboard, null);
  }
  assert.equal(await late.pressData(button, 101), '이미 되돌린 항목입니다');
  assert.deepEqual(late.flow.rejections, []);
});

test('an approval settled while the confirmation is being sent shows the result on both messages', async (t) => {
  const s = await writing(t);
  const held = s.bot.hold('send');
  const replied = s.reply(100);
  await held.reached;
  s.run.decide('approve');
  held.release();
  await replied;
  for (const id of [100, 101]) assert.match(s.bot.screen(id)!.html, UNSENT);
  assert.equal(s.saved()[0].done, true);
});

test('an approval settled while the former confirmation is closed asks for no other one', async (t) => {
  const s = await written(t);
  const held = s.bot.hold('edit');
  const replied = s.reply(100, { text: '나중 글' });
  await held.reached;
  s.run.decide('approve');
  held.release();
  await replied;
  assert.deepEqual(s.confirms(), [101]);
  assert.match(s.bot.screen(100)!.html, UNSENT);
});

test('the result is shown again on both messages when one of them could not be edited', async (t) => {
  for (const failing of [1, 2]) {
    const s = await written(t);
    if (failing === 2) {
      const held = s.bot.hold('edit');
      const pressed = s.tap(101, SEND_BACK);
      await held.reached;
      s.bot.fail('edit');
      held.release();
      await pressed;
    } else {
      s.bot.fail('edit');
      await s.tap(101, SEND_BACK);
    }
    assert.equal(s.saved()[0].done, undefined);
    await s.restart();
    for (const id of [100, 101]) assert.match(s.bot.screen(id)!.html, SENT_BACK);
    assert.equal(s.saved()[0].done, true);
    assert.equal(s.flow.rejections.length, 1);
  }
});

for (const [name, fault] of [
  ['did not go out', (s: Awaited<ReturnType<typeof setup>>) => s.bot.fail('send')],
  ['went out without an answer', (s: Awaited<ReturnType<typeof setup>>) => s.bot.lose('send')],
] as const) {
  test(`when the confirmation ${name} the reply is still asked for`, async (t) => {
    const s = await writing(t);
    fault(s);
    const before = s.saved();
    await s.reply(100, { text: '처음 글' });
    assert.deepEqual(s.saved(), before);
    const [lost] = s.confirms();
    if (lost !== undefined) await s.tap(lost, SEND_BACK);
    await s.reply(100, { text: '나중 글' });
    if (lost !== undefined) await s.pressData(s.bot.sent.find((m) => m.messageId === lost)!.keyboard![0][0].callback_data, lost);
    assert.equal(s.flow.rejections.length, 0);
    await s.tap(s.confirms().at(-1)!, SEND_BACK);
    assert.deepEqual(s.flow.rejections.map(({ input }) => input.comment), ['나중 글']);
  });
}

test('replies and confirmations of a chat that is no longer set, or of a bot turned off, are dropped', async (t) => {
  for (const next of [undefined, new FakeRoutineBot({ key: '1:222' })]) {
    const reply = await writing(t);
    reply.on.bot = next;
    await reply.reply(100);
    assert.deepEqual(reply.told(), []);
    assert.equal(reply.saved()[0].view.at, 'reject_input');

    const recovering = await written(t);
    const recovery = gate();
    recovering.flow.recovered = recovery.closed;
    const waited = recovering.reply(100, { text: '나중 글' });
    await settle();
    recovering.on.bot = next;
    recovery.release();
    await waited;
    // The comment that already waits for its confirmation is not taken back by such a reply.
    assert.deepEqual([recovering.confirms(), recovering.saved()[0].view.at], [[101], 'reject_confirm']);

    const closing = await written(t);
    const edit = closing.bot.hold('edit');
    const second = closing.reply(100, { text: '나중 글' });
    await edit.reached;
    closing.on.bot = next;
    edit.release();
    await second;
    assert.deepEqual([closing.confirms(), closing.saved()[0].view.at], [[101], 'reject_input']);

    const sending = await writing(t);
    const send = sending.bot.hold('send');
    const replied = sending.reply(100);
    await send.reached;
    sending.on.bot = next;
    send.release();
    await replied;
    assert.equal(sending.saved()[0].view.at, 'reject_input');
    sending.on.bot = sending.bot;
    await sending.tap(101, SEND_BACK);
    assert.deepEqual(sending.flow.rejections, []);

    const pressed = await written(t);
    const button = pressed.bot.button(101, SEND_BACK);
    const edits = pressed.bot.edits.length;
    pressed.on.bot = next;
    await pressed.pressData(button, 101);
    assert.deepEqual([pressed.flow.rejections, pressed.bot.edits.length], [[], edits]);
    // Turned off, the message waits for the bot to come back. In another chat it is over.
    pressed.on.bot = pressed.bot;
    await pressed.pressData(button, 101);
    assert.equal(pressed.flow.rejections.length, next ? 0 : 1);

    const busy = await written(t);
    busy.flow.refusals.push(BUSY);
    busy.on.wait = async () => { busy.on.bot = next; };
    await busy.tap(101, SEND_BACK);
    assert.equal(busy.flow.rejections.length, 1);
    assert.match(busy.bot.screen(101)!.html, /고칠 점/);
  }
});

test('a confirmation that turns out to be in a group is emptied with the approval', async (t) => {
  const s = await writing(t);
  s.bot.sentToPrivate = false;
  await s.reply(100, { text: '사용자가 쓴 글' });
  for (const id of [100, 101]) {
    assert.ok(s.bot.screen(id)!.html.endsWith(GROUP));
    assert.equal(s.bot.screen(id)!.keyboard, null);
  }
  assert.equal(s.saved()[0].done, true);
});

test('an approval the engine refuses says why and can be pressed again', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push({ ok: false, error: `저장 실패 ${'가'.repeat(300)}` });
  const reason = await s.tap(100, APPROVE);
  assert.match(reason!, /^저장 실패/);
  assert.equal(reason!.length, 200);
  assert.deepEqual([s.flow.approvals.length, s.waits, s.bot.edits], [1, [], []]);
  await s.tap(100, APPROVE);
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 승인함/);
});

test('a busy run is tried three more times', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push(BUSY, BUSY, BUSY, BUSY);
  assert.equal(await s.tap(100, APPROVE), '잠시 뒤 다시 눌러 주세요');
  assert.deepEqual([s.flow.approvals.length, s.waits], [4, [500, 500, 500]]);
  s.flow.refusals.push(BUSY);
  await s.tap(100, APPROVE);
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 승인함/);
});

test('an approval settled in the dashboard between two tries is told as such', async (t) => {
  const s = await waiting(t);
  s.flow.refusals.push(BUSY);
  s.on.wait = async () => s.run.decide('approve');
  assert.equal(await s.tap(100, APPROVE), APPROVED);
  assert.match(s.bot.screen(100)!.html, /대시보드에서 승인함/);
});

test('an edit that failed is made up for by the next press or check', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  s.bot.fail('edit');
  s.run.decide('approve');
  await settle();
  assert.equal(s.saved()[0].done, undefined);
  s.run.tell();
  await settle();
  assert.equal(s.bot.edits.length, 0);
  assert.equal(await s.pressData(button, 100), APPROVED);
  assert.equal(s.saved()[0].done, true);

  await s.open(s.run.asks());
  const second = s.asked()[1];
  s.bot.fail('edit');
  s.run.decide('approve');
  await settle();
  await s.restart();
  assert.equal(s.bot.screen(second)!.keyboard, null);
  assert.equal(s.saved()[1].done, true);
});

test('a press on another message is refused', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  for (const messageId of [555, undefined]) await s.pressData(button, messageId);
  await s.pressData('ra:nonsense', 100);
  await s.pressData(`ra:${'0'.repeat(16)}:1:ok`, 100);
  assert.deepEqual(s.bot.expired.map(({ messageId }) => messageId), [555, undefined, 100, 100]);
  assert.deepEqual(s.flow.approvals, []);
});

test('a group only gets the notice', async (t) => {
  const s = await waiting(t, { bot: new FakeRoutineBot({ key: '1:-5', isPrivate: false }) });
  assert.deepEqual(s.bot.sent, []);
  assert.deepEqual(s.bot.notices, [{ title: NOTICE.title, message: `${NOTICE.message}\n${GROUP}` }]);
  assert.equal(fs.existsSync(s.file), false);
});

test('a message that turns out to be in a group is emptied at once', async (t) => {
  const bot = new FakeRoutineBot();
  bot.sentToPrivate = false;
  const s = await waiting(t, { bot });
  assert.equal(bot.screen(100)!.html, `<b>${NOTICE.title}</b>\n${NOTICE.message}\n${GROUP}`);
  assert.equal(bot.screen(100)!.keyboard, null);
  assert.equal(s.saved()[0].done, true);
});

test('a group message that could not be emptied is emptied with the next press', async (t) => {
  const bot = new FakeRoutineBot();
  bot.sentToPrivate = false;
  bot.fail('edit');
  const s = await waiting(t, { bot });
  assert.equal(await s.pressData(bot.button(100, APPROVE), 100, { isPrivate: false }), GROUP);
  assert.ok(!bot.screen(100)!.html.includes(SECRET));
  assert.deepEqual(s.flow.approvals, []);
});

test('buttons and replies from anywhere but a private chat are refused', async (t) => {
  const s = await waiting(t);
  assert.equal(await s.pressData(s.bot.button(100, APPROVE), 100, { isPrivate: false }), GROUP);
  await s.reply(100, { isPrivate: false });
  assert.deepEqual(s.told(), [GROUP]);
  assert.deepEqual(s.flow.approvals, []);
  assert.ok(s.bot.screen(100)!.keyboard);
});

test('without a bot or routines an approval is not kept for later', async (t) => {
  const s = await setup(t);
  const approval = s.newRun().asks();
  s.on.bot = undefined;
  await s.open(approval);
  s.on.bot = s.bot;
  s.on.flow = undefined;
  await s.open(approval);
  s.on.flow = s.flow;
  await s.approvals.reconcile();
  assert.deepEqual(s.asked(), []);
});

test('with routines turned off the buttons stay', async (t) => {
  const s = await waiting(t);
  s.on.flow = undefined;
  assert.equal(await s.tap(100, APPROVE), '작업 루틴이 꺼져 있습니다');
  await s.reply(100);
  assert.deepEqual(s.told(), ['작업 루틴이 꺼져 있습니다']);
  assert.ok(s.bot.screen(100)!.keyboard);
});

test('a message that could not be sent is tried again although its run does not change', async (t) => {
  const s = await setup(t);
  s.bot.fail('send', 5);
  await s.open(s.newRun().asks());
  for (let i = 0; i < 5; i++) {
    assert.equal(s.timers.length, i + 1);
    s.timers[i].job();
    await settle();
  }
  assert.deepEqual(s.timers.map(({ ms }) => ms / 1000), [10, 60, 300, 900, 900]);
  assert.equal(s.asked().length, 1);
  await s.tap(s.asked()[0], APPROVE);
  assert.equal(s.flow.approvals.length, 1);
});

test('a try that is no longer needed sends nothing', async (t) => {
  const s = await setup(t);
  s.bot.fail('send', 3);
  const [settled, sent, off] = [s.newRun('settled'), s.newRun('sent'), s.newRun('off')];
  for (const run of [settled, sent, off]) await s.open(run.asks());
  assert.equal(s.timers.length, 3);
  settled.decide('approve');
  sent.tell();
  await settle();
  assert.equal(s.asked().length, 1);
  s.on.bot = undefined;
  for (const { job } of s.timers) job();
  await settle();
  assert.deepEqual([s.asked().length, s.timers.length], [1, 3]);
  assert.deepEqual(s.saved().map((m) => m.pendingSend), [undefined, undefined, true]);
});

test('new contents that could not be sent go out by themselves, and the old message says so', async (t) => {
  const s = await setup(t);
  await s.open(s.newRun().asks('ship'));
  s.flow.repo = repoOf({ head: 'head2' });
  s.bot.fail('send');
  await s.tap(100, PUSH);
  await s.tap(100, PUSH_SURE);
  await settle();
  assert.match(s.bot.screen(100)!.html, NOT_RESENT);
  s.timers[0].job();
  await settle();
  await settle();
  assert.equal(s.asked().length, 2);
  assert.match(s.bot.screen(100)!.html, RESENT);
});

test('a message that failed to be sent goes out later, unless the approval is over by then', async (t) => {
  const s = await setup(t);
  s.bot.fail('send', 2);
  const [late, over] = [s.newRun('late'), s.newRun('over')];
  await s.open(late.asks());
  await s.open(over.asks());
  assert.deepEqual(s.saved().map((m) => m.pendingSend), [true, true]);
  s.flow.runs.splice(1, 1);
  await s.restart();
  assert.equal(s.asked().length, 1);
  assert.deepEqual(s.saved().map((m) => [m.runId, m.pendingSend, m.done]), [['late', undefined, undefined], ['over', undefined, true]]);
  await s.tap(s.asked()[0], APPROVE);
  assert.equal(s.flow.approvals[0].spot.runId, 'late');
});

for (const [name, lose] of [
  ['the answer was lost', (s: Awaited<ReturnType<typeof setup>>) => { s.bot.lose('send'); }],
  ['the hub stopped before saving the number', (s: Awaited<ReturnType<typeof setup>>) => { s.bot.hold('send'); }],
] as const) {
  test(`a message that arrived although ${name} has no working buttons`, async (t) => {
    const s = await setup(t);
    lose(s);
    void s.open(s.newRun().asks());
    await settle();
    const button = s.bot.button(100, APPROVE);
    const buttons = [button];
    assert.equal(s.saved()[0].pendingSend, true);

    // On a hub of its own, since the held send keeps the line of the first one busy
    const early = new TelegramApprovals(s.file, { bot: () => s.bot, flow: () => s.flow, language: () => 'ko' });
    await early.reply({ messageId: 100, buttons, incomingId: 900, text: '답', isPrivate: true, bot: s.bot });
    await early.press({ queryId: 'early', data: button, messageId: 100, isPrivate: true, bot: s.bot });
    assert.deepEqual(s.told(), [DASHBOARD]);
    assert.deepEqual(s.bot.expired, [{ queryId: 'early', messageId: 100 }]);

    await s.restart();
    const [, second] = s.asked();
    assert.ok(s.approvals.ownsButton(button, '1:111'));
    await s.pressData(button, 100);
    assert.equal(s.bot.expired.length, 2);
    await s.reply(100, { buttons });
    assert.equal(s.told().at(-1), CHANGED);
    assert.deepEqual(s.flow.approvals, []);

    await s.tap(second, APPROVE);
    assert.equal(s.flow.approvals.length, 1);
    assert.match(s.bot.screen(second)!.html, /텔레그램에서 승인함/);
  });
}

test('a new token of the same bot changes nothing', async (t) => {
  const s = await waiting(t);
  const renewed = new FakeRoutineBot({ key: s.bot.key });
  s.on.bot = renewed;
  await s.restart();
  assert.deepEqual(s.asked(renewed), []);
  await s.pressData(s.bot.button(100, APPROVE), 100, { from: renewed });
  assert.equal(s.flow.approvals.length, 1);
  assert.match(renewed.edits[0].html, /텔레그램에서 승인함/);
});

test('what the former bot still delivers after a change of the chat never reaches the engine', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  const other = new FakeRoutineBot({ key: '1:222' });
  s.on.bot = other;
  await s.reply(100);
  await s.pressData(button, 100);
  assert.deepEqual([s.flow.approvals, s.told(), s.bot.edits, other.edits, s.asked(other)], [[], [], [], [], []]);
  assert.equal(s.bot.expired.length, 1);
  assert.equal(s.saved()[0].done, true);

  // Back in the first chat the message stays closed.
  s.on.bot = s.bot;
  await s.pressData(button, 100);
  await s.reply(100);
  assert.deepEqual([s.flow.approvals, s.told()], [[], [DASHBOARD]]);
});

test('a change of the chat closes the messages of the former one without an edit', async (t) => {
  const s = await waiting(t);
  s.on.bot = new FakeRoutineBot({ key: '1:222' });
  await s.approvals.reconcile();
  assert.equal(s.saved()[0].done, true);
  assert.deepEqual([s.bot.edits, s.on.bot.edits, s.on.bot.sent], [[], [], []]);
});

test('what arrives while Telegram is off changes nothing, and the message works again afterwards', async (t) => {
  const s = await waiting(t);
  const button = s.bot.button(100, APPROVE);
  const calls = () => [s.bot.sent.length, s.bot.edits.length, s.bot.answers.length, s.bot.expired.length];
  const before = calls();
  s.on.bot = undefined;
  await s.reply(100);
  await s.pressData(button, 100);
  assert.deepEqual([calls(), s.flow.approvals], [before, []]);
  s.on.bot = s.bot;
  await s.pressData(button, 100);
  assert.equal(s.flow.approvals.length, 1);
});

test('an approval settled while Telegram is off is shown once it is back', async (t) => {
  const s = await waiting(t);
  s.on.bot = undefined;
  s.run.decide('approve');
  await settle();
  assert.deepEqual([s.bot.edits, s.saved()[0].done], [[], undefined]);
  s.on.bot = s.bot;
  await s.approvals.reconcile();
  assert.match(s.bot.screen(100)!.html, /대시보드에서 승인함/);
});

test('a press that waited for its turn, the recovery or another try is dropped when the settings changed meanwhile', async (t) => {
  for (const next of [undefined, new FakeRoutineBot({ key: '1:222' })]) {
    const turn = await waiting(t);
    const edit = turn.bot.hold('edit');
    const first = turn.tap(100, FULL);
    await edit.reached;
    const approve = turn.bot.button(100, '승인 화면으로').replace(/back$/, 'ok');
    const queued = turn.pressData(approve, 100);
    turn.on.bot = next;
    edit.release();
    await Promise.all([first, queued]);
    assert.deepEqual(turn.flow.approvals, []);
    assert.equal(turn.saved()[0].done, next && true);

    const recovering = await waiting(t);
    const recovery = gate();
    recovering.flow.recovered = recovery.closed;
    const pressed = recovering.tap(100, APPROVE);
    await settle();
    recovering.on.bot = next;
    recovery.release();
    await pressed;
    assert.deepEqual(recovering.flow.approvals, []);

    const paging = await waiting(t);
    const held = gate();
    paging.flow.recovered = held.closed;
    const opened = paging.tap(100, FULL);
    await settle();
    paging.on.bot = next;
    held.release();
    await opened;
    assert.deepEqual([paging.saved()[0].gen, paging.bot.answers, paging.bot.edits], [1, [], []]);

    const busy = await waiting(t);
    busy.flow.refusals.push(BUSY);
    busy.on.wait = async () => { busy.on.bot = next; };
    await busy.tap(100, APPROVE);
    assert.equal(busy.flow.approvals.length, 1);
    assert.deepEqual(busy.bot.edits, []);
  }
});

/** An approval whose first or second sending waits for the hub to recover. */
async function heldBack(t: TestContext, restarted: boolean) {
  const s = await setup(t);
  const run = s.newRun();
  const recovery = gate();
  if (restarted) {
    s.bot.fail('send');
    await s.open(run.asks());
  }
  s.flow.recovered = recovery.closed;
  const done = restarted ? s.restart() : s.open(run.asks());
  await settle();
  assert.deepEqual(s.asked(), []);
  return { ...s, run, release: async () => { recovery.release(); await done; await settle(); } };
}

for (const restarted of [false, true]) {
  const when = restarted ? 'after a restart' : 'at first';
  test(`a chat changed while the hub recovers gets nothing, ${when}`, async (t) => {
    const s = await heldBack(t, restarted);
    const other = new FakeRoutineBot({ key: '1:222' });
    s.on.bot = other;
    await s.release();
    assert.deepEqual([s.asked(), s.asked(other)], [[], []]);
    assert.equal(s.saved()[0].done, true);
  });

  test(`Telegram turned off while the hub recovers leaves the message for later, ${when}`, async (t) => {
    const s = await heldBack(t, restarted);
    s.on.bot = undefined;
    await s.release();
    assert.deepEqual(s.asked(), []);
    assert.equal(s.saved()[0].pendingSend, true);
    s.on.bot = s.bot;
    await s.approvals.reconcile();
    assert.equal(s.asked().length, 1);
  });

  test(`an approval settled while the hub recovers is not asked for, ${when}`, async (t) => {
    for (const act of [
      (run: FakeRun) => run.decide('approve'),
      (run: FakeRun) => run.cancel(),
      (run: FakeRun) => { run.asks(); },
      (run: FakeRun) => { Object.assign(run.run.steps.ok.pause!, { artifactVersion: 2 }); },
    ]) {
      const s = await heldBack(t, restarted);
      act(s.run);
      await s.release();
      assert.deepEqual(s.asked(), []);
      assert.deepEqual([s.saved()[0].done, s.saved()[0].pendingSend], [true, undefined]);
    }
  });
}

test('an approval settled while its message is being sent shows the result', async (t) => {
  const s = await setup(t);
  const held = s.bot.hold('send');
  const run = s.newRun();
  const opened = s.open(run.asks());
  await held.reached;
  run.decide('approve');
  held.release();
  await opened;
  assert.match(s.bot.screen(100)!.html, /대시보드에서 승인함/);
  assert.equal(s.bot.screen(100)!.keyboard, null);
  assert.equal(s.saved()[0].done, true);
});

test('only the last messages are kept, but never without what is still needed', async (t) => {
  const s = await setup(t);
  const entry = (i: number, more = {}) => ({
    runId: `r${i}`, nodeId: 'ok', visit: 1, artifactId: 'a1', artifactVersion: 1, token: i.toString(16).padStart(16, '0'), bot: '1:111',
    kind: 'doc', gen: 1, view: { at: 'start' }, messageId: 1000 + i, ...more,
  });
  const token = (i: number) => entry(i).token;
  fs.writeFileSync(s.file, JSON.stringify({ messages: [
    entry(0, { messageId: undefined, pendingSend: true }), entry(1, { resendToken: token(2) }), entry(2, { done: true }), entry(3),
    entry(4, { done: true }), { broken: true }, ...Array.from({ length: 95 }, (_, i) => entry(5 + i)),
  ] }));
  for (let i = 0; i < 100; i++) s.newRun(`r${i}`).asks();
  s.bot.fail('send');
  await s.restart();
  await s.open(s.newRun('new1').asks());
  await s.open(s.newRun('new2').asks());
  const kept = s.saved().map((m) => m.runId);
  assert.equal(kept.length, 100);
  assert.deepEqual(kept.slice(0, 4), ['r0', 'r2', 'r3', 'r5']);
});

test('a broken file is left behind and a file that cannot be written stops nothing', async (t) => {
  const s = await setup(t);
  fs.writeFileSync(s.file, '{"messages": [');
  await s.restart();
  fs.rmSync(s.file);
  fs.mkdirSync(s.file);
  await s.open(s.newRun().asks());
  await s.tap(100, APPROVE);
  assert.match(s.bot.screen(100)!.html, /텔레그램에서 승인함/);
});

/** Message 100 asks to approve a push. */
async function pushing(t: TestContext, repo: Partial<Repo> = {}) {
  const s = await setup(t);
  s.flow.repo = repoOf(repo);
  const run = s.newRun();
  await s.open(run.asks('ship'));
  assert.deepEqual(s.asked(), [100]);
  return { ...s, run, restart: () => s.restart(), screen: () => s.bot.screen(100)! };
}

/** Message 100 asks for the second press. */
async function sure(t: TestContext) {
  const s = await pushing(t);
  assert.equal(await s.tap(100, PUSH), undefined);
  assert.match(s.screen().html, SURE);
  return s;
}

const CUT: Partial<Repo> = { commits: Array.from({ length: 300 }, (_, i) => ({ hash: `${i}`.padStart(16, '0'), subject: `긴 커밋 제목 ${i}` })) };

test('a push is approved with two presses, for what the message shows', async (t) => {
  const s = await pushing(t);
  assert.match(s.screen().html, /sample → origin\/main[^]*12345678 첫 커밋/);
  assert.deepEqual(s.labels(100), [PUSH, FIX, RETEST]);
  const [saved] = s.saved();
  assert.deepEqual([saved.kind, saved.seen, saved.truncated, saved.canApprove, saved.blockReason, saved.lastTargets, saved.moved],
    ['push', seenOf(s.flow.repo), false, true, [], { sample: 'target1' }, undefined]);

  const first = s.bot.button(100, PUSH);
  await s.tap(100, PUSH);
  assert.match(s.screen().html, SURE);
  assert.deepEqual([s.flow.approvals, s.flow.previews], [[], 1]);
  // The first button cannot stand in for the second one, whatever its generation.
  assert.equal(await s.pressData(first, 100), CHANGED);
  const button = s.bot.button(100, PUSH_SURE);
  assert.equal(await s.pressData(button.replace(/c_ok$/, 'ok'), 100), CHANGED);
  assert.deepEqual(s.flow.approvals, []);

  assert.deepEqual(await Promise.all([s.pressData(button, 100), s.pressData(button, 100)]), [CHECKING, APPROVED]);
  assert.deepEqual(s.flow.approvals, [
    { spot: { runId: 'run1', nodeId: 'ship', visit: 1 }, input: { artifactVersion: 1, seen: seenOf(repoOf()) } },
  ]);
  assert.match(s.screen().html, APPROVED_HERE);
  assert.equal(s.screen().keyboard, null);
  assert.equal(s.saved()[0].done, true);
  assert.equal(s.bot.answers.length, 5);
});

test('the entry of a push is saved before its remotes are read', async (t) => {
  const s = await setup(t);
  const held = s.flow.holdPreview();
  const opened = s.open(s.newRun().asks('ship'));
  assert.deepEqual([s.saved()[0].pendingSend, s.saved()[0].kind, s.saved()[0].seen], [true, 'push', undefined]);
  held.release();
  await opened;
  assert.equal(s.saved()[0].pendingSend, undefined);
});

test('a second press that is canceled, or comes from before another read, approves nothing', async (t) => {
  const s = await sure(t);
  const old = s.bot.button(100, PUSH_SURE);
  await s.tap(100, BACK);
  assert.ok(s.labels(100)!.includes(PUSH));
  assert.equal(await s.pressData(old, 100), CHANGED);
  // Made up for the generation of now, but on the first screen
  assert.equal(await s.pressData(s.bot.button(100, PUSH).replace(/ok$/, 'c_ok'), 100), CHANGED);
  await s.tap(100, PUSH);
  const again = s.bot.button(100, PUSH_SURE);
  await s.pressData(again, 555);
  assert.deepEqual(s.bot.expired.map(({ messageId }) => messageId), [555]);
  await s.tap(100, BACK);
  s.flow.repo = repoOf({ head: 'head2' });
  assert.equal(await s.pressData(s.bot.button(100, PUSH).replace(/ok$/, 'reread'), 100), CHECKING);
  assert.deepEqual(s.saved()[0].seen, seenOf(s.flow.repo));
  await s.pressData(again, 100);
  assert.deepEqual(s.flow.approvals, []);
});

for (const [name, repo, code] of [
  ['is cut', CUT, 'truncated'],
  ['has a remote that was not read', { remote: null }, 'remoteUnread'],
  ['has a push target that is not certain', { targetId: null }, 'targetUnknown'],
  ['has something left to commit', { unfinished: { merging: false, files: ['secret.txt'], fileCount: 1 } }, 'unfinished'],
] as const) {
  test(`a push whose message ${name} cannot be approved, but tested again and sent back`, async (t) => {
    const s = await pushing(t, repo as Partial<Repo>);
    assert.deepEqual(s.labels(100), [FIX, REREAD, RETEST]);
    assert.deepEqual([s.saved()[0].canApprove, s.saved()[0].blockReason], [false, [code]]);
    assert.ok(!s.screen().html.includes('secret.txt'));
    const press = (action: string) => s.pressData(s.bot.button(100, REREAD).replace(/reread$/, action), 100);
    assert.match((await press('ok'))!, BLOCKED);
    assert.equal(await press('c_ok'), CHANGED);

    // Even a second screen that was never earned does not approve.
    const entries = s.saved();
    fs.writeFileSync(s.file, JSON.stringify({ messages: entries.map((entry) => ({ ...entry, view: { at: 'confirm_push' } })) }));
    await s.restart();
    assert.match((await press('c_ok'))!, BLOCKED);
    assert.deepEqual(s.flow.approvals, []);
    await press('back');

    await s.tap(100, FIX);
    await s.tap(100, '구현 (기본)');
    await s.reply(100);
    await s.tap(s.confirms()[0], SEND_BACK);
    assert.deepEqual(s.flow.rejections.map(({ spot, input }) => [spot.nodeId, input.reworkTo]), [['ship', 'build']]);

    const other = await pushing(t, repo as Partial<Repo>);
    await other.tap(100, RETEST);
    await other.tap(100, RETEST_SURE);
    assert.equal(other.flow.retests.length, 1);
    assert.match(other.screen().html, /텔레그램에서 다시 테스트를 시킴\.$/);
  });
}

test('a remote that can be read again lets the push be approved', async (t) => {
  const s = await pushing(t, { remote: null });
  await s.tap(100, REREAD);
  assert.deepEqual([s.labels(100), s.saved()[0].seen], [[FIX, REREAD, RETEST], undefined]);
  s.flow.repo = repoOf();
  const blocked = s.bot.button(100, REREAD);
  assert.equal(await s.pressData(blocked, 100), CHECKING);
  assert.deepEqual([s.saved()[0].canApprove, s.saved()[0].blockReason], [true, []]);
  await s.tap(100, PUSH);
  await s.tap(100, PUSH_SURE);
  assert.match(s.screen().html, APPROVED_HERE);
});

test('testing again takes a second press', async (t) => {
  const s = await pushing(t);
  await s.tap(100, RETEST);
  const old = s.bot.button(100, RETEST_SURE);
  assert.match(s.screen().html, /합치기·테스트 단계로 되돌아갑니다/);
  assert.equal(await s.pressData(old.replace(/c_retest$/, 'c_ok'), 100), CHANGED);
  await s.tap(100, BACK);
  assert.equal(await s.pressData(old, 100), CHANGED);
  assert.deepEqual([s.flow.retests, s.flow.previews], [[], 1]);
  await s.tap(100, RETEST);
  s.flow.refusals.push({ ok: false, error: '저장 실패' });
  assert.equal(await s.tap(100, RETEST_SURE), '저장 실패');
  assert.equal(await s.tap(100, RETEST_SURE), undefined);
  assert.deepEqual(s.flow.retests.at(-1), { runId: 'run1', nodeId: 'ship', visit: 1 });
  assert.deepEqual(s.flow.approvals, []);
});

test('a preview that fails shows neither its reason nor a button that approves', async (t) => {
  const failed: RoutineFailure = { ok: false, error: `${FOLDER} ${ADDRESS}` };
  const s = await setup(t);
  s.flow.unread.push(failed);
  await s.open(s.newRun().asks('ship'));
  assert.deepEqual(s.labels(100), [FIX, REREAD, RETEST]);
  assert.deepEqual([s.saved()[0].blockReason, s.saved()[0].seen], [['previewFailed'], undefined]);

  s.flow.repo = repoOf({ remote: null, error: `${FOLDER} ${ADDRESS}` });
  await s.tap(100, REREAD);
  assert.deepEqual(s.saved()[0].blockReason, ['remoteUnread']);
  s.flow.repo = repoOf();
  await s.tap(100, REREAD);
  assert.ok(s.saved()[0].seen);
  s.flow.unread.push(failed);
  await s.pressData(s.bot.button(100, PUSH).replace(/ok$/, 'reread'), 100);
  assert.deepEqual([s.saved()[0].blockReason, s.saved()[0].seen, s.saved()[0].canApprove], [['previewFailed'], undefined, false]);
  await s.tap(100, RETEST);
  await s.tap(100, BACK);
  assert.deepEqual(s.labels(100), [FIX, REREAD, RETEST]);

  const all = JSON.stringify([s.bot.sent, s.bot.edits, s.bot.answers, s.saved()]);
  for (const word of ['secret', 'example.com', '첫 커밋']) assert.ok(!JSON.stringify(s.saved()).includes(word), word);
  for (const word of ['secret', 'example.com']) assert.ok(!all.includes(word), word);
});

test('a push that the hub is too busy to read is sent later', async (t) => {
  const s = await setup(t);
  s.flow.unread.push(BUSY);
  await s.open(s.newRun().asks('ship'));
  assert.deepEqual([s.bot.sent, s.saved()[0].pendingSend, s.saved()[0].blockReason], [[], true, undefined]);
  await s.restart();
  assert.ok(s.labels(100)!.includes(PUSH));
});

for (const [name, act, shown] of [
  ['approved', (run: FakeRun) => run.decide('approve'), /대시보드에서 승인함\.$/],
  ['stopped', (run: FakeRun) => run.cancel(), /실행이 중단되어 승인을 마쳤습니다\.$/],
  ['given another document', (run: FakeRun) => { Object.assign(run.run.steps.ship.pause!, { artifactVersion: 2 }); }, /진행하지 못했습니다/],
] as const) {
  test(`a push ${name} while its remotes are read is not asked for`, async (t) => {
    const first = await setup(t);
    const run = first.newRun();
    const held = first.flow.holdPreview();
    const opened = first.open(run.asks('ship'));
    await held.reached;
    act(run);
    held.release();
    await opened;
    await settle();
    assert.deepEqual([first.bot.sent, first.saved()[0].done], [[], true]);

    const s = await pushing(t, { remote: null });
    const again = s.flow.holdPreview();
    const pressed = s.tap(100, REREAD);
    await again.reached;
    act(s.run);
    again.release();
    await pressed;
    await settle();
    assert.match(s.screen().html, shown);
    assert.deepEqual([s.screen().keyboard, s.bot.edits.length, s.saved()[0].done], [null, 1, true]);
  });
}

for (const next of [undefined, new FakeRoutineBot({ key: '1:222' })]) {
  const change = next ? 'the chat is changed' : 'Telegram is turned off';
  test(`nothing goes out when ${change} while the remotes are read at first`, async (t) => {
    const s = await setup(t);
    const held = s.flow.holdPreview();
    const opened = s.open(s.newRun().asks('ship'));
    await held.reached;
    s.on.bot = next;
    held.release();
    await opened;
    assert.deepEqual([s.bot.sent, next?.sent ?? [], s.saved()[0].seen], [[], [], undefined]);
    assert.deepEqual([s.saved()[0].done, s.saved()[0].pendingSend], next ? [true, undefined] : [undefined, true]);
    s.on.bot = s.bot;
    await s.approvals.reconcile();
    assert.equal(s.asked().length, next ? 0 : 1);
  });

  test(`the screen keeps what it was drawn from when ${change} while it is read again`, async (t) => {
    const s = await sure(t);
    const [button, before] = [s.bot.button(100, PUSH_SURE), s.saved()];
    await s.restart();
    const held = s.flow.holdPreview();
    const edits = s.bot.edits.length;
    const pressed = s.tap(100, BACK);
    await held.reached;
    s.on.bot = next;
    held.release();
    await pressed;
    assert.equal(s.bot.edits.length, edits);
    s.on.bot = s.bot;
    if (next) {
      assert.equal(s.saved()[0].done, true);
    } else {
      assert.deepEqual(s.saved(), before);
      assert.equal(await s.pressData(button, 100), CHECKING);
      assert.deepEqual(s.flow.approvals.map(({ input }) => input.seen), [seenOf(repoOf())]);
      assert.match(s.screen().html, APPROVED_HERE);
    }
  });

  test(`a second press is dropped when ${change} before its turn, its answer or another try`, async (t) => {
    const turn = await pushing(t);
    const edit = turn.bot.hold('edit');
    const first = turn.tap(100, PUSH);
    await edit.reached;
    const queued = turn.pressData(turn.bot.button(100, PUSH_SURE), 100);
    turn.on.bot = next;
    edit.release();
    await Promise.all([first, queued]);
    assert.deepEqual(turn.flow.approvals, []);

    const answering = await sure(t);
    const answer = answering.bot.hold('answer');
    const pressed = answering.tap(100, PUSH_SURE);
    await answer.reached;
    answering.on.bot = next;
    answer.release();
    await pressed;
    assert.deepEqual([answering.flow.approvals, answering.bot.expired, answering.saved()[0].done], [[], [], next && true]);

    const busy = await sure(t);
    busy.flow.refusals.push(BUSY);
    busy.on.wait = async () => { busy.on.bot = next; };
    const edits = busy.bot.edits.length;
    await busy.tap(100, PUSH_SURE);
    assert.deepEqual([busy.flow.approvals.length, busy.bot.edits.length], [1, edits]);
  });
}

test('another read that the hub is too busy for changes nothing but says so', async (t) => {
  const s = await pushing(t, { remote: null });
  const before = s.saved();
  s.flow.repo = repoOf();
  s.flow.unread.push(BUSY);
  await s.tap(100, REREAD);
  assert.match(s.screen().html, /잠시 뒤 다시 눌러 주세요$/);
  assert.deepEqual(s.saved(), before);

  // Without a preview there is no screen to say it on.
  for (const open of [PUSH, FIX]) {
    const lost = await pushing(t);
    await lost.tap(100, open);
    await lost.restart();
    const saved = lost.saved();
    const html = lost.screen().html;
    lost.flow.unread.push(BUSY);
    await lost.tap(100, BACK);
    assert.deepEqual([lost.told(), lost.screen().html], [['잠시 뒤 다시 눌러 주세요'], html]);
    assert.deepEqual(lost.saved(), saved);
    await lost.tap(100, BACK);
    assert.ok(lost.labels(100)!.includes(PUSH));
  }
});

for (const [name, press] of [
  ['going back', (s: Awaited<ReturnType<typeof sure>>) => s.tap(100, BACK)],
  ['an outdated button', (s: Awaited<ReturnType<typeof sure>>) => s.pressData(s.bot.sent[0].keyboard![0][0].callback_data, 100)],
] as const) {
  test(`after a restart ${name} shows the first screen of what stands there now`, async (t) => {
    const s = await sure(t);
    const old = s.bot.button(100, PUSH_SURE);
    s.flow.repo = repoOf({ head: 'head2', commits: [{ hash: 'fedcba9876543210', subject: '둘째 커밋' }] });
    await s.restart();
    await press(s);
    assert.match(s.screen().html, /fedcba98 둘째 커밋/);
    assert.doesNotMatch(s.screen().html, /첫 커밋/);
    assert.deepEqual([s.saved()[0].view, s.saved()[0].seen], [{ at: 'start' }, seenOf(s.flow.repo)]);
    assert.equal(await s.pressData(old, 100), CHANGED);
    assert.equal(s.flow.approvals.length, 0);
    await s.tap(100, PUSH);
    assert.equal(s.flow.approvals.length, 0);
    await s.tap(100, PUSH_SURE);
    assert.deepEqual(s.flow.approvals.map(({ input }) => input.seen), [seenOf(s.flow.repo)]);
  });
}

test('after a restart the first press reads again, and the second screen takes two more', async (t) => {
  const s = await pushing(t);
  await s.restart();
  assert.equal(await s.tap(100, PUSH), CHECKING);
  assert.ok(s.labels(100)!.includes(PUSH));
  await s.tap(100, PUSH);
  await s.tap(100, PUSH_SURE);
  assert.match(s.screen().html, APPROVED_HERE);
});

test('after a restart the second press still counts once, for what was shown', async (t) => {
  const s = await sure(t);
  await s.restart();
  const button = s.bot.button(100, PUSH_SURE);
  assert.deepEqual(await Promise.all([s.pressData(button, 100), s.pressData(button, 100)]), [CHECKING, APPROVED]);
  assert.deepEqual(s.flow.approvals.map(({ input }) => input.seen), [seenOf(repoOf())]);
  assert.equal(s.flow.previews, 1);
});

test('after a restart a comment that waits is taken back with the way to the first screen', async (t) => {
  const s = await pushing(t);
  await s.restart();
  await s.tap(100, FIX);
  await s.tap(100, '구현 (기본)');
  await s.reply(100);
  const old = s.bot.button(101, SEND_BACK);
  assert.equal(await s.tap(101, CANCEL), CHECKING);
  assert.equal(s.bot.screen(101)!.keyboard, null);
  assert.ok(s.labels(100)!.includes(PUSH));
  await s.pressData(old, 101);
  assert.deepEqual(s.flow.rejections, []);
});

for (const [name, refusals, shown, tries] of [
  ['could not be saved', [{ ok: false, error: '허브에서 처리하지 못했습니다' }], /허브에서 처리하지 못했습니다$/, 1],
  ['met a busy run', [BUSY, BUSY, BUSY, BUSY], /잠시 뒤 다시 눌러 주세요$/, 4],
] as const) {
  test(`an approval of a push that ${name} says so on the screen and can be pressed again`, async (t) => {
    const s = await sure(t);
    const [button, before] = [s.bot.button(100, PUSH_SURE), s.saved()];
    s.flow.refusals.push(...refusals);
    assert.equal(await s.pressData(button, 100), CHECKING);
    assert.equal(s.flow.approvals.length, tries);
    assert.match(s.screen().html, SURE);
    assert.match(s.screen().html, shown);
    assert.deepEqual([s.saved(), s.asked(), s.flow.previews], [before, [100], 1]);
    await settle();
    assert.deepEqual([s.saved().length, s.asked()], [1, [100]]);
    await s.pressData(button, 100);
    assert.match(s.screen().html, APPROVED_HERE);

    const lost = await sure(t);
    await lost.restart();
    lost.flow.refusals.push(...refusals);
    await lost.tap(100, PUSH_SURE);
    assert.doesNotMatch(lost.screen().html, SURE);
    assert.match(lost.screen().html, shown);
    assert.deepEqual([lost.asked(), lost.told()], [[100], []]);
    await lost.tap(100, PUSH);
    await lost.tap(100, PUSH_SURE);
    assert.match(lost.screen().html, APPROVED_HERE);
  });
}

test('another push target is warned of, also when it was not known in between', async (t) => {
  const s = await pushing(t);
  s.flow.repo = repoOf({ targetId: null });
  await s.pressData(s.bot.button(100, PUSH).replace(/ok$/, 'reread'), 100);
  assert.doesNotMatch(s.screen().html, MOVED);
  assert.deepEqual([s.saved()[0].lastTargets, s.saved()[0].moved], [{ sample: 'target1' }, undefined]);
  await s.restart();
  s.flow.repo = repoOf({ targetId: 'target2' });
  await s.tap(100, REREAD);
  assert.match(s.screen().html, MOVED);
  assert.deepEqual([s.saved()[0].lastTargets, s.saved()[0].moved], [{ sample: 'target2' }, ['sample']]);
  s.flow.repo = repoOf();
  await s.pressData(s.bot.button(100, PUSH).replace(/ok$/, 'reread'), 100);
  assert.match(s.screen().html, MOVED);
  await s.tap(100, PUSH);
  assert.match(s.screen().html, MOVED);
});

test('what is saved of a push in another form than it was written cannot be approved', async (t) => {
  const broken = [
    { canApprove: undefined }, { canApprove: 'true' }, { truncated: undefined }, { truncated: true }, { seen: undefined }, { seen: [] }, { seen: {} },
    { seen: { sample: { head: 'head1', remote: null, targetId: 'target1' } } }, { seen: { sample: { head: 'head1', remote: 'remote1' } } },
  ];
  for (const more of broken) {
    const s = await sure(t);
    fs.writeFileSync(s.file, JSON.stringify({ messages: [{ ...s.saved()[0], lastTargets: [], moved: 'sample', ...more }] }));
    await s.restart();
    assert.match((await s.tap(100, PUSH_SURE))!, BLOCKED, JSON.stringify(more));
    assert.deepEqual(s.flow.approvals, []);
    await s.tap(100, BACK);
    assert.deepEqual([s.saved()[0].seen, s.saved()[0].moved], [seenOf(repoOf()), undefined]);
  }
});

test('an edit that fails leaves the button for another try', async (t) => {
  const s = await sure(t);
  s.bot.fail('edit');
  s.flow.refusals.push({ ok: false, error: '저장 실패' });
  await s.tap(100, PUSH_SURE);
  assert.doesNotMatch(s.screen().html, /저장 실패/);
  await s.tap(100, PUSH_SURE);
  assert.match(s.screen().html, APPROVED_HERE);
});

test('the screen keeps what it was drawn from when Telegram is turned off while the first screen is read again', async (t) => {
  const s = await pushing(t);
  const before = s.saved();
  const button = s.bot.button(100, PUSH);
  s.flow.repo = repoOf({ head: 'head2' });
  const held = s.flow.holdPreview();
  const pressed = s.pressData(button.replace(/ok$/, 'reread'), 100);
  await held.reached;
  s.on.bot = undefined;
  held.release();
  await pressed;
  assert.deepEqual([s.bot.edits, s.saved()], [[], before]);
  s.on.bot = s.bot;
  s.flow.repo = repoOf();
  await s.pressData(button, 100);
  await s.tap(100, PUSH_SURE);
  assert.deepEqual(s.flow.approvals.map(({ input }) => input.seen), [seenOf(repoOf())]);
  assert.match(s.screen().html, APPROVED_HERE);
});

/** Message 100 asks for the second press on what does not stand there any more. */
async function outdated(t: TestContext, change: Partial<Repo> = { head: 'head2' }) {
  const s = await sure(t);
  const old = s.bot.button(100, PUSH_SURE);
  s.flow.repo = repoOf(change);
  return { ...s, old, confirm: async () => { const answer = await s.pressData(old, 100); await settle(); return answer; } };
}

/** As outdated, but the new contents could not be sent. */
async function unsent(t: TestContext) {
  const s = await outdated(t);
  s.bot.fail('send');
  await s.confirm();
  assert.deepEqual([s.asked(), s.labels(100)], [[100], [RESEND]]);
  return s;
}

const isResent = (s: Awaited<ReturnType<typeof outdated>>) => {
  assert.match(s.screen().html, RESENT);
  assert.deepEqual([s.screen().keyboard, s.saved()[0].done], [null, true]);
};

for (const change of [{ head: 'head2' }, { remote: 'remote2' }, { targetId: 'target2' }]) {
  test(`another ${Object.keys(change)[0]} than was shown is asked for in a new message, with two presses`, async (t) => {
    const s = await outdated(t, change);
    const gen = s.saved()[0].gen;
    assert.equal(await s.confirm(), CHECKING);
    assert.deepEqual(s.asked(), [100, 101]);
    isResent(s);
    const [former, next] = s.saved();
    assert.deepEqual([former.superseded, former.canApprove, former.gen, former.seen, former.resendToken], [true, false, gen + 1, undefined, next.token]);
    assert.deepEqual([next.messageId, next.pendingSend, next.gen, next.view, next.seen, next.canApprove],
      [101, undefined, 1, { at: 'start' }, seenOf(s.flow.repo), true]);
    assert.equal(MOVED.test(s.bot.screen(101)!.html), 'targetId' in change);
    assert.deepEqual(s.labels(101), [PUSH, FIX, RETEST]);

    await s.pressData(s.old, 100);
    // Even if what the old message showed is true again
    s.flow.repo = repoOf();
    await s.pressData(s.old, 100);
    assert.equal(s.flow.approvals.length, 1);
    s.flow.repo = repoOf(change);
    await s.tap(101, PUSH);
    assert.equal(s.flow.approvals.length, 1);
    await s.tap(101, PUSH_SURE);
    await settle();
    assert.match(s.bot.screen(101)!.html, APPROVED_HERE);
    assert.match(s.screen().html, RESENT);
  });
}

for (const [name, change, unread] of [
  ['the remote cannot be read', { remote: null }],
  ['something is left to commit', { unfinished: { merging: false, files: ['secret.txt'], fileCount: 1 } }],
  ['only the push address is another one', { targetId: null }],
  ['the new contents do not fit', { head: 'head2', ...CUT }],
  ['nothing can be read', { head: 'head2' }, { ok: false, error: `${FOLDER} ${ADDRESS}` }],
] as Array<[string, Partial<Repo>, RoutineFailure?]>) {
  test(`the new message cannot approve either when ${name}`, async (t) => {
    const s = await outdated(t, change);
    if (unread) s.flow.unread.push(unread);
    await s.confirm();
    isResent(s);
    assert.deepEqual([s.asked(), s.labels(101)], [[100, 101], [FIX, REREAD, RETEST]]);
    assert.match((await s.pressData(s.bot.button(101, REREAD).replace(/reread$/, 'ok'), 101))!, BLOCKED);
    assert.equal(s.flow.approvals.length, 1);
    assert.ok(!JSON.stringify([s.bot.sent, s.bot.edits, s.saved()]).includes('secret'));

    s.flow.repo = repoOf({ head: 'head3' });
    await s.tap(101, REREAD);
    await s.tap(101, PUSH);
    await s.tap(101, PUSH_SURE);
    assert.match(s.bot.screen(101)!.html, APPROVED_HERE);
  });
}

test('both entries are saved before the new contents are read', async (t) => {
  const s = await outdated(t, { targetId: 'target2' });
  s.flow.holdPreview();
  const edits = s.bot.edits.length;
  await s.confirm();
  const [former, next] = s.saved();
  assert.deepEqual([former.superseded, former.resendToken, former.done], [true, next.token, undefined]);
  assert.deepEqual([next.pendingSend, next.canApprove, next.seen, next.lastTargets, next.bot], [true, false, undefined, { sample: 'target1' }, '1:111']);
  assert.equal(await s.pressData(s.old, 100), REFUSED);
  s.run.tell();
  await settle();
  // Nothing is said of the sending before it has ended.
  assert.deepEqual([s.bot.edits.length, s.asked(), s.flow.approvals.length], [edits, [100], 1]);
});

test('a chat changed while the new contents are read gets nothing, and neither does the former one', async (t) => {
  const s = await outdated(t);
  const held = s.flow.holdPreview();
  const edits = s.bot.edits.length;
  await s.confirm();
  const other = new FakeRoutineBot({ key: '1:222' });
  s.on.bot = other;
  held.release();
  await settle();
  assert.deepEqual([s.asked(), other.sent, other.edits, s.bot.edits.length], [[100], [], [], edits]);
  assert.deepEqual(s.saved().map(({ done, pendingSend }) => [done, pendingSend]), [[true, undefined], [true, undefined]]);
  s.on.bot = s.bot;
  await s.reconcile();
  await settle();
  assert.deepEqual([s.asked(), s.bot.edits.length], [[100], edits]);
});

test('Telegram turned off while the new contents are read gets them once it is back', async (t) => {
  const s = await outdated(t);
  const held = s.flow.holdPreview();
  const edits = s.bot.edits.length;
  await s.confirm();
  s.on.bot = undefined;
  held.release();
  await settle();
  assert.deepEqual([s.asked(), s.bot.edits.length], [[100], edits]);
  assert.deepEqual(s.saved().map(({ done, superseded, pendingSend }) => [done, superseded, pendingSend]), [[undefined, true, undefined], [undefined, undefined, true]]);
  s.on.bot = s.bot;
  await s.reconcile();
  await settle();
  assert.deepEqual(s.asked(), [100, 101]);
  isResent(s);
});

for (const [name, act, shown] of [
  ['approved', (run: FakeRun) => run.decide('approve'), /대시보드에서 승인함\.$/],
  ['stopped', (run: FakeRun) => run.cancel(), /실행이 중단되어 승인을 마쳤습니다\.$/],
  ['given another document', (run: FakeRun) => { Object.assign(run.run.steps.ship.pause!, { artifactVersion: 2 }); }, /진행하지 못했습니다/],
] as const) {
  test(`a push ${name} before its new contents are sent only shows the result`, async (t) => {
    for (const restarted of [false, true]) {
      const s = await outdated(t);
      const held = s.flow.holdPreview();
      await s.confirm();
      act(s.run);
      if (restarted) await s.restart();
      else held.release();
      await settle();
      assert.deepEqual(s.asked(), [100]);
      assert.match(s.screen().html, shown);
      assert.equal(s.screen().keyboard, null);
      assert.deepEqual(s.saved().map(({ done, pendingSend }) => [done, pendingSend]), [[true, undefined], [true, undefined]]);
    }
  });
}

test('new contents that could not be sent are sent with the button', async (t) => {
  const s = await unsent(t);
  assert.match(s.screen().html, NOT_RESENT);
  assert.doesNotMatch(s.screen().html, RESENT);
  assert.deepEqual(s.saved().map(({ done, pendingSend }) => [done, pendingSend]), [[undefined, undefined], [undefined, true]]);
  const button = s.bot.button(100, RESEND);

  // Nothing else is taken from the old message.
  for (const action of ['ok', 'c_ok', 'reread', 'fix', 'retest', 'back']) assert.equal(await s.pressData(button.replace(/resend$/, action), 100), REFUSED);
  assert.equal(await s.pressData(s.old.replace(/c_ok$/, 'resend'), 100), REFUSED);
  await s.reply(100);
  assert.deepEqual([s.told(), s.confirms(), s.approvals.owns(100, '1:111')], [[REFUSED], [], true]);
  await settle();
  assert.deepEqual([s.asked(), s.flow.approvals.length, s.flow.retests, s.labels(100)], [[100], 1, [], [RESEND]]);

  s.bot.fail('send');
  await s.pressData(button, 100);
  await settle();
  assert.deepEqual([s.asked(), s.labels(100)], [[100], [RESEND]]);
  s.flow.unread.push(BUSY);
  await s.pressData(button, 100);
  await settle();
  assert.deepEqual([s.asked(), s.labels(100)], [[100], [RESEND]]);
  assert.deepEqual(await Promise.all([s.pressData(button, 100), s.pressData(button, 100)]), [CHECKING, CHECKING]);
  await settle();
  assert.equal(s.asked().length, 2);
  isResent(s);
});

test('the button to send again works after a restart, and shows the result of an approval settled by then', async (t) => {
  const s = await unsent(t);
  s.bot.fail('send');
  await s.restart();
  await settle();
  assert.deepEqual([s.asked(), s.labels(100)], [[100], [RESEND]]);
  const button = s.bot.button(100, RESEND);
  s.on.flow = undefined;
  s.run.decide('approve');
  await settle();
  s.on.flow = s.flow;
  assert.equal(await s.pressData(button, 100), CHECKING);
  await settle();
  assert.deepEqual(s.asked(), [100]);
  assert.match(s.screen().html, /대시보드에서 승인함\.$/);
  assert.deepEqual(s.saved().map(({ done }) => done), [true, true]);
});

test('a hub that stopped before the sending sends what stands there after the restart', async (t) => {
  const s = await outdated(t);
  s.flow.holdPreview();
  await s.confirm();
  s.flow.repo = repoOf({ head: 'head3' });
  await s.restart();
  await settle();
  assert.deepEqual([s.asked(), s.saved()[1].seen], [[100, 101], seenOf(s.flow.repo)]);
  isResent(s);
});

test('a hub that stopped right after the sending only finishes the old message', async (t) => {
  for (const settled of [false, true]) {
    const s = await outdated(t);
    s.bot.hold('edit');
    // Recorded before it is held, so what the message reads is put back to what it was.
    const before = s.screen();
    await s.confirm();
    assert.deepEqual([s.saved()[0].done, s.saved()[1].messageId], [undefined, 101]);
    Object.assign(s.screen(), before);
    s.on.flow = undefined;
    if (settled) s.run.decide('approve');
    s.on.flow = s.flow;
    const { previews } = s.flow;
    await s.restart();
    await settle();
    assert.deepEqual([s.asked(), s.flow.previews], [[100, 101], previews]);
    isResent(s);
    assert.equal(s.saved()[1].done, settled || undefined);
  }
});

test('an old message that could not be edited is finished later, without another new one', async (t) => {
  for (const later of ['reconcile', 'restart', 'press', 'reply'] as const) {
    const s = await outdated(t);
    s.bot.fail('edit');
    await s.confirm();
    assert.match(s.screen().html, SURE);
    assert.equal(s.saved()[0].done, undefined);
    s.run.tell();
    await settle();
    assert.match(s.screen().html, SURE);
    if (later === 'press') assert.equal(await s.pressData(s.old, 100), REFUSED);
    else if (later === 'reply') await s.reply(100);
    else await s[later]();
    await settle();
    isResent(s);
    assert.deepEqual([s.asked(), s.flow.approvals.length], [[100, 101], 1]);
  }
});

test('a press brings the button to send again where it could not be shown', async (t) => {
  const s = await outdated(t);
  s.bot.fail('send');
  s.bot.fail('edit');
  await s.confirm();
  assert.match(s.screen().html, SURE);
  assert.equal(await s.pressData(s.old, 100), REFUSED);
  assert.deepEqual(s.labels(100), [RESEND]);
  await s.tap(100, RESEND);
  await settle();
  isResent(s);
});

for (const stopped of [false, true]) {
  test(`only the message whose number is saved has working buttons when ${stopped ? 'the hub stopped before saving it' : 'the answer to the sending was lost'}`, async (t) => {
    const s = await outdated(t);
    if (stopped) s.bot.hold('send');
    else s.bot.lose('send');
    await s.confirm();
    assert.deepEqual([s.asked(), s.saved()[1].messageId], [[100, 101], undefined]);
    const copy = s.bot.button(101, PUSH);
    const reply = () => s.reply(101, { buttons: [copy] });
    if (!stopped) {
      await s.pressData(copy, 101);
      await reply();
    }
    await s.restart();
    await settle();
    assert.equal(s.asked().length, 3);
    const last = s.asked()[2];
    isResent(s);
    await s.pressData(copy, 101);
    await s.pressData(copy.replace(/ok$/, 'c_ok'), 101);
    await reply();
    assert.equal(s.bot.screen(101)!.keyboard, null);
    assert.deepEqual([s.told().at(-1), s.confirms(), s.flow.approvals.length, s.saved()[1].view], [CHANGED, [], 1, { at: 'start' }]);
    await s.tap(last, PUSH);
    await s.tap(last, PUSH_SURE);
    assert.match(s.bot.screen(last)!.html, APPROVED_HERE);
  });
}

test('contents that change again are sent again', async (t) => {
  const s = await outdated(t, { targetId: 'target2' });
  s.bot.fail('edit');
  await s.confirm();
  await s.tap(101, PUSH);
  s.flow.repo = repoOf({ head: 'head3', targetId: 'target2' });
  await s.tap(101, PUSH_SURE);
  await settle();
  assert.deepEqual(s.asked(), [100, 101, 102]);
  assert.match(s.bot.screen(101)!.html, RESENT);
  assert.match(s.bot.screen(102)!.html, MOVED);
  await s.reconcile();
  await settle();
  isResent(s);
  await s.tap(102, PUSH);
  await s.tap(102, PUSH_SURE);
  assert.match(s.bot.screen(102)!.html, APPROVED_HERE);
  assert.deepEqual([s.flow.approvals.length, s.saved().map(({ done }) => done)], [3, [true, true, true]]);
});

test('checks that come together send one message, and none starts another', async (t) => {
  const s = await unsent(t);
  const { previews } = s.flow;
  s.bot.fail('send', 2);
  s.run.tell();
  await settle();
  await s.reconcile();
  await settle();
  // One try for each, not one that starts the next.
  assert.equal(s.flow.previews, previews + 2);
  const pressed = s.tap(100, RESEND);
  s.run.tell();
  await Promise.all([pressed, s.reconcile(), s.reconcile()]);
  await settle();
  const edits = s.bot.edits.length;
  s.run.tell();
  await s.reconcile();
  await settle();
  assert.deepEqual([s.asked(), s.bot.edits.length], [[100, 101], edits]);
  isResent(s);
});

test('an old message whose new entry is gone does not say that it was sent', async (t) => {
  const waits = await unsent(t);
  fs.writeFileSync(waits.file, JSON.stringify({ messages: waits.saved().slice(0, 1) }));
  await waits.restart();
  assert.deepEqual([waits.screen(), waits.saved()[0].done, waits.asked()], [{ html: REFUSED, keyboard: null }, true, [100]]);

  const over = await unsent(t);
  fs.writeFileSync(over.file, JSON.stringify({ messages: over.saved().slice(0, 1) }));
  over.on.flow = undefined;
  over.run.decide('approve');
  over.on.flow = over.flow;
  await over.restart();
  assert.match(over.screen().html, /대시보드에서 승인함\.$/);
});

test('an old message never approves, whatever else is saved of it', async (t) => {
  const s = await unsent(t);
  const [former, next] = s.saved();
  const more = { canApprove: true, truncated: false, seen: seenOf(s.flow.repo), view: { at: 'confirm_push' } };
  fs.writeFileSync(s.file, JSON.stringify({ messages: [{ ...former, ...more }, next] }));
  s.bot.fail('send');
  await s.restart();
  await settle();
  assert.equal(await s.pressData(s.bot.button(100, RESEND).replace(/resend$/, 'c_ok'), 100), REFUSED);
  assert.equal(s.flow.approvals.length, 1);

  // Without the number of its message it is no entry at all, rather than one that would be sent.
  fs.writeFileSync(s.file, JSON.stringify({ messages: [{ ...former, ...more, messageId: undefined }] }));
  await s.restart();
  await settle();
  assert.deepEqual(s.asked(), [100]);
});

test('neither of the two entries is dropped to make room', async (t) => {
  const s = await outdated(t);
  const [first] = s.saved();
  const others = Array.from({ length: 99 }, (_, i) => ({ ...first, runId: `r${i}`, token: i.toString(16).padStart(16, '0'), messageId: 1000 + i }));
  fs.writeFileSync(s.file, JSON.stringify({ messages: [first, ...others] }));
  for (let i = 0; i < 99; i++) s.newRun(`r${i}`).asks('ship');
  await s.restart();
  s.bot.fail('send');
  await s.confirm();
  const kept = s.saved();
  assert.equal(kept.length, 100);
  assert.deepEqual([kept[0].token, kept[0].resendToken, kept[1].runId], [first.token, kept[99].token, 'r1']);
  await s.tap(100, RESEND);
  await settle();
  isResent(s);
});
