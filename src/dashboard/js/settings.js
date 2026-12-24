import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { lock, onceEnterIsUp } from './presses.js';
import { refresh, register } from './render.js';
import { request, wordsOf } from './request.js';
import { initNotifySettings, loadNotifySettings, retryNotifySettings } from './settings-notify.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';
import { onView, openView, routinesMayClose } from './views.js';

const TABS = ['general', 'routine', 'webhook', 'telegram'];
const FEATURE_TABS = ['general', 'routine'];
const FEATURES = '/api/settings/features';
const CODEX_STATES = ['off', 'running', 'waiting', 'stopping', 'stopped', 'external', 'not_found'];
const PAUSE_INPUTS = { claude: '#pauseAtClaude', codex: '#pauseAtCodex', gemini: '#pauseAtGemini' };

const setEnabled = (enabled) => ({ enabled });
const SWITCHES = {
  codex: { path: 'codex', body: setEnabled },
  agy: { path: 'agy', body: setEnabled },
  flow: { path: 'flow', body: setEnabled, asks: (on) => !on, allow: routinesMayClose },
  gpt: { path: 'flow/ai', body: (enabled) => ({ ai: 'codex', enabled }) },
  gemini: { path: 'flow/ai', body: (enabled) => ({ ai: 'gemini', enabled }) },
  fullAccess: {
    path: 'flow/full-access',
    body: (enabled) => (enabled ? { enabled, confirmed: true } : { enabled }),
    asks: (on) => on,
    allow: () => window.confirm(`${t('routine.fullAccessAsk')}\n\n${t('routine.fullAccessNote')}`),
  },
};
const NOTED = ['codex', 'agy', 'flow', 'ais', 'repos', 'fullAccess'];

export function settingsTab(wanted, canConfigure) {
  return TABS.includes(wanted) && (wanted !== 'routine' || canConfigure) ? wanted : 'general';
}

const codexNote = ({ status }) => (CODEX_STATES.includes(status) ? t(`codex.${status}`) : '');

function agyNotes({ installed, setup, file }) {
  if (setup === 'unreadable') return [t('agy.unreadable', { file })];
  if (!installed) return [t('agy.missing'), setup === 'partial' && t('agy.leftover')];
  return [t(setup === 'partial' ? 'agy.partial' : 'agy.restart')];
}

const loginNote = (login, command) => (['in', 'out', 'unknown'].includes(login) ? t(`login.${login}`, { command }) : '');
const claudeNote = (login) => (['in', 'out', 'missing', 'unknown'].includes(login) ? t(`routine.claude.${login}`) : '');

// features and logins are null until they are read. busy maps a row to the value that was pressed while its request is out.
export function featureView(features, logins, busy) {
  const { configProblem, codex, agy, flow } = features ?? {};
  const login = logins ?? {};
  const row = (name, on, blocked, ...notes) => ({
    on: busy.has(name) ? busy.get(name) : !!on,
    disabled: !features || !!configProblem || blocked || busy.has(name),
    note: notes.filter(Boolean).join(' · '),
  });
  const view = {
    codex: row('codex', codex?.enabled, false, t('set.codexNote'), codex && codexNote(codex), loginNote(login.codex, 'codex login')),
    agy: row('agy', agy?.enabled, !!agy && (agy.setup === 'unreadable' || (!agy.installed && !agy.enabled)),
      t('set.agyNote'), ...(agy ? agyNotes(agy) : []), loginNote(login.gemini, 'agy login')),
    flow: row('flow', flow?.enabled, false, t('routine.useNote')),
  };
  if (!flow?.enabled) return view;
  const { codex: gpt, gemini } = flow.ais;
  return {
    ...view,
    ais: row('ais', true, false, t('routine.aisNote'), claudeNote(login.claude),
      !gpt.installed && t('routine.notInstalled', { ai: 'GPT' }),
      !gemini.installed && t('routine.notInstalled', { ai: 'Gemini' })),
    gpt: row('gpt', gpt.on, !gpt.installed && !gpt.on),
    gemini: row('gemini', gemini.on, !gemini.installed && !gemini.on),
    pauseAt: row('pauseAt', true, false),
    repos: row('repos', true, false, !flow.repos.length && t('routine.noRepos')),
    fullAccess: row('fullAccess', flow.fullAccess, false, t('routine.fullAccessNote')),
  };
}

const viewNow = () => featureView(state.settings.features, state.settings.logins, state.settings.busy);
const onFeatureTab = () => state.canConfigure && FEATURE_TABS.includes(state.settingsPane);
const featuresShown = () => state.view === 'settings' && onFeatureTab();

