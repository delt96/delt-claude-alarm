import { $, keyed, setText } from './dom.js';
import { mainPathOf, nodeOf, rolesOfNode } from './flow-model.js';
import { runBlockedReasons } from './flow-rules.js';
import { stepRoleText } from './flow-text.js';
import { t } from './i18n.js';
import { drawPhotos, idsOf, photosReady, startPlace, takePhotoClick, withoutSent } from './photos.js';
import { lock } from './presses.js';
import { refresh } from './render.js';
import { drawRepoAdd, dropRepoAdd, initRepoAdd } from './repo-add.js';
import { request, wordsOf } from './request.js';
import { needMeta } from './routine-meta.js';
import { routineName, selectRun } from './runs.js';
import { isWriting } from './sessions.js';
import { groupRefusal, openSettings, passFocus } from './settings.js';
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

function saveLast(last) {
  try { localStorage.setItem(LAST_STORAGE_KEY, JSON.stringify(last)); } catch {}
}

const groupsOf = (meta) => meta?.repoGroups ?? [];
const checkedRepos = () => state.newRun.repoIds ?? [];
// In the order of the list, whatever was checked first: the first one stands for the run.
const inListOrder = (meta, ids) => meta.repos.filter((id) => ids.includes(id));
const isSameSet = (a, b) => a.length === b.length && a.every((id) => b.includes(id));

// Both what is shown as pressed and the name that is sent
function chosenGroup(meta) {
  const group = groupsOf(meta).find(({ id }) => id === state.newRun.groupId);
  return group && isSameSet(group.repoIds, checkedRepos()) ? group : null;
}

// Only what has not been chosen yet is filled in: a push must not turn the choice into another one right before Start.
function fillChoices(meta) {
  const { newRun, routineMeta } = state;
  if (newRun.docDirId !== null && !meta.docDirs.includes(newRun.docDirId)) newRun.docsShown = true;
  if (!routineMeta.outdated && !routineMeta.reading) {
    if (!routineMeta.error) {
      newRun.added = [];
      if (!groupsOf(meta).some(({ id }) => id === newRun.groupId)) newRun.groupId = null;
      if (newRun.recheck) dropGoneChoices(meta);
    }
    // After a failed read this is over too: the next one can come with a push, right before Start.
    newRun.recheck = false;
  }
  const last = readLast();
  const first = (ids, wanted) => (ids.includes(wanted) ? wanted : ids[0] ?? null);
  newRun.defId ??= first(startableIds(meta), last.defId);
  if (!newRun.repoIds && meta.repos.length) {
    const before = inListOrder(meta, Array.isArray(last.repoIds) ? last.repoIds : [last.repoId]);
    newRun.repoIds = before.length ? before : [meta.repos[0]];
    if (groupsOf(meta).some(({ id }) => id === last.groupId)) newRun.groupId ??= last.groupId;
  }
  newRun.docDirId ??= first(meta.docDirs, last.docDirId);
}

function dropGoneChoices(meta) {
  const { newRun } = state;
  if (!startableIds(meta).includes(newRun.defId)) newRun.defId = null;
  const left = inListOrder(meta, checkedRepos());
  if (left.length < checkedRepos().length) Object.assign(newRun, left.length ? { repoIds: left } : { repoIds: null, repoChosen: false });
  if (!meta.docDirs.includes(newRun.docDirId)) newRun.docDirId = null;
}

// Not one that was just added: the list that holds it has not been read yet.
const isGone = (id) => !state.newRun.added.includes(id) && !state.routineMeta.value.repos.includes(id);

// Why the checked repositories cannot start. With several these are the rules of multiProblems() in src/flow/engine.ts.
function repoProblems(meta) {
  if (!meta?.repos.length) return [];
  const ids = checkedRepos();
  if (!ids.length) return [t('routine.groupNoRepo')];
  const gone = ids.filter(isGone);
  const problems = gone.length ? [t('start.repoGone', { ids: gone.join(', ') })] : [];
  if (ids.length < 2) return problems;
  const alike = ids.filter((id) => ids.some((other) => other !== id && other.toLowerCase() === id.toLowerCase()));
  if (alike.length) problems.push(t('start.sameFolder', { ids: alike.join(', ') }));
  const { def } = meta.flows.find(({ id }) => id === state.newRun.defId) ?? {};
  // Also a step that is not on the way from the start: a later one can send the run back to it.
  const loops = (def?.nodes ?? []).filter(({ kind, implement }) => kind === 'implement' && implement?.mode === 'loop');
  if (loops.length) problems.push(t('start.loopOneRepo', { steps: loops.map(({ id, label }) => label || id).join(', ') }));
  return problems;
}

