import crypto from 'node:crypto';
import { stepName } from '../flow/definition.js';
import { pushJobAfter } from '../flow/job-rules.js';
import { runRepos } from '../flow/run-repos.js';
import type { FlowRun } from '../flow/types.js';
import { HUB_TEXT, hubText } from '../shared/hub-text.js';
import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import type { Language } from '../shared/language.js';
import { logger } from '../shared/logger.js';
import {
  approvalText, docFile, drawDoc, drawEnd, readApprovalPress,
  type ApprovalAction, type ApprovalEnd, type ApprovalNotice, type ApprovalSheet, type ApprovalStopText, type ApprovalView, type DocView,
} from './approval-message.js';
import { noticeText, type FlowNotice } from './flow-notices.js';
import {
  escapeHtml, type Keyboard, type RoutineBot, type RoutineFlow, type RoutineInbox, type RoutinePress, type RoutineReply, type RoutineSpot,
} from './telegram-doc.js';

type SavedApproval = RoutineSpot & ApprovalSheet & {
  bot: string;
  kind: 'doc' | 'push';
  view: ApprovalView;
  messageId?: number;
  pendingSend?: true;
  resendToken?: string; // The entry whose message takes the place of this one.
  group?: true; // Sent as to a private chat, but the answer named another kind: only the group notice may stay there.
  done?: true;
};

// key: the bot as it was when the input came in. The same object can be given another chat later.
type Received<T> = T & { key: string };

type Deps = { bot(): RoutineBot | undefined; flow(): RoutineFlow | undefined; language(): Language; wait?(ms: number): Promise<void> };

const KEPT_MESSAGES = 100;
const RETRIES = 3;
const RETRY_MS = 500;
const MAX_ANSWER = 200; // Telegram refuses a longer answer to a button.

const ENDINGS = { approve: 'approved', reject: 'rejected', job_retest: 'retested' } as const;
const ALREADY: Record<ApprovalEnd['state'], ApprovalNotice> = {
  approved: 'alreadyApproved', rejected: 'alreadyRejected', retested: 'alreadyRetested', stopped: 'alreadyStopped', failed: 'past',
};

const spotOf = ({ runId, nodeId, visit }: RoutineSpot): RoutineSpot => ({ runId, nodeId, visit });

/** How the wait for an approval ended, or null while it lasts. */
export function approvalEnd(run: FlowRun | null, { nodeId, visit }: Omit<RoutineSpot, 'runId'>): ApprovalEnd | null {
  if (!run) return { state: 'stopped' };
  // A later rework makes the decision inactive, which does not change how this wait ended.
  const settled = run.decisions.find((d) => Object.hasOwn(ENDINGS, d.action) && d.nodeId === nodeId && d.visit === visit);
  if (settled) {
    const state = ENDINGS[settled.action as keyof typeof ENDINGS];
    const via = settled.via ?? 'dashboard';
    return state === 'rejected' ? { state, via, reworkTo: settled.reworkTo ?? nodeId } : { state, via };
  }
  const pause = run.steps[nodeId]?.pause;
  if (run.finishedAt !== undefined || !pause) return { state: 'stopped' };
  if (pause.kind === 'approve' && pause.visit === visit) return null;
  const key = `routine.${pause.kind}`;
  return { state: 'failed', stopText: Object.hasOwn(HUB_TEXT, key) ? (key as ApprovalStopText) : 'routine.failure' };
}

function isWaiting(run: FlowRun, entry: SavedApproval): boolean {
  const pause = run.steps[entry.nodeId]?.pause;
  return approvalEnd(run, entry) === null && pause?.kind === 'approve'
    && pause.artifactId === entry.artifactId && pause.artifactVersion === entry.artifactVersion;
}

const forGroup = (message: string, language: Language) => `${message}\n${hubText(language, 'routine.groupApprove')}`;

