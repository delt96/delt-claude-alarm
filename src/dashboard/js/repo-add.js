import { keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { lock } from './presses.js';
import { refresh } from './render.js';
import { wordsOf } from './request.js';
import { state } from './state.js';
import { esc } from './text.js';

const comparablePath = (path) => (/^([a-z]:|\\\\)/i.test(path) ? path.replace(/\//g, '\\').toLowerCase() : path);
const savedPaths = (place) => new Set(state.repoAdds[place].saved().map(({ path }) => comparablePath(path)));
const isAdded = ({ path, savedElsewhere }, saved) => savedElsewhere || saved.has(comparablePath(path));

function openPicker(place, typed, { candidates, note }) {
  const adds = state.repoAdds[place];
  if (!Array.isArray(candidates) || !candidates.length || adds.parts.path.value !== typed) return false;
  const saved = savedPaths(place);
  adds.picker = {
    // A repository can be saved at another path, such as a linked worktree. Only the hub can tell, so its answer stays.
    rows: candidates.map(({ path, name, added }) => ({ path, name, savedElsewhere: added && !saved.has(comparablePath(path)) })),
    picked: new Set(),
    note,
  };
  return true;
}

function closePicker(place) {
  const adds = state.repoAdds[place];
  if (!adds.picker) return;
  Object.assign(adds, { picker: null, error: null });
  refresh(place);
}

// Closes the box of New. An answer that is still out then belongs to nothing.
export function dropRepoAdd(place) {
  const adds = state.repoAdds[place];
  Object.assign(adds, { open: false, picker: null, error: null, asked: null });
  adds.parts.path.value = '';
  refresh(place);
}

// Resolves to null when the box was closed in the meantime.
async function send(place, body) {
  const adds = state.repoAdds[place];
  const asked = {};
  Object.assign(adds, { adding: true, error: null, asked });
  refresh(place);
  const answer = await adds.add(body, () => adds.asked !== asked);
  adds.adding = false;
  if (adds.asked === asked) return answer;
  refresh(place);
  return null;
}

async function addTyped(place) {
  const adds = state.repoAdds[place];
  const box = adds.parts.path;
  const path = box.value;
  closePicker(place);
  const answer = await send(place, { path });
  if (!answer) return;
  if (!answer.error) {
    if (box.value === path) box.value = '';
  } else if (!openPicker(place, path, answer)) adds.error = answer.error;
  refresh(place);
}

async function addPicked(place) {
  const adds = state.repoAdds[place];
  const { picker, parts } = adds;
  const typed = parts.path.value;
  const paths = picker.rows.map(({ path }) => path).filter((path) => picker.picked.has(path));
  const answer = await send(place, { paths });
  if (!answer) return;
  const { error = null } = answer;
  adds.error = error;
  refresh(place);
  if (error) return;
  if (parts.path.value === typed) parts.path.value = '';
  if (adds.picker !== picker) return;
  closePicker(place);
  if ([document.body, parts.addPicked].includes(document.activeElement)) parts.path.focus();
}

function pick(place, { checked, dataset }) {
  const { picked } = state.repoAdds[place].picker;
  if (checked) picked.add(dataset.pick);
  else picked.delete(dataset.pick);
  refresh(place);
}

function pickAll(place, { checked }) {
  const { picker } = state.repoAdds[place];
  const saved = savedPaths(place);
  picker.picked = new Set(checked ? picker.rows.filter((row) => !isAdded(row, saved)).map(({ path }) => path) : []);
  refresh(place);
}

// Nothing that can be typed in is drawn anew: a push may arrive at any time.
export function drawRepoAdd(place, { disabled }) {
  const { parts, picker, error, adding } = state.repoAdds[place];
  const locked = disabled || adding;
  lock(parts.add, locked);
  setText(parts.error, wordsOf(error));
  parts.picker.hidden = !picker;
  if (!picker) return;
  const { rows, picked, note } = picker;
  const saved = savedPaths(place);
  const free = rows.filter((row) => !isAdded(row, saved)).length;
  for (const row of rows) if (isAdded(row, saved)) picked.delete(row.path);
  setText(parts.title, t(note ? 'routine.foundAtLeast' : 'routine.found', { n: rows.length }));
  setText(parts.note, note ?? '');
  keyed(parts.choices, rows, {
    key: ({ path }) => path,
    html: ({ path, name }) => `<label title="${esc(path)}"><input type="checkbox" data-pick="${esc(path)}"><span>${esc(name)}</span><span class="muted" data-added></span></label>`,
  });
  [...parts.choices.children].forEach((label, i) => {
    const box = label.querySelector('input');
    const added = isAdded(rows[i], saved);
    setText(label.querySelector('[data-added]'), added ? t('routine.added') : '');
    box.checked = picked.has(rows[i].path);
    lock(box, locked || added);
  });
  parts.all.checked = free > 0 && picked.size === free;
  parts.all.indeterminate = picked.size > 0 && picked.size < free;
  lock(parts.all, locked || !free);
  lock(parts.addPicked, locked || !picked.size);
  if (parts.cancel) lock(parts.cancel, locked);
}

// The box for a path and the list of what was found inside a folder, drawn with the drawing named like the place.
// root holds the elements by data-repo, saved() tells the repositories whose paths are known, and add(body,
// isDropped) sends and resolves to the answer.
export function initRepoAdd(place, { root, saved, add }) {
  const parts = Object.fromEntries([...root.querySelectorAll('[data-repo]')].map((el) => [el.dataset.repo, el]));
  Object.assign(state.repoAdds[place], { parts, saved, add });
  parts.add.addEventListener('click', () => addTyped(place));
  parts.path.addEventListener('input', () => closePicker(place));
  parts.path.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !event.repeat) parts.add.click();
  });
  parts.choices.addEventListener('change', ({ target }) => pick(place, target));
  parts.all.addEventListener('change', ({ target }) => pickAll(place, target));
  parts.addPicked.addEventListener('click', () => addPicked(place));
  parts.cancel?.addEventListener('click', () => {
    closePicker(place);
    parts.path.focus();
  });
}
