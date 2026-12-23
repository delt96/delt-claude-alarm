import { composerIsEmpty } from './composer.js';
import { settleMessagesScroll } from './conversation.js';
import { $, keyed, refreshTimes, setText } from './dom.js';
import { t } from './i18n.js';
import { answerPermission, choosePermission, dismissPermission, formatToolName, openPermissions, permissionHtml } from './permissions.js';
import { dismissQuestion, fillQuestion, openQuestions, pickOption, questionHtml, sendAnswers, typeAnswer } from './questions.js';
import { refresh, register } from './render.js';
import { state } from './state.js';
import { esc } from './text.js';
import { conversationVisible, onView } from './views.js';
import { waitingOf, waitingTitle } from './waiting.js';

// What is pressed right after the cards have moved was meant for what stood in that place before.
const REST_MS = 400;
// Enter and Esc belong to these while they have the focus, to an answer field also while it is empty: there Enter sends
// what was picked. The dock itself has the focus only after a card was taken away from under the person: see holdFocus().
const OWN_KEYS = 'a, button, input, select, #dock';

function rest() {
  clearTimeout(state.dockRest);
  state.dockRest = setTimeout(() => {
    state.dockRest = null;
    drawShortcut();
  }, REST_MS);
}

// The request that Enter allows and Esc denies. In doubt there is none: a wrong one runs a command nobody wanted.
export function shortcutTarget({ target, isComposing, repeat, shiftKey, ctrlKey, altKey, metaKey }) {
  if (isComposing || repeat || shiftKey || ctrlKey || altKey || metaKey) return null;
  if (!state.connected || !conversationVisible() || !composerIsEmpty() || state.dockRest !== null) return null;
  if (target.matches?.(OWN_KEYS)) return null;
  return openPermissions(state.selectedSession).find((request) => !request.choices) ?? null;
}

function drawShortcut() {
  const request = shortcutTarget({ target: document.activeElement ?? document.body });
  for (const key of $('#asks').querySelectorAll('.key')) key.hidden = key.closest('button').dataset.reqId !== request?.requestId;
}

function drawWait(id) {
  const wait = waitingOf(id);
  $('#dockWait').hidden = !wait;
  setText($('#dockTitle'), wait ? waitingTitle(id, wait) : '');
  $('#dockSince').dataset.wait = wait?.since ?? '';
  refreshTimes($('#dockSince'), Date.now());
}

const questionKey = (id, { requestId }) => `question ${id} ${requestId}`;

function cardsOf(id) {
  return [
    ...openPermissions(id).map((request) => ({
      key: `permission ${id} ${request.requestId}`,
      title: t('perm.title', { tool: formatToolName(request.toolName, request.inputPreview) }),
      body: () => permissionHtml(id, request),
    })),
    ...openQuestions(id).map((question) => ({
      key: questionKey(id, question),
      title: t('ask.title'),
      body: () => questionHtml(id, question),
    })),
  ];
}

const cardHtml = ({ key, title, body }) =>
  `<div class="ask" role="group" data-key="${esc(key)}" aria-label="${esc(title)}"><p class="ask-title" aria-hidden="true">${esc(title)}</p>${body()}</div>`;

const keysOn = (asks) => [...asks.children].map((card) => card.dataset.key);

function drawDrafts() {
  const cards = [...$('#asks').children];
  for (const question of openQuestions(state.selectedSession)) {
    fillQuestion(cards.find((card) => card.dataset.key === questionKey(state.selectedSession, question)), question);
  }
}

function sameControl(held) {
  const { key } = held.closest('.ask').dataset;
  const card = [...$('#asks').children].find((other) => other.dataset.key === key);
  return held.dataset.act && [...(card?.querySelectorAll('[data-act]') ?? [])].find((control) => control.dataset.act === held.dataset.act);
}

