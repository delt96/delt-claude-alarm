import { $, keyed, setText } from './dom.js';
import { mainPathOf, nodeOf, rolesOfNode } from './flow-model.js';
import { runBlockedReasons } from './flow-rules.js';
import { stepRoleText } from './flow-text.js';
import { t } from './i18n.js';
import { lock } from './presses.js';
import { refresh } from './render.js';
import { drawRepoAdd, dropRepoAdd, initRepoAdd } from './repo-add.js';
import { request, wordsOf } from './request.js';
import { needMeta } from './routine-meta.js';
import { routineName, selectRun } from './runs.js';
import { isWriting } from './sessions.js';
import { openSettings } from './settings.js';
import { state } from './state.js';
import { phasesOf } from './strip.js';
import { esc } from './text.js';
import { onView } from './views.js';

const LAST_STORAGE_KEY = 'claude-alarm-new-routine';

const isStartable = (flow) => runBlockedReasons(flow).length === 0;
const startableIds = ({ flows }) => flows.filter(isStartable).map(({ id }) => id);

function readLast() {
  try { return JSON.parse(localStorage.getItem(LAST_STORAGE_KEY)) ?? {}; } catch { return {}; }
}

function saveLast({ defId, repoId, docDirId }) {
  try { localStorage.setItem(LAST_STORAGE_KEY, JSON.stringify({ defId, repoId, docDirId })); } catch {}
}

// Only what has not been chosen yet is filled in: a push must not turn the choice into another one right before Start.
function fillChoices(meta) {
  const { newRun, routineMeta } = state;
  if (newRun.docDirId !== null && !meta.docDirs.includes(newRun.docDirId)) newRun.docsShown = true;
  if (newRun.recheck && !routineMeta.outdated && !routineMeta.reading) {
    newRun.recheck = false;
    // After a failed read this is over too: the next one can come with a push, right before Start.
    if (!routineMeta.error) dropGoneChoices(meta);
  }
  const added = newRun.added && meta.repos.find((id) => newRun.added.includes(id));
  if (added) Object.assign(newRun, { repoId: added, added: null });
  const last = readLast();
  const first = (ids, wanted) => (ids.includes(wanted) ? wanted : ids[0] ?? null);
  newRun.defId ??= first(startableIds(meta), last.defId);
  if (!newRun.added) newRun.repoId ??= first(meta.repos, last.repoId);
  newRun.docDirId ??= first(meta.docDirs, last.docDirId);
}

function dropGoneChoices(meta) {
  const { newRun } = state;
  if (!startableIds(meta).includes(newRun.defId)) newRun.defId = null;
  if (!meta.repos.includes(newRun.repoId)) newRun.repoId = null;
  if (!meta.docDirs.includes(newRun.docDirId)) newRun.docDirId = null;
}

// What Start would send, or null while it cannot start
function startBody() {
  const { newRun: { defId, repoId, docDirId, starting, recheck }, routineMeta: { value: meta, reading } } = state;
  const instruction = $('#startRequest').value;
  if (starting || (recheck && reading) || !meta || !instruction.trim() || !startableIds(meta).includes(defId)) return null;
  return meta.repos.includes(repoId) && meta.docDirs.includes(docDirId) ? { defId, instruction, repoId, docDirId } : null;
}

function drawNotes({ value: meta, error }) {
  const problems = [...new Set(meta?.problems)];
  const lacks = !!meta && (meta.empty || !meta.repos.length || !meta.docDirs.length);
  $('#startNotes').hidden = !error && !problems.length && !lacks;
  setText($('#startUnread'), error ? t('start.unread', { reason: wordsOf(error) }) : '');
  $('#startProblems').hidden = !problems.length;
  keyed($('#startProblemList'), problems, { key: (problem) => problem, html: (problem) => `<li>${esc(problem)}</li>` });
  $('#startLacks').hidden = !lacks;
  $('#startSettings').hidden = !state.canConfigure || (!problems.length && !lacks);
}

