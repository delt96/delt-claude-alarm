import { $, keyed, setText } from './dom.js';
import { changeEdit, changeNode, FIELDS } from './edit.js';
import { aiStarts, hasWorkBefore, issueRows, lanesOf, reworkProblem, reworkTargets, setRework, shiftStep, splitLane, withLineRework } from './edit-model.js';
import { checkHtml, labeled, numberHtml, selectHtml } from './edit-fields.js';
import {
  applyMaxFixes, drawPanel, fillImplement, implementList, implementRows, implementValue, MAX_FIXES, shownCommand, wireImplement,
} from './edit-implement.js';
import { fillJob, jobInstructionHtml, jobPushHtml } from './edit-job.js';
import { refreshRoles, rolesHtml, wireRoles } from './edit-roles.js';
import {
  addReviewer, applyFormValue, applyRetryCount, applyRoles, formFieldsFor, formNumberValue, MAX_REVIEWERS, onFailModes, removeReviewer,
} from './edit-setup.js';
import { applyLaneName, removeChosen } from './edit-steps.js';
import { isPush, nodeOf, orderedNodes, reviewersOf, reviewTargetOf, rolesOfNode, stepsBefore } from './flow-model.js';
import { kindName, reviewTargetText } from './flow-text.js';
import { t } from './i18n.js';
import { lock, onceEnterIsUp } from './presses.js';
import { register } from './render.js';
import { CROSS } from './sessions.js';
import { state } from './state.js';
import { esc } from './text.js';
import { setRail } from './views.js';

const CHOICES = 'select, input[type="checkbox"]';
const FAIL_NAMES = { ask: 'onfail.ask', retry: 'form.retry', skip: 'onfail.skip' };

const isChoice = (el) => el.matches(CHOICES);
const chosenNode = () => {
  const { edit, node } = state.editor;
  return edit ? nodeOf(edit, node) : undefined;
};

function reviewerHtml(i, count) {
  const name = t('form.reviewer', { n: i + 1 });
  const remove = esc(t('form.removeReviewer', { n: i + 1 }));
  const button = count > 1 ? `<button class="icon" type="button" data-reviewer="${i}" title="${remove}" aria-label="${remove}">${CROSS}</button>` : '';
  return `<div class="f"><div class="f-top">${esc(name)}${button}</div>${rolesHtml(i ? `review.more[${i - 1}]` : 'roles', name)}</div>`;
}

function reviewerRows(edit, node) {
  const { length } = reviewersOf(node);
  const note = length > 1 && node.review.reworkTo ? `<p class="muted">${esc(t(edit.conductor ? 'form.conductorRules' : 'form.anyRejects'))}</p>` : '';
  return [
    ...Array.from({ length }, (_, i) => [`reviewer${i}`, reviewerHtml(i, length)]),
    ['reviewers', `<div class="reviewers"><button class="txt" type="button" data-reviewer="add"${length >= MAX_REVIEWERS ? ' disabled' : ''}>${esc(t('form.addReviewer'))}</button>${note}</div>`],
  ];
}

const whoHtml = (note) => `<div class="f"><span>${esc(t('form.who'))}</span>${rolesHtml('roles', t('form.who'))}${note ? `<p class="muted">${esc(t(note))}</p>` : ''}</div>`;

// The state of a switch in Settings, only to be read. access: its name in the answer of the hub.
const accessHtml = (access, name, note) => `<div class="f"><span>${esc(t(name))}</span><b data-access="${access}"></b><p class="muted">${esc(t(note))}</p></div>`;

function targetHtml(edit, node) {
  return selectHtml('review.target', t('form.reads'), [
    { value: 'artifact', text: reviewTargetText(edit, node, 'artifact') },
    { value: 'diff', text: reviewTargetText(edit, node, 'diff'), disabled: !stepsBefore(edit, node).some(({ kind }) => kind === 'implement') },
  ]);
}

const reworkOf = (node) => node.review?.reworkTo || node.approve?.reworkTo || '';

function reworkHtml(edit, node) {
  const back = (id, label) => ({ value: id, text: t('form.backTo', { step: label || id }) });
  const targets = reworkTargets(edit, node).map(({ id, label }) => back(id, label));
  const none = node.kind === 'review' ? 'form.backNone' : hasWorkBefore(edit, node) ? 'form.backClosest' : 'lane.pickBack';
  const now = reworkOf(node);
  if (now && !targets.some(({ value }) => value === now)) {
    const step = nodeOf(edit, now);
    targets.push(step ? back(now, step.label) : { value: now, text: t('form.backRemoved') });
  }
  const problem = reworkProblem(edit, node);
  return `<div>${selectHtml('reworkTo', t('form.back'), [{ value: '', text: t(none) }, ...targets])}${problem ? `<p class="set-error">${esc(problem)}</p>` : ''}</div>`;
}