// What Start would send, or null while it cannot start
function startBody() {
  const { newRun: { defId, docDirId, starting, recheck, photos }, routineMeta: { value: meta, reading } } = state;
  const instruction = $('#startRequest').value;
  if (starting || (recheck && reading) || !meta || !instruction.trim() || !startableIds(meta).includes(defId) || !photosReady(photos)) return null;
  const attached = photos.length ? { photos: idsOf(photos) } : {};
  const repoIds = inListOrder(meta, checkedRepos());
  // One that was just added is not in the list yet.
  if (!repoIds.length || repoIds.length < checkedRepos().length || repoProblems(meta).length) return null;
  if (!meta.docDirs.includes(docDirId)) return null;
  if (repoIds.length === 1) return { defId, instruction, repoId: repoIds[0], docDirId, ...attached };
  const group = chosenGroup(meta);
  return { defId, instruction, repoIds, ...(group && { repoGroupName: group.name }), docDirId, ...attached };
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
  const needed = !!meta && !meta.repos.length && !state.newRun.added.length;
  const shown = state.canConfigure && (open || needed);
  $('#startRepoAdd').hidden = !shown;
  $('#startAddRepo').hidden = !state.canConfigure || shown;
  $('#startAddClose').hidden = needed;
  $('#startRepoHint').hidden = state.repoAdds.new.picker !== null;
  drawRepoAdd('new', { disabled: false });
}

function drawGroups(meta) {
  const groups = groupsOf(meta);
  const chosen = chosenGroup(meta);
  $('#startGroupRow').hidden = !groups.length;
  const list = $('#startGroups');
  // What can change is not in the markup, so that a button keeps the focus.
  keyed(list, groups, { key: ({ id }) => id, html: ({ id }) => `<button class="btn" type="button" data-group="${esc(id)}"></button>` });
  [...list.children].forEach((button, i) => {
    setText(button, groups[i].name);
    button.title = groups[i].repoIds.join(', ');
    button.setAttribute('aria-pressed', String(groups[i] === chosen));
  });
}

function drawRepos(meta) {
  const ids = checkedRepos();
  const list = $('#startRepos');
  keyed(list, meta?.repos ?? [], {
    key: (id) => id, html: (id) => `<label><input type="checkbox" data-pick="${esc(id)}"><span>${esc(id)}</span></label>`,
  });
  for (const box of list.querySelectorAll('input')) box.checked = ids.includes(box.dataset.pick);
}

function drawNaming(meta) {
  const { naming } = state.newRun;
  const ids = checkedRepos();
  const saving = !!naming?.saving;
  const isNew = state.canConfigure && ids.length > 1 && !groupsOf(meta).some(({ repoIds }) => isSameSet(repoIds, ids));
  const complete = !!meta && ids.every((id) => meta.repos.includes(id));
  $('#startSaveGroup').hidden = !isNew || !complete || !!naming;
  $('#startGroupForm').hidden = !naming || !(isNew || saving);
  setText($('#startGroupError'), wordsOf(naming?.error));
  lock($('#startGroupName'), saving);
  lock($('#startGroupSave'), saving || !complete || !$('#startGroupName').value.trim());
  lock($('#startGroupCancel'), saving);
}

function drawBusy() {
  const ids = checkedRepos();
  const busy = Object.values(state.runs)
    .filter(({ finishedAt, repoId, repoIds = [repoId] }) => finishedAt === undefined && repoIds.some((id) => ids.includes(id)));
  $('#startBusy').hidden = !busy.length;
  keyed($('#startBusyRuns'), busy, {
    key: ({ id }) => id, html: ({ id, title }) => `<button class="txt" type="button" data-run="${esc(id)}">${esc(title || id)}</button>`,
  });
}

function drawAttached() {
  const { photos, photoNotices } = state.newRun;
  const root = $('#startPhotos');
  drawPhotos(root, photos, { notices: photoNotices });
  root.hidden = !state.canAttachPhotos && !photos.length && !photoNotices.length;
}

function drawStart() {
  const { starting, error } = state.newRun;
  lock($('#startGo'), startBody() === null);
  setText($('#startGo'), t(starting ? 'start.going' : 'start.go'));
  keyed($('#startBlocked'), repoProblems(state.routineMeta.value), { key: (problem) => problem, html: (problem) => `<p>${esc(problem)}</p>` });
  $('#startError').hidden = !error;
  setText($('#startError'), error ? t('start.failed', { reason: wordsOf(error) }) : '');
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
  drawGroups(meta);
  drawRepos(meta);
  drawNaming(meta);
  drawBusy();
  drawAttached();
  const { docDirId, docsShown } = state.newRun;
  drawSelect($('#startDoc'), meta?.docDirs ?? [], docDirId);
  $('#startDocs').hidden = !(meta?.docDirs.length > (docsShown ? 0 : 1));
  drawStart();
}

// What was refused belongs to what was chosen then.
function choose(choice) {
  const { newRun } = state;
  Object.assign(newRun, choice, { error: null });
  if (choice.repoIds && newRun.naming) newRun.naming.error = null;
  refresh('new');
}

function checkRepo({ checked, dataset: { pick } }) {
  const others = checkedRepos().filter((id) => id !== pick && !isGone(id));
  choose({ repoIds: checked ? [...others, pick] : others, repoChosen: true });
}

function pressGroup(id) {
  const { repoIds } = groupsOf(state.routineMeta.value).find((group) => group.id === id);
  choose({ repoIds: [...repoIds], groupId: id, repoChosen: true, added: [], naming: null });
}

