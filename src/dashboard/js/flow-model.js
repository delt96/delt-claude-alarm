import { t } from './i18n.js';
import { state } from './state.js';

export const AI_NAMES = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
// WORK_KINDS in src/flow/definition.ts
const REWORKABLE = ['chat', 'write', 'implement', 'job'];
const ROLE_EFFORT = /^(minimal|low|medium|high|xhigh|max)$/;

export function nodeOf(def, id) {
  return ((def && def.nodes) || []).find((n) => n.id === id);
}

export function mainPathOf(def) {
  const nodes = (def && def.nodes) || [];
  const next = new Map();
  const incoming = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of (def && def.edges) || []) {
    if (e.kind !== 'next') continue;
    if (next.has(e.from) || !incoming.has(e.to)) return [];
    next.set(e.from, e.to);
    incoming.set(e.to, incoming.get(e.to) + 1);
  }
  const starts = nodes.filter((n) => incoming.get(n.id) === 0);
  if (starts.length !== 1) return [];
  const path = [];
  for (let at = starts[0].id; at !== undefined && !path.includes(at); at = next.get(at)) path.push(at);
  return path;
}

export function reworkRange(mainPath, nodeId, reworkTo) {
  const from = mainPath.indexOf(reworkTo);
  const to = mainPath.indexOf(nodeId);
  if (from < 0 || to < 0 || from >= to) return [];
  return mainPath.slice(from, to + 1);
}

// Live side calls have their own watcher and never hold up a retry or release.
export const isOpenAttempt = (a) => (a.termination === 'running' && !a.side) || a.termination === 'unconfirmed';
export const attemptsOfRun = (run) => Object.values(run.steps || {}).flatMap((s) => (s.attempts || []).map((a) => ({ step: s, a })));
export const describeHandle = (h) => (h.kind === 'process' ? t('handle.process', { pid: h.pid }) : t('handle.codex', { id: h.turnId }));

// The engine creates every attempt as 'running'; only a running attempt that is no longer the step's current one
// (left over from a hub restart) is a call whose end nobody is watching.
export function openAttempts(step) {
  const current = (step && step.currentAttemptIds) || (step && step.currentAttemptId ? [step.currentAttemptId] : []);
  return ((step && step.attempts) || []).flatMap((a) => {
    const base = { no: a.no, handles: (a.handles || []).map(describeHandle), error: a.error || '' };
    if (a.termination === 'unconfirmed') return [{ ...base, kind: 'unconfirmed' }];
    if (isOpenAttempt(a) && !current.includes(a.id)) return [{ ...base, kind: 'leftover' }];
    if (a.termination === 'abandoned') return [{ ...base, kind: 'abandoned' }];
    return [];
  });
}

export function rolesOfNode(node) {
  if (!node) return [];
  if (node.roles !== undefined) return node.roles;
  const { ai, model, effort } = node;
  return ai ? [{ ai, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) }] : [];
}

export function reviewersOf(node) {
  return [rolesOfNode(node), ...(node.review?.more || [])];
}

export function taskReviewOf(implement) {
  if (!implement) return undefined;
  if (implement.taskReview) return implement.taskReview;
  if (!implement.reviewEach) return undefined;
  const { ai, model, effort, ...fields } = implement.reviewEach;
  return { ...fields, reviewers: [rolesOfNode({ ai, model, effort })] };
}

export function taskList(step) {
  return Object.values((step && step.tasks) || {}).filter((t) => t && typeof t === 'object');
}

// The last call that wrote in the task. Runs from before roles were recorded have calls without one.
export function writerOf(calls, taskId) {
  const own = calls.filter((a) => (a.lane ?? a.taskId) === taskId);
  return own.findLast(({ role }) => role === 'implement' || role === 'fix')
    ?? own.findLast(({ role, checkpoint }) => role === undefined && checkpoint?.headBefore !== undefined);
}

export function isParallel(node) {
  return !!node && node.kind === 'implement' && !!node.implement && node.implement.mode === 'parallel';
}

// Same rule as runsSideBySide in src/flow/steps.ts: without a plan a run over several repositories has one task over all of them,
// which is counted in tasksDone.
export function runsSideBySide(run, nodeId) {
  return isParallel(nodeOf(run?.definition, nodeId))
    && (!run.repos || planTasksOf(run, nodeId).every(({ repoId }) => repoId !== undefined));
}

