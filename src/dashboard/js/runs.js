import { repoLabel, reposTitle } from './flow-model.js';
import { formatDuration } from './format.js';
import { t } from './i18n.js';
import { placeRuns, runRow } from './list.js';
import { dropRunNotes, flashTitle, markRunRead, notify } from './notifications.js';
import { refresh } from './render.js';
import { request, wordsOf } from './request.js';
import { finishTitle } from './run-finish.js';
import { CROSS } from './sessions.js';
import { on } from './socket.js';
import { state } from './state.js';
import { miniStripHtml } from './strip.js';
import { STRINGS } from './strings.js';
import { esc } from './text.js';
import { leaveRun, onView, runVisible, showConversation } from './views.js';
import { reasonOf } from './waiting.js';

const LEVELS = { failure: 'error', merge_conflict: 'error' };

const redraw = () => refresh('sessions', 'conversation', 'commands', 'composer', 'context', 'workflows', 'notifications', 'run');

export function routineName({ defId, defName }) {
  const key = `preset.${defId}`;
  return Object.hasOwn(STRINGS, key) ? t(key) : defName;
}

export function runResult({ status }) {
  return { done: 'run.done', cancelled: 'run.cancelled' }[status] ?? 'run.aborted';
}

const sourceOf = (card) => `${routineName(card)} · ${repoLabel(card)}`;
export const reposTitleHtml = (card) => (reposTitle(card) ? ` title="${esc(reposTitle(card))}"` : '');

// Without a plan the hub counts the whole work as one task, so a single one says nothing of what is left.
const tasksKnown = ({ tasks }) => (tasks?.total > 1 ? tasks : null);

const stepDoing = ({ path, current, judging }) => t(judging ? 'run.judging' : 'run.working', { step: path.find(({ id }) => id === current)?.label ?? '' });

export function doingOf(card) {
  const { judging, tasks } = card;
  return [stepDoing(card), !judging && tasks && t('run.tasks', tasks)].filter(Boolean).join(' · ');
}

const placeOf = ({ path, current }) => ({ at: path.findIndex(({ id }) => id === current) + 1, n: path.length });

function placeHtml(card) {
  const place = placeOf(card);
  if (!place.at) return '';
  const tasks = tasksKnown(card);
  const text = tasks ? t('run.tasks', tasks) : t('run.place', place);
  const about = tasks ? t('run.tasksAt', { ...tasks, ...place }) : t('run.stepAt', place);
  return `<span class="row-side num" role="img" aria-label="${esc(about)}">${esc(text)}</span>`;
}

// The count of tasks has taken the place of the step number, so the step is told here, in a part that a narrow list does not cut.
function doingHtml(card) {
  const doing = esc(stepDoing(card));
  return tasksKnown(card)
    ? `<span class="row-line row-doing"><span>${doing}</span><span> · ${esc(t('run.placeOf', placeOf(card)))}</span></span>`
    : `<span class="row-line">${doing}</span>`;
}

export function runRowHtml(card, { id, wait, grip }) {
  const ended = card.finishedAt !== undefined;
  const line = (text, about = '') => `<span class="row-line"${about}>${esc(text)}</span>`;
  const name = `<button class="row-name" type="button" title="${esc(card.title)}">${esc(card.title)}</button>`;
  let rest;
  if (ended) {
    const close = esc(t('run.close'));
    const refused = closeErrorOf(card);
    rest = `<span class="row-side"><span class="row-unread num" role="img" hidden></span>${esc(t(runResult(card)))}</span>
    ${line(`${sourceOf(card)} · ${formatDuration(card.finishedAt - card.createdAt)}`, reposTitleHtml(card))}
    <button class="row-close" type="button" title="${close}" aria-label="${close}">${CROSS}</button>${refused && `<span class="row-refused" role="alert">${esc(refused)}</span>`}`;
  } else {
    rest = (wait
      ? `<span class="row-side num" data-wait="${wait.since}"></span><span class="row-state" title="${esc(wait.text)}">${esc(wait.text)}</span>${placeHtml(card)}`
      : placeHtml(card) + doingHtml(card))
      + miniStripHtml(card.path, tasksKnown(card)) + line(sourceOf(card), reposTitleHtml(card));
  }
  return `<div class="row run${wait ? ' wait' : ''}${ended ? ' done' : ''}" data-id="${esc(id)}">${grip}${name}${rest}</div>`;
}

export const chosenRun = () => state.fullRuns[state.selectedRun]?.run ?? null;

// The chosen one, and those that are open in the reader
const wantedRuns = () => new Set([state.selectedRun, ...(state.reader?.pages ?? []).map(({ runId }) => runId)].filter((id) => id !== null && id !== undefined));
const isWanted = (id) => wantedRuns().has(id);

export function dropUnwantedRuns() {
  for (const id of Object.keys(state.fullRuns)) if (!isWanted(id)) delete state.fullRuns[id];
}

export async function readRunAgain(id) {
  const full = { run: state.fullRuns[id]?.run ?? null, finish: state.fullRuns[id]?.finish, error: null, reading: true };
  state.fullRuns[id] = full;
  refresh('run');
  const { run, finish, error = null } = await request(`/api/flows/runs/${encodeURIComponent(id)}`);
  if (state.fullRuns[id] !== full) return;
  // An update can have come while it was read.
  if (run && !(full.run?.rev > run.rev)) Object.assign(full, { run, finish });
  Object.assign(full, { error, reading: false });
  refresh('run');
}

