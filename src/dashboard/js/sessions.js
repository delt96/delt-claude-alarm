import { composerIsEmpty } from './composer.js';
import { $, keyed, setText } from './dom.js';
import { formatTokens } from './format.js';
import { t } from './i18n.js';
import { markRead } from './notifications.js';
import { refresh, register } from './render.js';
import { on } from './socket.js';
import { saveMessages, saveSessionMeta, state } from './state.js';
import { esc } from './text.js';
import { isPhone, showConversation } from './views.js';
import { waitingOf } from './waiting.js';

const FORGET_MS = 60_000;
const CLOSE_MS = 3000;
const DOUBLE_TAP_MS = 400;
// claude-jev-advisor's default minTokens, for sessions whose channel server sends no advisor levels.
const ADVISOR_MIN_TOKENS = 250_000;

const GRIP = '<svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor" aria-hidden="true"><path d="M1 2h2v2H1zM5 2h2v2H5zM1 6h2v2H1zM5 6h2v2H5zM1 10h2v2H1zM5 10h2v2H5z"/></svg>';
export const CROSS = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>';

export const folderName = (session) => session.displayName || session.name;

export function displayName(session) {
  return state.sessionMeta.names[session.id] || folderName(session);
}

// A restarted hub does not know the chosen session for some seconds. Until then this is what was last known of it.
export function chosenSession() {
  const id = state.selectedSession;
  if (state.sessions[id]) state.shownSession = state.sessions[id];
  return state.shownSession?.id === id ? state.shownSession : null;
}

export function agentName(session) {
  return { codex: 'Codex', agy: 'agy' }[session.agentKind] ?? 'Claude';
}

export function tokenLevel(tokens, control) {
  if (typeof control.redFrom === 'number' && tokens >= control.redFrom) return 'red';
  if (control.advice) return 'yellow';
  return tokens >= (typeof control.greenFrom === 'number' ? control.greenFrom : ADVISOR_MIN_TOKENS) ? 'green' : 'plain';
}

// A second tap within 0.4 s is a phone double-tap, not a confirmation.
export function closeStep(armedAt, now) {
  if (armedAt === null || now - armedAt >= CLOSE_MS) return 'arm';
  return now - armedAt < DOUBLE_TAP_MS ? 'wait' : 'close';
}

const redraw = () => refresh('sessions', 'conversation', 'commands', 'composer', 'context', 'workflows', 'notifications');

// Returns false, and changes nothing, when the Routines page keeps an unsaved edit or is only going to ask about it.
function openSession(id) {
  const before = state.selectedSession;
  // Chosen before the conversation is shown: what runs when it comes into view looks at the chosen session.
  state.selectedSession = id;
  if (!showConversation(() => { if (state.sessions[id]) selectSession(id); })) {
    state.selectedSession = before;
    return false;
  }
  state.scrollToEnd = true;
  state.messages[id] ??= [];
  markRead(id);
  redraw();
  // On a phone the focus brings up the keyboard, over the conversation that was just opened.
  if (!isPhone()) $('#msgInput').focus();
  return true;
}

export function selectSession(id) {
  if (!openSession(id)) return;
  state.pendingSelect = null;
  state.opensCreated = false;
}

function isWriting() {
  const { activeElement } = document;
  const inField = activeElement.matches('input, textarea') && (activeElement.value !== '' || state.composing === activeElement);
  // The unsent text of the chosen session is not being written there, and the folder that Create was pressed for is done.
  if (state.view === 'new') return inField && activeElement.value.trim() !== state.creating;
  return inField || !composerIsEmpty() || state.composing !== null;
}

function openPending() {
  const id = state.pendingSelect;
  if (!state.sessions[id]) return;
  state.pendingSelect = null;
  // The rest of what is being written, and its Enter, would go to the new chat, which runs without asking for permission.
  if (state.view === 'chat' || state.view === 'new') {
    if (!isWriting()) openSession(id);
    return;
  }
  // Whoever has gone on to Routines or Settings meanwhile stays there and finds the new chat behind it.
  state.selectedSession = id;
  state.scrollToEnd = true;
  redraw();
}

