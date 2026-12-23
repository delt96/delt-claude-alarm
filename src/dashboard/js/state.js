const MSG_STORAGE_KEY = 'claude-alarm-messages';
const MSG_LIMIT = 5;
const META_STORAGE_KEY = 'claude-alarm-session-meta';

function fresh() {
  return {
    ws: null,
    sessions: {},
    selectedSession: null,
    messages: {},
    notifications: [],
    unread: {},
    waitingReply: {},
    permissionRequests: {},  // sessionId -> [{ requestId, toolName, description, inputPreview, timestamp, resolved, behavior }]
    sessionMeta: { names: {}, order: [] },  // custom names + order, keyed by volatile sessionId
    codexAdapters: [],
    pendingSelect: null,
    scrollToEnd: false,
    scrollPinned: true,
    closeArmed: null,
    controlPending: {},
    clearArmed: null,
    questionDrafts: {},  // requestId -> { questionId: { choice, other } }
    composing: null,  // the answer field with text that is still being composed
    mousePress: false,  // a button in the dock is being pressed with the mouse
    clickRest: null,  // the timer that is running while the dock takes no clicks
    pressOutdated: false,  // the cards rested when the mouse or finger went down, or have changed since
    keyRest: null,  // the same for Enter and Esc
    keyRequest: null,  // the request that Enter and Esc answer once they are taken
    lostField: null,  // the answer field that had the focus when it went: { key, act, caret }
    readingImages: {},  // sessionId -> FileReader
    usageLimits: null,
    workflows: [],
    canConfigure: false,
    settingsPane: undefined,
    language: 'en',
    languageSetting: 'auto',
    connected: false,
    view: 'chat',  // 'chat' | 'new' | 'routines' | 'settings'
    pane: 'list',  // 'list' | 'main'
    railOpen: false,
    unseenNotifications: 0,
    drafts: {},  // sessionId -> { text, image }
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

export function loadStored() {
  loadMessages();
  loadSessionMeta();
}
