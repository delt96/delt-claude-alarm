import { $, keyed, setText } from './dom.js';
import {
  hasLeftovers, mainPathOf, nodeOf, onlyRootLeft, openAttempts, repoIdsOf, repoLabel, repoStateText, roleText, runsSideBySide, stepLabel,
} from './flow-model.js';
import { pauseActions, runActions } from './flow-rules.js';
import { conductorRows, kindName, outcomeName, roleKindName, runHistory, settingsRows, stepStatusText, terminationText } from './flow-text.js';
import { formatClock, formatDate, formatDuration, formatTokens, isSameDay } from './format.js';
import { t } from './i18n.js';
import { guardClicks, lock, restClicks } from './presses.js';
import { closeReader, openReader } from './reader.js';
import { refresh } from './render.js';
import { cancelRun, cleanUp, decide, isAnswering } from './run-answers.js';
import { cancelKey, drawArmed, isConfirmed } from './run-dock.js';
import { dotted, readingItems, toneHtml, workTableHtml } from './run-view.js';
import { contextOf, doingOf, readRunAgain, reposTitleHtml, routineName, runResult, selectRun } from './runs.js';
import { state } from './state.js';
import { stripHtml } from './strip.js';
import { esc } from './text.js';
import { waitingOfRun } from './waiting.js';

const RESULT_FILLS = { 'run.done': 'done', 'run.cancelled': 'todo', 'run.aborted': 'fail' };
// As unreadableRun in src/flow/run-store.ts writes it
const UNREAD = /^실행 파일을 읽지 못함: (.+\.json)$/;

const shownPage = () => state.reader.pages.at(-1);
const startText = (at) => [formatDate(at), formatClock(at)].join(' ');
const orDash = (text) => esc(text || '–');

export const runTitle = (runId) => state.runs[runId]?.title ?? runId;

function stateOf(card) {
  const wait = waitingOfRun(card);
  if (wait) return ['wait', wait.text];
  if (card.finishedAt === undefined) return ['run', doingOf(card)];
  const result = runResult(card);
  return [RESULT_FILLS[result], t(result)];
}

function pastRowHtml(card) {
  const [fill, text] = stateOf(card);
  const took = card.finishedAt === undefined ? '' : formatDuration(card.finishedAt - card.createdAt);
  return `<tr data-run="${esc(card.id)}"><td class="past-title"><button type="button" data-of="${esc(card.id)}">${esc(card.title)}</button></td><td class="muted">${esc(routineName(card))}</td><td class="muted past-repo"${reposTitleHtml(card)}>${esc(repoLabel(card))}</td>`
    + `<td class="past-state"><span class="tag ${fill}">${esc(text)}</span></td><td class="r num muted">${esc(startText(card.createdAt))}</td><td class="r num">${orDash(took)}</td></tr>`;
}

function pastTableHtml() {
  const head = [['request'], ['routine'], ['repo'], ['result'], ['started', 'r'], ['took', 'r']]
    .map(([name, side = '']) => `<th class="${side}">${esc(t(`past.${name}`))}</th>`).join('');
  return `<table class="runs"><thead><tr>${head}</tr></thead><tbody id="pastRows"></tbody></table>`;
}

export function drawPast(body, page) {
  const cards = Object.values(state.runs).sort((a, b) => b.createdAt - a.createdAt);
  const select = $('#pastRepo');
  keyed(select, ['', ...[...new Set(cards.flatMap(repoIdsOf))].sort()], {
    key: (repo) => repo, html: (repo) => `<option value="${esc(repo)}">${esc(repo || t('past.allRepos'))}</option>`,
  });
  const repo = page.repo ?? '';
  if (select.value !== repo) select.value = repo;

  const files = state.runProblems.map((problem) => UNREAD.exec(problem)?.[1] ?? problem).join(', ');
  keyed(body, [
    files && ['unread', () => `<p class="past-unread">${esc(t('past.unread', { files }))}</p>`],
    cards.length ? ['table', pastTableHtml] : ['empty', () => `<p class="muted past-empty">${esc(t('past.empty'))}</p>`],
  ].filter(Boolean), { key: ([key]) => key, html: ([, html]) => html() });
  if (cards.length) keyed($('#pastRows'), cards.filter((card) => !repo || repoIdsOf(card).includes(repo)), { key: ({ id }) => id, html: pastRowHtml });
}

