import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { refresh, register } from './render.js';
import { closeCard, runRowHtml, selectRun } from './runs.js';
import { initRename, pressClose, selectSession, sessionRowHtml } from './sessions.js';
import { saveSessionMeta, state } from './state.js';
import { esc } from './text.js';
import { isTalk } from './views.js';
import { waitingOf, waitingOfRun } from './waiting.js';

const RUN = 'run:';
const GRIP = '<svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor" aria-hidden="true"><path d="M1 2h2v2H1zM5 2h2v2H5zM1 6h2v2H1zM5 6h2v2H5zM1 10h2v2H1zM5 10h2v2H5z"/></svg>';

export const runRow = (runId) => RUN + runId;
export const isRunRow = (id) => id.startsWith(RUN);
const runOf = (id) => id.slice(RUN.length);

const allRows = () => [...$('#waitingList').children, ...$('#sessionsList').children];
export const rowOf = (id) => allRows().find((row) => row.dataset.id === id);

const shownRuns = () => Object.values(state.runs).filter(({ shown }) => shown).map(({ id }) => runRow(id));

// Includes sessions that are away for less than a minute, which keep their place.
const savedOrder = () => [...new Set([...state.sessionMeta.order, ...Object.keys(state.sessions), ...shownRuns()])];

// A run that is new here gets the last place for good, which only the saved order can tell from the sessions that follow.
export function placeRuns() {
  const { order } = state.sessionMeta;
  const isGone = (id) => isRunRow(id) && state.runsKnown && !state.runs[runOf(id)]?.shown;
  const isNew = shownRuns().some((id) => !order.includes(id));
  const placed = (isNew ? savedOrder() : order).filter((id) => !isGone(id));
  if (!isNew && placed.length === order.length) return;
  state.sessionMeta.order = placed;
  saveSessionMeta();
}

function itemOf(id) {
  if (!isRunRow(id)) {
    const session = state.sessions[id];
    return session && { id, wait: waitingOf(id), html: (row) => sessionRowHtml(session, row) };
  }
  const card = state.runs[runOf(id)];
  return card?.shown ? { id, wait: waitingOfRun(card), html: (row) => runRowHtml(card, row) } : undefined;
}

// A row that would change its group while it is renamed or dragged would take the field or the drag with it.
function isGathered({ id, wait }) {
  const row = id === state.renaming || id === state.dragging ? rowOf(id) : undefined;
  return row ? $('#waitingList').contains(row) : state.runsOffered && wait !== null;
}

// Written into the row that is there: a click changes both, and a new row would break off a double click.
function markRow(row) {
  const { id } = row.dataset;
  const chosen = isTalk(state.view) && (isRunRow(id) ? runOf(id) === state.selectedRun : id === state.selectedSession);
  row.classList.toggle('sel', chosen);
  const name = row.querySelector('.row-name');
  if (chosen) name?.setAttribute('aria-current', 'true');
  else name?.removeAttribute('aria-current');
  const count = row.querySelector('.row-unread');
  if (!count) return;
  const unread = state.unread[id] || 0;
  row.classList.toggle('has-unread', Boolean(unread));
  count.hidden = !unread;
  setText(count, unread ? String(unread) : '');
  count.setAttribute('aria-label', t('row.unread', { n: unread }));
}

function drawRows(list, items, grip) {
  keyed(list, items, {
    key: ({ id }) => id,
    html: ({ id, wait, html }) => html({ id, wait, grip }),
    busy: (row) => row.dataset.id === state.dragging || (row.dataset.id === state.renaming && row.querySelector('.row-rename') !== null),
  });
}

function focusAgain(held, id, at) {
  let row = rowOf(id);
  // Without the focus on a button the next Enter would allow what waits in the dock.
  if (!row && isRunRow(id)) row = allRows()[at] ?? allRows().at(-1);
  row?.querySelector(held.matches('.row-close') && row.dataset.id === id ? '.row-close' : '.row-name')?.focus({ preventScroll: true });
}

function drawList() {
  if (!state.sessions[state.renaming]) state.renaming = null;
  const items = savedOrder().map(itemOf).filter(Boolean);
  if (state.dragging !== null && !items.some(({ id }) => id === state.dragging)) {
    // The row that is dragged leaves the page, and no dragend comes from it.
    state.dragging = null;
    showDrop(null);
  }
  const waiting = items.filter(isGathered);
  const others = items.filter((item) => !waiting.includes(item));
  const since = ({ wait }) => wait?.since ?? Infinity;
  waiting.sort((a, b) => since(a) - since(b));

  const held = document.activeElement?.closest('.side-list .row') ? document.activeElement : null;
  const heldRow = held?.closest('.row');
  const heldAt = allRows().indexOf(heldRow);
  drawRows($('#waitingList'), waiting, '');
  drawRows($('#sessionsList'), others, `<span class="row-grip" title="${esc(t('row.drag'))}">${GRIP}</span>`);
  allRows().forEach(markRow);
  if (held && !held.isConnected) focusAgain(held, heldRow.dataset.id, heldAt);

  $('#waitingGroup').hidden = !waiting.length;
  setText($('#waitingTitle'), t('list.waiting', { n: waiting.length }));
  $('#sessionsEmpty').hidden = !state.sessionsKnown || items.length > 0;
  $('#pastButton').hidden = !state.runsKnown;
  setText($('#pastCount'), String(Object.keys(state.runs).length));
}

function moveRow(id, target, side) {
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
    if (row.dataset.id !== state.dragging) moveRow(state.dragging, row.dataset.id, sideAt(row, event.clientY));
    end();
  });
  list.addEventListener('dragend', end);
}

export function initList() {
  const side = $('.side-list');
  register('sessions', drawList);
  side.addEventListener('click', ({ target }) => {
    const id = target.closest('.row')?.dataset.id;
    if (id === undefined || target.closest('.row-grip, .row-rename')) return;
    const closes = target.closest('.row-close') !== null;
    if (isRunRow(id)) (closes ? closeCard : selectRun)(runOf(id));
    else (closes ? pressClose : selectSession)(id);
  });
  initRename(side);
  initDrag($('#sessionsList'));
}