function loadFeatures() {
  void readFeatures();
  void readLogins();
}

async function readFeatures() {
  const { settings } = state;
  const read = ++settings.featuresRead;
  const { error = null, ...features } = await request(FEATURES);
  if (read !== settings.featuresRead) return;
  settings.loadError = error;
  if (!error) takeFeatures(features);
  for (const row of settings.ended) settings.busy.delete(row);
  settings.ended.clear();
  refresh('settings');
}

function takeFeatures(features) {
  const { settings } = state;
  settings.features = features;
  if (!features.flow.enabled) Object.assign(settings, { pauseEdits: {}, picker: null });
  dropAddedPicks();
}

async function readLogins() {
  const { settings } = state;
  const read = ++settings.loginsRead;
  const { error, ...logins } = await request('/api/settings/logins');
  if (read !== settings.loginsRead || error) return;
  settings.logins = logins;
  refresh('settings');
}

// takeRefusal may show a refusal in its own way; it then returns true and the row shows no error.
async function changeFeature(row, pressed, path, body, takeRefusal = () => false) {
  const { busy, ended, errors } = state.settings;
  errors.delete(row);
  busy.set(row, pressed);
  refresh('settings');
  const answer = await request(`${FEATURES}/${path}`, body);
  if (answer.error && !takeRefusal(answer)) errors.set(row, answer.error);
  // The row stays as it was pressed until a read that began after its request shows what came of it.
  ended.add(row);
  void readFeatures();
  refresh('settings');
  return !answer.error;
}

function canStillTurn(row, on) {
  const now = viewNow()[row];
  return now !== undefined && !now.disabled && now.on !== on && $(`#feature-${row}`).closest('[hidden]') === null;
}

function pressSwitch(row) {
  const { path, body, asks, allow } = SWITCHES[row];
  const pressed = !viewNow()[row].on;
  const change = () => void changeFeature(row, pressed, path, body(pressed));
  state.settings.errors.delete(row);
  refresh('settings');
  if (!asks?.(pressed)) return change();
  onceEnterIsUp(() => { if (canStillTurn(row, pressed) && allow()) change(); });
}

function typePause(ai) {
  const { features, pauseEdits } = state.settings;
  const { value } = $(PAUSE_INPUTS[ai]);
  if (value === String(features.flow.pauseAt[ai])) delete pauseEdits[ai];
  else pauseEdits[ai] = value;
  refresh('settings');
}

async function savePauses() {
  const { settings } = state;
  const at = Object.fromEntries(Object.entries(PAUSE_INPUTS).map(([ai, selector]) => [ai, Number($(selector).value)]));
  if (!await changeFeature('pauseAt', true, 'flow/pause-at', at)) return;
  settings.pauseEdits = {};
  // The read that shows the saved values is still out.
  if (settings.features.flow.enabled) settings.features.flow.pauseAt = at;
  refresh('settings');
}

