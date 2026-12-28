import { initCommands } from './commands.js';
import { initComposer } from './composer.js';
import { initContext } from './context.js';
import { initConversation } from './conversation.js';
import { initDock } from './dock.js';
import { $, refreshTimes, setText } from './dom.js';
import { initEditor } from './edit.js';
import { initEditForm } from './edit-form.js';
import { initEditPage } from './edit-page.js';
import { initEditSteps } from './edit-steps.js';
import { applyLanguage, setLanguageSetting, t } from './i18n.js';
import { initList } from './list.js';
import { checkAuth, initLogin, showLogin } from './login.js';
import { initNew } from './new.js';
import { initNotifications } from './notifications.js';
import { initPermissions } from './permissions.js';
import { initPhotos, placeNow } from './photos.js';
import { initPresses } from './presses.js';
import { initQuestions } from './questions.js';
import { closeReader, initReader } from './reader.js';
import { refresh, refreshAll, register } from './render.js';
import { initAnswers } from './run-answers.js';
import { initRoutineMeta } from './routine-meta.js';
import { initRunDock } from './run-dock.js';
import { initSteps } from './run-steps.js';
import { initRunView } from './run-view.js';
import { initRuns, offerRuns } from './runs.js';
import { initSessions } from './sessions.js';
import { allowSettings, initSettings } from './settings.js';
import { connect, on, send } from './socket.js';
import { loadStored, state } from './state.js';
import { initTheme } from './theme.js';
import { initUsage } from './usage.js';
import { initViews, offerRoutines } from './views.js';
import { initWorkflows } from './workflows.js';

const QUIET_MS = 1000;
const TIMES_MS = 30_000;

// Returns the start of a quiet second: a page that has only just begun to connect is not disconnected.
function initConnection() {
  let quiet = false;
  let timer;
  register('connection', () => {
    if (state.connected) quiet = false;
    const lost = !state.connected && !quiet;
    const told = state.connected ? t('app.connected') : lost ? t('app.disconnected') : '';
    $('#logo').dataset.on = String(state.connected);
    $('#logo').title = told;
    setText($('#logoStatus'), told);
    $('#lost').hidden = !lost;
    for (const line of [$('#lostLine'), $('#runLostLine')]) line.hidden = !lost;
    refresh('commands', 'composer', 'dock', 'notifications', 'runDock', 'reader');
  });
  return () => {
    quiet = true;
    clearTimeout(timer);
    timer = setTimeout(() => { quiet = false; refresh('connection'); }, QUIET_MS);
    refresh('connection');
  };
}

function takeLanguage({ setting }) {
  setLanguageSetting(setting);
  applyLanguage(document);
  refreshAll();
  send({ type: 'dashboard_language', language: state.language });
}

function takeFeatures({ features }) {
  const has = (name) => Array.isArray(features) && features.includes(name);
  allowSettings(has('feature_settings'));
  if (!has('flow_cards')) closeReader();
  state.canAsk = has('flow_questions');
  state.canAttachPhotos = has('flow_photos');
  offerRuns(has('flow_cards'));
  offerRoutines(has('flow'));
  refresh('usage', 'new', 'runDock');
}

export function start() {
  loadStored();
  initTheme();
  initPresses();
  initViews();
  initRoutineMeta();
  const beginQuiet = initConnection();
  beginQuiet();
  initLogin(() => { beginQuiet(); connect(); });
  register('times', () => refreshTimes(document, Date.now()));
  setInterval(() => refresh('times', 'usage', 'runHead', 'steps', 'workflows'), TIMES_MS);

  initSessions();
  initAnswers();
  initRuns();
  initList();
  initPermissions();
  initQuestions();
  initConversation();
  initRunView();
  // Its card of a limit shows the usage, which is taken there first.
  initUsage();
  initRunDock();
  initReader();
  initCommands();
  initComposer();
  initDock();
  initContext();
  initSteps();
  initWorkflows();
  initNotifications();
  initNew();
  initPhotos({ placeNow });
  initSettings();
  initEditor();
  initEditPage();
  initEditSteps();
  initEditForm();
  on('language', takeLanguage);
  // After those of the modules: the editor has to know that routines are off before its page is closed or kept.
  on('hub_info', takeFeatures);

  setLanguageSetting('auto');
  applyLanguage(document);
  refreshAll();
  void checkAuth().then((ok) => (ok ? connect() : showLogin()));
}