const toolHtml = (tool, key, look = '') => `<button class="btn${look}" type="button" data-tool="${tool}">${esc(t(key))}</button>`;

// Without the values: what is typed must not have its field made anew. fillFields() puts them in.
function rowsOf(edit, node) {
  const fields = formFieldsFor(node.kind, node);
  const has = (field) => fields.includes(field);
  const isReview = node.kind === 'review';
  const isJob = node.kind === 'job';
  const instruction = isJob ? [['instruction', jobInstructionHtml()]] : has('instruction') ? [['instruction', labeled(t('form.instruction'),
    `<textarea class="field" rows="3" data-field="instruction" placeholder="${esc(t('form.instructionHint'))}"></textarea>`)]] : [];
  const failure = [
    ['onFail', selectHtml('onFail.mode', t('form.onFail'), onFailModes(node.kind, node).map((mode) => ({ value: mode, text: t(FAIL_NAMES[mode]) })))],
    ...(node.onFail?.mode === 'retry' ? [['times', numberHtml('onFail.times', t('form.retryTimes'), '1')]] : []),
  ];
  return [
    ['label', labeled(t('form.name'), '<input class="field" type="text" data-field="label" autocomplete="off" spellcheck="false">')],
    ...(isReview ? reviewerRows(edit, node) : [
      ...(has('roles') && node.kind !== 'implement' ? [['who', whoHtml(isJob && 'issue.job_not_claude')]] : []),
      ...instruction, ...(has('job.push') ? [['push', jobPushHtml()]] : []), ...failure,
    ]),
    ...(has('chat.aiStarts') ? [['aiStarts', `<div>${checkHtml('chat.aiStarts', t('form.aiStarts'))}${node.chat?.aiStarts === undefined ? `<p class="muted">${esc(t('form.aiStartsUnset'))}</p>` : ''}</div>`]] : []),
    ...(has('write.plan') ? [['plan', checkHtml('write.plan', t('form.plan'))]] : []),
    ...(node.kind === 'implement' ? implementRows(node) : []),
    ...(has('review.target') ? [['target', targetHtml(edit, node)]] : []),
    ...(has('reworkTo') ? [['back', reworkHtml(edit, node)]] : []),
    ...(has('review.maxRework') ? [['maxBack', numberHtml('review.maxRework', t('form.maxBack'), t('form.usual', { n: 2 }))]] : []),
    ...(isReview ? [...instruction, ...failure] : []),
    ...(has('fullAccess') ? [['access', accessHtml('allowFullAccess', 'form.fullAccess', 'form.fullAccessNote')]] : []),
    ...(has('aiWork') ? [['access', accessHtml('allowAiWork', 'routine.aiWork', 'job.allowNote')]] : []),
    ['tools', `<div class="step-tools">${toolHtml('earlier', 'form.moveEarlier')}${toolHtml('later', 'form.moveLater')}${toolHtml('split', 'form.split')}${toolHtml('delete', 'form.deleteStep', ' bad')}</div>`],
  ].map(([key, html]) => ({ key: `${key} ${node.id}`, html }));
}

const commandsNow = () => state.routineMeta.value?.commands;

function valueOf(edit, node, field) {
  switch (field) {
    case 'label': return node.label ?? '';
    case 'instruction': return node.instruction ?? '';
    case 'onFail.mode': return node.onFail?.mode ?? 'ask';
    case 'chat.aiStarts': return aiStarts(edit, node);
    case 'write.plan': return node.write?.plan === true;
    case 'job.push': return isPush(node);
    case 'review.target': return reviewTargetOf(edit, node);
    case 'reworkTo': return reworkOf(node);
    case 'implement.mode': return node.implement?.mode ?? 'sequential';
    case 'implement.loop.command': return shownCommand(node, commandsNow());
    default: return formNumberValue(node, field);
  }
}

function put(el, value) {
  if (el.type === 'checkbox') el.checked = value;
  else if (el.value !== value) el.value = value;
}

function fillFields(box, edit, node, isOther) {
  for (const el of box.querySelectorAll('[data-field], [data-implement-edit]:not(button)')) {
    const { field, implementEdit } = el.dataset;
    if (isOther || isChoice(el) || el !== document.activeElement) put(el, field ? valueOf(edit, node, field) : implementValue(node, implementEdit));
  }
  fillImplement(box, node);
}

