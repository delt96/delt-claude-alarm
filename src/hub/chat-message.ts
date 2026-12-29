import { mainPath, stepName } from '../flow/definition.js';
import { runRepos } from '../flow/run-repos.js';
import type { FlowRun } from '../flow/types.js';
import { hubText, repoLabel, type HubTextKey } from '../shared/hub-text.js';
import type { Language } from '../shared/language.js';
import { routineName } from './flow-notices.js';
import { cutMarkdown, documentName, escapeHtml, pagesOf, visibleLength, type Keyboard } from './telegram-doc.js';

// turn: where the AI message of the screen is in run.chat, null before the AI has spoken. It is saved with the sent
// message, because by the time the message is closed or read the AI may have said more.
export type ChatSheet = { token: string; gen: number; nodeId: string; turn: number | null };
export type ChatView = { at: 'start' } | { at: 'full'; page: number } | { at: 'confirm' };
// ok opens the confirmation and c_ok confirms. nop is the page number, which only needs an answer.
export type ChatAction = 'ok' | 'c_ok' | 'back' | 'full' | 'file' | 'nop' | { page: number };
export type ChatStopText = Extract<HubTextKey, `routine.${string}`>;
export type ChatEnd =
  | { state: 'confirmed' | 'replied'; via: 'telegram' | 'dashboard' }
  | { state: 'stopped' }
  // stopText names the kind of stop. The error of the run can hold folder paths of this PC, so it is never shown.
  | { state: 'failed'; stopText: ChatStopText };

export const CHAT_TEXT = {
  firstWait: ['대화를 시작하려면 이 메시지에 답장하세요. 바로 확정할 수도 있습니다.', 'Reply to this message to start the conversation. You can also confirm right away.'],
  cutNote: ['글이 길어 앞부분만 보였습니다. 아래 버튼으로 전문을 확인하세요.', 'Only the start is shown. Use the buttons below to read all of it.'],
  confirm: ['대화 확정', 'Confirm'],
  full: ['전문 보기', 'Read all'],
  file: ['파일 받기', 'Get file'],
  prev: ['이전', 'Previous'],
  next: ['다음', 'Next'],
  toStart: ['대화 화면으로', 'Back to the conversation'],
  back: ['돌아가기', 'Back'],
  confirmNext: [
    '이 단계의 대화를 확정할까요? 확정하면 대화를 정리해 {step} 단계로 넘어갑니다.',
    'Confirm the conversation of this step? It is summed up and the run goes on to the {step} step.',
  ],
  confirmLast: [
    '이 단계의 대화를 확정할까요? 확정하면 대화를 정리해 루틴을 마칩니다.',
    'Confirm the conversation of this step? It is summed up and the routine ends.',
  ],
  confirmedTelegram: ['✅ 텔레그램에서 대화 확정함.', '✅ Confirmed on Telegram.'],
  confirmedDashboard: ['✅ 대시보드에서 대화 확정함.', '✅ Confirmed in the dashboard.'],
  repliedTelegram: ['💬 텔레그램에서 답장함.', '💬 Replied on Telegram.'],
  repliedDashboard: ['💬 대시보드에서 답장함.', '💬 Replied in the dashboard.'],
  runStopped: ['실행이 중단되어 대화를 마쳤습니다.', 'The run was stopped, which ended the conversation.'],
  failed: ['진행하지 못했습니다: {reason}', 'Could not go on: {reason}'],
  staleReply: ['이미 지난 대화 메시지입니다. 가장 최근 메시지에 답장해 주세요.', 'This is an earlier message. Reply to the latest one.'],
  aiAnswering: ['AI 답을 기다리는 중입니다.', 'Waiting for the answer of the AI.'],
  over: ['이미 끝난 대화입니다.', 'This conversation is over.'],
  past: ['이미 지난 대화입니다', 'This conversation has moved on'],
  alreadyStopped: ['이미 중단된 실행입니다', 'This run was already stopped'],
  emptyReply: ['글이나 사진 한 장을 보내 주세요.', 'Send some text or one photo.'],
  screenChanged: ['화면이 바뀌었습니다. 최신 버튼을 눌러 주세요.', 'The screen has changed. Press one of the latest buttons.'],
  busy: ['잠시 뒤 다시 눌러 주세요', 'Press again in a moment'],
  off: ['작업 루틴이 꺼져 있습니다', 'Routines are turned off'],
} as const satisfies Record<string, readonly [ko: string, en: string]>;

export type ChatNotice = 'staleReply' | 'aiAnswering' | 'over' | 'past' | 'alreadyStopped' | 'emptyReply' | 'screenChanged' | 'busy' | 'off';

function text(language: Language, key: keyof typeof CHAT_TEXT, params: Record<string, string> = {}): string {
  const template = CHAT_TEXT[key][language === 'ko' ? 0 : 1];
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? params[name] : whole));
}

export function chatText(language: Language, key: ChatNotice): string {
  return text(language, key);
}

const LIMIT = 4000;
// Kept free under the text for the note of the cut and the status line that is added when the message is closed.
const EDIT_ROOM = 400;
const NAME_CUT = 100;

const graphemes = new Intl.Segmenter();

function name(value: string): string {
  const line = value.replace(/\s+/g, ' ').trim();
  if (line.length <= NAME_CUT) return escapeHtml(line);
  let kept = '';
  for (const { segment } of graphemes.segment(line)) {
    if (kept.length + segment.length > NAME_CUT) break;
    kept += segment;
  }
  return `${escapeHtml(kept)}…`;
}

const nodeOf = (run: FlowRun, nodeId: string) => run.definition.nodes.find((node) => node.id === nodeId);

