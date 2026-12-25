import { AI_NAMES } from './flow-model.js';
import {
  availableFlowName, editSaveBody, editSelection, editSnapshot, isDirty, issueRows, lanesOf, leaveCheck, nameProblem, newFlowSource,
  reopenPlan, sourceFor, stableJson, startEdit, trimBlank,
} from './edit-model.js';
import { applyLaneName } from './edit-steps.js';
import { t } from './i18n.js';
import { onceEnterIsUp } from './presses.js';
import { refresh } from './render.js';
import { request } from './request.js';
import { readMeta } from './routine-meta.js';
import { routineName } from './runs.js';
import { on } from './socket.js';
import { state } from './state.js';
import { guardRoutines, offerRoutines, onView } from './views.js';

const DEFINITIONS = '/api/flows/definitions';
export const FIELDS = 'input, textarea, select';

const isOpen = () => state.view === 'routines';

// A built-in routine shows its name in the language of the page.
export const nameOf = ({ origin, sourceId, name }) => (origin === 'preset' ? routineName({ defId: sourceId, defName: name }) : name);

function isLaneChanged() {
  const { edit, lane } = state.editor;
  return !!edit && lane !== null && trimBlank(lane.text) !== lanesOf(edit)[lane.index]?.name;
}

export const hasUnsaved = () => isDirty(state.editor.edit) || isLaneChanged();

const editFrom = (source, preset) => startEdit(source, {
  origin: preset ? 'preset' : 'own', id: preset ? null : source.id, name: source.name, hash: state.editor.defs.hash,
});

export function openEdit(edit, node = null) {
  Object.assign(state.editor, {
    edit, node: editSelection(edit, node) || edit?.nodes[0]?.id || null, message: null, renaming: null, lane: null, adding: null, drag: null, roleDrag: null,
  });
  refresh('editor');
}

function openFirst() {
  const { defs, presets } = state.editor.defs;
  const source = defs[0] ?? presets[0];
  if (source) openEdit(editFrom(source, !defs.length));
}

function readAll() {
  if (state.editor.off) return Promise.resolve(null);
  void readMeta();
  state.editor.latest = readDefs();
  return state.editor.latest;
}

// Resolves to null when it could not be read, or when it is not the newest any more.
async function readDefs() {
  const { editor } = state;
  const read = ++editor.read;
  const { error = null, ...defs } = await request(DEFINITIONS);
  if (read !== editor.read) return null;
  editor.defsError = error;
  if (!error) {
    const isFirst = !editor.defs;
    editor.defs = defs;
    if (isFirst && !editor.edit) openFirst();
    syncEdit();
  }
  refresh('editor');
  return error ? null : defs;
}

async function readLatestDefs() {
  let read = readAll();
  for (;;) {
    const defs = await read;
    const { latest } = state.editor;
    if (state.editor.off || read === latest) return defs;
    read = latest;
  }
}

const isInField = () => !!document.activeElement?.matches(FIELDS) && document.activeElement.closest('#routinesView, #rail') !== null;

// Routines that are off keep the page only for an unsaved edit. Not under the cursor: a name may be on its way to another one.
function closeIfOff() {
  const { off, busy } = state.editor;
  if (off && !busy && isOpen() && !hasUnsaved() && !isInField()) offerRoutines(false);
}

export function syncEdit() {
  closeIfOff();
  const { edit, defs, busy, renaming, lane, drag, roleDrag, node } = state.editor;
  if (!edit || !defs || busy || renaming !== null || lane !== null || drag !== null || roleDrag !== null || isInField()) return;
  const plan = reopenPlan(edit, defs);
  if (plan === 'keep') return;
  if (plan === 'gone') {
    state.editor.notice = { key: 'edit.gone', params: { name: edit.name }, bad: true };
    openEdit(null);
  } else if (edit.origin === 'preset') {
    edit.hash = defs.hash;
  } else {
    const source = sourceFor(defs, edit);
    const next = editFrom(source, false);
    if (edit.deleteTarget) next.deleteTarget = { name: source.name, hash: defs.hash };
    openEdit(next, node);
  }
}

export function changeEdit(change, node) {
  const { editor } = state;
  if (!editor.edit) return;
  Object.assign(editor.edit, change);
  if (node !== undefined) editor.node = node;
  refresh('editor');
  closeIfOff();
}

