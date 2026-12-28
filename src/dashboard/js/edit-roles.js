import { messageTime } from './format.js';
import { syncEdit } from './edit.js';
import { MAX_ROLES, addRole, moveRole, removeRole } from './edit-setup.js';
import { PLUS } from './edit-steps.js';
import { modelRows } from './flow-limits.js';
import { AI_NAMES, roleText, sameRole } from './flow-model.js';
import { t } from './i18n.js';
import { refresh } from './render.js';
import { wordsOf } from './request.js';
import { refreshModels } from './routine-meta.js';
import { CROSS } from './sessions.js';
import { state } from './state.js';
import { esc } from './text.js';

const wired = new WeakMap();  // root -> listOf
const drawn = new WeakMap();  // picker -> the markup in it

const fullName = ({ model, effort }) => [model, effort].filter(Boolean).join(' ');

// Only the frame. refreshRoles() draws what is in it, so that a list that changes leaves everything around it alone.
export const rolesHtml = (field, label) => `<div class="roles" role="group" aria-label="${esc(label)}" data-role-field="${esc(field)}"></div>`;

function isUnlisted({ ai, model }) {
  const { models, combos } = state.routineMeta.value ?? {};
  const book = models?.[ai];
  return !!model && book?.readAt != null && !book.list.some(({ options }) => options.some((option) => option.model === model))
    && !combos?.[ai]?.some((combo) => combo.model === model);
}

function chipHtml(role, i) {
  const name = roleText(role);
  const unlisted = isUnlisted(role);
  const title = (role.model ? fullName(role) : name) + (unlisted ? `\n${t('pick.unlisted')}` : '');
  return `<li class="chip${unlisted ? ' unlisted' : ''}" draggable="true" data-role-index="${i}" title="${esc(title)}"><span>${esc(name)}</span><button class="icon" type="button" data-role-remove="${i}" aria-label="${esc(t('pick.remove', { model: name }))}">${CROSS}</button></li>`;
}

function effortHtml(list, { ai, name }, { model, effort, disabled }) {
  const role = { ai, model, effort };
  const chosen = list.some((other) => sameRole(other, role));
  const off = disabled || chosen || list.length >= MAX_ROLES;
  return `<button class="btn" type="button" data-role-add="${esc(JSON.stringify(role))}" aria-pressed="${chosen}" title="${esc(fullName(role))}" aria-label="${esc([name, effort].filter(Boolean).join(' '))}"${off ? ' disabled' : ''}>${esc(effort || name)}</button>`;
}

// What a tool of the AI wrote can be long: its first line, and all of it in the title.
function errorHtml(key, error) {
  const line = error.trim().split(/\r?\n/, 1)[0].trim();
  const chars = Array.from(line);
  const reason = chars.length > 160 ? `${chars.slice(0, 160).join('')}…` : line;
  return `<p class="unread" title="${esc(error)}">${esc(t(key, { reason }))}</p>`;
}

function aiHtml(list, ai, rows) {
  const offered = rows.filter(({ options }) => options.length);
  const why = offered[0]?.options[0].why;
  const { error } = rows[0];
  const hasLast = state.routineMeta.value?.models?.[ai]?.list.length > 0;
  return `<div><h3>${AI_NAMES[ai]}</h3>${why ? `<p class="muted">${esc(why)}</p>` : ''}${error ? errorHtml(hasLast ? 'pick.lastList' : 'pick.readFailed', error) : ''}${
    offered.map((row) => `<div class="model"><span>${esc(row.name)}</span><div>${row.options.map((option) => effortHtml(list, row, option)).join('')}</div></div>`).join('')}</div>`;
}

function readAtText(ais) {
  const { models } = state.routineMeta.value ?? {};
  // A line ends between two of them, not within one.
  const times = ais.map((ai) => {
    const at = models?.[ai]?.readAt;
    return `${AI_NAMES[ai]} ${at == null ? t('pick.neverRead') : messageTime(at, Date.now()).title}`.replaceAll(' ', '\u00a0');
  });
  return t('pick.readAt', { times: times.join(' · ') || t('pick.neverRead') });
}

function modelListHtml({ list, writes, only }) {
  const { defs, off, modelsRead } = state.editor;
  const { value: meta } = state.routineMeta;
  const rows = modelRows(meta, { writes, allowFullAccess: defs?.allowFullAccess, geminiWrite: meta?.geminiWrite })
    .filter(({ ai }) => !only || only.includes(ai));
  const ais = [...new Set(rows.map(({ ai }) => ai))];
  const busy = modelsRead?.busy === true;
  return `<div class="model-list">${list.length >= MAX_ROLES ? `<p>${esc(t('pick.full'))}</p>` : ''}${
    ais.map((ai) => aiHtml(list, ai, rows.filter((row) => row.ai === ai))).join('') || `<p class="muted">${esc(t('pick.none'))}</p>`}
    <div class="reread"><button class="txt" type="button" data-role-reread${off || !meta ? ' disabled' : ''}${busy ? ' aria-disabled="true"' : ''}>${esc(t(busy ? 'pick.refreshing' : 'pick.refresh'))}</button>${
    modelsRead?.error ? errorHtml('pick.refreshFailed', wordsOf(modelsRead.error)) : ''}<p class="muted">${esc(readAtText(ais))}</p></div></div>`;
}