export function planTasksOf(run, nodeId) {
  const order = mainPathOf(run?.definition);
  const before = order.slice(0, Math.max(0, order.indexOf(nodeId)));
  const plans = (run?.artifacts || []).filter((a) => a.active && a.kind === 'plan' && before.includes(a.nodeId))
    .sort((a, b) => before.indexOf(a.nodeId) - before.indexOf(b.nodeId) || a.version - b.version);
  const tasks = plans.at(-1)?.tasks;
  return tasks?.length ? tasks : [{ id: 'T1', title: t('show.wholeTask') }];
}

// A card from a hub before runs over several repositories names only one.
export const repoIdsOf = ({ repoId, repoIds = [repoId] }) => repoIds;

// Same rule as repoLabel in src/shared/hub-text.ts.
export function repoLabel(card) {
  const [repo, ...others] = repoIdsOf(card);
  return others.length ? card.repoGroupName ?? t('repos.more', { repo, n: others.length }) : card.repoId;
}

// What the label leaves out
export const reposTitle = (card) => (repoIdsOf(card).length > 1 ? repoIdsOf(card).join(', ') : '');

// Same rule as hasLeftovers in src/flow/run-repos.ts. In a run over several repositories it also holds while only the folder
// around them is left.
export const hasLeftovers = (run) => run?.worktree !== undefined || run?.branch !== undefined;

export const onlyRootLeft = (run) => hasLeftovers(run) && run.repos?.every(({ state }) => state === 'cleaned') === true;

// Same rule as commitsIn in src/flow/run-repos.ts, for a run over several repositories.
function commitsIn({ repoWork, repoId: owner, checkpoint }, repoId) {
  if (repoWork) return Object.hasOwn(repoWork, repoId) ? repoWork[repoId].commits : [];
  return owner === repoId ? checkpoint.commits : [];
}

const commitCount = (run, repoId) => new Set(attemptsOfRun(run).flatMap(({ a }) => commitsIn(a, repoId))).size;

export function repoStateText(run, { repoId, state, baseCommit, confirmedHead }) {
  if (state === 'cleaned') return t('detail.repoCleaned');
  if (state === 'planned') return t(run.finishedAt === undefined && run.status === 'running' ? 'detail.repoMaking' : 'detail.repoUnmade');
  const n = commitCount(run, repoId);
  if (n > 0) return t('detail.repoCommits', { n });
  // Changes that a person approved are in no call, and they are lost with the branch all the same.
  return t(confirmedHead !== undefined && confirmedHead !== baseCommit ? 'detail.repoChanged' : 'detail.repoSame');
}

export function setKnownModels(models) {
  state.knownModels = models;
}

export function modelFamily(ai, model) {
  const parts = model.split('-');
  return ai === 'gemini' && ROLE_EFFORT.test(parts.at(-1)) ? parts.slice(0, -1).join('-') : model;
}

export function shortModel(model) {
  const name = model.split('-').filter((part) => part && !/^(gemini|gpt|claude|[0-9.]+)$/.test(part) && !ROLE_EFFORT.test(part)).at(-1);
  return name ? name[0].toUpperCase() + name.slice(1) : model;
}

export function roleModelText(a) {
  const family = modelFamily(a.ai, a.model);
  const name = shortModel(a.model);
  const first = state.knownModels?.[a.ai]?.list.flatMap((entry) => entry.options)
    .find(({ model }) => shortModel(model) === name);
  if (!first || modelFamily(a.ai, first.model) === family) return name;
  const version = family.split('-').filter((part) => /^\d+(?:\.\d+)*$/.test(part)).join('.');
  return version ? name + ' ' + version : family;
}

export function roleText(a) {
  if (!a.model) return AI_NAMES[a.ai] || a.ai;
  const embedded = a.ai === 'gemini' && a.model.split('-').find((part) => ROLE_EFFORT.test(part));
  return [roleModelText(a), embedded || a.effort].filter(Boolean).join(' ');
}

export function roleListText(list) {
  return list.map(roleText).join(' → ');
}

export function sameRole(a, b) {
  return a.ai === b.ai && (a.model || '') === (b.model || '') && (a.effort || '') === (b.effort || '');
}

export const sameRoles = (a, b) => a.length === b.length && a.every((role, i) => sameRole(role, b[i]));

export function orderedNodes(def) {
  const nodes = def?.nodes || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const path = mainPathOf(def);
  const onPath = new Set(path);
  return [...path.map((id) => byId.get(id)), ...nodes.filter((n) => !onPath.has(n.id))];
}

export function isWork(node) {
  return ['chat', 'write', 'implement'].includes(node.kind);
}

// Same rule as isPush in src/flow/job-rules.ts.
export const isPush = (node) => node.kind === 'job' && node.job?.push === true;

