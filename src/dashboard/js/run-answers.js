import { hasLeftovers, onlyRootLeft } from './flow-model.js';
import { t } from './i18n.js';
import { refresh } from './render.js';
import { request, wordsOf } from './request.js';
import { on, send } from './socket.js';
import { state } from './state.js';

const LOCK_MS = 5000;

// When the run shows what an answer has done. The hub tells of it about 0.1 s after it took the answer, and until then the
// buttons on screen are those of the stop that was answered. A newer rev alone does not tell: other tasks go on meanwhile,
// and an update from before the answer can come after it.
const stopIsOver = (nodeId, visit, taskId) => (run) => {
  const step = run.steps[nodeId];
  return (taskId === undefined ? step : step?.tasks?.[taskId])?.pause?.visit !== visit;
};
const runHasEnded = (run) => run.finishedAt !== undefined;
// The run is saved several times on the way, so a newer rev does not tell that a clean-up is over. The one of the last
// repository also takes the folder around them.
const isCleanedUp = (repoId) => (run) => !hasLeftovers(run)
  || (repoId !== undefined && !onlyRootLeft(run) && run.repos.some((repo) => repo.repoId === repoId && repo.state === 'cleaned'));

// For what can leave the same stop there
function runHasChanged(runId) {
  const rev = state.runs[runId]?.rev ?? 0;
  return (run) => run.rev > rev;
}

export function isAnswering(runId) {
  const sent = state.answering[runId];
  const run = state.fullRuns[runId]?.run;
  return sent !== undefined && !(sent.done && (!run || sent.isOver(run)));
}

export const isSendingQuestion = (runId) => isAnswering(runId) && state.answering[runId].isQuestion;

const redraw = () => refresh('runDock', 'reader');

function unlock(runId, sent) {
  if (state.answering[runId] === sent) delete state.answering[runId];
}

// isSlow: the hub answers only when it is done, which can take longer than the lock. Unlocked before that, a second press
// would be refused, though the first one is going to succeed.
async function answer(runId, isOver, ask, { isSlow = false, isQuestion = false } = {}) {
  if (isAnswering(runId)) return false;
  if (!state.connected) {
    state.runErrors[runId] = t('fail.noHub');
    redraw();
    return false;
  }
  delete state.runErrors[runId];
  const sent = { isOver, done: false, isQuestion };
  state.answering[runId] = sent;
  const unlockLater = () => setTimeout(() => { unlock(runId, sent); redraw(); }, LOCK_MS);
  if (!isSlow) unlockLater();
  redraw();
  const { error } = await ask();
  if (error) {
    unlock(runId, sent);
    state.runErrors[runId] = wordsOf(error);
  } else {
    sent.done = true;
    if (isSlow) unlockLater();
  }
  redraw();
  return !error;
}

// The hub answers the decisions of one socket in the order they came, but names only the run and the step.
function ask(message) {
  if (!send(message)) return { error: { key: 'fail.noHub' } };
  return new Promise((resolve) => { state.decisionsSent.push({ runId: message.runId, nodeId: message.nodeId, resolve }); });
}

const post = (runId, isOver, path, body = {}, how = {}) =>
  answer(runId, isOver, () => request(`/api/flows/runs/${encodeURIComponent(runId)}/${path}`, body), how);

// Before it takes the approval of a push, the hub reads the remotes: that one is slow.
export function decide(runId, nodeId, visit, action, extra = {}) {
  return answer(runId, stopIsOver(nodeId, visit, extra.taskId), () => ask({ type: 'flow_decision', runId, nodeId, visit, action, ...extra }),
    { isSlow: extra.seen !== undefined });
}

export function resolvePause(runId, nodeId, visit, action, taskId) {
  const isOver = action === 'recheck' ? runHasChanged(runId) : stopIsOver(nodeId, visit, taskId);
  return post(runId, isOver, 'resolve', { nodeId, action, visit, taskId });
}

// choice: { action, picks } or { action, on }
export function chooseLimit(runId, nodeId, visit, choice, taskId) {
  const isOver = choice.action === 'auto' ? runHasChanged(runId) : stopIsOver(nodeId, visit, taskId);
  return post(runId, isOver, 'limit', { nodeId, visit, taskId, ...choice });
}

export const say = (runId, nodeId, visit, text, photos = []) =>
  post(runId, stopIsOver(nodeId, visit), 'chat', { nodeId, visit, text, ...(photos.length && { photos }) });
export const confirmTalk = (runId, nodeId, visit) => post(runId, stopIsOver(nodeId, visit), 'chat/confirm', { nodeId, visit });
export const cancelRun = (runId) => post(runId, runHasEnded, 'cancel');
export const stopQuestion = (runId, questionId) =>
  post(runId, (run) => run.questions?.find(({ id }) => id === questionId)?.status !== 'running', 'question/stop', { questionId });
// Without repoId: everything that is left
export const cleanUp = (runId, repoId) => post(runId, isCleanedUp(repoId), 'cleanup', { repoId }, { isSlow: true });

// The hub answers once it has read what the run changed and has called the AI.
export function askRun(runId, text, { ai, model, effort }) {
  const before = state.fullRuns[runId]?.run?.questions?.length ?? 0;
  return post(runId, ({ questions = [] }) => questions.length > before, 'question', { text, ai, model, effort }, { isSlow: true, isQuestion: true });
}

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
  on('flow_run', ({ run, card }) => {
    // A hub from before the cards sends none.
    if (!state.runsOffered) return;
    const before = state.runs[card.id];
    const isCleaned = hasLeftovers(state.fullRuns[card.id]?.run) && !hasLeftovers(run);
    if (card.rev >= before?.rev && (stopsOf(card) !== stopsOf(before) || isCleaned)) delete state.runErrors[card.id];
  });
}
