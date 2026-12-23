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

// What is pressed right after something has changed was meant for what was there before.
const REST_MS = 400;
// Enter and Esc belong to these while they have the focus, to an answer field also while it is empty: there Enter sends
// what was picked. The dock itself gets the focus when the control that had it goes: see holdFocus(). The browser gives
// it to the scroller of the cards when Tab finds no control in there.
const OWN_KEYS = 'a, button, input, select, #dock, #asks';

// Clicks and keys rest apart: a card that comes in below moves the buttons but not the request that Enter allows.
function rest(name) {
  clearTimeout(state[name]);
  state[name] = setTimeout(() => {
    state[name] = null;
    drawShortcut();
  }, REST_MS);
}

function restClicks() {
  state.pressOutdated = true;
  rest('clickRest');
}

function restKeys() {
  rest('keyRest');
  drawShortcut();
}

const cardOf = (key) => [...$('#asks').children].find((card) => card.dataset.key === key);

function inSight(control) {
  const { top, bottom } = control.getBoundingClientRect();
  const asks = $('#asks').getBoundingClientRect();
  // Heights are fractions of a pixel.
  return top >= asks.top - 1 && bottom <= Math.min(asks.bottom, document.documentElement.clientHeight) + 1;
}

function requestFor(target) {
  if (!state.connected || !conversationVisible() || !composerIsEmpty() || target.matches?.(OWN_KEYS)) return null;
  const request = openPermissions(state.selectedSession).find(({ choices }) => !choices);
  const card = request && cardOf(requestKey(state.selectedSession, request));
  if (!card || !inSight(card.querySelector('.perm-allow'))) return null;
  // Whoever scrolls the text of a card with the keyboard has the focus in it.
  const read = target.closest?.('.ask') ?? card;
  return read === card ? request : null;
}

// The request that Enter allows and Esc denies. In doubt there is none: a wrong one runs a command nobody wanted.
export function shortcutTarget({ target, isComposing, repeat, shiftKey, ctrlKey, altKey, metaKey }) {
  if (isComposing || repeat || shiftKey || ctrlKey || altKey || metaKey || state.keyRest !== null) return null;
  return requestFor(target);
}

function drawShortcut() {
  const target = document.activeElement ?? document.body;
  const request = requestFor(target);
  if (request !== state.keyRequest) {
    state.keyRequest = request;
    if (request) return restKeys();
  }
  const told = shortcutTarget({ target })?.requestId;
  for (const key of $('#asks').querySelectorAll('.key')) key.hidden = key.closest('button').dataset.reqId !== told;
}

function drawWait(id) {
  const wait = waitingOf(id);
  $('#dockWait').hidden = !wait;
  setText($('#dockTitle'), wait ? waitingTitle(id, wait) : '');
  $('#dockSince').dataset.wait = wait?.since ?? '';
  refreshTimes($('#dockSince'), Date.now());
}

const requestKey = (id, { requestId }) => `permission ${id} ${requestId}`;
const questionKey = (id, { requestId }) => `question ${id} ${requestId}`;

