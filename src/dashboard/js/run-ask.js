import { $, keyed, setText } from './dom.js';
import { limitView, modelChoices, modelRows } from './flow-limits.js';
import { attemptsOfRun, sameRole } from './flow-model.js';
import { t } from './i18n.js';
import { isResting, lock } from './presses.js';
import { refresh } from './render.js';
import { needMeta } from './routine-meta.js';
import { askRun, isAnswering, stopQuestion, unsent } from './run-answers.js';
import { optionsHtml, whyNoModels } from './run-limits.js';
import { dotted } from './run-view.js';
import { chosenRun } from './runs.js';
import { saveAskRole, state } from './state.js';

// Not the key of the talk of the run: what was left unsent there was not meant as a question.
const draftKey = (runId) => `ask:${runId}`;
const draftOf = (runId) => state.drafts[draftKey(runId)]?.text ?? '';

function keepDraft(runId, text) {
  if (text) state.drafts[draftKey(runId)] = { text };
  else delete state.drafts[draftKey(runId)];
}

export const questionBeingAnswered = (run) => run?.questions?.find(({ status }) => status === 'running');

const roleOf = (value) => (value ? JSON.parse(value) : null);

function limitOf(ai) {
  // The hub checks a question with the limits of a review: see limitProblem in src/flow/engine.ts.
  return limitView(ai, state.usageLimits?.[ai], 'review', Date.now(), state.pauseAt ?? state.routineMeta.value?.pauseAt);
}

function firstRoleOf(run) {
  const calls = attemptsOfRun(run).map(({ a }) => a).filter(({ ai, model }) => ai && model);
  return calls.sort((a, b) => a.startedAt - b.startedAt)[0];
}

function drawModels(run) {
  const select = $('#askModel');
  // Drawn anew, its open list would close. What has changed comes once the focus leaves it.
  if (select === document.activeElement) return;
  const groups = modelChoices(modelRows(state.routineMeta.value, { writes: false }), limitOf);
  keyed(select, groups, { key: ({ ai }) => ai, html: optionsHtml });
  const roles = groups.flatMap(({ options }) => options.map(({ role }) => role));
  const wanted = [state.askRole, firstRoleOf(run)].map((role) => role && roles.find((one) => sameRole(one, role))).find(Boolean) ?? roles[0];
  const value = wanted ? JSON.stringify(wanted) : '';
  if (select.value !== value) select.value = value;
  select.hidden = !wanted;
}

function noteText(role) {
  const { value, error } = state.routineMeta;
  const failures = whyNoModels(state.routineMeta);
  if (failures.length) return dotted(failures.map((reason) => t('limit.modelsFailed', { reason })));
  if (!role && (value || error)) return t('ask.noModel');
  const { blocked, reason } = role ? limitOf(role.ai) : {};
  if (blocked) return t('ask.over', { reason });
  return t(role?.ai === 'codex' ? 'ask.noteCodex' : 'ask.note');
}

export function drawAsk(run) {
  const isOpen = state.canAsk && run?.finishedAt !== undefined;
  $('#askBox').hidden = !isOpen;
  if (!isOpen) return;
  needMeta();
  const input = $('#askInput');
  const text = draftOf(run.id);
  // Writing it anew would break off text that is being composed.
  if (input.value !== text) input.value = text;
  drawModels(run);
  const role = roleOf($('#askModel').value);
  setText($('#askNote'), noteText(role));

  const isOff = !state.connected || isAnswering(run.id);
  const isRunning = questionBeingAnswered(run) !== undefined;
  const button = $('#askSend');
  button.dataset.act = isRunning ? 'stopAsk' : 'ask';
  button.classList.toggle('go', !isRunning);
  setText(button, t(isRunning ? 'ask.stop' : 'ask.submit'));
  lock(button, isOff || (!isRunning && !role));
  const again = $('#askAgain');
  again.hidden = !['failed', 'stopped'].includes(run.questions?.at(-1)?.status);
  lock(again, isOff || !role);
}

async function sendDraft(runId, role) {
  const text = draftOf(runId);
  if (!text.trim() || !(await askRun(runId, text, role))) return;
  keepDraft(runId, unsent(draftOf(runId), text));
  refresh('runDock');
}

export function pressAsk(act) {
  const run = chosenRun();
  const role = roleOf($('#askModel').value);
  if (act === 'ask') void sendDraft(run.id, role);
  else if (act === 'askAgain') void askRun(run.id, run.questions.at(-1).text, role);
  else if (act === 'stopAsk') void stopQuestion(run.id, questionBeingAnswered(run).id);
}

export function initAsk() {
  const input = $('#askInput');
  const select = $('#askModel');
  input.addEventListener('input', () => {
    keepDraft(state.selectedRun, input.value);
    refresh('runDock');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    const button = $('#askSend');
    if (!event.repeat && !button.disabled && button.dataset.act === 'ask' && !isResting('run')) pressAsk('ask');
  });
  select.addEventListener('change', () => {
    saveAskRole(roleOf(select.value));
    refresh('runDock');
  });
  select.addEventListener('focusout', () => queueMicrotask(() => refresh('runDock')));
}