function stepHtml(node) {
  const who = node.kind === 'review' || rolesOfNode(node).length ? stepRoleText(node) : '';
  return `<span class="${esc(node.kind)}"${who && ` title="${esc(who)}"`}>${esc(node.label || node.id)}</span>`;
}

function choiceHtml(flow) {
  const { id, name, def } = flow;
  const path = mainPathOf(def).map((nodeId) => nodeOf(def, nodeId));
  const reasons = runBlockedReasons(flow);
  const more = reasons.length
    ? `<span class="why">${esc(t('start.blocked', { reason: reasons.join(' / ') }))}</span>`
    : `<span class="defstrip">${phasesOf(path).map(({ steps }) => `<span>${steps.map(stepHtml).join('')}</span>`).join('')}</span>`;
  const settings = reasons.length && state.canConfigure ? `<button class="txt" type="button" data-settings>${esc(t('start.openSettings'))}</button>` : '';
  return `<div class="routine" data-def="${esc(id)}"><button type="button" role="radio"${reasons.length ? ' aria-disabled="true"' : ''}><span class="nm">${esc(routineName({ defId: id, defName: name }))}</span><span class="muted">${esc(t('start.steps', { n: path.length }))}</span>${more}</button>${settings}</div>`;
}

function drawChoices(flows) {
  const { defId } = state.newRun;
  const list = $('#startRoutines');
  keyed(list, flows, { key: ({ id }) => id, html: choiceHtml });
  const reachable = flows.some(({ id }) => id === defId) ? defId : flows[0]?.id;
  for (const row of list.children) {
    const radio = row.querySelector('[role="radio"]');
    radio.setAttribute('aria-checked', String(row.dataset.def === defId));
    radio.tabIndex = row.dataset.def === reachable ? 0 : -1;
  }
}

function drawSelect(select, ids, chosen) {
  keyed(select, ids, { key: (id) => id, html: (id) => `<option value="${esc(id)}">${esc(id)}</option>` });
  select.value = ids.includes(chosen) ? chosen : '';
}

function drawRepoBox(meta) {
  const { open } = state.repoAdds.new;
  const needed = !!meta && !meta.repos.length && !state.newRun.added;
  const shown = state.canConfigure && (open || needed);
  $('#startRepoAdd').hidden = !shown;
  $('#startAddRepo').hidden = !state.canConfigure || shown;
  $('#startAddClose').hidden = needed;
  $('#startRepoHint').hidden = state.repoAdds.new.picker !== null;
  drawRepoAdd('new', { disabled: false });
}

function drawStart() {
  const { starting, error, holders } = state.newRun;
  lock($('#startGo'), startBody() === null);
  setText($('#startGo'), t(starting ? 'start.going' : 'start.go'));
  const held = holders.flatMap((id) => state.runs[id] ?? []);
  const why = held.length ? t('start.held') : error && t('start.failed', { reason: wordsOf(error) });
  $('#startError').hidden = !error;
  setText($('#startWhy'), why || '');
  keyed($('#startHolders'), held, {
    key: ({ id }) => id, html: ({ id, title }) => `<button class="txt" type="button" data-run="${esc(id)}">${esc(title || id)}</button>`,
  });
}

export function drawNewRoutine() {
  if (state.view !== 'new') return;
  needMeta();
  const { routineMeta } = state;
  const meta = routineMeta.value;
  if (meta) fillChoices(meta);
  drawNotes(routineMeta);
  drawChoices(meta?.flows ?? []);
  drawRepoBox(meta);
  const { repoId, docDirId, docsShown } = state.newRun;
  drawSelect($('#startRepo'), meta?.repos ?? [], repoId);
  $('#startRepo').hidden = !meta?.repos.length;
  drawSelect($('#startDoc'), meta?.docDirs ?? [], docDirId);
  $('#startDocs').hidden = !(meta?.docDirs.length > (docsShown ? 0 : 1));
  drawStart();
}

// What was refused belongs to what was chosen then.
function choose(choice) {
  Object.assign(state.newRun, choice, { error: null, holders: [] });
  refresh('new');
}

