import { $, keyed, refreshTimes, setText } from './dom.js';
import { artifactName, mainPathOf, nodeOf, reworkRange, rolesOfNode, roleText, stepLabel } from './flow-model.js';
import { isCopiedWait, pauseActions } from './flow-rules.js';
import { actionName } from './flow-text.js';
import { formatDuration } from './format.js';
import { t } from './i18n.js';
import { guardClicks, isResting, lock, restClicks } from './presses.js';
import { closeReader, openReader } from './reader.js';
import { refresh, register } from './render.js';
import { cancelRun, confirmTalk, decide, isAnswering, resolvePause, say } from './run-answers.js';
import { reviewHistory, timeline } from './run-timeline.js';
import { dotted, modelsText, toneHtml } from './run-view.js';
import { chosenRun, closeCard } from './runs.js';
import { closeStep } from './sessions.js';
import { state } from './state.js';
import { esc } from './text.js';
import { onView } from './views.js';

const ARMED_MS = 3000;
const REWORKABLE = ['chat', 'write', 'implement'];
// These are done where the calls and the folder of the run are shown.
const IN_DETAILS = ['cleanup', 'release'];

const draftKey = (runId) => `run:${runId}`;
const draftOf = (runId) => state.drafts[draftKey(runId)]?.text ?? '';
const isOff = (runId) => !state.connected || isAnswering(runId);

function stopOf(run) {
  if (run.finishedAt !== undefined) return null;
  const step = mainPathOf(run.definition).map((id) => run.steps[id]).find((one) => one?.pause && !isCopiedWait(one));
  return step ? { step, nodeId: step.nodeId, pause: step.pause } : null;
}

export function approvalOf(runId, artifactId, version) {
  const run = state.fullRuns[runId]?.run;
  const stop = run && stopOf(run);
  if (stop?.pause.kind !== 'approve' || stop.pause.artifactId !== artifactId || stop.pause.artifactVersion !== version) return null;
  return { ...stop.pause, nodeId: stop.nodeId };
}

// What was written for one version is not sent for the next one by a field that is still open.
export const isFixing = (runId, visit) => state.fixes[runId]?.open === true && state.fixes[runId].visit === visit;

const docOf = (run, { artifactId }) => run.artifacts.find(({ id }) => id === artifactId);

// A damaged file can name a document that it does not have. The hub refuses to approve that.
function nameOfDoc(run, pause) {
  const doc = docOf(run, pause);
  return doc ? artifactName(run, doc) : pause.artifactId;
}

function titleOf(run, { step, nodeId, pause }) {
  const name = dotted([stepLabel(run, nodeId), pause.taskId]);
  if (pause.kind === 'approve') return t('dock.approve', { name: nameOfDoc(run, pause), n: pause.artifactVersion });
  if (pause.kind === 'failure' && pause.permission) return t('dock.permission', { step: name });
  return t(`dock.${pause.kind}`, { step: name, n: pause.reworkCount ?? pause.rounds });
}

function nextText(run, nodeId, key) {
  const path = mainPathOf(run.definition);
  const next = path[path.indexOf(nodeId) + 1];
  return next === undefined ? t('dock.endNext') : t(key, { step: stepLabel(run, next) });
}

const readHtml = (artifactId, style = 'txt') => (artifactId === undefined ? '' : `<button class="${style}" type="button" data-doc="${esc(artifactId)}">${esc(t('dock.read'))}</button>`);
const factHtml = (name, body, button = '') => `<dt>${esc(name)}</dt><dd>${body}</dd><dd>${button}</dd>`;
const factsHtml = (rows) => `<dl class="facts">${rows.join('')}</dl>`;
const asIs = (text) => `<span class="lines">${esc(text)}</span>`;

function roundHtml({ round, verdict, findings, ruled, after = [] }) {
  const told = verdict === 'reject' ? toneHtml('bad', t('talk.reject', { n: round })) : esc(verdict ? t('talk.pass', { n: round }) : t('talk.done'));
  return dotted([
    told,
    findings > 0 && esc(t('talk.findings', { n: findings })),
    ruled && esc(t(ruled.by === 'person' ? 'review.ruledByYou' : 'review.ruled', ruled)),
    ...after.map(({ action }) => esc(t(action === 'proceed' ? 'review.proceed' : 'review.extra'))),
  ]);
}

