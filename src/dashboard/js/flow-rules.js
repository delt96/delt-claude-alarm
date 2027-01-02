import {
  attemptsOfRun, describeHandle, hasLeftovers, isOpenAttempt, mainPathOf, nodeOf, retestJobBefore, reviewTargetOf, rolesOfNode, sameRoles,
  taskList, taskReviewOf,
} from './flow-model.js';
import { t } from './i18n.js';

// Same checks and order as FlowEngine.retryBlock: the engine refuses retry and skip for these.
export function retryBlock(run, nodeId) {
  const open = attemptsOfRun(run).filter(({ a }) => a.lane === undefined && (isOpenAttempt(a) || a.termination === 'abandoned'))
    .map(({ step, a }) => t('block.call', { node: step.nodeId, n: a.no }));
  const reason = run.steps[nodeId] && run.steps[nodeId].retryBlockedReason;
  if (open.length > 0) return t('block.calls', { calls: open.join(', ') }) + (reason ? ': ' + reason : '');
  return reason || null;
}

// Same checks as FlowEngine.skipRefusal.
export function skipRefusal(run, step) {
  const def = run.definition;
  const pause = step.pause;
  const node = nodeOf(def, step.nodeId);
  if (node && node.kind === 'approve') return t('block.approve');
  if (node && node.kind === 'implement' && node.implement && node.implement.mode === 'parallel') return t('block.parallel');
  if ((step.attempts || []).some((a) => a.pendingCommit || a.refused)) return t('block.commit');
  if (step.strayAnswers?.length) return t('block.answers');
  if (pause && pause.kind === 'failure' && pause.permission) return t('block.permission');
  if (pause && pause.kind === 'limit_wait' && !(node && node.kind === 'review')) return t('block.limit');
  if (pause && pause.kind === 'recovery' && !run.worktree) return t('block.noFolder');
  const order = mainPathOf(def);
  const at = order.indexOf(step.nodeId);
  const next = nodeOf(def, order[at + 1]);
  const hasOtherWork = (before) => (run.artifacts || []).some((a) => a.active && (a.kind === 'prior'
    || (a.nodeId !== step.nodeId && order.indexOf(a.nodeId) >= 0 && order.indexOf(a.nodeId) < order.indexOf(before)
      && !['review', 'job'].includes((nodeOf(def, a.nodeId) || {}).kind))));
  if (next && next.kind === 'approve' && !hasOtherWork(next.id)) return t('block.nothingToApprove');
  if (!next || next.kind !== 'review') return null;
  if (reviewTargetOf(def, next) === 'artifact') return hasOtherWork(next.id) ? null : t('block.nothingToReview');
  if (!order.slice(0, at).some((id) => (nodeOf(def, id) || {}).kind === 'implement' && run.steps[id] && run.steps[id].status === 'done')) {
    return t('block.nothingBuilt');
  }
  return null;
}

// Same rule as isOpenQuestion in src/flow/run-questions.ts. no counts from 1 through all the questions of the run.
export function leftQuestions(run) {
  return (run.questions || []).map((q, at) => ({ no: at + 1, q }))
    .filter(({ q }) => q.status !== 'running' && (q.termination === 'running' || q.termination === 'unconfirmed'));
}

function releaseAction(open, extra, questions = []) {
  const left = [
    ...open.map(({ step, a }) => ({ call: a, name: t('block.call', { node: step.nodeId, n: a.no }) })),
    ...questions.map(({ no, q }) => ({ call: q, name: t('block.question', { n: no }) })),
  ];
  const handles = left.flatMap(({ call }) => (call.handles || []).map(describeHandle));
  const reasons = left.map(({ call, name }) => name + (call.error ? ': ' + call.error : ''));
  const confirm = t('release.text', { n: left.length, handles: handles.length ? handles.join(', ') : t('release.noHandles') });
  return { id: 'release', label: t('act.release'), via: 'decision', blocked: null, reasons, confirm, ...extra };
}

export function rulingValue(pause, picks, id) {
  const action = picks && Object.hasOwn(picks, id) ? picks[id] : pause.rulings.find((r) => r.id === id)?.action;
  return action === 'fix' || action === 'keep' ? action : '';
}

export function rulingsReady(pause, picks) {
  return pause.findings.every((f) => !!rulingValue(pause, picks, f.id));
}

function conductorAskActions(pause) {
  if (pause.kind !== 'conductor_ask') return [];
  return [
    { id: 'rule_findings', label: t('act.rule_findings'), via: 'decision', blocked: null },
    { id: 'abort', label: t('act.abort'), via: 'resolve', blocked: null },
  ];
}