const sectionHtml = (name, body, about = '') => `<section${about}><h2>${esc(name)}</h2>${body}</section>`;
const pairsHtml = (rows) => `<dl class="kv">${rows.map(([name, value, look = '']) => `<dt>${esc(name)}</dt><dd class="${look}">${esc(value)}</dd>`).join('')}</dl>`;

// Several entries can have the same time. One that comes later must not give the others new keys, or what is open there would close.
function withKeys(rows) {
  const seen = new Map();
  return rows.map((row) => {
    const no = seen.get(row.at) ?? 0;
    seen.set(row.at, no + 1);
    return [`${row.at}:${no}`, row];
  });
}

function callHtml(call, kind) {
  const { no, ai, taskId, lane, role, outcome, startedAt, endedAt, tokens } = call;
  const what = [taskId ?? lane, role ? roleKindName(role) : kindName(kind)].filter(Boolean).join(' ');
  const told = dotted([outcome ? outcomeName(outcome) : t('log.running'), terminationText(call)]);
  return `<tr><td class="n num">${esc(no)}</td><td>${esc(what)}</td> <td class="n">${orDash(ai && roleText(call))}</td> <td>${toneHtml(['failed', 'timedOut'].includes(outcome) ? 'bad' : '', told)}</td> <td class="n num">${orDash(endedAt && formatDuration(endedAt - startedAt))}</td> <td class="n num r" data-context></td> <td class="n num r">${orDash(formatTokens(tokens?.output))}</td></tr>`;
}

function callsHtml({ attempts }, { kind }) {
  if (!attempts.length) return sectionHtml(t('detail.calls'), `<p class="muted">${esc(t('detail.noCalls'))}</p>`);
  const head = ['detail.call', 'detail.role', 'detail.model', 'detail.outcome', 'past.took']
    .map((name) => `<th>${esc(t(name))}</th>`).join('') + ['detail.context', 'detail.output'].map((name) => `<th class="r">${esc(t(name))}</th>`).join('');
  return sectionHtml(t('detail.calls'), `<div class="calls"><table class="tasks"><thead><tr>${head}</tr></thead><tbody>${attempts.map((call) => callHtml(call, kind)).join('')}</tbody></table></div>`);
}

// Set apart from the table: drawn anew every few seconds, one that was scrolled sideways would jump back.
function drawContexts(run, nodeId) {
  const { attempts } = run.steps[nodeId];
  $('#detailStep').querySelectorAll('[data-context]').forEach((cell, at) => setText(cell, formatTokens(contextOf(run.id, attempts[at])) || '–'));
}

function leftHtml(calls) {
  const rows = calls.map(({ no, kind, handles, error }) => {
    const about = dotted([
      t('block.taskCall', { n: no }), kind === 'leftover' && t('detail.leftover'), kind === 'abandoned' && t('log.released'),
      handles.join(', ') || t('detail.noHandle'),
    ]);
    return `<li>${esc(about)}${error ? `<p class="muted">${esc(error)}</p>` : ''}</li>`;
  });
  return sectionHtml(t(calls.every(({ kind }) => kind === 'abandoned') ? 'detail.released' : 'detail.left'), `<ul class="left">${rows.join('')}</ul>`);
}

function entryHtml({ at, text, detail, active = true, artifactId }) {
  const read = artifactId === undefined ? '' : ` <button class="txt" type="button" data-doc="${esc(artifactId)}">${esc(t('dock.read'))}</button>`;
  const about = `<time class="num" title="${esc(startText(at))}">${esc(formatClock(at))}</time> <span>${esc(text)}${read}</span>`;
  return `<li${active ? '' : ' class="muted"'}>${detail ? `<details><summary>${about}</summary><p>${esc(detail)}</p></details>` : about}</li>`;
}

