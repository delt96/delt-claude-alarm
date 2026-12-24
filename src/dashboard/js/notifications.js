import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { answerPermission, findPermission, sawExpiry } from './permissions.js';
import { guardClicks, keepFocus, restClicks } from './presses.js';
import { refresh, register } from './render.js';
import { CROSS, displayName, selectSession } from './sessions.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc, stripMarkdown } from './text.js';
import { conversationVisible, railVisible } from './views.js';

const SHOWN = 50;
const FLASH_MS = 500;
const FLASHES_FOR_MS = 30_000;

// The texts stay in the language they came in.
// inChat: the conversation of the session tells the same, so nobody who has it in sight needs the notification.
// isOver is given with what asks for an answer, and tells that it needs none any more. Such a one is only left out, while
// it is over or its conversation is in sight: the person can go away without an answer, and a request can come back.
export function notify({ inChat = false, isOver, ...note }) {
  if (inChat && !isOver && isInSight(note)) return;
  state.notifications.unshift({ id: ++state.lastNotification, seen: false, inChat, isOver, ...note });
  refresh('notifications');
}

// For a session whose conversation has come into sight. What only a notification tells stays until it was on the screen.
export function markRead(sessionId) {
  state.unread[sessionId] = 0;
  state.notifications = state.notifications.filter((note) => note.isOver || note.sessionId !== sessionId || !(note.inChat || note.seen));
  refresh('sessions', 'notifications');
}

const isInSight = ({ sessionId }) => sessionId === state.selectedSession && conversationVisible();
const current = () => state.notifications.filter((note) => !note.isOver || !(note.isOver() || isInSight(note)));
const shown = () => current().slice(0, SHOWN);

export function flashTitle(text) {
  // While it flashes, document.title may hold the flashing text: only a flash that starts anew reads the real title.
  if (state.flash) {
    state.flash.text = text;
    return;
  }
  const title = document.title;
  const flash = { text };
  let lit = false;
  const blink = setInterval(() => {
    lit = !lit;
    document.title = lit ? `** ${flash.text} **` : title;
  }, FLASH_MS);
  const stop = () => {
    clearInterval(blink);
    clearTimeout(end);
    removeEventListener('focus', stop);
    document.title = title;
    state.flash = null;
  };
  const end = setTimeout(stop, FLASHES_FOR_MS);
  addEventListener('focus', stop);
  state.flash = flash;
}

function outcomeOf({ resolved, sent }) {
  if (resolved) return 'perm.expired';
  return sent === null ? null : 'perm.sentShort';
}

function requestHtml(request) {
  const outcome = outcomeOf(request);
  if (outcome) return `<p class="note-outcome">${esc(t(outcome))}</p>`;
  // The choices of Codex are only in the conversation.
  if (request.choices) return '';
  const off = state.connected ? '' : ' aria-disabled="true"';
  return `<div class="note-acts"><button class="btn note-perm-allow" type="button" data-act="allow"${off}>${esc(t('perm.allow'))}</button>`
    + `<button class="btn bad note-perm-deny" type="button" data-act="deny"${off}>${esc(t('perm.deny'))}</button></div>`;
}

function noteHtml({ id, sessionId, title, message, level, time, permRequestId }) {
  const session = state.sessions[sessionId];
  const name = session ? displayName(session) : sessionId.slice(0, 8);
  const request = permRequestId && findPermission({ sessionId, requestId: permRequestId });
  const dismiss = esc(t('note.dismiss'));
  return `<li class="note${session ? ' opens' : ''}" data-key="${id}" data-level="${esc(level)}">
    <p class="note-top">${session ? `<button class="note-title" type="button" data-act="open">${esc(title)}</button>` : `<b class="note-title">${esc(title)}</b>`}
      <time class="num" data-ago="${esc(time)}"></time>
      <button class="note-dismiss" type="button" data-act="dismiss" title="${dismiss}" aria-label="${dismiss}">${CROSS}</button></p>
    <p class="note-text">${esc(name)}: ${esc(permRequestId ? message : stripMarkdown(message))}</p>
    ${request ? requestHtml(request) : ''}
  </li>`;
}

function drawNotes() {
  const list = $('#notesList');
  const before = [...list.children];
  const items = shown();
  keepFocus($('#notes'), () => {
    keyed(list, items, { key: ({ id }) => id, html: noteHtml });
    $('#notesClear').hidden = !items.length;
    $('#notesEmpty').hidden = items.length > 0;
  });
  if (before.length !== list.children.length || before.some((note, at) => note !== list.children[at])) restClicks('notes');
}

// What comes while the column is in sight is seen at once, and what asks for an answer also in its conversation.
function drawUnseen() {
  for (const note of state.notifications) {
    if (!note.isOver || !isInSight(note)) continue;
    note.seen = true;
    if (note.permRequestId) sawExpiry({ sessionId: note.sessionId, requestId: note.permRequestId });
  }
  const notes = current();
  if (railVisible()) for (const note of notes) note.seen = true;
  const count = notes.filter(({ seen }) => !seen).length;
  $('#notesCount').hidden = !count;
  setText($('#notesCount'), count ? String(count) : '');
}

function press(target) {
  const act = target.closest('[data-act]')?.dataset.act;
  if (act === 'clear') {
    const cleared = new Set(shown());
    state.notifications = state.notifications.filter((note) => !cleared.has(note));
    refresh('notifications');
    return;
  }
  const key = target.closest('.note')?.dataset.key;
  const note = state.notifications.find(({ id }) => String(id) === key);
  if (!note) return;
  const { sessionId, permRequestId } = note;
  if (act === 'dismiss') {
    state.notifications = state.notifications.filter((other) => other !== note);
    refresh('notifications');
  } else if (act === 'allow' || act === 'deny') answerPermission(sessionId, permRequestId, act);
  else if (state.sessions[sessionId]) selectSession(sessionId);
}

export function initNotifications() {
  register('notifications', () => {
    drawNotes();
    drawUnseen();
  });
  // Whoever clears the list presses × again and again, each time right after a notification has gone.
  guardClicks('notes', $('#notes'), press, '[data-act="dismiss"], [data-act="clear"]');
  // What stands above the notifications grows and shrinks, and opening the column brings them under a second tap.
  const moved = new ResizeObserver(() => restClicks('notes'));
  for (const el of [$('#railBody'), $('#context'), $('#workflows'), $('#notesList')]) moved.observe(el);

  on('notification', ({ sessionId, title, message, level, timestamp }) => {
    notify({ sessionId, title, message, level: level ?? 'info', time: timestamp });
  });
  on('reply_from_session', ({ sessionId, content, timestamp }) => {
    notify({ sessionId, title: t('note.reply'), message: content.slice(0, 100), level: 'info', time: timestamp, inChat: true });
  });
}