function insideHtml(field, found) {
  const { list } = found;
  const isOpen = state.editor.picking.has(field);
  const unlisted = list.filter(isUnlisted);
  return `<ol class="chips">${list.map(chipHtml).join('')}<li><button class="btn" type="button" data-role-open aria-expanded="${isOpen}">${PLUS}${esc(t('pick.add'))}</button></li></ol>${
    unlisted.length ? `<p class="unread">${esc(`${unlisted.map(roleText).join(', ')}: ${t('pick.unlisted')}`)}</p>` : ''}${
    list.length > 1 ? `<p class="muted">${esc(t('pick.order'))}<span class="by-mouse">. ${esc(t('pick.drag'))}</span></p>` : ''}${isOpen ? modelListHtml(found) : ''}`;
}

const boxesOf = (root) => [...root.querySelectorAll('[data-role-field]')];
const opener = (root, field) => boxesOf(root).find((box) => box.dataset.roleField === field)?.querySelector('[data-role-open]');

function sameButton(box, held) {
  const name = held.getAttributeNames().find((attribute) => attribute.startsWith('data-role-'));
  return [...box.querySelectorAll('button')].find((button) => button.getAttribute(name) === held.getAttribute(name));
}

export function refreshRoles(root) {
  // A browser ends the dragging when the dragged element is replaced.
  if (state.editor.roleDrag) return;
  for (const box of boxesOf(root)) {
    const found = wired.get(root)(box.dataset.roleField);
    if (!found) continue;
    const markup = insideHtml(box.dataset.roleField, found);
    if (drawn.get(box) === markup) continue;
    const held = box.contains(document.activeElement) ? document.activeElement : null;
    box.innerHTML = markup;
    drawn.set(box, markup);
    if (!held) continue;
    const same = sameButton(box, held);
    (same && !same.disabled ? same : box.querySelector('[data-role-open]')).focus({ preventScroll: true });
  }
}

async function rereadModels() {
  const { editor } = state;
  if (editor.off || !state.routineMeta.value || editor.modelsRead?.busy) return;
  // One that routines going off has replaced is written to, but not shown any more.
  const read = { busy: true, error: null };
  editor.modelsRead = read;
  refresh('editor');
  const { error = null } = await refreshModels();
  Object.assign(read, { busy: false, error });
  refresh('editor');
}

function togglePicker(field, box) {
  const { picking } = state.editor;
  if (!picking.delete(field)) picking.add(field);
  refresh('editor');
  if (picking.has(field)) box.scrollIntoView({ block: 'nearest' });
}

function initDragging(root, { listOf, update }) {
  const chipOf = (target) => target.closest?.('[data-role-index]');
  const placeOf = (target) => {
    const { roleDrag } = state.editor;
    const chip = roleDrag && chipOf(target);
    const to = Number(chip?.dataset.roleIndex);
    return chip && chip.closest('[data-role-field]').dataset.roleField === roleDrag.field && to !== roleDrag.from ? { chip, to } : null;
  };
  const mark = (place) => {
    for (const el of root.querySelectorAll('.chip.drop')) if (el !== place?.chip) el.classList.remove('drop', 'after');
    if (place) place.chip.classList.add('drop', ...(place.to > state.editor.roleDrag.from ? ['after'] : []));
  };
  const end = (place) => {
    if (!state.editor.roleDrag) return;
    const { field, from } = state.editor.roleDrag;
    state.editor.roleDrag = null;
    // Not only in this root: each root hears of a window that loses the focus, and only the first one gets here.
    for (const el of document.querySelectorAll('.chip')) el.classList.remove('dragging', 'drop', 'after');
    refresh('editor');
    if (place) update(field, moveRole(listOf(field).list, from, place.to));
    // Last: it replaces an unchanged edit by what was changed elsewhere meanwhile.
    syncEdit();
  };
  root.addEventListener('dragstart', ({ target, dataTransfer }) => {
    const chip = chipOf(target);
    if (!chip) return;
    const from = Number(chip.dataset.roleIndex);
    state.editor.roleDrag = { field: chip.closest('[data-role-field]').dataset.roleField, from };
    chip.classList.add('dragging');
    dataTransfer.effectAllowed = 'move';
    dataTransfer.setData('text/plain', String(from));
  });
  root.addEventListener('dragover', (event) => {
    const place = placeOf(event.target);
    mark(place);
    if (!place) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  root.addEventListener('dragleave', ({ relatedTarget }) => { if (!relatedTarget || !root.contains(relatedTarget)) mark(null); });
  root.addEventListener('drop', (event) => {
    const place = placeOf(event.target);
    if (!place) return;
    event.preventDefault();
    end(place);
  });
  root.addEventListener('dragend', () => end());
  addEventListener('blur', () => end());
}

// listOf(field) -> { list, writes, only }, or undefined when the field is gone. only: the AIs to pick from, when not all of them. update(field, list) takes the new list.
export function wireRoles(root, { listOf, update }) {
  wired.set(root, listOf);
  root.addEventListener('click', ({ target }) => {
    const button = target.closest('button');
    const box = button?.closest('[data-role-field]');
    if (!box) return;
    const { roleField: field } = box.dataset;
    const { roleAdd, roleRemove, roleOpen, roleReread } = button.dataset;
    if (roleOpen !== undefined) togglePicker(field, box);
    else if (roleReread !== undefined) void rereadModels();
    else {
      const { list } = listOf(field);
      update(field, roleAdd !== undefined ? addRole(list, JSON.parse(roleAdd)) : removeRole(list, Number(roleRemove)));
      opener(root, field)?.focus({ preventScroll: true });
    }
  });
  initDragging(root, { listOf, update });
}
