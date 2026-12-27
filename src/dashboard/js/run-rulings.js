import { mainPathOf, stepLabel } from './flow-model.js';
import { rulingValue } from './flow-rules.js';
import { t } from './i18n.js';
import { findingHtml } from './run-limits.js';
import { dotted } from './run-view.js';
import { esc } from './text.js';

const rulingOf = (rulings, id) => rulings.find((ruling) => ruling.id === id) ?? {};

// Same rules as isRepeat and isUnjudged in src/flow/kept.ts.
function isRepeat(rulings, id) {
  const { dupOf } = rulingOf(rulings, id);
  const head = rulingOf(rulings, dupOf ?? id);
  return head.sameAs !== undefined && head.changed === undefined;
}

export function splitRulings({ findings, rulings }) {
  const repeats = findings.filter(({ id }) => isRepeat(rulings, id));
  const unjudged = rulings.length > 0 && rulings.every(({ action, reason }) => action === 'ask' && !reason?.trim());
  return { fresh: findings.filter((finding) => !repeats.includes(finding)), repeats, unjudged };
}

export function roundsText(rounds) {
  const spans = [];
  for (const round of [...new Set(rounds)].sort((a, b) => a - b)) {
    const last = spans.at(-1);
    if (last && round === last[1] + 1) last[1] = round;
    else spans.push([round, round]);
  }
  return spans.map(([from, to]) => (from === to ? `${from}` : `${from}~${to}`)).join(', ');
}

const KEPT_BY = {
  사람: ['rule.keptByYou', 'rule.keptByYouBefore'],
  지휘자: ['rule.keptByConductor', 'rule.keptByConductorBefore'],
  검토자: ['rule.keptByReviewer', 'rule.keptByReviewerBefore'],
};

export function keptByText({ by, at, rounds }) {
  const n = at ?? rounds?.[0];
  const [told, untold] = KEPT_BY[by];
  return n === undefined ? t(untold) : t(told, { n });
}

// Same numbering as numberRuled in src/flow/kept.ts: an older entry gets its K number only when rulings are saved.
function keptEntries(step, taskId) {
  let seq = step.keptSeq ?? 0;
  const list = (taskId === undefined ? step.ruled : step.taskRuled?.[taskId]) ?? [];
  return new Map(list.filter(({ action }) => action === 'keep').map((entry) => [entry.id ?? `K${++seq}`, entry]));
}

// Same rule as roundOf in src/flow/kept.ts.
function roundOf(run, nodeId, taskId) {
  if (taskId !== undefined) return (run.steps[nodeId]?.taskRework?.[taskId]?.count ?? 0) + 1;
  return run.artifacts.filter((a) => a.active && a.kind !== 'prior' && a.nodeId === nodeId).at(-1)?.version ?? 1;
}

// An entry from before rounds were recorded tells none: the round that is here would read as the first.
function keptText(entry, round) {
  if (!entry) return '';
  const rounds = entry.rounds?.length && (round === undefined ? entry.rounds : [...entry.rounds, round]);
  return dotted([
    keptByText(entry),
    rounds && (new Set(rounds).size === 1 ? t('rule.seenInOne', { rounds: roundsText(rounds) }) : t('rule.seenIn', { rounds: roundsText(rounds) })),
    entry.reason && t('rule.reason', { text: entry.reason }),
  ]);
}

const titleOf = ({ id, title }) => `${id} ${title}`;

function buttonsHtml(finding, more = '') {
  const buttons = ['fix', 'keep'].map((action) => `<button class="btn" type="button" data-rule="${action}" aria-pressed="false">${esc(t(`rule.${action}`))}</button>`);
  return `<div class="rule" role="group" aria-label="${esc(titleOf(finding))}" data-finding="${esc(finding.id)}"${more}>${buttons.join('')}</div>`;
}

function whyHtml({ action, reason }) {
  if (!reason) return '';
  return action === 'ask' ? `<p class="lines"><span class="q">${esc(t('rule.ask'))}</span> ${esc(reason)}</p>` : `<p class="lines">${esc(t('rule.why', { reason }))}</p>`;
}

// The Korean particle follows how the last digit is read, as in src/hub/ruling-message.ts.
const sameAsText = (id) => (/[013678]$/.test(id) ? t('rule.sameGwa', { id }) : t('rule.same', { id }));

