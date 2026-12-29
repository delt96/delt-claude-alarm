import crypto from 'node:crypto';
import { stepName } from '../flow/definition.js';
import { runRepos } from '../flow/run-repos.js';
import { isBlank } from '../flow/text.js';
import type { FlowRun } from '../flow/types.js';
import { HUB_TEXT, hubText, repoLabel, type HubTextKey } from '../shared/hub-text.js';
import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import type { Language } from '../shared/language.js';
import { logger } from '../shared/logger.js';
import {
  chatFile, chatText, chatTurn, drawChat, drawChatEnd, readChatPress, type ChatAction, type ChatEnd, type ChatStopText, type ChatView,
} from './chat-message.js';
import { routineName } from './flow-notices.js';
import { Resends, type Later } from './resends.js';
import {
  escapeHtml, type Keyboard, type RoutineBot, type RoutineFlow, type RoutineInbox, type RoutinePress, type RoutineReply, type RoutineSpot,
} from './telegram-doc.js';

type SavedChat = RoutineSpot & {
  token: string;
  bot: string; // Empty where the wait began without a bot.
  gen: number;
  view: ChatView;
  turn: number | null;
  chatLength: number;
  messageId?: number;
  pendingSend?: true;
  skipped?: true;
  group?: true; // Sent as to a private chat, but the answer named another kind: only the group notice may stay there.
  done?: true;
};

// key: the bot as it was when the input came in. The same object can be given another chat later.
type Received<T> = T & { key: string };

type Deps = { bot(): RoutineBot | undefined; flow(): RoutineFlow | undefined; language(): Language; wait?(ms: number): Promise<void>; later?: Later };

const KEPT_MESSAGES = 100;
const RETRIES = 3;
const RETRY_MS = 500;
const MAX_ANSWER = 200; // Telegram refuses a longer answer to a button.

const spotOf = ({ runId, nodeId, visit }: RoutineSpot): RoutineSpot => ({ runId, nodeId, visit });
const waitKey = ({ nodeId, visit }: Omit<RoutineSpot, 'runId'>) => `${nodeId}:${visit}`;

/** How the wait for an answer ended, or null while it lasts. */
export function chatEnd(run: FlowRun | null, { nodeId, visit, chatLength }: { nodeId: string; visit: number; chatLength: number }): ChatEnd | null {
  if (!run) return { state: 'stopped' };
  // A later rework makes the decision inactive, which does not change how this wait ended.
  const confirmed = run.decisions.find((d) => d.action === 'confirm' && d.nodeId === nodeId && d.visit === visit);
  if (confirmed) return { state: 'confirmed', via: confirmed.via ?? 'dashboard' };
  const replied = run.chat.slice(chatLength).find((m) => m.nodeId === nodeId && m.role === 'user');
  if (replied) return { state: 'replied', via: replied.via ?? 'dashboard' };
  const pause = run.steps[nodeId]?.pause;
  if (run.finishedAt !== undefined || !pause) return { state: 'stopped' };
  if (pause.kind === 'chat' && pause.visit === visit) return null;
  const key = `routine.${pause.kind}`;
  return { state: 'failed', stopText: Object.hasOwn(HUB_TEXT, key) ? (key as ChatStopText) : 'routine.failure' };
}

/** What a reply to a message of an ended wait is told. */
function lateReply(run: FlowRun | null, nodeId: string, language: Language): string {
  if (!run || run.finishedAt !== undefined) return chatText(language, 'over');
  if (Object.values(run.steps).some((step) => step.pause?.kind === 'chat')) return chatText(language, 'staleReply');
  const step = run.steps[nodeId];
  // Only a confirmation of the current pass of the step counts: a rework can have brought the run back to it.
  if (run.decisions.some((d) => d.action === 'confirm' && d.nodeId === nodeId && d.at >= (step?.startedAt ?? 0))) return chatText(language, 'over');
  if (step?.status === 'running') return chatText(language, 'aiAnswering');
  return step?.pause ? hubText(language, 'routine.answerThere') : chatText(language, 'over');
}