function openRun(id) {
  if (selectRun(id)) $('#runDock').focus({ preventScroll: true });
}

async function start() {
  const { newRun } = state;
  const body = startBody();
  if (!body) return;
  Object.assign(newRun, { starting: true, error: null, holders: [] });
  refresh('new');
  const { run, error = null, runs = [] } = await request('/api/flows/runs', body);
  Object.assign(newRun, { starting: false, error, holders: runs });
  const box = $('#startRequest');
  if (!error) {
    saveLast(body);
    newRun.docsShown = false;
    if (box.value === body.instruction) box.value = '';
  }
  refresh('new');
  const isHere = state.view === 'new' && !$('#newRoutine').hidden && !state.reader;
  if (!error && state.runsOffered && isHere && !isWriting()) openRun(run.id);
}

async function addRepo(body, isDropped) {
  const { newRun, repoAdds, routineMeta } = state;
  newRun.repoChosen = false;
  const answer = await request('/api/settings/features/flow/repos', body);
  // Whoever typed one that is there already wanted to use it. Of several that were picked none has been added then.
  const ids = answer.error ? body.path !== undefined && answer.id !== undefined && [answer.id] : answer.ids;
  if (!ids) return answer;
  if (!isDropped()) {
    if (!newRun.repoChosen) choose({ repoId: null, added: ids });
    repoAdds.new.open = false;
  }
  // A read that goes on is followed by another one: the hub tells of the change before it answers.
  if (!routineMeta.reading && !ids.every((id) => routineMeta.value?.repos.includes(id))) routineMeta.outdated = true;
  refresh('new');
  // Whoever has opened the box again meanwhile is writing in it.
  if (!isDropped() && [document.body, ...$('#startRepoAdd').querySelectorAll('*')].includes(document.activeElement)) {
    $($('#startRepo').hidden ? '#startAddRepo' : '#startRepo').focus();
  }
  return { ids };
}

function closeRepoAdd() {
  dropRepoAdd('new');
  $('#startAddRepo').focus();
}

function moveChoice(event) {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
  if (!step || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !event.target.matches('[role="radio"]')) return;
  event.preventDefault();
  const radios = [...$('#startRoutines').querySelectorAll('[role="radio"]:not([aria-disabled])')];
  if (!radios.length) return;
  const at = radios.indexOf(event.target);
  const radio = radios[(Math.max(at, step > 0 ? -1 : 0) + step + radios.length) % radios.length];
  choose({ defId: radio.parentNode.dataset.def });
  radio.focus();
}

export function initNewRoutine() {
  onView('new', () => {
    if (state.routineMeta.error) state.routineMeta.outdated = true;
    state.newRun.recheck = true;
    refresh('new');
  });
  initRepoAdd('new', { root: $('#startRepoAdd'), saved: () => [], add: addRepo });
  $('#startRequest').addEventListener('input', drawStart);
  $('#startRoutines').addEventListener('click', ({ target }) => {
    if (target.closest('[data-settings]')) return void openSettings('routine');
    const radio = target.closest('[role="radio"]:not([aria-disabled])');
    if (radio) choose({ defId: radio.parentNode.dataset.def });
  });
  $('#startRoutines').addEventListener('keydown', moveChoice);
  $('#startSettings').addEventListener('click', () => openSettings('routine'));
  $('#startAddRepo').addEventListener('click', () => {
    state.repoAdds.new.open = true;
    refresh('new');
    state.repoAdds.new.parts.path.focus();
  });
  $('#startAddClose').addEventListener('click', closeRepoAdd);
  $('#startRepo').addEventListener('change', ({ target }) => choose({ repoId: target.value, added: null, repoChosen: true }));
  $('#startDoc').addEventListener('change', ({ target }) => choose({ docDirId: target.value }));
  $('#startGo').addEventListener('click', start);
  $('#startHolders').addEventListener('click', ({ target }) => {
    const id = target.closest('[data-run]')?.dataset.run;
    if (id !== undefined) openRun(id);
  });
}
