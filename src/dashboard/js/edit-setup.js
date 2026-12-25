import { isAiName, NO_AI_KINDS } from './edit-model.js';
import { isParallel, reviewersOf, sameRole } from './flow-model.js';
import { t } from './i18n.js';

export const MAX_ROLES = 5;

export function addRole(list, combo) {
  if (list.length >= MAX_ROLES || list.some((a) => sameRole(a, combo))) return [...list];
  const { ai, model, effort } = combo;
  return [...list, { ai, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) }];
}

export function removeRole(list, index) {
  return list.filter((_, i) => i !== index);
}

export function moveRole(list, from, to) {
  const copy = [...list];
  if (Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to >= 0 && from < copy.length && to < copy.length) {
    const [role] = copy.splice(from, 1);
    copy.splice(to, 0, role);
  }
  return copy;
}

function setOptionalRoles(target, key, list) {
  if (list.length) target[key] = list;
  else delete target[key];
}

export function applyRoles(node, path, list) {
  if (path === 'roles') return { ...node, roles: list };
  const reviewer = /^review\.more\[(\d+)\]$/.exec(path);
  if (reviewer) {
    const index = Number(reviewer[1]);
    if (index >= reviewersOf(node).length - 1) return node;
    return { ...node, review: { ...node.review, more: node.review.more.map((roles, i) => i === index ? list : roles) } };
  }
  if (!node.implement) {
    if (node.kind === 'implement' && path === 'implement.fixAll' && list.length) {
      return { ...node, implement: { mode: 'sequential', fixAll: list } };
    }
    return node;
  }
  const implement = JSON.parse(JSON.stringify(node.implement));
  const review = implement.taskReview;
  const tierPrefix = 'implement.tiers.roles.';
  if (path.startsWith(tierPrefix) && implement.tiers) {
    if (implement.tiers.roles || list.length) {
      // Tier names are user-defined keys, including "__proto__".
      const roles = Object.assign(Object.create(null), implement.tiers.roles);
      setOptionalRoles(roles, path.slice(tierPrefix.length), list);
      implement.tiers.roles = roles;
    }
  } else if (path === 'implement.fixAll') {
    setOptionalRoles(implement, 'fixAll', list);
  } else if (path === 'implement.taskReview.recheck' && review) {
    setOptionalRoles(review, 'recheck', list);
  } else if (path === 'implement.loop.judge' && implement.loop) {
    setOptionalRoles(implement.loop, 'judge', list);
  } else {
    const indexed = /^(implement\.[\w.]+)\[(\d+)\](\.roles)?$/.exec(path);
    if (!indexed) return node;
    const [, prefix, position, suffix = ''] = indexed;
    const targets = {
      'implement.taskReview.reviewers[]': review?.reviewers,
      'implement.taskReview.fixRounds[]': review?.fixRounds,
      'implement.helpers[].roles': implement.helpers,
      'implement.askable[].roles': implement.askable,
    };
    const rows = targets[prefix + '[]' + suffix];
    const index = Number(position);
    if (!rows || index >= rows.length) return node;
    if (prefix === 'implement.taskReview.reviewers') rows[index] = list;
    else rows[index][prefix === 'implement.taskReview.fixRounds' ? 'by' : 'roles'] = list;
  }
  return { ...node, implement };
}

// Which form rows a node kind shows. Approve and report run no AI, so they need no roles or instruction.
export function formFieldsFor(kind, node) {
  const fields = ['label'];
  if (!NO_AI_KINDS.includes(kind)) fields.push('roles', 'instruction');
  fields.push('onFail');
  if (kind === 'write') fields.push('write.plan');
  if (kind === 'implement') {
    fields.push('implement.mode');
    if (isParallel(node)) fields.push('implement.maxParallel');
    fields.push('fullAccess');
  }
  if (kind === 'chat') fields.push('chat.aiStarts');
  if (kind === 'review') fields.push('review.target');
  if (kind === 'review' && node?.review?.reworkTo) fields.push('review.maxRework');
  if (kind === 'review' || kind === 'approve') fields.push('reworkTo');
  return fields;
}

export function onFailModes(kind, node) {
  return kind === 'approve' || isParallel(node) ? ['ask', 'retry'] : ['ask', 'retry', 'skip'];
}

export function implementTabs(node) {
  return node.implement?.mode === 'loop' ? ['loop'] : ['tiers', 'review', 'help'];
}

