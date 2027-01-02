import { t } from './i18n.js';
import { documentsHtml, shortHtml, testLines } from './run-job.js';
import { dotted } from './run-view.js';
import { state } from './state.js';
import { esc } from './text.js';

// Of the stages, and of what is left to do where the AI gave it no name
const NAMES = {
  merge: 'finish.merge', test: 'push.tests', push: 'finish.push', deploy: 'finish.deploy', restart: 'finish.restart', other: 'finish.other',
};

/** The same rule as finishTitleText in src/flow/finish.ts, with the words of HUB_TEXT in src/shared/hub-text.ts */
export function finishTitle({ push, pushed, total, unapproved, left }) {
  const reached = t(`finish.${push}`, { pushed, total });
  const said = unapproved ? `${reached} · ${t('finish.unapproved')}` : reached;
  const names = new Set(left.map((one) => (typeof one === 'string' ? one : t(NAMES[one.kind]))));
  return names.size === 0 ? said : `${said} · ${t('finish.left', { what: [...names].join(', ') })}`;
}

// What is unfolded at the end of a run is kept in state.pushOpen, beside that of its approvals.
export const finishKey = (runId) => `${runId} finish`;

const nameOf = (run, { repoId }, text) => (run.repos && repoId ? `${repoId}: ${text}` : text);

const TONES = { done: 'done', failed: 'fail', todo: 'wait' };
const PUSH_STATES = { failed: 'finish.partly', skipped: 'step.skipped', unknown: 'push.status.unread', none: 'finish.nothing', unapproved: 'finish.unapproved' };

// Where the run has nothing to push, commits without an approval are all there is to tell, as in pushState in src/flow/job-result.ts.
function pushedHtml(run, state, { repoId, status, target, commit, unapproved = 0 }) {
  const isPlain = (state === 'done' && status === 'pushed') || (unapproved > 0 && status === 'none');
  const told = [!isPlain && t(`push.status.${status}`), unapproved > 0 && t('push.unapproved', { n: unapproved })].filter(Boolean).join(', ');
  return [esc([run.repos && repoId, told, (status !== 'none' || unapproved > 0) && target].filter(Boolean).join(' ')), commit && shortHtml(commit)].filter(Boolean).join(' ');
}

// The lines below the name of each stage
const STAGES = {
  merge: (run, { state, conflicts }) => [esc(t(state === 'none' ? 'push.nothingMerged' : conflicts > 0 ? 'push.solved' : 'push.noConflict', { n: conflicts }))],
  test: (run, { passed, failed, notRun }) => {
    const counts = dotted([passed > 0 && t('push.passed', { n: passed }), failed > 0 && t('push.failed', { n: failed }), notRun > 0 && t('finish.notRun', { n: notRun })]);
    return [esc(t('finish.byAi', { text: counts || t('push.noTests') }))];
  },
  push: (run, { state, repos }) => [state !== 'done' && esc(t(PUSH_STATES[state])), ...(state === 'none' ? [] : repos.map((repo) => pushedHtml(run, state, repo)))].filter(Boolean),
};

function stageHtml(run, stage) {
  const { kind, state, label } = stage;
  const own = state === 'todo' ? [esc(t('finish.yours'))] : state === 'skipped' && kind !== 'push' ? [esc(t('step.skipped'))] : STAGES[kind](run, stage);
  return `<li class="${TONES[state] ?? 'todo'}"><b>${esc(label || t(NAMES[kind]))}</b>${own.map((line) => `<span>${line}</span>`).join('')}</li>`;
}

// Never folded, as on the card of the approval
function openTestsHtml(run, stages) {
  const { failed, unknown } = testLines(run, { tests: stages.find(({ kind }) => kind === 'test').open, unchecked: [] }, 'finish.notRun');
  const rows = [...failed, ...unknown];
  return rows.length ? `<div class="finish-open">${rows.map((row) => `<div>${row}</div>`).join('')}</div>` : '';
}

const itemHtml = (name, more) => `<li><b>${esc(name)}</b>${more.trim() ? `<p class="muted lines">${esc(more)}</p>` : ''}</li>`;

// The items stay in sight: only how to check them is folded.
function checksHtml(run, { items }, isOpen) {
  const button = items.some(({ how }) => how.trim())
    ? ` <button class="txt" type="button" data-show="how" aria-expanded="${isOpen}">${esc(t(isOpen ? 'finish.hideHow' : 'finish.showHow'))}</button>` : '';
  const rows = items.map((one) => `<li>${esc(nameOf(run, one, one.item))}${isOpen && one.how.trim() ? `<p class="muted lines">${esc(t('push.how', { how: one.how }))}</p>` : ''}</li>`);
  return `<li><b>${esc(t('finish.checks', { n: items.length }))}</b>${button}<ul>${rows.join('')}</ul></li>`;
}

const LEFT = {
  todo: (run, one) => itemHtml(nameOf(run, one, one.label || t(NAMES[one.todo])), one.detail),
  noticed: (run, one) => itemHtml(t('finish.noticed', { title: nameOf(run, one, one.title) }), one.impact),
  kept: (run, one) => itemHtml(t('finish.kept', { title: nameOf(run, one, one.title) }), one.impact),
  check: checksHtml,
};

function docsHtml(documents) {
  if (documents.length === 0) return '';
  const copied = documents.filter(({ artifactId }) => artifactId !== undefined);
  const others = documents.filter(({ artifactId }) => artifactId === undefined);
  const buttons = copied.map(({ title, path, artifactId }) =>
    `<button class="btn" type="button" data-doc="${esc(artifactId)}">${esc(copied.length === 1 ? t('finish.openDoc') : title.trim() || path)}</button>`);
  return `<div class="finish-docs">${buttons.join('')}${others.length ? `<p class="muted">${documentsHtml(others)}</p>` : ''}</div>`;
}

/** What stands below the title of a run that has finished with a push step. finish: the FinishSummary of the hub */
export function finishHtml(run, { stages, left, documents }) {
  const isOpen = state.pushOpen[finishKey(run.id)]?.how === true;
  const items = left.map((one) => LEFT[one.kind](run, one, isOpen));
  return `<section><h3>${esc(t('finish.stages'))}</h3><ol class="stages">${stages.map((stage) => stageHtml(run, stage)).join('')}</ol>${openTestsHtml(run, stages)}</section>`
    + `<section><h3>${esc(t('finish.todo'))}</h3>${items.length ? `<ul class="finish-left">${items.join('')}</ul>` : `<p class="muted">${esc(t('finish.nothingTold'))}</p>`}</section>`
    + docsHtml(documents);
}
