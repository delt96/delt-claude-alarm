import type { Choices } from '../flow/push-decisions.js';
import type { PushPreview } from '../flow/push-preview.js';
import type { FlowRun } from '../flow/types.js';
import { linkify } from '../shared/links.js';

// telegram.ts imports this module, so nothing here may import telegram.ts.

const PAGE_CHARS = 3500;
const MAX_NAME = 60;
const DEFAULT_NAME = 'document';
const FENCE = '```';

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Telegram's 4096 limit counts the text left after parsing entities: tags are free and each escape is one character.
export function visibleLength(html: string): number {
  return html.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt);/g, '&').length;
}

/** Convert markdown to Telegram HTML (escape first, then apply formatting) */
export function mdToHtml(s: string): string {
  // Handle tables before escaping (convert to clean text format)
  // NUL marks the placeholders below; one in the input would be swapped for a kept token.
  let text = s.replace(/\u0000/g, '').replace(
    /^(\|.+\|)\n\|[-| :]+\|\n((?:\|.+\|\n?)*)/gm,
    (_match, header: string, body: string) => {
      const cells = (row: string) => row.trim().slice(1, -1).split('|').map((c) => c.trim());
      const headerLine = cells(header).join(' | ');
      const bodyLines = body.trim().split('\n').map((row: string) => cells(row).join(' | '));
      return `**${headerLine}**\n${bodyLines.join('\n')}`;
    },
  );
  // Extract code spans/blocks BEFORE escaping/formatting so that bold/italic
  // regexes can't cross into them and produce overlapping tags (Telegram rejects).
  const tokens: string[] = [];
  // Escaped text of each token without tags: code inside a link title goes in as plain label text.
  const plain: string[] = [];
  const placeholder = (i: number) => `\u0000CODE${i}\u0000`;
  const park = (html: string, text: string) => {
    plain.push(text);
    return placeholder(tokens.push(html) - 1);
  };
  text = text.replace(/```(?:\w*)\n?([\s\S]*?)```/g, (_m, body: string) => park(`<pre>${escapeHtml(body)}</pre>`, escapeHtml(body)));
  text = text.replace(/`([^`\n]+)`/g, (_m, body: string) => park(`<code>${escapeHtml(body)}</code>`, escapeHtml(body)));
  text = linkify(text, (href, label) => {
    const shown = escapeHtml(label).replace(/\u0000CODE(\d+)\u0000/g, (_m, n: string) => plain[Number(n)] ?? '');
    return park(`<a href="${escapeHtml(href).replace(/"/g, '&quot;')}">${shown}</a>`, shown);
  });

  let html = escapeHtml(text);
  // Headings: # / ## / ### → bold (Telegram has no heading tags)
  html = html.replace(/^#{1,3}\s+(.+)$/gm, '<b>$1</b>');
  // Bold: **...**
  html = html.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  // Italic: *...* (single line only, to avoid swallowing across blocks)
  html = html.replace(/\*([^*\n]+)\*/g, '<i>$1</i>');

  // Restore code and link tokens
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, n: string) => tokens[Number(n)] ?? '');
  return html;
}

function isNested(html: string): boolean {
  const open: string[] = [];
  for (const [, slash, name] of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (!slash) open.push(name);
    else if (open.pop() !== name) return false;
  }
  return open.length === 0;
}

/** mdToHtml, or the escaped text where its tags do not nest: Telegram refuses such a message as a whole. */
export function safeHtml(markdown: string): string {
  const text = markdown.replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  const html = mdToHtml(text);
  // A code block inside inline code leaves its placeholder behind.
  return isNested(html) && !html.includes('\u0000') ? html : escapeHtml(text);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const boundaries = (s: string): number[] => [...Array.from(graphemes.segment(s), (part) => part.index), s.length];

/** The last of the ascending ends for which fits holds, or 0. */
function longest(ends: number[], fits: (end: number) => boolean): number {
  let lo = 0;
  let hi = ends.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(ends[mid])) lo = mid;
    else hi = mid - 1;
  }
  return ends[lo] ?? 0;
}

/** The start of text in at most max UTF-16 units, cut between characters as a reader sees them. */
export function startOf(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, graphemes.segment(text).containing(max)!.index);
}

/** text, or as much of its start as leaves room for the ellipsis that says it was cut. */
export function cutText(text: string, max: number): string {
  return text.length <= max ? text : `${startOf(text, max - 1)}…`;
}

const fences = (s: string): number => s.split(FENCE).length - 1;

/** The start of markdown that shows at most max characters. No note about the cut is added. */
export function cutMarkdown(markdown: string, max: number): { html: string; truncated: boolean } {
  const whole = safeHtml(markdown);
  if (visibleLength(whole) <= max) return { html: whole, truncated: false };
  const render = (end: number) => {
    const head = markdown.slice(0, end);
    return safeHtml(fences(head) % 2 ? `${head}\n${FENCE}` : head);
  };
  return { html: render(longest(boundaries(markdown), (end) => visibleLength(render(end)) <= max)), truncated: true };
}

