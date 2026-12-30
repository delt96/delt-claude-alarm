import { clearAnswerError, showAnswerNotSent, showNotDelivered } from './composer.js';
import { readingHtml } from './conversation.js';
import { t } from './i18n.js';
import { flashTitle, markRead, notify } from './notifications.js';
import { refresh } from './render.js';
import { on, send } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';
import { conversationVisible } from './views.js';

export function openPermissions(sessionId) {
  return (state.permissionRequests[sessionId] ?? []).filter((r) => !r.resolved).sort((a, b) => a.timestamp - b.timestamp);
}

// Characters without a shape of their own, and those that turn the direction of the text: with them a card would show
// something else than what is allowed. The blank letters of Hangul have no other property than the last one, and the
// blank Braille pattern and the object replacement character have none. What an emoji is made of has its shape there.
// Digits, # and * have the property too, for the keycaps.
const EMOJI = '(?![0-9#*])\\p{Emoji}';
const PART_OF_EMOJI = `\\ufe0f(?<=${EMOJI}\\ufe0f)|\\u200d(?<=${EMOJI}\\ufe0f?\\u200d)(?=${EMOJI})`;
const HIDDEN = new RegExp(`(?!\\r?\\n|[\\t ]|${PART_OF_EMOJI})[\\p{C}\\p{Z}\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc]`, 'gu');

function writeOut(text) {
  return text.replace(HIDDEN, (character) => {
    const code = character.codePointAt(0).toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
  });
}

// Only this server's: another one could give its card any name and leave out the rest.
const isNotify = (toolName) => toolName === 'mcp__claude-alarm__notify';

export function formatToolName(toolName, inputPreview) {
  if (isNotify(toolName)) {
    try {
      const { title } = JSON.parse(inputPreview);
      if (isText(title)) return writeOut(title);
    } catch {
      // The preview of a long input is cut off, which is no JSON any more.
      const title = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(inputPreview);
      if (title) return writeOut(title[1]);
    }
  }
  const mcp = /__([^_]+)$/.exec(toolName);
  return writeOut(mcp ? mcp[1].charAt(0).toUpperCase() + mcp[1].slice(1) : toolName);
}

const isText = (value) => typeof value === 'string' && value !== '';
const asIs = (value) => value;
const marked = (mark) => (value) => value.split('\n').map((line) => `${mark} ${line}`).join('\n');
const command = { command: (value) => `$ ${value}` };
// The fields that need no name in front.
const DRAWN = new Map(Object.entries({
  Bash: command,
  Command: command,
  Write: { file_path: asIs, content: asIs },
  Edit: { file_path: asIs, old_string: marked('-'), new_string: marked('+') },
  Read: { file_path: asIs },
  Glob: { pattern: asIs },
  Grep: { pattern: asIs },
}));

// Whoever approves has to see every argument, also the ones that nobody expected.
function codeOf(toolName, input) {
  const names = Object.keys(input);
  const drawn = DRAWN.get(toolName) ?? (names.length === 1 && names[0] === 'content' ? { content: asIs } : {});
  const first = Object.keys(drawn).filter((name) => isText(input[name]));
  const others = names.filter((name) => !first.includes(name));
  return [
    ...first.map((name) => drawn[name](input[name])),
    ...others.map((name) => `${name}: ${isText(input[name]) ? input[name] : JSON.stringify(input[name])}`),
  ].map(writeOut).join('\n');
}

// A long input arrives cut off, which is no JSON any more. The known fields are still read from it.
function cutCode(raw) {
  const field = (name) => new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"?`).exec(raw)?.[1];
  const read = (...names) => Object.fromEntries(names.map((name) => [name, field(name)]).filter(([, value]) => value));
  if (field('command')) return codeOf('Bash', read('command'));
  if (field('file_path')) return codeOf(field('content') ? 'Write' : 'Edit', read('file_path', 'old_string', 'new_string', 'content'));
  return writeOut(field('pattern') || field('content') || raw);
}