function openNaming() {
  state.newRun.naming = { saving: false, error: null };
  $('#startGroupName').value = '';
  refresh('new');
  $('#startGroupName').focus();
}

function closeNaming() {
  state.newRun.naming = null;
  refresh('new');
  passFocus($('#startSaveGroup'));
}

async function saveGroup() {
  const { newRun, routineMeta } = state;
  const { naming } = newRun;
  const name = $('#startGroupName').value.trim();
  const repoIds = inListOrder(routineMeta.value, checkedRepos());
  Object.assign(naming, { saving: true, error: null });
  refresh('new');
  const { id, error } = await request('/api/settings/features/flow/repo-groups', { name, repoIds });
  Object.assign(naming, { saving: false, error: error ? groupRefusal(error) : null });
  if (error) return refresh('new');
  const meta = routineMeta.value;
  // Shown at once. The list that is read next has it as the hub keeps it.
  if (!groupsOf(meta).some((group) => group.id === id)) meta.repoGroups = [...groupsOf(meta), { id, name, repoIds }];
  routineMeta.outdated = true;
  // Whoever has pressed a group meanwhile has chosen that one.
  if (newRun.naming !== naming) return refresh('new');
  Object.assign(newRun, { naming: null, groupId: id, repoChosen: true });
  refresh('new');
  const button = [...$('#startGroups').children].find(({ dataset }) => dataset.group === id);
  if (button) passFocus(button);
}

function openRun(id) {
  if (selectRun(id)) $('#runDock').focus({ preventScroll: true });
}

async function start() {
  const { newRun } = state;
  const body = startBody();
  if (!body) return;
  const { photoNotices } = newRun;
  const last = { defId: body.defId, repoIds: body.repoIds ?? [body.repoId], groupId: newRun.groupId, docDirId: body.docDirId };
  Object.assign(newRun, { starting: true, error: null });
  refresh('new');
  const { run, error = null } = await request('/api/flows/runs', body);
  Object.assign(newRun, { starting: false, error });
  const box = $('#startRequest');
  if (!error) {
    saveLast(last);
    newRun.docsShown = false;
    if (box.value === body.instruction) box.value = '';
    newRun.photos = withoutSent(newRun.photos, body.photos ?? []);
    newRun.photoNotices = newRun.photoNotices.filter((notice) => !photoNotices.includes(notice));
  }
  refresh('new');
  const isHere = state.view === 'new' && !$('#newRoutine').hidden && !state.reader;
  if (!error && state.runsOffered && isHere && !isWriting()) openRun(run.id);
}

async function addRepo(body, isDropped) {
  const { newRun, repoAdds, routineMeta } = state;
  const answer = await request('/api/settings/features/flow/repos', body);
  // Whoever typed one that is there already wanted to use it. Of several that were picked none has been added then.
  const ids = answer.error ? body.path !== undefined && answer.id !== undefined && [answer.id] : answer.ids;
  if (!ids) return answer;
  // A read that goes on is followed by another one: the hub tells of the change before it answers.
  if (!routineMeta.reading && !ids.every((id) => routineMeta.value?.repos.includes(id))) routineMeta.outdated = true;
  if (!isDropped()) {
    // What nobody has chosen, but was only filled in, gives way.
    const before = newRun.repoChosen ? checkedRepos().filter((id) => !isGone(id)) : [];
    repoAdds.new.open = false;
    choose({ repoIds: [...new Set([...before, ...ids])], added: [...newRun.added, ...ids], repoChosen: true });
  }
  refresh('new');
  // Whoever has opened the box again meanwhile is writing in it.
  if (!isDropped() && [document.body, ...$('#startRepoAdd').querySelectorAll('*')].includes(document.activeElement)) {
    const box = [...$('#startRepos').querySelectorAll('input')].find(({ dataset }) => ids.includes(dataset.pick));
    (box ?? $('#startAddRepo')).focus();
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
  $('#startPhotos').addEventListener('click', (event) => takePhotoClick(event, startPlace()));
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
  $('#startGroups').addEventListener('click', ({ target }) => {
    const id = target.closest('[data-group]')?.dataset.group;
    if (id !== undefined) pressGroup(id);
  });
  $('#startRepos').addEventListener('change', ({ target }) => checkRepo(target));
  $('#startSaveGroup').addEventListener('click', openNaming);
  $('#startGroupName').addEventListener('input', () => {
    // A composition that is broken off by hiding the box still ends with an input.
    if (state.newRun.naming) state.newRun.naming.error = null;
    refresh('new');
  });
  $('#startGroupName').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !event.repeat) $('#startGroupSave').click();
  });
  $('#startGroupSave').addEventListener('click', saveGroup);
  $('#startGroupCancel').addEventListener('click', closeNaming);
  $('#startDoc').addEventListener('change', ({ target }) => choose({ docDirId: target.value }));
  $('#startGo').addEventListener('click', start);
  $('#startBusyRuns').addEventListener('click', ({ target }) => {
    const id = target.closest('[data-run]')?.dataset.run;
    if (id !== undefined) openRun(id);
  });
}