export function withImplement(node, implement) {
  const next = { ...node, implement };
  if (implement.mode === 'sequential' && Object.keys(implement).length === 1) delete next.implement;
  return next;
}

export function setImplementSetting(node, key, value) {
  const implement = { mode: 'sequential', ...node.implement };
  if (value === undefined) delete implement[key];
  else implement[key] = value;
  return withImplement(node, implement);
}

const newCondition = () => ({ kind: 'files', op: 'gte', value: 1 });

export function defaultTiers() {
  const [low, middle, high] = [t('impl.low'), t('impl.middle'), t('impl.high')];
  return {
    order: [low, middle, high],
    rules: [
      { tier: high, when: [[{ kind: 'files', op: 'gte', value: 5 }], [{ kind: 'deps', op: 'gte', value: 3 }]] },
      { tier: low, when: [[{ kind: 'files', op: 'eq', value: 1 }, { kind: 'deps', op: 'eq', value: 0 }]] },
    ],
    rest: middle,
    roles: {},
  };
}

export function addTierRule(t) {
  return { ...t, rules: [...t.rules, { tier: t.order.at(-1), when: [[newCondition()]] }] };
}

export function moveTierRule(t, i, dir) {
  const rules = [...t.rules];
  const to = i + dir;
  if (i >= 0 && i < rules.length && to >= 0 && to < rules.length) {
    [rules[i], rules[to]] = [rules[to], rules[i]];
  }
  return { ...t, rules };
}

export function removeTierRule(t, i) {
  return { ...t, rules: t.rules.filter((_, index) => index !== i) };
}

export function setRuleTier(t, i, tier) {
  return { ...t, rules: t.rules.map((rule, index) => index === i ? { ...rule, tier } : rule) };
}

export function editWhen(when, action, g, c, cond) {
  if (action === 'group') return [...when, [newCondition()]];
  return when.map((group, index) => {
    if (index !== g) return group;
    if (action === 'add') return [...group, newCondition()];
    if (action === 'remove') return group.filter((_, position) => position !== c);
    return group.map((item, position) => position === c ? cond : item);
  }).filter((group) => group.length);
}

export function editRuleWhen(t, i, action, g, c, cond) {
  if (!t.rules[i]) return { ...t };
  const when = editWhen(t.rules[i].when, action, g, c, cond);
  if (!when.length) return removeTierRule(t, i);
  return { ...t, rules: t.rules.map((rule, index) => index === i ? { ...rule, when } : rule) };
}

export const setCondition = (t, i, g, c, cond) => editRuleWhen(t, i, 'set', g, c, cond);
export const addCondition = (t, i, g) => editRuleWhen(t, i, 'add', g);
export const addGroup = (t, i) => editRuleWhen(t, i, 'group');
export const removeCondition = (t, i, g, c) => editRuleWhen(t, i, 'remove', g, c);
export const setRestTier = (t, tier) => ({ ...t, rest: tier });

export function parseTierOrder(text, tiers) {
  const order = text.split(/[,，]/).map((name) => name.trim());
  if (order.some((name) => !name)) return { ok: false, why: t('impl.tierEmpty') };
  if (order.length > 5) return { ok: false, why: t('impl.tierMany') };
  if (new Set(order).size !== order.length) return { ok: false, why: t('impl.tierTwice') };
  const used = [...tiers.rules.map(({ tier }) => tier), tiers.rest].find((tier) => !order.includes(tier));
  if (used !== undefined) return { ok: false, why: t('impl.tierUsed', { tier: used }) };
  return { ok: true, order };
}

export function applyTierOrder(tiers, order) {
  return { ...tiers, order, roles: Object.fromEntries(Object.entries(tiers.roles || {}).filter(([tier]) => order.includes(tier))) };
}

export const MAX_REVIEWERS = 4;

function withReviewers(node, [roles, ...more]) {
  const { more: _more, ...review } = node.review || {};
  if (more.length) review.more = more;
  const next = { ...node, roles, review };
  if (!Object.keys(review).length) delete next.review;
  return next;
}

export function addReviewer(node) {
  const reviewers = reviewersOf(node);
  return reviewers.length < MAX_REVIEWERS ? withReviewers(node, [...reviewers, []]) : node;
}

export function removeReviewer(node, i) {
  const reviewers = reviewersOf(node);
  return reviewers.length > 1 ? withReviewers(node, reviewers.filter((_, index) => index !== i)) : node;
}