function groupHtml(run: FlowRun | null, nodeId: string, language: Language): string {
  if (!run) return escapeHtml(hubText(language, 'routine.groupApprove'));
  const node = run.definition.nodes.find(({ id }) => id === nodeId);
  const { title, message } = noticeText({
    kind: 'approve', defId: run.defId, defName: run.defName, step: node ? stepName(node) : nodeId,
    repoId: run.repoId, repoIds: runRepos(run).map(({ repoId }) => repoId), repoGroupName: run.repoGroupName,
  }, language);
  return `<b>${escapeHtml(title)}</b>\n${escapeHtml(forGroup(message, language))}`;
}

// Told from what is saved, not from a drawn screen: drawing the approval of a push takes a preview, which a restart loses.
function takes({ gen, view }: SavedApproval, pressed: { gen: number; action: ApprovalAction }): boolean {
  if (pressed.gen !== gen) return false;
  const { action } = pressed;
  switch (view.at) {
    case 'start': return action === 'ok' || action === 'fix' || action === 'full' || action === 'file';
    case 'full': return action === 'back' || action === 'nop' || (typeof action === 'object' && 'page' in action);
    default: return false;
  }
}

function isSaved(value: unknown): value is SavedApproval {
  const m = value as Partial<SavedApproval> | null;
  return typeof m?.token === 'string' && typeof m.bot === 'string' && typeof m.runId === 'string' && typeof m.nodeId === 'string'
    && typeof m.visit === 'number' && typeof m.artifactId === 'string' && typeof m.artifactVersion === 'number'
    && (m.kind === 'doc' || m.kind === 'push') && typeof m.gen === 'number' && typeof m.view?.at === 'string';
}

export class TelegramApprovals implements RoutineInbox {
  private messages: SavedApproval[] = [];
  private readonly lines = new Map<string, Promise<void>>();
  // Not saved: after a restart such a message is worth another try.
  private readonly uneditable = new Set<string>();

  constructor(private readonly file: string, private readonly deps: Deps) {
    const read = readJsonObject(file);
    if (!read.ok) logger.warn(`Could not read the approval messages: ${file}`);
    const saved = read.ok ? read.value?.messages : undefined;
    if (Array.isArray(saved)) this.messages = saved.filter(isSaved);
  }

  /** title and message: the notice, which is all that a group gets. */
  async open(approval: NonNullable<FlowNotice['approval']>, { title, message }: { title: string; message: string }): Promise<void> {
    try {
      const flow = this.deps.flow();
      const bot = this.deps.bot();
      if (!flow || !bot) return;
      if (!bot.isPrivate) {
        await bot.sendRoutineNotice(title, forGroup(message, this.deps.language()));
        return;
      }
      const { runId, nodeId, visit, artifactId, artifactVersion } = approval;
      const run = flow.readRun(runId);
      if (!run) return;
      // TODO: save an entry of kind 'push' here once its screen exists. Until then it must neither be drawn as a document nor approved.
      if (pushJobAfter(run.definition, nodeId) !== null) {
        await bot.sendRoutineNotice(title, message);
        return;
      }
      // One wait has one message with working buttons, even if its notice comes twice.
      if (this.messages.some((m) => m.runId === runId && m.nodeId === nodeId && m.visit === visit && m.bot === bot.key && !m.done)) return;
      const token = crypto.randomBytes(8).toString('hex');
      this.messages.push({
        runId, nodeId, visit, artifactId, artifactVersion, token, bot: bot.key, kind: 'doc', gen: 1, view: { at: 'start' }, pendingSend: true,
      });
      this.prune();
      // Saved before anything is awaited: the notice is already marked as told, so nothing else brings this wait back after a restart.
      this.save();
      await this.inLine(token, () => this.check(token, true));
    } catch (err) {
      logger.warn(`Could not open an approval message: ${(err as Error).message}`);
    }
  }

  /** With every change of a run */
  runChanged(run: FlowRun): void {
    try {
      for (const { token, runId, done } of this.messages) {
        if (runId === run.id && !done) void this.inLine(token, () => this.check(token, false));
      }
    } catch (err) {
      logger.warn(`Could not follow run ${run.id} in the approval messages: ${(err as Error).message}`);
    }
  }