const HISTORY = {
  round: roundHtml,
  skipped: ({ detail }) => toneHtml('note', t('review.skipped', { detail })),
  sentBack: ({ reworkTo }, run) => esc(t('review.sentBack', { step: stepLabel(run, reworkTo) })),
};

function historyRows(run, nodeId) {
  let named;
  return reviewHistory(run, nodeId).map((row) => {
    const name = row.nodeId === undefined || row.nodeId === named ? '' : stepLabel(run, row.nodeId);
    named = row.nodeId ?? named;
    return factHtml(name, HISTORY[row.type](row, run), readHtml(row.artifactId));
  });
}

function approveHtml(run, { nodeId, pause }) {
  const doc = docOf(run, pause);
  if (!doc) return '';
  const roles = timeline(run).find(({ artifactId }) => artifactId === doc.id)?.roles ?? [];
  const about = dotted([
    `<b>${esc(`${artifactName(run, doc)} v${doc.version}`)}</b>`,
    doc.tasks?.length > 0 && esc(t('dock.tasks', { n: doc.tasks.length })),
    esc(modelsText(roles)),
  ]);
  return factsHtml([factHtml(t('dock.toApprove'), about, readHtml(doc.id, 'btn')), ...historyRows(run, nodeId)]);
}

function findingHtml({ severity, title, detail, file }) {
  return `<li><b class="sev ${esc(severity)}">${esc(t(`sev.${severity}`))}</b> <b>${esc(title)}</b>${file ? ` <code>${esc(file)}</code>` : ''}${detail ? `<p class="muted lines">${esc(detail)}</p>` : ''}</li>`;
}

const leftHtml = (items) => factsHtml([factHtml(t('dock.left'), `<ul class="left">${items.join('')}</ul>`)]);

// What each kind of stop shows above its buttons
const STOPS = {
  approve: approveHtml,
  failure: (run, { pause }) => factsHtml([factHtml(t('dock.error'), asIs(pause.error))]),
  recovery: (run, { pause }) => factsHtml([factHtml(t('dock.reason'), asIs(pause.reason))]),
  repo_changed: (run) => `<p>${esc(t('dock.repoNote'))}</p>${factsHtml([factHtml(t('dock.repo'), `<code>${esc(run.repoPath ?? run.repoId)}</code>`)])}`,
  review_exhausted: (run, { pause }) => leftHtml(pause.findings.map(findingHtml)),
  loop_max: (run, { pause }) => leftHtml(pause.remaining.map((text) => `<li class="lines">${esc(text)}</li>`)),
};

function buttonHtml({ id, label, via = '', blocked }, at, { nodeId, pause }) {
  const style = id === 'abort' ? ' bad' : at === 0 ? ' go' : '';
  return `<button class="btn${style}" type="button" data-act="${id}" data-via="${via}" data-node="${esc(nodeId)}" data-visit="${pause.visit}" data-version="${pause.artifactVersion ?? ''}"${blocked ? ' data-blocked' : ''}>${esc(label)}</button>`;
}

function blockedHtml(actions) {
  const reasons = new Set(actions.map(({ blocked }) => blocked).filter(Boolean));
  return [...reasons].map((reason) => {
    const action = actions.filter(({ blocked }) => blocked === reason).map(({ label }) => label).join(', ');
    return `<p class="muted lines">${esc(t('dock.cannot', { action, reason }))}</p>`;
  }).join('');
}

function stopHtml(run, stop) {
  const { nodeId, pause, step } = stop;
  const isApproval = pause.kind === 'approve';
  const actions = isApproval ? [{ id: 'approve', label: t('act.approve') }, { id: 'fix', label: t('fix.open') }]
    : pauseActions(step, run).filter(({ id }) => !IN_DETAILS.includes(id));
  const opinion = pause.opinion ? `<p class="lines">${esc(t('dock.opinion', { ...pause.opinion, decision: actionName(pause.opinion.decision) }))}</p>` : '';
  const next = isApproval ? `<span class="muted next">${esc(nextText(run, nodeId, 'dock.approveNext'))}</span>` : '';
  const acts = isApproval && isFixing(run.id, pause.visit) ? '' : `<div class="acts">${actions.map((action, at) => buttonHtml(action, at, stop)).join('')}${next}</div>`;
  return `<div class="ask">${STOPS[pause.kind](run, stop)}${opinion}${blockedHtml(actions)}${acts}</div>`;
}

