import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { lock, onceEnterIsUp } from './presses.js';
import { refresh, register } from './render.js';
import { drawRepoAdd, initRepoAdd } from './repo-add.js';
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
  aiWork: {
    path: 'flow/ai-work',
    body: (enabled) => (enabled ? { enabled, confirmed: true } : { enabled }),
    asks: (on) => on,
    allow: () => window.confirm(`${t('routine.aiWorkAsk')}\n\n${t('routine.aiWorkNote')}`),
  },
};
const NOTED = ['codex', 'agy', 'flow', 'ais', 'repos', 'repoGroups', 'fullAccess', 'aiWork'];
// The hub words what it refuses in English only.
const GROUP_REFUSALS = {
  'Enter a name': 'edit.nameNeeded',
  'Choose at least one repository': 'routine.groupNoRepo',
  'Repository group not found': 'routine.groupGone',
};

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
    repoGroups: row('repoGroups', true, !flow.repos.length,
      !flow.repos.length ? t('routine.groupsNeedRepo') : !flow.repoGroups.length && t('routine.noGroups')),
    fullAccess: row('fullAccess', flow.fullAccess, false, t('routine.fullAccessNote')),
    aiWork: row('aiWork', flow.aiWork, false, t('routine.aiWorkNote')),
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
  if (features.flow.enabled) {
    const picked = settings.groupEdit?.picked ?? new Set();
    // The hub refuses a group with a repository that is gone.
    for (const id of picked) if (!features.flow.repos.some((repo) => repo.id === id)) picked.delete(id);
    return;
  }
  settings.pauseEdits = {};
  settings.groupEdit = null;
  state.repoAdds.settings.picker = null;
}

async function readLogins() {
  const { settings } = state;
  const read = ++settings.loginsRead;
  const { error, ...logins } = await request('/api/settings/logins');
  if (read !== settings.loginsRead || error) return;
  settings.logins = logins;
  refresh('settings');
}

async function changeFeature(row, pressed, path, body, refuse = (error) => state.settings.errors.set(row, error)) {
  const { busy, ended, errors } = state.settings;
  errors.delete(row);
  busy.set(row, pressed);
  refresh('settings');
  const answer = await request(`${FEATURES}/${path}`, body);
  if (answer.error) refuse(answer.error);
  // The row stays as it was pressed until a read that began after its request shows what came of it.
  ended.add(row);
  void readFeatures();
  refresh('settings');
  return answer;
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
  if ((await changeFeature('pauseAt', true, 'flow/pause-at', at)).error) return;
  settings.pauseEdits = {};
  // The read that shows the saved values is still out.
  if (settings.features.flow.enabled) settings.features.flow.pauseAt = at;
  refresh('settings');
}

async function removeRepo(id) {
  const adds = state.repoAdds.settings;
  adds.error = null;
  await changeFeature('repos', true, 'flow/repos/delete', { id }, (error) => { adds.error = error; });
}

export function groupRefusal(error) {
  const [, id] = /^Repository not found: (.+)$/.exec(error.text) ?? [];
  if (id) return { key: 'routine.groupRepoGone', params: { id } };
  return Object.hasOwn(GROUP_REFUSALS, error.text) ? { key: GROUP_REFUSALS[error.text] } : error;
}

const changeGroups = (path, body) => changeFeature('repoGroups', true, path, body,
  (error) => state.settings.errors.set('repoGroups', groupRefusal(error)));

function editGroup(group) {
  const { settings } = state;
  const { id, name, repoIds } = group ?? { id: null, name: '', repoIds: [] };
  if (!settings.groupEdit || settings.groupEdit.id !== id) {
    settings.groupEdit = { id, was: name, name, picked: new Set(repoIds) };
    settings.errors.delete('repoGroups');
  }
  refresh('settings');
  $('#repoGroupName').focus();
}

// For a button that replaces what was pressed. It may be locked until the settings have been read again, and lock() then
// gives it the focus. Whoever has gone on to another control keeps the focus there.
export function passFocus(button) {
  const { activeElement: held, body } = document;
  if (held && held !== body && !held.disabled && !held.closest('[hidden]')) return;
  if (button.disabled) state.lockedFocus = button;
  else button.focus();
}

function closeGroup() {
  const { settings } = state;
  const { id } = settings.groupEdit;
  settings.groupEdit = null;
  refresh('settings');
  const opener = [...$('#repoGroupList').querySelectorAll('[data-edit]')].find(({ dataset }) => dataset.edit === id);
  passFocus(opener ?? $('#repoGroupNew'));
}

async function saveGroup() {
  const { settings } = state;
  const { groupEdit } = settings;
  const { id, name, picked } = groupEdit;
  const { error } = await changeGroups('flow/repo-groups', { ...(id !== null && { id }), name, repoIds: [...picked] });
  if (!error && settings.groupEdit === groupEdit) closeGroup();
}

async function removeGroup(id) {
  const { settings } = state;
  if ((await changeGroups('flow/repo-groups/delete', { id })).error) return;
  if (settings.groupEdit?.id === id) settings.groupEdit = null;
  refresh('settings');
  passFocus($('#repoGroupNew'));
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
}

