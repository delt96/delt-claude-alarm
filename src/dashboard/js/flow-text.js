import {
  AI_NAMES, artifactName, isOpenAttempt, isParallel, isWork, nodeOf, planTasksOf, reviewersOf, reviewTargetOf,
  roleListText, roleModelText, rolesOfNode, roleText, stepsBefore, taskList, taskReviewOf,
} from './flow-model.js';
import { t } from './i18n.js';
import { STRINGS } from './strings.js';

const TASK_WAITING = ['awaiting', 'failed', 'limit_wait'];

// A value the table has no name for is shown as it is.
function nameIn(group, value) {
  const key = `${group}.${value}`;
  return Object.hasOwn(STRINGS, key) ? t(key) : value;
}

export const kindName = (kind) => nameIn('kind', kind);
export const roleKindName = (role) => nameIn('role', role);
export const outcomeName = (outcome) => nameIn('outcome', outcome);
export const stepStatusName = (status) => nameIn('step', status);
export const pauseName = (kind) => nameIn('pause', kind);
export const runStatusName = (status) => nameIn('step', status);
export const taskStatusName = (status) => nameIn('task', status);

export function actionName(decision) {
  if (decision.startsWith('tier_up:')) return t('action.tier_up', { tier: decision.slice('tier_up:'.length) });
  return decision === 'tier_up' ? t('action.tier_upAny') : nameIn('action', decision);
}

export function stepStatusText(step, withWaiting = true) {
  if (!step) return '';
  if (step.pause) return pauseName(step.pause.kind);
  const waiting = withWaiting && step.status === 'running' ? taskList(step).filter((t) => TASK_WAITING.includes(t.status)).length : 0;
  const status = stepStatusName(step.status);
  return waiting ? t('show.needYou', { status, n: waiting }) : status;
}

export function implementText(node) {
  const impl = node && node.implement;
  if (!impl) return '';
  if (impl.mode === 'loop') return t('how.loop', { n: impl.loop?.maxRounds ?? 5 });
  const reviews = taskReviewOf(impl)?.reviewers.length || 0;
  if (impl.mode !== 'parallel' && !impl.tiers && !reviews) return '';
  let text = impl.mode === 'parallel' ? t('how.parallel', { n: impl.maxParallel ?? 3 }) : t('how.sequential');
  if (impl.tiers) text = t('how.tiers', { text, n: impl.tiers.order.length });
  if (reviews > 1) return t('how.reviewers', { text, n: reviews });
  return reviews ? t('how.review', { text }) : text;
}

export function onFailText(onFail) {
  if (!onFail || onFail.mode === 'ask') return t('onfail.ask');
  if (onFail.mode === 'retry') return t('onfail.retry', { n: onFail.times });
  return t('onfail.skip');
}

