import { $, keyed, setText } from './dom.js';
import {
  changeEdit, copyRoutine, deleteRoutine, hasUnsaved, mayAdd, nameOf, newRoutine, reloadEdit, revertEdit, saveEdit, selectRoutine, syncEdit,
} from './edit.js';
import { applyConductor, flowListRows, issueRows, nameProblem } from './edit-model.js';
import { refreshRoles, wireRoles } from './edit-roles.js';
import { chooseStep, drawSteps } from './edit-steps.js';
import { roleListText } from './flow-model.js';
import { t } from './i18n.js';
import { lock } from './presses.js';
import { refresh, register } from './render.js';
import { wordsOf } from './request.js';
import { routineName } from './runs.js';
import { state } from './state.js';
import { esc } from './text.js';

function words({ key, params = {}, warned }) {
  const text = t(key, params.reason ? { ...params, reason: wordsOf(params.reason) } : params);
  return warned ? `${text} — ${t('edit.warned', { n: warned })}` : text;
}

function drawTabs({ defs, edit }) {
  const list = $('#editTabs');
  const rows = flowListRows(defs, edit);
  // The name is written afterwards: a button drawn anew while its routine is renamed or saved would lose the focus.
  keyed(list, rows, {
    key: ({ id, preset }) => `${preset}:${id}`,
    html: ({ id, preset }) => `<button class="btn" type="button" data-routine="${esc(id ?? '')}" data-preset="${preset}"><span></span>${preset ? '<small></small>' : ''}</button>`,
  });
  [...list.children].forEach((button, i) => {
    const { id, name, preset, selected } = rows[i];
    const shown = preset ? routineName({ defId: id, defName: name }) : name;
    button.setAttribute('aria-pressed', String(selected));
    button.title = shown;
    setText(button.querySelector('span'), shown);
    if (preset) setText(button.querySelector('small'), t('edit.builtIn'));
  });
}

function drawBar({ defs, edit, busy, off, message, renaming }) {
  $('#editBar').hidden = !edit;
  if (!edit) return;
  const isPreset = edit.origin === 'preset';
  const isRenaming = renaming !== null;
  const problem = isPreset ? '' : nameProblem(edit.name, edit, defs);
  const dirty = hasUnsaved();
  // The change can be undone, and then it is true again.
  const told = dirty && message?.key === 'edit.saved' ? null : message;
  $('#editTitle').hidden = isRenaming;
  $('#editTitle').title = nameOf(edit);
  setText($('#editTitle'), nameOf(edit));
  $('#editName').hidden = !isRenaming;
  $('#editName').setAttribute('aria-invalid', String(problem !== ''));
  setText($('#editWhy'), problem);
  $('#editRename').hidden = isPreset || isRenaming;
  $('#editCopy').hidden = edit.origin === 'new';
  $('#editDelete').hidden = edit.origin !== 'own';
  lock($('#editRename'), off);
  lock($('#editCopy'), off || busy);
  lock($('#editDelete'), off || busy);
  setText($('#editMsg'), told ? words(told) : '');
  $('#editMsg').classList.toggle('bad', told?.bad === true);
  $('#editReload').hidden = !told?.reload;
  lock($('#editReload'), off || busy);
  $('#editDirty').hidden = !dirty;
  lock($('#editRevert'), busy || !dirty);
  lock($('#editSave'), off || busy || problem !== '');
  $('#editSave').title = problem || (off ? t('edit.isOff') : '');
}

function drawNotes({ defs, defsError, notice, off }) {
  const { value: meta, error: metaError } = state.routineMeta;
  const unread = [metaError, defsError].filter(Boolean).map((error) => t('edit.unread', { reason: wordsOf(error) }));
  const lines = [
    off && { text: t('edit.turnedOff') },
    ...[...new Set(unread)].map((text) => ({ text, bad: true })),
    notice && { text: words(notice), bad: notice.bad },
  ].filter(Boolean);
  keyed($('#editNotes'), lines, { key: ({ text }) => text, html: ({ text, bad }) => `<p${bad ? ' class="bad"' : ''}>${esc(text)}</p>` });
  const problems = [...new Set([...(meta?.problems ?? []), ...(defs?.problems ?? [])])];
  $('#editProblems').hidden = !problems.length;
  keyed($('#editProblemList'), problems, { key: (problem) => problem, html: (problem) => `<li>${esc(problem)}</li>` });
}

function issueHtml({ nodeId, where, text }) {
  const inside = `<b>${esc(where)}</b><span>${esc(text)}</span>`;
  return `<li>${nodeId === null ? `<div>${inside}</div>` : `<button type="button" data-issue="${esc(nodeId)}">${inside}</button>`}</li>`;
}

