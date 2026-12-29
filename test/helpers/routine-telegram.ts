import type { Keyboard, PhotoResult, RoutineBot, RoutinePhoto } from '../../src/hub/telegram-doc.js';

export type FakeOp = 'send' | 'edit' | 'notice' | 'document' | 'download' | 'answer' | 'expire';
type Screen = { html: string; keyboard: Keyboard | null };
type Gate = { arrive(): void; released: Promise<void> };

/**
 * A routine bot that records what reaches Telegram. A call is recorded before it is held, so a hold that is never
 * released is a hub that stopped after the message went out and before it could save the answer.
 */
export class FakeRoutineBot implements RoutineBot {
  readonly sent: Array<Screen & { messageId: number; replyTo?: number }> = [];
  readonly edits: Array<Screen & { messageId: number }> = [];
  readonly notices: Array<{ title: string; message: string }> = [];
  readonly files: Array<{ filename: string; content: string; caption?: string; replyTo?: number }> = [];
  readonly downloads: RoutinePhoto[] = [];
  readonly answers: Array<{ queryId: string; text?: string }> = [];
  readonly expired: Array<{ queryId: string; messageId?: number }> = [];

  key: string;
  isPrivate: boolean;
  /** What the answer to a send says of the chat, where it differs from isPrivate. */
  sentToPrivate: boolean | undefined;
  photo: PhotoResult = { ok: true, bytes: Buffer.from('photo') };

  private screens = new Map<number, Screen>();
  private nextId = 100;
  private faults = new Map<FakeOp, Array<'fail' | 'lose'>>();
  private gates = new Map<FakeOp, Gate[]>();

  constructor({ key = '1:111', isPrivate = true }: { key?: string; isPrivate?: boolean } = {}) {
    this.key = key;
    this.isPrivate = isPrivate;
  }

  /** The next calls of op do not reach Telegram. */
  fail(op: FakeOp, times = 1): void {
    this.queue(op, 'fail', times);
  }

  /** The next calls of op reach Telegram, but their answer is lost. */
  lose(op: FakeOp, times = 1): void {
    this.queue(op, 'lose', times);
  }

  /** Keeps the next call of op from returning until release is called. reached settles when that call is made. */
  hold(op: FakeOp): { reached: Promise<void>; release: () => void } {
    let arrive!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { arrive = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.gates.set(op, [...(this.gates.get(op) ?? []), { arrive, released }]);
    return { reached, release };
  }

  /** What a message reads now */
  screen(messageId: number): Screen | undefined {
    return this.screens.get(messageId);
  }

  /** The callback data of the button of a message with this text */
  button(messageId: number, text: string): string {
    const found = this.screens.get(messageId)?.keyboard?.flat().find((b) => b.text === text);
    if (!found) throw new Error(`message ${messageId} has no button "${text}"`);
    return found.callback_data;
  }

  async sendRoutine(html: string, keyboard: Keyboard | null, replyTo?: number): Promise<{ messageId: number; isPrivate: boolean } | null> {
    let messageId = 0;
    const answered = await this.call('send', () => {
      messageId = this.nextId++;
      this.sent.push({ messageId, html, keyboard, ...(replyTo !== undefined && { replyTo }) });
      this.screens.set(messageId, { html, keyboard });
    });
    return answered ? { messageId, isPrivate: this.sentToPrivate ?? this.isPrivate } : null;
  }

  editRoutine(messageId: number, html: string, keyboard: Keyboard | null): Promise<boolean> {
    return this.call('edit', () => {
      this.edits.push({ messageId, html, keyboard });
      this.screens.set(messageId, { html, keyboard });
    });
  }

  sendRoutineNotice(title: string, message: string): Promise<boolean> {
    return this.call('notice', () => this.notices.push({ title, message }));
  }

  sendDocument(filename: string, content: string, caption?: string, replyTo?: number): Promise<boolean> {
    return this.call('document', () => this.files.push({ filename, content, caption, replyTo }));
  }

  async downloadPhoto(photo: RoutinePhoto): Promise<PhotoResult> {
    const answered = await this.call('download', () => this.downloads.push(photo));
    return answered ? this.photo : { ok: false, reason: 'downloadFailed' };
  }

  async answerPress(queryId: string, text?: string): Promise<void> {
    await this.call('answer', () => this.answers.push({ queryId, text }));
  }

  async expirePress(queryId: string, messageId?: number): Promise<void> {
    await this.call('expire', () => {
      this.expired.push({ queryId, messageId });
      const screen = messageId === undefined ? undefined : this.screens.get(messageId);
      if (screen) this.screens.set(messageId!, { ...screen, keyboard: null });
    });
  }

  private queue(op: FakeOp, fault: 'fail' | 'lose', times: number): void {
    this.faults.set(op, [...(this.faults.get(op) ?? []), ...Array<'fail' | 'lose'>(times).fill(fault)]);
  }

  private async call(op: FakeOp, deliver: () => void): Promise<boolean> {
    const fault = this.faults.get(op)?.shift();
    if (fault !== 'fail') deliver();
    const gate = this.gates.get(op)?.shift();
    if (gate) {
      gate.arrive();
      await gate.released;
    }
    return fault === undefined;
  }
}