export function stepsBefore(def, node) {
  const nodes = orderedNodes(def);
  return nodes.slice(0, Math.max(nodes.findIndex((n) => n.id === node.id), 0));
}

// Same rule as reviewTargetOf in src/flow/definition.ts.
export function reviewTargetOf(def, node) {
  return node.review?.target ?? (stepsBefore(def, node).some((n) => n.kind === 'implement') ? 'diff' : 'artifact');
}

const pathNodes = (def) => mainPathOf(def).map((id) => nodeOf(def, id));
const changesWork = ({ kind }) => kind === 'implement' || kind === 'job';

function nodesBefore(def, nodeId) {
  const path = pathNodes(def);
  return path.slice(0, Math.max(path.findIndex(({ id }) => id === nodeId), 0));
}

// These three have the rules of the functions with the same names in src/flow/job-rules.ts.
export function pushJobAfter(def, nodeId) {
  const path = pathNodes(def);
  const at = path.findIndex(({ id }) => id === nodeId);
  if (path[at]?.kind !== 'approve') return null;
  const next = path.slice(at + 1).find(changesWork);
  return next && isPush(next) ? next.id : null;
}

export function canReworkTo(def, from, target) {
  const before = nodesBefore(def, from);
  const at = before.findIndex(({ id }) => id === target);
  return at >= 0 && !before.slice(at).some(isPush);
}

export function retestJobBefore(def, nodeId) {
  const nearest = nodesBefore(def, nodeId).findLast((node) => changesWork(node) && !isPush(node));
  return nearest?.kind === 'job' && canReworkTo(def, nodeId, nearest.id) ? nearest.id : null;
}

// The steps that an approval can send the run back to. Same rule as in defaultReworkTo in src/flow/job-rules.ts.
export function reworkSteps(run, nodeId) {
  return nodesBefore(run.definition, nodeId).filter(({ id, kind }) => REWORKABLE.includes(kind) && canReworkTo(run.definition, nodeId, id)).map(({ id }) => id);
}

// Same rule as defaultReworkTo in src/flow/job-rules.ts.
export function defaultReworkTo(run, nodeId) {
  const steps = reworkSteps(run, nodeId);
  const kindOf = (id) => nodeOf(run.definition, id).kind;
  return steps.find((id) => id === nodeOf(run.definition, nodeId)?.approve?.reworkTo) ?? steps.findLast((id) => kindOf(id) !== 'job') ?? steps.at(-1);
}

// Same rule as fixReworkTo in src/flow/job-rules.ts.
export function fixReworkTo(run, nodeId) {
  const usual = defaultReworkTo(run, nodeId);
  const named = retestJobBefore(run.definition, nodeId);
  const steps = reworkSteps(run, nodeId);
  if (named === null || steps.indexOf(usual) <= steps.indexOf(named)) return usual;
  return steps.slice(0, steps.indexOf(named)).findLast((id) => nodeOf(run.definition, id).kind === 'implement') ?? named;
}

// Same rule as leftAtApproval in src/flow/recheck.ts.
export function leftAtApproval(run, approvalId) {
  if (pushJobAfter(run.definition, approvalId) !== null) return [];
  const before = nodesBefore(run.definition, approvalId);
  const hasActive = (id, test) => run.artifacts.some((a) => a.active && a.nodeId === id && test(a));
  const work = before.findLastIndex(({ id, kind }) => kind !== 'review' && kind !== 'job' && hasActive(id, (a) => a.kind !== 'prior'));
  return before.slice(work + 1)
    .filter((node) => node.kind === 'review' && reviewTargetOf(run.definition, node) === 'artifact' && hasActive(node.id, (a) => a.review?.verdict !== 'skipped'))
    .flatMap(({ id }) => (run.steps[id]?.ruled ?? []).filter(({ action, left }) => action === 'keep' && left));
}

// Same rule as conductorWords in src/flow/recheck.ts, with its LATE_REASON.
export const conductorWords = ({ by, reason = '' }) => (by === '지휘자' && reason !== '첫 검토 뒤에 찾은 것' && reason.trim() ? reason : '');

// Same numbering as numberRuled in src/flow/kept.ts: an older entry gets its K number only when rulings are saved.
export function numberKept(step, list = []) {
  let seq = step.keptSeq ?? 0;
  return list.filter(({ action }) => action === 'keep').map((entry) => ({ ...entry, id: entry.id ?? `K${++seq}` }));
}

