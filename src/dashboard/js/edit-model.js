import { AI_NAMES, isPush, isWork, nodeOf, orderedNodes, rolesOfNode, stepsBefore, taskReviewOf } from './flow-model.js';
import { kindName } from './flow-text.js';
import { t } from './i18n.js';
import { isBlank } from './markdown.js';
import { STRINGS } from './strings.js';

export const KINDS = ['chat', 'write', 'implement', 'review', 'approve', 'report', 'job'];
export const NO_AI_KINDS = ['approve', 'report'];

function isAiName(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(AI_NAMES, value);
}

export function trimBlank(s) {
  let start = 0;
  let end = s.length;
  while (start < end && isBlank(s[start])) start++;
  while (end > start && isBlank(s[end - 1])) end--;
  return s.slice(start, end);
}

export function nextNodeId(kind, nodes) {
  const taken = new Set((nodes || []).map((n) => String(n.id).toLowerCase()));
  const base = String(kind).toLowerCase();
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(base + '-' + n)) n++;
  return base + '-' + n;
}

export function newNode(kind, nodes, combos, x) {
  const node = { id: nextNodeId(kind, nodes), kind, label: kindName(kind), x: Number.isFinite(x) ? x : 0, y: 0 };
  if (kind === 'job') {
    node.roles = [{ ai: 'claude' }];
    node.job = { push: false };
  } else if (!NO_AI_KINDS.includes(kind)) {
    const ai = Object.keys(combos || {}).find((ai) => isAiName(ai) && Array.isArray(combos[ai]) && combos[ai].length > 0) || 'claude';
    node.roles = [{ ai }];
  }
  if (kind === 'chat') node.chat = { aiStarts: true };
  return node;
}

export function lanesOf(def) {
  const lanes = [];
  for (const node of orderedNodes(def)) {
    const name = trimBlank(node.phase || '');
    const last = lanes.at(-1);
    if (last && last.name === name) last.ids.push(node.id);
    else lanes.push({ name, ids: [node.id] });
  }
  return lanes;
}

export function chainEdges(nodes, edges) {
  const kinds = new Map(nodes.map((n) => [n.id, n.kind]));
  const next = nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id, kind: 'next' }));
  // A review without a line only hands its findings on, so a line whose target was removed stays: it stops the save
  // until the user picks a step or says that nothing goes back.
  return [...next, ...(edges || []).filter((e) => e.kind === 'reject' && kinds.has(e.from)
    && (kinds.has(e.to) || kinds.get(e.from) === 'review'))];
}

export function withPhase(node, phase) {
  if (trimBlank(node.phase || '') === phase) return node;
  const copy = { ...node };
  if (phase) copy.phase = phase;
  else delete copy.phase;
  return copy;
}

export function newPhaseName(nodes) {
  const taken = new Set(nodes.map((n) => trimBlank(n.phase || '')));
  let i = 1;
  while (taken.has(t('lane.newName', { n: i }))) i++;
  return t('lane.newName', { n: i });
}

export function insertStep(edit, node, afterId) {
  const nodes = orderedNodes(edit);
  const after = afterId === null ? nodes.length - 1 : nodes.findIndex((n) => n.id === afterId);
  if (afterId !== null && after < 0) return { nodes, edges: chainEdges(nodes, edit.edges) };
  const phase = afterId === null ? newPhaseName(nodes) : trimBlank(nodes[after].phase || '');
  nodes.splice(after + 1, 0, withPhase(node, phase));
  const edges = chainEdges(nodes, edit.edges);
  if (node.kind === 'review') {
    const work = nodes.slice(0, after + 1).findLast(isWork);
    nodes[after + 1] = { ...nodes[after + 1], review: { ...node.review, target: work?.kind === 'implement' ? 'diff' : 'artifact' } };
    if (work && work.kind !== 'chat' && reworkTargets({ nodes, edges }, node).some(({ id }) => id === work.id)) edges.push({ from: node.id, to: work.id, kind: 'reject' });
  }
  return { nodes, edges };
}

export function moveStep(edit, id, target) {
  const nodes = orderedNodes(edit);
  const lanes = lanesOf(edit);
  const lane = target.before !== undefined ? lanes.find((row) => row.ids.includes(target.before)) : lanes[target.endOf];
  const from = nodes.findIndex((n) => n.id === id);
  const anchor = target.before ?? lane?.ids.at(-1);
  if (lane && from >= 0 && id !== anchor) {
    const [node] = nodes.splice(from, 1);
    const at = nodes.findIndex((n) => n.id === anchor);
    nodes.splice(at + (target.before === undefined ? 1 : 0), 0, withPhase(node, lane.name));
  }
  return { nodes, edges: chainEdges(nodes, edit.edges) };
}