export function changeNode(id, change) {
  const nodes = state.editor.edit?.nodes ?? [];
  const node = nodes.find((n) => n.id === id);
  if (!node) return;
  const next = change(node);
  if (stableJson(next) !== stableJson(node)) changeEdit({ nodes: nodes.map((n) => (n === node ? next : n)) });
}

const leaving = () => leaveCheck(state.editor.edit, state.editor.busy, isLaneChanged());

function mayDrop(question = 'edit.askLeave') {
  const check = leaving();
  if (check === 'busy') {
    window.alert(t('edit.askBusy'));
    return false;
  }
  return check === 'free' || window.confirm(t(question));
}

// act() looks everything up anew: a push can come before Enter is let go.
function onceMayDrop(act, question) {
  if (leaving() === 'free') act();
  else onceEnterIsUp(() => { if (mayDrop(question)) act(); });
}

function mayLeave() {
  if (!mayDrop()) return false;
  const { edit, defs, node, renaming, lane } = state.editor;
  if (edit && (hasUnsaved() || renaming !== null || lane !== null)) {
    const source = sourceFor(defs, edit);
    openEdit(source ? editFrom(source, edit.origin === 'preset') : null, node);
  }
  return true;
}

export function selectRoutine(id, preset) {
  const { edit, defs } = state.editor;
  if (edit && sourceFor(defs, edit)?.id === id && (edit.origin === 'preset') === preset) return;
  const find = () => state.editor.defs?.[preset ? 'presets' : 'defs'].find((def) => def.id === id);
  // A draft has a button too, and so has a changed routine that is gone from the file.
  if (!find()) return;
  onceMayDrop(() => {
    const source = find();
    if (!source) return;
    state.editor.notice = null;
    openEdit(editFrom(source, preset));
    closeIfOff();
  });
}

function takenNames() {
  const { defs, presets } = state.editor.defs;
  return [...defs, ...presets].map(({ name }) => name);
}

function openDraft(source, name) {
  state.editor.notice = null;
  openEdit(startEdit(source, { origin: 'new', name, hash: state.editor.defs.hash }));
}

// Before the first answer of the hub a draft could begin with an AI that is turned off.
export function mayAdd() {
  const { off, busy, defs } = state.editor;
  const { value, error } = state.routineMeta;
  return !off && !busy && !!defs && !!(value || error);
}

export function newRoutine() {
  onceMayDrop(() => {
    if (!mayAdd()) return;
    const { disabledAis = [], combos = {} } = state.routineMeta.value ?? {};
    const usable = Object.keys(AI_NAMES).filter((ai) => !disabledAis.includes(ai));
    const source = newFlowSource(takenNames(), Object.fromEntries(usable.map((ai) => [ai, combos[ai] ?? []])));
    openDraft(source, source.name);
  });
}

export function copyRoutine() {
  onceMayDrop(() => {
    const { edit, off } = state.editor;
    if (!edit || edit.origin === 'new' || off || !applyLaneName()) return;
    openDraft(edit, availableFlowName(t('edit.copyName', { name: nameOf(edit) }), takenNames()));
  }, 'edit.askCopy');
}

function warnChanged(edit, source) {
  edit.deleteTarget = { name: source.name, hash: state.editor.defs.hash };
  state.editor.notice = { key: 'edit.deleteChanged', bad: true };
}

export function deleteRoutine() {
  const { pressed } = state.editor;
  state.editor.pressed = null;
  onceEnterIsUp(() => void askDelete(pressed));
}

