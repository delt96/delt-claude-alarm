import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { isRunRow, runRow } from './list.js';
import { answerPermission, findPermission, isReplaced, sawExpiry } from './permissions.js';
import { guardClicks, keepFocus, restClicks } from './presses.js';
import { refresh, register } from './render.js';
import { selectRun } from './runs.js';
import { CROSS, displayName, selectSession } from './sessions.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc, stripMarkdown } from './text.js';
import { conversationVisible, railVisible, runVisible } from './views.js';

const SHOWN = 50;
const OVER_KEPT = 50;
const FLASH_MS = 500;
const FLASHES_FOR_MS = 30_000;

// The texts stay in the language they came in.
// inChat: the conversation of the session tells the same, so nobody who has it in sight needs the notification.
// isOver is given with what asks for an answer, and tells that it needs none any more. Such a one is only left out, while
// it is over or its conversation is in sight: the person can go away without an answer, and a request can come back.
export function notify({ inChat = false, isOver, ...note }) {
  if (inChat && !isOver && isInSight(note)) return;
  state.notifications.unshift({ id: ++state.lastNotification, seen: false, inChat, isOver, ...note });
  dropOldOver();
  refresh('notifications');
}

// One that is over can come back, but not once this many newer ones are over too.
function dropOldOver() {
  let over = 0;
  state.notifications = state.notifications.filter((note) => !note.isOver?.() || ++over <= OVER_KEPT);
}

// What only a notification tells stays until it was on the screen.
function dropRead(isAbout) {
  state.notifications = state.notifications.filter((note) => note.isOver || !isAbout(note) || !(note.inChat || note.seen));
}

// For a session, and below for a run, whose conversation has come into sight
export function markRead(sessionId) {
  state.unread[sessionId] = 0;
  dropRead((note) => note.sessionId === sessionId);
  refresh('sessions', 'notifications');
}

export function markRunRead(runId) {
  delete state.unread[runRow(runId)];
  dropRead((note) => note.runId === runId);
  refresh('sessions', 'notifications');
}

export function dropRunNotes() {
  state.notifications = state.notifications.filter(({ runId }) => runId === undefined);
  for (const id of Object.keys(state.unread)) if (isRunRow(id)) delete state.unread[id];
  if (state.flash?.ofRun) state.flash.stop();
  refresh('notifications');
}

const isInSight = ({ sessionId, runId }) => (runId === undefined ? sessionId === state.selectedSession && conversationVisible() : runVisible(runId));
const current = () => state.notifications.filter((note) => !note.isOver || !(note.isOver() || isInSight(note)));
const shown = () => current().slice(0, SHOWN);

export function flashTitle(text, ofRun = false) {
  // While it flashes, document.title may hold the flashing text: only a flash that starts anew reads the real title.
  if (state.flash) {
    Object.assign(state.flash, { text, ofRun });
    return;
  }
  const title = document.title;
  const flash = { text, ofRun };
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
  flash.stop = stop;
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

function aboutHtml({ sessionId, runId, message, reached, source, repos, permRequestId }) {
  if (runId !== undefined) return `<p class="note-text note-run">${esc(message)}</p> ${reached ? `<p class="note-text">${esc(reached)}</p> ` : ''}<p class="note-text"${repos ? ` title="${esc(repos)}"` : ''}>${esc(source)}</p>`;
  const session = state.sessions[sessionId];
  const name = session ? displayName(session) : sessionId.slice(0, 8);
  return `<p class="note-text">${esc(name)}: ${esc(permRequestId ? message : stripMarkdown(message))}</p>`;
}

function noteHtml(note) {
  const { id, sessionId, runId, title, level, time, permRequestId, permAskId } = note;
  const opens = (runId === undefined ? state.sessions[sessionId] : state.runs[runId]) !== undefined;
  const asked = { sessionId, requestId: permRequestId, askId: permAskId };
  const request = permRequestId && !isReplaced(asked) && findPermission(asked);
  const dismiss = esc(t('note.dismiss'));
  return `<li class="note${opens ? ' opens' : ''}" data-key="${id}" data-level="${esc(level)}">
    <p class="note-top">${opens ? `<button class="note-title" type="button" data-act="open">${esc(title)}</button>` : `<b class="note-title">${esc(title)}</b>`}
      <time class="num" data-ago="${esc(time)}"></time>
      <button class="note-dismiss" type="button" data-act="dismiss" title="${dismiss}" aria-label="${dismiss}">${CROSS}</button></p>
    ${aboutHtml(note)}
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
function markSeen() {
  for (const note of state.notifications) {
    if (!note.isOver || !isInSight(note)) continue;
    note.seen = true;
    if (note.permRequestId) sawExpiry({ sessionId: note.sessionId, requestId: note.permRequestId });
  }
  if (railVisible()) for (const note of current()) note.seen = true;
}

function drawCount() {
  const count = current().filter(({ seen }) => !seen).length;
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
  const { sessionId, runId, permRequestId, permAskId } = note;
  if (act === 'dismiss') {
    state.notifications = state.notifications.filter((other) => other !== note);
    refresh('notifications');
  } else if (act === 'allow' || act === 'deny') answerPermission({ sessionId, requestId: permRequestId, askId: permAskId }, act);
  else if (state.runs[runId]) selectRun(runId);
  else if (state.sessions[sessionId]) selectSession(sessionId);
}

export function initNotifications() {
  register('notifications', () => {
    drawNotes();
    markSeen();
    drawCount();
  });
  // Whoever clears the list presses × again and again, each time right after a notification has gone.
  guardClicks('notes', $('#notes'), press, '[data-act="dismiss"], [data-act="clear"]');
  // What stands above the notifications grows and shrinks, and opening the column brings them under a second tap.
  const moved = new ResizeObserver(() => restClicks('notes'));
  for (const el of [$('#railBody'), $('#stepForm'), $('#context'), $('#workflows'), $('#notesList')]) moved.observe(el);

  on('notification', ({ sessionId, title, message, level, timestamp }) => {
    notify({ sessionId, title, message, level: level ?? 'info', time: timestamp });
  });
  on('reply_from_session', ({ sessionId, content, timestamp }) => {
    notify({ sessionId, title: t('note.reply'), message: content.slice(0, 100), level: 'info', time: timestamp, inChat: true });
  });
}
