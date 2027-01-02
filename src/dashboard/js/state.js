const MSG_STORAGE_KEY = 'claude-alarm-messages';
const MSG_LIMIT = 5;
const META_STORAGE_KEY = 'claude-alarm-session-meta';
const ASK_STORAGE_KEY = 'claude-alarm-ask-model';

const repoAdd = () => ({
  open: false,  // only in New: the box was asked for
  picker: null,  // the repositories found inside a typed folder: { rows, picked, note }
  adding: false,
  asked: null,  // stands for the request that the box waits for, null once the box was closed
  error: null,
  parts: null,  // these three are given by initRepoAdd()
  saved: null,
  add: null,
});

function fresh() {
  return {
    ws: null,
    sessions: {},
    selectedSession: null,
    messages: {},
    notifications: [],
    unread: {},
    waitingReply: {},
    permissionRequests: {},  // sessionId -> [{ requestId, toolName, description, inputPreview, timestamp, resolved, outcome, expirySeen }]
    sessionMeta: { names: {}, order: [] },  // custom names + order, keyed by volatile sessionId
    codexAdapters: [],
    creating: null,  // the folder of the Codex chat that is being created
    createError: null,  // why it could not be: { text } from the hub, or { key, params }
    opensCreated: false,  // nobody has chosen a session since Create was pressed
    pendingSelect: null,  // the created chat whose session has not arrived yet
    copied: null,  // the command or path that was just copied: { id } or { path, failed }
    scrollToEnd: false,
    scrollPinned: true,
    closeArmed: null,
    controlPending: {},
    clearArmed: null,
    questionNotes: new Set(),  // the questions that a notification was made for: session id and request id
    questionDrafts: {},  // requestId -> { questionId: { choice, other } }
    composing: null,  // the message box, answer field, folder or request box with text that is still being composed
    mousePress: false,  // a button in the dock or a notification is being pressed with the mouse
    rests: {},  // the timers that run while the clicks of a place ('dock', 'notes') or the 'keys' are not taken
    outdatedPresses: {},  // place -> it rested when the mouse or finger went down, or has changed since
    keyRequest: null,  // the request that Enter and Esc answer once they are taken
    lostField: null,  // the answer field that had the focus when it went: { key, act, caret }
    readingImages: {},  // sessionId -> FileReader
    usageLimits: null,
    knownModels: null,  // the models each AI offers, for telling apart two with the same short name
    workflows: [],
    runsOffered: false,
    runs: {},  // run id -> its card, as the hub sends it
    runsKnown: false,  // the hub has sent its list of runs
    callTokens: {},  // run id -> { call id: its context }, only for calls that run now
    runProblems: [],
    pauseAt: null,
    selectedRun: null,  // never together with selectedSession
    fullRuns: {},  // run id -> { run, finish, error, reading }, only for a run that is looked at. finish: how far one came that is done
    runLines: { id: null, made: new Map() },  // the lines of the chosen run's conversation: key -> { about, markup }
    docs: new Map(),  // run id/document id -> { text } | { error }, or undefined while it is read
    reader: null,  // the window over the page: { pages, raw }, the last page is the one that is shown. A page: { kind, runId, … }, and top is where it was left
    readerOpener: null,
    readerShown: null,  // what the text in it was made from
    pressedOutside: false,
    photoViewPressedOutside: false,
    readerAsked: null,  // the document in the reader that a run waited for: { runId, artifactId }
    releasing: null,  // the calls whose release is being asked about: run id and visit
    readerFootShown: null,  // what the buttons under it were for
    answering: {},  // run id -> { isOver, done, isQuestion }: an answer or a question was sent, done once the hub took it; isOver(run) once the run shows it
    decisionsSent: [],  // those the hub has not answered yet: { runId, nodeId, resolve }
    runErrors: {},  // run id -> why its last answer was not taken
    closeErrors: {},  // run id -> why its card could not be closed, as request() tells it
    fixes: {},  // run id -> { open, visit, text, reworkTo }: what has to be changed, open only for the stop with that visit
    limitPicks: {},  // run id and the key of a limit wait -> { the blocked list of models, as JSON: the one that was picked, as JSON }
    askTimer: null,  // runs only while a question of the chosen run is answered
    askOffered: {},  // run id -> the model that its question box showed last
    pushPreview: null,  // what the push that is asked about would do: { key, runId, nodeId, value, error, reading, readAt }, see watchPush()
    pushOpen: {},  // run id and the key of the wait -> { more, commits, moved, revived }: the records and the lists of commits that are unfolded. Of a finished run: { how }
    pushPicks: {},  // the same key -> { decision id: 'fix' | 'keep' }, only those that were pressed
    leavingPush: null,  // the key of the stop whose push is about to be left out
    needTexts: {},  // run id and the key of the wait -> what is written for the worker
    rulingPicks: {},  // run id and the key of the wait -> { finding id: 'fix' | 'keep' }
    repeatsOpen: {},  // run id and the key of the wait -> true while the findings let be before are unfolded
    canAsk: false,  // the hub takes questions about a run that has ended
    askRole: undefined,  // the model that was picked last for a question: { ai, model, effort }
    routineMeta: { value: null, error: null, reading: false, outdated: true, read: 0, refreshed: 0 },  // GET /api/flows/meta: see routine-meta.js
    routinesGuard: { mayLeave: () => true, hasUnsaved: () => false },  // given by edit.js: see guardRoutines()
    editor: {
      defs: null,  // the last GET /api/flows/definitions
      defsError: null,
      read: 0,  // the newest read: the answer to an older one is dropped
      latest: null,  // what the newest read resolves to
      off: false,  // routines were turned off
      edit: null,  // what startEdit() made
      node: null,  // the id of the chosen step
      busy: false,  // it is being saved, deleted or read again
      message: null,  // beside the buttons: { key, params, bad, reload, warned }, put into words when it is drawn
      notice: null,  // the same, above the steps
      renaming: null,  // the name before its box was opened
      pressed: null,  // the edit that was shown when Delete went down
      lane: null,  // the name of a phase that is being changed: { index, text, error }
      adding: null,  // where the kinds of a new step are open: the index of a phase, or 'end' for a new phase
      drag: null,  // the step that is being dragged: { id }
      formOf: null,  // what the settings in the right column are of: { edit, id }
      picking: new Set(),  // the fields whose list of models is open
      roleDrag: null,  // the model that is being dragged: { field, from }
      modelsRead: null,  // the last time the models were asked to be read again: { busy, error }
      rowsWait: false,  // something in the settings is being pressed: their rows stay until it has been
      tab: null,  // the tab of an implementation: 'tiers' | 'review' | 'help', null for the first one
      tierDraft: null,  // the names of the tiers as they are typed, until they are taken
      fixesBefore: null,  // the review of the tasks when the focus went into the box with the number of fixes
      conductorOpen: false,
    },
    armed: null,  // what was pressed once and asks once more: { key, at }
    runDockShown: null,  // what the buttons there were for
    runNotes: new Set(),  // the waits that a notification was made for
    canConfigure: false,
    canAttachPhotos: false,  // the hub takes photos of runs
    lastPhoto: 0,  // the key of the newest attached photo
    photoPicker: null,  // the place that the file picker was opened for
    routinesOffered: false,
    settingsPane: undefined,  // the tab: 'general' | 'routine' | 'webhook' | 'telegram'
    // What goes wrong there is kept as { text } from the hub, or { key, params }: see request.js.
    settings: {
      language: null,  // the one that was chosen, until the hub tells it
      savingLanguage: false,
      languageError: null,
      features: null,  // null until they are read
      logins: null,
      featuresRead: 0,  // the newest read: the answer to an older one is dropped
      loginsRead: 0,
      loadError: null,
      busy: new Map(),  // row -> the value that was pressed, while its request is out
      ended: new Set(),  // rows whose request has ended, but whose result has not been read yet
      errors: new Map(),
      pauseEdits: {},  // only the percentages typed over the saved ones, so that a push does not undo them
      groupEdit: null,  // the open box of a repository group: { id, was, name, picked }, id is null for a new one
    },
    repoAdds: { settings: repoAdd(), new: repoAdd() },
    newTab: undefined,  // the tab seen last: 'routine' | 'claude' | 'codex'
    newRun: {
      defId: null,  // null until there is one to choose
      repoIds: null,  // the same. One that is gone stays in it until the person chooses again
      groupId: null,  // the group that was pressed last, also while other repositories than its own are checked
      docDirId: null,
      recheck: false,  // choices that are gone are to be dropped once the routines have been read again
      repoChosen: false,  // the person has checked or added a repository, or pressed a group
      docsShown: false,  // the only document folder is another one than before
      photos: [],  // the attached ones: see photos.js
      photoNotices: [],  // why files were left out: { key, params }
      added: [],  // the ids of repositories just added, until the list that holds them has been read
      naming: null,  // the open box that saves the checked repositories as a group: { saving, error }
      starting: false,
      error: null,
    },
    webhook: { rows: null, lastRow: 0, read: 0, ready: false, failed: false, saving: false, edits: 0, status: null },
    telegram: { step: 1, read: 0, ready: false, failed: null, loadError: null, saving: false, status: null, detect: null, chats: [] },
    lockedFocus: null,  // the control that had the focus when it was locked
    enterDown: false,
    afterEnter: null,  // what is done once Enter is let go
    language: 'en',
    languageSetting: 'auto',
    connected: false,
    view: 'chat',  // 'chat' | 'run' | 'new' | 'routines' | 'settings'
    pane: 'list',  // 'list' | 'main'
    railOpen: false,
    railOpener: null,  // the button that opened the right column
    lastNotification: 0,  // the id of the newest one
    flash: null,  // what flashes in the title: { text, ofRun, stop }
    drafts: {},  // sessionId -> { text, image }, 'run:<run id>' and 'ask:<run id>' -> { text }
    boxSession: null,  // whose draft is in the message box
    boxImage: null,
    mention: null,  // the open @ list: { ids, index, start }
    mentionLost: false,  // the list closed by itself, because the chosen session is gone
    shownSession: null,
    sessionsKnown: false,  // the hub has sent its list
    forgetTimers: {},  // sessionId -> timer that clears what is kept of a session that is gone
    renaming: null,
    renamingTitle: null,
    dragging: null,
    drawings: new Map(),
    handlers: new Map(),
    viewOpeners: new Map(),
    visibleView: null,
  };
}

