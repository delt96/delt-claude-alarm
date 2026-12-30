import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { stepName } from '../flow/definition.js';
import { defaultReworkTo, pushJobAfter, retestJobBefore } from '../flow/job-rules.js';
import { formerChoices, type Choices } from '../flow/push-decisions.js';
import type { PushPreview } from '../flow/push-preview.js';
import { runRepos } from '../flow/run-repos.js';
import { isBlank } from '../flow/text.js';
import type { FlowRun } from '../flow/types.js';
import { HUB_TEXT, hubText } from '../shared/hub-text.js';
import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import type { Language } from '../shared/language.js';
import { logger } from '../shared/logger.js';
import {
  approvalText, docFile, drawDoc, drawEnd, drawPush, drawPushConfirm, drawResendFailed, drawResent, drawRetest, drawReworkConfirm,
  drawReworkInput, drawReworkPick, readApprovalPress, reworkSteps, toDecide, type ApprovalAction, type ApprovalEnd, type ApprovalNotice,
  type ApprovalSheet, type ApprovalStopText, type ApprovalView, type BlockReason, type DocView,
} from './approval-message.js';
import { noticeText, type FlowNotice } from './flow-notices.js';
import { drawMore, drawPick, drawPicked } from './push-choice-message.js';
import { Resends, type Later } from './resends.js';
import {
  escapeHtml, type Keyboard, type RoutineBot, type RoutineFlow, type RoutineInbox, type RoutinePress, type RoutineReply, type RoutineResult,
  type RoutineSeen, type RoutineSpot,
} from './telegram-doc.js';

type SavedApproval = RoutineSpot & ApprovalSheet & {
  bot: string;
  kind: 'doc' | 'push';
  view: ApprovalView;
  messageId?: number;
  pendingSend?: true;
  // The engine refused what the message shows, so it can never approve again. The entry of resendToken asks anew in its place.
  superseded?: true;
  resendToken?: string;
  group?: true; // Sent as to a private chat, but the answer named another kind: only the group notice may stay there.
  done?: true;
  // Of a push only. seen: what the message shows, left out unless every remote and push target in it is known.
  seen?: RoutineSeen;
  truncated?: boolean;
  canApprove?: boolean;
  blockReason?: BlockReason[];
  lastTargets?: Record<string, string>; // The last push target known of each repository, as a hash.
  moved?: string[]; // Repositories whose target has been another one during this wait.
};

type Draft = { comment: string; photo: boolean };

// key: the bot as it was when the input came in. The same object can be given another chat later.
type Received<T> = T & { key: string };

type Deps = { bot(): RoutineBot | undefined; flow(): RoutineFlow | undefined; language(): Language; wait?(ms: number): Promise<void>; later?: Later };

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

/** Also ended where the same visit waits for another document. */
const endOf = (run: FlowRun | null, entry: SavedApproval): ApprovalEnd | null =>
  approvalEnd(run, entry) ?? (run && isWaiting(run, entry) ? null : { state: 'failed', stopText: 'routine.approve' });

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

/** The message under a reply that confirms sending the run back */
const confirmIdOf = ({ view }: SavedApproval) => (view.at === 'reject_confirm' ? view.confirmMessageId : undefined);

const choicesIn = (view: ApprovalView): Choices | undefined => ('choices' in view ? view.choices : undefined);
/** The choices of a screen, for the next one to take along */
const keptIn = (view: ApprovalView): { choices?: Choices } => (choicesIn(view) ? { choices: choicesIn(view) } : {});
const hasFix = (choices: Choices) => Object.values(choices).includes('fix');
/** The first screen of a push, with the choices there are */
const startWith = (choices: Choices | null | undefined): ApprovalView => (choices && Object.keys(choices).length > 0 ? { at: 'start', choices } : { at: 'start' });

/** Whether the choices of a screen are about what there is to decide now, with none missing that the screen builds on */
function fitsRun({ nodeId, view }: SavedApproval, run: FlowRun): boolean {
  const choices = choicesIn(view);
  if (!choices) return true;
  const ids = toDecide(run, nodeId).map(({ id }) => id);
  if (!Object.keys(choices).every((id) => ids.includes(id))) return false;
  if (view.at === 'pick' && ids[view.index] === undefined) return false;
  const needed = view.at === 'picked' ? ids : view.at === 'pick' ? ids.slice(0, view.index) : [];
  return needed.every((id) => Object.hasOwn(choices, id));
}