// The actions of the whole run. A stopped run releases its calls through the stop, a finished one by itself.
function actionsOf(run) {
  const own = runActions(run);
  const find = (actions, id) => actions.find((action) => action.id === id);
  return {
    cleanup: find(own, 'cleanup'),
    release: find(own, 'release') ?? find(Object.values(run.steps).flatMap((step) => pauseActions(step, run)), 'release'),
  };
}

const releaseKey = (run, { visit }) => `${run.id} ${visit}`;

function releaseHtml({ confirm, reasons, nodeId, visit }) {
  return `<div class="release"><p>${esc(confirm)}</p><ul class="left">${reasons.map((reason) => `<li>${esc(reason)}</li>`).join('')}</ul>`
    + `<div class="acts"><button class="btn bad" type="button" data-act="release" data-of="${esc(nodeId)}" data-visit="${esc(visit)}">${esc(t('act.release'))}</button><button class="btn bare" type="button" data-act="keep">${esc(t('common.cancel'))}</button></div></div>`;
}

const cleanupHtml = (blocked, about = '') => `<button class="btn" type="button" data-act="cleanup"${about}${blocked ? ' data-blocked' : ''}></button>`;

function reposHtml(run, blocked) {
  const rows = run.repos.map((repo) => `<tr><th scope="row">${esc(repo.repoId)}</th><td class="num muted">${esc(repo.branch ?? '')}</td><td>${esc(repoStateText(run, repo))}</td>`
    + `<td class="act">${repo.state === 'cleaned' ? '' : cleanupHtml(blocked, ` data-repo="${esc(repo.repoId)}"`)}</td></tr>`);
  return `<table class="folders"><tbody>${rows.join('')}</tbody></table>`;
}

// The reason says itself what the person has to do, where there is something to do. Only a path that it leaves out is added.
function keptHtml({ leftovers }) {
  if (!leftovers?.length) return '';
  const rows = leftovers.map(({ repoId, folders, reason }) => {
    const unnamed = folders.filter((folder) => !reason.includes(folder));
    return `<li><b>${esc(repoId ?? t('detail.runFolder'))}</b><p class="lines">${esc(reason)}</p>${unnamed.length ? `<p>${esc(t('detail.keptFolders', { folders: unnamed.join(', ') }))}</p>` : ''}</li>`;
  });
  return `<div class="kept"><p>${esc(t('detail.kept'))}</p><ul class="left">${rows.join('')}</ul></div>`;
}

function folderHtml(run) {
  const { cleanup, release } = actionsOf(run);
  const isThere = hasLeftovers(run);
  // One that could not start has never had a folder.
  const isCleaned = !isThere && run.finishedAt !== undefined && (run.repos !== undefined || run.baseCommit !== undefined);
  // Between the last repository and the folder around them, a clean-up that goes on has not failed.
  const isRootKept = onlyRootLeft(run) && (!isAnswering(run.id) || run.leftovers?.some(({ repoId }) => repoId === undefined));
  if (!isThere && !release && !isCleaned) return null;
  const isAsked = release && state.releasing === releaseKey(run, release);
  const blocked = cleanup ? cleanup.blocked : t('block.cleanLater');
  const buttons = [
    isThere && cleanupHtml(blocked),
    release && !isAsked && `<button class="btn" type="button" data-act="askRelease">${esc(t('act.release'))}</button>`,
  ].filter(Boolean).join('');
  return sectionHtml(t('detail.folder'), [
    isCleaned && `<p class="muted">${esc(t('detail.cleaned'))}</p>`,
    run.repos && reposHtml(run, blocked),
    isThere && `<p class="muted">${esc(t(isRootKept ? 'detail.rootLeft' : 'detail.folderNote'))}</p>`,
    keptHtml(run),
    isThere && blocked && `<p>${esc(t('dock.cannot', { action: t('act.cleanup'), reason: blocked }))}</p>`,
    buttons && `<div class="acts">${buttons}</div>`,
    isAsked && releaseHtml(release),
  ].filter(Boolean).join(''), ' id="detailFolder" tabindex="-1"');
}