const changeReviews = ({ definition }, nodeId) => nodesBefore(definition, nodeId).filter((node) => node.kind === 'review' && reviewTargetOf(definition, node) === 'diff');

export const reviewsChanges = (run, nodeId) => changeReviews(run, nodeId).length > 0;

// These five have the rules of the functions with the same names in src/flow/push-decisions.ts.
export function keptForPush(run, nodeId) {
  return changeReviews(run, nodeId).filter(({ id }) => run.steps[id])
    .flatMap(({ id }) => numberKept(run.steps[id], run.steps[id].ruled).map((entry) => ({ nodeId: id, keptId: entry.id, entry })))
    .map((kept, i) => ({ ref: `R${i + 1}`, ...kept }));
}

function repoOfFinding(run, file) {
  const ids = (run.repos ?? [run]).map(({ repoId }) => repoId);
  if (ids.length === 1) return ids[0];
  const [folder] = (file ?? '').split(/[\\/]/);
  return ids.includes(folder) ? folder : '';
}

export function leftDecisions(run, nodeId, named) {
  return keptForPush(run, nodeId)
    .filter(({ nodeId: reviewId, keptId, entry }) => entry.left && !named.some(({ ruled }) => ruled?.nodeId === reviewId && ruled.keptId === keptId))
    .map(({ ref, nodeId: reviewId, keptId, entry: { by, reason, left, finding: { title, detail, file } } }, i) => ({
      id: `D${named.length + i + 1}`, repoId: repoOfFinding(run, file), title, impact: detail, recommend: 'fix', why: '검토에서 고치지 못하고 남은 문제입니다.',
      ref, ruled: { by, ...(reason !== undefined && { reason }), nodeId: reviewId, keptId, left },
    }));
}

export function decisionsAt(run, approvalId) {
  const tested = pushJobAfter(run.definition, approvalId) === null ? null : retestJobBefore(run.definition, approvalId);
  const artifact = tested === null ? undefined : run.artifacts.findLast(({ active, nodeId, job }) => active && nodeId === tested && job);
  const items = artifact?.job.answer.decisions ?? [];
  return items.length > 0 ? { artifactId: artifact.id, items } : null;
}

export function skippedDecisions(run, approvalId) {
  const tested = pushJobAfter(run.definition, approvalId) === null ? null : retestJobBefore(run.definition, approvalId);
  const hasResult = run.artifacts.some(({ active, nodeId, job }) => active && nodeId === tested && job);
  if (tested === null || hasResult) return [];
  const named = run.steps[tested]?.job?.answer?.decisions ?? [];
  return [...named, ...leftDecisions(run, tested, named)];
}

export function formerChoices(run, approvalId) {
  const artifactId = decisionsAt(run, approvalId)?.artifactId;
  const chosen = artifactId === undefined ? undefined : run.decisions.findLast((decision) => decision.chosen?.[0]?.artifactId === artifactId)?.chosen;
  return chosen ? Object.fromEntries(chosen.map(({ id, choice }) => [id, choice])) : null;
}

// The result of an AI task that a copied document was written with: the copies come right after it.
function resultOfCopy(run, { nodeId, version }) {
  return run.artifacts.filter((a) => a.job && a.nodeId === nodeId && a.version < version).reduce((last, a) => (last?.version > a.version ? last : a), undefined);
}

export const copyOf = (run, result, path) => run.artifacts.find((a) => a.copyOf === path && a.nodeId === result.nodeId && resultOfCopy(run, a) === result);

function copyName(run, copy) {
  const title = resultOfCopy(run, copy)?.job.answer.documents.find(({ path }) => path === copy.copyOf)?.title.trim();
  return title || copy.copyOf.split(/[\\/]/).at(-1);
}

export function artifactName(run, artifact) {
  if (artifact.copyOf !== undefined) return copyName(run, artifact);
  return artifact.kind === 'prior' ? t('reads.prior') : (nodeOf(run.definition, artifact.nodeId) || {}).label || artifact.nodeId;
}

export function stepLabel(run, nodeId) {
  return nodeOf(run.definition, nodeId)?.label || nodeId;
}

// Reads what roleLabel in src/flow/roles.ts writes: a role without a model is only the name of its AI, and Gemini keeps the effort in the model.
export function roleOfLabel(label) {
  const [model, effort] = label.split(' ');
  if (Object.hasOwn(AI_NAMES, model)) return { ai: model, ...(effort && { effort }) };
  const ai = model.startsWith('gpt-') ? 'codex' : model.startsWith('gemini-') ? 'gemini' : 'claude';
  return { ai, model, ...(effort && { effort }) };
}