export function addTaskReviewer(node) {
  const review = node.implement?.taskReview ?? {
    reviewers: [], maxRework: 5, fixRounds: [{ upTo: 3, by: 'same' }, { upTo: 5, by: 'tierUp' }],
  };
  if (review.reviewers.length >= MAX_REVIEWERS) return node;
  return setImplementSetting(node, 'taskReview', { ...review, reviewers: [...review.reviewers, []] });
}

export function removeTaskReviewer(node, i) {
  const review = node.implement.taskReview;
  const reviewers = review.reviewers.filter((_, index) => index !== i);
  return setImplementSetting(node, 'taskReview', reviewers.length ? { ...review, reviewers } : undefined);
}

export function fixRoundRows(review) {
  return (review.fixRounds ?? []).map(({ upTo, by }, i, rounds) => ({
    from: i === 0 ? 1 : rounds[i - 1].upTo + 1, to: upTo, by,
  }));
}

export function setFixRound(review, i, patch) {
  const rows = fixRoundRows(review);
  if (!rows[i]) return review;
  const last = i === rows.length - 1;
  const limit = last ? 10 : rows[i + 1].to - 1;
  const upTo = Math.max(rows[i].from, Math.min(limit, patch.upTo ?? rows[i].to));
  const fixRounds = review.fixRounds.map((row, index) => index === i ? { ...row, ...patch, upTo } : row);
  return { ...review, fixRounds, ...(last && patch.upTo !== undefined && { maxRework: upTo }) };
}

export function addFixRound(review) {
  const rows = fixRoundRows(review);
  const fixRounds = [...(review.fixRounds || [])];
  const maxRework = review.maxRework ?? 2;
  if (!rows.length) {
    const upTo = maxRework || 1;
    return { ...review, maxRework: upTo, fixRounds: [{ upTo, by: 'same' }] };
  }
  const split = rows.findLastIndex(({ from, to }) => from < to);
  if (split >= 0 && (split === rows.length - 1 || maxRework === 10)) {
    const { to, by } = rows[split];
    fixRounds.splice(split, 1, { upTo: to - 1, by }, { upTo: to, by: 'same' });
    return { ...review, fixRounds };
  }
  if (maxRework === 10) return review;
  return { ...review, maxRework: maxRework + 1, fixRounds: [...fixRounds, { upTo: maxRework + 1, by: 'same' }] };
}

export function removeFixRound(review, i) {
  const { fixRounds: previous, ...settings } = review;
  const fixRounds = previous.filter((_, index) => index !== i);
  if (!fixRounds.length) return settings;
  if (i === previous.length - 1) {
    fixRounds[fixRounds.length - 1] = { ...fixRounds.at(-1), upTo: settings.maxRework ?? 2 };
  }
  return { ...settings, fixRounds };
}

export function addImplementHelp(node, key) {
  const row = key === 'helpers' ? { when: [[newCondition()]], roles: [], task: '' } : { name: '', roles: [], about: '' };
  const rows = node.implement?.[key] || [];
  return rows.length >= 10 ? node : setImplementSetting(node, key, [...rows, row]);
}

export function setImplementHelp(node, key, i, patch) {
  return setImplementSetting(node, key, node.implement[key].map((row, index) => index === i ? { ...row, ...patch } : row));
}

export function removeImplementHelp(node, key, i) {
  const rows = node.implement[key].filter((_, index) => index !== i);
  return setImplementSetting(node, key, rows.length ? rows : undefined);
}

export function loopCommandChoices(commands) {
  return (commands || []).filter(({ cwd, needsApprove }) => cwd === 'worktree' && needsApprove === false)
    .map(({ id, label }) => ({ value: id, text: label }));
}

