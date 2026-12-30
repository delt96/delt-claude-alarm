import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger } from '../shared/logger.js';
import { UPLOADS_DIR } from '../shared/constants.js';
import { hubText, type HubTextKey } from '../shared/hub-text.js';
import type { Language } from '../shared/language.js';
import type { TelegramConfig, SessionInfo, PermissionChoice, PermissionVerdictResult, MessageSource, Question, QuestionAnswers, QuestionRequest, QuestionState } from '../shared/types.js';
import { sessionLabel } from '../shared/session-label.js';
import { permissionKey } from '../shared/permission-key.js';
import { readAnswers } from '../shared/questions.js';
import { rulingText, type RulingKeyboard } from './ruling-message.js';
import type { SentMessages } from './sent-messages.js';
import type { RulingBot, TelegramRulings } from './telegram-rulings.js';
import { cutMarkdown, cutText, escapeHtml, isPrivateChatId, mdToHtml, safeHtml, startOf, visibleLength } from './telegram-doc.js';
import type { Keyboard, PhotoResult, RoutineBot, RoutineInbox, RoutinePhoto } from './telegram-doc.js';

export { visibleLength };

const TELEGRAM_API = 'https://api.telegram.org/bot';
const MAX_CHOICE_MESSAGES = 200;
const MAX_PERMISSION_MESSAGES = 200;
const MAX_SELECTIONS = 20;
const MAX_VISIBLE_CHARS = 4000;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_QUESTION_REQUESTS = 100;
const SHOWN_ANSWER = 300;
// Room kept free in a question message for the "Selected" or result line added when it is edited.
const QUESTION_EDIT_ROOM = 400;
// The same for the result line added to a permission request.
const PERMISSION_EDIT_ROOM = 200;
const MAX_PERMISSION_LABEL = 100;
const MAX_PERMISSION_TITLE = 200;
const REQUEST_TIMEOUT_MS = 15_000;
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
const MAX_RETRY_AFTER_SEC = 60;

interface ChoiceMessage {
  html: string;
  messageId?: number;
  outcome?: string;
}

type InlineKeyboard = Array<Array<{ text: string; callback_data: string }>>;

type PermissionTokens = Record<'allow' | 'deny', string>;

interface PermissionInput {
  title?: string; // of a notify, which names the request
  prose: string; // markdown
  code: string; // the exact characters
  lang: string;
  cut: boolean; // the preview arrived cut off
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const asIs = (value: string): string => value;
const marked = (mark: string) => (value: string): string => value.split('\n').map((line) => `${mark} ${line}`).join('\n');

interface PermissionScreen {
  text: string;
  tokens?: PermissionTokens;
}

interface PermissionMessage {
  key: string;
  html: string;
  messageId?: number;
  state: 'open' | 'sending' | 'done';
  outcome?: string;
  tokens?: PermissionTokens;
  // What the message reads in the chat, taken from the request that wrote it; undefined when that is not known.
  shown?: PermissionScreen;
  edits: Promise<void>;
  editQueued: boolean;
  // Ends the wait before a retry at once.
  wake?: () => void;
}

interface QuestionMessage {
  html: string;
  keyboard: InlineKeyboard | null;
  id?: number;
}

interface TelegramQuestion {
  key: string;
  sessionId: string;
  requestId: string;
  questions: Question[];
  answers: Map<string, string>;
  messages: Map<string, QuestionMessage>;
  state: 'open' | 'sending' | 'done';
  final?: { state: QuestionState; answers?: QuestionAnswers; source?: MessageSource };
}

interface PendingSelection {
  text?: string;
  photoFileId?: string;
  caption?: string;
  sessionIds: string[];
}

interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

interface TelegramMessage {
  message_id: number;
  chat: { id: number; type?: string };
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  reply_to_message?: { message_id: number; reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } };
}

interface TelegramCallbackQuery {
  id: string;
  from: { id: number };
  message?: TelegramMessage;
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

type ReasonKey = 'gone' | 'agyNoMessages' | 'tooLarge' | 'noFile' | 'downloadFailed';
// filePath is Telegram's: its extension names the type of the photo.
type FetchedPhoto = { ok: true; bytes: Buffer; filePath: string } | Extract<PhotoResult, { ok: false }>;

interface SentMessage {
  message_id: number;
  chat?: { type?: string };
}

interface TelegramFailure {
  ok: false;
  status?: number;
  retryAfterSec?: number;
  description?: string;
  network?: boolean; // no answer, so the message may have arrived all the same
  aborted?: boolean; // the same, after waiting for as long as allowed
}

type SendResult = { ok: true; message: SentMessage } | TelegramFailure;

async function readFailure(res: Response): Promise<TelegramFailure> {
  // The status alone tells a refusal from an outage, also when the connection breaks off before the explanation.
  const text = await res.text().catch(() => '');
  let body: { description?: unknown; parameters?: { retry_after?: unknown } } | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    // A proxy in between answers with something else.
  }
  const retryAfter = body?.parameters?.retry_after;
  return {
    ok: false,
    status: res.status,
    description: typeof body?.description === 'string' ? body.description : text,
    ...(res.status === 429 && typeof retryAfter === 'number' && retryAfter > 0 ? { retryAfterSec: retryAfter } : {}),
  };
}

const thrownFailure = (err: unknown): TelegramFailure => {
  const { name, message } = err as Error;
  const aborted = name === 'TimeoutError' || name === 'AbortError';
  return { ok: false, description: message, ...(aborted ? { aborted } : { network: true }) };
};

// A proxy or fetch itself may quote the URL of the request, which has the token in it.
const failureText = ({ status, description, aborted }: TelegramFailure, botToken: string): string => {
  const text = status !== undefined ? `failed: ${status} ${description}` : `${aborted ? 'timeout' : 'error'}: ${description}`;
  const forms = [botToken, encodeURIComponent(botToken)].map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return botToken ? text.replace(new RegExp(forms.join('|'), 'gi'), '<token>') : text;
};

/** How long to wait before trying again, or undefined when that is of no use or was done often enough. */
const retryDelay = ({ status, retryAfterSec, network, aborted }: TelegramFailure, retries: number): number | undefined => {
  if (retries >= RETRY_DELAYS_MS.length) return undefined;
  if (retryAfterSec !== undefined) return Math.min(retryAfterSec, MAX_RETRY_AFTER_SEC) * 1000;
  return network || aborted || status === 429 || (status ?? 0) >= 500 ? RETRY_DELAYS_MS[retries] : undefined;
};

// The part of the token before the colon is the id of the bot, not a secret.
const botKey = ({ botToken, chatId }: TelegramConfig): string => `${botToken.split(':')[0]}:${chatId}`;
const sentKey = (config: TelegramConfig, messageId: number): string => `${botKey(config)}:${messageId}`;

export class TelegramBot implements RulingBot, RoutineBot {
  private config: TelegramConfig;
  private offset = 0;
  private polling = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  // message_id -> sessionId mapping for reply-based routing
  private messageSessionMap = new Map<number, string>();

