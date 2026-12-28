import { dateText, formatClock } from './format.js';
import { AI_NAMES, mainPathOf, modelFamily, nodeOf, roleListText, roleText, sameRoles } from './flow-model.js';
import { pickedFor, retryBlock, skipRefusal, stepRoleLists, waitLists } from './flow-rules.js';
import { t } from './i18n.js';

const DEFAULT_PAUSE_AT = { claude: 80, codex: 80, gemini: 85 };

// Mirrors checkLimit in src/flow/limits.ts: blocking compares the raw percentage, the text shows whole numbers.
function limitRules(ai, kind, pauseAt) {
  const at = (pauseAt || DEFAULT_PAUSE_AT)[ai];
  return [
    { key: 'fiveHour', blocks: (u) => u >= at, describe: (w) => t('limit.used5h', { n: w.used }) },
    ai === 'gemini' && kind === 'chat'
      ? { key: 'sevenDay', blocks: (u) => 100 - u < 30, describe: (w) => t('limit.leftWeek', { n: w.left }) }
      : { key: 'sevenDay', blocks: (u) => u >= 100, describe: () => t('limit.usedWeek') },
  ];
}

export function limitView(ai, snapshot, kind, now, pauseAt) {
  const name = AI_NAMES[ai] || ai;
  const windows = ['fiveHour', 'sevenDay'].map((key) => {
    const w = snapshot?.[key];
    if (typeof w?.usedPercent !== 'number') return { key, missing: true };
    const expired = typeof w.resetsAt === 'number' && w.resetsAt <= now;
    const raw = expired ? 0 : w.usedPercent;
    return { key, missing: false, raw, used: Math.floor(raw), left: Math.floor(100 - raw) };
  });
  const hits = limitRules(ai, kind, pauseAt)
    .map((rule) => ({ rule, w: windows.find((w) => w.key === rule.key) }))
    .filter(({ rule, w }) => !w.missing && rule.blocks(w.raw));
  const blocked = hits.length > 0;
  const reason = name + ' ' + hits.map(({ rule, w }) => rule.describe(w)).join(', ');
  return { name, windows, blocked, reason: !blocked ? '' : ai === 'gemini' ? t('limit.group', { text: reason }) : reason };
}

export function modelRows(meta, opts) {
  return Object.keys(AI_NAMES).flatMap((ai) => {
    if (meta?.disabledAis?.includes(ai)) return [];
    const book = meta?.models?.[ai];
    const rows = new Map();
    let why = '';
    if (opts.writes && opts.job) why = !opts.allowAiWork ? t('limit.noAiWork') : ai === 'claude' ? '' : t('issue.job_not_claude');
    else if (opts.writes && !opts.allowFullAccess) why = t('limit.noFullAccess');
    else if (opts.writes && ai === 'gemini' && !opts.geminiWrite) why = t('limit.geminiWrite');
    const row = (name) => ({ ai, name, ...(book?.error && { error: book.error }), options: [] });
    const offer = (key, name, { model, effort }) => {
      if (!rows.has(key)) rows.set(key, row(name));
      const options = rows.get(key).options;
      if (!options.some((option) => option.model === model && option.effort === effort)) {
        options.push({ model, effort, disabled: !!why, why });
      }
    };
    for (const entry of book?.list || []) {
      for (const option of entry.options) offer(modelFamily(ai, option.model), entry.name, option);
    }
    const listed = new Set(rows.keys());
    for (const combo of meta?.combos?.[ai] || []) {
      const family = modelFamily(ai, combo.model);
      offer(listed.has(family) ? family : combo.model, combo.model, combo);
    }
    if (rows.size) return [...rows.values()];
    return book?.error || book?.readAt != null ? [row('')] : [];
  });
}

export function modelChoices(rows, limitOf) {
  const groups = [...new Set(rows.map(({ ai }) => ai))].map((ai) => {
    const { blocked, reason } = limitOf(ai);
    const used = reason.replace(AI_NAMES[ai] + ' ', '').replace(t('limit.group', { text: '' }), '');
    const options = rows.filter((row) => row.ai === ai).flatMap(({ name, options }) => options.map(({ model, effort, disabled, why }) =>
      ({ role: { ai, model, effort }, text: name + ' ' + effort, disabled, why })));
    return { ai, limited: blocked, label: blocked ? t('limit.over', { name: AI_NAMES[ai], used }) : AI_NAMES[ai], options };
  }).filter(({ options }) => options.length);
  return [...groups.filter(({ limited }) => !limited), ...groups.filter(({ limited }) => limited)];
}

