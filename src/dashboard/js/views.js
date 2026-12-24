import { $ } from './dom.js';
import { applyLanguage } from './i18n.js';
import { onceEnterIsUp } from './presses.js';
import { refresh } from './render.js';
import { state } from './state.js';

const VIEWS = ['chat', 'new', 'routines', 'settings'];

// The same limits as in css/layout.css.
const isFolded = () => matchMedia('(max-width: 1180px)').matches;
export const isPhone = () => matchMedia('(max-width: 720px)').matches;

const openers = () => (state.viewOpeners ??= new Map());
const railButtons = () => [$('#railOpen'), $('#notesButton')];

export function onView(name, opened) {
  openers().set(name, [...(openers().get(name) ?? []), opened]);
}

export function conversationVisible() {
  return state.view === 'chat' && !(isPhone() && state.pane === 'list') && !(isFolded() && state.railOpen);
}

// Beside the conversation it is always there, except that Routines take its place.
export const railVisible = () => state.railOpen || (!isFolded() && state.view !== 'routines');

// null while the conversation is chosen but hidden
const visibleView = () => (state.view === 'chat' && !conversationVisible() ? null : state.view);

const holdsFocus = (view) => view !== 'chat' && $(`#${view}View`).contains(document.activeElement);

// The focus of a view that has closed would go to the page as a whole, where Enter and Esc answer a request in the dock,
// or stay in the hidden Routines page, which would go on taking the keys. It goes to the button of the view instead, or
// else to the dock, which takes no keys. A phone that shows another view has neither of them on the screen.
function moveFocus(from) {
  const button = $(`#${state.view === 'chat' ? from : state.view}Button`);
  for (const el of button.hidden ? [$('#dock')] : [button, $('#dock')]) {
    el.focus({ preventScroll: true });
    if (document.activeElement === el) return;
  }
  document.activeElement.blur();
}

function drawRoutines() {
  const button = $('#routinesButton');
  const kept = state.routinesOffered || state.view === 'routines';
  const held = document.activeElement === button;
  button.hidden = !kept;
  if (kept) return;
  routinesFrame()?.remove();
  if (held) $('#dock').focus({ preventScroll: true });
}

function show(change) {
  const from = state.view;
  const held = holdsFocus(from);
  Object.assign(state, change);
  // Beside the conversation the right column is always there. Left open, it would cover the conversation at the next fold.
  if (!isFolded()) state.railOpen = false;

  $('#app').dataset.view = state.view;
  $('#app').dataset.pane = state.pane;
  $('#app').dataset.rail = state.railOpen ? 'open' : 'closed';
  for (const button of railButtons()) button.setAttribute('aria-expanded', String(state.railOpen));
  // Where the list is on screen its logo tells of a lost connection, and two would tell it twice.
  $('#lostRegion').setAttribute('aria-live', isPhone() ? 'polite' : 'off');
  for (const name of VIEWS) $(`#${name}View`).hidden = state.view !== name;
  for (const name of ['new', 'routines', 'settings']) {
    if (state.view === name) $(`#${name}Button`).setAttribute('aria-current', 'page');
    else $(`#${name}Button`).removeAttribute('aria-current');
  }
  drawRoutines();
  if (held && state.view !== from) moveFocus(from);
  refresh('context', 'notifications');

  const visible = visibleView();
  if (visible === state.visibleView) return;
  state.visibleView = visible;
  for (const opened of openers().get(visible) ?? []) opened();
}

const routinesFrame = () => $('#routinesView iframe');
const routinesPage = () => routinesFrame()?.contentWindow;

function loadRoutines() {
  if (routinesFrame()) return;
  $('#routinesView').insertAdjacentHTML('beforeend', '<iframe src="/flow" data-t-title="routines.title"></iframe>');
  applyLanguage($('#routinesView'));
}

// The page inside asks the user itself. One that has not loaded yet has nothing to keep.
export function routinesMayClose() {
  try { return routinesPage()?.flowCanLeave() !== false; } catch { return true; }
}

function routinesHaveEdit() {
  try { return routinesPage()?.flowHasUnsaved() === true; } catch { return false; }
}

// Enter that is held down would answer the question of the page, so that waits until it is let go. again() leaves anew.
function mayLeave(next, again) {
  if (state.view !== 'routines' || next === 'routines') return true;
  if (!state.enterDown || !routinesHaveEdit()) return routinesMayClose();
  onceEnterIsUp(again);
  return false;
}

// All three return false, and change nothing, when the Routines page keeps an unsaved edit or is only going to ask about it.
export function openView(name) {
  if (!mayLeave(name, () => openView(name))) return false;
  show({ view: name, pane: 'main', railOpen: false });
  return true;
}

export function closeView() {
  if (!mayLeave('chat', closeView)) return false;
  const from = state.view;
  backToChat();
  // Not every browser gives a pressed button the focus.
  if (from !== 'chat') moveFocus(from);
  return true;
}

export function showConversation(again) {
  if (!mayLeave('chat', again)) return false;
  show({ view: 'chat', pane: 'main', railOpen: false });
  return true;
}

function backToChat() {
  show({ view: 'chat', pane: isPhone() || !state.selectedSession ? 'list' : 'main', railOpen: false });
}

export function setRail(open) {
  show({ railOpen: open });
}

// The page of Routines that are no longer offered stays as long as it is open with an unsaved edit.
export function offerRoutines(offered) {
  state.routinesOffered = offered;
  if (!offered && state.view === 'routines' && !routinesHaveEdit()) backToChat();
  else drawRoutines();
}

export function initViews() {
  for (const name of ['new', 'routines', 'settings']) {
    $(`#${name}Button`).addEventListener('click', () => openView(name));
  }
  for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', closeView);
  onView('routines', loadRoutines);
  $('#back').addEventListener('click', () => show({ pane: 'list' }));
  for (const button of railButtons()) {
    button.addEventListener('click', () => {
      state.railOpener = button;
      setRail(true);
      // Not where the column was left: the new notifications count as seen now.
      $('#railBody').scrollTop = button.id === 'notesButton' ? $('#notes').offsetTop - $('#railBody').offsetTop : 0;
      $('#railClose').focus();
    });
  }
  $('#railClose').addEventListener('click', () => {
    setRail(false);
    state.railOpener?.focus();
  });
  addEventListener('resize', () => show({}));
  state.visibleView = visibleView();
  show({});
}