  // Callback: when a text message arrives from Telegram for a session
  public onMessageToSession?: (sessionId: string, content: string) => boolean;
  // Callback: when an image arrives from Telegram for a session
  public onImageToSession?: (sessionId: string, imagePath: string, mimeType: string, caption?: string) => boolean;
  // Callback: when a permission verdict arrives from Telegram
  public onPermissionVerdict?: (sessionId: string, requestId: string, behavior: 'allow' | 'deny') => PermissionVerdictResult;
  private permissionMessages = new Map<string, PermissionMessage>();
  // Retired tokens stay until their request ends: a press on one must still find the message it belongs to.
  private permissionTokens = new Map<string, { entry: PermissionMessage; sessionId: string; requestId: string; behavior: 'allow' | 'deny' }>();
  // The waits before a retry, also those of requests that ended and are no longer in permissionMessages.
  private retryWaits = new Map<() => void, PermissionMessage>();
  // Aborted by stopPolling. `polling` cannot tell: it is also false before the first start.
  private stopped = new AbortController();
  private finishesEdits = false;
  // Callback: when a Codex approval choice arrives from Telegram
  public onChoiceVerdict?: (sessionId: string, requestId: string, choiceId: string) => void;
  // Telegram caps callback_data at 64 bytes, so buttons carry a short token instead of the ids.
  private choiceTokens = new Map<string, { sessionId: string; requestId: string; choiceId: string; label: string }>();
  private choiceMessages = new Map<string, ChoiceMessage>();
  // Callback: all questions of a request are answered here; returns 'ok' or why the hub refused
  public onQuestionAnswer?: (sessionId: string, requestId: string, answers: QuestionAnswers) => string;
  private questionRequests = new Map<string, TelegramQuestion>();
  private questionTokens = new Map<string, { key: string; qid: string; label: string }>();
  private questionReplies = new Map<number, { key: string; qid: string }>();
  // Callback: get current sessions list
  public getSessions?: () => SessionInfo[];
  public rulings?: Pick<TelegramRulings, 'press' | 'owns' | 'ownsButton'>;
  public approvals?: RoutineInbox;
  public chats?: RoutineInbox;
  private latestSelection: string | undefined;
  // Keyed by prompt, not by chat: buttons from an older prompt must still send that prompt's message.
  private selections = new Map<string, PendingSelection>();

  constructor(config: TelegramConfig, private language: () => Language = () => 'en', private routineNotices?: SentMessages) {
    this.config = config;
  }

  private t(key: HubTextKey, params?: Record<string, string | number>): string {
    return hubText(this.language(), key, params);
  }

  private get apiUrl(): string {
    return `${TELEGRAM_API}${this.config.botToken}`;
  }

  /** Send a notification message to Telegram */
  async sendNotification(sessionId: string, _sessionLabel: string, title: string, message: string): Promise<void> {
    const text = this.fitNotification(title, message);
    const result = await this.sendMessage(text);
    if (result?.message_id) this.rememberSession(result.message_id, sessionId);
  }

  /** The message is remembered to keep a reply to it from a session. */
  async sendRoutineNotice(title: string, message: string): Promise<boolean> {
    const { config } = this;
    const result = await this.sendMessage(this.fit((body) => `<b>${this.escHtml(title)}</b>\n${this.escHtml(body)}`, message));
    if (!result?.message_id) return false;
    this.rememberRoutine(config, result.message_id);
    return true;
  }

  get key(): string {
    return botKey(this.config);
  }

  get isPrivate(): boolean {
    return isPrivateChatId(this.config.chatId);
  }

  async sendRuling(html: string, keyboard: RulingKeyboard): Promise<number | null> {
    const { config } = this;
    const sent = await this.sendMessage(html, undefined, { inline_keyboard: keyboard });
    if (!sent?.message_id) return null;
    this.rememberRoutine(config, sent.message_id);
    return sent.message_id;
  }

  async sendRoutine(html: string, keyboard: Keyboard | null, replyTo?: number): Promise<{ messageId: number; isPrivate: boolean } | null> {
    const { config } = this;
    const sent = await this.sendMessage(html, replyTo, keyboard ? { inline_keyboard: keyboard } : undefined);
    if (!sent?.message_id) return null;
    this.rememberRoutine(config, sent.message_id);
    return { messageId: sent.message_id, isPrivate: sent.chat?.type === 'private' };
  }

  editRoutine(messageId: number, html: string, keyboard: Keyboard | null): Promise<boolean> {
    return this.editMessageText(this.config.chatId, messageId, html, keyboard ? { inline_keyboard: keyboard } : undefined);
  }

  async sendDocument(filename: string, content: string, caption?: string, replyTo?: number): Promise<boolean> {
    const { config } = this;
    const form = new FormData();
    form.append('chat_id', String(config.chatId));
    if (caption) form.append('caption', caption);
    if (replyTo) form.append('reply_to_message_id', String(replyTo));
    form.append('document', new Blob([content], { type: 'text/markdown;charset=utf-8' }), filename);
    try {
      // fetch writes the Content-Type itself: only it knows the boundary of the form.
      const res = await fetch(`${this.apiUrl}/sendDocument`, { method: 'POST', body: form });
      if (!res.ok) {
        logger.warn(`Telegram sendDocument failed: ${res.status} ${await res.text()}`);
        return false;
      }
      const data = await res.json() as { ok: boolean; result?: SentMessage };
      if (!data.ok || !data.result) return false;
      this.rememberRoutine(config, data.result.message_id);
      return true;
    } catch (err) {
      logger.warn(`Telegram sendDocument error: ${(err as Error).message}`);
      return false;
    }
  }

  async downloadPhoto(photo: RoutinePhoto): Promise<PhotoResult> {
    if (photo.size !== undefined && photo.size > MAX_PHOTO_BYTES) return { ok: false, reason: 'tooLarge' };
    const fetched = await this.fetchPhoto(photo.fileId);
    return fetched.ok ? { ok: true, bytes: fetched.bytes } : fetched;
  }

  editRuling(messageId: number, html: string, keyboard: RulingKeyboard | null): Promise<boolean> {
    return this.editMessageText(this.config.chatId, messageId, html, keyboard ? { inline_keyboard: keyboard } : undefined);
  }

  answerPress(queryId: string, text?: string): Promise<void> {
    return this.answerCallbackQuery(queryId, text);
  }

  expirePress(queryId: string, messageId?: number): Promise<void> {
    return this.expireButtons(queryId, this.config.chatId, messageId);
  }

  // config is the one the message went out with: it can be replaced while the send is awaited.
  private rememberRoutine(config: TelegramConfig, messageId: number): void {
    const key = sentKey(config, messageId);
    if (!this.routineNotices?.has(key)) this.routineNotices?.add(key);
  }

  private rememberSession(messageId: number, sessionId: string): void {
    this.messageSessionMap.set(messageId, sessionId);
    // Cleanup old mappings (keep last 200)
    if (this.messageSessionMap.size > 200) {
      const keys = [...this.messageSessionMap.keys()];
      for (let i = 0; i < keys.length - 200; i++) {
        this.messageSessionMap.delete(keys[i]);
      }
    }
  }

  private fitNotification(title: string, message: string): string {
    return this.fit((body) => `<b>${this.escHtml(title)}</b>\n${this.mdToHtml(body)}`, message);
  }

