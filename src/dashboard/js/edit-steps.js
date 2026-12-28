import { $, keyed, setText } from './dom.js';
import { changeEdit, syncEdit } from './edit.js';
import {
  insertStep, issueRows, KINDS, lanesOf, moveStep, newNode, nodeErrorMap, removeStep, renameLane, reservedNodes, reworkNote, reworkProblem,
  shiftStep,
} from './edit-model.js';
import { isPush } from './flow-model.js';
import { implementText, kindName, stepRoleText } from './flow-text.js';
import { t } from './i18n.js';
import { refresh } from './render.js';
import { state } from './state.js';
import { esc } from './text.js';
import { setRail } from './views.js';

export const PLUS = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>';

// Ids are free text, which a selector would have to escape.
const stepButton = (id) => [...document.querySelectorAll('#editLanes [data-step]')].find((button) => button.dataset.step === id);
const laneName = (index) => $(`#editLanes [data-lane="${index}"] .lane-name`);
const opener = (adding) => $(adding === 'end' ? '#addPhase' : `#editLanes [data-lane="${adding}"] .lane-add`);
const laneOf = (el) => Number(el.closest('[data-lane]').dataset.lane);

export function focusStep(id, options) {
  stepButton(id)?.focus(options);
}

const laneHtml = ({ index }) => `<div class="lane" role="group" data-lane="${index}"><div class="lane-title"></div><ol class="blocks"></ol>
  <div class="adds"><button class="lane-add" type="button">${PLUS}</button><div></div></div></div>`;

const titleHtml = (isOpen) => (isOpen
  ? '<div class="lane-form"><input class="field" id="laneName" type="text" aria-describedby="laneWhy" autocomplete="off" spellcheck="false"><button class="btn" id="laneApply" type="button"></button><button class="btn bare" id="laneCancel" type="button"></button><p class="set-error" id="laneWhy" role="alert"></p></div>'
  : '<button class="lane-name" type="button"></button>');

const kindsHtml = () => `<div class="kinds" role="group" aria-label="${esc(t('lane.pickKind'))}">${KINDS.map((kind) => `<button class="btn" type="button" data-kind="${kind}">${esc(kindName(kind))}</button>`).join('')}</div>`;

function stepHtml({ edit, node, level, reason }) {
  const how = isPush(node) ? t('how.push') : node.kind === 'implement' ? implementText(node) : reworkNote(edit, node);
  const what = [kindName(node.kind), how].filter(Boolean).join(' · ');
  const who = node.kind === 'approve' ? '' : stepRoleText(node);
  const flaw = level && [t(`lane.${level}`), reason].filter(Boolean).join(' · ');
  return `<li><button class="block ${esc(node.kind)}" type="button" draggable="true" data-step="${esc(node.id)}" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Delete"><b>${esc(node.label || node.id)}</b><span>${esc(what)}</span>${who ? `<span>${esc(who)}</span>` : ''}${flaw ? `<span class="flaw ${level}">${esc(flaw)}</span>` : ''}</button></li>`;
}

// What is wrong with the steps back is known at once, the rest since the last save.
function stepsOf(edit) {
  const levels = nodeErrorMap(edit.errors, edit.warnings);
  const issues = issueRows(edit.errors, edit.warnings, edit.nodes);
  return new Map(edit.nodes.map((node) => {
    const problem = reworkProblem(edit, node);
    const level = problem ? 'error' : levels[node.id];
    const reason = problem || issues.find((issue) => issue.nodeId === node.id && issue.level === level)?.text;
    return [node.id, { edit, node, level, reason }];
  }));
}

function drawAdding(box, place, adding) {
  const isOpen = adding === place;
  box.firstElementChild.setAttribute('aria-expanded', String(isOpen));
  keyed(box.lastElementChild, isOpen ? ['kinds'] : [], { key: String, html: kindsHtml });
}

function drawTitle(box, name, index, lane) {
  const isOpen = lane?.index === index;
  keyed(box, [isOpen], { key: String, html: titleHtml });
  if (!isOpen) {
    const button = box.firstElementChild;
    button.title = t('lane.rename');
    setText(button, name || t('lane.unnamed'));
    return;
  }
  const input = $('#laneName');
  input.setAttribute('aria-label', t('lane.name'));
  input.setAttribute('aria-invalid', String(lane.error));
  if (input.value !== lane.text) input.value = lane.text;
  setText($('#laneApply'), t('lane.apply'));
  setText($('#laneCancel'), t('common.cancel'));
  setText($('#laneWhy'), lane.error ? renameLane(state.editor.edit, index, lane.text).error ?? '' : '');
}