function stepItems(run, nodeId) {
  const node = nodeOf(run.definition, nodeId);
  const step = run.steps[nodeId];
  const left = openAttempts(step);
  const reasons = [step.retryBlockedReason, ...Object.entries(step.tasks ?? {}).map(([id, task]) => task.retryBlockedReason && `${id}: ${task.retryBlockedReason}`)].filter(Boolean);
  const table = node.kind === 'implement' && step.startedAt !== undefined ? workTableHtml(run, nodeId) : '';
  const status = `<p class="muted">${esc(stepStatusText(step, !runsSideBySide(run, nodeId)))}</p>`;
  const items = [
    ['about', sectionHtml(stepLabel(run, nodeId), status + pairsHtml(settingsRows(run.definition, node, run)))],
    table && ['work', `<section>${table}</section>`],
    ['calls', callsHtml(step, node)],
    left.length && ['left', leftHtml(left)],
    reasons.length && ['blocked', sectionHtml(t('detail.blocked'), `<p class="lines">${esc(reasons.join('\n'))}</p>`)],
    conductorRows(run, nodeId).length && ['conductor', sectionHtml(t('detail.conductor'), '<ul class="hist" id="detailConductor"></ul>')],
  ].filter(Boolean).map(([key, html]) => [`${nodeId}:${key}`, html]);
  const folder = folderHtml(run);
  return folder ? [...items, ['folder', folder]] : items;
}

function historyItems(run) {
  let before = run.createdAt;
  return withKeys(runHistory(run)).flatMap(([key, row]) => {
    const day = isSameDay(row.at, before) ? [] : [[`day:${key}`, `<li class="muted num">${esc(formatDate(row.at))}</li>`]];
    before = row.at;
    // The comment of a review that sent the work back holds all of its findings.
    const [text, ...rest] = row.text.split('\n');
    return [...day, [key, entryHtml({ ...row, text, detail: rest.join('\n') })]];
  });
}

const drawItems = (container, items) => keyed(container, items, { key: ([key]) => key, html: ([, html]) => html });

function drawRunParts(run, nodeId) {
  drawItems($('#detailStep'), stepItems(run, nodeId));
  drawContexts(run, nodeId);
  const ruled = conductorRows(run, nodeId);
  if (ruled.length) drawItems($('#detailConductor'), withKeys(ruled).map(([key, row]) => [key, entryHtml(row)]));
  const base = run.repos ? run.repos.filter(({ baseCommit }) => baseCommit).map(({ repoId, baseCommit }) => `${repoId}\n${baseCommit}`).join('\n') : run.baseCommit;
  const about = [[t('detail.id'), run.id, 'num'], run.branch && [t('detail.branch'), run.branch, 'num'], base && [t('detail.base'), base, 'num']];
  drawItems($('#detailRun'), [
    ['about', sectionHtml(t('detail.run'), pairsHtml(about.filter(Boolean)))],
    ['history', sectionHtml(t('detail.history'), '<ul class="hist" id="detailHistory"></ul>')],
  ]);
  drawItems($('#detailHistory'), historyItems(run));
}

const cleanupKey = (runId, repoId) => `${runId} cleanup${repoId === undefined ? '' : ` ${repoId}`}`;
const folderButtons = () => [...$('#detailFolder')?.querySelectorAll('[data-act]') ?? []];
const placesOf = (buttons) => buttons.map((button) => [button, button.getBoundingClientRect().top]);

function drawFolderButtons(run) {
  const off = !state.connected || isAnswering(run.id);
  for (const button of folderButtons()) {
    const { act, blocked, repo } = button.dataset;
    if (act === 'cleanup') drawArmed(button, cleanupKey(run.id, repo), run.repos && repo === undefined ? 'act.cleanupAll' : 'act.cleanup', 'act.cleanupConfirm');
    if (repo !== undefined) button.setAttribute('aria-label', `${repo}: ${button.textContent}`);
    if (act === 'cleanup' || act === 'release') lock(button, off || blocked !== undefined);
  }
}