function groupNotice(run: FlowRun, nodeId: string, language: Language): { title: string; message: string } {
  const node = run.definition.nodes.find(({ id }) => id === nodeId);
  const repo = repoLabel(language, { repoId: run.repoId, repoIds: runRepos(run).map((r) => r.repoId), repoGroupName: run.repoGroupName });
  return {
    title: `[${routineName(language, run)}] ${hubText(language, 'routine.chat')}`,
    message: `${repo} · ${node ? stepName(node) : nodeId}\n${hubText(language, 'routine.groupChat')}`,
  };
}

function nextView(action: Exclude<ChatAction, 'c_ok' | 'file' | 'nop'>): ChatView {
  if (typeof action === 'object') return { at: 'full', page: action.page };
  if (action === 'full') return { at: 'full', page: 0 };
  return { at: action === 'ok' ? 'confirm' : 'start' };
}

function isSaved(value: unknown): value is SavedChat {
  const m = value as Partial<SavedChat> | null;
  return typeof m?.token === 'string' && typeof m.bot === 'string' && typeof m.runId === 'string' && typeof m.nodeId === 'string'
    && typeof m.visit === 'number' && typeof m.gen === 'number' && typeof m.view?.at === 'string'
    && (m.turn === null || typeof m.turn === 'number') && typeof m.chatLength === 'number';
}

export class TelegramChats implements RoutineInbox {
  private messages: SavedChat[] = [];
  /** The waits of every open run that were sent or left out. They outlive their messages, of which only the last ones are kept. */
  private readonly told = new Map<string, string[]>();
  /** Without a usable file nothing tells an old wait from a new one, so all are left out until the hub has recovered. */
  private quiet: boolean;
  private readonly lines = new Map<string, Promise<void>>();
  // Not saved: after a restart such a message is worth another try.
  private readonly uneditable = new Set<string>();

  private readonly resends: Resends;

  constructor(private readonly file: string, private readonly deps: Deps) {
    this.resends = new Resends(deps.later);
    const read = readJsonObject(file);
    if (!read.ok) logger.warn(`Could not read the conversation messages: ${file}`);
    const { messages, told } = (read.ok && read.value) || {};
    this.quiet = !Array.isArray(messages) || typeof told !== 'object' || told === null;
    if (this.quiet) return;
    this.messages = (messages as unknown[]).filter(isSaved);
    for (const [runId, keys] of Object.entries(told as object)) {
      if (Array.isArray(keys)) this.told.set(runId, keys.filter((key) => typeof key === 'string'));
    }
  }

  /** With every change of a run, also while there is no bot */
  observe(run: FlowRun): void {
    try {
      if (this.record(run)) this.save();
      for (const entry of this.messages) {
        if (entry.runId === run.id && !entry.done && !entry.skipped) void this.inLine(entry.token, () => this.check(entry.token, false));
      }
    } catch (err) {
      logger.warn(`Could not follow run ${run.id} in the conversation messages: ${(err as Error).message}`);
    }
  }

  /** After the hub has recovered, and when a bot is set */
  async reconcile(): Promise<void> {
    try {
      const flow = this.deps.flow();
      if (!flow) return;
      await flow.recovered;
      const open = flow.openRuns();
      for (const run of open) this.record(run);
      const ids = new Set(open.map(({ id }) => id));
      for (const runId of [...this.told.keys()]) if (!ids.has(runId)) this.told.delete(runId);
      this.quiet = false;
      this.save();
      const waiting = this.messages.filter((m) => !m.done && !m.skipped);
      await Promise.all(waiting.map(({ token }) => this.inLine(token, () => this.check(token, true))));
    } catch (err) {
      logger.warn(`Could not check the conversation messages: ${(err as Error).message}`);
    }
  }

  async press(press: RoutinePress): Promise<void> {
    try {
      const received = { ...press, key: press.bot.key };
      const read = readChatPress(press.data);
      if (!read) return await this.expire(received);
      await this.inLine(read.token, () => this.pressed(read, received));
    } catch (err) {
      logger.warn(`Could not take a conversation button: ${(err as Error).message}`);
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
      logger.warn(`Could not take a conversation reply: ${(err as Error).message}`);
    }
  }