function endedHtml(run) {
  const result = ['done', 'cancelled'].includes(run.status) ? run.status : 'aborted';
  const report = run.artifacts.findLast(({ kind }) => kind === 'report');
  return `<div class="ended"><b>${esc(t(`dock.ended.${result}`))}</b><span class="muted num">${esc(formatDuration(run.finishedAt - run.createdAt))}</span>`
    + `<span class="ended-acts">${report ? `<button class="txt" type="button" data-doc="${esc(report.id)}">${esc(t('dock.readReport'))}</button>` : ''}`
    + `${state.runs[run.id]?.shown ? `<button class="txt" type="button" data-act="close">${esc(t('dock.closeCard'))}</button>` : ''}</span></div>`;
}

// The chat step that is current: visit is there while it waits for the person, who names the AI that is answering.
function talkOf(run, stop) {
  if (stop) return stop.pause.kind === 'chat' ? { nodeId: stop.nodeId, visit: stop.pause.visit } : null;
  const node = nodeOf(run.definition, run.current);
  const step = run.steps[run.current];
  if (run.finishedAt !== undefined || node?.kind !== 'chat' || step.status !== 'running') return null;
  // Once it is confirmed the AI writes the document, and nothing more is said.
  if (run.decisions.some(({ nodeId, action, active, at }) => nodeId === node.id && action === 'confirm' && active && at >= step.startedAt)) return null;
  const who = step.attempts.findLast(({ side, termination }) => !side && termination === 'running') ?? rolesOfNode(node)[0];
  return { nodeId: node.id, who: who ? roleText(who) : stepLabel(run, node.id) };
}

function drawError(selector, runId) {
  const text = state.runErrors[runId] ?? '';
  $(selector).hidden = !text;
  setText($(selector), text);
}

function drawWait(run, stop, talk) {
  const isMine = stop !== null && !stop.pause.judging;
  $('#runWait').hidden = !isMine;
  setText($('#runWaitTitle'), isMine ? titleOf(run, stop) : '');
  const since = $('#runSince');
  const sending = isMine && state.connected && isAnswering(run.id);
  since.classList.toggle('num', !sending);
  if (sending) {
    delete since.dataset.wait;
    setText(since, t('dock.sending'));
  } else {
    since.dataset.wait = isMine ? stop.pause.since ?? run.updatedAt : '';
    refreshTimes(since, Date.now());
  }

  const isBusy = run !== null && run.finishedAt === undefined && !stop && !talk;
  $('#runQuiet').hidden = !isBusy && !stop?.pause.judging;
  const doing = isBusy ? dotted([t('dock.busy'), run.current && stepLabel(run, run.current)]) : '';
  setText($('#runDoing'), stop?.pause.judging ? t('dock.judging') : doing);
  const startedAt = isBusy ? run.steps[run.current]?.startedAt : undefined;
  $('#runBusySince').hidden = startedAt === undefined;
  $('#runBusySince').dataset.wait = startedAt ?? '';
  refreshTimes($('#runBusySince'), Date.now());
}

function drawCards(run, stop) {
  const items = [];
  if (run?.finishedAt !== undefined) items.push(['ended', () => endedHtml(run)]);
  else if (stop && STOPS[stop.pause.kind]) items.push([`${run.id} ${stop.nodeId}`, () => stopHtml(run, stop)]);
  keyed($('#runCards'), items, { key: ([key]) => key, html: ([, html]) => html() });
}

function drawButtons(run) {
  const off = !run || isOff(run.id);
  for (const button of $('#runCards').querySelectorAll('[data-act]')) {
    const { act, visit, blocked } = button.dataset;
    if (act === 'abort') drawArmed(button, abortKey(run.id, visit), 'act.abort', 'act.abortConfirm');
    lock(button, off || blocked !== undefined);
  }
  const cancel = $('#runCancel');
  cancel.hidden = !run || run.finishedAt !== undefined;
  drawArmed(cancel, cancelKey(run?.id), 'act.cancel', 'talk.cancelConfirm');
  lock(cancel, off);
}

function drawSay(run, talk) {
  $('#sayBox').hidden = !talk;
  if (!talk) return;
  const { nodeId, visit } = talk;
  const input = $('#sayInput');
  const text = draftOf(run.id);
  // Writing it anew would break off text that is being composed.
  if (input.value !== text) input.value = text;
  setText($('#sayNext'), visit === undefined ? t('dock.answering', talk) : nextText(run, nodeId, 'dock.confirmNext'));
  for (const button of [$('#sayConfirm'), $('#saySend')]) {
    Object.assign(button.dataset, { node: nodeId, visit: visit ?? '' });
    lock(button, visit === undefined || isOff(run.id));
  }
}

