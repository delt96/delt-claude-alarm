import crypto from 'node:crypto';
import type { FlowRun } from '../flow/types.js';
import { HUB_TEXT, hubText, type HubTextKey } from '../shared/hub-text.js';
import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import type { Language } from '../shared/language.js';
import { logger } from '../shared/logger.js';
import {
  drawEnd, drawRuling, fullRulings, idsToPick, readPress, rulingSheet, rulingText, suggested,
  type RulingAction, type RulingEnd, type RulingKeyboard, type RulingPicks, type RulingSheet, type RulingSpot, type RulingView,
} from './ruling-message.js';

export interface RulingBot {
  readonly key: string; // '<bot id>:<chat id>'
  sendRuling(html: string, keyboard: RulingKeyboard): Promise<number | null>;
  editRuling(messageId: number, html: string, keyboard: RulingKeyboard | null): Promise<boolean>;
  answerPress(queryId: string, text?: string): Promise<void>;
  expirePress(queryId: string, messageId?: number): Promise<void>;
}

export interface RulingFlow {
  readonly recovered: Promise<void>;
  readRun(runId: string): FlowRun | null;
  ruleFindings(spot: RulingSpot, rulings: RulingPicks): Promise<{ ok: true } | { ok: false; error: string }>;
}

export type RulingPress = { queryId: string; data: string; messageId?: number; bot: RulingBot };
type ReceivedPress = RulingPress & { key: string };

type SavedRuling = RulingSpot & {
  token: string;
  bot: string;
  messageId?: number;
  view: RulingView;
  picks: RulingPicks;
  round: number;
  shownTask?: string;
  items: Array<{ id: string; dupOf?: string }>;
  repeats: string[];
  done?: true;
};

type Deps = { bot(): RulingBot | undefined; flow(): RulingFlow | undefined; language(): Language; wait?(ms: number): Promise<void> };

const KEPT_MESSAGES = 100;
const RETRIES = 3;
const RETRY_MS = 500;

const pauseAt = (run: FlowRun, { nodeId, taskId }: RulingSpot) => {
  const step = run.steps[nodeId];
  return taskId === undefined ? step?.pause : step?.tasks?.[taskId]?.pause;
};

const spotOf = ({ runId, nodeId, visit, taskId }: RulingSpot): RulingSpot => ({ runId, nodeId, visit, ...(taskId !== undefined && { taskId }) });

export function rulingEnd(run: FlowRun | null, spot: RulingSpot): RulingEnd | null {
  if (!run) return { state: 'ended' };
  const ruled = run.decisions.find((d) => d.action === 'rule_findings' && d.nodeId === spot.nodeId && d.visit === spot.visit);
  if (ruled) {
    const { rulings = {}, via = 'dashboard', reworkTo } = ruled;
    return { state: 'ruled', rulings, via, ...(reworkTo !== undefined && { reworkTo }) };
  }
  const pause = pauseAt(run, spot);
  if (pause?.kind === 'conductor_ask' && pause.visit === spot.visit) return null;
  if (run.finishedAt !== undefined || !pause) return { state: 'ended' };
  return { state: 'refused', reason: 'error' in pause ? pause.error : 'reason' in pause ? pause.reason ?? '' : '' };
}

// The picks to send, or null when the press only moved to another screen.
function take(entry: SavedRuling, sheet: RulingSheet, action: RulingAction): RulingPicks | null {
  const keepAll = () => fullRulings(sheet, Object.fromEntries(idsToPick(sheet, 'all').map((id) => [id, 'keep' as const])));
  if (typeof action === 'object') {
    const only = entry.view.at === 'pick' ? entry.view.only : 'all';
    const ids = idsToPick(sheet, only);
    entry.picks[ids[action.index]] = action.pick;
    // Buttons on the first screen mean there is a single finding, which needs no second look.
    if (entry.view.at === 'start') return fullRulings(sheet, entry.picks);
    entry.view = action.index + 1 < ids.length ? { at: 'pick', index: action.index + 1, only } : { at: 'confirm' };
    return null;
  }
  switch (action) {
    case 'go': return fullRulings(sheet, suggested(sheet));
    case 'all': return keepAll();
    case 'send': return fullRulings(sheet, entry.picks);
    case 'keep':
      if (sheet.items.every((item) => item.dupOf !== undefined || item.action === 'keep')) return keepAll();
      entry.view = { at: 'keepAll' };
      return null;
    case 'rest':
      entry.picks = suggested(sheet);
      entry.view = { at: 'pick', index: 0, only: 'open' };
      return null;
    case 'one':
      entry.picks = {};
      entry.view = { at: 'pick', index: 0, only: 'all' };
      return null;
    case 'back':
      entry.picks = {};
      entry.view = { at: 'start' };
      return null;
  }
}

