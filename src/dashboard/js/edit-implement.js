import { keyed, setText } from './dom.js';
import { checkHtml, labeled, numberHtml, optionHtml, selectHtml } from './edit-fields.js';
import { rolesHtml } from './edit-roles.js';
import {
  applyFormValue, applyImplementEdit, FORM_RANGES, fixRoundRows, implementTabs, loopCommandChoices, MAX_REVIEWERS, parseTierOrder, setImplementSetting,
} from './edit-setup.js';
import { isParallel, rolesOfNode } from './flow-model.js';
import { t } from './i18n.js';
import { refresh } from './render.js';
import { CROSS } from './sessions.js';
import { tabByKey } from './settings.js';
import { state } from './state.js';
import { esc } from './text.js';

const EDIT = 'data-implement-edit';
export const MAX_FIXES = 'implement.taskReview.maxRework';
const MAX_ROWS = 10;
const [, MAX_ROUND] = FORM_RANGES[MAX_FIXES];

const TAB_NAMES = { tiers: 'impl.tabTiers', review: 'impl.tabReview', help: 'impl.tabHelp' };
const CONDITION_KINDS = { files: 'impl.condFiles', deps: 'impl.condDeps', mark: 'impl.condMark' };
const CONDITION_OPS = { gte: '≥', lte: '≤', eq: '=' };
const FIXERS = { same: 'impl.fixSame', tierUp: 'impl.fixTierUp', direct: 'impl.fixDirect' };

