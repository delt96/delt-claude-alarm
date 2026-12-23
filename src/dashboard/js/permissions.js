import { showAnswerNotSent } from './composer.js';
import { readingHtml } from './conversation.js';
import { t } from './i18n.js';
import { refresh } from './render.js';
import { on, send } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';
import { conversationVisible } from './views.js';

export function openPermissions(sessionId) {
  return (state.permissionRequests[sessionId] ?? []).filter((r) => !r.resolved).sort((a, b) => a.timestamp - b.timestamp);
}

const isNotify = (toolName) => toolName === 'notify' || toolName.endsWith('__notify');

export function formatToolName(toolName, inputPreview) {
  if (isNotify(toolName)) {
    try {
      const { title } = JSON.parse(inputPreview);
      if (title) return title;
    } catch {
      // The preview of a long input is cut off, which is no JSON any more.
      const title = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(inputPreview);
      if (title) return title[1];
    }
  }
  const mcp = /__([^_]+)$/.exec(toolName);
  return mcp ? mcp[1].charAt(0).toUpperCase() + mcp[1].slice(1) : toolName;
}

function changeText({ file_path, old_string, new_string, content }) {
  if (new_string) return `${file_path}\n+ ${new_string}`;
  if (content) return `${file_path}\n${content}`;
  return old_string ? `${file_path}\n- ${old_string}` : file_path;
}

function cutText(raw) {
  const field = (name) => new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"?`).exec(raw)?.[1];
  const command = field('command');
  if (command) return `$ ${command}`;
  const file_path = field('file_path');
  if (file_path) return changeText({ file_path, old_string: field('old_string'), new_string: field('new_string'), content: field('content') });
  return field('pattern') || field('content') || raw;
}

function inputText(toolName, input, raw) {
  switch (toolName) {
    case 'Command':
    case 'Bash':
      return input.command ? `$ ${input.command}` : raw;
    case 'Write':
    case 'Edit':
      return input.file_path ? changeText(input) : raw;
    case 'Read':
      return input.file_path || raw;
    case 'Glob':
      return input.pattern || raw;
    case 'Grep':
      return (input.pattern || '') + (input.path ? `  in ${input.path}` : '');
  }
  if (input.content && typeof input.content === 'string') return input.content;
  const entries = Object.entries(input);
  if (entries.length > 3) return JSON.stringify(input, null, 1);
  return entries.map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('\n');
}

// Whoever approves has to see the exact characters that will run, so only what a notification says is markdown.
export function previewOf(toolName, raw) {
  if (!raw) return { text: '', prose: false };
  let input = null;
  try { input = JSON.parse(raw); } catch {}
  if (isNotify(toolName)) {
    const said = input ? input.message || input.content : /"message"\s*:\s*"((?:[^"\\]|\\.)*)"?/.exec(raw)?.[1];
    if (typeof said === 'string' && said) return { text: said, prose: true };
  }
  return { text: input && typeof input === 'object' ? inputText(toolName, input, raw) : cutText(raw), prose: false };
}

export function permissionHtml(sessionId, { requestId, toolName, description, inputPreview, choices, sent }) {
  const { text, prose } = previewOf(toolName, inputPreview);
  const button = (look, act, label, more = '') => `<button class="btn ${look}" type="button" data-act="${esc(act)}" data-session-id="${esc(sessionId)}" data-req-id="${esc(requestId)}"${more}>${label}</button>`;
  const key = (name) => ` <span class="key num" hidden>(${name})</span>`;
  const acts = () => {
    if (!choices) {
      return button('perm-allow', 'allow', esc(t('perm.allow')) + key('Enter'))
        + button('perm-deny bad', 'deny', esc(t('perm.deny')) + key('Esc'))
        + button('perm-answered bare', 'dismiss request', esc(t('perm.answered')), ` title="${esc(t('perm.answeredTip'))}"`);
    }
    if (sent !== null) return `<span class="muted">${esc(t('perm.sent', { choice: choices.find((c) => c.id === sent)?.label ?? sent }))}</span>`;
    return choices.map(({ id, label }) => button('perm-choice', `choice ${id}`, esc(label), ` data-choice-id="${esc(id)}"`)).join('');
  };
  return (choices && description ? `<p>${esc(description)}</p>` : '')
    + (text ? (prose ? `<div class="ask-view">${readingHtml(text)}</div>` : `<pre class="ask-view"><code>${esc(text)}</code></pre>`) : '')
    + `<div class="acts">${acts()}</div>`;
}