function isSaved(value: unknown): value is SavedRuling {
  const m = value as Partial<SavedRuling> | null;
  return typeof m?.token === 'string' && typeof m.bot === 'string' && typeof m.runId === 'string' && typeof m.nodeId === 'string'
    && typeof m.visit === 'number' && typeof m.view?.at === 'string' && typeof m.picks === 'object' && m.picks !== null
    && Array.isArray(m.items) && Array.isArray(m.repeats);
}

export class TelegramRulings {
  private messages: SavedRuling[] = [];
  private readonly lines = new Map<string, Promise<void>>();
  // Not saved: after a restart such a message is worth another try.
  private readonly uneditable = new Set<string>();

  constructor(private readonly file: string, private readonly deps: Deps) {
    const read = readJsonObject(file);
    if (!read.ok) logger.warn(`Could not read the ruling messages: ${file}`);
    const saved = read.ok ? read.value?.messages : undefined;
    if (Array.isArray(saved)) this.messages = saved.filter(isSaved);
  }

  async open(spot: RulingSpot): Promise<void> {
    try {
      const flow = this.deps.flow();
      const bot = this.deps.bot();
      if (!flow || !bot) return;
      const language = this.deps.language();
      const token = crypto.randomBytes(8).toString('hex');
      const run = flow.readRun(spot.runId);
      const sheet = run && rulingSheet(run, spot, token, language);
      if (!sheet) return;
      const entry: SavedRuling = {
        ...spotOf(spot),
        token,
        bot: bot.key,
        view: { at: 'start' },
        picks: {},
        round: sheet.round,
        ...(sheet.shownTask !== undefined && { shownTask: sheet.shownTask }),
        items: sheet.items.map(({ id, dupOf }) => ({ id, ...(dupOf !== undefined && { dupOf }) })),
        repeats: sheet.repeats,
      };
      this.messages.push(entry);
      while (this.messages.length > KEPT_MESSAGES) {
        this.messages.splice(Math.max(this.messages.findIndex((m) => m.done), 0), 1);
      }
      this.save();
      const { html, keyboard } = drawRuling(sheet, entry.view, entry.picks, language);
      await this.inLine(token, async () => {
        const messageId = await bot.sendRuling(html, keyboard).catch(() => null);
        if (messageId === null) {
          this.messages = this.messages.filter((m) => m !== entry);
          this.save();
          logger.warn(`Could not send the ruling message of run ${entry.runId}`);
          return;
        }
        entry.messageId = messageId;
        this.save();
        await this.check(token, true);
      });
    } catch (err) {
      logger.warn(`Could not open a ruling message: ${(err as Error).message}`);
    }
  }

  async press(press: RulingPress): Promise<void> {
    try {
      const received = { ...press, key: press.bot.key };
      const read = readPress(received.data);
      if (!read) return await this.expire(received);
      await this.inLine(read.token, () => this.pressed(read, received));
    } catch (err) {
      logger.warn(`Could not take a ruling button: ${(err as Error).message}`);
    }
  }

  owns(messageId: number): boolean {
    const key = this.deps.bot()?.key;
    return key !== undefined && this.messages.some((m) => m.messageId === messageId && m.bot === key && !m.done);
  }

  ownsButton(data: string, key: string): boolean {
    const token = /^rf:([0-9a-f]{16}):/.exec(data)?.[1];
    const entry = token === undefined ? undefined : this.find(token);
    return entry?.bot === key && !entry.done;
  }

  runChanged(run: FlowRun): void {
    try {
      if (!this.deps.flow() || !this.deps.bot()) return;
      for (const { token, runId, done } of this.messages) {
        if (runId === run.id && !done) void this.inLine(token, () => this.check(token, false));
      }
    } catch (err) {
      logger.warn(`Could not follow run ${run.id} in the ruling messages: ${(err as Error).message}`);
    }
  }

  async reconcile(): Promise<void> {
    try {
      const flow = this.deps.flow();
      if (!flow || !this.deps.bot()) return;
      await flow.recovered;
      await Promise.all(this.messages.filter((m) => !m.done).map(({ token }) => this.inLine(token, () => this.check(token, true))));
    } catch (err) {
      logger.warn(`Could not check the ruling messages: ${(err as Error).message}`);
    }
  }

  // One job at a time for each message, so that an older screen never lands on a newer one.
  private inLine(token: string, job: () => Promise<void>): Promise<void> {
    const next = (this.lines.get(token) ?? Promise.resolve()).then(job).catch((err) => {
      logger.warn(`Could not handle a ruling message: ${(err as Error).message}`);
    });
    this.lines.set(token, next);
    void next.then(() => {
      if (this.lines.get(token) === next) this.lines.delete(token);
    });
    return next;
  }

  private find(token: string): SavedRuling | undefined {
    return this.messages.find((m) => m.token === token);
  }