// "Name it" stands on the button of a phase without a name, and tells nothing about the phase.
function spokenName(lanes, index) {
  if (lanes[index].name) return lanes[index].name;
  const isOnly = lanes.filter(({ name }) => !name).length === 1;
  return isOnly ? t('lane.noName') : `${t('lane.noName')} ${index + 1}`;
}

function drawLane(row, lanes, index, steps) {
  const { name, ids } = lanes[index];
  const { node, lane, adding } = state.editor;
  const spoken = spokenName(lanes, index);
  const [title, blocks, adds] = row.children;
  row.classList.toggle('naming', lane?.index === index);
  row.setAttribute('aria-label', spoken);
  drawTitle(title, name, index, lane);
  blocks.style.setProperty('--steps', ids.length);
  keyed(blocks, ids.map((id) => steps.get(id)), { key: (step) => step.node.id, html: stepHtml });
  for (const { firstElementChild: button } of blocks.children) button.setAttribute('aria-pressed', String(button.dataset.step === node));
  adds.firstElementChild.setAttribute('aria-label', t('lane.addStep', { phase: spoken }));
  drawAdding(adds, index, adding);
}

export function drawSteps() {
  const { edit, node, adding, drag } = state.editor;
  // A browser ends the dragging when the dragged element is replaced.
  if (drag) return;
  const root = $('#editSteps');
  const held = root.contains(document.activeElement) ? document.activeElement : null;
  for (const el of root.querySelectorAll('.dragging, .drop')) el.classList.remove('dragging', 'drop');
  const lanes = edit ? lanesOf(edit) : [];
  const steps = edit ? stepsOf(edit) : null;
  root.hidden = !edit;
  keyed($('#editLanes'), lanes.map((lane, index) => ({ index })), { key: ({ index }) => index, html: laneHtml });
  [...$('#editLanes').children].forEach((row, index) => drawLane(row, lanes, index, steps));
  drawAdding($('#addPhase').parentElement, 'end', adding);
  // An element that is only moved to another place loses the focus as well, and the keys of a step work from the step alone.
  if (held && (document.activeElement !== held || !edit)) (stepButton(held.dataset.step) ?? stepButton(node) ?? $('#editNew')).focus({ preventScroll: true });
}

function openStepColumn() {
  setRail(true);
  $('#railBody').scrollTop = 0;
  if (!state.railOpen) return;
  // The button may be another one by the time the column is closed.
  state.railOpener = { focus: () => focusStep(state.editor.node) };
  $('#railClose').focus();
}

export function chooseStep(id) {
  changeEdit({}, id);
  openStepColumn();
}

// Whoever changes steps calls this first, and stops when it returns false: the open name cannot be applied. It leaves out
// syncEdit(), which could replace the edit that the caller is about to change.
export function applyLaneName() {
  const { edit, lane } = state.editor;
  if (!edit || lane === null) return true;
  const { error, nodes } = renameLane(edit, lane.index, lane.text);
  if (error) {
    lane.error = true;
    refresh('editor');
    $('#laneName').focus();
    return false;
  }
  edit.nodes = nodes;
  state.editor.lane = null;
  refresh('editor');
  return true;
}

function openLaneName(index) {
  if (!applyLaneName()) return;
  state.editor.lane = { index, text: lanesOf(state.editor.edit)[index].name, error: false };
  refresh('editor');
  $('#laneName').focus();
  $('#laneName').select();
}

function closeLaneName(apply) {
  const { index } = state.editor.lane;
  if (apply) {
    if (!applyLaneName()) return;
  } else {
    state.editor.lane = null;
    refresh('editor');
  }
  laneName(index)?.focus({ preventScroll: true });
  syncEdit();
}

function updateSteps(change, id) {
  changeEdit(change, id);
  focusStep(id);
}

export function removeChosen(id) {
  const { edit } = state.editor;
  if (edit.nodes.length <= 1 || !applyLaneName()) return;
  const at = edit.nodes.findIndex((node) => node.id === id);
  const next = edit.nodes[at + 1] ?? edit.nodes[at - 1];
  updateSteps(removeStep(edit, id), next.id);
}

function toggleKinds(place) {
  const { editor } = state;
  editor.adding = editor.adding === place ? null : place;
  refresh('editor');
  if (editor.adding === null) return;
  const menu = $('#editSteps .kinds');
  menu.scrollIntoView({ block: 'nearest' });
  menu.firstElementChild.focus({ preventScroll: true });
}

function closeKinds() {
  state.editor.adding = null;
  refresh('editor');
}