// Without the focus on Deny the next Enter would allow. So it goes to the same button of the new card, and when the
// card was answered elsewhere, to the dock: there the keys do nothing until the person moves the focus.
function holdFocus(held, [start, end]) {
  const control = sameControl(held);
  if (control) {
    control.focus({ preventScroll: true });
    if (control.matches('input')) control.setSelectionRange(start, end);
  } else if (state.answering) rest();
  else {
    const dock = $('#dock');
    dock.tabIndex = -1;
    dock.focus({ preventScroll: true });
  }
}

function drawDock() {
  const id = state.selectedSession;
  const asks = $('#asks');
  const height = $('#dock').offsetHeight;
  const before = keysOn(asks);
  const held = asks.contains(document.activeElement) ? document.activeElement : null;
  const caret = [held?.selectionStart, held?.selectionEnd];
  const place = held?.getBoundingClientRect().top;

  drawWait(id);
  keyed(asks, cardsOf(id), { key: ({ key }) => key, html: cardHtml, busy: (card) => card.contains(state.composing) });
  asks.setAttribute('aria-disabled', String(!state.connected));
  asks.querySelectorAll('.perm-allow, .ask-send').forEach((button, at) => button.classList.toggle('go', at === 0));

  const after = keysOn(asks);
  if (before.some((key, at) => after[at] !== key)) rest();
  drawDrafts();
  if (held && document.activeElement !== held) holdFocus(held, caret);
  // A card that comes in above must not push the field out of sight while it is being written in.
  if (asks.contains(document.activeElement)) asks.scrollTop += document.activeElement.getBoundingClientRect().top - place;
  drawShortcut();
  if ($('#dock').offsetHeight > height) settleMessagesScroll($('#stream'));
}

// Runs what the person has pressed. The control may go with it, and then nobody has taken it away from them.
function answering(act) {
  state.answering = true;
  try { act(); } finally { state.answering = false; }
}

function press({ dataset: { act, sessionId, reqId: requestId, choiceId, q: questionId, i } }) {
  const at = { sessionId, requestId, questionId };
  if (choiceId !== undefined) choosePermission(sessionId, requestId, choiceId);
  else if (i !== undefined) pickOption(at, i);
  else if (act === 'send') sendAnswers(at);
  else if (act === 'dismiss question') dismissQuestion(at);
  else if (act === 'dismiss request') dismissPermission(sessionId, requestId);
  else if (act === 'allow' || act === 'deny') answerPermission(sessionId, requestId, act);
}

export function initDock() {
  const asks = $('#asks');
  register('dock', drawDock);
  register('drafts', () => { drawDrafts(); drawShortcut(); });
  register('shortcut', drawShortcut);
  // null: the list of a phone or the opened right column hides the conversation.
  for (const view of ['chat', null]) onView(view, drawShortcut);
  for (const type of ['focusin', 'focusout']) document.addEventListener(type, drawShortcut);
  $('#dock').addEventListener('focusout', ({ target }) => { if (target.id === 'dock') target.removeAttribute('tabindex'); });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    const request = shortcutTarget(event);
    if (!request) return;
    event.preventDefault();
    event.stopPropagation();
    answerPermission(state.selectedSession, request.requestId, event.key === 'Enter' ? 'allow' : 'deny');
  }, true);

  asks.addEventListener('click', ({ target }) => {
    const button = target.closest('button');
    if (button && state.dockRest === null) answering(() => press(button));
  });
  asks.addEventListener('input', ({ target }) => {
    const { sessionId, reqId: requestId, q: questionId } = target.dataset;
    typeAnswer({ sessionId, requestId, questionId }, target.value);
  });
  asks.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || !event.target.matches('.ask-other')) return;
    event.preventDefault();
    const { sessionId, reqId: requestId } = event.target.dataset;
    if (!event.repeat) answering(() => sendAnswers({ sessionId, requestId }));
  });
  asks.addEventListener('compositionstart', ({ target }) => { state.composing = target; });
  asks.addEventListener('compositionend', () => {
    state.composing = null;
    // The next syllable starts within the same key press, and its field has to be the same.
    setTimeout(() => refresh('dock'));
  });
}
