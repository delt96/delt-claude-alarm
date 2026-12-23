import { $ } from './dom.js';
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

export const railVisible = () => !isFolded() || state.railOpen;

// null while the conversation is chosen but hidden
const visibleView = () => (state.view === 'chat' && !conversationVisible() ? null : state.view);

function show(change) {
  Object.assign(state, change);
  // Beside the conversation the right column is always there. Left open, it would cover the conversation at the next fold.
  if (!isFolded()) state.railOpen = false;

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
  refresh('context', 'unseen');

  const visible = visibleView();
  if (visible === state.visibleView) return;
  state.visibleView = visible;
  for (const opened of openers().get(visible) ?? []) opened();
}

const routinesPage = () => $('#routinesView iframe')?.contentWindow;

// The page inside asks the user itself. One that has not loaded yet has nothing to keep.
function mayLeave(next) {
  if (state.view !== 'routines' || next === 'routines') return true;
  try { return routinesPage()?.flowCanLeave() !== false; } catch { return true; }
}

function routinesHaveEdit() {
  try { return routinesPage()?.flowHasUnsaved() === true; } catch { return false; }
}

// All three return false, and change nothing, when the Routines page keeps an unsaved edit.
export function openView(name) {
  if (!mayLeave(name)) return false;
  show({ view: name, pane: 'main', railOpen: false });
  return true;
}

export function closeView() {
  if (!mayLeave('chat')) return false;
  backToChat();
  return true;
}

export function showConversation() {
  if (!mayLeave('chat')) return false;
  show({ view: 'chat', pane: 'main', railOpen: false });
  return true;
}

function backToChat() {
  show({ view: 'chat', pane: isPhone() || !state.selectedSession ? 'list' : 'main', railOpen: false });
}

export function setRail(open) {
  show({ railOpen: open });
}

export function offerRoutines(offered) {
  $('#routinesButton').hidden = !offered;
  if (!offered && state.view === 'routines' && !routinesHaveEdit()) backToChat();
}

export function initViews() {
  for (const name of ['new', 'routines', 'settings']) {
    $(`#${name}Button`).addEventListener('click', () => openView(name));
  }
  for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', closeView);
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
