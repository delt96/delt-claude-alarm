import { nodeOf, roleOfLabel } from './flow-model.js';

const COUNTS = /^고침 (\d+) · 둠 (\d+)(?: · 사람에게 (\d+))?$/;
const NOT_TOLD = ['brief', 'ask'];
// What the conductor decides about a task is told only where it changed the course of the run.
const TOLD_OF_TASKS = ['failure', 'review_exhausted', 'merge_conflict', 'loop_max'];

export function countsOf(decision) {
  const [, fix, keep, ask = 0] = COUNTS.exec(decision) ?? [];
  return fix === undefined ? null : { fix: Number(fix), keep: Number(keep), ask: Number(ask) };
}

const roleOf = ({ ai, model, effort }) => ({ ai, ...(model && { model }), ...(effort && { effort }) });

function talkOf(run) {
  return run.chat.map(({ nodeId, role, text, at, attemptId }, no) => {
    if (role === 'user') return { key: `say:${no}`, at, type: 'me', text };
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

function documentsOf(run) {
  return run.artifacts.filter(({ kind }) => kind !== 'prior').map((doc) => {
    const { id, nodeId, version, createdAt: at } = doc;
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
  return (run.conductor?.log ?? []).flatMap(({ at, nodeId, taskId, kind, decision, reason, applied }, no) => {
    const isTold = taskId === undefined ? !NOT_TOLD.includes(kind) : TOLD_OF_TASKS.includes(kind);
    if (!isTold || applied === 'person') return [];
    return {
      key: `conductor:${no}`, at, type: 'conductor', nodeId, taskId, kind, decision, reason, counts: countsOf(decision),
      ...(applied === 'failed' && { failed: true }), ...(applied === 'opinion' && { opinion: true }),
    };
  });
}

function countRulings(rulings) {
  const count = (action) => Object.values(rulings).filter((ruled) => ruled === action).length;
  return { fix: count('fix'), keep: count('keep') };
}

function decisionsOf(run) {
  return run.decisions.flatMap(({ at, nodeId, taskId, action, reworkTo, comment, detail, rulings, by }, no) => {
    const line = { key: `decision:${no}`, at, nodeId, taskId, action, detail };
    if (by === 'auto') return { ...line, type: 'auto' };
    if (by || action === 'review_reject' || action === 'confirm') return [];
    return { ...line, type: 'person', reworkTo, comment, ...(rulings && { counts: countRulings(rulings) }) };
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

export function timeline(run) {
  return [
    { key: 'request', at: run.createdAt, type: 'request', text: run.instruction },
    ...talkOf(run),
    ...Object.values(run.steps).flatMap(swapsOf),
    ...documentsOf(run),
    ...conductorOf(run),
    ...decisionsOf(run),
    ...tasksOf(run),
  ].sort((a, b) => a.at - b.at);
}
