import { mainPathOf, nodeOf, roleOfLabel } from './flow-model.js';

const COUNTS = /^고침 (\d+) · 둠 (\d+)(?: · 사람에게 (\d+))?$/;
const NOT_TOLD = ['brief', 'ask'];
// What the conductor decides about a task is told only where it changed the course of the run.
const TOLD_OF_TASKS = ['failure', 'review_exhausted', 'merge_conflict', 'loop_max'];

export function countsOf(decision) {
  const [, fix, keep, ask = 0] = COUNTS.exec(decision) ?? [];
  return fix === undefined ? null : { fix: Number(fix), keep: Number(keep), ask: Number(ask) };
}

// Nothing new: every finding of the round was one that had been let be. A decision of a person names no findings.
const repeatsOf = ({ repeats, findingIds }) => (repeats > 0 ? { repeats, ...(repeats === findingIds?.length && { nothingNew: true }) } : {});

const roleOf = ({ ai, model, effort }) => ({ ai, ...(model && { model }), ...(effort && { effort }) });
const photosIn = (photos) => photos && { photos };

function talkOf(run) {
  return run.chat.map(({ nodeId, role, text, photos, at, attemptId }, no) => {
    if (role === 'user') return { key: `say:${no}`, at, type: 'me', text, ...photosIn(photos) };
    const step = run.steps[nodeId];
    const call = step?.attempts.find(({ id }) => id === attemptId);
    return {
      key: `say:${no}`, at, type: 'answer', nodeId, role: call?.ai ? roleOf(call) : null, text,
      live: step?.pause?.kind === 'chat' && no === run.chat.length - 1,
    };
  });
}

function reviewOf(run, { nodeId, version, createdAt, review }, until) {
  const back = run.decisions.find((d) => d.nodeId === nodeId && d.action === 'review_reject' && d.at >= createdAt && d.at < until)?.reworkTo;
  return { review: { verdict: review.verdict, findings: review.findings, round: version }, ...(back && { back }) };
}

const jobEntry = ({ answer, push, merges, review }) => ({ type: 'job', answer, push, merges, review });

// The AI task as it was called last by then. Its document is written by the hub, so no call has it.
function jobRoles({ attempts }, at) {
  const call = attempts.findLast(({ ai, side, role, startedAt }) => ai && !side && role !== 'review' && startedAt <= at);
  return call ? [roleOf(call)] : [];
}

// What an AI task has answered but the hub has not made a document of: it goes on with its checks, or has stopped at one.
function answersOf(run) {
  return Object.values(run.steps).flatMap(({ nodeId, job, attempts }) => {
    if (!job?.answer) return [];
    const call = attempts.find(({ id }) => id === job.attemptId);
    const at = call?.endedAt ?? call?.startedAt ?? run.updatedAt;
    if (run.artifacts.some((doc) => doc.job && doc.nodeId === nodeId && doc.createdAt >= at)) return [];
    return [{ key: `job:${nodeId}:${job.attemptId}`, at, nodeId, roles: call?.ai ? [roleOf(call)] : [], active: true, ...jobEntry(job) }];
  });
}

function documentsOf(run) {
  // A copy of a document that an AI task wrote is named in the result of that task.
  return run.artifacts.filter(({ kind, copyOf }) => kind !== 'prior' && copyOf === undefined).map((doc) => {
    const { id, nodeId, version, createdAt: at } = doc;
    if (doc.job) return { key: `doc:${id}`, at, nodeId, artifactId: id, version, roles: jobRoles(run.steps[nodeId], at), active: doc.active, ...jobEntry(doc.job) };
    if (doc.kind === 'report') return { key: `doc:${id}`, at, type: 'report', artifactId: id };
    const step = run.steps[nodeId];
    const times = run.artifacts.filter((other) => other.nodeId === nodeId && other.kind !== 'prior').map(({ createdAt }) => createdAt);
    const since = Math.max(0, ...times.filter((time) => time < at));
    const until = Math.min(Infinity, ...times.filter((time) => time > at));
    const confirmed = run.decisions.some((d) => d.nodeId === nodeId && d.action === 'confirm' && d.at > since && d.at <= at);
    const calls = step?.attempts.filter(({ ai, checkpoint }) => ai && checkpoint.artifactIds.includes(id)) ?? [];
    return {
      key: `doc:${id}`, at, type: 'step', nodeId, kind: nodeOf(run.definition, nodeId)?.kind, artifactId: id, version,
      roles: doc.review ? doc.review.by.map(roleOfLabel) : calls.map(roleOf),
      ...(confirmed && { confirmed }),
      ...(doc.review && reviewOf(run, doc, until)),
      // Done tasks are counted on the step, which knows only its latest time.
      ...(doc.active && step?.tasksDone.length > 0 && { tasks: step.tasksDone.length }),
    };
  });
}