// Same check as requireApprovable in src/flow/engine.ts.
function strayActions(pause, act) {
  const repos = pause.repos.filter(({ blocked }) => blocked).map(({ repoId }) => repoId);
  return [
    act('commit_changes', t('act.commit_changes'), 'decision', repos.length > 0 ? t('block.stray', { repos: repos.join(', ') }) : null),
    act('recheck', t('act.recheck'), 'resolve'), act('abort', t('act.abort'), 'resolve'),
  ];
}

// Same table as CHOICES in src/flow/job-decisions.ts.
function jobActions(run, step, act) {
  const abort = act('abort', t('act.abort'), 'resolve');
  const { why } = step.pause;
  if (why === 'pushed_early') return [act('continue', t('act.goOnPushed'), 'decision'), abort];
  const blocked = retryBlock(run, step.nodeId);
  if (why === 'rewritten') return [act('recheck', t('act.checkRemote'), 'resolve', blocked), act('continue', t('act.goOnPushed'), 'decision'), abort];
  const skip = act('skip', t('act.skip'), 'resolve', blocked || skipRefusal(run, step));
  if (why === 'not_pushed') return [act('recheck', t('act.checkRemote'), 'resolve', blocked), act('retry', t('act.retry'), 'resolve', blocked), skip, abort];
  const retest = retestJobBefore(run.definition, step.nodeId) === null ? [] : [act('job_retest', t('act.job_retest'), 'decision')];
  return [act('job_answer', t('act.job_answer'), 'decision'), ...retest, skip, abort];
}

export function pauseActions(step, run) {
  const pause = step && step.pause;
  if (!pause || !run) return [];
  const act = (id, label, via, blocked) => ({ id, label, via, blocked: blocked || null });
  switch (pause.kind) {
    case 'limit_wait':
      return [act('recheck', t('act.recheck'), 'resolve'), act('abort', t('act.abort'), 'resolve')];
    case 'repo_changed':
      return [act('continue', t('act.continue'), 'decision'), act('abort', t('act.abort'), 'resolve')];
    case 'stray_changes':
      return strayActions(pause, act);
    case 'needs_person':
      return [act('tell', t('act.tell'), 'decision'), act('go_without', t('act.go_without'), 'decision'), act('abort', t('act.abort'), 'resolve')];
    case 'job':
      return jobActions(run, step, act);
    case 'review_exhausted':
      return [act('proceed', t('act.proceed'), 'decision'), act('extra_rework', t('act.extra_rework'), 'decision'), act('abort', t('act.abort'), 'resolve')];
    case 'conductor_ask':
      return conductorAskActions(pause);
    case 'loop_max': {
      const next = (step.loop?.rounds.at(-1)?.roleIndex ?? step.loop?.roleIndex ?? 0) + 1;
      const blocked = next >= rolesOfNode(nodeOf(run.definition, step.nodeId)).length ? t('block.lastModel') : null;
      return [act('loop_more', t('act.loop_more'), 'decision'), act('loop_next_model', t('act.loop_next_model'), 'decision', blocked), act('abort', t('act.abort'), 'resolve')];
    }
    case 'failure':
    case 'recovery': {
      if (pause.kind === 'recovery' && !run.worktree) {
        return [act('abort', t('act.abort'), 'resolve'), act('cleanup', t('act.cleanup'), 'cleanup', run.finishedAt === undefined ? t('block.cleanLater') : null)];
      }
      const blocked = retryBlock(run, step.nodeId);
      const actions = [
        act('retry', t('act.retry'), 'resolve', blocked),
        act('skip', t('act.skip'), 'resolve', blocked || skipRefusal(run, step)),
        act('abort', t('act.abort'), 'resolve'),
      ];
      const open = attemptsOfRun(run).filter(({ a }) => isOpenAttempt(a));
      if (open.length > 0 || pause.kind === 'recovery' || (step.attempts || []).some((a) => a.pendingCommit && blocked)) {
        actions.push(act('recheck', t('act.recheckEnd'), 'resolve'));
      }
      if (open.length > 0) actions.push(releaseAction(open, { visit: pause.visit, nodeId: step.nodeId }));
      return actions;
    }
    default:
      return [];
  }
}

export function runActions(run) {
  if (!run || !run.steps) return [];
  if (run.finishedAt === undefined) return [{ id: 'cancel', label: t('act.cancel'), via: 'cancel', blocked: null }];
  const open = attemptsOfRun(run).filter(({ a }) => isOpenAttempt(a));
  const questions = leftQuestions(run);
  const isLeft = open.length + questions.length > 0;
  const actions = [];
  // A finished run has no pause; the engine takes its pauseSeq as the visit so an old screen cannot release it.
  if (isLeft) {
    const nodeId = open[0]?.step.nodeId ?? run.current ?? mainPathOf(run.definition).at(-1);
    actions.push(releaseAction(open, { visit: run.pauseSeq, nodeId }, questions));
  }
  if (hasLeftovers(run)) {
    const isAsking = (run.questions || []).some(({ status }) => status === 'running');
    const blocked = isAsking ? t('block.asking') : isLeft ? t('block.openCalls') : null;
    actions.push({ id: 'cleanup', label: t('act.cleanup'), via: 'cleanup', blocked });
  }
  return actions;
}