const shownPage = () => state.reader?.pages.at(-1);

// The approval that the document in the reader waits for
export function approvalOfPage(page) {
  const doc = page?.kind === 'doc' && state.fullRuns[page.runId]?.run?.artifacts.find(({ id }) => id === page.artifactId);
  return doc ? approvalOf(page.runId, doc.id, doc.version) : null;
}

function approvalOfRun(run) {
  const pause = run && stopOf(run)?.pause;
  return pause?.kind === 'approve' ? approvalOf(run.id, pause.artifactId, pause.artifactVersion) : null;
}

function reworkSteps(run, nodeId) {
  const path = mainPathOf(run.definition);
  return path.slice(0, path.indexOf(nodeId)).filter((id) => REWORKABLE.includes(nodeOf(run.definition, id).kind));
}

// There is one field: what is written in the dock is there in the reader too, and the other way round.
export function drawFix() {
  const page = shownPage();
  const inReader = approvalOfPage(page);
  const run = inReader ? state.fullRuns[page.runId].run : chosenRun();
  const approval = inReader ?? approvalOfRun(run);
  const fix = state.fixes[run?.id];
  const box = $('#fixBox');
  const home = $(inReader ? '#readerFix' : '#runFix');
  if (box.parentElement !== home) home.append(box);
  box.hidden = !approval || !isFixing(run.id, approval.visit);
  const input = $('#fixInput');
  const text = fix?.text ?? '';
  if (input.value !== text) input.value = text;
  if (!approval) return;

  const { nodeId, visit, artifactVersion } = approval;
  const steps = reworkSteps(run, nodeId);
  const reworkTo = [fix?.reworkTo, nodeOf(run.definition, nodeId).approve?.reworkTo].find((id) => steps.includes(id)) ?? steps.at(-1);
  const select = $('#fixTo');
  keyed(select, steps, { key: (id) => id, html: (id) => `<option value="${esc(id)}">${esc(stepLabel(run, id))}</option>` });
  if (reworkTo !== undefined && select.value !== reworkTo) select.value = reworkTo;
  const again = reworkRange(mainPathOf(run.definition), nodeId, reworkTo).map((id) => stepLabel(run, id)).join(' → ');
  setText($('#fixAgain'), again && t('fix.again', { steps: again }));
  Object.assign($('#fixSend').dataset, { node: nodeId, visit, version: artifactVersion });
  lock($('#fixSend'), isOff(run.id) || !text.trim() || reworkTo === undefined);
}

function drawDock() {
  const run = chosenRun();
  const dock = $('#runDock');
  const cards = $('#runCards');
  const before = [...cards.children];
  const held = [document.activeElement, state.lockedFocus].find((el) => el && dock.contains(el));

  const stop = run && stopOf(run);
  const talk = run && talkOf(run, stop);
  drawError('#runError', run?.id);
  drawWait(run, stop, talk);
  drawCards(run, stop);
  drawButtons(run);
  drawSay(run, talk);
  drawFix();

  // Also where the buttons stay the same elements: Confirm would confirm the answer that has come in this moment.
  const shown = JSON.stringify([run?.id, stop?.nodeId, stop?.pause.visit, talk?.visit, $('#fixBox').hidden]);
  const isSame = state.runDockShown === shown && before.length === cards.children.length && before.every((card, at) => card === cards.children[at]);
  state.runDockShown = shown;
  if (!isSame) restClicks('run');
  if (held && (!held.isConnected || held.closest('[hidden]')) && !state.reader) {
    state.lockedFocus = null;
    dock.focus({ preventScroll: true });
  }
}

const cancelKey = (runId) => `${runId} cancel`;
const abortKey = (runId, visit) => `${runId} abort ${visit}`;

function drawArmed(button, key, label, question) {
  const isArmed = state.armed?.key === key;
  button.classList.toggle('armed', isArmed);
  setText(button, t(isArmed ? question : label));
}