  private current(press: ReceivedPress): boolean {
    return press.bot.key === press.key && this.deps.bot()?.key === press.key;
  }

  private async expire({ bot, key, queryId, messageId }: ReceivedPress): Promise<void> {
    if (bot.key === key) await bot.expirePress(queryId, messageId);
  }

  private async pressed({ token, action }: { token: string; action: RulingAction }, press: ReceivedPress): Promise<void> {
    const { bot, key, queryId, data, messageId } = press;
    const flow = this.deps.flow();
    const entry = this.find(token);
    if (!this.current(press) || !entry || entry.bot !== key) return this.expire(press);
    const language = this.deps.language();
    if (!flow) return bot.answerPress(queryId, rulingText(language, 'off'));
    await flow.recovered;
    if (!this.current(press)) return this.expire(press);
    const run = flow.readRun(entry.runId);
    const end = rulingEnd(run, entry);
    if (entry.done) {
      return end ? bot.answerPress(queryId, rulingText(language, 'already')) : this.expire(press);
    }
    if (entry.messageId === undefined && messageId !== undefined) {
      entry.messageId = messageId;
      this.save();
    }
    if (end) {
      await bot.answerPress(queryId, rulingText(language, 'already'));
      if (bot.key === key) await this.finish(entry, run, end, bot);
      return;
    }
    const sheet = run && rulingSheet(run, entry, token, language);
    if (!sheet) return bot.answerPress(queryId);
    // A button the screen of now does not have was left behind by an edit that failed, or pressed twice.
    const current = drawRuling(sheet, entry.view, entry.picks, language).keyboard.flat().some((b) => b.callback_data === data);
    if (current) {
      const rulings = take(entry, sheet, action);
      this.save();
      if (rulings) return this.rule(entry, rulings, flow, press);
    }
    await bot.answerPress(queryId, current && typeof action === 'object' ? rulingText(language, 'picked') : undefined);
    if (bot.key !== key || entry.messageId === undefined) return;
    const { html, keyboard } = drawRuling(sheet, entry.view, entry.picks, language);
    await bot.editRuling(entry.messageId, html, keyboard);
  }

  private async rule(entry: SavedRuling, rulings: RulingPicks, flow: RulingFlow, press: ReceivedPress): Promise<void> {
    const { bot, key, queryId } = press;
    const language = this.deps.language();
    const wait = this.deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 0; ; attempt++) {
      if (!this.current(press)) return this.expire(press);
      const result = await flow.ruleFindings(spotOf(entry), rulings);
      const run = flow.readRun(entry.runId);
      const end = rulingEnd(run, entry);
      if (end) {
        // A refusal is explained by the message itself; only a press that came second is told so.
        await bot.answerPress(queryId, result.ok || end.state === 'refused' ? undefined : rulingText(language, 'already'));
        if (bot.key === key) await this.finish(entry, run, end, bot);
        return;
      }
      if (result.ok) return bot.answerPress(queryId);
      if (attempt === RETRIES) {
        logger.warn(`Could not rule on the findings of run ${entry.runId}: ${result.error}`);
        return bot.answerPress(queryId, rulingText(language, 'busy'));
      }
      await wait(RETRY_MS);
    }
  }

  private async check(token: string, retry: boolean): Promise<void> {
    const flow = this.deps.flow();
    const bot = this.deps.bot();
    const entry = this.find(token);
    if (!flow || !bot || !entry || entry.done) return;
    // A message of another bot or chat cannot be edited from here.
    if (entry.bot !== bot.key) {
      entry.done = true;
      this.save();
      return;
    }
    if (!retry && this.uneditable.has(token)) return;
    const run = flow.readRun(entry.runId);
    const end = rulingEnd(run, entry);
    if (end) await this.finish(entry, run, end, bot);
  }

  private async finish(entry: SavedRuling, run: FlowRun | null, end: RulingEnd, bot: RulingBot): Promise<void> {
    if (entry.messageId === undefined) return;
    const language = this.deps.language();
    let shown = end;
    // A stop that carries no reason of its own is named by its kind.
    if (run && end.state === 'refused' && !end.reason) {
      const kind = pauseAt(run, entry)!.kind;
      const key = `routine.${kind}`;
      shown = { state: 'refused', reason: Object.hasOwn(HUB_TEXT, key) ? hubText(language, key as HubTextKey) : kind };
    }
    const edited = await bot.editRuling(entry.messageId, drawEnd(run, entry, shown, language), null).catch(() => false);
    if (!edited) {
      this.uneditable.add(entry.token);
      return;
    }
    this.uneditable.delete(entry.token);
    entry.done = true;
    this.save();
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, { messages: this.messages });
    } catch (err) {
      logger.warn(`Could not save the ruling messages: ${(err as Error).message}`);
    }
  }
}