export function runBlockedReasons(metaFlow) {
  if (!metaFlow) return [t('start.pickRoutine')];
  const seenAiReasons = new Set();
  const keepReason = (line) => {
    const reason = line.match(/: ((?:Codex\(GPT\)|Gemini)가 꺼져 있음\(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬\)|Claude 조합이 없음\(config\.json의 flow\.combos\))$/)?.[1];
    if (!reason) return true;
    if (seenAiReasons.has(reason)) return false;
    seenAiReasons.add(reason);
    return true;
  };
  const preflight = (metaFlow.preflight || []).filter(keepReason);
  const reasons = (metaFlow.reasons || []).filter(keepReason);
  return [...reasons, ...preflight];
}

// Same rule as taskRetryBlock in src/flow/parallel.ts.
function taskRetryBlock(step, taskId) {
  const open = ((step && step.attempts) || []).filter((a) => a.lane === taskId && (isOpenAttempt(a) || a.termination === 'abandoned'))
    .map((a) => t('block.taskCall', { n: a.no }));
  const reason = step && step.tasks && step.tasks[taskId] && step.tasks[taskId].retryBlockedReason;
  if (open.length > 0) return t('block.taskCalls', { task: taskId, calls: open.join(', ') }) + (reason ? ': ' + reason : '');
  return reason || null;
}

export function taskPauseActions(run, step, taskId) {
  const task = step && step.tasks && step.tasks[taskId];
  const pause = task && task.pause;
  if (!pause) return [];
  const act = (id, label, via, blocked) => ({ id, label, via, taskId, visit: pause.visit, blocked: blocked || null });
  switch (pause.kind) {
    case 'conductor_ask':
      return conductorAskActions(pause).map((a) => ({ ...a, taskId, visit: pause.visit }));
    case 'stray_changes':
      return strayActions(pause, act);
    case 'merge_conflict':
      return [act('rework_task', t('act.rework_task'), 'decision'), act('abort', t('act.abort'), 'resolve')];
    case 'failure': {
      const blocked = taskRetryBlock(step, taskId);
      return [act('retry', t('act.retry'), 'resolve', blocked), ...(blocked ? [act('recheck', t('act.recheckEnd'), 'resolve')] : []), act('abort', t('act.abort'), 'resolve')];
    }
    case 'needs_person':
      return [act('tell', t('act.tell'), 'decision'), act('go_without', t('act.go_without'), 'decision'), act('abort', t('act.abort'), 'resolve')];
    case 'review_exhausted':
      return [act('proceed', t('act.proceed'), 'decision'), act('extra_rework', t('act.extra_rework'), 'decision'), act('abort', t('act.abort'), 'resolve')];
    case 'limit_wait':
      return [act('recheck', t('act.recheck'), 'resolve'), act('abort', t('act.abort'), 'resolve')];
    default:
      return [];
  }
}

export const pickedFor = (step, roles) => step.overrides?.find((o) => sameRoles(o.roles, roles))?.use;

export function isCopiedWait(step) {
  return step.pause?.kind === 'limit_wait' && !step.pause.blocked && taskList(step).some(({ pause }) => pause?.kind === 'limit_wait');
}

// Same rule as src/flow/limit-wait.ts: the hub refuses a choice that names other lists.
export function waitLists(run, nodeId, pause) {
  if (pause.blocked) return pause.blocked;
  const lists = [];
  for (const { roles, writes } of stepRoleLists(nodeOf(run.definition, nodeId))) {
    const same = lists.find((l) => sameRoles(l.roles, roles));
    if (same) same.writes ||= writes;
    else lists.push({ roles, writes });
  }
  return lists.length === 1 ? lists : null;
}

// Same lists as roleLists in src/flow/roles.ts without the helpers, which a person's choice never changes.
export function stepRoleLists(node) {
  const works = node.kind === 'implement' || node.kind === 'job';
  const { implement } = node;
  const review = taskReviewOf(implement);
  const lists = [];
  const add = (roles, writes) => { if (roles !== undefined) lists.push({ roles, writes }); };
  if (node.roles !== undefined || node.ai !== undefined) add(rolesOfNode(node), works);
  if (node.kind === 'review') node.review?.more?.forEach((roles) => add(roles, false));
  for (const roles of Object.values(implement?.tiers?.roles || {})) add(roles, works);
  add(implement?.fixAll, works);
  review?.reviewers.forEach((roles) => add(roles, false));
  add(review?.recheck, false);
  review?.fixRounds?.forEach(({ by }) => { if (Array.isArray(by)) add(by, works); });
  add(implement?.loop?.judge, false);
  return lists;
}