function cardsOf(id) {
  return [
    ...openPermissions(id).map((request) => ({
      key: requestKey(id, request),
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

function drawDrafts() {
  for (const question of openQuestions(state.selectedSession)) fillQuestion(cardOf(questionKey(state.selectedSession, question)), question);
}

function focusedControl() {
  const el = document.activeElement;
  const card = $('#asks').contains(el) && el.closest('.ask');
  if (!card) return null;
  return {
    el, key: card.dataset.key, act: el.dataset.act, isField: el.matches('input'),
    caret: [el.selectionStart, el.selectionEnd], top: el.getBoundingClientRect().top,
  };
}

function focusAgain({ key, act, isField, caret }) {
  const control = act && [...(cardOf(key)?.querySelectorAll('[data-act]') ?? [])].find((other) => other.dataset.act === act);
  if (!control) return false;
  control.focus({ preventScroll: true });
  if (isField) control.setSelectionRange(...caret);
  return true;
}

// Without the focus on Deny the next Enter would allow. So it goes to the same control of the new card, or else to the
// dock: there the keys do nothing until the person moves the focus. A field comes back when its answer is refused.
// Whoever pressed with the mouse is not going on with the keys from that button.
function holdFocus(held) {
  if (focusAgain(held) || state.mousePress) return;
  state.lostField = held.isField ? held : null;
  $('#dock').focus({ preventScroll: true });
}

function drawDock() {
  const id = state.selectedSession;
  const asks = $('#asks');
  const height = $('#dock').offsetHeight;
  const before = [...asks.children];
  const held = focusedControl();

  drawWait(id);
  keyed(asks, cardsOf(id), { key: ({ key }) => key, html: cardHtml, busy: (card) => card.contains(state.composing) });
  asks.setAttribute('aria-disabled', String(!state.connected));
  asks.querySelectorAll('.perm-allow, .ask-send').forEach((button, at) => button.classList.toggle('go', at === 0));

  // The dock stands on the bottom of the screen: whatever comes, goes or changes its height moves the buttons above it.
  if (before.length !== asks.children.length || before.some((card, at) => card !== asks.children[at])) restClicks();
  drawDrafts();
  if (held && document.activeElement !== held.el) holdFocus(held);
  // Without a card the scroller is hidden, and the page would get its focus.
  else if (document.activeElement === asks && !asks.children.length) $('#dock').focus({ preventScroll: true });
  else if (state.lostField && document.activeElement === $('#dock') && focusAgain(state.lostField)) state.lostField = null;
  // A card that comes in above must not push the field out of sight while it is being written in.
  if (held && asks.contains(document.activeElement)) asks.scrollTop += document.activeElement.getBoundingClientRect().top - held.top;
  drawShortcut();
  if ($('#dock').offsetHeight > height) settleMessagesScroll($('#stream'));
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
  onView(null, drawShortcut);
  onView('chat', () => { restClicks(); drawShortcut(); });
  for (const type of ['focusin', 'focusout']) document.addEventListener(type, drawShortcut);
  asks.addEventListener('scroll', drawShortcut);
  // The message box below the cards grows with its text, an image or an error, and the window can change its size.
  const moved = new ResizeObserver(() => { restClicks(); drawShortcut(); });
  for (const el of [$('#chatView'), $('.dock-body')]) moved.observe(el);
  // The second of two quick presses that closed a window lying over this one.
  addEventListener('focus', restKeys);

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    const request = shortcutTarget(event);
    // It sends a message, saves a name, chooses a session: the next one may be the second half of a double press.
    if (!request) return restKeys();
    event.preventDefault();
    event.stopPropagation();
    answerPermission(state.selectedSession, request.requestId, event.key === 'Enter' ? 'allow' : 'deny');
  }, true);

  // A finger tells of its press only here: mousedown and click both come when it is lifted, for what is under it by then.
  document.addEventListener('pointerdown', () => { state.pressOutdated = state.clickRest !== null; }, true);
  // The focus on Allow would let the next Enter allow, and after the mouse the browser shows no sign of it. A click that is
  // not taken leaves it there, and so does a press with the right button or one that is called off. Only buttons: whoever
  // presses an answer field goes on writing, and without the focus the text and its Enter would go somewhere else.
  asks.addEventListener('mousedown', (event) => {
    const button = event.target.closest('button');
    if (button && (state.pressOutdated || button.matches('[class*="perm-"]'))) event.preventDefault();
  });
  asks.addEventListener('click', ({ target, detail }) => {
    const button = target.closest('button');
    // A button that is pressed with the keyboard sends a click without a count, also while the mouse is held down.
    const byMouse = detail > 0;
    if (!button || (byMouse ? state.pressOutdated : state.clickRest !== null)) return;
    state.mousePress = byMouse;
    try { press(button); } finally { state.mousePress = false; }
  });
  asks.addEventListener('input', ({ target }) => {
    const { sessionId, reqId: requestId, q: questionId } = target.dataset;
    typeAnswer({ sessionId, requestId, questionId }, target.value);
  });
  asks.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || !event.target.matches('.ask-other')) return;
    event.preventDefault();
    const { sessionId, reqId: requestId } = event.target.dataset;
    if (!event.repeat) sendAnswers({ sessionId, requestId });
  });
  asks.addEventListener('compositionstart', ({ target }) => { state.composing = target; });
  asks.addEventListener('compositionend', () => {
    state.composing = null;
    // The next syllable starts within the same key press, and its field has to be the same.
    setTimeout(() => refresh('dock'));
  });
}
