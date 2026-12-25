import { setKnownModels } from './flow-model.js';
import { refresh } from './render.js';
import { request } from './request.js';
import { on } from './socket.js';
import { state } from './state.js';
import { onView } from './views.js';

const redraw = () => refresh('run', 'new', 'editor');

// Reads now. The newest read wins: the answer to an older one is dropped.
export async function readMeta() {
  const meta = state.routineMeta;
  const read = ++meta.read;
  const { refreshed } = meta;
  Object.assign(meta, { reading: true, outdated: false });
  const { error = null, ...value } = await request('/api/flows/meta');
  if (read !== meta.read) return meta;
  Object.assign(meta, { error, reading: false });
  if (!error) {
    // An answer already on its way may hold the list from before a refresh of the models.
    if (refreshed !== meta.refreshed) value.models = meta.value.models;
    meta.value = value;
    setKnownModels(value.models);
  }
  redraw();
  return meta;
}

// Resolves to what the hub answered, with error when the lists could not be read again.
export async function refreshModels() {
  const meta = state.routineMeta;
  const answer = await request('/api/flows/models/refresh', {});
  if (!answer.error && meta.value) {
    meta.value.models = answer.models;
    meta.refreshed++;
    setKnownModels(answer.models);
    redraw();
  }
  return answer;
}

// For whatever draws with it, each time it does. After a failure the next one that asks does not read it again at once.
export function needMeta() {
  const meta = state.routineMeta;
  if (meta.outdated && !meta.reading) void readMeta();
}

// What was asked before routines went off or came back is dropped: a hub with routines off refuses all of it.
function dropReads({ features }) {
  const offered = Array.isArray(features) && features.includes('flow');
  if (offered === state.routinesOffered) return;
  const meta = state.routineMeta;
  Object.assign(meta, { read: meta.read + 1, reading: false, outdated: true, error: null });
}

export function initRoutineMeta() {
  const outdate = () => {
    state.routineMeta.outdated = true;
    refresh('runDock', 'new');
  };
  on('flow_config', ({ pauseAt }) => {
    if (pauseAt) state.pauseAt = pauseAt;
    outdate();
  });
  on('connected', outdate);
  on('hub_info', dropReads);
  onView('run', () => { if (state.routineMeta.error) outdate(); });
}