export function resetText(at, now) {
  return [dateText(at, now), formatClock(at)].filter(Boolean).join(' ');
}

function remainderText({ name, windows }) {
  const read = windows.filter(({ missing }) => !missing);
  if (!read.length) return t('limit.leftUnknown');
  const least = read.reduce((a, b) => (b.left < a.left ? b : a));
  return t(least.key === 'sevenDay' ? 'limit.leftOfWeek' : 'limit.left', { name, n: least.left });
}

// The stop names the percentage of the first model of each waiting list, in the order of the lists, and an equal one only once.
// The hub writes the threshold in Korean whatever the language of the screen is.
function changedThresholds(step, pause, lists, pauseAt) {
  if (!pauseAt) return '';
  const parts = pause.threshold.split(' / ');
  const ais = lists ? lists.map(({ roles }) => (pickedFor(step, roles) || roles[0]).ai) : [pause.ai];
  const changed = ais.filter((ai, i) => {
    const stopped = [...(parts.length === ais.length ? parts[i] : pause.threshold).matchAll(/5시간 사용 (\d+)% 이상/g)].map(([, at]) => Number(at));
    return stopped.length && !stopped.includes(pauseAt[ai]);
  });
  if (!changed.length) return '';
  return t('limit.nowAt', {
    rules: [...new Set(changed)].map((ai) => AI_NAMES[ai] + ' ' + t('limit.at5h', { n: pauseAt[ai] })).join(' / '),
  });
}

// Everything the box of a limit wait shows, for a step or (with taskId) one of its tasks.
// picks: the JSON of the picked role by position in waitLists.
export function limitWaitView(run, step, pause, { taskId, meta, limits, writesAllowed, picks, now }) {
  const node = nodeOf(run.definition, step.nodeId);
  const limitOf = (ai) => limitView(ai, limits?.[ai], node.kind, now, meta?.pauseAt);
  const blocked = waitLists(run, step.nodeId, pause);
  const job = node.kind === 'job';
  // As in FlowEngine.pickedModels: a fix or a loop waits with just the rest of a writing list, and the pick answers its writing calls too.
  // An AI task never calls just the rest of one.
  const writing = stepRoleLists(node).filter(({ writes }) => writes);
  const lists = blocked && blocked.map(({ roles, writes }, i) => {
    const writesToo = writes || writing.some((own) => sameRoles(job ? own.roles : own.roles.slice(-roles.length), roles));
    const groups = modelChoices(modelRows(meta, { writes: writesToo, allowFullAccess: writesAllowed, geminiWrite: meta?.geminiWrite, job, allowAiWork: meta?.allowAiWork }), limitOf);
    const options = groups.flatMap((g) => g.options);
    const use = pickedFor(step, roles);
    return {
      label: [blocked.length > 1 ? roleListText(roles) : '', use ? t('limit.nowModel', { model: roleText(use) }) : ''].filter(Boolean).join(' · '),
      groups,
      whys: [...new Set(options.filter(({ disabled }) => disabled).map(({ why }) => why))],
      value: options.some(({ role, disabled }) => !disabled && JSON.stringify(role) === picks?.[i]) ? picks[i] : '',
    };
  });
  const ignore = blocked && blocked.map(({ roles }) => pickedFor(step, roles) || roles[0])
    .map((role) => roleText(role) + ' · ' + remainderText(limitOf(role.ai)));
  const { limitAuto } = taskId === undefined ? step : step.tasks[taskId];
  return {
    threshold: changedThresholds(step, pause, blocked, meta?.pauseAt),
    auto: pause.resetsAt ? {
      on: pause.autoResume === true, text: t('limit.auto', { time: resetText(pause.resetsAt, now) }),
      why: limitAuto?.off && limitAuto.checks >= 3 ? t('limit.autoOff') : '',
    } : null,
    lists,
    ignore: ignore && t('limit.ignore', { models: [...new Set(ignore)].join(', ') }),
    skip: taskId === undefined && node.kind === 'review' ? skipView(run, step) : null,
  };
}

function skipView(run, step) {
  const order = mainPathOf(run.definition);
  const next = nodeOf(run.definition, order[order.indexOf(step.nodeId) + 1]);
  const answered = (step.reviewRounds?.['']?.results || []).filter(Boolean).length;
  const text = next ? t('limit.skipTo', { step: next.label || next.id }) : t('limit.skipEnd');
  return {
    text: answered ? t('limit.skipKeeps', { text, n: answered }) : text,
    blocked: retryBlock(run, step.nodeId) || skipRefusal(run, step),
  };
}