/** The screens of a push that show what is pushed. Going back pushes nothing, so a confirmation with something to fix is none. */
const showsPush = ({ kind }: SavedApproval, view: ApprovalView) => kind === 'push'
  && (view.at === 'start' || view.at === 'confirm_push' || view.at === 'more' || (view.at === 'picked' && !hasFix(view.choices)));

/** Whether the message showed all that an approval of the push is about. The drawn button alone does not tell: old data can be sent again. */
const canPush = ({ kind, superseded, canApprove, truncated, seen }: SavedApproval) =>
  kind === 'push' && !superseded && canApprove === true && truncated === false && isFullSeen(seen);

const isWriting = ({ view }: SavedApproval) => view.at === 'reject_input' || view.at === 'reject_confirm';

// Told from what is saved, not from a drawn screen: drawing the approval of a push takes a preview, which a restart loses.
function takes(entry: SavedApproval, pressed: { gen: number; action: ApprovalAction }, messageId: number, run: FlowRun): boolean {
  if (pressed.gen !== entry.gen) return false;
  const { action } = pressed;
  if (messageId === confirmIdOf(entry)) return action === 'c_fix' || action === 'again' || action === 'cancel';
  const { view } = entry;
  switch (view.at) {
    case 'start': {
      if (action === 'fix') return true;
      if (entry.kind === 'doc') return action === 'ok' || action === 'full' || action === 'file';
      const isAsking = toDecide(run, entry.nodeId).length > 0;
      if (action === 'ok') return !isAsking;
      if (action === 'go' || action === 'pick') return isAsking;
      return action === 'reread' || action === 'more' || (action === 'retest' && retestJobBefore(run.definition, entry.nodeId) !== null);
    }
    case 'pick': {
      if (action === 'back' || action === 'nop') return true;
      if (typeof action !== 'object') return false;
      if ('choose' in action) return action.choose === view.index;
      if (!('decision' in action)) return false;
      // Those before it are chosen, so that none is passed over.
      const items = toDecide(run, entry.nodeId);
      return action.decision < items.length && items.slice(0, action.decision).every(({ id }) => Object.hasOwn(view.choices, id));
    }
    case 'picked':
      if (action === 'back') return true;
      if (hasFix(view.choices)) return action === 'c_pick' && defaultReworkTo(run.definition, entry.nodeId) !== undefined;
      return action === 'c_ok' || action === 'reread';
    case 'confirm_push': return entry.kind === 'push' && (action === 'c_ok' || action === 'back');
    case 'confirm_retest': return entry.kind === 'push' && (action === 'c_retest' || action === 'back');
    case 'more':
    case 'full': return action === 'back' || action === 'nop' || (typeof action === 'object' && 'page' in action);
    case 'reject_pick': return action === 'back' || (typeof action === 'object' && 'step' in action && action.step < reworkSteps(run, entry.nodeId).length);
    case 'reject_input':
    case 'reject_confirm': return action === 'back' || action === 'fix';
  }
}

/** The screen that a button opens */
function viewAfter({ nodeId, view }: SavedApproval, action: ApprovalAction, run: FlowRun): ApprovalView {
  const choices = choicesIn(view);
  if (action === 'go') return { at: 'picked', choices: Object.fromEntries(toDecide(run, nodeId).map(({ id, recommend }) => [id, choices?.[id] ?? recommend])) };
  if (action === 'pick') return { at: 'pick', index: 0, choices: choices ?? {} };
  if (action === 'more') return { at: 'more', page: 0, ...keptIn(view) };
  if (typeof action === 'object' && 'choose' in action) {
    const items = toDecide(run, nodeId);
    const chosen = { ...choices, [items[action.choose].id]: action.as };
    return action.choose === items.length - 1 ? { at: 'picked', choices: chosen } : { at: 'pick', index: action.choose + 1, choices: chosen };
  }
  if (typeof action === 'object' && 'decision' in action) return { at: 'pick', index: action.decision, choices: choices ?? {} };
  if (action === 'full') return { at: 'full', page: 0 };
  if (action === 'ok') return { at: 'confirm_push' };
  if (action === 'retest') return { at: 'confirm_retest', ...keptIn(view) };
  if (typeof action === 'object' && 'page' in action) return view.at === 'more' ? { ...view, page: action.page } : { at: 'full', page: action.page };
  if (action === 'again' && view.at === 'reject_confirm') return { at: 'reject_input', reworkTo: view.reworkTo, ...keptIn(view) };
  if (action === 'fix' || typeof action === 'object') {
    const steps = reworkSteps(run, nodeId);
    const step = typeof action === 'object' ? steps[action.step] : steps.length === 1 ? steps[0] : undefined;
    return { ...(step ? { at: 'reject_input', reworkTo: step.id } : { at: 'reject_pick' }), ...keptIn(view) };
  }
  return startWith(choices);
}