  /** After the hub has recovered, and when a bot is set */
  async reconcile(): Promise<void> {
    try {
      const flow = this.deps.flow();
      if (!flow) return;
      await flow.recovered;
      await Promise.all(this.messages.filter((m) => !m.done).map(({ token }) => this.inLine(token, () => this.check(token, true))));
    } catch (err) {
      logger.warn(`Could not check the approval messages: ${(err as Error).message}`);
    }
  }

  async press(press: RoutinePress): Promise<void> {
    try {
      const received = { ...press, key: press.bot.key };
      const read = readApprovalPress(press.data);
      if (!read) return await this.expire(received);
      await this.inLine(read.token, () => this.pressed(read, received));
    } catch (err) {
      logger.warn(`Could not take an approval button: ${(err as Error).message}`);
    }
  }

  owns(messageId: number, key: string): boolean {
    return this.messages.some((m) => m.messageId === messageId && m.bot === key);
  }

  ownsButton(data: string, key: string): boolean {
    return this.named(data)?.bot === key;
  }

  async reply(reply: RoutineReply): Promise<void> {
    try {
      const received = { ...reply, key: reply.bot.key };
      const entry = this.messages.find((m) => m.messageId === reply.messageId && m.bot === received.key)
        ?? reply.buttons.map((data) => this.named(data)).find((m) => m?.bot === received.key);
      if (!entry) return await this.tell(received, hubText(this.deps.language(), 'routine.answerThere'));
      await this.inLine(entry.token, () => this.replied(entry, received));
    } catch (err) {
      logger.warn(`Could not take an approval reply: ${(err as Error).message}`);
    }
  }

  // One job at a time for each message, so that an older screen never lands on a newer one.
  private inLine(token: string, job: () => Promise<void>): Promise<void> {
    const next = (this.lines.get(token) ?? Promise.resolve()).then(job).catch((err) => {
      logger.warn(`Could not handle an approval message: ${(err as Error).message}`);
    });
    this.lines.set(token, next);
    void next.then(() => {
      if (this.lines.get(token) === next) this.lines.delete(token);
    });
    return next;
  }

  private find(token: string): SavedApproval | undefined {
    return this.messages.find((m) => m.token === token);
  }

  private named(data: string): SavedApproval | undefined {
    const read = readApprovalPress(data);
    return read ? this.find(read.token) : undefined;
  }

  private prune(): void {
    const next = new Set(this.messages.filter((m) => !m.done).map((m) => m.resendToken));
    while (this.messages.length > KEPT_MESSAGES) {
      const at = [(m: SavedApproval) => m.done, (m: SavedApproval) => !m.pendingSend]
        .map((goes) => this.messages.findIndex((m) => goes(m) && !next.has(m.token))).find((index) => index >= 0);
      if (at === undefined) return;
      this.messages.splice(at, 1);
    }
  }

  private current({ bot, key }: Received<{ bot: RoutineBot }>): boolean {
    return bot.key === key && this.deps.bot()?.key === key;
  }

  private close(entry: SavedApproval): void {
    entry.done = true;
    delete entry.pendingSend;
    this.save();
  }

  // Only for buttons that can never work again: expirePress removes them after a wait, without another look at the settings.
  private async expire({ bot, key, queryId, messageId }: Received<RoutinePress>, entry?: SavedApproval): Promise<void> {
    const now = this.deps.bot();
    // While Telegram is turned off the message is left as it is, since it works again once the same bot is back.
    if (!now) return;
    if (entry && !entry.done && entry.bot !== now.key) this.close(entry);
    if (bot.key === key) await bot.expirePress(queryId, messageId);
  }

  private async tell(reply: Received<RoutineReply>, text: string): Promise<void> {
    if (this.current(reply)) await reply.bot.sendRoutine(escapeHtml(text), null, reply.incomingId);
  }