// pressed: the edit that was shown when the button went down, or null when that is not known
async function askDelete(pressed) {
  const { editor } = state;
  if (editor.edit?.deleteTarget && !hasUnsaved()) {
    Object.assign(editor, { renaming: null, lane: null });
    syncEdit();
    refresh('editor');
  }
  const { edit, defs } = editor;
  if (!edit || edit.origin !== 'own' || editor.busy || editor.off) return;
  const isOutdated = !hasUnsaved() && edit.hash !== defs.hash;
  if (!edit.deleteTarget && (isOutdated || (pressed && pressed !== edit))) {
    const source = sourceFor(defs, edit);
    if (source) {
      warnChanged(edit, source);
      syncEdit();
      refresh('editor');
      return;
    }
  }
  // A focused field can defer reopening a clean edit. Wait until it shows the content named in the retry.
  if (edit.deleteTarget && isOutdated) {
    editor.notice = { key: 'edit.deleteHeld', bad: true };
    refresh('editor');
    return;
  }
  const { name, hash } = edit.deleteTarget ?? { name: edit.baseName, hash: edit.hash };
  if (!window.confirm(t(edit.deleteTarget ? 'edit.askDeleteChanged' : 'edit.askDelete', { name }))) return;
  editor.busy = true;
  refresh('editor');
  const answer = await request(`${DEFINITIONS}/${encodeURIComponent(edit.id)}/delete`, { baseHash: hash });
  if (!answer.error) {
    // A read that began before must not bring it back.
    editor.read++;
    editor.defs = {
      ...editor.defs, hash: editor.defs.hash === hash ? answer.hash : editor.defs.hash, defs: editor.defs.defs.filter((def) => def.id !== edit.id),
    };
    editor.notice = { key: 'edit.deleted', params: { name } };
    openEdit(null);
  } else if (answer.status === 409 || answer.status === 404) {
    await tellRefusedDelete(edit, name, hash, answer.error);
  } else {
    editor.notice = { key: 'edit.deleteFailed', params: { reason: answer.error }, bad: true };
  }
  editor.busy = false;
  syncEdit();
  refresh('editor');
  if (!answer.error) await readAll();
}

async function tellRefusedDelete(edit, name, hash, reason) {
  const { editor } = state;
  const defs = await readLatestDefs();
  const source = defs && sourceFor(defs, edit);
  if (source && defs.hash !== hash) {
    warnChanged(edit, source);
  } else if (source) {
    editor.notice = { key: 'edit.deleteFailed', params: { reason }, bad: true };
  } else if (defs) {
    editor.notice = { key: 'edit.deletedBefore', params: { name } };
    openEdit(null);
  } else {
    editor.notice = { key: 'edit.deleteUnsure', bad: true };
  }
}

function askName(edit) {
  let name = t('edit.copyName', { name: nameOf(edit) });
  let message = t('edit.askName');
  for (;;) {
    name = window.prompt(message, name);
    if (name === null) return null;
    message = nameProblem(name, edit, state.editor.defs);
    if (!message) return name;
  }
}

const maySave = () => state.editor.edit !== null && !state.editor.off && !state.editor.busy;

export function saveEdit() {
  if (!maySave() || !applyLaneName()) return;
  const { edit, defs } = state.editor;
  if (edit.origin === 'preset') {
    onceEnterIsUp(() => {
      if (state.editor.edit !== edit || !maySave()) return;
      const name = askName(edit);
      if (name !== null) void send(edit, name);
    });
  } else if (!nameProblem(edit.name, edit, defs)) {
    void send(edit, edit.name);
  }
}

async function send(edit, name) {
  const { editor } = state;
  if (editor.renaming !== null && document.activeElement !== document.querySelector('#editName')) editor.renaming = null;
  Object.assign(editor, { busy: true, message: { key: 'edit.saving' } });
  const nameBefore = edit.name;
  const body = editSaveBody({ ...edit, name });
  const base = editSnapshot({ ...edit, name: body.name });
  edit.pendingIds = body.nodes.map(({ id }) => id);
  refresh('editor');
  const answer = await request(edit.origin === 'own' ? `${DEFINITIONS}/${encodeURIComponent(edit.id)}` : DEFINITIONS, body);
  edit.pendingIds = [];
  editor.busy = false;
  if (answer.error) tellRefusedSave(edit, answer);
  else takeSaved(edit, answer, { body, base, nameBefore });
  refresh('editor');
  closeIfOff();
  const { message } = editor;
  const defs = await readLatestDefs();
  // The hub answers with 409 also when it could not write a file that nobody has changed.
  if (answer.status === 409 && editor.message === message && defs?.hash === body.baseHash) {
    editor.message = { key: 'edit.saveFailed', params: { reason: answer.error }, bad: true, reload: true };
    refresh('editor');
  }
}

