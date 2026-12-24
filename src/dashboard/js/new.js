import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { drawNewRoutine, initNewRoutine } from './new-routine.js';
import { refresh, register } from './render.js';
import { request, wordsOf } from './request.js';
import { openCreated } from './sessions.js';
import { tabByKey } from './settings.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';
import { onView } from './views.js';

const COPIED_MS = 2000;
const PANES = { routine: 'newRoutine', claude: 'newClaude', codex: 'newCodex' };
const NAMES = { claude: 'Claude', codex: 'Codex' };

export function usableAdapters(adapters) {
  return adapters.filter((a) => a.ready).sort((a, b) => Number(b.isLocal) - Number(a.isLocal));
}

export function adapterLabels(adapters) {
  return adapters.map(({ id, host }) => (adapters.filter((other) => other.host === host).length > 1 ? `${host} (${id.slice(0, 4)})` : host));
}

function drawAdapters() {
  const usable = usableAdapters(state.codexAdapters);
  const labels = adapterLabels(usable);
  const select = $('#codexAdapter');
  const chosen = select.value;
  keyed(select, usable.map(({ id }, at) => ({ id, label: labels[at] })), {
    key: ({ id }) => id, html: ({ id, label }) => `<option value="${esc(id)}">${esc(label)}</option>`,
  });
  select.value = usable.some(({ id }) => id === chosen) ? chosen : usable[0]?.id ?? '';
  select.hidden = usable.length < 2;
}

const hasCodex = () => usableAdapters(state.codexAdapters).length > 0;
// Without routines there are no tabs: Claude and Codex stand below each other.
const tabsNow = () => (state.runsOffered ? ['routine', 'claude', ...(hasCodex() ? ['codex'] : [])] : []);
const shownTab = (tabs) => (tabs.includes(state.newTab) ? state.newTab : tabs[0]);

function drawTabs() {
  const tabs = tabsNow();
  const shown = shownTab(tabs);
  const list = $('#newTabs');
  list.hidden = !tabs.length;
  keyed(list, tabs, {
    key: (name) => name,
    html: (name) => `<button id="${name}NewTab" type="button" role="tab" aria-controls="${PANES[name]}" data-tab="${name}">${esc(NAMES[name] ?? t('new.routine'))}</button>`,
  });
  for (const tab of list.children) {
    tab.setAttribute('aria-selected', String(tab.dataset.tab === shown));
    tab.tabIndex = tab.dataset.tab === shown ? 0 : -1;
  }
  for (const [name, id] of Object.entries(PANES)) {
    const pane = $(`#${id}`);
    pane.hidden = tabs.length ? name !== shown : name === 'routine' || (name === 'codex' && !hasCodex());
    if (tabs.length) {
      pane.setAttribute('role', 'tabpanel');
      pane.setAttribute('aria-labelledby', `${name}NewTab`);
    } else for (const attribute of ['role', 'aria-labelledby']) pane.removeAttribute(attribute);
  }
  if (shown === 'routine') drawNewRoutine();
}

function showTab(name) {
  state.newTab = name;
  if (name === 'routine') state.newRun.recheck = true;
  refresh('new');
}

function drawNew() {
  for (const button of document.querySelectorAll('[data-copy]')) {
    setText(button, t(state.copied?.id === button.dataset.copy ? 'new.copied' : 'new.copy'));
  }
  drawAdapters();
  drawTabs();
  // Not disabled, which would take the focus away from it.
  $('#codexCreate').setAttribute('aria-disabled', String(state.creating !== null));
  setText($('#codexCreate'), t(state.creating ? 'new.creating' : 'new.create'));
  $('#codexError').hidden = !state.createError;
  setText($('#codexError'), wordsOf(state.createError));
}

async function copy(id) {
  try {
    await navigator.clipboard.writeText($(`#${id}`).textContent);
  } catch {
    // Browsers give the clipboard only to pages from https or localhost, not to those of a hub on another PC.
    getSelection().selectAllChildren($(`#${id}`));
    return;
  }
  const copied = { id };
  state.copied = copied;
  setTimeout(() => {
    if (state.copied !== copied) return;
    state.copied = null;
    refresh('new');
  }, COPIED_MS);
  refresh('new');
}

async function loadFolders() {
  const list = $('#codexFolders');
  const adapterId = $('#codexAdapter').value;
  list.replaceChildren();
  if (!adapterId) return;
  // They are only suggestions: without them the folder is typed.
  const res = await fetch(`/api/codex/folders?adapterId=${encodeURIComponent(adapterId)}`).catch(() => null);
  const { folders = [] } = res?.ok ? await res.json().catch(() => ({})) : {};
  if ($('#codexAdapter').value !== adapterId) return;
  list.replaceChildren(...folders.map((folder) => {
    const option = document.createElement('option');
    option.value = folder;
    return option;
  }));
}

async function createChat() {
  const box = $('#codexFolder');
  const folder = box.value.trim();
  const adapterId = $('#codexAdapter').value;
  if (!folder || !adapterId || state.creating) return;
  state.creating = folder;
  state.opensCreated = true;
  state.createError = null;
  refresh('new');
  const { sessionId, error = null } = await request('/api/codex/threads', { adapterId, cwd: folder });
  state.creating = null;
  state.createError = error;
  refresh('new');
  if (error) return;
  if (box.value.trim() === folder) box.value = '';
  openCreated(sessionId);
}

export function initNew() {
  register('new', drawNew);
  for (const button of document.querySelectorAll('[data-copy]')) button.addEventListener('click', () => copy(button.dataset.copy));
  $('#codexAdapter').addEventListener('change', loadFolders);
  for (const box of [$('#codexFolder'), $('#startRequest')]) {
    box.addEventListener('compositionstart', () => { state.composing = box; });
    box.addEventListener('compositionend', () => { state.composing = null; });
  }
  $('#newTabs').addEventListener('click', ({ target }) => {
    const tab = target.closest('[data-tab]');
    if (tab) showTab(tab.dataset.tab);
  });
  $('#newTabs').addEventListener('keydown', (event) => {
    const tabs = tabsNow();
    const name = tabByKey(event, tabs, shownTab(tabs));
    if (name === undefined) return;
    showTab(name);
    $(`#${name}NewTab`).focus();
  });
  $('#newCodex').addEventListener('submit', (event) => {
    event.preventDefault();
    void createChat();
  });
  onView('new', loadFolders);
  initNewRoutine();
  on('codex_adapters', ({ adapters }) => {
    const before = $('#codexAdapter').value;
    state.codexAdapters = adapters ?? [];
    refresh('new');
    if (state.view === 'new' && $('#codexAdapter').value !== before) void loadFolders();
  });
}