// { said: markdown, code: the exact characters }, both with the hidden ones written out
export function previewOf(toolName, raw) {
  if (!raw) return { said: '', code: '' };
  let input = null;
  try { input = JSON.parse(raw); } catch {}
  const isObject = typeof input === 'object' && input !== null;
  if (!isNotify(toolName)) return { said: '', code: isObject ? codeOf(toolName, input) : cutCode(raw) };
  if (!isObject) return { said: writeOut(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"?/.exec(raw)?.[1] ?? ''), code: '' };
  // The title is the name of the card.
  const others = Object.entries(input).filter(([name, value]) => !(isText(value) && (name === 'title' || name === 'message')));
  return { said: isText(input.message) ? writeOut(input.message) : '', code: codeOf(toolName, Object.fromEntries(others)) };
}

export function permissionHtml(sessionId, { requestId, askId, toolName, description, inputPreview, choices, sent }) {
  const { said, code } = previewOf(toolName, inputPreview);
  const button = (look, act, label, more = '') => `<button class="btn ${look}" type="button" data-act="${esc(act)}" data-session-id="${esc(sessionId)}" data-req-id="${esc(requestId)}"${askId === undefined ? '' : ` data-ask-id="${esc(askId)}"`}${more}>${label}</button>`;
  const key = (name) => ` <span class="key num" hidden>(${name})</span>`;
  const acts = () => {
    if (!choices) {
      return button('perm-allow', 'allow', esc(t('perm.allow')) + key('Enter'))
        + button('perm-deny bad', 'deny', esc(t('perm.deny')) + key('Esc'))
        + button('perm-answered bare', 'dismiss request', esc(t('perm.answered')), ` title="${esc(t('perm.answeredTip'))}"`);
    }
    if (sent !== null) return `<span class="muted">${esc(t('perm.sent', { choice: writeOut(choices.find((c) => c.id === sent)?.label ?? sent) }))}</span>`;
    return choices.map(({ id, label }) => button('perm-choice', `choice ${id}`, esc(writeOut(label)), ` data-choice-id="${esc(id)}"`)).join('');
  };
  // The title only has the last part of such a name, which any server can give to its tool.
  return (toolName.startsWith('mcp__') ? `<p class="ask-tool">${esc(writeOut(toolName))}</p>` : '')
    + (choices && description ? `<p>${esc(writeOut(description))}</p>` : '')
    + (said || code ? `<div class="ask-view">${said && readingHtml(said)}${code && `<pre><code>${esc(code)}</code></pre>`}</div>` : '')
    + `<div class="acts">${acts()}</div>`;
}

export const findPermission = ({ sessionId, requestId }) => state.permissionRequests[sessionId]?.find((r) => r.requestId === requestId);

// The hub may send a request again that looked answered here: the answer never arrived, so it waits once more.
function take({ sessionId, requestId, askId, toolName, description, inputPreview, timestamp, choices }) {
  const request = {
    requestId, askId, toolName, description, inputPreview, timestamp, choices: choices ?? null,
    resolved: false, sent: null, outcome: null, expirySeen: false, asked: false,
  };
  const known = findPermission({ sessionId, requestId });
  if (known) Object.assign(known, request);
  else (state.permissionRequests[sessionId] ??= []).push(request);
}

// A session can use a request id again. What was shown before is then about another request.
export const isReplaced = ({ askId, ...at }) => findPermission(at)?.askId !== askId;

// One that nobody answered in time is not over until that was seen: whoever was away learns of it only from its notification.
function isOver(message) {
  if (isReplaced(message)) return true;
  const { resolved, outcome, expirySeen } = findPermission(message);
  return resolved && (outcome !== 'expired' || expirySeen);
}

export function sawExpiry(message) {
  const request = findPermission(message);
  if (request.outcome === 'expired') request.expirySeen = true;
}

// asked: pressed on this page, and the hub has not said yet what became of it. Only such a one is opened by a refusal.
function settle(message, outcome = null, asked = false) {
  const request = findPermission(message);
  if (request) Object.assign(request, { resolved: true, outcome, asked });
}

// The line under the message box is about the conversation in view.
function clearErrorOf({ sessionId }) {
  if (state.selectedSession === sessionId) clearAnswerError();
}

const redraw = () => refresh('sessions', 'dock', 'notifications');

function answer(message, taken) {
  if (!send(message)) return showAnswerNotSent();
  taken(message);
  clearAnswerError();
  redraw();
}

const named = (askId) => (askId === undefined ? {} : { askId });

// askId: of the request that the pressed button was drawn for
export function answerPermission({ sessionId, requestId, askId }, behavior) {
  answer({ type: 'permission_response', sessionId, requestId, behavior, ...named(askId) }, (message) => settle(message, null, true));
}

export function choosePermission({ sessionId, requestId, askId }, choiceId) {
  answer({ type: 'permission_response', sessionId, requestId, choiceId, ...named(askId) }, (message) => { findPermission(message).sent = choiceId; });
}

export function dismissPermission({ sessionId, requestId, askId }) {
  answer({ type: 'permission_dismiss', sessionId, requestId, ...named(askId) }, (message) => settle(message, 'dismissed', true));
}

const summary = ({ toolName, description }) => writeOut(`${toolName}: ${description}`);

function tell(note) {
  notify({ level: 'warning', inChat: true, ...note });
  flashTitle(note.title);
}

function tellFound(requests) {
  const told = requests.slice(0, 3).map(summary);
  if (requests.length > 3) told.push(t('perm.more', { n: requests.length - 3 }));
  tell({
    sessionId: requests[0].sessionId, title: t('perm.restored', { n: requests.length }), message: told.join(' · '), time: Date.now(),
    isOver: () => requests.every((request) => findPermission(request).resolved),
  });
}

// Nobody has pressed anything, so the view and the focus stay where they are.
function chooseIfNone({ sessionId }) {
  if (state.selectedSession !== null || state.selectedRun !== null || !state.sessions[sessionId]) return;
  state.selectedSession = sessionId;
  state.scrollToEnd = true;
  if (conversationVisible()) markRead(sessionId);
  refresh('conversation', 'commands', 'composer', 'context');
}

export function initPermissions() {
  on('permission_request', (message) => {
    take(message);
    if (!message.restored) {
      tell({
        sessionId: message.sessionId, title: t('perm.notice'), message: summary(message), time: message.timestamp, permRequestId: message.requestId, permAskId: message.askId,
        isOver: () => isOver(message),
      });
    }
    chooseIfNone(message);
    redraw();
  });
  on('permission_response', (message) => {
    settle(message);
    clearErrorOf(message);
    redraw();
  });
  on('permission_resolved', (message) => {
    settle(message, message.state);
    clearErrorOf(message);
    redraw();
  });
  on('permission_rejected', (message) => {
    const request = findPermission(message);
    if (!request?.asked || (message.askId !== undefined && isReplaced(message))) return;
    Object.assign(request, { resolved: false, outcome: null, asked: false });
    redraw();
    showNotDelivered(message.sessionId, t('fail.answer'), message.reason);
  });
  on('permission_pending', ({ requests }) => {
    const found = requests.filter((request) => !findPermission(request));
    for (const sessionId of Object.keys(state.permissionRequests)) {
      for (const { requestId } of openPermissions(sessionId)) settle({ sessionId, requestId }, 'expired');
    }
    for (const request of Object.values(state.permissionRequests).flat()) request.asked = false;
    requests.forEach(take);
    if (found.length) tellFound(found);
    found.forEach(chooseIfNone);
    redraw();
  });
}
