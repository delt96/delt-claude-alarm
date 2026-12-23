import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { refresh, register } from './render.js';
import { openCreated } from './sessions.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';
import { onView } from './views.js';

const COPIED_MS = 2000;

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
  $('#newCodex').hidden = !usable.length;
}

function drawNew() {
  for (const button of document.querySelectorAll('[data-copy]')) {
    setText(button, t(state.copied?.id === button.dataset.copy ? 'new.copied' : 'new.copy'));
  }
  drawAdapters();
  // Not disabled, which would take the focus away from it.
  $('#codexCreate').setAttribute('aria-disabled', String(state.creating));
  setText($('#codexCreate'), t(state.creating ? 'new.creating' : 'new.create'));
  const error = state.createError;
  $('#codexError').hidden = !error;
  setText($('#codexError'), error ? error.text ?? t(error.key, error.params) : '');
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

// Returns { sessionId } or { error }.
async function requestChat(adapterId, cwd) {
  const res = await fetch('/api/codex/threads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adapterId, cwd }),
  }).catch(() => null);
  if (!res) return { error: { key: 'common.offline' } };
  const body = await res.json().catch(() => ({}));
  if (res.ok) return { sessionId: body.sessionId };
  return { error: body.error ? { text: body.error } : { key: 'common.failed', params: { status: res.status } } };
}

async function createChat() {
  const box = $('#codexFolder');
  const folder = box.value.trim();
  const adapterId = $('#codexAdapter').value;
  if (!folder || !adapterId || state.creating) return;
  state.creating = true;
  state.opensCreated = true;
  state.createError = null;
  refresh('new');
  const { sessionId, error = null } = await requestChat(adapterId, folder);
  state.creating = false;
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
  $('#newCodex').addEventListener('submit', (event) => {
    event.preventDefault();
    void createChat();
  });
  onView('new', loadFolders);
  on('codex_adapters', ({ adapters }) => {
    const before = $('#codexAdapter').value;
    state.codexAdapters = adapters ?? [];
    refresh('new');
    if (state.view === 'new' && $('#codexAdapter').value !== before) void loadFolders();
  });
}