export function needRun(id) {
  const full = state.fullRuns[id];
  if (!full?.run && !full?.reading) void readRunAgain(id);
}

// Returns false, and changes nothing, when the Routines page keeps an unsaved edit or is only going to ask about it.
export function selectRun(id) {
  const { selectedSession, selectedRun } = state;
  Object.assign(state, { selectedSession: null, selectedRun: id });
  if (!showConversation(() => { if (state.runs[id]) selectRun(id); })) {
    Object.assign(state, { selectedSession, selectedRun });
    return false;
  }
  Object.assign(state, { pendingSelect: null, opensCreated: false, scrollToEnd: true });
  dropUnwantedRuns();
  needRun(id);
  markRunRead(id);
  redraw();
  return true;
}

// The hub sends the closed card itself, so a refusal leaves the row there, with the reason in it.
export async function closeCard(id) {
  delete state.closeErrors[id];
  const { error } = await request(`/api/flows/runs/${encodeURIComponent(id)}/close`, {});
  if (error) state.closeErrors[id] = error;
  refresh('sessions', 'runDock');
}

export function closeErrorOf({ id, shown }) {
  const error = shown && state.closeErrors[id];
  return error ? t('run.closeFailed', { reason: wordsOf(error) }) : '';
}

// A limit that is checked again makes the wait go and come back with the same key.
const noteKey = ({ key, autoOff }) => (autoOff ? `${key}:off` : key);

function tellWaits(card) {
  for (const wait of card.waits) {
    const key = noteKey(wait);
    if (state.runNotes.has(`${card.id} ${key}`)) continue;
    state.runNotes.add(`${card.id} ${key}`);
    const title = reasonOf(card, wait);
    notify({
      runId: card.id, title, message: card.title, source: sourceOf(card), repos: reposTitle(card), level: LEVELS[wait.kind] ?? 'warning',
      time: wait.autoOff ? card.updatedAt : wait.since, inChat: true,
      isOver: () => !state.runs[card.id]?.waits.some((other) => noteKey(other) === key),
    });
    flashTitle(title, true);
  }
}

function tellDone(before, card) {
  if (!before || before.finishedAt !== undefined || card.finishedAt === undefined || card.status !== 'done') return;
  notify({
    runId: card.id, title: t('wait.done'), message: card.title, reached: card.finish && finishTitle(card.finish), source: sourceOf(card), repos: reposTitle(card),
    level: 'success', time: card.finishedAt, inChat: true,
  });
}

// Of the last question about an ended run, seen while it was being answered. One that the person stopped has no news.
function tellAnswered(before, card) {
  const { id, asked } = card;
  if (before?.asked?.status !== 'running' || before.asked.id !== asked?.id || !['done', 'failed'].includes(asked.status)) return;
  const isAnswer = asked.status === 'done';
  if (isAnswer && !runVisible(id)) state.unread[runRow(id)] = (state.unread[runRow(id)] ?? 0) + 1;
  notify({
    runId: id, title: t(isAnswer ? 'note.answered' : 'note.askFailed'), message: card.title, source: sourceOf(card), repos: reposTitle(card),
    level: isAnswer ? 'info' : 'error', time: card.updatedAt, inChat: true,
  });
}

function takeRuns({ runs, pauseAt, problems }) {
  if (!state.runsOffered) return;
  const before = state.runs;
  Object.assign(state, { runs: Object.fromEntries(runs.map((card) => [card.id, card])), runsKnown: true, runProblems: problems, pauseAt });
  placeRuns();
  for (const card of runs) {
    tellDone(before[card.id], card);
    tellAnswered(before[card.id], card);
    tellWaits(card);
  }
  for (const id of wantedRuns()) void readRunAgain(id);
  refresh('sessions', 'notifications', 'reader', 'new');
}

function takeRun({ run, card, finish }) {
  if (!state.runsOffered) return;
  const before = state.runs[card.id];
  if (card.rev < before?.rev) return;
  state.runs[card.id] = card;
  if (isWanted(card.id)) Object.assign(state.fullRuns[card.id] ??= { reading: false }, { run, finish, error: null });
  placeRuns();
  tellDone(before, card);
  tellAnswered(before, card);
  tellWaits(card);
  refresh('sessions', 'notifications', 'run', 'new');
}

function takeTokens({ tokens }) {
  if (!state.runsOffered) return;
  state.callTokens = tokens;
  refresh('steps', 'reader');
}

export const contextOf = (runId, call) => call.tokens?.context ?? state.callTokens[runId]?.[call.id];

// The saved order keeps the runs: they have their places again once routines are back on.
export function offerRuns(offered) {
  if (offered === state.runsOffered) return;
  state.runsOffered = offered;
  if (!offered) {
    Object.assign(state, { runs: {}, runsKnown: false, runProblems: [], pauseAt: null, selectedRun: null, fullRuns: {}, callTokens: {}, runNotes: new Set(), closeErrors: {} });
    dropRunNotes();
    leaveRun();
  }
  redraw();
}

export function initRuns() {
  onView('run', () => markRunRead(state.selectedRun));
  on('flow_runs', takeRuns);
  on('flow_run', takeRun);
  on('flow_tokens', takeTokens);
}