const comparablePath = (path) => (/^([a-z]:|\\\\)/i.test(path) ? path.replace(/\//g, '\\').toLowerCase() : path);
const savedPaths = () => new Set((state.settings.features?.flow.repos ?? []).map(({ path }) => comparablePath(path)));

function isAdded({ path, savedElsewhere }, saved = savedPaths()) {
  return savedElsewhere || saved.has(comparablePath(path));
}

function dropAddedPicks() {
  const { picker } = state.settings;
  for (const row of picker?.rows ?? []) if (isAdded(row)) picker.picked.delete(row.path);
}

function openPicker(typed, { candidates, note }) {
  if (!Array.isArray(candidates) || !candidates.length || $('#repoPath').value !== typed) return false;
  const saved = savedPaths();
  state.settings.picker = {
    // A repository can be saved at another path, such as a linked worktree. Only the hub can tell, so its answer stays.
    rows: candidates.map(({ path, name, added }) => ({ path, name, savedElsewhere: added && !saved.has(comparablePath(path)) })),
    picked: new Set(),
    note,
  };
  return true;
}

function closePicker() {
  const { settings } = state;
  if (!settings.picker) return;
  settings.picker = null;
  settings.errors.delete('repos');
  refresh('settings');
}

async function addTyped() {
  const box = $('#repoPath');
  const path = box.value;
  closePicker();
  const added = await changeFeature('repos', true, 'flow/repos', { path }, (refusal) => openPicker(path, refusal));
  if (added && box.value === path) box.value = '';
}

async function addPicked() {
  const { picker } = state.settings;
  const box = $('#repoPath');
  const typed = box.value;
  const paths = picker.rows.map(({ path }) => path).filter((path) => picker.picked.has(path));
  if (!await changeFeature('repos', true, 'flow/repos', { paths })) return;
  if (box.value === typed) box.value = '';
  if (state.settings.picker !== picker) return;
  closePicker();
  if ([document.body, $('#repoPickAdd')].includes(document.activeElement)) box.focus();
}

function pick({ target }) {
  const { picked } = state.settings.picker;
  if (target.checked) picked.add(target.dataset.pick);
  else picked.delete(target.dataset.pick);
  refresh('settings');
}

function pickAll({ target }) {
  const { picker } = state.settings;
  picker.picked = new Set(target.checked ? picker.rows.filter((row) => !isAdded(row)).map(({ path }) => path) : []);
  refresh('settings');
}

async function saveLanguage() {
  const { settings } = state;
  const language = $('#language').value;
  Object.assign(settings, { language, savingLanguage: true, languageError: null });
  refresh('settings');
  const { error } = await request('/api/language', { language });
  settings.savingLanguage = false;
  if (error) Object.assign(settings, { language: null, languageError: error });
  refresh('settings');
}

const tabOf = (name) => $(`#${name}Tab`);

function drawTabs() {
  const shown = settingsTab(state.settingsPane, state.canConfigure);
  for (const name of TABS) {
    const tab = tabOf(name);
    tab.hidden = name === 'routine' && !state.canConfigure;
    tab.setAttribute('aria-selected', String(name === shown));
    tab.tabIndex = name === shown ? 0 : -1;
    $(`#${name}Pane`).hidden = name !== shown;
  }
}

function drawLanguage() {
  const { language, savingLanguage, languageError } = state.settings;
  const select = $('#language');
  const shown = language ?? state.languageSetting;
  if (select.value !== shown) select.value = shown;
  lock(select, savingLanguage);
  setText($('#languageError'), wordsOf(languageError));
}

function drawPauses(saved, disabled) {
  let changed = false;
  let valid = true;
  for (const [ai, selector] of Object.entries(PAUSE_INPUTS)) {
    const input = $(selector);
    const value = state.settings.pauseEdits[ai] ?? String(saved[ai]);
    // Writing into a number input while it is being typed in moves the caret or drops what is not a number yet.
    if (input.value !== value) input.value = value;
    lock(input, disabled);
    const percent = Number(value);
    if (percent !== saved[ai]) changed = true;
    if (!(Number.isInteger(percent) && percent >= 1 && percent <= 100)) valid = false;
  }
  lock($('#pauseAtSave'), disabled || !changed || !valid);
}

function drawRepos(repos, disabled) {
  const list = $('#repoList');
  keyed(list, repos, {
    key: ({ id }) => id,
    html: ({ id, path }) => `<li title="${esc(id)}"><span>${esc(path)}</span><button class="txt" type="button" data-rm="${esc(id)}"></button></li>`,
  });
  [...list.children].forEach((row, i) => {
    const button = row.querySelector('button');
    setText(button, t('common.remove'));
    button.setAttribute('aria-label', t('routine.removeRepo', { path: repos[i].path }));
    lock(button, disabled);
  });
  lock($('#repoAdd'), disabled);
}

function drawPicker(disabled) {
  const { picker } = state.settings;
  $('#repoPicker').hidden = !picker;
  if (!picker) return;
  const { rows, picked, note } = picker;
  const list = $('#repoChoices');
  const saved = savedPaths();
  const free = rows.filter((row) => !isAdded(row, saved)).length;
  setText($('#repoPickerTitle'), t(note ? 'routine.foundAtLeast' : 'routine.found', { n: rows.length }));
  setText($('#repoPickerNote'), note ?? '');
  keyed(list, rows, {
    key: ({ path }) => path,
    html: ({ path, name }) => `<label title="${esc(path)}"><input type="checkbox" data-pick="${esc(path)}"><span>${esc(name)}</span><span class="muted" data-added></span></label>`,
  });
  [...list.children].forEach((label, i) => {
    const box = label.querySelector('input');
    const added = isAdded(rows[i], saved);
    setText(label.querySelector('[data-added]'), added ? t('routine.added') : '');
    box.checked = picked.has(rows[i].path);
    lock(box, disabled || added);
  });
  const all = $('#repoPickAll');
  all.checked = free > 0 && picked.size === free;
  all.indeterminate = picked.size > 0 && picked.size < free;
  lock(all, disabled || !free);
  lock($('#repoPickAdd'), disabled || !picked.size);
  lock($('#repoPickCancel'), disabled);
}

// Nothing that can be typed in is drawn anew: a push may arrive at any time.
function drawFeatures() {
  const { features, errors, loadError } = state.settings;
  const view = viewNow();
  const problem = onFeatureTab() && features?.configProblem;
  setText($('#settingsProblem'), problem ? t('set.broken', { problem }) : '');
  setText($('#settingsLoadError'), onFeatureTab() ? wordsOf(loadError) : '');
  $('#generalFeatures').hidden = !state.canConfigure;
  $('#routineRows').hidden = !view.repos;
  for (const row of Object.keys(SWITCHES)) {
    if (!view[row]) continue;
    $(`#feature-${row}`).setAttribute('aria-checked', String(view[row].on));
    lock($(`#feature-${row}`), view[row].disabled);
  }
  for (const row of NOTED) if (view[row]) setText($(`#feature-${row}-note`), view[row].note);
  for (const row of [...Object.keys(SWITCHES), 'pauseAt', 'repos']) setText($(`#feature-${row}-error`), wordsOf(errors.get(row)));
  drawPicker(!view.repos || view.repos.disabled);
  if (!view.repos) return;
  drawPauses(features.flow.pauseAt, view.pauseAt.disabled);
  drawRepos(features.flow.repos, view.repos.disabled);
}

function showTab(name) {
  // What was pressed before has been left, also when this is the same tab again.
  state.afterEnter = null;
  state.settingsPane = settingsTab(name, state.canConfigure);
  refresh('settings');
  if (featuresShown()) loadFeatures();
}

function moveTab(event) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const tabs = TABS.filter((name) => !tabOf(name).hidden);
  const at = tabs.indexOf(state.settingsPane);
  const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: -1 }[event.key];
  if (to === undefined) return;
  event.preventDefault();
  const name = tabs[(to + tabs.length) % tabs.length];
  showTab(name);
  tabOf(name).focus();
}