function drawGroups(groups, disabled) {
  const { groupEdit } = state.settings;
  const list = $('#repoGroupList');
  lock($('#repoGroupNew'), disabled);
  // What can change is not in the markup, so that the buttons of a group that was edited keep the focus.
  keyed(list, groups, {
    key: ({ id }) => id,
    html: ({ id }) => `<li><div><b></b><p class="muted"></p></div><button class="txt" type="button" data-edit="${esc(id)}"></button><button class="txt" type="button" data-rm="${esc(id)}"></button></li>`,
  });
  [...list.children].forEach((row, i) => {
    const { id, name, repoIds } = groups[i];
    setText(row.querySelector('b'), name);
    setText(row.querySelector('p'), repoIds.join(', '));
    if (groupEdit?.id === id) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
    for (const [act, word, label] of [['edit', 'common.edit', 'routine.editGroup'], ['rm', 'edit.delete', 'routine.deleteGroup']]) {
      const button = row.querySelector(`[data-${act}]`);
      setText(button, t(word));
      button.setAttribute('aria-label', t(label, { name }));
      lock(button, disabled);
    }
  });
}

function drawGroupEdit(repos, disabled) {
  const { groupEdit, busy } = state.settings;
  const form = $('#repoGroupForm');
  form.hidden = !groupEdit;
  if (!groupEdit) return;
  const { id, was, name, picked } = groupEdit;
  const saving = busy.has('repoGroups');
  const box = $('#repoGroupName');
  form.setAttribute('aria-label', id === null ? t('routine.newGroup') : t('routine.editGroup', { name: was }));
  // Writing the same text again would move the caret.
  if (box.value !== name) box.value = name;
  lock(box, saving);
  const choices = $('#repoGroupRepos');
  keyed(choices, repos, {
    key: (repo) => repo.id,
    html: (repo) => `<label title="${esc(repo.path)}"><input type="checkbox" data-pick="${esc(repo.id)}"><span>${esc(repo.id)}</span></label>`,
  });
  for (const choice of choices.querySelectorAll('input')) {
    choice.checked = picked.has(choice.dataset.pick);
    lock(choice, saving);
  }
  lock($('#repoGroupSave'), disabled || !name.trim() || !picked.size);
  lock($('#repoGroupCancel'), saving);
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
  for (const row of [...Object.keys(SWITCHES), 'pauseAt', 'repoGroups']) setText($(`#feature-${row}-error`), wordsOf(errors.get(row)));
  drawRepoAdd('settings', { disabled: !view.repos || view.repos.disabled });
  if (!view.repos) return;
  drawPauses(features.flow.pauseAt, view.pauseAt.disabled);
  drawRepos(features.flow.repos, view.repos.disabled);
  drawGroups(features.flow.repoGroups, view.repoGroups.disabled);
  drawGroupEdit(features.flow.repos, view.repoGroups.disabled);
}

function showTab(name) {
  // What was pressed before has been left, also when this is the same tab again.
  state.afterEnter = null;
  state.settingsPane = settingsTab(name, state.canConfigure);
  refresh('settings');
  if (featuresShown()) loadFeatures();
}

// The tab that an arrow key, Home or End goes to
export function tabByKey(event, tabs, current) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return undefined;
  const at = tabs.indexOf(current);
  const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: -1 }[event.key];
  if (to === undefined) return undefined;
  event.preventDefault();
  return tabs[(to + tabs.length) % tabs.length];
}

function moveTab(event) {
  const name = tabByKey(event, TABS.filter((tab) => !tabOf(tab).hidden), state.settingsPane);
  if (name === undefined) return;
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
    if (id !== undefined) void removeRepo(id);
  });
  $('#repoGroupNew').addEventListener('click', () => editGroup(null));
  $('#repoGroupList').addEventListener('click', ({ target }) => {
    const { edit, rm } = target.closest('button')?.dataset ?? {};
    if (rm !== undefined) void removeGroup(rm);
    if (edit !== undefined) editGroup(state.settings.features.flow.repoGroups.find(({ id }) => id === edit));
  });
  $('#repoGroupName').addEventListener('input', ({ target }) => {
    const { groupEdit } = state.settings;
    // A composition that is broken off by hiding the box still ends with an input.
    if (!groupEdit) return;
    groupEdit.name = target.value;
    refresh('settings');
  });
  $('#repoGroupName').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !event.repeat) $('#repoGroupSave').click();
  });
  $('#repoGroupRepos').addEventListener('change', ({ target }) => {
    const { picked } = state.settings.groupEdit;
    if (target.checked) picked.add(target.dataset.pick);
    else picked.delete(target.dataset.pick);
    refresh('settings');
  });
  $('#repoGroupSave').addEventListener('click', saveGroup);
  $('#repoGroupCancel').addEventListener('click', () => {
    state.settings.errors.delete('repoGroups');
    closeGroup();
  });
  initRepoAdd('settings', {
    root: $('#repoRow'),
    saved: () => state.settings.features?.flow.repos ?? [],
    // What was refused is told by the box itself.
    add: (body) => changeFeature('repos', true, 'flow/repos', body, () => {}),
  });
}