function freshHtml(finding, rulings) {
  const ruling = rulingOf(rulings, finding.id);
  return `<li><div>${findingHtml({ ...finding, title: titleOf(finding) })}`
    + (ruling.changed ? `<p class="lines">${esc(t('rule.changed', { text: ruling.changed }))}</p>` : '')
    + `${whyHtml(ruling)}${ruling.dupOf ? `<p>${esc(sameAsText(ruling.dupOf))}</p>` : ''}</div>${buttonsHtml(finding)}</li>`;
}

// Its two buttons are there from the start, hidden until the one to change it is pressed.
function repeatHtml(finding, rulings, entries, round) {
  const { dupOf, sameAs } = rulingOf(rulings, finding.id);
  const about = dupOf ? sameAsText(dupOf) : keptText(entries.get(sameAs), round);
  const change = t('rule.toFix');
  return `<li><div>${findingHtml({ severity: finding.severity, title: titleOf(finding) })}${about ? `<p class="muted lines">${esc(about)}</p>` : ''}</div>`
    + `<button class="txt" type="button" data-rule="fix" data-change="${esc(finding.id)}" aria-label="${esc(`${titleOf(finding)}: ${change}`)}">${esc(change)}</button>`
    + `${buttonsHtml(finding, ' hidden')}</li>`;
}

export function rulingsHtml(run, { step, nodeId, taskId, pause }) {
  const { fresh, repeats } = splitRulings(pause);
  const task = taskId ?? pause.taskId;
  const entries = keptEntries(step, task);
  const round = roundOf(run, nodeId, task);
  const { summary, rulings } = pause;
  const fold = repeats.length === 0 ? '' : `<details class="repeats"><summary><b>${esc(t('rule.repeats', { n: repeats.length }))}</b> <span class="muted">${esc(t('rule.repeatsNote'))}</span></summary>`
    + `<ul>${repeats.map((finding) => repeatHtml(finding, rulings, entries, round)).join('')}</ul></details>`;
  return (summary ? `<p class="lines">${esc(summary)}</p>` : '')
    + (fresh.length ? `<ul class="rulings">${fresh.map((finding) => freshHtml(finding, rulings)).join('')}</ul>` : '')
    + fold;
}

// Same order as keptGroups in src/flow/kept.ts.
export function keptGroupsOf(run) {
  const path = mainPathOf(run.definition);
  return (path.length > 0 ? path : run.definition.nodes.map(({ id }) => id)).flatMap((nodeId) => {
    const step = run.steps[nodeId];
    if (!step) return [];
    const tasks = Object.keys(step.taskRuled ?? {}).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return [undefined, ...tasks].flatMap((taskId) => {
      const list = (taskId === undefined ? step.ruled : step.taskRuled[taskId]) ?? [];
      const items = list.filter(({ action }) => action === 'keep');
      return items.length ? [{ nodeId, ...(taskId !== undefined && { taskId }), items }] : [];
    });
  });
}

function letBeHtml(entry) {
  const { severity, title, file } = entry.finding;
  return `<li><b>[${esc(t(`sev.${severity}`))}] ${esc(title)}</b>${file ? ` <code>${esc(file)}</code>` : ''}<br><span class="muted">${esc(keptText(entry))}</span></li>`;
}

export function keptListHtml(run) {
  const groups = keptGroupsOf(run).map(({ nodeId, taskId, items }) => {
    const step = stepLabel(run, nodeId);
    const head = taskId === undefined ? step : t('log.ofTask', { step, task: taskId });
    return `<h3>${esc(head)}</h3><ul>${items.map(letBeHtml).join('')}</ul>`;
  });
  return `<div class="md"><h2>${esc(t('reader.kept'))}</h2>${groups.join('')}</div>`;
}

// Writes the picked buttons and whether the list is unfolded into the card that is there.
export function fillRulings(card, pause, picks, isOpen) {
  for (const row of card.querySelectorAll('[data-finding]')) {
    const id = row.dataset.finding;
    const change = row.previousElementSibling;
    if (change.matches('[data-change]')) {
      change.hidden = Object.hasOwn(picks ?? {}, id);
      row.hidden = !change.hidden;
    }
    const value = rulingValue(pause, picks, id);
    for (const button of row.children) button.setAttribute('aria-pressed', String(button.dataset.rule === value));
  }
  const fold = card.querySelector('details.repeats');
  if (fold) fold.open = isOpen === true;
}