  /**
   * The bot of now, if the entry is still meant for its chat. Whatever shows an entry goes out through this, and nothing may be
   * awaited between the call and the request: a bot kept over a wait still writes to the chat it was made for.
   */
  private botFor(entry: SavedApproval): RoutineBot | undefined {
    const bot = this.deps.bot();
    if (!bot || bot.key === entry.bot) return bot;
    if (!entry.done) this.close(entry);
    return undefined;
  }

  /** draw must not wait for anything: the run is read right before the request, so that a settled approval is never asked for. */
  private async post(entry: SavedApproval, flow: RoutineFlow, draw: (run: FlowRun) => { html: string; keyboard: Keyboard }): Promise<void> {
    const run = flow.readRun(entry.runId);
    if (!run || !isWaiting(run, entry)) return this.close(entry);
    const bot = this.botFor(entry);
    if (!bot) return;
    const { html, keyboard } = draw(run);
    const sent = await bot.sendRoutine(html, keyboard).catch(() => null);
    if (!sent) {
      logger.warn(`Could not send the approval message of run ${entry.runId}`);
      return;
    }
    entry.messageId = sent.messageId;
    delete entry.pendingSend;
    if (!sent.isPrivate) entry.group = true;
    this.save();
    await this.check(entry.token, true);
  }

  private async edit(entry: SavedApproval, html: string, keyboard: Keyboard | null): Promise<boolean> {
    if (entry.messageId === undefined) return false;
    return await this.botFor(entry)?.editRoutine(entry.messageId, html, keyboard).catch(() => false) ?? false;
  }

  private async editLast(entry: SavedApproval, html: string): Promise<void> {
    if (!this.deps.bot()) return;
    const edited = await this.edit(entry, html, null);
    if (entry.done) return;
    if (!edited) {
      this.uneditable.add(entry.token);
      return;
    }
    this.uneditable.delete(entry.token);
    this.close(entry);
  }

  private async finish(entry: SavedApproval, run: FlowRun | null, end: ApprovalEnd): Promise<void> {
    await this.editLast(entry, drawEnd(run, entry, end, this.deps.language()));
  }

  private async check(token: string, retry: boolean): Promise<void> {
    const flow = this.deps.flow();
    if (!flow) return;
    await flow.recovered;
    const entry = this.find(token);
    if (!entry || entry.done) return;
    if (entry.messageId === undefined) return this.post(entry, flow, (run) => this.draw(entry, run, flow));
    if (!this.botFor(entry) || (!retry && this.uneditable.has(token))) return;
    const run = flow.readRun(entry.runId);
    if (entry.group) return this.editLast(entry, groupHtml(run, entry.nodeId, this.deps.language()));
    const end = approvalEnd(run, entry);
    if (end) await this.finish(entry, run, end);
  }

  private draw(entry: SavedApproval, run: FlowRun, flow: RoutineFlow): { html: string; keyboard: Keyboard } {
    return drawDoc(run, entry, flow.readArtifact(entry.runId, entry.artifactId), entry.view as DocView, this.deps.language());
  }

  private async redraw(entry: SavedApproval, run: FlowRun, flow: RoutineFlow): Promise<void> {
    const { html, keyboard } = this.draw(entry, run, flow);
    await this.edit(entry, html, keyboard);
  }

