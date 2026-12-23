import { refresh } from './render.js';
import { on } from './socket.js';
import { state } from './state.js';

export function openPermissions(sessionId) {
  return (state.permissionRequests[sessionId] ?? []).filter((r) => !r.resolved).sort((a, b) => a.timestamp - b.timestamp);
}

export function formatToolName(toolName, inputPreview) {
  if (toolName.endsWith('__notify') || toolName === 'notify') {
    try {
      const { title } = JSON.parse(inputPreview);
      if (title) return title;
    } catch {
      // The preview of a long input is cut off, which is no JSON any more.
      const title = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(inputPreview);
      if (title) return title[1];
    }
  }
  const mcp = /__([^_]+)$/.exec(toolName);
  return mcp ? mcp[1].charAt(0).toUpperCase() + mcp[1].slice(1) : toolName;
}

const find = ({ sessionId, requestId }) => state.permissionRequests[sessionId]?.find((r) => r.requestId === requestId);

// The hub may send a request again that looked answered here: the answer never arrived, so it waits once more.
function take({ sessionId, requestId, toolName, description, inputPreview, timestamp, choices }) {
  const request = {
    requestId, toolName, description, inputPreview, timestamp, choices: choices ?? null,
    resolved: false, behavior: null, sent: null, outcome: null,
  };
  const known = find({ sessionId, requestId });
  if (known) Object.assign(known, request);
  else (state.permissionRequests[sessionId] ??= []).push(request);
}

function settle(message, result) {
  const request = find(message);
  if (request) Object.assign(request, { resolved: true, behavior: null, outcome: null, ...result });
}

export function initPermissions() {
  on('permission_request', (message) => {
    take(message);
    refresh('sessions');
  });
  on('permission_response', (message) => {
    settle(message, { behavior: message.behavior });
    refresh('sessions');
  });
  on('permission_resolved', (message) => {
    settle(message, { outcome: message.state });
    refresh('sessions');
  });
  on('permission_pending', ({ requests }) => {
    for (const sessionId of Object.keys(state.permissionRequests)) {
      for (const { requestId } of openPermissions(sessionId)) settle({ sessionId, requestId }, { outcome: 'expired' });
    }
    requests.forEach(take);
    refresh('sessions');
  });
}
