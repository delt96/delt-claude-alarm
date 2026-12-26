import { limitWaitView, resetText } from './flow-limits.js';
import { rulingValue, waitLists } from './flow-rules.js';
import { t } from './i18n.js';
import { needMeta } from './routine-meta.js';
import { wordsOf } from './request.js';
import { dotted } from './run-view.js';
import { state } from './state.js';
import { esc } from './text.js';

// Same as the key of a FlowWait in src/flow/card.ts. Checking a limit again makes a new visit but not a new wait.
export function waitKey(runId, { nodeId, taskId, pause }) {
  const { kind, since, visit } = pause;
  return `${runId} ${kind === 'limit_wait' && since !== undefined ? `limit:${nodeId}:${taskId ?? ''}:${since}` : visit}`;
}

export function whyNoModels({ value, error }) {
  if (error) return [wordsOf(error)];
  return Object.entries(value?.models ?? {}).filter(([ai, book]) => book.error && !value.disabledAis.includes(ai)).map(([, book]) => book.error);
}

// A pick is kept by the list of models it replaces: another list can be blocked when the same wait goes on.
export function limitOf(run, stop) {
  needMeta();
  const { step, taskId, pause } = stop;
  const meta = state.routineMeta;
  const picks = state.limitPicks[waitKey(run.id, stop)] ?? {};
  const keys = waitLists(run, step.nodeId, pause)?.map(({ roles }) => JSON.stringify(roles)) ?? [];
  const now = Date.now();
  const view = limitWaitView(run, step, pause, {
    taskId, meta: { ...meta.value, pauseAt: state.pauseAt ?? meta.value?.pauseAt }, limits: state.usageLimits,
    writesAllowed: meta.value?.allowFullAccess, picks: keys.map((key) => picks[key]), now,
  });
  return {
    ...view, lists: view.lists?.map((list, i) => ({ ...list, key: keys[i] })), reason: pause.reason, basis: pause.threshold,
    resets: pause.resetsAt ? resetText(pause.resetsAt, now) : '', failures: whyNoModels(meta),
  };
}

const mutedHtml = (text) => `<p class="muted lines">${esc(text)}</p>`;

function optionHtml({ role, text, disabled }) {
  return `<option value="${esc(JSON.stringify(role))}"${disabled ? ' disabled' : ''}>${esc(text)}</option>`;
}

export const optionsHtml = ({ label, options }) => `<optgroup label="${esc(label)}">${options.map(optionHtml).join('')}</optgroup>`;

function pickHtml({ label, groups, whys, key }, at) {
  return `<div class="pick">${label ? `<span>${esc(label)}</span>` : ''}<select data-list="${at}" data-roles="${esc(key)}" aria-label="${esc(dotted([t('limit.other'), label]))}">`
    + `<option value="">${esc(t('limit.pick'))}</option>${groups.map(optionsHtml).join('')}</select>${whys.map((why) => `<span>${esc(why)}</span>`).join('')}</div>`;
}

const choiceHtml = (title, notes, button, picks = '') =>
  `<div class="opt"><div><b>${esc(title)}</b>${notes.filter(Boolean).map((note) => `<span>${esc(note)}</span>`).join('')}</div>${picks}${button}</div>`;

// What was picked is not in here: fillPicks() writes it into the card that is there. button(action, look) makes one that answers.
export function limitHtml({ reason, basis, resets, threshold, auto, lists, ignore, skip, failures }, button) {
  const act = (id, label, title, look = '', blocked = null) => button({ id, label, blocked, via: id === 'skip' ? 'resolve' : '', name: `${title}: ${label}` }, look);
  const other = t('limit.other');
  const past = t('limit.past');
  const without = t('limit.skip');
  return `<div><p class="lines">${esc(reason)}</p>`
    + mutedHtml(dotted([t('limit.basis', { text: basis }), resets && t('limit.resets', { time: resets })]))
    + `${threshold ? mutedHtml(threshold) : ''}</div>`
    + (auto ? `<div><label class="check"><input type="checkbox" data-act="auto"${auto.on ? ' checked' : ''}> ${esc(auto.text)}</label>${auto.why ? mutedHtml(auto.why) : ''}</div>` : mutedHtml(t('limit.noReset')))
    + `<div><p class="muted">${esc(t('limit.now'))}</p><div class="opts">`
    + (lists ? choiceHtml(other, [t('limit.otherNote'), ...failures.map((why) => t('limit.modelsFailed', { reason: why }))],
      act('use', t('act.proceed'), other, 'go'), `<div class="picks">${lists.map(pickHtml).join('')}</div>`)
      + choiceHtml(past, [ignore], act('ignore', t('act.proceed'), past)) : `<div class="opt">${mutedHtml(t('limit.old'))}</div>`)
    + (skip ? choiceHtml(without, [skip.text, skip.blocked && t('dock.cannot', { action: t('act.skip'), reason: skip.blocked })],
      act('skip', t('act.skip'), without, '', skip.blocked)) : '')
    + '</div></div>';
}

export function fillPicks(card, { lists }) {
  for (const select of card.querySelectorAll('select')) {
    const value = lists?.find(({ key }) => key === select.dataset.roles)?.value ?? '';
    if (select !== document.activeElement && select.value !== value) select.value = value;
  }
}

// The lists as they were drawn, like the visit on the button beside them.
export const picksOf = (card) => [...card.querySelectorAll('select')].filter(({ value }) => value)
  .map(({ value, dataset }) => ({ list: Number(dataset.list), role: JSON.parse(value) }));

export function findingHtml({ severity, title, detail, file }) {
  return `<b class="sev ${esc(severity)}">${esc(t(`sev.${severity}`))}</b> <b>${esc(title)}</b>${file ? ` <code>${esc(file)}</code>` : ''}${detail ? `<p class="muted lines">${esc(detail)}</p>` : ''}`;
}

export function rulingsHtml({ summary, findings, rulings }) {
  const rows = findings.map((finding) => {
    const { reason, dupOf } = rulings.find(({ id }) => id === finding.id) ?? {};
    const title = `${finding.id} ${finding.title}`;
    const buttons = ['fix', 'keep'].map((action) => `<button class="btn" type="button" data-rule="${action}" aria-pressed="false">${esc(t(`rule.${action}`))}</button>`);
    return `<li><div>${findingHtml({ ...finding, title })}${reason ? `<p class="lines">${esc(t('rule.why', { reason }))}</p>` : ''}${dupOf ? `<p>${esc(t('rule.same', { id: dupOf }))}</p>` : ''}</div>`
      + `<div class="rule" role="group" aria-label="${esc(title)}" data-finding="${esc(finding.id)}">${buttons.join('')}</div></li>`;
  });
  return `${summary ? `<p class="lines">${esc(summary)}</p>` : ''}<ul class="rulings">${rows.join('')}</ul>`;
}

// Writes the picked buttons into the card that is there.
export function fillRulings(card, pause, picks) {
  for (const row of card.querySelectorAll('[data-finding]')) {
    const value = rulingValue(pause, picks, row.dataset.finding);
    for (const button of row.children) button.setAttribute('aria-pressed', String(button.dataset.rule === value));
  }
}