function drawIssues({ edit }) {
  const rows = edit ? issueRows(edit.errors, edit.warnings, edit.nodes) : [];
  $('#editIssues').hidden = !rows.length;
  for (const [level, id, title] of [['error', '#editErrors', 'edit.errors'], ['warning', '#editWarnings', 'edit.warnings']]) {
    const some = rows.filter((row) => row.level === level);
    $(id).hidden = !some.length;
    setText($(`${id} h3`), t(title, { n: some.length }));
    keyed($(`${id} ul`), some.map((row, i) => ({ ...row, i })), { key: ({ i }) => i, html: issueHtml });
  }
}

function drawConductor({ edit, conductorOpen }) {
  const box = $('#conductor');
  box.hidden = !edit;
  if (!edit) return;
  const { roles = [], autoProceed } = edit.conductor ?? {};
  const goesOn = autoProceed !== false;
  setText($('#conductorNow'), roles.length ? t(goesOn ? 'conductor.proceeds' : 'conductor.advises', { models: roleListText(roles) }) : t('conductor.none'));
  $('#conductorChange').setAttribute('aria-expanded', String(conductorOpen));
  $('#conductorForm').hidden = !conductorOpen;
  $('#conductorAuto').checked = goesOn;
  $('#conductorAuto').disabled = !roles.length;
  refreshRoles(box);
}

function changeConductor(roles, autoProceed) {
  const next = {};
  applyConductor(next, roles, autoProceed);
  changeEdit({ conductor: next.conductor });
}

function draw() {
  if (state.view !== 'routines') return;
  const { editor } = state;
  drawTabs(editor);
  lock($('#editNew'), !mayAdd());
  drawBar(editor);
  drawNotes(editor);
  drawIssues(editor);
  drawSteps();
  drawConductor(editor);
  refresh('stepForm');
  $('#editEmpty').hidden = !editor.defs || editor.edit !== null;
}

function openName() {
  const { editor } = state;
  if (!editor.edit || editor.edit.origin === 'preset' || editor.off) return;
  editor.renaming = editor.edit.name;
  const input = $('#editName');
  input.value = editor.edit.name;
  refresh('editor');
  input.focus();
  input.select();
}

function closeName(event) {
  const { editor } = state;
  const { edit } = editor;
  if (event.isComposing || !edit || (event.key !== 'Enter' && event.key !== 'Escape')) return;
  event.preventDefault();
  if (event.key === 'Enter' && nameProblem(edit.name, edit, editor.defs)) return;
  if (event.key === 'Escape') edit.name = editor.renaming;
  editor.renaming = null;
  refresh('editor');
  // Rename takes no focus while routines are off. The view may close below, and hands the focus on only while it is still in there.
  const rename = $('#editRename');
  (rename.disabled ? $('#editTabs [aria-pressed="true"]') : rename).focus({ preventScroll: true });
  syncEdit();
}

export function initEditPage() {
  register('editor', draw);
  const conductor = () => state.editor.edit?.conductor;
  wireRoles($('#conductor'), {
    listOf: () => ({ list: conductor()?.roles ?? [], writes: false }),
    update: (field, list) => changeConductor(list, conductor()?.autoProceed),
  });
  $('#conductorAuto').addEventListener('change', ({ target }) => changeConductor(conductor().roles, target.checked));
  $('#conductorChange').addEventListener('click', () => {
    state.editor.conductorOpen = !state.editor.conductorOpen;
    refresh('editor');
  });
  $('#editTabs').addEventListener('click', ({ target }) => {
    const button = target.closest('button');
    if (button) selectRoutine(button.dataset.routine, button.dataset.preset === 'true');
  });
  for (const [id, act] of [
    ['#editNew', newRoutine], ['#editRename', openName], ['#editCopy', copyRoutine], ['#editDelete', deleteRoutine],
    ['#editReload', reloadEdit], ['#editRevert', revertEdit], ['#editSave', saveEdit],
  ]) $(id).addEventListener('click', act);
  // What is shown when the button goes down can be replaced before the click, because the press takes the focus from a field.
  for (const type of ['pointerdown', 'keydown']) {
    $('#editDelete').addEventListener(type, ({ repeat }) => { if (!repeat) state.editor.pressed = state.editor.edit; });
  }
  $('#editName').addEventListener('input', ({ target }) => changeEdit({ name: target.value }));
  $('#editName').addEventListener('keydown', closeName);
  $('#editIssues').addEventListener('click', ({ target }) => {
    const id = target.closest('[data-issue]')?.dataset.issue;
    if (id !== undefined) chooseStep(id);
  });
}
