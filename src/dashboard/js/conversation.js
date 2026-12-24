import { $, keyed, setText } from './dom.js';
import { messageTime } from './format.js';
import { t } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { markRead } from './notifications.js';
import { isOpen, questionHtml } from './questions.js';
import { refresh, register } from './render.js';
import { agentName, chosenSession, displayName, saveName } from './sessions.js';
import { on } from './socket.js';
import { saveMessages, state } from './state.js';
import { esc } from './text.js';
import { conversationVisible, onView } from './views.js';

const FOLLOW_PX = 150;
const BUTTON_PX = 100;

export function addMessage(sessionId, message) {
  const chosen = state.selectedSession === sessionId;
  // Judged before the message is drawn: a tall one alone is more than the distance that counts as the bottom.
  if (chosen) notePlace($('#stream'));
  (state.messages[sessionId] ??= []).push(message);
  saveMessages();
  const answer = message.from === 'session';
  state.waitingReply[sessionId] = !answer;
  if (answer) state.unread[sessionId] = chosen && conversationVisible() ? 0 : (state.unread[sessionId] || 0) + 1;
  refresh('sessions', 'conversation');
  if (chosen) settleMessagesScroll($('#stream'));
}

const below = (stream) => stream.scrollHeight - stream.scrollTop - stream.clientHeight;

export function offerBottom(stream) {
  stream.parentElement.querySelector('.to-bottom').hidden = below(stream) <= BUTTON_PX;
}

// A hidden scroller has no size: what was true when it was last seen holds until it is back.
export function notePlace(stream) {
  if (stream.clientHeight) state.scrollPinned = below(stream) < FOLLOW_PX;
}

// One place is kept for all conversations, of sessions and of runs, so after a switch the old position means nothing:
// scrollToEnd leads to the end from anywhere. Both it and scrollPinned wait while the conversation is hidden.
export function settleMessagesScroll(stream) {
  if (!stream.clientHeight) return;
  if (state.scrollToEnd || state.scrollPinned) {
    stream.scrollTop = stream.scrollHeight;
    state.scrollPinned = true;
    state.scrollToEnd = false;
  }
  offerBottom(stream);
}

function mineHtml({ content, imageData, imageName }) {
  const name = imageName ?? '';
  const image = imageData ? `<img src="${esc(imageData)}" alt="${esc(name)}">`
    : name ? `<span class="noimage">${esc(t('chat.image', { name: name.replace(/^\[image\] /, '') }))}</span>` : '';
  return `<span class="sr">${esc(t('chat.you'))}</span><div class="me">${esc(content)}${image}</div>`;
}

export function readingHtml(text) {
  // Framed here so that a wide table scrolls by itself: the Flow page uses the same renderer and scrolls its tables in its own way.
  const html = renderMarkdown(text).replaceAll('<table>', '<div class="tbl"><table>').replaceAll('</table>', '</table></div>');
  return `<div class="md">${html}</div>`;
}

function theirsHtml(message, session) {
  const said = message.kind === 'question' ? questionHtml(session.id, message) : readingHtml(message.content);
  return `<div><div class="who"><b>${esc(displayName(session))}</b><span>${esc(agentName(session))}</span></div>${said}</div>`;
}

// Kept because every update of a session draws the conversation again, and an image is megabytes of text.
const drawn = new WeakMap();  // message -> { about, markup }

function entryHtml(message, session) {
  const about = [displayName(session), agentName(session), state.language, message.state].join('\n');
  const before = drawn.get(message);
  if (before?.about === about) return before.markup;
  const body = message.from === 'session' ? theirsHtml(message, session) : mineHtml(message);
  const markup = `<div class="ent"><time class="num" data-at="${esc(message.time)}"></time>${body}</div>`;
  drawn.set(message, { about, markup });
  return markup;
}

