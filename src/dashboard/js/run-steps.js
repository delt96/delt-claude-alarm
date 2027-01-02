import { $, keyed, setText } from './dom.js';
import { artifactName, mainPathOf, nodeOf, planTasksOf, rolesOfNode, roleText, writerOf } from './flow-model.js';
import { stepRoleText } from './flow-text.js';
import { formatDuration, formatTokens } from './format.js';
import { t } from './i18n.js';
import { openReader } from './reader.js';
import { register } from './render.js';
import { undoneNotes } from './run-job.js';
import { dotted, modelsText } from './run-view.js';
import { contextOf } from './runs.js';
import { state } from './state.js';
import { isCurrent } from './strip.js';
import { esc } from './text.js';

// For whoever does not see the colours. A step that was skipped has a note that says it.
const STATES = { done: 'step.done', run: 'step.running', wait: 'rail.waiting', fail: 'step.failed', todo: 'step.pending' };

const callsOf = (step) => (step?.attempts ?? []).filter((a) => a.ai && a.role !== 'conductor' && a.role !== 'helper');

// A task that several models wrote counts for the last one.
function tasksByModel(calls, tasks) {
  const counts = new Map();
  for (const { id } of tasks) {
    const writer = writerOf(calls, id);
    if (writer) counts.set(roleText(writer), (counts.get(roleText(writer)) ?? 0) + 1);
  }
  return [...counts].sort(([, a], [, b]) => b - a);
}

function whoOf(run, node) {
  const step = run.steps[node.id];
  // The reviewers of what an AI task merged did not do the task.
  const done = callsOf(step).filter((a) => a.outcome !== undefined && !(node.kind === 'job' && a.role === 'review'));
  if (done.length) {
    const tasks = node.kind === 'implement' ? tasksByModel(done, planTasksOf(run, node.id)) : [];
    if (tasks.length > 1) return { text: tasks.map(([model, n]) => t('rail.modelTasks', { model, n })).join(' · ') };
    return { text: tasks[0]?.[0] ?? modelsText(done) };
  }
  const isOver = step?.status === 'done' || step?.status === 'skipped';
  const planned = !isOver && (node.kind === 'review' || rolesOfNode(node).length > 0);
  return { text: planned ? stepRoleText(node) : '', planned };
}

function notesOf(run, nodeId) {
  const step = run.steps[nodeId];
  const calls = callsOf(step);
  const replaced = calls.flatMap((a) => [...(a.fellBack ?? []), ...(a.insteadOf ? [a.insteadOf] : [])]);
  const back = run.decisions.filter(({ reworkTo }) => reworkTo === nodeId).length;
  return [
    replaced.length > 0 && t('rail.swapped', { from: modelsText(replaced) }),
    calls.some((a) => a.ignoredLimit) && t('rail.ignored'),
    step?.status === 'skipped' && t('rail.skipped'),
    ...(!['pending', 'running'].includes(step?.status) && nodeOf(run.definition, nodeId).kind === 'job' ? undoneNotes(run, nodeId).map(([, text]) => text) : []),
    back > 0 && t('rail.back', { n: back }),
  ].filter(Boolean);
}

// The newest one with the name of the step, the earlier ones only with their version. What an AI task came to is in the one with
// job, whatever else it has left, and the documents it wrote come last, by their own names.
function docsOf(run, nodeId) {
  const docs = run.artifacts.filter((doc) => doc.nodeId === nodeId && doc.kind !== 'prior');
  const own = docs.filter(({ copyOf }) => copyOf === undefined).sort((a, b) => Number(b.job !== undefined) - Number(a.job !== undefined) || b.version - a.version);
  const copies = docs.filter(({ copyOf, active }) => copyOf !== undefined && active);
  const buttonHtml = (doc, name) => `<button class="txt" type="button" data-doc="${esc(doc.id)}">${esc(name)}</button>`;
  return [
    ...own.map((doc, at) => buttonHtml(doc, `${at ? '' : artifactName(run, doc) + ' '}v${doc.version}`)),
    ...copies.map((doc) => buttonHtml(doc, artifactName(run, doc))),
  ];
}

function stateOf(run, { id, fill }) {
  const status = run.finishedAt === undefined ? undefined : run.steps[id]?.status;
  return ['cancelled', 'aborted'].includes(status) ? `step.${status}` : STATES[fill];
}

function stepHtml(run, step) {
  const { id, fill } = step;
  const node = nodeOf(run.definition, id);
  const word = stateOf(run, step);
  const who = whoOf(run, node);
  const said = [who.text && `<span class="${who.planned ? 'planned' : 'by'}">${esc(who.text)}</span>`, docsOf(run, id).join(', ')].filter(Boolean).join(' · ');
  const notes = notesOf(run, id).map((note) => `<span class="note">${esc(note)}</span>`).join('');
  return `<li class="${fill} opens" data-node="${esc(id)}"><span class="mk" aria-hidden="true"></span><button class="nm" type="button"${isCurrent({ fill }) ? ' aria-current="step"' : ''}>${esc(node.label || id)}${word ? `<span class="sr">, ${esc(t(word))}</span>` : ''}</button><span class="t num"></span>`
    + (said || notes ? `<div class="d">${said}${notes}</div>` : '') + '<div class="lives"></div></li>';
}

function timeOf(step, fill, now) {
  if (fill === 'wait') return t('rail.now');
  const end = step?.endedAt ?? (fill === 'run' ? now : undefined);
  return step?.startedAt === undefined || fill === 'skip' ? '' : formatDuration(end - step.startedAt);
}

const liveHtml = (call) => `<div class="live"><span>${esc(dotted([call.taskId ?? call.lane, roleText(call)]))}</span><b class="num"></b></div>`;

function drawLive(row, run, step) {
  const live = callsOf(step).filter((call) => call.endedAt === undefined && call.termination === 'running' && formatTokens(contextOf(run.id, call)));
  const rows = row.querySelector('.lives');
  keyed(rows, live, { key: ({ id }) => id, html: liveHtml });
  live.forEach((call, at) => setText(rows.children[at].querySelector('b'), formatTokens(contextOf(run.id, call))));
}

function drawSteps() {
  const run = state.view === 'run' ? state.fullRuns[state.selectedRun]?.run : null;
  const fills = new Map(state.runs[run?.id]?.path.map(({ id, fill }) => [id, fill]));
  const path = run ? mainPathOf(run.definition).map((id) => ({ id, fill: fills.get(id) ?? 'todo' })) : [];
  $('#steps').hidden = !path.length;
  keyed($('#stepsList'), path, { key: ({ id }) => id, html: (step) => stepHtml(run, step) });
  // Set apart from the line, so that a button in it keeps the focus while the time and the contexts go on.
  const now = Date.now();
  path.forEach(({ id, fill }, at) => {
    const row = $('#stepsList').children[at];
    setText(row.querySelector('.t'), timeOf(run.steps[id], fill, now));
    drawLive(row, run, run.steps[id]);
  });
}

export function initSteps() {
  register('steps', drawSteps);
  $('#stepsList').addEventListener('click', ({ target }) => {
    const step = target.closest('li');
    if (!step) return;
    const doc = target.closest('[data-doc]')?.dataset.doc;
    const runId = state.selectedRun;
    openReader(doc === undefined ? { kind: 'run', runId, nodeId: step.dataset.node } : { kind: 'doc', runId, artifactId: doc });
  });
}