// The session of a created chat can arrive before or after the answer that names it.
export function openCreated(id) {
  if (!state.opensCreated) return;
  state.pendingSelect = id;
  openPending();
}

// Includes sessions that are away for less than a minute, which keep their place.
const savedOrder = () => [...new Set([...state.sessionMeta.order, ...Object.keys(state.sessions)])];

export const percentLeft = (tokens, compactAt) => Math.max(0, Math.round(((compactAt - tokens) / compactAt) * 100));

function noteOf({ contextTokens, control = {} }) {
  if (tokenLevel(contextTokens, control) === 'red' && control.compactAt > 0) {
    return t('row.left', { n: percentLeft(contextTokens, control.compactAt) });
  }
  return control.advice ? t('row.advice', { command: control.advice }) : '';
}

function detailsHtml(session) {
  const parts = [`<span>${esc(agentName(session))}</span>`];
  const folder = (session.cwd ?? '').replace(/[/\\]+$/, '').replace(/^.*[/\\]/, '');
  if (folder) parts.push(`<span class="row-folder" title="${esc(session.cwd)}">${esc(folder)}</span>`);
  const tokens = formatTokens(session.contextTokens);
  if (tokens) parts.push(`<span>${tokens}</span>`);
  const workflows = state.workflows.filter((w) => w.sessionId === session.id && w.status === 'running');
  if (workflows.length) {
    parts.push(`<span class="row-flows" title="${esc(workflows.map((w) => w.name).join(', '))}">${esc(t('row.workflows', { n: workflows.length }))}</span>`);
  }
  const note = tokens && noteOf(session);
  if (note) parts.push(`<span class="row-note">${esc(note)}</span>`);
  return parts.join(' · ');
}

function closeHtml(armed) {
  const title = esc(t('row.close'));
  return armed
    ? `<button class="row-close armed" type="button" title="${title}">${esc(t('row.closeConfirm'))}</button>`
    : `<button class="row-close" type="button" title="${title}" aria-label="${title}">${CROSS}</button>`;
}

function rowHtml(session) {
  const { id, status, control, closable } = session;
  const name = esc(displayName(session));
  const wait = waitingOf(id);
  const head = state.renaming === id
    ? `<input class="row-rename" type="text" value="${name}" aria-label="${esc(t('row.renameField'))}" autocomplete="off" spellcheck="false">`
    : `<button class="row-name" type="button" title="${esc(t('row.rename'))}">${name}</button>`;
  const side = wait ? `<span class="num" data-wait="${wait.since}"></span>` : esc(t(status === 'idle' && !control?.busy ? 'row.idle' : 'row.working'));
  return `<div class="row${wait ? ' wait' : ''}" data-id="${esc(id)}">
    <span class="row-grip" title="${esc(t('row.drag'))}">${GRIP}</span>
    ${head}
    <span class="row-side"><span class="row-unread num" role="img" hidden></span>${side}</span>
    ${state.renaming === id ? '<span class="row-error" role="alert"></span>' : ''}
    ${wait ? `<span class="row-state">${esc(wait.text)}</span>` : ''}
    <span class="row-sub">${detailsHtml(session)}</span>
    ${closable ? closeHtml(state.closeArmed?.id === id) : ''}
  </div>`;
}

const rowOf = (id) => [...$('#sessionsList').children].find((row) => row.dataset.id === id);

// Written into the row that is there: a click changes both, and a new row would break off a double click.
function markRow(row) {
  const { id } = row.dataset;
  const chosen = id === state.selectedSession;
  row.classList.toggle('sel', chosen);
  const name = row.querySelector('.row-name');
  if (chosen) name?.setAttribute('aria-current', 'true');
  else name?.removeAttribute('aria-current');
  const unread = state.unread[id] || 0;
  const count = row.querySelector('.row-unread');
  count.hidden = !unread;
  setText(count, unread ? String(unread) : '');
  count.setAttribute('aria-label', t('row.unread', { n: unread }));
}