function conductorOf(run) {
  return (run.conductor?.log ?? []).flatMap((entry, no) => {
    const { at, nodeId, taskId, kind, decision, reason, applied } = entry;
    const isTold = taskId === undefined ? !NOT_TOLD.includes(kind) : TOLD_OF_TASKS.includes(kind);
    if (!isTold || applied === 'person') return [];
    return {
      key: `conductor:${no}`, at, type: 'conductor', nodeId, taskId, kind, decision, reason, counts: countsOf(decision), ...repeatsOf(entry),
      ...(applied === 'failed' && { failed: true }), ...(applied === 'opinion' && { opinion: true }),
    };
  });
}

function countRulings(rulings) {
  const count = (action) => Object.values(rulings).filter((ruled) => ruled === action).length;
  return { fix: count('fix'), keep: count('keep') };
}

// What the hub notes with these at an AI task: what was left behind, and what it could not look at.
const NOTED = ['skip', 'abort', 'cancel', 'release', 'continue'];

// What was not up yet, or could not be read, when a person skipped an AI task. The step only knows its last pass.
// The note of the hub says it too, except that nothing was looked at where no call was made.
function leftBy(run, decision) {
  const { nodeId, action, detail } = decision;
  if (nodeOf(run.definition, nodeId)?.kind !== 'job' || !NOTED.includes(action)) return {};
  const step = run.steps[nodeId];
  const isLast = action === 'skip' && step?.status === 'skipped' && run.decisions.findLast((d) => d.nodeId === nodeId && d.action === 'skip') === decision;
  return { ...(detail && { noted: detail }), ...(isLast && (!detail || !step.job) && { left: step.job?.push ?? 'unchecked' }) };
}

// What the AI had said when it stopped. An approval that is taken back after the answer of the person has it once more.
function askedBy(run, { by, asked }, no) {
  if (!asked) return {};
  const before = run.decisions.slice(0, no).findLast((d) => d.asked)?.asked;
  return by === 'auto' && JSON.stringify(before) === JSON.stringify(asked) ? {} : { asked };
}

function decisionsOf(run) {
  return run.decisions.flatMap((decision, no) => {
    const { at, nodeId, taskId, action, reworkTo, comment, photos, detail, rulings, by, via } = decision;
    const line = { key: `decision:${no}`, at, nodeId, taskId, action, detail, ...askedBy(run, decision, no) };
    if (by === 'auto') return { ...line, type: 'auto' };
    if (by || action === 'review_reject' || action === 'confirm') return [];
    return { ...line, type: 'person', reworkTo, comment, ...photosIn(photos), ...(rulings && { counts: countRulings(rulings) }), ...repeatsOf(decision), ...(via && { via }), ...leftBy(run, decision) };
  });
}

function swapsOf({ nodeId, attempts }) {
  const seen = new Set();
  return attempts.flatMap((call) => {
    if (!call.fellBack?.length || call.role === 'conductor' || call.role === 'helper') return [];
    const swap = { from: call.fellBack.map(roleOf), to: roleOf(call) };
    const same = JSON.stringify(swap);
    if (seen.has(same)) return [];
    seen.add(same);
    return { key: `swap:${call.id}`, at: call.startedAt, type: 'swap', nodeId, ...swap };
  });
}

const tasksOf = (run) => Object.values(run.steps)
  .filter(({ nodeId, startedAt }) => startedAt !== undefined && nodeOf(run.definition, nodeId)?.kind === 'implement')
  .map(({ nodeId, startedAt }) => ({ key: `tasks:${nodeId}`, at: startedAt, type: 'tasks', nodeId }));