function drawIssues(edit, id) {
  const rows = issueRows(edit.errors, edit.warnings, edit.nodes).filter(({ nodeId }) => nodeId === id).map((row, i) => ({ ...row, i }));
  $('#stepIssues').hidden = !rows.length;
  keyed($('#stepIssues'), rows, { key: ({ i }) => i, html: ({ level, text }) => `<li class="${level}">${esc(t(`lane.${level}`))} · ${esc(text)}</li>` });
}

function drawAccess(box) {
  const el = box.querySelector('[data-access]');
  const allowed = el && state.editor.defs?.[el.dataset.access];
  if (el) setText(el, t(allowed === true ? 'info.on' : allowed === false ? 'info.off' : 'form.unknown'));
}

function drawTools(box, edit, id) {
  const at = orderedNodes(edit).findIndex((node) => node.id === id);
  const last = edit.nodes.length - 1;
  const locked = { earlier: at === 0, later: at === last, split: !lanesOf(edit).some(({ ids }) => ids.indexOf(id) > 0), delete: last === 0 };
  for (const button of box.querySelectorAll('[data-tool]')) lock(button, locked[button.dataset.tool]);
}

const controlKey = (el) => JSON.stringify([{ ...el.dataset }, el.closest('[data-role-field]')?.dataset.roleField]);

function keepControl(box, held) {
  if (!held || (held.isConnected && document.activeElement === held)) return;
  const key = controlKey(held);
  const same = [...box.querySelectorAll('button, input, select, textarea')].find((el) => !el.disabled && controlKey(el) === key);
  if (same) same.focus({ preventScroll: true });
  else if (!box.contains(document.activeElement)) $('#railBody').focus({ preventScroll: true });
}

function closePickers() {
  const { picking } = state.editor;
  for (const field of picking) if (field !== 'conductor.roles') picking.delete(field);
}

const isSameRoutine = (a, b) => a === b || (a.id === b.id && a.sourceId === b.sourceId && a.origin === b.origin);

// force: also with the focus in a field, where it otherwise waits until the focus has left it. It waits for a press too, which could miss
// its button.
function draw(force) {
  const { editor } = state;
  const { edit, node: id, formOf, roleDrag } = editor;
  const box = $('#stepForm');
  const raw = state.view === 'routines' ? chosenNode() : undefined;
  if (raw && roleDrag) return;
  const active = document.activeElement;
  const held = box.contains(active) ? active : null;
  box.hidden = !raw;
  if (!raw) {
    if (held && state.view === 'routines') $('#railBody').focus({ preventScroll: true });
    return;
  }
  const isOther = formOf?.edit !== edit || formOf.id !== id;
  if (isOther && (formOf?.id !== id || !isSameRoutine(formOf.edit, edit))) {
    closePickers();
    editor.tab = null;
  }
  if (isOther || !raw.implement?.tiers) editor.tierDraft = null;
  editor.formOf = { edit, id };
  const node = withLineRework(raw, edit.edges);
  setText($('#stepTitle'), node.label || node.id);
  setText($('#stepKind'), kindName(node.kind));
  drawIssues(edit, id);
  if (force || isOther || !(editor.rowsWait || held?.matches(FIELDS))) {
    // Replacing the field that is being written in would break off a syllable.
    const busy = (row) => !isOther && !!held && row.contains(held) && held.matches(FIELDS) && !isChoice(held);
    keyed($('#stepRows'), rowsOf(edit, node), { key: ({ key }) => key, html: ({ html }) => html, busy });
    if (node.kind === 'implement') drawPanel(box, node, { hasConductor: !!edit.conductor, commands: commandsNow(), busy });
  }
  fillFields(box, edit, node, isOther);
  refreshRoles(box);
  drawAccess(box);
  drawTools(box, edit, id);
  keepControl(box, held);
}

export const redrawForm = () => draw(true);

// Only once the next control has the focus, if there is one, and what is being pressed has been pressed.
function redrawSoon() {
  setTimeout(() => { if (!state.editor.rowsWait) redrawForm(); }, 0);
}

function changeOnLeave(change) {
  const { editor } = state;
  const { rowsWait } = editor;
  editor.rowsWait = true;
  changeNode(editor.node, change);
  editor.rowsWait = rowsWait;
  redrawSoon();
}

function initPressing(box) {
  // A list that opens may keep the end of its press to itself, so a choice and a key end it as well.
  const end = ({ type, target }) => {
    // What was typed is told while the press is still going on.
    if (!state.editor.rowsWait || (type === 'change' && !isChoice(target))) return;
    state.editor.rowsWait = false;
    redrawSoon();
  };
  box.addEventListener('pointerdown', ({ button }) => { state.editor.rowsWait = button === 0; });
  for (const type of ['pointerup', 'pointercancel', 'keydown', 'change']) document.addEventListener(type, end, true);
}