function stepOf(run: FlowRun, nodeId: string): string {
  const node = nodeOf(run, nodeId);
  return node ? stepName(node) : nodeId;
}

function headOf(run: FlowRun, nodeId: string, language: Language, waiting: boolean): string {
  const repo = repoLabel(language, { repoId: run.repoId, repoIds: runRepos(run).map((r) => r.repoId), repoGroupName: run.repoGroupName });
  const title = `[${name(routineName(language, run))}]${waiting ? ` ${hubText(language, 'routine.chat')}` : ''}`;
  return `<b>${title}</b>\n${name(repo)} · ${name(stepOf(run, nodeId))}`;
}

function turnText(run: FlowRun, nodeId: string, turn: number | null): string | null {
  const message = turn === null ? undefined : run.chat[turn];
  return message?.nodeId === nodeId && message.role === 'ai' ? message.text : null;
}

// The message and its closed form have to cut at the same place, so both measure with the head of the waiting message.
function opening(run: FlowRun, nodeId: string, markdown: string, language: Language) {
  return cutMarkdown(markdown, LIMIT - EDIT_ROOM - visibleLength(headOf(run, nodeId, language, true)));
}

/** Where the last AI message of the current visit of the step is in run.chat. */
export function chatTurn(run: FlowRun, nodeId: string): number | null {
  const since = run.steps[nodeId]?.startedAt;
  if (since === undefined) return null;
  for (let i = run.chat.length - 1; i >= 0; i--) {
    const message = run.chat[i];
    if (message.nodeId === nodeId && message.role === 'ai') return message.at >= since ? i : null;
  }
  return null;
}

export function drawChat(run: FlowRun, sheet: ChatSheet, view: ChatView, language: Language): { html: string; keyboard: Keyboard } {
  const button = (label: string, action: string) => ({ text: label, callback_data: `rc:${sheet.token}:${sheet.gen}:${action}` });
  const confirm = button(`✅ ${text(language, 'confirm')}`, view.at === 'confirm' ? 'c_ok' : 'ok');
  const head = headOf(run, sheet.nodeId, language, true);

  if (view.at === 'confirm') {
    const path = mainPath(run.definition);
    const at = path.indexOf(sheet.nodeId);
    const next = at < 0 ? undefined : path[at + 1];
    const question = next === undefined ? text(language, 'confirmLast') : text(language, 'confirmNext', { step: name(stepOf(run, next)) });
    return { html: `${head}\n\n${question}`, keyboard: [[confirm, button(`◀ ${text(language, 'back')}`, 'back')]] };
  }

  const markdown = turnText(run, sheet.nodeId, sheet.turn);
  if (markdown === null) return { html: `${head}\n\n${text(language, 'firstWait')}`, keyboard: [[confirm]] };

  if (view.at === 'full') {
    const pages = pagesOf(markdown);
    const page = Math.min(Math.max(view.page, 0), pages.length - 1);
    const turn = [button(`${page + 1}/${pages.length}`, 'nop')];
    if (page > 0) turn.unshift(button(`◀ ${text(language, 'prev')}`, `p:${page - 1}`));
    if (page < pages.length - 1) turn.push(button(`${text(language, 'next')} ▶`, `p:${page + 1}`));
    return { html: `${head}\n\n${pages[page]}`, keyboard: [turn, [button(text(language, 'toStart'), 'back')]] };
  }

  const { html, truncated } = opening(run, sheet.nodeId, markdown, language);
  if (!truncated) return { html: `${head}\n\n${html}`, keyboard: [[confirm]] };
  return {
    html: `${head}\n\n${html}\n\n${text(language, 'cutNote')}`,
    keyboard: [[confirm], [button(`📖 ${text(language, 'full')}`, 'full'), button(`📎 ${text(language, 'file')}`, 'file')]],
  };
}

function statusOf(end: ChatEnd, language: Language): string {
  if (end.state === 'stopped') return text(language, 'runStopped');
  if (end.state === 'failed') return text(language, 'failed', { reason: hubText(language, end.stopText) });
  return text(language, `${end.state}${end.via === 'telegram' ? 'Telegram' : 'Dashboard'}`);
}

/** The message once it can no longer be answered. Without the run only the status line is left. */
export function drawChatEnd(run: FlowRun | null, saved: { nodeId: string; turn: number | null }, end: ChatEnd, language: Language): string {
  const status = statusOf(end, language);
  if (!run) return status;
  const blocks = [headOf(run, saved.nodeId, language, false)];
  const markdown = turnText(run, saved.nodeId, saved.turn);
  if (markdown !== null) {
    const { html, truncated } = opening(run, saved.nodeId, markdown, language);
    blocks.push(truncated ? `${html}\n${hubText(language, 'cut')}` : html);
  }
  return [...blocks, status].join('\n\n');
}

/** The markdown of one AI message as a file, numbered by the AI messages of the step. */
export function chatFile(run: FlowRun, nodeId: string, turn: number | null): { name: string; content: string } | null {
  const content = turnText(run, nodeId, turn);
  if (content === null) return null;
  const n = run.chat.slice(0, turn! + 1).filter((message) => message.nodeId === nodeId && message.role === 'ai').length;
  return { name: documentName(stepOf(run, nodeId), `-turn-${n}.md`), content };
}

export function readChatPress(data: string): { token: string; gen: number; action: ChatAction } | null {
  const match = /^rc:([0-9a-f]{16}):([1-9]\d{0,5}):(?:(ok|c_ok|back|full|file|nop)|p:(\d{1,4}))$/.exec(data);
  if (!match) return null;
  const [, token, gen, word, page] = match;
  return { token, gen: Number(gen), action: word ? (word as ChatAction) : { page: Number(page) } };
}
