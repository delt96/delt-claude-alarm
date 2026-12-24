import { $, keyed } from './dom.js';
import { formatClock, formatDuration, formatTokens } from './format.js';
import { t } from './i18n.js';
import { keepFocus } from './presses.js';
import { refresh, register } from './render.js';
import { displayName, selectSession } from './sessions.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';

const KEEP_MS = 12 * 60 * 60_000;
const FINISHED_ROWS = 5;
const MARKS = { completed: '✓', failed: '✗', killed: '■', stopped: '■' };  // taste-skill-ignore: text marks, not emoji

const isRunning = ({ status }) => status === 'running';
const joined = (...parts) => parts.filter(Boolean).join(' · ');

function rowHtml({ runId, sessionId }, look, title, name, rest) {
  const known = state.sessions[sessionId] !== undefined;
  const heading = known ? `<button class="wf-name" type="button" data-act="open">${name}</button>` : `<b class="wf-name">${name}</b>`;
  return `<li class="wf${look}${known ? ' opens' : ''}" data-key="${esc(`${sessionId} ${runId}`)}" data-session-id="${esc(sessionId)}"${title && ` title="${esc(title)}"`}>${heading} ${rest}</li>`;
}

const lineHtml = (left, right) => (left || right ? `<div class="wf-line"><span>${left}</span> ${right}</div>` : '');

function runningHtml(run, now) {
  const { agentsStarted: started, agentsFinished: done, phases, currentPhase, targetRepo, runningLabels, cacheReadTokens, cacheCreationTokens } = run;
  const session = state.sessions[run.sessionId];
  const who = esc(session ? displayName(session) : run.session);
  const folder = targetRepo && (targetRepo.split(/[\\/]/).filter(Boolean).pop() ?? targetRepo);
  const target = folder ? ` → <span class="wf-target" title="${esc(targetRepo)}">${esc(folder)}</span> ${esc(t('workflow.guess'))}` : '';
  const at = phases.findIndex(({ title }) => title === currentPhase);
  const phase = phases.length && currentPhase
    ? esc(currentPhase) + (at < 0 ? '' : ` <span class="muted">${esc(t('workflow.phase', { i: at + 1, n: phases.length }))}</span>`) : '';
  const labels = runningLabels.length ? `<span class="wf-labels">▶ ${esc(runningLabels.join(' · '))}</span>` : '';
  const out = formatTokens(run.outputTokens);
  const tokens = out && `<span class="wf-side" title="${esc(t('workflow.cache', { read: cacheReadTokens ?? 0, write: cacheCreationTokens ?? 0 }))}">${esc(t('workflow.out', { n: out }))}</span>`;
  return rowHtml(run, '', '', esc(run.name), `<p class="wf-session">${who}${target}</p>`
    + lineHtml(phase, `<span class="wf-side num">${esc(joined(`${done}/${started}`, formatDuration(now - run.startedAt)))}</span>`)
    + `<div class="bar" aria-hidden="true"><i style="width:${started ? Math.round((done / started) * 100) : 0}%"></i></div>`
    + lineHtml(labels, tokens));
}

function finishedHtml(run) {
  const { name, status, finishedAt } = run;
  const mark = MARKS[status] ?? '■';
  const when = joined(formatClock(finishedAt), formatDuration(run.durationMs ?? finishedAt - run.startedAt));
  const how = status === 'killed' || status === 'stopped' ? ` · ${esc(t(`workflow.${status}`))}` : '';
  const error = status === 'failed' && run.error ? joined(`${mark} ${name}`, when, run.error.split('\n')[0]) : '';
  return rowHtml(run, ' wf-done', error, `<span class="wf-mark ${esc(status)}">${mark}</span> ${esc(name)}`, `<span class="wf-side"><span class="num">${esc(when)}</span>${how}</span>`);
}

function drawWorkflows() {
  const now = Date.now();
  const ended = state.workflows.filter((run) => !isRunning(run) && !(run.finishedAt < now - KEEP_MS)).slice(0, FINISHED_ROWS);
  const rows = [...state.workflows.filter(isRunning), ...ended];
  keepFocus($('#workflows'), () => {
    $('#workflows').hidden = !rows.length;
    keyed($('#workflowsList'), rows, {
      key: ({ sessionId, runId }) => `${sessionId} ${runId}`,
      html: (run) => (isRunning(run) ? runningHtml(run, now) : finishedHtml(run)),
    });
  });
}

export function initWorkflows() {
  register('workflows', drawWorkflows);
  $('#workflowsList').addEventListener('click', ({ target }) => {
    const id = target.closest('.wf')?.dataset.sessionId;
    if (state.sessions[id]) selectSession(id);
  });
  on('workflows_list', ({ workflows }) => {
    state.workflows = workflows;
    refresh('sessions', 'workflows');
  });
}