function listOf(field) {
  const node = chosenNode();
  if (!node) return undefined;
  if (field === 'roles') return { list: rolesOfNode(node), writes: node.kind === 'implement', ...(node.kind === 'job' && { only: ['claude'] }) };
  if (field.startsWith('implement.')) return implementList(node, field);
  const more = /^review\.more\[(\d+)\]$/.exec(field);
  const list = more && node.review?.more?.[more[1]];
  return list ? { list, writes: false } : undefined;
}

function write({ target }) {
  const { field } = target.dataset;
  if (!field || isChoice(target)) return;
  const { value } = target;
  const apply = { 'onFail.times': applyRetryCount, [MAX_FIXES]: applyMaxFixes }[field] ?? ((node) => applyFormValue(node, field, value));
  changeNode(state.editor.node, (node) => apply(node, value));
  // The ranges of the fixes go with it.
  if (field === MAX_FIXES) redrawForm();
}

function choose({ target }) {
  const { field } = target.dataset;
  const { edit, node: id } = state.editor;
  if (!field) return;
  if (target.type === 'number') {
    // The rows wait until the focus is gone: a press on another control may be on its way to it.
    put(target, formNumberValue(chosenNode(), field));
  } else if (field === 'reworkTo') {
    const { value } = target;
    if (!value || reworkTargets(edit, chosenNode()).some((step) => step.id === value)) changeEdit({ edges: setRework(edit.edges, id, value || null) });
    redrawForm();
  } else if (isChoice(target)) {
    const value = target.type === 'checkbox' ? target.checked : target.value;
    changeNode(id, (node) => applyFormValue(node, field, value));
    redrawForm();
  }
}

function changeReviewers(which) {
  const isAdd = which === 'add';
  // The lists of those after it move up by one.
  if (!isAdd) closePickers();
  changeNode(state.editor.node, (node) => (isAdd ? addReviewer(node) : removeReviewer(node, Number(which))));
  redrawForm();
  const [add, ...removes] = ['add', ...reviewersOf(chosenNode()).keys()].map((key) => $(`#stepForm [data-reviewer="${key}"]`)).filter(Boolean);
  const remove = removes[Math.min(isAdd ? removes.length : Number(which), removes.length - 1)];
  const [first, second] = isAdd ? [add, remove] : [remove, add];
  (first && !first.disabled ? first : second)?.focus({ preventScroll: true });
}

function pressTool(tool) {
  if (!applyLaneName()) {
    // The box with the name lies under the opened column.
    if (state.railOpen) setRail(false);
    return;
  }
  const { edit, node: id } = state.editor;
  if (tool === 'delete') {
    if (state.railOpen) setRail(false);
    removeChosen(id);
    return;
  }
  changeEdit(tool === 'split' ? splitLane(edit, id) : shiftStep(edit, id, tool === 'earlier' ? -1 : 1));
  const buttons = [tool, 'earlier', 'later'].map((name) => $(`#stepForm [data-tool="${name}"]`));
  buttons.find((button) => !button.disabled)?.focus({ preventScroll: true });
}

function fillInstruction(which) {
  const { node: id } = state.editor;
  onceEnterIsUp(() => {
    const node = chosenNode();
    if (node?.id !== id || node.kind !== 'job') return;
    if (node.instruction?.trim() && !window.confirm(t('job.askReplace'))) return;
    changeNode(id, (now) => fillJob(now, which));
    // The redraw leaves the field alone that has the focus, and not every browser takes it away for a press.
    $(`#stepForm [data-job-text="${which}"]`).focus({ preventScroll: true });
    redrawForm();
  });
}

function press({ target }) {
  const { tool, reviewer, jobText } = target.closest('button')?.dataset ?? {};
  if (tool) pressTool(tool);
  else if (jobText) fillInstruction(jobText);
  else if (reviewer) changeReviewers(reviewer);
}

export function initEditForm() {
  const box = $('#stepForm');
  register('stepForm', () => draw(false));
  wireRoles(box, { listOf, update: (field, list) => changeNode(state.editor.node, (node) => applyRoles(node, field, list)) });
  wireImplement(box, { nodeOf: chosenNode, change: (change) => changeNode(state.editor.node, change), changeOnLeave, redraw: redrawForm });
  initPressing(box);
  box.addEventListener('click', press);
  box.addEventListener('input', write);
  box.addEventListener('change', choose);
  box.addEventListener('focusout', ({ target }) => { if (target.matches(FIELDS)) redrawSoon(); });
}