export const state = fresh();

export function resetState() {
  for (const key of Object.keys(state)) delete state[key];
  Object.assign(state, fresh());
}

export function saveMessages() {
  try {
    const data = {};
    for (const [sid, msgs] of Object.entries(state.messages)) {
      if (msgs.length) {
        // Exclude imageData to save localStorage space
        data[sid] = msgs.slice(-MSG_LIMIT).map(m => {
          if (m.imageData) return { ...m, imageData: null, imageName: m.imageName ? '[image] ' + m.imageName : null };
          return m;
        });
      }
    }
    localStorage.setItem(MSG_STORAGE_KEY, JSON.stringify(data));
  } catch {}
}

export function saveSessionMeta() {
  try { localStorage.setItem(META_STORAGE_KEY, JSON.stringify(state.sessionMeta)); } catch {}
}

function loadMessages() {
  try {
    const raw = localStorage.getItem(MSG_STORAGE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      for (const [sid, msgs] of Object.entries(data)) {
        if (Array.isArray(msgs) && msgs.length) state.messages[sid] = msgs;
      }
    }
  } catch {}
}

// Keyed by sessionId, which is volatile: same id survives a browser refresh
// (terminal stays alive) but changes on reconnect/server restart, so renamed
// names and custom order naturally reset when a session truly ends.
function loadSessionMeta() {
  try {
    const raw = localStorage.getItem(META_STORAGE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      state.sessionMeta = {
        names: (data && typeof data.names === 'object' && data.names) || {},
        order: Array.isArray(data && data.order) ? data.order : [],
      };
    }
  } catch {}
}

export function saveAskRole(role) {
  state.askRole = role;
  try { localStorage.setItem(ASK_STORAGE_KEY, JSON.stringify(role)); } catch {}
}

function loadAskRole() {
  try { state.askRole = JSON.parse(localStorage.getItem(ASK_STORAGE_KEY)) ?? undefined; } catch {}
}

export function loadStored() {
  loadMessages();
  loadSessionMeta();
  loadAskRole();
}
