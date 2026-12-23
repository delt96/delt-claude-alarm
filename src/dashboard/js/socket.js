import { checkAuth, showLogin } from './login.js';
import { refresh } from './render.js';
import { state } from './state.js';

const RETRY_MS = 3000;

// Register inside a function that start() calls, not while a module loads: see render.js.
const handlers = () => (state.handlers ??= new Map());

export function on(type, handler) {
  handlers().set(type, [...(handlers().get(type) ?? []), handler]);
}

function tell(message) {
  for (const handler of handlers().get(message?.type) ?? []) handler(message);
}

export function send(message) {
  if (state.ws?.readyState !== WebSocket.OPEN) return false;
  state.ws.send(JSON.stringify(message));
  return true;
}

export function connect() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${scheme}://${location.host}/ws/dashboard`);
  let opened = false;

  ws.onopen = () => {
    opened = true;
    state.ws = ws;
    state.connected = true;
    refresh('connection');
    // Not from the hub: for whoever has read something over HTTP, which the hub may have changed in the meantime.
    tell({ type: 'connected' });
  };
  ws.onclose = async () => {
    state.ws = null;
    state.connected = false;
    refresh('connection');
    // A refused socket does not say why: only a 401 of the hub means that the login is gone.
    if (!opened && !(await checkAuth())) return showLogin();
    setTimeout(connect, RETRY_MS);
  };
  ws.onmessage = ({ data }) => {
    let message;
    try { message = JSON.parse(data); } catch { return; }
    tell(message);
  };
}