function drawMessages(session) {
  const items = [];  // [key, makes its html]
  const note = (text) => items.push([text, () => `<p class="muted">${esc(t(text))}</p>`]);
  if (!session) note('chat.pick');
  else {
    (state.messages[session.id] ?? []).forEach((message, at) => {
      if (!isOpen(message)) items.push([`${session.id}:${at}`, () => entryHtml(message, session)]);
    });
    if (state.waitingReply[session.id]) {
      items.push(['replying', () => `<div class="ent"><time></time><div class="dots" role="img" aria-label="${esc(t('chat.replying'))}"><i></i><i></i><i></i></div></div>`]);
    }
    if (!items.length) note('chat.empty');
  }
  keyed($('#messagesList'), items, { key: ([key]) => key, html: ([, html]) => html() });
}

function drawHead(session) {
  if (state.renamingTitle !== state.selectedSession) state.renamingTitle = null;
  const renaming = state.renamingTitle !== null;
  const title = $('#chatTitle');
  setText(title, session ? displayName(session) : '');
  title.hidden = !session || renaming;
  $('#titleEdit').hidden = !renaming;
  const since = session ? messageTime(session.connectedAt, Date.now()).text : '';
  const parts = session ? [agentName(session), session.cwd, since && t('chat.connectedAt', { time: since })] : [];
  setText($('#chatSub'), parts.filter(Boolean).join(' · '));
}

function drawConversation() {
  const session = chosenSession();
  drawHead(session);
  drawMessages(session);
  // It takes its height from the messages, so it comes before the place in them is settled.
  refresh('dock');
  if (state.scrollToEnd) settleMessagesScroll($('#stream'));
  else offerBottom($('#stream'));
}

function titleProblem(text) {
  const input = $('#titleInput');
  if (text) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
  setText($('#titleError'), text);
}

function startTitle() {
  state.renamingTitle = state.selectedSession;
  titleProblem('');
  refresh('conversation');
  const input = $('#titleInput');
  input.value = $('#chatTitle').textContent;
  input.focus();
  input.select();
}

function endTitle({ save, leaving = false }) {
  const id = state.renamingTitle;
  // Hiding the field also makes it lose the focus.
  if (id === null) return;
  const problem = save ? saveName(id, $('#titleInput').value) : null;
  if (problem && !leaving) return titleProblem(t(problem));
  state.renamingTitle = null;
  refresh('sessions', 'conversation', 'composer', 'workflows', 'notifications');
}

function initTitle() {
  const input = $('#titleInput');
  $('#chatTitle').addEventListener('dblclick', startTitle);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
    event.preventDefault();
    endTitle({ save: event.key === 'Enter' });
  });
  input.addEventListener('input', () => titleProblem(''));
  input.addEventListener('blur', () => endTitle({ save: true, leaving: true }));
}

// fit: what depends on the size of the scroller and has to be done before its place is settled
export function initScroller(stream, fit = () => {}) {
  stream.addEventListener('scroll', () => {
    notePlace(stream);
    offerBottom(stream);
  });
  // An image has no height until it is read. The event does not bubble.
  stream.addEventListener('load', () => {
    if (state.scrollPinned) stream.scrollTop = stream.scrollHeight;
  }, true);
  // The line about a lost connection, the message box and a narrower window take their space from it without a scroll event.
  new ResizeObserver(() => {
    fit();
    settleMessagesScroll(stream);
  }).observe(stream);
  stream.parentElement.querySelector('.to-bottom').addEventListener('click', () => stream.scrollTo({ top: stream.scrollHeight, behavior: 'smooth' }));
}

export function initConversation() {
  const stream = $('#stream');
  register('conversation', drawConversation);
  initTitle();
  initScroller(stream);
  onView('chat', () => {
    if (state.selectedSession !== null) markRead(state.selectedSession);
    settleMessagesScroll(stream);
  });
  on('reply_from_session', ({ sessionId, content, timestamp }) => addMessage(sessionId, { from: 'session', content, time: timestamp }));
}
