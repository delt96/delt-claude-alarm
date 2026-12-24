import { setKnownModels } from './flow-model.js';
import { refresh } from './render.js';
import { request } from './request.js';
import { on } from './socket.js';
import { state } from './state.js';
import { onView } from './views.js';

async function readMeta(meta) {
  Object.assign(meta, { reading: true, outdated: false });
  const { error = null, ...value } = await request('/api/flows/meta');
  Object.assign(meta, { error, reading: false });
  if (!error) {
    meta.value = value;
    setKnownModels(value.models);
  }
  refresh('run', 'new');
}

// For whatever draws with it, each time it does. After a failure the next one that asks does not read it again at once.
export function needMeta() {
  const meta = state.routineMeta;
  if (meta.outdated && !meta.reading) void readMeta(meta);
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
  onView('run', () => { if (state.routineMeta.error) outdate(); });
}