export function settingsRows(def, n, run) {
  const rows = [[t('info.kind'), kindName(n.kind)]];
  const label = (id) => (nodeOf(def, id) || { label: id }).label;
  if (n.kind === 'review') {
    const reviewers = reviewersOf(n);
    reviewers.forEach((list, i) => rows.push([reviewers.length > 1 ? t('info.reviewerN', { n: i + 1 }) : t('info.reviewer'), list.length ? roleListText(list) : t('info.none')]));
    rows.push([t('info.reads'), reviewTargetText(def, n, reviewTargetOf(def, n), run)]);
  } else {
    const roles = rolesOfNode(n);
    rows.push([t('info.who'), roles.length ? roleListText(roles) : t(n.kind === 'report' ? 'info.byHub' : 'info.none')]);
  }
  if (n.write && n.write.plan) rows.push([t('info.result'), t('info.plan')]);
  const impl = n.implement;
  if (impl) {
    const mode = impl.mode === 'parallel' ? t('how.parallel', { n: impl.maxParallel ?? 3 })
      : t(impl.mode === 'loop' ? 'info.loop' : 'info.oneByOne');
    rows.push([t('info.mode'), mode]);
    const r = taskReviewOf(impl);
    if (r?.reviewers.length) rows.push([t('info.taskReview'), t('info.taskReviewText', { n: r.reviewers.length, m: r.maxRework ?? 2 })]);
    if (impl.tiers) rows.push([t('info.tiers'), t('info.tiersText', { n: impl.tiers.order.length })]);
    if (impl.loop) rows.push([t('info.loop'), t('info.loopText', { n: impl.loop.maxRounds ?? 5 })]);
  }
  if (def.conductor) rows.push([t('info.conductor'), roleListText(def.conductor.roles)]);
  if (n.kind === 'review') {
    const reworkTo = n.review?.reworkTo;
    rows.push([t('info.back'), reworkTo ? label(reworkTo) : t('info.noBack')]);
    if (reworkTo) rows.push([t('info.maxBack'), t('info.times', { n: n.review.maxRework ?? 2 })]);
  }
  if (n.approve && n.approve.reworkTo) rows.push([t('info.approveBack'), label(n.approve.reworkTo)]);
  if (n.kind === 'chat') {
    const starts = n.chat?.aiStarts;
    rows.push([t('info.aiStarts'), t(starts === undefined ? 'info.startsWithWork' : starts ? 'info.on' : 'info.off')]);
  }
  if (n.kind !== 'approve' && n.kind !== 'report') rows.push([t('info.onFail'), onFailText(n.onFail)]);
  for (const o of run?.steps?.[n.id]?.overrides || []) {
    if (o.use) rows.push([t('info.swapped'), t('info.swappedText', { from: roleText(o.roles[0]), to: roleText(o.use) })]);
    if (o.ignoreLimit) rows.push([t('info.ignored'), t('info.byUser', { text: roleText(o.use || o.roles[0]) })]);
  }
  rows.push([t('info.instruction'), n.instruction || t('info.defaultInstruction')]);
  return rows;
}

export function taskSummaryText(step, tasks) {
  const given = Array.isArray(tasks) ? tasks.length : Object.keys(tasks || {}).length;
  const total = given || Object.keys(step.tasks || {}).length;
  const list = taskList(step);
  const count = (...names) => list.filter((t) => names.includes(t.status)).length;
  return t('show.tasks', { run: count('running', 'reviewing'), wait: count(...TASK_WAITING), merged: count('merged'), total });
}