export function drawDetail(body, page) {
  const { runId } = page;
  const card = state.runs[runId];
  const full = state.fullRuns[runId] ?? {};
  const { run } = full;
  const before = placesOf(folderButtons());
  if (run) page.nodeId ??= run.current ?? mainPathOf(run.definition).at(-1);
  drawItems(body, [
    card && ['about', `<p class="muted"${reposTitleHtml(card)}>${esc(dotted([routineName(card), repoLabel(card), t('talk.startedAt', { time: startText(card.createdAt) })]))}</p>`],
    card && ['strip', '<div id="detailStrip"></div>'],
    run && ['parts', '<div class="detail-parts"><div id="detailStep"></div><div id="detailRun"></div></div>'],
    ...readingItems(full).map(([key, html]) => [key, html()]),
  ].filter(Boolean));
  if (card) {
    keyed($('#detailStrip'), [card.path], { key: () => 'strip', html: stripHtml });
    for (const step of $('#detailStrip').querySelectorAll('[data-node]')) step.setAttribute('aria-pressed', String(step.dataset.node === page.nodeId));
  }
  if (!run) return;
  drawRunParts(run, page.nodeId);
  drawFolderButtons(run);
  const now = placesOf(folderButtons());
  if (before.length !== now.length || now.some(([button, top], at) => button !== before[at][0] || top !== before[at][1])) restClicks('run');
}

export function drawRunTools({ kind, runId }) {
  $('#pastRepo').hidden = kind !== 'runs';
  $('#readerRun').hidden = kind !== 'run';
  const run = kind === 'run' ? state.fullRuns[runId]?.run : null;
  const cancel = $('#readerCancel');
  cancel.hidden = !run || run.finishedAt !== undefined;
  drawArmed(cancel, cancelKey(runId), 'act.cancel', 'talk.cancelConfirm');
  lock(cancel, !run || !state.connected || isAnswering(runId));
}

function askRelease(key) {
  state.releasing = key;
  refresh('reader');
}

async function release(runId, { of, visit }) {
  if (await decide(runId, of, Number(visit), 'release')) askRelease(null);
}

function pressPart(target) {
  const page = shownPage();
  const row = target.closest('[data-run]');
  if (row) return openReader({ kind: 'run', runId: row.dataset.run });
  const button = target.closest('button');
  if (!button) return;
  const { runId } = page;
  const { node, doc, act, again, repo } = button.dataset;
  if (node !== undefined) {
    page.nodeId = node;
    refresh('reader');
  } else if (doc !== undefined) openReader({ kind: 'doc', runId, artifactId: doc });
  else if (again !== undefined) void readRunAgain(runId);
  else if (act === 'cleanup' && isConfirmed(cleanupKey(runId, repo))) void cleanUp(runId, repo);
  else if (act === 'askRelease') {
    askRelease(releaseKey({ id: runId }, actionsOf(state.fullRuns[runId].run).release));
    $('#detailFolder').scrollIntoView({ block: 'nearest' });
  } else if (act === 'keep') askRelease(null);
  else if (act === 'release') void release(runId, button.dataset);
}

function pressTool(target) {
  const { runId } = shownPage();
  if (target.closest('#readerTalk')) {
    closeReader();
    selectRun(runId);
  } else if (target.closest('#readerCancel') && isConfirmed(cancelKey(runId))) void cancelRun(runId);
}

export function initReaderRuns() {
  $('#pastButton').addEventListener('click', () => openReader({ kind: 'runs' }));
  $('#pastRepo').addEventListener('change', ({ target }) => {
    shownPage().repo = target.value;
    refresh('reader');
  });
  // A row only opens something, and the window has just come up when the first one is pressed.
  guardClicks('run', $('#readerBody'), pressPart, '[data-run]');
  guardClicks('run', $('#readerRun'), pressTool);
}