function drawSessions() {
  if (!state.sessions[state.renaming]) state.renaming = null;
  if (state.dragging !== null && !state.sessions[state.dragging]) {
    // The row that is dragged leaves the page, and no dragend comes from it.
    state.dragging = null;
    showDrop(null);
  }
  const sessions = savedOrder().map((id) => state.sessions[id]).filter(Boolean);
  $('#sessionsEmpty').hidden = !state.sessionsKnown || sessions.length > 0;

  const list = $('#sessionsList');
  const held = list.contains(document.activeElement) ? document.activeElement : null;
  const heldId = held?.closest('.row').dataset.id;
  keyed(list, sessions, {
    key: (session) => session.id,
    html: rowHtml,
    busy: (row) => row.dataset.id === state.dragging || (row.dataset.id === state.renaming && row.querySelector('.row-rename') !== null),
  });
  [...list.children].forEach(markRow);
  if (held && !held.isConnected) {
    rowOf(heldId)?.querySelector(held.matches('.row-close') ? '.row-close' : '.row-name')?.focus({ preventScroll: true });
  }
}

export const normName = (name) => String(name).normalize('NFC').trim().toLowerCase();

function nameProblem(name, id) {
  if (/[[\]@]/.test(name)) return 'row.badName';
  const taken = Object.values(state.sessions).some((other) => other.id !== id
    && [displayName(other), folderName(other)].some((used) => normName(used) === normName(name)));
  return taken ? 'row.takenName' : null;
}

// Returns the key of the text that says why the name can't be used, or null once it is saved.
export function saveName(id, text) {
  const name = text.trim();
  const session = state.sessions[id];
  const own = !name || (session !== undefined && name === folderName(session));
  const problem = own ? null : nameProblem(name, id);
  if (problem) return problem;
  if (own) delete state.sessionMeta.names[id];
  else state.sessionMeta.names[id] = name;
  saveSessionMeta();
  return null;
}

function startRename(id) {
  state.renaming = id;
  refresh('sessions');
  const input = $('.row-rename');
  input.focus();
  input.select();
}

function endRename(input, { save, leaving = false }) {
  const id = state.renaming;
  // Taking the field off the page also makes it lose the focus.
  if (id === null || rowOf(id)?.contains(input) !== true) return;
  const problem = save ? saveName(id, input.value) : null;
  if (problem && !leaving) {
    input.setAttribute('aria-invalid', 'true');
    setText($('.row-error'), t(problem));
    return;
  }
  state.renaming = null;
  redraw();
}

function initRename(list) {
  list.addEventListener('dblclick', ({ target }) => {
    if (target.closest('.row-name')) startRename(target.closest('.row').dataset.id);
  });
  list.addEventListener('keydown', (event) => {
    if (!event.target.matches('.row-rename') || event.isComposing) return;
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    endRename(event.target, { save: event.key === 'Enter' });
  });
  list.addEventListener('input', ({ target }) => {
    target.removeAttribute('aria-invalid');
    setText($('.row-error'), '');
  });
  list.addEventListener('focusout', ({ target }) => {
    if (target.matches('.row-rename')) endRename(target, { save: true, leaving: true });
  });
}

function moveSession(id, target, side) {
  const order = savedOrder().filter((other) => other !== id);
  order.splice(order.indexOf(target) + (side === 'after' ? 1 : 0), 0, id);
  state.sessionMeta.order = order;
  saveSessionMeta();
}

function showDrop(over, side) {
  for (const row of $('#sessionsList').children) {
    row.classList.toggle('drop-before', row === over && side === 'before');
    row.classList.toggle('drop-after', row === over && side === 'after');
  }
}