/** markdown as HTML pages of at most max visible characters each, split between lines where it can be. */
export function pagesOf(markdown: string, max = PAGE_CHARS): string[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  // An unpaired last fence is text to mdToHtml and opens no block.
  let paired = fences(markdown) - (fences(markdown) % 2);
  const pages: string[] = [];
  let page: string[] = [];
  let inCode = false;
  let reopened = 0; // Lines at the top of the page that only open the block again.

  const toggles = (part: string) => Math.min(fences(part), paired);
  const render = (parts: string[], open: boolean) => safeHtml((open ? [...parts, FENCE] : parts).join('\n')).replace(/<pre><\/pre>/g, '');
  const fits = (part: string) => visibleLength(render([...page, part], inCode !== (toggles(part) % 2 === 1))) <= max;
  const add = (part: string) => {
    const count = toggles(part);
    paired -= count;
    if (count % 2) inCode = !inCode;
    page.push(part);
  };
  const flush = () => {
    const html = render(page, inCode);
    if (html.trim()) pages.push(html);
    page = inCode ? [FENCE] : [];
    reopened = page.length;
  };

  for (let line of lines) {
    // Kept across the pages of one line: segmenting what is left of a long line for every page is slow.
    let ends: number[] | undefined;
    while (!fits(line)) {
      if (page.length > reopened) {
        flush();
        continue;
      }
      ends ??= boundaries(line);
      // At least one character goes on the page, so that the loop ends.
      let end = longest(ends, (n) => fits(line.slice(0, n))) || ends[1];
      // A fence cut in two would no longer be one.
      let start = end;
      while (start > 0 && line[start - 1] === '`' && line[end] === '`') start--;
      if (start > 0) end = start;
      if (end >= line.length) break;
      add(line.slice(0, end));
      flush();
      line = line.slice(end);
      ends = ends.filter((n) => n >= end).map((n) => n - end);
    }
    add(line);
  }
  const last = render(page, inCode);
  if (last.trim()) pages.push(last);
  return pages.length > 0 ? pages : [''];
}

/** A file name for a document. The label is shortened, the suffix with its extension is kept. */
export function documentName(label: string, suffix: string): string {
  const clean = label.replace(/\s+/g, ' ').replace(/[\\/:*?"<>|\p{Cc}\p{Bidi_Control}]/gu, '').replace(/^[. ]+/, '');
  const name = clean.slice(0, longest(boundaries(clean), (end) => end <= MAX_NAME)).replace(/[. ]+$/, '');
  return `${name || DEFAULT_NAME}${suffix}`;
}

// A private chat has the positive id of its user; groups and channels have negative ids or @names.
export function isPrivateChatId(chatId: string | number): boolean {
  return /^[1-9]\d*$/.test(String(chatId));
}

export type Keyboard = Array<Array<{ text: string; callback_data: string }>>;
export type RoutineSpot = { runId: string; nodeId: string; visit: number };
export type RoutineFailure = { ok: false; error: string; why?: 'busy' | 'changed' };
export type RoutineResult = { ok: true } | RoutineFailure;
export type RoutineSeen = Record<string, { head: string; remote: string; targetId: string }>;
export type RoutinePhoto = { fileId: string; size?: number };
export type PhotoResult = { ok: true; bytes: Buffer } | { ok: false; reason: 'tooLarge' | 'noFile' | 'downloadFailed' };

export interface RoutineBot {
  readonly key: string; // '<bot id>:<chat id>'
  readonly isPrivate: boolean;
  sendRoutine(html: string, keyboard: Keyboard | null, replyTo?: number): Promise<{ messageId: number; isPrivate: boolean } | null>;
  editRoutine(messageId: number, html: string, keyboard: Keyboard | null): Promise<boolean>;
  sendRoutineNotice(title: string, message: string): Promise<boolean>;
  sendDocument(filename: string, content: string, caption?: string, replyTo?: number): Promise<boolean>;
  downloadPhoto(photo: RoutinePhoto): Promise<PhotoResult>;
  answerPress(queryId: string, text?: string): Promise<void>;
  expirePress(queryId: string, messageId?: number): Promise<void>;
}

export interface RoutineFlow {
  readonly recovered: Promise<void>;
  readRun(runId: string): FlowRun | null;
  openRuns(): FlowRun[]; // not finished
  readArtifact(runId: string, artifactId: string): string | null;
  pushPreview(spot: RoutineSpot): Promise<{ ok: true; preview: PushPreview } | RoutineFailure>;
  approve(spot: RoutineSpot, input: { artifactVersion: number; seen?: RoutineSeen; choices?: Choices }): Promise<RoutineResult>;
  reject(spot: RoutineSpot, input: { artifactVersion: number; reworkTo: string } & ({ comment: string } | { choices: Choices })): Promise<RoutineResult>;
  retest(spot: RoutineSpot): Promise<RoutineResult>;
  chatSend(spot: RoutineSpot, text: string, photo?: Buffer): Promise<RoutineResult>;
  chatConfirm(spot: RoutineSpot): Promise<RoutineResult>;
}

export type RoutinePress = { queryId: string; data: string; messageId?: number; isPrivate: boolean; bot: RoutineBot };
// buttons: callback data of the message replied to. They name its entry when its number was never saved.
export type RoutineReply = {
  messageId: number; buttons: string[]; incomingId: number; text: string; photo?: RoutinePhoto; isPrivate: boolean; bot: RoutineBot;
};
export interface RoutineInbox {
  press(press: RoutinePress): Promise<void>;
  owns(messageId: number, key: string): boolean;
  ownsButton(data: string, key: string): boolean;
  reply(reply: RoutineReply): Promise<void>;
}