function takeSaved(edit, { id, hash, warnings = {} }, { body, base, nameBefore }) {
  const { editor } = state;
  // A read that began before the save must not take it back.
  editor.read++;
  if (edit.name === nameBefore) edit.name = body.name;
  Object.assign(edit, { origin: 'own', id, sourceId: id, hash, base, baseName: body.name, errors: [], warnings });
  delete edit.deleteTarget;
  if (editor.renaming !== null) editor.renaming = body.name;
  if (editor.defs.hash === body.baseHash) {
    const { baseHash, ...source } = body;
    const stored = { ...source, id };
    const { defs } = editor.defs;
    const isKnown = defs.some((def) => def.id === id);
    editor.defs = { ...editor.defs, hash, defs: isKnown ? defs.map((def) => (def.id === id ? stored : def)) : [...defs, stored] };
  }
  Object.assign(editor, {
    notice: null,
    message: { key: hasUnsaved() ? 'edit.savedOlder' : 'edit.saved', params: { name: body.name }, warned: issueRows([], warnings, body.nodes).length },
  });
}

function tellRefusedSave(edit, { status, error, errors }) {
  edit.errors = status === 400 && Array.isArray(errors) ? errors : [];
  // Warnings belong to the last successful save.
  if (status === 400) edit.warnings = {};
  state.editor.message = status === 409 ? { key: 'edit.changedElsewhere', bad: true, reload: true }
    : edit.errors.length ? { key: 'edit.saveBlocked', params: { n: edit.errors.length }, bad: true }
      : { key: 'edit.saveFailed', params: { reason: error }, bad: true };
}

export function revertEdit() {
  if (hasUnsaved()) askReread(true);
}

export const reloadEdit = () => askReread(false);

function askReread(revert) {
  const { edit } = state.editor;
  const mayRead = () => edit !== null && state.editor.edit === edit && !state.editor.busy && (revert || !state.editor.off);
  if (!mayRead()) return;
  if (!hasUnsaved() || (!revert && edit.origin !== 'own')) return void reread(edit, revert);
  onceEnterIsUp(() => {
    if (!mayRead() || !window.confirm(t(revert ? 'edit.askRevert' : 'edit.askReload'))) return;
    if (revert && edit.origin === 'new') {
      openEdit(null);
      closeIfOff();
    } else {
      void reread(edit, revert);
    }
  });
}

async function reread(edit, revert) {
  const { editor } = state;
  const agreed = () => `${editSnapshot(edit)} ${editor.lane?.text}`;
  const before = agreed();
  Object.assign(editor, { busy: true, message: { key: 'edit.reading' } });
  refresh('editor');
  const defs = await readLatestDefs();
  editor.busy = false;
  if (!defs) {
    const reason = editor.off || !editor.defsError ? { key: 'edit.isOff' } : editor.defsError;
    editor.message = { key: 'edit.readFailed', params: { reason }, bad: true, reload: true };
  } else if (!revert && edit.origin !== 'own') {
    edit.hash = defs.hash;
    editor.message = { key: 'edit.readAgain' };
  } else if (agreed() !== before) {
    editor.message = { key: 'edit.keptChanges', bad: true, reload: true };
  } else {
    const source = sourceFor(defs, edit);
    editor.notice = source ? null : { key: 'edit.gone', params: { name: edit.name }, bad: true };
    openEdit(source ? editFrom(source, edit.origin === 'preset') : null, editor.node);
  }
  refresh('editor');
}

// Runs before views.js hears of it: see start().
function takeOffered({ features }) {
  const { editor } = state;
  const off = !(Array.isArray(features) && features.includes('flow'));
  if (off === editor.off) return;
  // What was asked before is dropped, and so is why it failed: a hub with routines off refuses all of it.
  Object.assign(editor, { off, read: editor.read + 1, defsError: null, modelsRead: null });
  if (isOpen()) void readAll();
  refresh('editor');
}

export function initEditor() {
  guardRoutines({ mayLeave, hasUnsaved });
  const readIfOpen = () => { if (isOpen()) void readAll(); };
  onView('routines', () => {
    if (!state.editor.edit && state.editor.defs) openFirst();
    void readAll();
    refresh('editor');
  });
  on('flow_config', readIfOpen);
  on('connected', readIfOpen);
  on('hub_info', takeOffered);
  addEventListener('focus', readIfOpen);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') readIfOpen(); });
  // Only once the next field has the focus, if there is one.
  document.addEventListener('focusout', ({ target }) => { if (target.matches?.(FIELDS)) setTimeout(syncEdit, 0); });
  addEventListener('beforeunload', (event) => {
    if (!hasUnsaved()) return;
    event.preventDefault();
    event.returnValue = '';
  });
}