function isSaved(value: unknown): value is SavedApproval {
  const m = value as Partial<SavedApproval> | null;
  return typeof m?.token === 'string' && typeof m.bot === 'string' && typeof m.runId === 'string' && typeof m.nodeId === 'string'
    && typeof m.visit === 'number' && typeof m.artifactId === 'string' && typeof m.artifactVersion === 'number'
    && (m.kind === 'doc' || m.kind === 'push') && typeof m.gen === 'number' && typeof m.view?.at === 'string'
    && (!m.superseded || typeof m.messageId === 'number');
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function isFullSeen(value: unknown): value is RoutineSeen {
  if (!isRecord(value)) return false;
  const all = Object.values(value);
  return all.length > 0 && all.every((one) => isRecord(one) && [one.head, one.remote, one.targetId].every((part) => typeof part === 'string' && part !== ''));
}

const isChoices = (value: unknown): value is Choices => isRecord(value) && Object.values(value).every((choice) => choice === 'fix' || choice === 'keep');

/** Drops what is not as it was saved. Without it the push cannot be approved until it is read again. */
function cleaned(entry: SavedApproval): SavedApproval {
  const { seen, lastTargets, moved, view } = entry;
  if ((view.at === 'pick' || view.at === 'picked' || 'choices' in view) && !isChoices(choicesIn(view))) entry.view = { at: 'start' };
  if (seen !== undefined && !isFullSeen(seen)) delete entry.seen;
  if (lastTargets !== undefined && !(isRecord(lastTargets) && Object.values(lastTargets).every((id) => typeof id === 'string'))) delete entry.lastTargets;
  if (moved !== undefined && !(Array.isArray(moved) && moved.every((repoId) => typeof repoId === 'string'))) delete entry.moved;
  return entry;
}

export class TelegramApprovals implements RoutineInbox {
  private messages: SavedApproval[] = [];
  private readonly lines = new Map<string, Promise<void>>();
  // Not saved: after a restart such a message is worth another try.
  private readonly uneditable = new Set<string>();
  // Never saved or logged: what a person wrote is gone with the hub.
  private readonly drafts = new Map<string, Draft>();
  // What the message of a push was drawn from, null where it could not be read. Changed only together with seen, and never saved or
  // logged: the errors in it can hold folder paths and addresses.
  private readonly previews = new Map<string, PushPreview | null>();

  private readonly resends: Resends;

  constructor(private readonly file: string, private readonly deps: Deps) {
    this.resends = new Resends(deps.later);
    const read = readJsonObject(file);
    if (!read.ok) logger.warn(`Could not read the approval messages: ${file}`);
    const saved = read.ok ? read.value?.messages : undefined;
    if (Array.isArray(saved)) this.messages = saved.filter(isSaved).map(cleaned);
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
      // One wait has one message with working buttons, even if its notice comes twice.
      if (this.messages.some((m) => m.runId === runId && m.nodeId === nodeId && m.visit === visit && m.bot === bot.key && !m.done)) return;
      const token = crypto.randomBytes(8).toString('hex');
      const kind = pushJobAfter(run.definition, nodeId) === null ? 'doc' : 'push';
      // An approval that the hub took back is asked for again with what was chosen then.
      const view = startWith(kind === 'push' ? formerChoices(run, nodeId) : null);
      this.messages.push({ runId, nodeId, visit, artifactId, artifactVersion, token, bot: bot.key, kind, gen: 1, view, pendingSend: true });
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
    return this.at(messageId, key) !== undefined;
  }

  ownsButton(data: string, key: string): boolean {
    return this.named(data)?.bot === key;
  }

  async reply(reply: RoutineReply): Promise<void> {
    try {
      const received = { ...reply, key: reply.bot.key };
      const entry = this.at(reply.messageId, received.key)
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

  private at(messageId: number, key: string): SavedApproval | undefined {
    return this.messages.find((m) => m.bot === key && (m.messageId === messageId || confirmIdOf(m) === messageId));
  }

  private named(data: string): SavedApproval | undefined {
    const read = readApprovalPress(data);
    return read ? this.find(read.token) : undefined;
  }

  private prune(): void {
    const next = new Set(this.messages.filter((m) => !m.done).map((m) => m.resendToken));
    while (this.messages.length > KEPT_MESSAGES) {
      const at = [(m: SavedApproval) => m.done, (m: SavedApproval) => !m.pendingSend && !m.superseded]
        .map((goes) => this.messages.findIndex((m) => goes(m) && !next.has(m.token))).find((index) => index >= 0);
      if (at === undefined) return;
      for (const { token } of this.messages.splice(at, 1)) this.forget(token);
    }
  }

  private current({ bot, key }: Received<{ bot: RoutineBot }>): boolean {
    return bot.key === key && this.deps.bot()?.key === key;
  }

  private forget(token: string): void {
    this.drafts.delete(token);
    this.previews.delete(token);
  }

  private close(entry: SavedApproval): void {
    entry.done = true;
    delete entry.pendingSend;
    this.forget(entry.token);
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

  private async postPush(entry: SavedApproval, flow: RoutineFlow): Promise<void> {
    if (!this.botFor(entry)) return;
    const read = await flow.pushPreview(spotOf(entry));
    if (!read.ok && read.why === 'busy') return;
    await this.post(entry, flow, (run) => {
      this.remember(entry, run, read.ok ? read.preview : null);
      const screen = this.draw(entry, run, flow);
      this.save();
      return screen;
    });
  }

  private async edit(entry: SavedApproval, html: string, keyboard: Keyboard | null, messageId = entry.messageId): Promise<boolean> {
    if (messageId === undefined) return false;
    return await this.botFor(entry)?.editRoutine(messageId, html, keyboard).catch(() => false) ?? false;
  }

  private async editLast(entry: SavedApproval, html: string): Promise<void> {
    if (!this.deps.bot()) return;
    const confirmId = confirmIdOf(entry);
    let edited = await this.edit(entry, html, null);
    if (confirmId !== undefined && !(await this.edit(entry, html, null, confirmId))) edited = false;
    if (entry.done) return;
    if (!edited) {
      this.uneditable.add(entry.token);
      return;
    }
    this.uneditable.delete(entry.token);
    this.close(entry);
  }

  private async finish(entry: SavedApproval, run: FlowRun | null, end: ApprovalEnd): Promise<void> {
    this.drafts.delete(entry.token);
    const isOwn = end.state === 'rejected' && end.via === 'telegram';
    const told: ApprovalEnd = isWriting(entry) && !isOwn ? { ...end, unsent: true } : end;
    await this.editLast(entry, drawEnd(run, entry, told, this.deps.language()));
  }

  /** tried: the sending of the message that takes the place of this one has just come to an end. */
  private async check(token: string, retry: boolean, tried = false): Promise<void> {
    const flow = this.deps.flow();
    if (!flow) return;
    await flow.recovered;
    const entry = this.find(token);
    if (!entry || entry.done) return;
    if (entry.messageId === undefined) {
      try {
        await (entry.kind === 'push' ? this.postPush(entry, flow) : this.post(entry, flow, (run) => this.draw(entry, run, flow)));
      } finally {
        this.followSend(entry);
        this.checkFormer(entry, retry);
      }
      return;
    }
    if (!this.botFor(entry) || (!retry && this.uneditable.has(token))) return;
    const run = flow.readRun(entry.runId);
    if (entry.group) return this.editLast(entry, groupHtml(run, entry.nodeId, this.deps.language()));
    if (entry.superseded) return this.showSuperseded(entry, run, tried);
    const end = approvalEnd(run, entry);
    if (end) await this.finish(entry, run, end);
  }

  /** While Telegram is turned off nothing is tried: setting the bot checks every message. */
  private followSend(entry: SavedApproval): void {
    const { token } = entry;
    if (entry.pendingSend && this.deps.bot()) this.resends.add(token, () => this.inLine(token, () => this.check(token, true)));
    else this.resends.drop(token);
  }

  /**
   * Has the message that this one takes the place of tell what came of the sending. Only this way round, and never awaited: a check
   * of the former message that started this one again would go on forever, and two lines that wait for each other would stop both.
   */
  private checkFormer({ token, pendingSend }: SavedApproval, retry: boolean): void {
    const former = this.messages.find((m) => m.resendToken === token && !m.done);
    if (former) void this.inLine(former.token, () => this.check(former.token, retry || !pendingSend, true));
  }

  /** That the new message is out matters more than how the approval ended, which that one tells. */
  private async showSuperseded(entry: SavedApproval, run: FlowRun | null, tried: boolean): Promise<void> {
    const language = this.deps.language();
    const next = this.messages.find(({ token }) => token === entry.resendToken);
    if (next?.messageId !== undefined) return this.editLast(entry, drawResent(run, entry, language));
    const end = endOf(run, entry);
    if (end || !run) return this.finish(entry, run, end ?? { state: 'stopped' });
    if (!next?.pendingSend) return this.editLast(entry, escapeHtml(approvalText(language, 'changed')));
    if (!tried) return;
    const { html, keyboard } = drawResendFailed(run, entry, language);
    if (await this.edit(entry, html, keyboard)) this.uneditable.delete(entry.token);
    else this.uneditable.add(entry.token);
  }

  /** The caller draws the screen from it and saves the entry before anything is awaited, so that seen is always what is shown. */
  private remember(entry: SavedApproval, run: FlowRun, preview: PushPreview | null): void {
    this.previews.set(entry.token, preview);
    delete entry.seen;
    if (preview) this.keepSeen(entry, preview);
    // Not only with the first screen: the last page of the choices can approve too.
    this.drawFirst(entry, run);
  }

  private keepSeen(entry: SavedApproval, preview: PushPreview): void {
    const seen = Object.fromEntries(preview.repos.map(({ repoId, head, remote, targetId }) => [repoId, { head, remote, targetId }]));
    if (isFullSeen(seen)) entry.seen = seen;
    const targets = new Map(Object.entries(entry.lastTargets ?? {}));
    const moved = new Set(entry.moved);
    for (const { repoId, targetId } of preview.repos) {
      // One that is not known now is compared once it is known again.
      if (targetId === null) continue;
      if (targets.has(repoId) && targets.get(repoId) !== targetId) moved.add(repoId);
      targets.set(repoId, targetId);
    }
    entry.lastTargets = Object.fromEntries(targets);
    if (moved.size > 0) entry.moved = [...moved];
  }

  private lacksPreview(entry: SavedApproval, view: ApprovalView): boolean {
    return showsPush(entry, view) && !this.previews.has(entry.token);
  }

  /** The first screen of a push. It also sets whether that can be approved, which the caller has to save. */
  private drawFirst(entry: SavedApproval, run: FlowRun, reason?: string): { html: string; keyboard: Keyboard } {
    const options = { moved: entry.moved, reason, choices: choicesIn(entry.view) };
    const { html, keyboard, truncated, canApprove, blockReason } = drawPush(run, entry, this.previews.get(entry.token) ?? null, this.deps.language(), options);
    Object.assign(entry, { truncated, canApprove, blockReason });
    return { html, keyboard };
  }

  private draw(entry: SavedApproval, run: FlowRun, flow: RoutineFlow, reason?: string): { html: string; keyboard: Keyboard } {
    const { view } = entry;
    const language = this.deps.language();
    if (view.at === 'reject_pick') return drawReworkPick(run, entry, language);
    if (view.at === 'reject_input' || view.at === 'reject_confirm') return drawReworkInput(run, entry, view.reworkTo, language);
    if (view.at === 'confirm_retest') return drawRetest(run, entry, language);
    if (entry.kind === 'push') {
      const preview = this.previews.get(entry.token) ?? null;
      const options = { moved: entry.moved, reason };
      if (view.at === 'pick') return drawPick(run, entry, view, language);
      if (view.at === 'picked') return drawPicked(run, entry, preview, view.choices, language, options);
      if (view.at === 'more') return drawMore(run, entry, preview, view.page, language);
      if (view.at === 'confirm_push' && preview) return drawPushConfirm(run, entry, preview, language, options);
      return this.drawFirst(entry, run, reason);
    }
    return drawDoc(run, entry, flow.readArtifact(entry.runId, entry.artifactId), view as DocView, language);
  }

  /** Shows the same screen again, whose buttons keep working even if the edit fails. */
  private async redraw(entry: SavedApproval, run: FlowRun, flow: RoutineFlow, reason?: string): Promise<void> {
    if (this.lacksPreview(entry, entry.view)) return this.reread(entry, flow, reason);
    const { html, keyboard } = this.draw(entry, run, flow, reason);
    this.save();
    await this.edit(entry, html, keyboard);
  }

  /**
   * Reads anew what would be pushed, for the screen that is wanted. Until that is read, nothing of the entry changes. Where the screen
   * would approve something else than was shown before, it starts over from the first one, with the choices kept.
   */
  private async reread(entry: SavedApproval, flow: RoutineFlow, reason?: string, wanted = entry.view): Promise<void> {
    const read = await flow.pushPreview(spotOf(entry));
    const run = flow.readRun(entry.runId);
    const end = endOf(run, entry);
    if (end || !run) return this.finish(entry, run, end ?? { state: 'stopped' });
    const bot = this.botFor(entry);
    if (!bot) return;
    if (!read.ok && read.why === 'busy') {
      const told = reason ?? approvalText(this.deps.language(), 'busy');
      if (showsPush(entry, entry.view) && this.previews.has(entry.token)) return this.redraw(entry, run, flow, told);
      await bot.sendRoutine(escapeHtml(told), null, entry.messageId).catch(() => null);
      return;
    }
    const shown = entry.seen;
    this.remember(entry, run, read.ok ? read.preview : null);
    const isSame = shown !== undefined && isDeepStrictEqual(shown, entry.seen);
    const stays = wanted.at === 'pick' || wanted.at === 'more' || (wanted.at === 'picked' && (hasFix(wanted.choices) || isSame));
    await this.show(entry, run, flow, stays ? wanted : startWith(choicesIn(wanted)), undefined, reason);
  }

  /** Opens another screen. A comment that waited for its second press can no longer be sent from here on. */
  private async show(
    entry: SavedApproval, run: FlowRun, flow: RoutineFlow, view: ApprovalView, answer?: () => Promise<void>, reason?: string,
  ): Promise<void> {
    const { token, view: left } = entry;
    const language = this.deps.language();
    const draft = this.drafts.get(token);
    this.drafts.delete(token);
    entry.view = view;
    entry.gen += 1;
    const { html: screen, keyboard } = this.draw(entry, run, flow, reason);
    this.save();
    await answer?.();
    if (left.at === 'reject_confirm') {
      // After a restart the text of that message is not known any more, and an edit has to give all of it.
      const html = draft ? drawReworkConfirm(run, entry, { reworkTo: left.reworkTo, ...draft }, language).html
        : escapeHtml(approvalText(language, view.at === 'reject_input' ? 'draftLost' : 'screenChanged'));
      await this.edit(entry, html, null, left.confirmMessageId);
    }
    await this.edit(entry, screen, keyboard);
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
    if (!entry || entry.bot !== key || messageId === undefined || (messageId !== entry.messageId && messageId !== confirmIdOf(entry))) {
      return this.expire(press, entry);
    }
    const flow = this.deps.flow();
    if (!flow) return answer('off');
    await flow.recovered;
    if (!this.current(press)) return this.expire(press, entry);
    if (entry.superseded) return entry.done ? this.expire(press, entry) : this.pressedSuperseded(entry, read, answer);
    const run = flow.readRun(entry.runId);
    const end = approvalEnd(run, entry);
    if (end) {
      await answer(ALREADY[end.state]);
      if (!entry.done) await this.finish(entry, run, end);
      return;
    }
    if (entry.done || !run) return this.expire(press, entry);
    if (!fitsRun(entry, run)) entry.view = { at: 'start' };
    if (!takes(entry, read, messageId, run)) {
      await answer('screenChanged');
      return this.redraw(entry, run, flow);
    }
    if (action === 'nop') return answer();
    if (entry.kind === 'push' && (action === 'ok' || action === 'c_ok') && !canPush(entry)) return answer('blocked');
    if (action === 'c_ok') return this.approvePush(entry, flow, press);
    if (action === 'c_pick' && entry.view.at === 'picked') {
      const { choices } = entry.view;
      const reworkTo = defaultReworkTo(run.definition, entry.nodeId)!;
      return this.decide(entry, flow, press, () => flow.reject(spotOf(entry), { artifactVersion: entry.artifactVersion, reworkTo, choices }));
    }
    if (action === 'c_retest') return this.decide(entry, flow, press, () => flow.retest(spotOf(entry)));
    if (action === 'ok' && entry.kind === 'doc') {
      return this.decide(entry, flow, press, () => flow.approve(spotOf(entry), { artifactVersion: entry.artifactVersion }));
    }
    if (action === 'c_fix' && entry.view.at === 'reject_confirm') {
      const { reworkTo } = entry.view;
      const draft = this.drafts.get(token);
      if (!draft) return this.show(entry, run, flow, { at: 'reject_input', reworkTo, ...keptIn(entry.view) }, () => answer('draftLost'));
      const { comment } = draft;
      return this.decide(entry, flow, press, () => flow.reject(spotOf(entry), { artifactVersion: entry.artifactVersion, comment, reworkTo }));
    }
    const view = viewAfter(entry, action, run);
    if (action === 'reread' || this.lacksPreview(entry, view)) {
      await answer('checking');
      return this.reread(entry, flow, undefined, action === 'reread' ? entry.view : view);
    }
    if (action === 'file' || view.at === 'full') {
      const markdown = flow.readArtifact(entry.runId, entry.artifactId);
      if (markdown === null) return answer('noDocument');
      if (action === 'file') {
        const { name, content } = docFile(run, entry, markdown);
        const sent = await this.botFor(entry)?.sendDocument(name, content, undefined, entry.messageId).catch(() => false);
        return answer(sent ? undefined : 'fileFailed');
      }
    }
    await this.show(entry, run, flow, view, answer);
  }

  private async pressedSuperseded(
    entry: SavedApproval, { gen, action }: { gen: number; action: ApprovalAction }, answer: (notice: ApprovalNotice) => Promise<void>,
  ): Promise<void> {
    const resends = action === 'resend' && gen === entry.gen;
    await answer(resends ? 'checking' : 'changed');
    const next = this.messages.find(({ token }) => token === entry.resendToken);
    if (resends && next?.pendingSend) void this.inLine(next.token, () => this.check(next.token, true));
    // Where the button to send again could not be shown, this press brings it.
    else await this.check(entry.token, true, this.uneditable.has(entry.token));
  }

  private async pauseBeforeRetry(): Promise<void> {
    if (this.deps.wait) return this.deps.wait(RETRY_MS);
    await new Promise<void>((resolve) => setTimeout(resolve, RETRY_MS));
  }

  /** Gives the decision of a press to the engine, again while that is busy. Null once the settings have changed: it is not sent then. */
  private async trySend(entry: SavedApproval, flow: RoutineFlow, press: Received<RoutinePress>, send: () => Promise<RoutineResult>) {
    for (let attempt = 0; ; attempt++) {
      if (!this.current(press)) return null;
      const result = await send();
      const run = flow.readRun(entry.runId);
      const end = approvalEnd(run, entry);
      if (end || result.ok || result.why !== 'busy' || attempt === RETRIES) return { result, run, end };
      await this.pauseBeforeRetry();
    }
  }

  /** Unless the decision settles the approval, the screen stays and can be pressed again. */
  private async decide(entry: SavedApproval, flow: RoutineFlow, press: Received<RoutinePress>, send: () => Promise<RoutineResult>): Promise<void> {
    const { bot, queryId } = press;
    const language = this.deps.language();
    const sent = await this.trySend(entry, flow, press, send);
    if (!sent) return this.expire(press, entry);
    const { result, run, end } = sent;
    if (end) {
      await bot.answerPress(queryId, result.ok ? undefined : approvalText(language, ALREADY[end.state]));
      return this.finish(entry, run, end);
    }
    if (result.ok) return bot.answerPress(queryId);
    await bot.answerPress(queryId, result.why === 'busy' ? approvalText(language, 'busy') : Array.from(result.error).slice(0, MAX_ANSWER).join(''));
  }

  /** The second press on a push. It is answered at once, since the remotes can take minutes, so what came of it is told on the screen. */
  private async approvePush(entry: SavedApproval, flow: RoutineFlow, press: Received<RoutinePress>): Promise<void> {
    const { artifactVersion, seen, view } = entry;
    const input = { artifactVersion, seen, ...(view.at === 'picked' && { choices: view.choices }) };
    await press.bot.answerPress(press.queryId, approvalText(this.deps.language(), 'checking'));
    const sent = await this.trySend(entry, flow, press, () => flow.approve(spotOf(entry), input));
    if (!sent) {
      // Not expire: the press is already answered. This closes the entry if the chat is another one now.
      this.botFor(entry);
      return;
    }
    const { result, run } = sent;
    const end = endOf(run, entry);
    if (end) return this.finish(entry, run, end);
    if (result.ok || !run) return;
    if (result.why === 'changed') return this.supersede(entry);
    await this.redraw(entry, run, flow, result.why === 'busy' ? approvalText(this.deps.language(), 'busy') : result.error);
  }

  /**
   * The engine found something else than the message shows, so what stands there now is asked in a new message. One write takes the
   * approval from the old entry and saves the new one: nothing else brings this wait back if the hub stops before the sending.
   */
  private supersede(entry: SavedApproval): void {
    const { artifactId, artifactVersion, bot, lastTargets, moved } = entry;
    const token = crypto.randomBytes(8).toString('hex');
    this.forget(entry.token);
    delete entry.seen;
    Object.assign(entry, { superseded: true, canApprove: false, gen: entry.gen + 1, resendToken: token });
    this.messages.push({
      ...spotOf(entry), artifactId, artifactVersion, token, bot, kind: 'push', gen: 1, view: startWith(choicesIn(entry.view)), canApprove: false, pendingSend: true,
      ...(lastTargets && { lastTargets: { ...lastTargets } }), ...(moved && { moved: [...moved] }),
    });
    this.prune();
    this.save();
    void this.inLine(token, () => this.check(token, true));
  }

  private async replied(entry: SavedApproval, reply: Received<RoutineReply>): Promise<void> {
    if (!this.current(reply)) return;
    const language = this.deps.language();
    if (!reply.isPrivate) return this.tell(reply, hubText(language, 'routine.groupApprove'));
    const flow = this.deps.flow();
    if (!flow) return this.tell(reply, approvalText(language, 'off'));
    await flow.recovered;
    if (!this.current(reply)) return;
    if (entry.superseded) {
      await this.tell(reply, approvalText(language, 'changed'));
      return this.check(entry.token, true);
    }
    const run = flow.readRun(entry.runId);
    const end = approvalEnd(run, entry);
    if (end) {
      await this.tell(reply, approvalText(language, ALREADY[end.state]));
      if (!entry.done && entry.messageId !== undefined) await this.finish(entry, run, end);
      return;
    }
    if (entry.done || entry.messageId === undefined || !run) return this.tell(reply, hubText(language, 'routine.answerThere'));
    if (reply.messageId === confirmIdOf(entry)) return this.tell(reply, approvalText(language, 'useButtons'));
    if (reply.messageId !== entry.messageId) return this.tell(reply, approvalText(language, 'screenChanged'));
    if (!isWriting(entry)) return this.tell(reply, approvalText(language, 'useButtons'));
    if (isBlank(reply.text)) return this.tell(reply, approvalText(language, 'needText'));
    await this.written(entry, run, flow, reply);
  }

  /** Asks under the reply whether its text is to be sent. */
  private async written(entry: SavedApproval, run: FlowRun, flow: RoutineFlow, reply: Received<RoutineReply>): Promise<void> {
    if (entry.view.at === 'reject_confirm') await this.show(entry, run, flow, { at: 'reject_input', reworkTo: entry.view.reworkTo, ...keptIn(entry.view) });
    if (entry.view.at !== 'reject_input') return;
    const { reworkTo } = entry.view;
    const draft: Draft = { comment: reply.text, photo: reply.photo !== undefined };
    const now = flow.readRun(entry.runId);
    if (!now || !isWaiting(now, entry)) return this.check(entry.token, true);
    const bot = this.botFor(entry);
    if (!bot || !this.current(reply)) return;
    const { html, keyboard } = drawReworkConfirm(now, { ...entry, gen: entry.gen + 1 }, { reworkTo, ...draft }, this.deps.language());
    const sent = await bot.sendRoutine(html, keyboard, reply.incomingId).catch(() => null);
    if (!sent) {
      logger.warn(`Could not ask for the confirmation of a comment on run ${entry.runId}`);
      return;
    }
    // Its buttons only work once its number is saved, so whatever returns before that has dropped the comment.
    if (!this.botFor(entry) || !this.current(reply)) return;
    entry.view = { at: 'reject_confirm', reworkTo, confirmMessageId: sent.messageId, ...keptIn(entry.view) };
    entry.gen += 1;
    if (sent.isPrivate) this.drafts.set(entry.token, draft);
    else entry.group = true;
    this.save();
    const after = flow.readRun(entry.runId);
    if (entry.group || !after || approvalEnd(after, entry)) return this.check(entry.token, true);
    await this.redraw(entry, after, flow);
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, { messages: this.messages });
    } catch (err) {
      logger.warn(`Could not save the approval messages: ${(err as Error).message}`);
    }
  }
}