  private async pressed(read: { token: string; gen: number; action: ApprovalAction }, press: Received<RoutinePress>): Promise<void> {
    const { bot, key, queryId, messageId } = press;
    const { token, action } = read;
    const entry = this.find(token);
    if (!this.current(press)) return this.expire(press, entry);
    const language = this.deps.language();
    const answer = (notice?: ApprovalNotice) => bot.answerPress(queryId, notice && approvalText(language, notice));
    if (!press.isPrivate) {
      await bot.answerPress(queryId, hubText(language, 'routine.groupApprove'));
      if (entry?.group && entry.bot === key) await this.check(token, true);
      return;
    }
    // Also a copy whose answer was lost: only the message with the saved number has working buttons.
    if (!entry || entry.bot !== key || entry.messageId === undefined || entry.messageId !== messageId) return this.expire(press, entry);
    const flow = this.deps.flow();
    if (!flow) return answer('off');
    await flow.recovered;
    if (!this.current(press)) return this.expire(press, entry);
    const run = flow.readRun(entry.runId);
    const end = approvalEnd(run, entry);
    if (end) {
      await answer(ALREADY[end.state]);
      if (!entry.done) await this.finish(entry, run, end);
      return;
    }
    if (entry.done || !run) return this.expire(press, entry);
    if (!takes(entry, read)) {
      await answer('screenChanged');
      return this.redraw(entry, run, flow);
    }
    if (action === 'nop') return answer();
    if (action === 'ok') return this.approve(entry, flow, press);
    // TODO: open the screens that send the run back once they exist.
    if (action === 'fix') return bot.answerPress(queryId, hubText(language, 'routine.answerThere'));
    if (action === 'back') entry.view = { at: 'start' };
    else {
      const markdown = flow.readArtifact(entry.runId, entry.artifactId);
      if (markdown === null) return answer('noDocument');
      if (action === 'file') {
        const { name, content } = docFile(run, entry, markdown);
        const sent = await this.botFor(entry)?.sendDocument(name, content, undefined, entry.messageId).catch(() => false);
        return answer(sent ? undefined : 'fileFailed');
      }
      entry.view = { at: 'full', page: typeof action === 'object' && 'page' in action ? action.page : 0 };
    }
    entry.gen += 1;
    this.save();
    await answer();
    await this.redraw(entry, run, flow);
  }

  private async pauseBeforeRetry(): Promise<void> {
    if (this.deps.wait) return this.deps.wait(RETRY_MS);
    await new Promise<void>((resolve) => setTimeout(resolve, RETRY_MS));
  }

  private async approve(entry: SavedApproval, flow: RoutineFlow, press: Received<RoutinePress>): Promise<void> {
    const { bot, queryId } = press;
    const language = this.deps.language();
    for (let attempt = 0; ; attempt++) {
      if (!this.current(press)) return this.expire(press, entry);
      const result = await flow.approve(spotOf(entry), { artifactVersion: entry.artifactVersion });
      const run = flow.readRun(entry.runId);
      const end = approvalEnd(run, entry);
      if (end) {
        await bot.answerPress(queryId, result.ok ? undefined : approvalText(language, ALREADY[end.state]));
        return this.finish(entry, run, end);
      }
      if (result.ok) return bot.answerPress(queryId);
      if (result.why !== 'busy') return bot.answerPress(queryId, Array.from(result.error).slice(0, MAX_ANSWER).join(''));
      if (attempt === RETRIES) return bot.answerPress(queryId, approvalText(language, 'busy'));
      await this.pauseBeforeRetry();
    }
  }

  private async replied(entry: SavedApproval, reply: Received<RoutineReply>): Promise<void> {
    if (!this.current(reply)) return;
    const language = this.deps.language();
    if (!reply.isPrivate) return this.tell(reply, hubText(language, 'routine.groupApprove'));
    const flow = this.deps.flow();
    if (!flow) return this.tell(reply, approvalText(language, 'off'));
    await flow.recovered;
    const run = flow.readRun(entry.runId);
    const end = approvalEnd(run, entry);
    if (end) {
      await this.tell(reply, approvalText(language, ALREADY[end.state]));
      if (!entry.done && entry.messageId !== undefined) await this.finish(entry, run, end);
      return;
    }
    if (entry.done || entry.messageId === undefined) return this.tell(reply, hubText(language, 'routine.answerThere'));
    await this.tell(reply, approvalText(language, entry.messageId === reply.messageId ? 'useButtons' : 'screenChanged'));
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, { messages: this.messages });
    } catch (err) {
      logger.warn(`Could not save the approval messages: ${(err as Error).message}`);
    }
  }
}