const find = ({ sessionId, requestId }) => state.permissionRequests[sessionId]?.find((r) => r.requestId === requestId);

// The hub may send a request again that looked answered here: the answer never arrived, so it waits once more.
function take({ sessionId, requestId, toolName, description, inputPreview, timestamp, choices }) {
  const request = {
    requestId, toolName, description, inputPreview, timestamp, choices: choices ?? null,
    resolved: false, behavior: null, sent: null, outcome: null,
  };
  const known = find({ sessionId, requestId });
  if (known) Object.assign(known, request);
  else (state.permissionRequests[sessionId] ??= []).push(request);
}

function settle(message, result) {
  const request = find(message);
  if (request) Object.assign(request, { resolved: true, behavior: null, outcome: null, ...result });
}

const redraw = () => refresh('sessions', 'dock');

function answer(message, taken) {
  if (!send(message)) return showAnswerNotSent();
  taken(message);
  redraw();
}

export function answerPermission(sessionId, requestId, behavior) {
  answer({ type: 'permission_response', sessionId, requestId, behavior }, (message) => settle(message, { behavior }));
}

export function choosePermission(sessionId, requestId, choiceId) {
  answer({ type: 'permission_response', sessionId, requestId, choiceId }, (message) => { find(message).sent = choiceId; });
}

export function dismissPermission(sessionId, requestId) {
  answer({ type: 'permission_dismiss', sessionId, requestId }, (message) => settle(message, { outcome: 'dismissed' }));
}

const summary = ({ toolName, description }) => `${toolName}: ${description}`;

function tell(notice) {
  state.notifications.unshift({ level: 'warning', ...notice });
  refresh('notifications');
}

function tellFound(requests) {
  const told = requests.slice(0, 3).map(summary);
  if (requests.length > 3) told.push(t('perm.more', { n: requests.length - 3 }));
  tell({ sessionId: requests[0].sessionId, title: t('perm.restored', { n: requests.length }), message: told.join(' · '), time: Date.now() });
}

// Nobody has pressed anything, so the view and the focus stay where they are.
function chooseIfNone({ sessionId }) {
  if (state.selectedSession !== null || !state.sessions[sessionId]) return;
  state.selectedSession = sessionId;
  state.scrollToEnd = true;
  if (conversationVisible()) state.unread[sessionId] = 0;
  refresh('conversation', 'commands', 'composer');
}

export function initPermissions() {
  on('permission_request', (message) => {
    take(message);
    if (!message.restored) {
      tell({ sessionId: message.sessionId, title: t('perm.notice'), message: summary(message), time: message.timestamp, permRequestId: message.requestId });
    }
    chooseIfNone(message);
    redraw();
  });
  on('permission_response', (message) => {
    settle(message, { behavior: message.behavior });
    redraw();
  });
  on('permission_resolved', (message) => {
    settle(message, { outcome: message.state });
    redraw();
  });
  on('permission_pending', ({ requests }) => {
    const found = requests.filter((request) => !find(request));
    for (const sessionId of Object.keys(state.permissionRequests)) {
      for (const { requestId } of openPermissions(sessionId)) settle({ sessionId, requestId }, { outcome: 'expired' });
    }
    requests.forEach(take);
    if (found.length) tellFound(found);
    found.forEach(chooseIfNone);
    redraw();
  });
}
