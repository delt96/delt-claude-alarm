import { t } from './i18n.js';
import { refresh } from './render.js';
import { request, wordsOf } from './request.js';
import { on, send } from './socket.js';
import { state } from './state.js';

// The hub tells of the changed run about 0.1 s after it took the answer. Until then the buttons on screen are those of the
// stop that has just been answered.
const LOCK_MS = 5000;

export function isAnswering(runId) {
  const sent = state.answering[runId];
  return sent !== undefined && !(sent.done && state.runs[runId]?.rev > sent.rev);
}

const redraw = () => refresh('runDock', 'reader');

function unlock(runId, sent) {
  if (state.answering[runId] === sent) delete state.answering[runId];
}

async function answer(runId, ask) {
  if (isAnswering(runId)) return false;
  if (!state.connected) {
    state.runErrors[runId] = t('fail.noHub');
    redraw();
    return false;
  }
  delete state.runErrors[runId];
  const sent = { rev: state.runs[runId]?.rev ?? 0, done: false };
  state.answering[runId] = sent;
  setTimeout(() => { unlock(runId, sent); redraw(); }, LOCK_MS);
  redraw();
  const { error } = await ask();
  if (error) {
    unlock(runId, sent);
    state.runErrors[runId] = wordsOf(error);
  } else sent.done = true;
  redraw();
  return !error;
}

// The hub answers the decisions of one socket in the order they came, but names only the run and the step.
function ask(message) {
  if (!send(message)) return { error: { key: 'fail.noHub' } };
  return new Promise((resolve) => { state.decisionsSent.push({ runId: message.runId, nodeId: message.nodeId, resolve }); });
}

const post = (runId, path, body = {}) => answer(runId, () => request(`/api/flows/runs/${encodeURIComponent(runId)}/${path}`, body));

export function decide(runId, nodeId, visit, action, extra = {}) {
  return answer(runId, () => ask({ type: 'flow_decision', runId, nodeId, visit, action, ...extra }));
}

export const resolvePause = (runId, nodeId, visit, action, taskId) => post(runId, 'resolve', { nodeId, action, visit, taskId });
// choice: { action, picks } or { action, on }
export const chooseLimit = (runId, nodeId, visit, choice, taskId) => post(runId, 'limit', { nodeId, visit, taskId, ...choice });
export const say = (runId, nodeId, visit, text) => post(runId, 'chat', { nodeId, visit, text });
export const confirmTalk = (runId, nodeId, visit) => post(runId, 'chat/confirm', { nodeId, visit });
export const cancelRun = (runId) => post(runId, 'cancel');
export const cleanUp = (runId) => post(runId, 'cleanup');

function takeResult({ runId, nodeId, ok, error }) {
  const at = state.decisionsSent.findIndex((sent) => sent.runId === runId && sent.nodeId === nodeId);
  if (at < 0) return;
  const [{ resolve }] = state.decisionsSent.splice(at, 1);
  resolve(ok ? {} : { error: error ? { text: error } : { key: 'fail.unknown' } });
}

const stopsOf = (card) => card?.waits.map(({ key }) => key).join() ?? '';

// Has to be called before initRuns(), whose handler puts the new card in the place of the one that is compared here.
export function initAnswers() {
  on('flow_decision_result', takeResult);
  on('connected', () => {
    for (const { resolve } of state.decisionsSent.splice(0)) resolve({ error: { key: 'dock.unsure' } });
  });
  on('flow_run', ({ card }) => {
    // A hub from before the cards sends none.
    if (!state.runsOffered) return;
    const before = state.runs[card.id];
    if (card.rev >= before?.rev && stopsOf(card) !== stopsOf(before)) delete state.runErrors[card.id];
  });
}