function initDrag(list) {
  // Firefox tells of a drag over a text node.
  const rowAt = ({ target }) => (target.closest ? target : target.parentElement)?.closest('.row');
  const sideAt = (row, y) => {
    const { top, height } = row.getBoundingClientRect();
    return y - top > height / 2 ? 'after' : 'before';
  };
  const press = (event) => {
    if (event.target.closest('.row-grip')) rowAt(event).setAttribute('draggable', 'true');
  };
  const end = () => {
    showDrop(null);
    for (const row of list.children) {
      row.classList.remove('dragging');
      row.removeAttribute('draggable');
    }
    state.dragging = null;
    refresh('sessions');
  };

  list.addEventListener('mousedown', press);
  list.addEventListener('touchstart', press, { passive: true });
  list.addEventListener('mouseup', (event) => rowAt(event)?.removeAttribute('draggable'));
  list.addEventListener('dragstart', (event) => {
    const row = rowAt(event);
    if (row?.getAttribute('draggable') !== 'true') return;
    state.dragging = row.dataset.id;
    row.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', row.dataset.id);
  });
  list.addEventListener('dragover', (event) => {
    const row = rowAt(event);
    if (!state.dragging || !row) return;
    if (row.dataset.id === state.dragging) return showDrop(null);
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    showDrop(row, sideAt(row, event.clientY));
  });
  list.addEventListener('drop', (event) => {
    const row = rowAt(event);
    if (!state.dragging || !row) return;
    event.preventDefault();
    if (row.dataset.id !== state.dragging) moveSession(state.dragging, row.dataset.id, sideAt(row, event.clientY));
    end();
  });
  list.addEventListener('dragend', end);
}

function pressClose(id) {
  const now = Date.now();
  const step = closeStep(state.closeArmed?.id === id ? state.closeArmed.at : null, now);
  if (step === 'wait') return;
  if (step === 'arm') {
    const armed = { id, at: now };
    state.closeArmed = armed;
    setTimeout(() => {
      if (state.closeArmed !== armed) return;
      state.closeArmed = null;
      refresh('sessions');
    }, CLOSE_MS);
  } else {
    state.closeArmed = null;
    fetch('/api/codex/threads/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: id }),
    }).catch(() => {});
  }
  refresh('sessions');
}

function forget(id) {
  delete state.sessionMeta.names[id];
  state.sessionMeta.order = state.sessionMeta.order.filter((other) => other !== id);
  saveSessionMeta();
  delete state.messages[id];
  delete state.unread[id];
  saveMessages();
  if (state.selectedSession !== id) return;
  state.selectedSession = null;
  redraw();
}

function stay(id) {
  clearTimeout(state.forgetTimers[id]);
  delete state.forgetTimers[id];
}

// A restarted hub knows no session until each has connected again, some seconds after this page.
// Without a hub nobody knows who is gone: its next list starts the minute anew.
function forgetLater(id) {
  stay(id);
  state.forgetTimers[id] = setTimeout(() => {
    delete state.forgetTimers[id];
    if (state.connected) forget(id);
  }, FORGET_MS);
}

function takeList({ sessions }) {
  state.sessions = Object.fromEntries(sessions.map((session) => [session.id, session]));
  state.sessionsKnown = true;
  const { names, order } = state.sessionMeta;
  for (const id of new Set([...Object.keys(names), ...order, ...Object.keys(state.messages), ...Object.keys(state.sessions)])) {
    if (state.sessions[id]) stay(id);
    else forgetLater(id);
  }
  redraw();
  openPending();
}

function takeSession({ session }) {
  state.sessions[session.id] = session;
  state.messages[session.id] ??= [];
  stay(session.id);
  redraw();
  openPending();
}

function dropSession({ sessionId }) {
  delete state.controlPending[sessionId];
  delete state.sessions[sessionId];
  if (state.selectedSession === sessionId) state.selectedSession = null;
  forgetLater(sessionId);
  redraw();
}

export function initSessions() {
  const list = $('#sessionsList');
  register('sessions', drawSessions);
  list.addEventListener('click', ({ target }) => {
    const row = target.closest('.row');
    if (!row || target.closest('.row-grip, .row-rename')) return;
    if (target.closest('.row-close')) pressClose(row.dataset.id);
    else selectSession(row.dataset.id);
  });
  initRename(list);
  initDrag(list);

  on('sessions_list', takeList);
  on('session_connected', takeSession);
  on('session_updated', takeSession);
  on('session_disconnected', dropSession);
}