const arrowIcon = (path) => `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const UP = arrowIcon('M8 13V3M4 7l4-4 4 4');
const DOWN = arrowIcon('M8 3v10M4 9l4 4 4-4');

const choicesOf = (names) => Object.entries(names).map(([value, key]) => ({ value, text: t(key) }));
const noteHtml = (key) => `<p class="muted">${esc(t(key))}</p>`;
const headHtml = (key, note) => `<div class="part"><h3>${esc(t(key))}</h3>${note ? noteHtml(note) : ''}</div>`;
const addHtml = (field, key, off = false) => `<button class="txt" type="button" ${EDIT}="${field}"${off ? ' disabled' : ''}>${esc(t(key))}</button>`;
const iconHtml = (field, icon, label, off = false) =>
  `<button class="icon" type="button" ${EDIT}="${field}" title="${esc(label)}" aria-label="${esc(label)}"${off ? ' disabled' : ''}>${icon}</button>`;
const pickHtml = (field, label, options) => `<select ${EDIT}="${field}" aria-label="${esc(label)}">${options.map(optionHtml).join('')}</select>`;
const countHtml = (field, label, min, max) => `<input class="field num" type="number" ${EDIT}="${field}" min="${min}" max="${max}" step="1" aria-label="${esc(label)}">`;
const wordHtml = (field, label) => `<input class="field" type="text" ${EDIT}="${field}" autocomplete="off" spellcheck="false"${label ? ` aria-label="${esc(label)}" placeholder="${esc(label)}"` : ''}>`;
const whoHtml = (key, field, note) => `<div class="f"><span>${esc(t(key))}</span>${rolesHtml(field, t(key))}${note ? noteHtml(note) : ''}</div>`;

// Without what is typed, like every row of the settings: a value in the markup would have the row made anew after it, under the press
// that took the focus out of the field.
function conditionHtml(field, { kind }) {
  return `<div class="cond"><div class="line">${pickHtml(`${field}.kind`, t('impl.condKind'), choicesOf(CONDITION_KINDS))}${iconHtml(`${field}.remove`, CROSS, t('impl.condRemove'))}</div>${
    kind === 'mark' ? wordHtml(`${field}.word`, t('impl.condWord'))
      : `<div class="line">${pickHtml(`${field}.op`, t('impl.condOp'), Object.entries(CONDITION_OPS).map(([value, text]) => ({ value, text })))}${
        countHtml(`${field}.value`, t('impl.condValue'), 0, 999)}</div>`}</div>`;
}

function whenHtml(when, path) {
  const between = (key) => `<span class="muted">${esc(t(key))}</span>`;
  const groups = when.map((group, g) => (g ? between('impl.or') : '')
    + group.map((condition, c) => (c ? between('impl.and') : '') + conditionHtml(`condition.${path}.${g}.${c}`, condition)).join('')
    + `<div class="adding">${addHtml(`condition.${path}.${g}.0.add`, 'impl.addAnd')}${g === when.length - 1 ? addHtml(`condition.${path}.0.0.group`, 'impl.addOr') : ''}</div>`);
  return `<div class="when" role="group" data-when="${path}">${groups.join('')}</div>`;
}

function ruleHtml(rule, i, { order, rules }) {
  const n = i + 1;
  return `<div class="rule"><div class="line">${pickHtml(`ruleTier.${i}`, t('impl.ruleTier', { n }), order.map((tier) => ({ value: tier, text: tier })))}${
    iconHtml(`ruleUp.${i}`, UP, t('impl.ruleUp', { n }), i === 0)}${iconHtml(`ruleDown.${i}`, DOWN, t('impl.ruleDown', { n }), n === rules.length)}${
    iconHtml(`ruleRemove.${i}`, CROSS, t('impl.ruleRemove', { n }))}</div>${whenHtml(rule.when, `tiers.${i}`)}</div>`;
}

function tierRows({ implement }) {
  const tiers = implement?.tiers;
  const useTiers = ['useTiers', checkHtml('tiers', t('impl.useTiers'), EDIT)];
  if (!tiers) return [useTiers, ['default', whoHtml('impl.whoDefault', 'roles')]];
  return [
    useTiers,
    ['order', `<div>${labeled(t('impl.tierNames'), `<input class="field" type="text" ${EDIT}="tierOrder" autocomplete="off" spellcheck="false" aria-describedby="tierError">`)}<p class="set-error" id="tierError" aria-live="polite"></p></div>`],
    ['rules', headHtml('impl.rules', 'impl.rulesNote')],
    ...tiers.rules.map((rule, i) => [`rule${i}`, ruleHtml(rule, i, tiers)]),
    ['ruleAdd', `<div class="adding">${addHtml('ruleAdd', 'impl.ruleAdd')}${noteHtml('impl.rulesFrom')}</div>`],
    ['rest', `<label class="line rest"><span>${esc(t('impl.rest'))}</span>${pickHtml('rest', t('impl.rest'), tiers.order.map((tier) => ({ value: tier, text: tier })))}</label>`],
    ['whoByTier', headHtml('impl.whoByTier')],
    ...tiers.order.map((tier) => [`tier ${tier}`, `<div class="f"><span>${esc(tier)}</span>${rolesHtml(`implement.tiers.roles.${tier}`, tier)}</div>`]),
    ['default', whoHtml('impl.whoDefault', 'roles', 'impl.whoDefaultNote')],
  ];
}

function reviewerHtml(i) {
  const name = t('form.reviewer', { n: i + 1 });
  return `<div class="f"><div class="line"><span>${esc(name)}</span>${iconHtml(`reviewerRemove.${i}`, CROSS, t('form.removeReviewer', { n: i + 1 }))}</div>${rolesHtml(`implement.taskReview.reviewers[${i}]`, name)}</div>`;
}

function fixHtml({ from, by }, i, rows) {
  const [before, after] = t('impl.fixRange', { from }).split('{to}').map((part) => part.trim());
  const max = rows[i + 1] ? rows[i + 1].to - 1 : MAX_ROUND;
  return `<div class="rule"><div class="line"><span>${esc(before)}</span>${countHtml(`fixTo.${i}`, t('impl.fixTo'), from, max)}${after ? `<span class="after">${esc(after)}</span>` : ''}${iconHtml(`fixRemove.${i}`, CROSS, t('impl.fixRemove'))}</div>${
    pickHtml(`fixBy.${i}`, t('impl.fixBy'), choicesOf(FIXERS))}${Array.isArray(by) ? rolesHtml(`implement.taskReview.fixRounds[${i}]`, t('impl.fixBy')) : ''}</div>`;
}

function reviewRows({ implement }, hasConductor) {
  const review = implement?.taskReview;
  const { length } = review?.reviewers ?? [];
  const note = !length ? 'impl.reviewNone' : length > 1 && (hasConductor ? 'form.conductorRules' : 'form.anyRejects');
  return [
    ['review', headHtml('impl.review')],
    ...Array.from({ length }, (_, i) => [`reviewer${i}`, reviewerHtml(i)]),
    ['reviewerAdd', `<div class="adding">${addHtml('reviewerAdd', 'form.addReviewer', length >= MAX_REVIEWERS)}${note ? noteHtml(note) : ''}</div>`],
    ...(review ? [
      ['fixes', headHtml('impl.fixes')],
      ['maxFixes', numberHtml(MAX_FIXES, t('impl.maxFixes'), t('form.usual', { n: 2 }))],
      ...fixRoundRows(review).map((row, i, rows) => [`fix${i}`, fixHtml(row, i, rows)]),
      ['fixAdd', `<div class="adding">${addHtml('fixAdd', 'impl.fixAdd', (review.fixRounds?.length ?? 0) >= MAX_ROUND)}<p class="muted">${
        esc(t(hasConductor ? 'impl.leftConductor' : 'impl.leftPerson', { n: review.maxRework ?? 2 }))}</p></div>`],
      ['recheck', `<div class="part">${whoHtml('impl.recheck', 'implement.taskReview.recheck', !review.recheck?.length && 'impl.recheckNote')}</div>`],
    ] : []),
    ['fixAll', `<div class="part">${whoHtml('impl.fixAll', 'implement.fixAll', !implement?.fixAll?.length && 'impl.fixAllNote')}</div>`],
  ];
}

function helperHtml({ when }, i) {
  return `<div class="rule"><div class="line"><span>${esc(t('impl.helperWhen'))}</span>${iconHtml(`helpRemove.${i}`, CROSS, t('impl.helperRemove'))}</div>${whenHtml(when, `helpers.${i}`)}${
    whoHtml('impl.helperWho', `implement.helpers[${i}].roles`)}${labeled(t('impl.helperTask'), wordHtml(`helpTask.${i}`))}</div>`;
}

function askableHtml(i) {
  const removing = iconHtml(`askRemove.${i}`, CROSS, t('impl.askRemove'));
  return `<div class="rule"><div class="named">${labeled(t('impl.askName'), wordHtml(`askName.${i}`))}${removing}</div>${rolesHtml(`implement.askable[${i}].roles`, t('form.who'))}${
    labeled(t('impl.askAbout'), wordHtml(`askAbout.${i}`))}</div>`;
}

function askableRows({ implement }) {
  const { length } = implement?.askable ?? [];
  const limit = implement?.mode === 'loop' ? 'impl.askLimitRound' : 'impl.askLimitTask';
  return [
    ['askable', headHtml('impl.askable', 'impl.askableNote')],
    ...Array.from({ length }, (_, i) => [`ask${i}`, askableHtml(i)]),
    ['askAdd', `<div class="adding">${addHtml('askAdd', 'impl.askAdd', length >= MAX_ROWS)}</div>`],
    ['askLimit', numberHtml('implement.askLimit', t(limit), t('form.usual', { n: 3 }))],
  ];
}

function helpRows(node) {
  const helpers = node.implement?.helpers ?? [];
  return [
    ['helpers', headHtml('impl.helpers')],
    ...helpers.map((helper, i) => [`help${i}`, helperHtml(helper, i)]),
    ['helpAdd', `<div class="adding">${addHtml('helpAdd', 'impl.helperAdd', helpers.length >= MAX_ROWS)}</div>`],
    ...askableRows(node),
  ];
}

const isCommandListed = (command, choices) => choices.some(({ value }) => value === command);

function loopRows(node, commands) {
  const { goal, command, judge } = node.implement.loop;
  const choices = loopCommandChoices(commands);
  const offered = isCommandListed(command, choices) ? choices : [{ value: '', text: t('impl.commandUnlisted') }, ...choices];
  return [
    ['goal', `<div class="f"><span>${esc(t('impl.goal'))}</span>${pickHtml('goalMode', t('impl.goalFrom'), choicesOf({ artifact: 'impl.goalBefore', direct: 'impl.goalWritten' }))}${
      'text' in goal ? `<textarea class="field" rows="3" ${EDIT}="goalText" aria-label="${esc(t('impl.goal'))}"></textarea>` : ''}</div>`],
    ['who', whoHtml('form.who', 'roles', 'impl.loopWho')],
    ['check', headHtml('impl.check')],
    ['command', `<div>${checkHtml('commandCheck', t('impl.command'), EDIT, !command && !choices.length)}${choices.length ? '' : noteHtml('impl.commandNone')}</div>`],
    ...(command ? [['commandPick', selectHtml('implement.loop.command', t('impl.commandPick'), offered)]] : []),
    ['judge', checkHtml('judgeCheck', t('impl.judge'), EDIT)],
    ...(judge ? [['judges', rolesHtml('implement.loop.judge', t('impl.judge'))]] : []),
    ['maxRounds', `<div class="part">${numberHtml('implement.loop.maxRounds', t('impl.maxRounds'), t('form.usual', { n: 5 }))}${noteHtml('impl.maxRoundsNote')}</div>`],
    ...askableRows(node),
  ];
}

const PANELS = {
  tiers: (node) => tierRows(node), review: (node, { hasConductor }) => reviewRows(node, hasConductor),
  help: (node) => helpRows(node), loop: (node, { commands }) => loopRows(node, commands),
};

function shownTab(node) {
  const tabs = implementTabs(node);
  return tabs.includes(state.editor.tab) ? state.editor.tab : tabs[0];
}

function tabsHtml(tabs, shown) {
  return `<div class="tabs" role="tablist" aria-label="${esc(t('impl.settings'))}">${tabs.map((name) =>
    `<button type="button" role="tab" id="implement-${name}" data-implement-tab="${name}" aria-controls="implementPanel" aria-selected="${name === shown}" tabindex="${name === shown ? 0 : -1}">${esc(t(TAB_NAMES[name]))}</button>`).join('')}</div>`;
}

// The panel comes as an empty frame. drawPanel() keeps the rows in it, one by one, so that the field that is being written in stays.
export function implementRows(node) {
  const tabs = implementTabs(node);
  const tab = shownTab(node);
  const modes = choicesOf({ parallel: 'impl.parallel', sequential: 'impl.sequential', loop: 'impl.loop' });
  return [
    ['mode', selectHtml('implement.mode', t('impl.mode'), modes)],
    ...(isParallel(node) ? [['maxParallel',
      `<div>${numberHtml('implement.maxParallel', t('impl.maxParallel'), t('form.usual', { n: 3 }))}${noteHtml('impl.parallelNote')}</div>`]] : []),
    ...(tabs.length > 1 ? [['tabs', tabsHtml(tabs, tab)]] : []),
    [`panel-${tab}`, `<div class="rows" id="implementPanel"${tabs.length > 1 ? ` role="tabpanel" aria-labelledby="implement-${tab}"` : ''}></div>`],
  ];
}

export function drawPanel(box, node, { hasConductor, commands, busy }) {
  const rows = PANELS[shownTab(node)](node, { hasConductor, commands });
  keyed(box.querySelector('#implementPanel'), rows, { key: ([key]) => key, html: ([, html]) => html, busy });
}

const whenOf = ({ implement }, scope, i) => (scope === 'tiers' ? implement?.tiers?.rules : implement?.helpers)?.[i]?.when ?? [];

function whenText(when) {
  const words = ({ kind, op, value, word }) => `${t(CONDITION_KINDS[kind])} ${kind === 'mark' ? word : `${CONDITION_OPS[op]} ${value}`}`;
  return when.map((group) => group.map(words).join(` ${t('impl.and')} `)).join(` ${t('impl.or')} `);
}

export function fillImplement(box, node) {
  for (const el of box.querySelectorAll('[data-when]')) el.setAttribute('aria-label', whenText(whenOf(node, ...el.dataset.when.split('.'))));
  const error = box.querySelector('#tierError');
  if (!error) return;
  const { tierDraft } = state.editor;
  const why = tierDraft === null ? '' : parseTierOrder(tierDraft, node.implement.tiers).why ?? '';
  setText(error, why);
  box.querySelector(`[${EDIT}="tierOrder"]`).setAttribute('aria-invalid', String(why !== ''));
}

// What the control with this data-implement-edit shows
export function implementValue(node, field) {
  const [action, index, ...rest] = field.split('.');
  const { tiers, taskReview, helpers, askable, loop } = node.implement ?? {};
  switch (action) {
    case 'tiers': return !!tiers;
    case 'tierOrder': return state.editor.tierDraft ?? tiers?.order.join(', ') ?? '';
    case 'ruleTier': return tiers?.rules[index]?.tier ?? '';
    case 'rest': return tiers?.rest ?? '';
    case 'condition': {
      const [row, g, c, part] = rest;
      return String(whenOf(node, index, row)[g]?.[c]?.[part] ?? '');
    }
    case 'fixTo': return String(taskReview?.fixRounds?.[index]?.upTo ?? '');
    case 'fixBy': {
      const by = taskReview?.fixRounds?.[index]?.by;
      return Array.isArray(by) ? 'direct' : by ?? '';
    }
    case 'helpTask': return helpers?.[index]?.task ?? '';
    case 'askName': return askable?.[index]?.name ?? '';
    case 'askAbout': return askable?.[index]?.about ?? '';
    case 'goalMode': return loop && 'text' in loop.goal ? 'direct' : 'artifact';
    case 'goalText': return loop?.goal.text ?? '';
    case 'commandCheck': return !!loop?.command;
    case 'judgeCheck': return !!loop?.judge;
    default: return '';
  }
}

export function shownCommand(node, commands) {
  const command = node.implement?.loop?.command;
  return isCommandListed(command, loopCommandChoices(commands)) ? command : '';
}

// The models of a field in here: see listOf() in edit-form.js.
export function implementList(node, field) {
  const { tiers, taskReview, fixAll, helpers, askable, loop } = node.implement ?? {};
  const TIER = 'implement.tiers.roles.';
  // A tier can have any name, also "constructor".
  if (field.startsWith(TIER)) return tiers && { list: Object.hasOwn(tiers.roles ?? {}, field.slice(TIER.length)) ? tiers.roles[field.slice(TIER.length)] : [], writes: true };
  const [, path, index] = /^implement\.([\w.]+)(?:\[(\d+)\](?:\.roles)?)?$/.exec(field) ?? [];
  const found = {
    fixAll: () => [fixAll ?? [], true],
    'taskReview.reviewers': () => [taskReview?.reviewers[index], false],
    'taskReview.fixRounds': () => [taskReview?.fixRounds?.[index]?.by, true],
    'taskReview.recheck': () => [taskReview?.recheck ?? [], false],
    helpers: () => [helpers?.[index]?.roles, false],
    askable: () => [askable?.[index]?.roles, false],
    'loop.judge': () => [loop?.judge, false],
  }[path]?.();
  return Array.isArray(found?.[0]) ? { list: found[0], writes: found[1] } : undefined;
}

// Ranges that a lower count has taken away come back with a higher one, as long as the focus stays in the box.
export function applyMaxFixes(node, value) {
  const { fixesBefore } = state.editor;
  return applyFormValue(fixesBefore ? setImplementSetting(node, 'taskReview', fixesBefore) : node, MAX_FIXES, value);
}

// Where the focus goes on after a press: with the rule that was moved, else to the same button of what stands there now, the one before
// it, or the button that adds.
function followersOf(field) {
  const [action, index, ...rest] = field.split('.');
  const i = Number(index);
  if (action === 'ruleUp') return [`ruleUp.${i - 1}`, `ruleDown.${i - 1}`];
  if (action === 'ruleDown') return [`ruleDown.${i + 1}`, `ruleUp.${i + 1}`];
  if (action === 'condition' && rest[3] === 'remove') {
    const [row, g, c] = rest.map(Number);
    const at = `condition.${index}.${row}`;
    return [field, `${at}.${g}.${c - 1}.remove`, `${at}.0.0.group`, index === 'tiers' ? 'ruleAdd' : 'helpAdd'];
  }
  const [, what, does] = /^(\w+)(Add|Remove)$/.exec(action) ?? [];
  if (does === 'Remove') return [field, `${what}Remove.${i - 1}`, `${what}Add`];
  if (does === 'Add') return [field, ...Array.from({ length: MAX_ROWS }, (_, n) => `${what}Remove.${MAX_ROWS - 1 - n}`)];
  return [field];
}

// change(edit) takes a node and gives the changed one; redraw() draws the rows after it. changeOnLeave(edit) is for a change that comes
// while the focus is on its way to another control: the rows wait until it is there.
export function wireImplement(root, { nodeOf, change, changeOnLeave, redraw }) {
  const { editor } = state;
  const control = (field) => root.querySelector(`[${EDIT}="${field}"]`);
  const edit = (field, value) => change((node) => applyImplementEdit(node, field, value, state.routineMeta.value?.commands));

  function takeTiers(by) {
    const { tierDraft } = editor;
    const tiers = nodeOf()?.implement?.tiers;
    if (tierDraft === null || (tiers && !parseTierOrder(tierDraft, tiers).ok)) return;
    editor.tierDraft = null;
    if (tiers) by((node) => applyImplementEdit(node, 'tierOrder', tierDraft));
  }

  function choose(field, value) {
    edit(field, value);
    // The rule that kept the names of the tiers from being taken may be gone.
    takeTiers(change);
    redraw();
  }

  function press(field) {
    // The lists of those after it move up or down by one.
    if (/remove|fixAdd/i.test(field)) for (const name of editor.picking) if (/^implement\..*\[/.test(name)) editor.picking.delete(name);
    choose(field);
    followersOf(field).map(control).find((button) => button && !button.disabled)?.focus({ preventScroll: true });
  }

  function showTab(name) {
    editor.tab = name;
    redraw();
    root.querySelector('[data-implement-tab][aria-selected="true"]').focus({ preventScroll: true });
  }

  root.addEventListener('click', ({ target }) => {
    const { implementEdit, implementTab } = target.closest('button')?.dataset ?? {};
    if (implementTab) showTab(implementTab);
    else if (implementEdit) press(implementEdit);
  });
  root.addEventListener('keydown', (event) => {
    if (!event.target.closest('[data-implement-tab]')) return;
    const name = tabByKey(event, implementTabs(nodeOf()), shownTab(nodeOf()));
    if (name) showTab(name);
  });
  root.addEventListener('input', ({ target }) => {
    const { implementEdit: field } = target.dataset;
    if (!field || target.matches('select, [type="checkbox"]')) return;
    if (field === 'tierOrder') {
      editor.tierDraft = target.value;
      refresh('stepForm');
      return;
    }
    edit(field, target.value);
    // The range after it begins later, and the last one sets how many fixes there are.
    if (field.startsWith('fixTo.')) redraw();
  });
  root.addEventListener('change', ({ target }) => {
    const { implementEdit: field } = target.dataset;
    if (!field) return;
    if (target.type === 'checkbox') choose(field, target.checked);
    else if (target.matches('select')) choose(field, target.value);
    else if (field === 'tierOrder') takeTiers(changeOnLeave);
    else if (target.type === 'number') target.value = implementValue(nodeOf(), field);
  });
  root.addEventListener('focusin', ({ target }) => {
    editor.fixesBefore = target.dataset.field === MAX_FIXES ? nodeOf().implement.taskReview : null;
  });
  root.addEventListener('focusout', () => { editor.fixesBefore = null; });
}
