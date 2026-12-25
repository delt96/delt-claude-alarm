import { $ } from './dom.js';
import { onceEnterIsUp } from './presses.js';
import { refresh } from './render.js';
import { state } from './state.js';

const VIEWS = ['chat', 'run', 'new', 'routines', 'settings'];

// The same limits as in css/layout.css.
const isFolded = () => matchMedia('(max-width: 1180px)').matches;
export const isPhone = () => matchMedia('(max-width: 720px)').matches;

const openers = () => (state.viewOpeners ??= new Map());
const railButtons = () => [$('#railOpen'), $('#runRailOpen'), $('#notesButton')];

export function onView(name, opened) {
  openers().set(name, [...(openers().get(name) ?? []), opened]);
}

// The conversation of a session or of a run
export const isTalk = (view) => view === 'chat' || view === 'run';
const isUncovered = () => !state.reader && !(isPhone() && state.pane === 'list') && !(isFolded() && state.railOpen);

export const conversationVisible = () => state.view === 'chat' && isUncovered();
export const runVisible = (id) => state.view === 'run' && state.selectedRun === id && isUncovered();

// Where it is not folded it is always there, except that the reader lies over it.
export const railVisible = () => !state.reader && (state.railOpen || !isFolded());

// null while a conversation is chosen but hidden
const visibleView = () => (isTalk(state.view) && !isUncovered() ? null : state.view);

// The settings of a step belong to Routines, and go away with them.
const holdsFocus = (view) => view !== 'chat' && [`#${view}View`, ...(view === 'routines' ? ['#stepForm'] : [])]
  .some((id) => $(id).contains(document.activeElement));

// The focus of a view that has closed would go to the page as a whole, where Enter and Esc answer a request in the dock.
// It goes to the button of the view, if any, or else to the dock, which takes no keys. A phone that shows another view has neither of them on the screen.
function moveFocus(from) {
  const button = $(`#${isTalk(state.view) ? from : state.view}Button`);
  for (const el of !button || button.hidden ? [$('#dock')] : [button, $('#dock')]) {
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
  if (!kept && held) $('#dock').focus({ preventScroll: true });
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
  if (state.view !== from) refresh('sessions');

  const visible = visibleView();
  if (visible !== state.visibleView) {
    state.visibleView = visible;
    for (const opened of openers().get(visible) ?? []) opened();
  }
  // Not before: a conversation that comes into sight takes away the notifications that were seen, and those that come into
  // sight together with it were not.
  refresh('context', 'stepForm', 'steps', 'notifications');
}

// mayLeave() asks about an unsaved edit, and drops it when the answer is yes. hasUnsaved() asks nothing.
export function guardRoutines(guard) {
  state.routinesGuard = guard;
}

export const routinesMayClose = () => state.routinesGuard.mayLeave();

// Enter that is held down would answer the question, so that waits until it is let go. again() leaves anew.
function mayLeave(next, again) {
  if (state.view !== 'routines' || next === 'routines') return true;
  if (!state.enterDown || !(state.editor.busy || state.routinesGuard.hasUnsaved())) return routinesMayClose();
  onceEnterIsUp(again);
  return false;
}

// All three return false, and change nothing, when an unsaved edit of a routine is kept or is only going to be asked about.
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
  if (!isTalk(from)) moveFocus(from);
  return true;
}

const talk = () => (state.selectedRun === null ? 'chat' : 'run');

export function showConversation(again) {
  if (!mayLeave('chat', again)) return false;
  show({ view: talk(), pane: 'main', railOpen: false });
  return true;
}

function backToChat() {
  const isChosen = state.selectedSession !== null || state.selectedRun !== null;
  show({ view: talk(), pane: isPhone() || !isChosen ? 'list' : 'main', railOpen: false });
}

// The chosen run is gone.
export function leaveRun() {
  if (state.view === 'run') backToChat();
}

// The window over the page: what it shows, or null once it is closed.
export function coverConversation(reader) {
  show({ reader });
}

export function setRail(open) {
  show({ railOpen: open });
}

// The page of Routines that are no longer offered stays as long as it is open with an unsaved edit.
export function offerRoutines(offered) {
  state.routinesOffered = offered;
  if (!offered && state.view === 'routines' && !state.routinesGuard.hasUnsaved()) {
    // An open name takes no change from outside, also once the page is back.
    Object.assign(state.editor, { renaming: null, lane: null });
    backToChat();
  } else {
    drawRoutines();
  }
}

export function initViews() {
  for (const name of ['new', 'routines', 'settings']) {
    $(`#${name}Button`).addEventListener('click', () => openView(name));
  }
  for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', closeView);
  for (const id of ['back', 'runBack']) $(`#${id}`).addEventListener('click', () => show({ pane: 'list' }));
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