// Returns false, and keeps the tab, when the Routines page keeps an unsaved edit.
export function openSettings(tab) {
  const { view, settingsPane } = state;
  state.settingsPane = tab;
  if (!openView('settings')) {
    state.settingsPane = settingsPane;
    return false;
  }
  if (view === 'settings') showTab(tab);
  return true;
}

export function allowSettings(canConfigure) {
  const gained = canConfigure && !state.canConfigure;
  state.canConfigure = canConfigure;
  if (state.view === 'settings') state.settingsPane = settingsTab(state.settingsPane, canConfigure);
  refresh('settings');
  if (gained && featuresShown()) loadFeatures();
}

export function initSettings() {
  initNotifySettings();
  register('settings', () => { drawTabs(); drawLanguage(); drawFeatures(); });
  onView('settings', () => { showTab(state.settingsPane); loadNotifySettings(); });
  on('language', () => Object.assign(state.settings, { language: null, languageError: null }));
  on('features_changed', () => { if (featuresShown()) void readFeatures(); });
  on('connected', () => { if (featuresShown()) loadFeatures(); });
  addEventListener('focus', () => {
    if (featuresShown()) loadFeatures();
    if (state.view === 'settings') retryNotifySettings(state.settingsPane);
  });

  for (const name of TABS) tabOf(name).addEventListener('click', () => showTab(name));
  $('#settingsTabs').addEventListener('keydown', moveTab);
  $('#language').addEventListener('change', saveLanguage);
  for (const row of Object.keys(SWITCHES)) $(`#feature-${row}`).addEventListener('click', () => pressSwitch(row));
  for (const [ai, selector] of Object.entries(PAUSE_INPUTS)) $(selector).addEventListener('input', () => typePause(ai));
  $('#pauseAtSave').addEventListener('click', savePauses);

  $('#repoList').addEventListener('click', ({ target }) => {
    const id = target.closest('button')?.dataset.rm;
    if (id !== undefined) void changeFeature('repos', true, 'flow/repos/delete', { id });
  });
  $('#repoAdd').addEventListener('click', addTyped);
  $('#repoPath').addEventListener('input', closePicker);
  $('#repoPath').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !event.repeat) $('#repoAdd').click();
  });
  $('#repoChoices').addEventListener('change', pick);
  $('#repoPickAll').addEventListener('change', pickAll);
  $('#repoPickAdd').addEventListener('click', addPicked);
  $('#repoPickCancel').addEventListener('click', () => {
    closePicker();
    $('#repoPath').focus();
  });
}
