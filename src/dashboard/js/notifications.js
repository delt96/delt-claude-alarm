import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { answerPermission, findPermission } from './permissions.js';
import { guardClicks, keepFocus, restClicks } from './presses.js';
import { refresh, register } from './render.js';
import { displayName, selectSession } from './sessions.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc, stripMarkdown } from './text.js';
import { railVisible } from './views.js';

const SHOWN = 50;
const FLASH_MS = 500;
const FLASHES_FOR_MS = 30_000;

const CROSS = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>';

// The texts stay in the language they came in.
export function notify(note) {
  state.notifications.unshift({ id: ++state.lastNotification, ...note });
  state.unseenNotifications++;
  refresh('notifications', 'unseen');
}

export function flashTitle(text) {
  // While it flashes, document.title may hold the flashing text: only a flash that starts anew reads the real title.
  if (state.flash) {
    state.flash.text = text;
    return;
  }
  const title = document.title;
  const flash = { text };
  let on = false;
  const blink = setInterval(() => {
    on = !on;
    document.title = on ? `** ${flash.text} **` : title;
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

function outcomeOf({ resolved, behavior, outcome, sent }) {
  if (!resolved) return sent === null ? null : 'perm.sentShort';
  if (behavior) return behavior === 'allow' ? 'perm.allowed' : 'perm.denied';
  return outcome === 'expired' ? 'perm.expired' : 'perm.resolved';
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
  const count = state.notifications.length;
  keepFocus($('#notes'), () => {
    keyed(list, state.notifications.slice(0, SHOWN), { key: ({ id }) => id, html: noteHtml });
    $('#notesClear').hidden = !count;
    $('#notesEmpty').hidden = count > 0;
  });
  if (before.length !== list.children.length || before.some((note, at) => note !== list.children[at])) restClicks('notes');
}

// What comes while the column is in sight is seen at once.
function drawUnseen() {
  if (railVisible()) state.unseenNotifications = 0;
  const count = state.unseenNotifications;
  $('#notesCount').hidden = !count;
  setText($('#notesCount'), count ? String(count) : '');
}

function press(target) {
  const act = target.closest('[data-act]')?.dataset.act;
  if (act === 'clear') {
    state.notifications = [];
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
  register('notifications', drawNotes);
  register('unseen', drawUnseen);
  guardClicks('notes', $('#notes'), press);
  // What stands above the notifications grows and shrinks, and opening the column brings them under a second tap.
  const moved = new ResizeObserver(() => restClicks('notes'));
  for (const el of [$('#railBody'), $('#context'), $('#workflows'), $('#notesList')]) moved.observe(el);

  on('notification', ({ sessionId, title, message, level, timestamp }) => {
    notify({ sessionId, title, message, level: level ?? 'info', time: timestamp });
  });
  on('reply_from_session', ({ sessionId, content, timestamp }) => {
    notify({ sessionId, title: t('note.reply'), message: content.slice(0, 100), level: 'info', time: timestamp });
  });
}
