import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { PushPreview } from '../../src/flow/push-preview.js';
import type { Choices } from '../../src/flow/push-decisions.js';
import type { ArtifactRecord, FlowRun, JobDecision, Pause, StepNode } from '../../src/flow/types.js';
import { TelegramApprovals } from '../../src/hub/telegram-approvals.js';
import type { RoutineFailure, RoutineFlow, RoutineResult, RoutineSeen, RoutineSpot } from '../../src/hub/telegram-doc.js';
import { FakeRoutineBot } from './routine-telegram.js';

export const SECRET = '본문에만 있는 계획';
export const NOTICE = { title: '[내 작업 방식] 승인을 기다립니다', message: 'sample · 계획 승인' };

export const node = (id: string, kind: StepNode['kind'], label: string, more: Partial<StepNode> = {}): StepNode => ({ id, kind, label, x: 0, y: 0, ...more });

export type Told = Parameters<TelegramApprovals['open']>[0];

/** A run that keeps the rules of the engine for approval steps. */
export class FakeRun {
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

  /** The step before the approval of the push has merged and tested, and left this to decide. */
  tested(decisions: JobDecision[]) {
    const answer = { status: 'done', summary: '', reason: null, tests: [{ repoId: 'sample', name: '단위 테스트', result: 'pass', note: '' }], unchecked: [], documents: [], decisions };
    this.run.artifacts.push({
      id: 'm1', nodeId: 'merge', version: 1, file: 'merge-v1.md', kind: 'doc', active: true, createdAt: 60,
      job: { answer, push: [], merges: [{ repoId: 'sample', conflicts: 0, merged: true }], review: { verdict: 'none', findings: 0 } },
    } as ArtifactRecord);
  }

  cancel() {
    this.run.finishedAt = ++this.clock;
    delete this.run.steps[this.run.current!].pause;
    this.tell();
  }
}

export type Repo = PushPreview['repos'][number];

export const repoOf = (over: Partial<Repo> = {}): Repo => ({
  repoId: 'sample', target: { remote: 'origin', branch: 'main' }, head: 'head1', remote: 'remote1', status: 'not_pushed', targetId: 'target1',
  commits: [{ hash: '1234567890abcdef', subject: '첫 커밋' }], before: [], newUpstream: [], ...over,
});
export const seenOf = ({ head, remote, targetId }: Repo) => ({ sample: { head, remote, targetId } });

export class FakeFlow implements RoutineFlow {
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
  readonly approvals: Array<{ spot: RoutineSpot; input: { artifactVersion: number; seen?: unknown; choices?: Choices } }> = [];
  readonly rejections: Array<{ spot: RoutineSpot; input: { artifactVersion: number; reworkTo: string; comment?: string; choices?: Choices } }> = [];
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

  async pushPreview({ runId }: RoutineSpot): Promise<{ ok: true; preview: PushPreview } | RoutineFailure> {
    this.previews++;
    const result = this.readRun(runId)?.artifacts.find(({ job }) => job)?.job ?? null;
    const answer = this.unread.shift() ?? { ok: true as const, preview: { pushStep: 'push', retest: 'merge', result, repos: [structuredClone(this.repo)] } };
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

  async approve(spot: RoutineSpot, input: { artifactVersion: number; seen?: RoutineSeen; choices?: Choices }): Promise<RoutineResult> {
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

  async reject(spot: RoutineSpot, input: Parameters<RoutineFlow['reject']>[1]): Promise<RoutineResult> {
    this.rejections.push({ spot, input });
    return this.settle(spot, 'reject', { comment: 'comment' in input ? input.comment : '', reworkTo: input.reworkTo });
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

export const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

export function gate() {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => { release = resolve; });
  return { closed, release };
}

export type Saved = Array<Record<string, any>>;

export async function setup(t: TestContext, { bot = new FakeRoutineBot() }: { bot?: FakeRoutineBot } = {}) {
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