export function shiftStep(edit, id, dir) {
  const nodes = orderedNodes(edit);
  const at = nodes.findIndex((n) => n.id === id);
  const other = nodes[at + dir];
  if (at >= 0 && other) {
    const phase = trimBlank(other.phase || '');
    if (trimBlank(nodes[at].phase || '') === phase) [nodes[at], nodes[at + dir]] = [other, nodes[at]];
    else nodes[at] = withPhase(nodes[at], phase);
  }
  return { nodes, edges: chainEdges(nodes, edit.edges) };
}

export function removeStep(edit, id) {
  const ordered = orderedNodes(edit);
  const nodes = ordered.length > 1 ? ordered.filter((n) => n.id !== id) : ordered;
  return { nodes, edges: chainEdges(nodes, edit.edges) };
}

export function splitLane(edit, id) {
  const nodes = orderedNodes(edit);
  const lane = lanesOf(edit).find((row) => row.ids.includes(id));
  const tail = new Set(lane ? lane.ids.slice(lane.ids.indexOf(id)) : []);
  const name = newPhaseName(nodes);
  const result = nodes.map((n) => tail.has(n.id) ? withPhase(n, name) : n);
  return { nodes: result, edges: chainEdges(result, edit.edges) };
}

export function renameLane(edit, laneIndex, value) {
  const lanes = lanesOf(edit);
  const lane = lanes[laneIndex];
  const name = trimBlank(value);
  if (lanes[laneIndex - 1]?.name === name || lanes[laneIndex + 1]?.name === name) {
    return { error: t('lane.sameName') };
  }
  const ids = new Set(lane?.ids);
  return { nodes: orderedNodes(edit).map((n) => {
    if (!ids.has(n.id)) return n;
    const { phase, ...node } = n;
    return name ? { ...node, phase: name } : node;
  }) };
}

// The hub fills reworkTo from the reject line on save, so while editing the line is what the panel must show.
export function withLineRework(node, edges) {
  if (!node || (node.kind !== 'review' && node.kind !== 'approve')) return node;
  const line = (edges || []).find((e) => e.from === node.id && e.kind === 'reject');
  const copy = { ...node };
  if (node.kind === 'review') copy.review = { ...(node.review || {}), reworkTo: line ? line.to : '' };
  else if (line) copy.approve = { ...(node.approve || {}), reworkTo: line.to };
  else if (node.approve) {
    copy.approve = { ...node.approve };
    delete copy.approve.reworkTo;
  }
  return copy;
}

// Same rule as canReworkTo in src/flow/job-rules.ts: going back never passes or repeats a push.
export function reworkTargets(def, node) {
  if (node.kind !== 'review' && node.kind !== 'approve') return [];
  const before = stepsBefore(def, node);
  return before.slice(before.findLastIndex(isPush) + 1).filter((n) => isWork(n) || n.kind === 'job').map(({ id, label }) => ({ id, label }));
}

// What aiStarts in src/flow/steps.ts decides when no step is skipped and the run starts without an earlier result.
export function aiStarts(def, node) {
  return node.chat?.aiStarts ?? stepsBefore(def, node).some((n) => n.kind !== 'approve');
}

export function setRework(edges, nodeId, targetId) {
  const isRework = (edge) => edge.kind === 'reject' && edge.from === nodeId;
  const at = edges.findIndex(isRework);
  const next = edges.filter((edge) => !isRework(edge));
  if (targetId !== null) next.splice(at < 0 ? next.length : at, 0, { from: nodeId, to: targetId, kind: 'reject' });
  return next;
}

// The hub picks the closest one of these when an approval names no step to go back to.
export function hasWorkBefore(def, node) {
  return reworkTargets(def, node).some(({ id }) => ['write', 'implement'].includes(nodeOf(def, id).kind));
}

export function reworkProblem(def, node) {
  if (node.kind !== 'review' && node.kind !== 'approve') return '';
  const current = withLineRework(node, def.edges);
  const id = current.review?.reworkTo || current.approve?.reworkTo;
  const targets = reworkTargets(def, node);
  const before = stepsBefore(def, node);
  if (!id) {
    if (node.kind === 'review' || hasWorkBefore(def, node)) return '';
    return t(!targets.length && before.some(isPush) ? 'lane.backPastPush' : 'lane.pickBack');
  }
  const nodes = orderedNodes(def);
  if (nodes.findIndex((n) => n.id === id) > nodes.findIndex((n) => n.id === node.id)) {
    return t('lane.backIsLater');
  }
  if (targets.some((n) => n.id === id)) return '';
  const at = before.findIndex((n) => n.id === id);
  if (at >= 0 && before.slice(at).some(isPush)) return t('lane.backPastPush');
  return node.kind === 'review' ? t('lane.pickBack') : '';
}