function addStep(kind) {
  const { editor } = state;
  const { edit, adding } = editor;
  if (!applyLaneName()) return;
  const node = newNode(kind, reservedNodes(edit), state.routineMeta.value?.combos);
  const after = adding === 'end' ? null : lanesOf(edit)[adding].ids.at(-1);
  editor.adding = null;
  updateSteps(insertStep(edit, node, after), node.id);
  openStepColumn();
}

function press({ target }) {
  const button = target.closest('button');
  if (!button) return;
  if (button.dataset.step !== undefined) chooseStep(button.dataset.step);
  else if (button.dataset.kind) addStep(button.dataset.kind);
  else if (button.id === 'addPhase') toggleKinds('end');
  else if (button.matches('.lane-add')) toggleKinds(laneOf(button));
  else if (button.matches('.lane-name')) openLaneName(laneOf(button));
  else closeLaneName(button.id === 'laneApply');
}

function pressKey(event) {
  const { target, key, altKey, repeat, isComposing } = event;
  const { editor } = state;
  if (target.id === 'laneName') {
    if (isComposing || (key !== 'Enter' && key !== 'Escape')) return;
    event.preventDefault();
    closeLaneName(key === 'Enter');
  } else if (target.dataset.step !== undefined && editor.drag === null) {
    const id = target.dataset.step;
    const dir = altKey ? { ArrowLeft: -1, ArrowRight: 1 }[key] : undefined;
    if (dir) {
      event.preventDefault();
      if (applyLaneName()) updateSteps(shiftStep(editor.edit, id, dir), id);
    } else if (key === 'Delete') {
      event.preventDefault();
      if (!repeat) removeChosen(id);
    }
  }
}

// Where a step that is let go over this element goes, and what shows it
function dropPlace(target) {
  const step = target.closest('.blocks li')?.firstElementChild;
  if (step) return step.dataset.step === state.editor.drag.id ? null : { el: step, before: step.dataset.step };
  const row = target.closest('.lane-title') ? null : target.closest('.lane');
  return row && { el: row.querySelector('.lane-add'), endOf: laneOf(row) };
}

function markDrop(el) {
  const marked = $('#editLanes .drop');
  if (marked === (el ?? null)) return;
  marked?.classList.remove('drop');
  el?.classList.add('drop');
}

function endDrag(place) {
  const { editor } = state;
  if (editor.drag === null) return;
  const { id } = editor.drag;
  editor.drag = null;
  if (place) updateSteps(moveStep(editor.edit, id, place), id);
  else refresh('editor');
  syncEdit();
}

function initDragging() {
  const lanes = $('#editLanes');
  lanes.addEventListener('dragstart', (event) => {
    const { target, dataTransfer } = event;
    if (target.dataset?.step === undefined) return;
    if (state.editor.lane !== null) {
      // Closing the box moves the steps away from under the pointer, so only the next drag can go on.
      event.preventDefault();
      if (applyLaneName()) syncEdit();
      return;
    }
    state.editor.drag = { id: target.dataset.step };
    target.classList.add('dragging');
    dataTransfer.effectAllowed = 'move';
    dataTransfer.setData('text/plain', target.dataset.step);
  });
  lanes.addEventListener('dragover', (event) => {
    if (state.editor.drag === null) return;
    const place = dropPlace(event.target);
    markDrop(place?.el);
    if (!place) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  lanes.addEventListener('dragleave', ({ relatedTarget }) => { if (!relatedTarget || !lanes.contains(relatedTarget)) markDrop(null); });
  lanes.addEventListener('drop', (event) => {
    if (state.editor.drag === null) return;
    event.preventDefault();
    endDrag(dropPlace(event.target));
  });
  lanes.addEventListener('dragend', () => endDrag());
  addEventListener('blur', () => endDrag());
}

export function initEditSteps() {
  const root = $('#editSteps');
  root.addEventListener('click', press);
  root.addEventListener('keydown', pressKey);
  root.addEventListener('input', ({ target }) => {
    if (target.id !== 'laneName') return;
    Object.assign(state.editor.lane, { text: target.value, error: false });
    refresh('editor');
  });
  const closeOutside = ({ target }) => {
    const { adding } = state.editor;
    if (adding !== null && !target.closest?.('.kinds') && !opener(adding)?.contains(target)) closeKinds();
  };
  document.addEventListener('pointerdown', closeOutside, true);
  document.addEventListener('focusin', closeOutside);
  // Not on the list: a press on its edge takes the focus to the page.
  document.addEventListener('keydown', (event) => {
    const { view, editor: { adding } } = state;
    if (event.key !== 'Escape' || adding === null || view !== 'routines') return;
    event.preventDefault();
    closeKinds();
    opener(adding)?.focus();
  });
  initDragging();
}