  private fit(render: (body: string) => string, body: string, max = MAX_VISIBLE_CHARS): string {
    const full = render(body);
    if (visibleLength(full) <= max) return full;
    const cut = (n: number) => {
      // Cutting between the halves of a surrogate pair would send invalid UTF-16.
      const end = n > 0 && /[\uD800-\uDBFF]/.test(body[n - 1]) ? n - 1 : n;
      return render(`${body.slice(0, end)}\n${this.t('cut')}`);
    };
    let lo = 0;
    let hi = body.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (visibleLength(cut(mid)) <= max) lo = mid;
      else hi = mid - 1;
    }
    return cut(lo);
  }

  /** Send a text message to the configured chat */
  private async sendMessage(text: string, replyToMessageId?: number, replyMarkup?: unknown): Promise<SentMessage | null> {
    const result = await this.sendMessageDetailed(text, replyToMessageId, replyMarkup);
    return result.ok ? result.message : null;
  }

  private async sendMessageDetailed(text: string, replyToMessageId?: number, replyMarkup?: unknown): Promise<SendResult> {
    const body: Record<string, unknown> = {
      chat_id: this.config.chatId,
      text,
      parse_mode: 'HTML',
    };
    if (replyToMessageId) body.reply_to_message_id = replyToMessageId;
    if (replyMarkup) body.reply_markup = replyMarkup;

    let failure: TelegramFailure;
    try {
      const res = await fetch(`${this.apiUrl}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) {
        const data = await res.json() as { ok: boolean; result?: SentMessage; description?: string };
        if (data.ok && data.result) return { ok: true, message: data.result };
        failure = { ok: false, status: res.status, description: data.description ?? 'no message in the answer' };
      } else {
        failure = await readFailure(res);
      }
    } catch (err) {
      failure = thrownFailure(err);
    }
    logger.warn(`Telegram sendMessage ${failureText(failure, this.config.botToken)}`);
    return failure;
  }

  /** Start long polling for incoming messages */
  startPolling(): void {
    if (this.polling) return;
    this.polling = true;
    this.finishesEdits = false;
    if (this.stopped.signal.aborted) this.stopped = new AbortController();
    logger.info('Telegram bot polling started');
    this.poll();
  }

  /** finishEdits: go on trying to take the buttons off requests that ended, which nobody else can do once the bot is replaced. */
  stopPolling({ finishEdits = false } = {}): void {
    this.polling = false;
    this.finishesEdits = finishEdits;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.stopped.abort();
    for (const entry of [...this.permissionMessages.values()]) {
      // Ended instead of just dropped: one whose send is still under way loses its buttons when it arrives.
      if (entry.messageId === undefined) void this.endPermission(entry, this.permissionOutcome('expired'));
    }
    for (const [wake, entry] of [...this.retryWaits]) if (!this.isFinishing(entry)) wake();
    logger.info('Telegram bot polling stopped');
  }

  private async poll(): Promise<void> {
    if (!this.polling) return;
    const { signal: stopped } = this.stopped;

    try {
      const res = await fetch(`${this.apiUrl}/getUpdates?offset=${this.offset}&timeout=30`, {
        signal: AbortSignal.timeout(35000),
      });

      if (!res.ok) {
        logger.warn(`Telegram getUpdates failed: ${res.status}`);
        this.scheduleNextPoll(5000);
        return;
      }

      const data = await res.json() as { ok: boolean; result: TelegramUpdate[] };
      // Stopped while it waited: the settings may name another chat by now. Without a new offset
      // Telegram keeps these updates for the next poll, which checks them against its own chat.
      if (stopped.aborted) return;
      if (data.ok && data.result.length > 0) {
        for (const update of data.result) {
          this.offset = update.update_id + 1;
          if (update.callback_query) {
            this.handleCallbackQuery(update.callback_query);
          } else if (update.message) {
            this.handleIncomingMessage(update.message);
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        logger.warn(`Telegram poll error: ${(err as Error).message}`);
      }
    }

    this.scheduleNextPoll(1000);
  }

  private scheduleNextPoll(delay: number): void {
    if (!this.polling) return;
    this.pollTimer = setTimeout(() => this.poll(), delay);
  }

  private async handleIncomingMessage(msg: TelegramMessage): Promise<void> {
    // Only process messages from the configured chat
    if (String(msg.chat.id) !== String(this.config.chatId)) return;

    const hasPhoto = msg.photo && msg.photo.length > 0;
    const text = (msg.text || msg.caption || '').trim();

    // Before the routine notices: ruling, approval and conversation messages are among those too.
    const reply = msg.reply_to_message;
    if (reply) {
      const buttons = reply.reply_markup?.inline_keyboard?.flat()
        .flatMap(({ callback_data }) => callback_data && /^r[fac]:/.test(callback_data) ? [callback_data] : []) ?? [];
      if (this.rulings?.owns(reply.message_id) || buttons.some((data) => this.rulings?.ownsButton(data, this.key))) {
        await this.sendMessage(rulingText(this.language(), 'useButtons'));
        return;
      }
      const inbox = [this.approvals, this.chats].find((each) =>
        each && (each.owns(reply.message_id, this.key) || buttons.some((data) => each.ownsButton(data, this.key))));
      if (inbox) {
        const largest = msg.photo?.[msg.photo.length - 1];
        await inbox.reply({
          messageId: reply.message_id,
          buttons,
          incomingId: msg.message_id,
          text,
          ...(largest && { photo: { fileId: largest.file_id, size: largest.file_size } }),
          isPrivate: msg.chat.type === 'private',
          bot: this,
        });
        return;
      }
      if (buttons.length > 0 || this.routineNotices?.has(sentKey(this.config, reply.message_id))) {
        await this.sendMessage(this.t('routine.answerThere'));
        return;
      }
    }

    if (!text && !hasPhoto) return;
    if (hasPhoto) {
      const size = msg.photo![msg.photo!.length - 1].file_size;
      if (size !== undefined && size > MAX_PHOTO_BYTES) {
        this.photoNotDelivered('tooLarge');
        return;
      }
    }

    // A reply to an open question is its typed answer, not a message to the session.
    if (msg.reply_to_message && text && !hasPhoto && (await this.answerByReply(msg.reply_to_message.message_id, text))) return;

    // Check if it's a reply to a known message
    if (msg.reply_to_message) {
      const sessionId = this.messageSessionMap.get(msg.reply_to_message.message_id);
      if (sessionId) {
        if (hasPhoto) {
          await this.deliverPhotoToSession(sessionId, msg.photo!, text);
        } else {
          this.deliverToSession(sessionId, text);
        }
        return;
      }
    }

    if (text) {
      const selectMatch = text.match(/^\/s_(\d+)$/);
      const latest = this.latestSelection;
      if (selectMatch && latest !== undefined) {
        const pending = this.selections.get(latest);
        if (pending) {
          this.selections.delete(latest);
          const session = this.pendingSession(pending, parseInt(selectMatch[1], 10) - 1);
          if (session) {
            if (await this.deliverPending(session.id, pending)) this.sendMessage(this.t('sentTo', { session: `[${this.getLabel(session)}]` }));
          } else {
            this.sendMessage(this.t('badNumber'));
          }
          return;
        }
      }
    }

    // No reply context — check sessions count
    const sessions = (this.getSessions?.() ?? []).filter((s) => s.agentKind !== 'agy');

    if (sessions.length === 0) {
      this.sendMessage(this.t('noSessions'));
      return;
    }

    if (sessions.length === 1) {
      if (hasPhoto) {
        await this.deliverPhotoToSession(sessions[0].id, msg.photo!, text);
      } else {
        this.deliverToSession(sessions[0].id, text);
      }
      return;
    }

    const selectionId = randomUUID().replace(/-/g, '').slice(0, 8);
    this.latestSelection = selectionId;
    const sessionIds = sessions.map((s) => s.id);
    if (hasPhoto) {
      const largest = msg.photo![msg.photo!.length - 1];
      this.selections.set(selectionId, { photoFileId: largest.file_id, caption: text, sessionIds });
    } else {
      this.selections.set(selectionId, { text, sessionIds });
    }
    while (this.selections.size > MAX_SELECTIONS) this.selections.delete(this.selections.keys().next().value as string);
    const buttons = sessions.map((s, i) => ({
      text: this.getLabel(s),
      callback_data: `sel:${selectionId}:${i}`,
    }));
    // Arrange buttons in rows of 2
    const rows: Array<typeof buttons> = [];
    for (let i = 0; i < buttons.length; i += 2) {
      rows.push(buttons.slice(i, i + 2));
    }
    this.sendMessage(this.t('pickSession'), undefined, { inline_keyboard: rows });
  }

  private deliverToSession(sessionId: string, content: string): boolean {
    if (this.isAgySession(sessionId)) {
      void this.sendMessage(this.t('notDelivered', { reason: this.t('agyNoMessages') }));
      return false;
    }
    const delivered = this.onMessageToSession?.(sessionId, content) === true;
    if (!delivered) void this.sendMessage(this.t('notDelivered', { reason: this.t('gone') }));
    return delivered;
  }

  private async deliverPending(sessionId: string, pending: PendingSelection): Promise<boolean> {
    if (pending.photoFileId) return this.deliverPhotoToSessionByFileId(sessionId, pending.photoFileId, pending.caption);
    return pending.text ? this.deliverToSession(sessionId, pending.text) : false;
  }

  private async deliverPhotoToSession(sessionId: string, photos: TelegramPhotoSize[], caption?: string): Promise<boolean> {
    // Get the largest photo (last in array)
    const largest = photos[photos.length - 1];
    return this.deliverPhotoToSessionByFileId(sessionId, largest.file_id, caption);
  }

  private async deliverPhotoToSessionByFileId(sessionId: string, fileId: string, caption?: string): Promise<boolean> {
    if (this.isAgySession(sessionId)) {
      this.photoNotDelivered('agyNoMessages');
      return false;
    }
    const photo = await this.fetchPhoto(fileId);
    if (!photo.ok) {
      this.photoNotDelivered(photo.reason);
      return false;
    }
    try {
      const ext = photo.filePath.split('.').pop() || 'jpg';
      const mimeType = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';

      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      const filename = `${randomUUID()}.${ext}`;
      const filePath = path.join(UPLOADS_DIR, filename);
      fs.writeFileSync(filePath, photo.bytes);
      logger.info(`Telegram photo saved: ${filename} (${photo.bytes.length} bytes)`);

      let accepted = false;
      try {
        accepted = this.onImageToSession?.(sessionId, filePath, mimeType, caption) === true;
      } catch (err) {
        logger.warn(`Telegram photo hand-off failed: ${(err as Error).message}`);
      }
      if (!accepted) {
        try { fs.unlinkSync(filePath); } catch {}
        this.photoNotDelivered('gone');
        return false;
      }

      setTimeout(() => { try { fs.unlinkSync(filePath); } catch {} }, 5 * 60 * 1000).unref();
      return true;
    } catch (err) {
      logger.warn(`Telegram photo download failed: ${(err as Error).message}`);
      this.photoNotDelivered('downloadFailed');
      return false;
    }
  }

  private async fetchPhoto(fileId: string): Promise<FetchedPhoto> {
    try {
      const fileRes = await fetch(`${this.apiUrl}/getFile?file_id=${fileId}`);
      const fileData = fileRes.ok ? ((await fileRes.json()) as { ok: boolean; result?: { file_path: string } }) : undefined;
      if (!fileData?.ok || !fileData.result) return { ok: false, reason: 'noFile' };

      const filePath = fileData.result.file_path;
      const imgRes = await fetch(`https://api.telegram.org/file/bot${this.config.botToken}/${filePath}`);
      if (!imgRes.ok) return { ok: false, reason: 'downloadFailed' };
      const bytes = Buffer.from(await imgRes.arrayBuffer());
      if (bytes.length > MAX_PHOTO_BYTES) return { ok: false, reason: 'tooLarge' };
      return { ok: true, bytes, filePath };
    } catch (err) {
      logger.warn(`Telegram photo download failed: ${(err as Error).message}`);
      return { ok: false, reason: 'downloadFailed' };
    }
  }

  private photoNotDelivered(reason: ReasonKey): void {
    logger.warn(`Telegram photo not delivered: ${hubText('en', reason)}`);
    void this.sendMessage(this.t('photoNotDelivered', { reason: this.t(reason) }));
  }

  // Buttons are numbered against the list shown when they were sent; Codex sessions come and go, so the live list may have shifted.
  private pendingSession(pending: { sessionIds: string[] }, idx: number): SessionInfo | undefined {
    const id = pending.sessionIds[idx];
    return id ? this.getSessions?.().find((s) => s.id === id) : undefined;
  }

  private isAgySession(sessionId: string): boolean {
    return this.getSessions?.().find((s) => s.id === sessionId)?.agentKind === 'agy';
  }

  private getLabel(session: SessionInfo): string {
    return sessionLabel(session);
  }

  /** Send a permission request with inline buttons */
  async sendPermissionRequest(sessionId: string, sessionLabel: string, requestId: string, toolName: string, description: string, inputPreview: string): Promise<void> {
    const text = this.permissionHtml(sessionLabel, toolName, description, inputPreview);

    const key = permissionKey(sessionId, requestId);
    const previous = this.permissionMessages.get(key);
    if (previous) void this.endPermission(previous, this.permissionOutcome('expired'));

    const entry: PermissionMessage = { key, html: text, state: 'open', edits: Promise.resolve(), editQueued: false };
    entry.tokens = this.issuePermissionTokens(entry, sessionId, requestId);
    this.permissionMessages.set(key, entry);
    this.trimPermissionMessages();
    await this.transmitPermission(entry);
  }

  private async transmitPermission(entry: PermissionMessage): Promise<void> {
    const { signal } = this.stopped;
    let retries = 0;
    let isPlain = false;
    for (let isFirst = true; ; isFirst = false) {
      const screen = this.permissionScreen(entry);
      // After a second send nobody can tell which of the two a press comes from.
      entry.shown = isFirst ? screen : undefined;
      const result = await this.sendMessageDetailed(screen.text, undefined, screen.tokens && this.permissionKeyboard(screen.tokens));
      if (result.ok) {
        if (entry.messageId === undefined) entry.shown = screen;
        await this.learnPermissionMessage(entry, result.message.message_id);
        return;
      }
      if (!this.isUnsent(entry)) return;
      if (result.status === 400 && !isPlain && !signal.aborted) {
        isPlain = true;
        // The result written later is added to this text, so it has to be one that Telegram accepts.
        entry.html = entry.html.replace(/<[^>]*>/g, '');
        logger.warn('Telegram refused a permission message: sending it again without formatting');
        continue;
      }
      const wait = signal.aborted ? undefined : retryDelay(result, retries);
      if (wait === undefined) {
        logger.warn(`Telegram permission message given up after ${retries} retries`);
        // No longer tracked, a request that the channel restores is sent again.
        this.dropPermission(entry);
        return;
      }
      retries++;
      logger.info(`Telegram permission message: retry ${retries} in ${wait / 1000}s`);
      await this.waitForRetry(entry, wait);
      if (!this.isUnsent(entry)) return;
    }
  }

  private isTracked(entry: PermissionMessage): boolean {
    return this.permissionMessages.get(entry.key) === entry;
  }

  // A press may have shown that the message arrived even though its answer was lost.
  private isUnsent(entry: PermissionMessage): boolean {
    return entry.messageId === undefined && this.isTracked(entry);
  }

  private isFinishing(entry: PermissionMessage): boolean {
    return this.finishesEdits && entry.state === 'done';
  }

  private waitForRetry(entry: PermissionMessage, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.retryWaits.delete(wake);
        entry.wake = undefined;
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.retryWaits.set(wake, entry);
      entry.wake = wake;
    });
  }

  private permissionHtml(sessionLabel: string, toolName: string, description: string, inputPreview: string): string {
    // Without a preview the description is all there is to judge by.
    const input = inputPreview ? this.readPermissionInput(toolName, inputPreview) : { prose: '', code: '', lang: '', cut: false };
    const plain = inputPreview ? '' : description;
    const mcp = toolName.match(/__([^_]+)$/);
    const name = input.title ?? (mcp ? mcp[1].charAt(0).toUpperCase() + mcp[1].slice(1) : toolName);
    const head =
      `⚠️ <b>${this.t('permission')}</b> — ${this.escHtml(cutText(sessionLabel, MAX_PERMISSION_LABEL))}\n\n` +
      `🔧 <b>${this.escHtml(cutText(name, MAX_PERMISSION_TITLE))}</b>\n`;
    const block = (code: string): string => {
      if (!code) return '';
      // Short single-line commands read better inline; anything longer gets a code block
      if (!code.includes('\n') && code.length < 100) return `<code>${this.escHtml(code)}</code>`;
      return `<pre><code${input.lang ? ` class="language-${input.lang}"` : ''}>${this.escHtml(code)}</code></pre>`;
    };
    // The note about a cut stays outside the code, where it cannot pass for a part of what gets run.
    // Telegram refuses a message with half of a character, which a preview cut inside an emoji ends with.
    // U+FFFD is as long as what it replaces, so the lengths measured here hold.
    const build = (prose: string, code: string, text: string, cut: boolean): string =>
      (head + [prose, block(code), this.escHtml(text)].filter(Boolean).join('\n') + (cut ? `\n\n<i>${this.t('cut')}</i>` : ''))
        .replace(/\p{Surrogate}/gu, '\uFFFD');

    const max = MAX_VISIBLE_CHARS - PERMISSION_EDIT_ROOM;
    const full = build(input.prose && safeHtml(input.prose), input.code, plain, input.cut);
    if (visibleLength(full) <= max) return full;

    // One less for the line break between prose and code.
    const room = max - visibleLength(build('', '', '', true)) - 1;
    // Prose and code each keep at least half of the room when both are long.
    const prose = input.prose && cutMarkdown(input.prose, Math.max(room - input.code.length, Math.floor(room / 2))).html;
    const left = room - visibleLength(prose);
    return build(prose, startOf(input.code, left), startOf(plain, left), true);
  }

  // Whoever approves has to see every argument, also the ones that nobody expected.
  // Only the prose of a notify is markdown: anywhere else it would swallow the ** and ` of what gets executed.
  private readPermissionInput(toolName: string, preview: string): PermissionInput {
    const isNotify = toolName.endsWith('__notify') || toolName === 'notify';
    let parsed: unknown;
    try {
      parsed = JSON.parse(preview);
    } catch {
      // A long input arrives cut off, which is no JSON any more.
      const field = (key: string) => new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(preview)?.[1];
      const command = field('command');
      return {
        title: (isNotify && field('title')) || undefined,
        prose: '',
        code: command ? `$ ${command}` : preview,
        lang: command ? 'bash' : '',
        cut: true,
      };
    }

    const asRaw = { prose: '', code: preview, lang: '', cut: false };
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return asRaw;
    const input = parsed as Record<string, unknown>;
    const title = isNotify && isText(input.title) ? input.title : undefined;
    const typed = isNotify
      ? ['title', 'message', 'content']
      : ['command', 'file_path', 'content', ...(toolName === 'Edit' ? ['old_string', 'new_string'] : [])];
    if (typed.some((field) => Object.hasOwn(input, field) && typeof input[field] !== 'string')) return { ...asRaw, title };

    let prose = '';
    let lang = '';
    let fields: Array<[string, (value: string) => string]> = [];
    const used = new Set<string>();
    if (isNotify) {
      const said = isText(input.message) ? 'message' : 'content';
      if (title) used.add('title');
      if (isText(input[said])) {
        prose = input[said];
        used.add(said);
      }
    } else if (isText(input.command)) {
      fields = [['command', (value) => `$ ${value}`]];
      lang = 'bash';
    } else {
      fields = [
        ['file_path', asIs],
        ...(toolName === 'Edit'
          ? [['old_string', marked('-')], ['new_string', marked('+')]] as typeof fields
          : [['content', asIs]] as typeof fields),
      ];
      if (isText(input.file_path)) lang = this.langOf(input.file_path);
    }

    const lines: string[] = [];
    for (const [field, draw] of fields) {
      const value = input[field];
      if (!isText(value)) continue;
      lines.push(draw(value));
      used.add(field);
    }
    for (const [field, value] of Object.entries(input)) {
      if (!used.has(field)) lines.push(`${field}: ${isText(value) ? value : JSON.stringify(value)}`);
    }
    // An input without arguments is shown as it came.
    return { title, prose, code: lines.join('\n') || (isNotify ? '' : preview), lang, cut: false };
  }

  hasOpenPermission(sessionId: string, requestId: string): boolean {
    return this.permissionMessages.has(permissionKey(sessionId, requestId));
  }

  async markPermissionSending(sessionId: string, requestId: string): Promise<void> {
    const entry = this.permissionMessages.get(permissionKey(sessionId, requestId));
    if (!entry || entry.state !== 'open') return;
    entry.state = 'sending';
    entry.tokens = undefined;
    await this.syncPermission(entry);
  }

  async resolvePermissionRequest(
    sessionId: string,
    requestId: string,
    result: 'allow' | 'deny' | 'resolved' | 'expired' | 'dismissed',
    source?: MessageSource,
  ): Promise<void> {
    const entry = this.permissionMessages.get(permissionKey(sessionId, requestId));
    if (entry) await this.endPermission(entry, this.permissionOutcome(result, source));
  }

  async reopenPermissionRequest(sessionId: string, requestId: string, reason: string): Promise<void> {
    const entry = this.permissionMessages.get(permissionKey(sessionId, requestId));
    if (!entry || entry.state !== 'sending') return;
    entry.state = 'open';
    entry.tokens = this.issuePermissionTokens(entry, sessionId, requestId);
    await Promise.all([this.syncPermission(entry), this.sendMessage(this.t('notDelivered', { reason: this.escHtml(reason) }))]);
  }

  private permissionOutcome(result: 'allow' | 'deny' | 'resolved' | 'expired' | 'dismissed', source?: MessageSource): string {
    const from = source && source !== 'telegram' ? ` (${this.t(`source.${source}`)})` : '';
    switch (result) {
      case 'allow': return `✅ <b>${this.t('allowed')}</b>${from}`;
      case 'deny': return `❌ <b>${this.t('denied')}</b>${from}`;
      case 'resolved': return `✅ <b>${this.t('resolved')}</b>${from}`;
      case 'expired': return `⌛ <b>${this.t('expired')}</b>${from}`;
      case 'dismissed': return `<i>${this.t('dismissed')}</i>${from}`;
    }
  }

  private issuePermissionTokens(entry: PermissionMessage, sessionId: string, requestId: string): PermissionTokens {
    const issue = (behavior: 'allow' | 'deny'): string => {
      const token = randomUUID().replace(/-/g, '').slice(0, 16);
      this.permissionTokens.set(token, { entry, sessionId, requestId, behavior });
      return token;
    };
    return { allow: issue('allow'), deny: issue('deny') };
  }

  private permissionKeyboard(tokens: PermissionTokens): { inline_keyboard: InlineKeyboard } {
    return {
      inline_keyboard: [[
        { text: `✅ ${this.t('allow')}`, callback_data: `pm:${tokens.allow}` },
        { text: `❌ ${this.t('deny')}`, callback_data: `pm:${tokens.deny}` },
      ]],
    };
  }

  private permissionScreen(entry: PermissionMessage): PermissionScreen {
    if (entry.state === 'open') return { text: entry.html, tokens: entry.tokens };
    return { text: `${entry.html}\n\n${entry.outcome ?? `⏳ <b>${this.t('sending')}</b>`}` };
  }

  private dropPermission(entry: PermissionMessage): void {
    entry.wake?.();
    for (const [token, ref] of this.permissionTokens) if (ref.entry === entry) this.permissionTokens.delete(token);
    // A newer request may have taken the same id.
    if (this.isTracked(entry)) this.permissionMessages.delete(entry.key);
  }

  private endPermission(entry: PermissionMessage, outcome: string): Promise<void> {
    this.dropPermission(entry);
    entry.state = 'done';
    entry.tokens = undefined;
    entry.outcome = outcome;
    return this.syncPermission(entry);
  }

  private trimPermissionMessages(): void {
    while (this.permissionMessages.size > MAX_PERMISSION_MESSAGES) {
      this.dropPermission(this.permissionMessages.values().next().value as PermissionMessage);
    }
  }

  private async learnPermissionMessage(entry: PermissionMessage, messageId: number): Promise<void> {
    if (entry.messageId !== undefined) return;
    entry.messageId = messageId;
    entry.wake?.();
    await this.syncPermission(entry);
  }

  // Edits of one message go out one at a time, or a slow "Sending" could land on top of the result.
  // Each one writes the state of its turn, so a single waiting edit covers every change made meanwhile.
  private syncPermission(entry: PermissionMessage): Promise<void> {
    const { messageId } = entry;
    if (messageId === undefined || entry.editQueued) return entry.edits;
    entry.editQueued = true;
    // An edit that waits to be retried holds up this one, and what it would write is outdated.
    entry.wake?.();
    entry.edits = entry.edits.then(() => {
      entry.editQueued = false;
      return this.editPermission(entry, messageId);
    });
    return entry.edits;
  }

  private async editPermission(entry: PermissionMessage, messageId: number): Promise<void> {
    const { signal } = this.stopped;
    for (let retries = 0; ; ) {
      const screen = this.permissionScreen(entry);
      if (entry.shown?.text === screen.text && entry.shown.tokens === screen.tokens) return;
      const failure = await this.editMessageDetailed(
        this.config.chatId, messageId, screen.text, screen.tokens && this.permissionKeyboard(screen.tokens), AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      );
      // The state may have moved on during the request, so this records what the request carried.
      entry.shown = failure ? undefined : screen;
      if (!failure || entry.editQueued) return;
      const isCut = (): boolean => signal.aborted && !this.isFinishing(entry);
      const wait = isCut() ? undefined : retryDelay(failure, retries);
      if (wait === undefined) {
        logger.warn(`Telegram permission edit (${entry.state}) given up after ${retries} retries`);
        // Without its buttons the request cannot be answered here; untracked, it is sent again when the channel restores it.
        if (entry.state === 'open' && !signal.aborted) this.dropPermission(entry);
        return;
      }
      retries++;
      logger.info(`Telegram permission edit (${entry.state}): retry ${retries} in ${wait / 1000}s`);
      await this.waitForRetry(entry, wait);
      // An open request that is no longer tracked has no tokens left: its buttons must not come back.
      if (entry.editQueued || isCut() || (entry.state !== 'done' && !this.isTracked(entry))) return;
    }
  }

  private async handlePermissionCallback(query: TelegramCallbackQuery): Promise<void> {
    const token = query.data!.slice('pm:'.length);
    const ref = this.permissionTokens.get(token);
    const messageId = query.message?.message_id;
    if (ref && ref.entry.tokens?.[ref.behavior] === token) {
      await this.pressPermission(query, ref);
      return;
    }
    const entry = ref && ref.entry.messageId === undefined
      ? ref.entry
      : [...this.permissionMessages.values()].find((each) => each.messageId !== undefined && each.messageId === messageId);
    if (!entry) {
      await this.expire(query);
      return;
    }
    const toast = this.answerCallbackQuery(query.id, this.t(entry.state === 'sending' ? 'sending' : 'expired'));
    if (messageId !== undefined) await this.learnPermissionMessage(entry, messageId);
    await toast;
  }

  private async pressPermission(
    query: TelegramCallbackQuery,
    { entry, sessionId, requestId, behavior }: { entry: PermissionMessage; sessionId: string; requestId: string; behavior: 'allow' | 'deny' },
  ): Promise<void> {
    const { tokens } = entry;
    if (query.message) void this.learnPermissionMessage(entry, query.message.message_id);
    const result = this.onPermissionVerdict?.(sessionId, requestId, behavior) ?? 'rejected';
    const tracked = this.isTracked(entry);
    if (result === 'rejected') {
      await (tracked ? this.answerCallbackQuery(query.id, this.t('notDeliveredShort')) : this.expire(query));
      return;
    }
    if (tracked && result === 'confirmed') void this.resolvePermissionRequest(sessionId, requestId, behavior, 'telegram');
    // During the verdict the hub may already have failed to deliver it and brought back new buttons, which must stay.
    if (tracked && result === 'sending' && entry.tokens === tokens) void this.markPermissionSending(sessionId, requestId);
    const outcome = behavior === 'allow' ? `✅ ${this.t('allowed')}` : `❌ ${this.t('denied')}`;
    await this.answerCallbackQuery(query.id, result === 'sending' ? this.t('sending') : outcome);
  }

  async sendChoiceRequest(
    sessionId: string,
    sessionLabel: string,
    requestId: string,
    toolName: string,
    description: string,
    inputPreview: string,
    choices: PermissionChoice[],
  ): Promise<void> {
    let preview = inputPreview;
    try {
      const p = JSON.parse(inputPreview);
      if (typeof p.command === 'string') preview = `$ ${p.command}`;
      else if (typeof p.content === 'string') preview = p.content;
    } catch {}
    const slice = preview.slice(0, 3000);
    const html =
      `⚠️ <b>${this.t('permission')}</b> — ${this.escHtml(sessionLabel)}\n\n` +
      `🔧 <b>${this.escHtml(toolName)}</b>` +
      (description ? `\n${this.escHtml(description)}` : '') +
      (slice ? `\n<pre>${this.escHtml(slice)}</pre>` : '') +
      (preview.length > slice.length ? `\n<i>${this.t('cut')}</i>` : '');

    const entry: ChoiceMessage = { html };
    this.choiceMessages.set(permissionKey(sessionId, requestId), entry);
    const rows = choices.map((c) => {
      const token = randomUUID().replace(/-/g, '').slice(0, 16);
      this.choiceTokens.set(token, { sessionId, requestId, choiceId: c.id, label: c.label });
      return [{ text: c.label, callback_data: `pc:${token}` }];
    });
    this.trimChoiceMessages();

    const sent = await this.sendMessage(html, undefined, { inline_keyboard: rows });
    if (!sent) return;
    entry.messageId = sent.message_id;
    if (entry.outcome) await this.editMessageText(this.config.chatId, sent.message_id, html + entry.outcome);
  }

  async resolveChoiceRequest(sessionId: string, requestId: string, state: 'resolved' | 'expired'): Promise<void> {
    this.dropChoiceTokens(sessionId, requestId);
    const key = permissionKey(sessionId, requestId);
    const entry = this.choiceMessages.get(key);
    if (!entry) return;
    this.choiceMessages.delete(key);
    entry.outcome = state === 'resolved' ? `\n\n✅ <b>${this.t('resolved')}</b>` : `\n\n⌛ <b>${this.t('expired')}</b>`;
    if (entry.messageId !== undefined) await this.editMessageText(this.config.chatId, entry.messageId, entry.html + entry.outcome);
  }

  private async handleChoiceCallback(query: TelegramCallbackQuery): Promise<void> {
    const choice = this.choiceTokens.get(query.data!.slice('pc:'.length));
    if (!choice) {
      await this.expire(query);
      return;
    }
    this.dropChoiceTokens(choice.sessionId, choice.requestId);
    this.onChoiceVerdict?.(choice.sessionId, choice.requestId, choice.choiceId);
    await this.answerCallbackQuery(query.id, this.t('sentChoice', { choice: choice.label }));
    const entry = this.choiceMessages.get(permissionKey(choice.sessionId, choice.requestId));
    if (entry?.messageId !== undefined && !entry.outcome) {
      await this.editMessageText(this.config.chatId, entry.messageId, `${entry.html}\n\n⏳ <b>${this.t('sentChoice', { choice: this.escHtml(choice.label) })}</b>`);
    }
  }

  private dropChoiceTokens(sessionId: string, requestId: string): void {
    for (const [token, c] of this.choiceTokens) {
      if (c.sessionId === sessionId && c.requestId === requestId) this.choiceTokens.delete(token);
    }
  }

  private trimChoiceMessages(): void {
    while (this.choiceMessages.size > MAX_CHOICE_MESSAGES) {
      const oldest = this.choiceMessages.keys().next().value as string;
      this.choiceMessages.delete(oldest);
      const [sessionId, requestId] = oldest.split('\n');
      this.dropChoiceTokens(sessionId, requestId);
    }
  }

  async sendQuestion(sessionId: string, sessionLabel: string, request: QuestionRequest): Promise<void> {
    const key = permissionKey(sessionId, request.requestId);
    const entry: TelegramQuestion = { key, sessionId, requestId: request.requestId, questions: request.questions, answers: new Map(), messages: new Map(), state: 'open' };
    this.questionRequests.set(key, entry);
    this.trimQuestions();
    const count = request.questions.length;
    const head = `❓ <b>${count === 1 ? this.t('question') : this.t('questions', { n: count })}</b> — ${this.escHtml(sessionLabel)}`;
    const context = request.context ?? '';
    if (count > 1) {
      const heading = await this.sendMessage(this.fit((body) => (body ? `${head}\n\n${this.mdToHtml(body)}` : head), context));
      if (heading) this.rememberSession(heading.message_id, sessionId);
    }
    const budget = MAX_VISIBLE_CHARS - QUESTION_EDIT_ROOM;
    for (const [i, q] of request.questions.entries()) {
      const hint = q.options ? (q.allowOther ? this.t('orReply') : '') : this.t('replyHere');
      const bodyWith = (lines: string) => `${q.header ? `<b>[${this.escHtml(q.header)}]</b> ` : ''}${this.mdToHtml(q.question)}${lines}${hint ? `\n\n<i>${hint}</i>` : ''}`;
      const render = (body: string) => count === 1
        ? this.fit((ctx) => `${head}${ctx ? `\n\n${this.mdToHtml(ctx)}` : ''}\n\n${body}`, context, budget)
        : this.fit((text) => `<b>${i + 1}/${count}</b> ${text}`, body, budget);
      const lines = this.optionLines(q);
      const described = lines ? render(bodyWith(lines)) : '';
      // Option lines are kept whole or left out; fit would otherwise cut them mid-list.
      const html = described && visibleLength(described) <= budget && described.includes(bodyWith(lines)) ? described : render(bodyWith(''));
      const keyboard = q.options && entry.state !== 'done' ? q.options.map((o) => {
        const token = randomUUID().replace(/-/g, '').slice(0, 16);
        this.questionTokens.set(token, { key, qid: q.id, label: o.label });
        return [{ text: o.label, callback_data: `qa:${token}` }];
      }) : null;
      const message: QuestionMessage = { html, keyboard };
      entry.messages.set(q.id, message);
      const sent = await this.sendMessage(html, undefined, keyboard ? { inline_keyboard: keyboard } : undefined);
      if (!sent) continue;
      message.id = sent.message_id;
      this.rememberSession(sent.message_id, sessionId);
      if (entry.state === 'done') {
        await this.editMessageText(this.config.chatId, sent.message_id, this.finalHtml(entry, q.id, message));
      } else {
        this.questionReplies.set(sent.message_id, { key, qid: q.id });
      }
    }
  }

  private optionLines(q: Question): string {
    if (!q.options?.some((o) => o.description)) return '';
    const lines = q.options.map((o) => `• <b>${this.escHtml(o.label)}</b>${o.description ? ` — ${this.escHtml(o.description)}` : ''}`);
    return `\n\n${lines.join('\n')}`;
  }

  async resolveQuestion(sessionId: string, requestId: string, state: QuestionState, answers?: QuestionAnswers, source?: MessageSource): Promise<void> {
    const key = permissionKey(sessionId, requestId);
    const entry = this.questionRequests.get(key);
    if (!entry) return;
    this.questionRequests.delete(key);
    this.dropQuestionRefs(key);
    entry.state = 'done';
    entry.final = { state, answers, source };
    for (const [qid, message] of entry.messages) {
      if (message.id !== undefined) await this.editMessageText(this.config.chatId, message.id, this.finalHtml(entry, qid, message));
    }
  }

  async reopenQuestion(sessionId: string, requestId: string, reason: string): Promise<void> {
    const entry = this.questionRequests.get(permissionKey(sessionId, requestId));
    if (!entry || entry.state !== 'sending') return;
    entry.state = 'open';
    entry.answers.clear();
    for (const message of entry.messages.values()) {
      if (message.id !== undefined) await this.editMessageText(this.config.chatId, message.id, message.html, message.keyboard ? { inline_keyboard: message.keyboard } : undefined);
    }
    await this.sendMessage(this.t('notDelivered', { reason: this.escHtml(reason) }));
  }

  private finalHtml(entry: TelegramQuestion, qid: string, message: QuestionMessage): string {
    const final = entry.final!;
    if (final.state === 'answered') {
      const from = final.source && final.source !== 'telegram' ? ` (${this.t(`source.${final.source}`)})` : '';
      return `${message.html}\n\n✅ <b>${this.shown(final.answers?.[qid] ?? '')}</b>${from}`;
    }
    return `${message.html}\n\n${final.state === 'expired' ? `⌛ <b>${this.t('expired')}</b>` : `<i>${this.t(final.state)}</i>`}`;
  }

  private shown(answer: string): string {
    return this.escHtml(answer.length > SHOWN_ANSWER ? `${answer.slice(0, SHOWN_ANSWER)}…` : answer);
  }

  private async handleQuestionCallback(query: TelegramCallbackQuery): Promise<void> {
    const token = this.questionTokens.get(query.data!.slice('qa:'.length));
    const entry = token && this.questionRequests.get(token.key);
    if (!token || !entry) {
      await this.expire(query);
      return;
    }
    if (entry.state !== 'open') {
      await this.answerCallbackQuery(query.id, this.t('sending'));
      return;
    }
    const result = await this.recordAnswer(entry, token.qid, token.label);
    await this.answerCallbackQuery(query.id, this.t(result === 'sending' ? 'sending' : result === 'failed' ? 'notDeliveredShort' : 'selected'));
  }

  private async answerByReply(messageId: number, text: string): Promise<boolean> {
    const ref = this.questionReplies.get(messageId);
    const entry = ref && this.questionRequests.get(ref.key);
    if (!ref || !entry || entry.state !== 'open') return false;
    if (!entry.questions.find((q) => q.id === ref.qid)?.allowOther) return false;
    await this.recordAnswer(entry, ref.qid, text);
    return true;
  }

  private async recordAnswer(entry: TelegramQuestion, qid: string, answer: string): Promise<'selected' | 'sending' | 'failed'> {
    entry.answers.set(qid, answer);
    const message = entry.messages.get(qid);
    if (message?.id !== undefined) {
      await this.editMessageText(this.config.chatId, message.id, `${message.html}\n\n☑️ <b>${this.t('selected')}:</b> ${this.shown(answer)}`, message.keyboard ? { inline_keyboard: message.keyboard } : undefined);
    }
    if (entry.answers.size < entry.questions.length || entry.state !== 'open') return 'selected';
    entry.state = 'sending';
    const read = readAnswers(entry.questions, Object.fromEntries(entry.answers));
    const outcome = read.ok ? (this.onQuestionAnswer?.(entry.sessionId, entry.requestId, read.answers) ?? 'the hub is not listening') : read.error;
    if (outcome === 'ok') return 'sending';
    if (entry.state === 'sending') entry.state = 'open';
    await this.sendMessage(this.t('notDelivered', { reason: this.escHtml(outcome) }));
    return 'failed';
  }

  private dropQuestionRefs(key: string): void {
    for (const [token, ref] of this.questionTokens) if (ref.key === key) this.questionTokens.delete(token);
    for (const [messageId, ref] of this.questionReplies) if (ref.key === key) this.questionReplies.delete(messageId);
  }

  private trimQuestions(): void {
    while (this.questionRequests.size > MAX_QUESTION_REQUESTS) {
      const oldest = this.questionRequests.keys().next().value as string;
      this.questionRequests.delete(oldest);
      this.dropQuestionRefs(oldest);
    }
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    if (!query.data) return;
    if (String(query.message?.chat.id) !== String(this.config.chatId)) return;

    if (query.data.startsWith('rf:') && this.rulings) {
      await this.rulings.press({ queryId: query.id, data: query.data, messageId: query.message?.message_id, bot: this });
      return;
    }

    if (query.data.startsWith('ra:') || query.data.startsWith('rc:')) {
      await this.handleRoutineCallback(query);
      return;
    }

    if (query.data.startsWith('sel:')) {
      await this.handleSessionSelectCallback(query);
      return;
    }

    if (query.data.startsWith('sess:')) {
      await this.expire(query);
      return;
    }

    if (query.data.startsWith('pc:')) {
      await this.handleChoiceCallback(query);
      return;
    }

    if (query.data.startsWith('qa:')) {
      await this.handleQuestionCallback(query);
      return;
    }

    if (query.data.startsWith('pm:')) {
      await this.handlePermissionCallback(query);
      return;
    }

    if (!query.data.startsWith('perm:')) return;

    const parts = query.data.split(':');
    if (parts.length < 4) return;
    const [, action, sessionId, requestId] = parts;
    const behavior = action === 'allow' ? 'allow' : 'deny';

    // Sent by a version that did not track its messages, so the result cannot be written later.
    if ((this.onPermissionVerdict?.(sessionId, requestId, behavior) ?? 'rejected') === 'rejected') {
      await this.expire(query);
      return;
    }
    await this.answerCallbackQuery(query.id, this.t('sending'));
    if (query.message) await this.removeButtons(query.message.chat.id, query.message.message_id);
  }

  private async handleRoutineCallback(query: TelegramCallbackQuery): Promise<void> {
    const messageId = query.message?.message_id;
    // A message whose send answer was lost was never remembered; a reply to it must stay out of sessions once its buttons are gone.
    if (messageId !== undefined) this.rememberRoutine(this.config, messageId);
    const inbox = query.data!.startsWith('ra:') ? this.approvals : this.chats;
    if (!inbox) {
      await this.answerCallbackQuery(query.id, this.t('routine.answerThere'));
      return;
    }
    await inbox.press({ queryId: query.id, data: query.data!, messageId, isPrivate: query.message?.chat.type === 'private', bot: this });
  }

  private async handleSessionSelectCallback(query: TelegramCallbackQuery): Promise<void> {
    const [, selectionId, idxStr] = query.data!.split(':');
    const pending = this.selections.get(selectionId);
    if (!pending) {
      await this.expire(query);
      return;
    }
    const session = this.pendingSession(pending, parseInt(idxStr, 10));
    if (!session) {
      await this.answerCallbackQuery(query.id, this.t('noSession'));
      return;
    }
    this.selections.delete(selectionId);

    if (!(await this.deliverPending(session.id, pending))) {
      await this.answerCallbackQuery(query.id, this.t(pending.photoFileId ? 'photoNotDeliveredShort' : 'notDeliveredShort'));
      if (query.message) await this.removeButtons(query.message.chat.id, query.message.message_id);
      return;
    }

    await this.answerCallbackQuery(query.id, this.t('sentTo', { session: this.getLabel(session) }));
    // Update message to show which session was selected
    if (query.message) {
      await this.editMessageText(query.message.chat.id, query.message.message_id, `✅ ${this.t('sentTo', { session: `<b>${this.escHtml(this.getLabel(session))}</b>` })}`);
    }
  }

  private async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    try {
      await fetch(`${this.apiUrl}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
      });
    } catch (err) {
      logger.warn(`Telegram answerCallbackQuery error: ${(err as Error).message}`);
    }
  }

  private expire(query: TelegramCallbackQuery): Promise<void> {
    return this.expireButtons(query.id, query.message?.chat.id ?? this.config.chatId, query.message?.message_id);
  }

  private async expireButtons(queryId: string, chatId: number | string, messageId?: number): Promise<void> {
    await this.answerCallbackQuery(queryId, this.t('expired'));
    if (messageId !== undefined) await this.removeButtons(chatId, messageId);
  }

  private async removeButtons(chatId: number | string, messageId: number): Promise<void> {
    try {
      await fetch(`${this.apiUrl}/editMessageReplyMarkup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
      });
    } catch (err) {
      logger.warn(`Telegram editMessageReplyMarkup error: ${(err as Error).message}`);
    }
  }

  private async editMessageText(chatId: number | string, messageId: number, text: string, replyMarkup?: { inline_keyboard: InlineKeyboard }): Promise<boolean> {
    return !(await this.editMessageDetailed(chatId, messageId, text, replyMarkup));
  }

  // Telegram drops the buttons of an edited message unless reply_markup is sent again.
  private async editMessageDetailed(
    chatId: number | string, messageId: number, text: string, replyMarkup?: { inline_keyboard: InlineKeyboard }, signal?: AbortSignal,
  ): Promise<TelegramFailure | null> {
    let failure: TelegramFailure;
    try {
      const res = await fetch(`${this.apiUrl}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', ...(replyMarkup ? { reply_markup: replyMarkup } : {}) }),
        signal,
      });
      if (res.ok) return null;
      failure = await readFailure(res);
      // Telegram refuses an edit to what the message already reads.
      if (failure.description?.includes('message is not modified')) return null;
    } catch (err) {
      failure = thrownFailure(err);
    }
    logger.warn(`Telegram editMessageText ${failureText(failure, this.config.botToken)}`);
    return failure;
  }

  private escHtml(s: string): string {
    return escapeHtml(s);
  }

  private static readonly LANG_BY_EXT: Record<string, string> = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', py: 'python', rb: 'ruby', go: 'go',
    java: 'java', kt: 'kotlin', rs: 'rust', php: 'php', cs: 'csharp',
    sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell',
    json: 'json', yml: 'yaml', yaml: 'yaml', xml: 'xml', sql: 'sql',
    md: 'markdown', html: 'html', vue: 'html', css: 'css', scss: 'scss',
  };

  private langOf(path: string): string {
    const m = /\.([a-z0-9]+)$/i.exec(path || '');
    return m ? (TelegramBot.LANG_BY_EXT[m[1].toLowerCase()] ?? '') : '';
  }

  private mdToHtml(s: string): string {
    return mdToHtml(s);
  }

  /** Update config (e.g., from dashboard settings) */
  updateConfig(config: TelegramConfig): void {
    const wasPolling = this.polling;
    if (wasPolling) this.stopPolling();
    this.config = config;
    if (wasPolling && config.enabled) this.startPolling();
  }
}