export function reworkNote(def, node) {
  if (node.kind !== 'review' && node.kind !== 'approve') return '';
  const current = withLineRework(node, def.edges);
  const id = current.review?.reworkTo || current.approve?.reworkTo;
  if (!id && node.kind === 'review') return t('lane.handsOn');
  const target = nodeOf(def, id);
  if (!target) return '';
  return node.kind === 'review' ? t('lane.backToMax', { step: target.label || target.id, n: node.review?.maxRework ?? 2 })
    : t('lane.backTo', { step: target.label || target.id });
}

// Key order is not stable after form edits, so compare with sorted keys.
export function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter((k) => value[k] !== undefined).sort()
      .map((k) => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

// `implement: { mode: 'sequential' }` says nothing the kind does not, so it compares like no key: a node that had
// it and one whose per-task review was turned on and off again are the same edit.
export function snapshotNode(node) {
  if (!node || typeof node !== 'object' || !node.implement || typeof node.implement !== 'object') return node;
  const keys = Object.keys(node.implement).filter((k) => node.implement[k] !== undefined);
  if (keys.length !== 1 || node.implement.mode !== 'sequential') return node;
  const copy = { ...node };
  delete copy.implement;
  return copy;
}

export function editSnapshot(edit) {
  const nodes = (edit.nodes || []).map((node) => {
    const { phase, ...rest } = snapshotNode(node);
    const name = trimBlank(phase || '');
    return name ? { ...rest, phase: name } : rest;
  });
  return stableJson({ name: edit.name, nodes, edges: edit.edges, conductor: edit.conductor });
}

export function isDirty(edit) {
  return !!edit && (edit.origin === 'new' || editSnapshot(edit) !== edit.base);
}

// Node ids such as "__proto__" are valid, so the map has no prototype.
// The hub files issues without a node under "_flow", which is also a valid node id, so read each issue's nodeId.
export function nodeErrorMap(errors, warnings) {
  const map = Object.create(null);
  for (const [key, list] of Object.entries(warnings || {})) {
    for (const w of Array.isArray(list) ? list : []) {
      const nodeId = w && typeof w.nodeId === 'string' ? w.nodeId : key !== '_flow' ? key : null;
      if (nodeId !== null) map[nodeId] = 'warning';
    }
  }
  for (const e of errors || []) {
    if (e && typeof e.nodeId === 'string') map[e.nodeId] = 'error';
  }
  return map;
}

// nodeId is set only when the node is still in the edit, so a row for a removed node cannot be clicked.
export function issueRows(errors, warnings, nodes) {
  const rows = [];
  const add = (level, issue, fallbackId) => {
    if (!issue) return;
    const id = typeof issue.nodeId === 'string' ? issue.nodeId : fallbackId;
    const node = id === null ? null : (nodes || []).find((n) => n.id === id) || null;
    const code = typeof issue.code === 'string' ? issue.code : '';
    // aiOffReason in src/flow/policy.ts words this one; the general text would hide which switch to turn on.
    const combo = code === 'combo_not_allowed' && issue.combo?.reason;
    const aiOff = code === 'combo_not_allowed' && /(?:Codex\(GPT\)|Gemini)가 꺼져 있음/.test(issue.message);
    const text = combo || (aiOff && issue.message) || (Object.hasOwn(STRINGS, `issue.${code}`) && t(`issue.${code}`))
      || issue.message || t('issue.unknown');
    rows.push({
      level, code, nodeId: node ? node.id : null,
      where: id === null ? t('edit.wholeRoutine') : node ? node.label || node.id : t('edit.removedStep', { id }),
      text: code === 'bad_value' && issue.message ? text + ' — ' + issue.message : text,
    });
  };
  for (const e of errors || []) add('error', e, null);
  for (const [key, list] of Object.entries(warnings || {})) {
    for (const w of Array.isArray(list) ? list : []) add('warning', w, key !== '_flow' ? key : null);
  }
  return rows;
}

// Ids the last save answer points at stay taken: a node added under a removed node's id would inherit its marks.
// So do the ids of a save still waiting for its answer, which will point at the nodes as they were sent, and the
// removed step a review still goes back to: a new step under that id would become its target unasked.
export function reservedNodes(edit) {
  if (!edit) return [];
  const ids = new Set(Array.isArray(edit.pendingIds) ? edit.pendingIds : []);
  for (const e of edit.edges || []) if (e.kind === 'reject') ids.add(e.to);
  for (const e of edit.errors || []) if (e && typeof e.nodeId === 'string') ids.add(e.nodeId);
  for (const [key, list] of Object.entries(edit.warnings || {})) {
    for (const w of Array.isArray(list) ? list : []) {
      const id = w && typeof w.nodeId === 'string' ? w.nodeId : key !== '_flow' ? key : null;
      if (id !== null) ids.add(id);
    }
  }
  return [...edit.nodes, ...[...ids].map((id) => ({ id }))];
}

// Convert the legacy role fields before taking the edit's baseline.
export function toEditShape(def) {
  const copy = JSON.parse(JSON.stringify(def || {}));
  copy.nodes = (copy.nodes || []).map((node) => {
    const { ai, model, effort, ...stored } = node;
    if (stored.roles === undefined && ai !== undefined) stored.roles = rolesOfNode({ ai, model, effort });
    if (stored.implement?.reviewEach) {
      stored.implement.taskReview = taskReviewOf(stored.implement);
      delete stored.implement.reviewEach;
    }
    return stored;
  });
  copy.edges = copy.edges || [];
  return copy;
}

export function startEdit(source, opts) {
  const copy = toEditShape(source);
  const nodes = orderedNodes(copy);
  const edit = {
    origin: opts.origin || (opts.id ? 'own' : 'new'), sourceId: copy.id, id: opts.id || null,
    name: String(opts.name ?? ''), nodes, edges: chainEdges(nodes, copy.edges),
    ...(copy.conductor !== undefined && { conductor: copy.conductor }),
    hash: opts.hash, base: '', errors: [], warnings: {},
  };
  edit.base = editSnapshot(edit);
  edit.baseName = edit.name;
  return edit;
}

export function editSaveBody(edit) {
  const { name, nodes, edges, conductor, hash: baseHash } = edit;
  const positioned = nodes.map((node, i) => ({ ...node, x: i * 240, y: 0 }));
  return JSON.parse(JSON.stringify({ name, nodes: positioned, edges, conductor, baseHash }));
}

export function applyConductor(edit, list, autoProceed) {
  if (list.length) edit.conductor = { roles: list, ...(autoProceed !== undefined && { autoProceed }) };
  else delete edit.conductor;
}

export function editSelection(edit, selectedNode) {
  return edit && edit.nodes.some((n) => n.id === selectedNode) ? selectedNode : null;
}

export function sourceFor(defs, edit) {
  if (edit.origin === 'new') return null;
  const preset = edit.origin === 'preset';
  return (preset ? defs?.presets : defs?.defs)?.find((d) => d.id === (preset ? edit.sourceId : edit.id)) || null;
}

export function flowListRows(defs, edit) {
  const selected = edit && sourceFor(defs, edit);
  const row = (def, preset, active) => ({
    id: def.id, name: active ? edit.name : def.name, preset,
    steps: (active ? edit.nodes : def.nodes).length, selected: active, dirty: active && isDirty(edit),
  });
  const own = (defs?.defs || []).map((def) => row(def, false, selected === def));
  const presets = (defs?.presets || []).map((def) => row(def, true, selected === def));
  if (edit && !selected) own.unshift(row({ id: edit.id || (edit.origin === 'preset' ? edit.sourceId : null) }, edit.origin === 'preset', true));
  return [...own, ...presets];
}

export function nameKey(name) {
  return trimBlank(name).toLowerCase();
}

export function availableFlowName(base, names) {
  const keys = new Set(names.map(nameKey));
  let name = base;
  for (let i = 2; keys.has(nameKey(name)); i++) name = base + ' ' + i;
  return name;
}

export function newFlowSource(names, combos) {
  const nodes = ['chat', 'implement', 'report'].map((kind, i) => newNode(kind, [], combos, i * 240));
  const ai = Object.keys(combos || {}).find(isAiName);
  if (ai && !Object.values(combos).some((list) => list?.length)) {
    for (const node of nodes) if (node.roles) node.roles = [{ ai }];
  }
  return { name: availableFlowName(t('edit.newName'), names), nodes, edges: chainEdges(nodes, []) };
}

export function nameProblem(name, edit, defs) {
  const key = nameKey(name);
  if (!key) return t('edit.nameNeeded');
  const own = edit?.origin === 'own';
  if (own && nameKey(sourceFor(defs, edit)?.name ?? edit.baseName ?? '') === key) return '';
  const used = [...(defs?.defs || []), ...(defs?.presets || [])]
    .some((def) => (!own || def.id !== edit.id) && nameKey(def.name) === key);
  return used ? t('edit.nameTaken') : '';
}

export function reopenPlan(edit, defs) {
  if (edit.origin === 'new' || isDirty(edit) || edit.hash === defs.hash) return 'keep';
  if (sourceFor(defs, edit)) return 'reopen';
  return edit.origin === 'preset' ? 'keep' : 'gone';
}

// While a save or reload is out, leaving is refused: the hub may still apply the save, and its answer must land.
export function leaveCheck(edit, busy, laneDirty = false) {
  if (!edit) return 'free';
  if (busy) return 'busy';
  return isDirty(edit) || laneDirty ? 'confirm' : 'free';
}