function questionsOf(run) {
  const questions = run.questions ?? [];
  const last = questions.findLast(({ status }) => status === 'done');
  return questions.flatMap((question) => {
    const { id, at, text, status, read, answer, error, endedAt } = question;
    const asked = { key: `ask:${id}`, at, type: 'asked', text };
    if (status === 'running') return [asked];
    return [asked, { key: `reply:${id}`, at: endedAt, type: 'reply', id, role: roleOf(question), status, read, text: answer, error, live: question === last }];
  });
}

export function timeline(run) {
  return [
    { key: 'request', at: run.createdAt, type: 'request', text: run.instruction, ...photosIn(run.instructionPhotos) },
    ...talkOf(run),
    ...Object.values(run.steps).flatMap(swapsOf),
    ...documentsOf(run),
    ...answersOf(run),
    ...conductorOf(run),
    ...decisionsOf(run),
    ...tasksOf(run),
    ...questionsOf(run),
  ].sort((a, b) => a.at - b.at);
}

// The rounds of the reviews that stand between the step that made the document and the approval that waits for it, oldest
// first. What was reviewed before a step ahead of the document was done again is left out: it was about another design.
export function reviewHistory(run, nodeId) {
  const work = run.artifacts.find(({ id }) => id === run.steps[nodeId].pause.artifactId);
  if (!work) return [];
  const path = mainPathOf(run.definition);
  const placeOf = (id) => path.indexOf(id);
  const from = work.kind === 'prior' ? -1 : placeOf(work.nodeId);
  const isBetween = ({ nodeId: id }) => placeOf(id) > from && placeOf(id) < placeOf(nodeId) && nodeOf(run.definition, id).kind === 'review';
  const since = Math.max(0, ...run.decisions.filter(({ reworkTo }) => reworkTo !== undefined && placeOf(reworkTo) < from).map(({ at }) => at));

  const docs = run.artifacts.filter((doc) => doc.kind !== 'prior' && isBetween(doc) && doc.createdAt > since);
  const ownDecisions = run.decisions.filter((d) => d.taskId === undefined && d.at > since);
  // What was decided on a document stands before the next one of the same step.
  const isAbout = (doc, { nodeId: id, at }) =>
    id === doc.nodeId && at >= doc.createdAt && !docs.some((next) => next.nodeId === id && next.createdAt > doc.createdAt && next.createdAt <= at);

  const rounds = docs.filter(({ review }) => review?.verdict !== 'skipped').map((doc) => {
    const rulings = (run.conductor?.log ?? []).filter((entry) => entry.kind === 'findings' && entry.taskId === undefined && isAbout(doc, entry));
    const ruling = rulings.find(({ applied }) => applied === 'person') ?? rulings.findLast(({ applied }) => applied === 'auto');
    const counts = ruling && countsOf(ruling.decision);
    const after = ownDecisions.filter((d) => ['proceed', 'extra_rework'].includes(d.action) && isAbout(doc, d))
      .map(({ action, by }) => ({ action, by: by ? 'conductor' : 'person' }));
    return [doc.createdAt, {
      type: 'round', nodeId: doc.nodeId, artifactId: doc.id, round: doc.version, verdict: doc.review?.verdict, findings: doc.review?.findings,
      roles: (doc.review?.by ?? []).map(roleOfLabel),
      ...(counts && { ruled: { by: ruling.applied === 'person' ? 'person' : 'conductor', fix: counts.fix, keep: counts.keep, ...repeatsOf(ruling) } }),
      ...(after.length > 0 && { after }),
    }];
  });
  const skips = ownDecisions.filter((d) => d.action === 'skip' && isBetween(d)).map((d) => {
    const answers = docs.find((doc) => doc.review?.verdict === 'skipped' && isAbout(doc, d));
    return [d.at, { type: 'skipped', nodeId: d.nodeId, ...(answers && { artifactId: answers.id }), detail: d.detail ?? '' }];
  });
  const sentBack = ownDecisions.filter(({ action, by, reworkTo }) => action === 'reject' && !by && placeOf(reworkTo) < placeOf(nodeId))
    .map(({ at, reworkTo }) => [at, { type: 'sentBack', at, reworkTo }]);
  return [...rounds, ...skips, ...sentBack].sort(([a], [b]) => a - b).map(([, row]) => row);
}