// True for the second press on what asks once more.
function isConfirmed(key) {
  const now = Date.now();
  const step = closeStep(state.armed?.key === key ? state.armed.at : null, now);
  if (step === 'wait') return false;
  const armed = step === 'arm' ? { key, at: now } : null;
  // The question is longer than the label, so the buttons after it move.
  const changed = () => { restClicks('run'); refresh('runDock'); };
  state.armed = armed;
  if (armed) {
    setTimeout(() => {
      if (state.armed !== armed) return;
      state.armed = null;
      changed();
    }, ARMED_MS);
  }
  changed();
  return !armed;
}

export function openFix(runId) {
  const { visit } = stopOf(state.fullRuns[runId].run).pause;
  state.fixes[runId] = { text: '', ...state.fixes[runId], open: true, visit };
  refresh('runDock', 'reader');
  $('#fixInput').focus();
}

function closeFix(runId) {
  state.fixes[runId].open = false;
  refresh('runDock', 'reader');
  $(state.reader ? '#readerFixOpen' : '#runCards [data-act="fix"]')?.focus({ preventScroll: true });
}

// Something more can have been written until the hub answered.
const unsent = (now, sent) => (now.startsWith(sent) ? now.slice(sent.length) : now);

async function sendText({ node, visit }) {
  const runId = state.selectedRun;
  const text = draftOf(runId);
  if (!text.trim() || !(await say(runId, node, Number(visit), text))) return;
  keepDraft(runId, unsent(draftOf(runId), text));
  refresh('runDock');
}

function keepDraft(runId, text) {
  if (text) state.drafts[draftKey(runId)] = { text };
  else delete state.drafts[draftKey(runId)];
}

// The visit and the version are those that the button was drawn with, and not what the run has come to since.
export async function pressAnswer(target, runId) {
  const button = target.closest('button');
  if (!button) return;
  const { act, via, doc, node, visit, version } = button.dataset;
  const page = shownPage();
  const at = [runId, node, Number(visit)];
  const approved = { artifactVersion: Number(version) };
  // Only over the document that was decided on: another one can have been opened since.
  const leavePage = (taken) => { if (taken && page && shownPage() === page) closeReader(); };
  if (doc !== undefined) openReader({ kind: 'doc', runId, artifactId: doc });
  else if (act === 'fix') openFix(runId);
  else if (act === 'closeFix') closeFix(runId);
  else if (act === 'approve') leavePage(await decide(...at, 'approve', approved));
  else if (act === 'sendFix') {
    const comment = state.fixes[runId].text;
    const taken = await decide(...at, 'reject', { ...approved, comment, reworkTo: $('#fixTo').value });
    if (taken) {
      const text = unsent(state.fixes[runId].text, comment);
      if (text) state.fixes[runId] = { text, open: false };
      else delete state.fixes[runId];
    }
    refresh('runDock', 'reader');
    leavePage(taken);
  } else if (act === 'say') void sendText(button.dataset);
  else if (act === 'confirm') void confirmTalk(...at);
  else if (act === 'close') closeCard(runId);
  else if (act === 'abort' && !isConfirmed(abortKey(runId, visit))) return;
  else if (via === 'decision') void decide(...at, act);
  else if (via === 'resolve') void resolvePause(...at, act);
}

function initFix() {
  const change = (what) => {
    const { runId } = approvalOfPage(shownPage()) ? shownPage() : { runId: state.selectedRun };
    state.fixes[runId] = { ...state.fixes[runId], ...what };
    drawFix();
  };
  $('#fixInput').addEventListener('input', ({ target }) => change({ text: target.value }));
  $('#fixTo').addEventListener('change', ({ target }) => change({ reworkTo: target.value }));
}

function initSay() {
  const input = $('#sayInput');
  input.addEventListener('input', () => keepDraft(state.selectedRun, input.value));
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    const button = $('#saySend');
    // While it rests, an answer has only just come that the text was not written for.
    if (!event.repeat && !button.disabled && !isResting('run')) void sendText(button.dataset);
  });
}

export function initRunDock() {
  register('runDock', drawDock);
  onView('run', () => restClicks('run'));
  guardClicks('run', $('#runDock'), (target) => void pressAnswer(target, state.selectedRun));
  // What is above the cards, and a window of another size, move their buttons.
  const moved = new ResizeObserver(() => restClicks('run'));
  for (const el of [$('#runView'), $('#runCards')]) moved.observe(el);
  $('#runCancel').addEventListener('click', () => {
    const runId = state.selectedRun;
    if (isConfirmed(cancelKey(runId))) void cancelRun(runId);
  });
  initFix();
  initSay();
}