export function changeCondition(node, scope, i, g, c, action, value) {
  const tiers = node.implement.tiers;
  const when = scope === 'tiers' ? tiers.rules[i].when : node.implement.helpers[i].when;
  const previous = when[g]?.[c];
  let cond;
  if (action === 'kind') {
    cond = value === 'mark' ? { kind: 'mark', word: '' }
      : { ...newCondition(), ...(previous.kind !== 'mark' && previous), kind: value };
  } else if (action === 'value') {
    cond = { ...previous, value: Math.min(999, Math.max(0, Math.round(Number(value)))) };
  } else if (action === 'op' || action === 'word') {
    cond = { ...previous, [action]: value };
  }
  if (scope === 'helpers') {
    const next = editWhen(when, cond ? 'set' : action, g, c, cond);
    return next.length ? setImplementHelp(node, scope, i, { when: next }) : removeImplementHelp(node, scope, i);
  }
  const next = cond ? setCondition(tiers, i, g, c, cond)
    : action === 'group' ? addGroup(tiers, i)
    : action === 'add' ? addCondition(tiers, i, g)
    : removeCondition(tiers, i, g, c);
  return setImplementSetting(node, 'tiers', next);
}

export function applyImplementEdit(node, field, value, commands) {
  const [action, index, ...parts] = field.split('.');
  const i = Number(index);
  const { tiers, taskReview: review, loop } = node.implement || {};
  switch (action) {
    case 'tiers': return setImplementSetting(node, 'tiers', value ? defaultTiers() : undefined);
    case 'tierOrder': {
      const result = parseTierOrder(value, tiers);
      return result.ok ? setImplementSetting(node, 'tiers', applyTierOrder(tiers, result.order)) : node;
    }
    case 'ruleAdd': return setImplementSetting(node, 'tiers', addTierRule(tiers));
    case 'ruleUp': return setImplementSetting(node, 'tiers', moveTierRule(tiers, i, -1));
    case 'ruleDown': return setImplementSetting(node, 'tiers', moveTierRule(tiers, i, 1));
    case 'ruleRemove': return setImplementSetting(node, 'tiers', removeTierRule(tiers, i));
    case 'ruleTier': return setImplementSetting(node, 'tiers', setRuleTier(tiers, i, value));
    case 'rest': return setImplementSetting(node, 'tiers', setRestTier(tiers, value));
    case 'condition': {
      const [row, group, condition, change] = parts;
      return changeCondition(node, index, Number(row), Number(group), Number(condition), change, value);
    }
    case 'reviewerAdd': return node.kind === 'review' ? addReviewer(node) : addTaskReviewer(node);
    case 'reviewerRemove': return node.kind === 'review' ? removeReviewer(node, i) : removeTaskReviewer(node, i);
    case 'fixTo':
      return value === '' ? node : setImplementSetting(node, 'taskReview', setFixRound(review, i, { upTo: Math.round(Number(value)) }));
    case 'fixBy': return setImplementSetting(node, 'taskReview', setFixRound(review, i, { by: value === 'direct' ? [] : value }));
    case 'fixAdd': return setImplementSetting(node, 'taskReview', addFixRound(review));
    case 'fixRemove': return setImplementSetting(node, 'taskReview', removeFixRound(review, i));
    case 'helpAdd': return addImplementHelp(node, 'helpers');
    case 'helpRemove': return removeImplementHelp(node, 'helpers', i);
    case 'helpTask': return setImplementHelp(node, 'helpers', i, { task: value });
    case 'askAdd': return addImplementHelp(node, 'askable');
    case 'askRemove': return removeImplementHelp(node, 'askable', i);
    case 'askName': return setImplementHelp(node, 'askable', i, { name: value });
    case 'askAbout': return setImplementHelp(node, 'askable', i, { about: value });
    case 'goalMode': return applyFormValue(node, 'implement.loop.goal', value === 'direct' ? { text: '' } : { from: 'artifact' });
    case 'goalText': return applyFormValue(node, 'implement.loop.goal', { text: value });
    case 'commandCheck': {
      const command = value ? loopCommandChoices(commands)[0]?.value : '';
      return applyFormValue(node, 'implement.loop.command', command);
    }
    case 'judgeCheck': return value ? setImplementSetting(node, 'loop', { ...loop, judge: [] })
      : applyRoles(node, 'implement.loop.judge', []);
    default: return node;
  }
}

export const FORM_RANGES = {
  'onFail.times': [1, 5], 'review.maxRework': [0, 5], 'reviewEach.maxRework': [0, 5],
  'implement.maxParallel': [2, 5], 'implement.taskReview.maxRework': [0, 10],
  'implement.askLimit': [1, 10], 'implement.loop.maxRounds': [1, 20],
};