  // One job at a time for each message, so that an older screen never lands on a newer one.
  private inLine(token: string, job: () => Promise<void>): Promise<void> {
    const next = (this.lines.get(token) ?? Promise.resolve()).then(job).catch((err) => {
      logger.warn(`Could not handle a conversation message: ${(err as Error).message}`);
    });
    this.lines.set(token, next);
    void next.then(() => {
      if (this.lines.get(token) === next) this.lines.delete(token);
    });
    return next;
  }

  private find(token: string): SavedChat | undefined {
    return this.messages.find((m) => m.token === token);
  }

  private named(data: string): SavedChat | undefined {
    const read = readChatPress(data);
    return read ? this.find(read.token) : undefined;
  }

  // Nothing is awaited from looking a wait up to recording it, so that two callers never send it twice.
  private record(run: FlowRun): boolean {
    if (run.finishedAt !== undefined) return this.told.delete(run.id);
    const told = this.told.get(run.id) ?? [];
    const bot = this.deps.bot();
    let added = false;
    for (const [nodeId, { pause }] of Object.entries(run.steps)) {
      if (pause?.kind !== 'chat') continue;
      const key = waitKey({ nodeId, visit: pause.visit });
      if (told.includes(key)) continue;
      told.push(key);
      added = true;
      this.messages.push({
        runId: run.id, nodeId, visit: pause.visit,
        token: crypto.randomBytes(8).toString('hex'),
        bot: bot?.key ?? '',
        gen: 1,
        view: { at: 'start' },
        turn: chatTurn(run, nodeId),
        chatLength: run.chat.length,
        ...(this.quiet || !bot ? { skipped: true } : { pendingSend: true }),
      });
    }
    if (!added) return false;
    this.told.set(run.id, told);
    this.prune();
    return true;
  }

  private prune(): void {
    while (this.messages.length > KEPT_MESSAGES) {
      // A skipped wait has no message that could be answered, and told remembers it anyway.
      const at = [(m: SavedChat) => m.skipped, (m: SavedChat) => m.done, (m: SavedChat) => !m.pendingSend]
        .map((goes) => this.messages.findIndex(goes)).find((index) => index >= 0);
      if (at === undefined) return;
      this.messages.splice(at, 1);
    }
  }

  private current({ bot, key }: Received<{ bot: RoutineBot }>): boolean {
    return bot.key === key && this.deps.bot()?.key === key;
  }

  private close(entry: SavedChat): void {
    entry.done = true;
    delete entry.pendingSend;
    this.save();
  }

  // Only for buttons that can never work again: expirePress removes them after a wait, without another look at the settings.
  private async expire({ bot, key, queryId, messageId }: Received<RoutinePress>, entry?: SavedChat): Promise<void> {
    const now = this.deps.bot();
    // While Telegram is turned off the message is left as it is, since it works again once the same bot is back.
    if (!now) return;
    if (entry && !entry.done && entry.bot !== now.key) this.close(entry);
    if (bot.key === key) await bot.expirePress(queryId, messageId);
  }

  private async tell(reply: Received<RoutineReply>, text: string): Promise<void> {
    if (this.current(reply)) await reply.bot.sendRoutine(escapeHtml(text), null, reply.incomingId);
  }

  // Nothing may be awaited between the look at the bot and the request: the settings can change during any wait.
  private async edit(entry: SavedChat, html: string, keyboard: Keyboard | null): Promise<boolean> {
    const bot = this.deps.bot();
    if (!bot || entry.messageId === undefined) return false;
    if (bot.key !== entry.bot) {
      this.close(entry);
      return false;
    }
    return bot.editRoutine(entry.messageId, html, keyboard).catch(() => false);
  }