export function taskWho(step, taskId) {
  const calls = (step?.attempts || []).filter((a) => (a.lane ?? a.taskId) === taskId);
  const writes = calls.filter((a) => a.role === 'implement' || a.role === 'fix');
  const last = writes.at(-1) ?? calls.filter((a) => a.role === undefined && a.checkpoint?.headBefore !== undefined).at(-1);
  const notes = writes.flatMap((a) => (a.fellBack || []).map((from) => t('who.fellBack', { model: roleText(from) })));
  notes.push(...new Set(writes.flatMap((a) => [
    ...(a.insteadOf ? [t('who.instead', { model: roleText(a.insteadOf) })] : []),
    ...(a.ignoredLimit ? [t('who.ignored')] : []),
  ])));
  const round = writes.filter((a) => a.role === 'fix' && a.round !== undefined).at(-1)?.round;
  if (round !== undefined) notes.push(t('who.fix', { n: round }));
  for (const note of step?.helperNotes?.[taskId] || []) {
    const heading = note.match(/^## (.+?) — ([^\r\n]+)/);
    if (heading) notes.push('+ ' + heading[1] + ' ' + Array.from(heading[2]).slice(0, 10).join('') + '(A)');
  }
  const asks = step?.asks?.[taskId];
  if (asks) notes.push(t('who.asks', { n: asks }));
  return { main: last ? roleText(last) || '' : '', ...(last && { ai: last.ai }), notes };
}

export function taskRows(run, nodeId) {
  const step = run?.steps?.[nodeId];
  const tasks = planTasksOf(run, nodeId);
  const parallel = isParallel(nodeOf(run?.definition, nodeId)) || !!step?.tasks;
  const done = step?.tasksDone || [];
  const pause = step?.pause;
  const pausedTask = pause && (pause.taskId ?? tasks.find((t) => !done.includes(t.id))?.id);
  const attempts = step?.attempts || [];
  return tasks.map((task) => {
    const s = step?.tasks?.[task.id];
    const key = s?.status || 'queued';
    const tier = step?.taskTiers?.[task.id];
    let status;
    if (parallel) status = key === 'merged' && s.empty ? t('task.mergedEmpty') : taskStatusName(key);
    else if (done.includes(task.id)) status = stepStatusName('done');
    else if (task.id === pausedTask) status = pauseName(pause.kind);
    else status = stepStatusName(attempts.some((a) => a.taskId === task.id && isOpenAttempt(a)) ? 'running' : 'pending');
    return {
      id: task.id,
      title: task.title,
      deps: task.deps === undefined ? t('show.afterEarlier') : task.deps.length ? task.deps.join(', ') : t('info.none'),
      tier: tier ? tier.tier + (tier.by === 'conductor' ? '↑' : '') : '',
      who: taskWho(step, task.id),
      status,
      attempts: attempts.filter((a) => (a.lane ?? a.taskId) === task.id).length,
    };
  });
}

export function nodeRoleText(n) {
  const roles = rolesOfNode(n);
  if (!roles.length) return t(n.kind === 'report' ? 'who.hub' : 'who.none');
  const model = roleText(roles[0]);
  return roles.length > 1 ? t('who.more', { model, n: roles.length - 1 }) : model;
}

function roleName(role) {
  return role ? (role.model ? roleModelText(role) : roleText(role)) : t('who.none');
}

export function stepRoleText(node) {
  const reviewers = reviewersOf(node);
  if (reviewers.length > 1) return t('who.together', { models: reviewers.map(([role]) => roleName(role)).join(', ') });
  const tiers = node.kind === 'implement' && node.implement?.tiers;
  if (!tiers) return nodeRoleText(node);
  const defaults = rolesOfNode(node);
  return tiers.order.slice().reverse()
    .map((tier) => tier + ' ' + roleName(tiers.roles?.[tier]?.[0] || defaults[0])).join(' · ');
}

export function conductorRows(run, nodeId) {
  return (run?.conductor?.log || []).filter((entry) => nodeId === undefined || nodeId === entry.nodeId)
    .map(({ at, taskId, kind, decision, reason, findingIds, applied: how }) => {
      const task = taskId ? taskId + ' ' : '';
      let text;
      if (kind === 'findings') text = t('log.findings', { n: findingIds?.length ?? 0, decision });
      else if (kind === 'brief') text = t('log.brief', { decision });
      else if (kind === 'ask') text = t('log.ask');
      else text = pauseName(kind) + ': ' + actionName(decision);
      text = task + text;
      if (['opinion', 'failed', 'person'].includes(how)) text = t('log.' + how, { text });
      return { at, text, detail: [reason, findingIds?.join(', ')].filter(Boolean).join('\n') };
    }).sort((a, b) => a.at - b.at);
}

export function terminationText({ termination, outcome }) {
  if (termination === 'unconfirmed') return t('log.unconfirmed');
  if (termination === 'abandoned') return t('log.released');
  return termination === 'running' && outcome ? t('log.ending') : '';
}

export function runHistory(run) {
  if (!run || !run.steps) return [];
  const label = (id) => {
    const n = nodeOf(run.definition, id);
    return n ? n.label : id;
  };
  const rows = [];
  for (const s of Object.values(run.steps)) {
    for (const a of s.attempts || []) {
      const who = [AI_NAMES[a.ai] || a.ai, a.model, a.effort].filter(Boolean).join(' ');
      const what = [a.taskId || a.lane, roleKindName(a.role)].filter(Boolean).join(' ');
      const outcome = a.outcome ? outcomeName(a.outcome) : t('log.running');
      const end = terminationText(a);
      rows.push({
        kind: 'attempt', at: a.startedAt, nodeId: s.nodeId, active: true,
        text: t('log.withCall', {
          text: label(s.nodeId) + (what ? ' · ' + what : '') + (who ? ' · ' + who : '') + ' · ' + outcome
            + (a.error ? ': ' + a.error : '') + (end ? ' · ' + end : ''),
          n: a.no,
        }),
      });
      if (a.fellBack?.length) {
        const from = a.fellBack.map((role) => t('log.overLimit', { model: roleText(role) })).join(' · ');
        rows.push({ kind: 'fallback', at: a.startedAt, nodeId: s.nodeId, active: true, text: t('log.ofCall', { n: a.no, text: from + ' → ' + roleText(a) }) });
      }
      const chosen = [
        ...(a.insteadOf ? [t('log.instead', { from: roleText(a.insteadOf), to: roleText(a) })] : []),
        ...(a.ignoredLimit ? [t('log.pastLimit')] : []),
      ];
      for (const text of chosen) rows.push({ kind: 'override', at: a.startedAt, nodeId: s.nodeId, active: true, text: t('log.ofCall', { n: a.no, text }) });
    }
  }
  for (const s of Object.values(run.steps)) {
    for (const e of s.taskEvents || []) {
      const what = e.kind === 'merged' ? t('log.merged') + (e.detail ? ' · ' + e.detail : '') : e.kind === 'merged_empty' ? t('task.mergedEmpty')
        : e.kind === 'conflict' ? t('log.conflict') + (e.detail ? ': ' + e.detail : '') : actionName('rework_task');
      rows.push({ kind: 'task', at: e.at, nodeId: s.nodeId, active: true, text: t('log.ofTask', { step: label(s.nodeId), task: e.taskId }) + ' ' + what });
    }
    for (const entry of conductorRows(run, s.nodeId)) {
      rows.push({ kind: 'conductor', at: entry.at, nodeId: s.nodeId, active: true, text: t('log.conductor', { text: entry.text }) });
    }
  }
  const activeText = (text, active) => (active ? text : t('log.inactive', { text }));
  for (const a of run.artifacts || []) {
    rows.push({
      kind: 'artifact', at: a.createdAt, nodeId: a.nodeId, active: a.active, artifactId: a.id,
      text: activeText((a.kind === 'prior' ? t('reads.prior') : t('log.result', { step: label(a.nodeId) })) + ' v' + a.version, a.active),
    });
  }
  for (const d of run.decisions || []) {
    if (d.action === 'rework_task' && d.taskId) continue;
    rows.push({
      kind: 'decision', at: d.at, nodeId: d.nodeId, active: d.active,
      text: activeText((d.taskId ? t('log.ofTask', { step: label(d.nodeId), task: d.taskId }) : label(d.nodeId)) + ' ' + actionName(d.action)
        // What the engine did by itself, an auto_resume or a skip, says so in its name or detail.
        + (d.reworkTo ? ' → ' + label(d.reworkTo) : '')
        + (d.detail ? ': ' + d.detail : '') + (d.comment ? ': ' + d.comment : ''), d.active),
    });
  }
  return rows.sort((x, y) => x.at - y.at);
}

// The round's head is written by documentInput in src/flow/steps.ts; before a round, the nearest step workBefore there would read.
export function reviewTargetText(def, node, target, run) {
  if (target === 'diff') return t('reads.changes');
  const head = run?.steps?.[node.id]?.reviewRounds?.['']?.head;
  const read = head && (run.artifacts || []).find((a) => 'artifact:' + a.id === head);
  const work = stepsBefore(def, node).findLast((n) => isWork(n) || n.kind === 'report');
  const name = read ? artifactName(run, read) : work && (work.label || work.id);
  return name ? t('reads.resultOf', { name }) : t('reads.result');
}