// undefined: left empty; null: not a number, so the input is ignored.
export function formNumber(value, field) {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  const n = Number(String(value).trim());
  if (!Number.isFinite(n)) return null;
  const [lo, hi] = FORM_RANGES[field];
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

// The hub runs only listed model/effort pairs; an effort the new model has no pair with is cleared, so the hub
// picks the model's own. A model outside the list (or none) keeps the effort: it has no pairs to check against.
export function dropUnpairedEffort(target, combos) {
  const list = combos && isAiName(target.ai) && Array.isArray(combos[target.ai]) ? combos[target.ai] : [];
  const efforts = list.filter((c) => c && c.model === target.model).map((c) => c.effort);
  if (target.effort && efforts.length && !efforts.includes(target.effort)) delete target.effort;
}

// Returns a new node with one form value applied; a value the node's kind does not take returns the node as is.
// An emptied field loses its key, so the file keeps only what the user set and the hub fills the rest.
export function applyFormValue(node, field, value, combos) {
  if (!node || typeof node !== 'object') return node;
  const n = JSON.parse(JSON.stringify(node));
  const text = typeof value === 'string' ? value : '';
  const hasAi = !NO_AI_KINDS.includes(n.kind);
  const each = n.kind === 'implement' && n.implement && n.implement.reviewEach;
  switch (field) {
    case 'label':
      // The file requires a label string, so an empty label is kept rather than removed.
      if (typeof value !== 'string') return node;
      n.label = value;
      return n;
    case 'ai':
      if (!hasAi || !isAiName(value)) return node;
      // Model and effort names belong to one AI; carried over they would only fail the combo check.
      if (n.ai !== value) { delete n.model; delete n.effort; }
      n.ai = value;
      return n;
    case 'model':
    case 'effort':
      if (!hasAi) return node;
      if (text) n[field] = text;
      else delete n[field];
      if (field === 'model') dropUnpairedEffort(n, combos);
      return n;
    case 'instruction':
      if (!hasAi) return node;
      if (text.trim()) n.instruction = text;
      else delete n.instruction;
      return n;
    case 'onFail.mode':
      if (value === 'ask' || value === '') delete n.onFail;
      else if (value === 'retry') n.onFail = { mode: 'retry', times: n.onFail && n.onFail.mode === 'retry' ? n.onFail.times : 1 };
      else if (value === 'skip' && onFailModes(n.kind, n).includes('skip')) n.onFail = { mode: 'skip' };
      else return node;
      return n;
    case 'onFail.times': {
      const times = formNumber(value, field);
      if (!n.onFail || n.onFail.mode !== 'retry' || times === null) return node;
      // Retry needs a count, so an emptied count falls back to the default, ask.
      if (times === undefined) delete n.onFail;
      else n.onFail.times = times;
      return n;
    }
    case 'write.plan':
      if (n.kind !== 'write' || typeof value !== 'boolean') return node;
      if (value) n.write = { ...(n.write || {}), plan: true };
      else delete n.write;
      return n;
    case 'chat.aiStarts':
      if (n.kind !== 'chat' || typeof value !== 'boolean') return node;
      n.chat = { aiStarts: value };
      return n;
    case 'review.target':
      if (n.kind !== 'review' || !['artifact', 'diff'].includes(value)) return node;
      n.review = { ...n.review, target: value };
      return n;
    case 'reviewEach':
      if (n.kind !== 'implement' || typeof value !== 'boolean') return node;
      if (value) {
        if (!each) n.implement = { ...(n.implement || {}), mode: (n.implement && n.implement.mode) || 'sequential', reviewEach: { ai: isAiName(n.ai) ? n.ai : 'claude' } };
      } else if (n.implement) {
        delete n.implement.reviewEach;
        if (Object.keys(n.implement).every((k) => k === 'mode') && n.implement.mode !== 'parallel') delete n.implement;
      }
      return n;
    case 'implement.taskReview.maxRework': {
      const review = n.implement?.taskReview;
      const count = formNumber(value, field);
      if (!review || count === null) return node;
      const rounds = review.fixRounds;
      const limit = count ?? 2;
      if (rounds !== undefined) {
        if (limit === 0) review.fixRounds = [];
        else if (rounds.length === 0) delete review.fixRounds;
        else review.fixRounds = [...rounds.slice(0, -1).filter(({ upTo }) => upTo < limit), { ...rounds.at(-1), upTo: limit }];
      }
      if (count === undefined) delete review.maxRework;
      else review.maxRework = count;
      return n;
    }
    case 'implement.askLimit':
    case 'implement.loop.maxRounds': {
      if (n.kind !== 'implement') return node;
      const isLoopField = field === 'implement.loop.maxRounds';
      const target = isLoopField ? n.implement?.loop : n.implement || { mode: 'sequential' };
      const count = formNumber(value, field);
      if (!target || count === null) return node;
      const key = isLoopField ? 'maxRounds' : 'askLimit';
      if (count === undefined) delete target[key];
      else target[key] = count;
      if (!isLoopField) return withImplement(n, target);
      return n;
    }
    case 'implement.loop.goal':
      if (!n.implement?.loop || (value?.from !== 'artifact' && typeof value?.text !== 'string')) return node;
      n.implement.loop.goal = value.from === 'artifact' ? { from: 'artifact' } : { text: value.text };
      return n;
    case 'implement.loop.command':
      if (!n.implement?.loop || typeof value !== 'string') return node;
      if (value) n.implement.loop.command = value;
      else delete n.implement.loop.command;
      return n;
    case 'implement.mode': {
      if (n.kind !== 'implement' || !['sequential', 'parallel', 'loop'].includes(value)) return node;
      const impl = n.implement || {};
      if (value === 'loop') {
        if (impl.mode === 'loop') return node;
        const { askable, askLimit } = impl;
        return { ...n, implement: { mode: 'loop', loop: { goal: { from: 'artifact' }, maxRounds: 5 },
          ...(askable !== undefined && { askable }), ...(askLimit !== undefined && { askLimit }) } };
      }
      impl.mode = value;
      delete impl.loop;
      if (value === 'sequential') delete impl.maxParallel;
      if (value === 'parallel' && n.onFail?.mode === 'skip') delete n.onFail;
      return withImplement(n, impl);
    }
    case 'implement.maxParallel': {
      const count = formNumber(value, field);
      if (!isParallel(n) || count === null) return node;
      if (count === undefined) delete n.implement.maxParallel;
      else n.implement.maxParallel = count;
      return n;
    }
    case 'reviewEach.ai':
      if (!each || !isAiName(value)) return node;
      if (each.ai !== value) { delete each.model; delete each.effort; }
      each.ai = value;
      return n;
    case 'reviewEach.model':
    case 'reviewEach.effort': {
      if (!each) return node;
      const key = field.slice('reviewEach.'.length);
      if (text) each[key] = text;
      else delete each[key];
      if (key === 'model') dropUnpairedEffort(each, combos);
      return n;
    }
    case 'reviewEach.maxRework':
    case 'review.maxRework': {
      const count = formNumber(value, field);
      if (count === null) return node;
      let target;
      if (field === 'reviewEach.maxRework') {
        if (!each) return node;
        target = each;
      } else {
        if (n.kind !== 'review') return node;
        n.review = n.review || {};
        target = n.review;
      }
      if (count === undefined) delete target.maxRework;
      else target.maxRework = count;
      if (n.review && !Object.keys(n.review).length) delete n.review;
      return n;
    }
    default:
      return node;
  }
}

// The retry count box shows only with retry chosen, so a digit typed there means retry even after the box was
// emptied a moment ago (which turned retry off, the way an emptied count does).
export function applyRetryCount(node, value) {
  if (formNumber(value, 'onFail.times') === undefined) return applyFormValue(node, 'onFail.times', value);
  const retry = node && node.onFail && node.onFail.mode === 'retry' ? node : applyFormValue(node, 'onFail.mode', 'retry');
  return applyFormValue(retry, 'onFail.times', value);
}

// What a number box shows for the node: '' when the key is not there.
export function formNumberValue(node, field) {
  if (!node) return '';
  let value;
  if (field === 'onFail.times') value = node.onFail && node.onFail.mode === 'retry' ? node.onFail.times : undefined;
  else if (field === 'review.maxRework') value = node.review && node.review.maxRework;
  else if (field === 'reviewEach.maxRework') value = node.implement && node.implement.reviewEach && node.implement.reviewEach.maxRework;
  else if (field === 'implement.taskReview.maxRework') value = node.implement?.taskReview?.maxRework;
  else if (field === 'implement.askLimit') value = node.implement?.askLimit;
  else if (field === 'implement.loop.maxRounds') value = node.implement?.loop?.maxRounds;
  else if (field === 'implement.maxParallel') value = node.implement && node.implement.maxParallel;
  return value === undefined || value === null ? '' : String(value);
}