  private async editLast(entry: SavedChat, html: string): Promise<void> {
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

  private async finish(entry: SavedChat, run: FlowRun | null, end: ChatEnd): Promise<void> {
    await this.editLast(entry, drawChatEnd(run, entry, end, this.deps.language()));
  }

  private async hideFromGroup(entry: SavedChat, run: FlowRun | null): Promise<void> {
    const language = this.deps.language();
    const notice = run && groupNotice(run, entry.nodeId, language);
    await this.editLast(entry, notice ? `<b>${escapeHtml(notice.title)}</b>\n${escapeHtml(notice.message)}` : hubText(language, 'routine.groupChat'));
  }

  // The run and the bot are read after the last wait, right before anything goes out.
  private async check(token: string, retry: boolean): Promise<void> {
    const flow = this.deps.flow();
    if (!flow) return;
    await flow.recovered;
    const entry = this.find(token);
    if (!entry || entry.done || entry.skipped) return;
    const run = flow.readRun(entry.runId);
    const end = chatEnd(run, entry);
    if (entry.messageId === undefined && end) return this.close(entry);
    const bot = this.deps.bot();
    if (!bot) return;
    // A message of another bot or chat cannot be edited from here, and what was meant for that chat is not sent to this one.
    if (entry.bot !== bot.key) return this.close(entry);
    if (entry.messageId === undefined) {
      await this.send(entry, run!, bot);
      return this.followSend(entry);
    }
    if (!retry && this.uneditable.has(token)) return;
    if (entry.group) return this.hideFromGroup(entry, run);
    if (end) await this.finish(entry, run, end);
  }

  /** While Telegram is turned off nothing is tried: setting the bot checks every message. */
  private followSend(entry: SavedChat): void {
    const { token } = entry;
    if (entry.pendingSend && this.deps.bot()) this.resends.add(token, () => this.inLine(token, () => this.check(token, true)));
    else this.resends.drop(token);
  }

  private async send(entry: SavedChat, run: FlowRun, bot: RoutineBot): Promise<void> {
    const language = this.deps.language();
    if (!bot.isPrivate) {
      const { title, message } = groupNotice(run, entry.nodeId, language);
      if (await bot.sendRoutineNotice(title, message).catch(() => false)) this.close(entry);
      else logger.warn(`Could not send the conversation notice of run ${entry.runId}`);
      return;
    }
    const { html, keyboard } = drawChat(run, entry, entry.view, language);
    const sent = await bot.sendRoutine(html, keyboard).catch(() => null);
    if (!sent) {
      logger.warn(`Could not send the conversation message of run ${entry.runId}`);
      return;
    }
    entry.messageId = sent.messageId;
    delete entry.pendingSend;
    if (!sent.isPrivate) entry.group = true;
    this.save();
    await this.check(entry.token, true);
  }

  private async pressed({ token, action }: { token: string; action: ChatAction }, press: Received<RoutinePress>): Promise<void> {
    const { bot, key, queryId, data, messageId } = press;
    const entry = this.find(token);
    if (!this.current(press)) return this.expire(press, entry);
    const language = this.deps.language();
    if (!press.isPrivate) {
      await bot.answerPress(queryId, hubText(language, 'routine.groupChat'));
      if (entry?.group && entry.bot === key) await this.check(token, true);
      return;
    }
    // Also a copy whose answer was lost: only the message with the saved number has working buttons.
    if (!entry || entry.bot !== key || entry.messageId === undefined || entry.messageId !== messageId) return this.expire(press, entry);
    const flow = this.deps.flow();
    if (!flow) return bot.answerPress(queryId, chatText(language, 'off'));
    await flow.recovered;
    if (!this.current(press)) return this.expire(press, entry);
    const run = flow.readRun(entry.runId);
    const end = chatEnd(run, entry);
    if (end) {
      await bot.answerPress(queryId, chatText(language, end.state === 'stopped' ? 'alreadyStopped' : 'past'));
      if (!entry.done) await this.finish(entry, run, end);
      return;
    }
    if (entry.done || !run) return this.expire(press, entry);
    if (action === 'nop') return bot.answerPress(queryId);
    // The data holds the generation, so a button of an earlier screen is never found on the one of now.
    if (!drawChat(run, entry, entry.view, language).keyboard.flat().some((b) => b.callback_data === data)) {
      await bot.answerPress(queryId, chatText(language, 'screenChanged'));
      return this.redraw(entry, run);
    }
    if (action === 'c_ok') return this.confirm(entry, flow, press);
    if (action === 'file') {
      const file = chatFile(run, entry.nodeId, entry.turn);
      const sent = file !== null && await bot.sendDocument(file.name, file.content, undefined, entry.messageId).catch(() => false);
      return bot.answerPress(queryId, sent ? undefined : hubText(language, 'notDeliveredShort'));
    }
    entry.gen += 1;
    entry.view = nextView(action);
    this.save();
    await bot.answerPress(queryId);
    await this.redraw(entry, run);
  }

  private async redraw(entry: SavedChat, run: FlowRun): Promise<void> {
    const { html, keyboard } = drawChat(run, entry, entry.view, this.deps.language());
    await this.edit(entry, html, keyboard);
  }

  private async pauseBeforeRetry(): Promise<void> {
    if (this.deps.wait) return this.deps.wait(RETRY_MS);
    await new Promise<void>((resolve) => setTimeout(resolve, RETRY_MS));
  }

  private async confirm(entry: SavedChat, flow: RoutineFlow, press: Received<RoutinePress>): Promise<void> {
    const { bot, queryId } = press;
    const language = this.deps.language();
    for (let attempt = 0; ; attempt++) {
      if (!this.current(press)) return this.expire(press, entry);
      const result = await flow.chatConfirm(spotOf(entry));
      const run = flow.readRun(entry.runId);
      const end = chatEnd(run, entry);
      if (end) {
        await bot.answerPress(queryId, result.ok ? undefined : chatText(language, end.state === 'stopped' ? 'alreadyStopped' : 'past'));
        return this.finish(entry, run, end);
      }
      if (result.ok) return bot.answerPress(queryId);
      if (result.why !== 'busy') return bot.answerPress(queryId, Array.from(result.error).slice(0, MAX_ANSWER).join(''));
      if (attempt === RETRIES) return bot.answerPress(queryId, chatText(language, 'busy'));
      await this.pauseBeforeRetry();
    }
  }

  private async replied(entry: SavedChat, reply: Received<RoutineReply>): Promise<void> {
    if (!this.current(reply)) return;
    const language = this.deps.language();
    const hub = (key: HubTextKey, params?: Record<string, string>) => hubText(language, key, params);
    if (!reply.isPrivate) return this.tell(reply, hub('routine.groupChat'));
    const flow = this.deps.flow();
    if (!flow) return this.tell(reply, chatText(language, 'off'));
    await flow.recovered;
    const run = flow.readRun(entry.runId);
    const end = chatEnd(run, entry);
    if (end) {
      await this.tell(reply, lateReply(run, entry.nodeId, language));
      if (!entry.done && entry.messageId !== undefined) await this.finish(entry, run, end);
      return;
    }
    if (entry.messageId !== reply.messageId) {
      return this.tell(reply, entry.messageId === undefined ? hub('routine.answerThere') : chatText(language, 'staleReply'));
    }
    if (entry.done) return this.tell(reply, hub('routine.answerThere'));
    if (isBlank(reply.text) && !reply.photo) return this.tell(reply, chatText(language, 'emptyReply'));

    let photo: Buffer | undefined;
    if (reply.photo) {
      if (!this.current(reply)) return;
      const got = await reply.bot.downloadPhoto(reply.photo);
      if (!got.ok) return this.tell(reply, hub('photoNotDelivered', { reason: hub(got.reason) }));
      photo = got.bytes;
    }
    for (let attempt = 0; ; attempt++) {
      if (!this.current(reply)) return;
      const result = await flow.chatSend(spotOf(entry), reply.text, photo);
      const now = flow.readRun(entry.runId);
      const ended = chatEnd(now, entry);
      if (!result.ok && !ended && result.why === 'busy' && attempt < RETRIES) {
        await this.pauseBeforeRetry();
        continue;
      }
      if (!result.ok) await this.tell(reply, ended ? lateReply(now, entry.nodeId, language) : hub('notDelivered', { reason: result.error }));
      if (ended) await this.finish(entry, now, ended);
      return;
    }
  }

  private save(): void {
    // A file saved before the first recovery would make the next start take the waits not seen yet for new ones.
    if (this.quiet) return;
    try {
      writeJsonAtomic(this.file, { messages: this.messages, told: Object.fromEntries(this.told) });
    } catch (err) {
      logger.warn(`Could not save the conversation messages: ${(err as Error).message}`);
    }
  }
}
