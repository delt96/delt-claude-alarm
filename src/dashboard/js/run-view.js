import { initScroller, notePlace, offerBottom, readingHtml, settleMessagesScroll } from './conversation.js';
import { $, keyed, setText } from './dom.js';
import { artifactName, isOpenAttempt, nodeOf, planTasksOf, repoLabel, reposTitle, rolesOfNode, roleText, stepLabel } from './flow-model.js';
import { actionName, implementText, pauseName, taskRows } from './flow-text.js';
import { dateText, formatClock, formatDate, isSameDay, messageTime } from './format.js';
import { t } from './i18n.js';
import { openReader, readDoc } from './reader.js';
import { refresh, register } from './render.js';
import { wordsOf } from './request.js';
import { askedHtml, documentsOf, jobResultHtml, undoneHtml } from './run-job.js';
import { timeline } from './run-timeline.js';
import { readRunAgain, routineName } from './runs.js';
import { on } from './socket.js';
import { state } from './state.js';
import { STRINGS } from './strings.js';
import { stripHtml } from './strip.js';
import { esc } from './text.js';
import { onView } from './views.js';

const COMMIT_SHOWN = 8;
const WORKING = ['running', 'reviewing', 'merge_wait'];

export const dotted = (parts) => parts.filter(Boolean).join(' · ');
export const modelsText = (roles) => [...new Set(roles.map(roleText))].join(', ');
export const withRepeats = (text, repeats) => (repeats ? t('talk.repeats', { text, n: repeats }) : text);
// The first line has its date only while it is not today, which refreshTimes() sees to. Where the day changes it always stands.
const DAYS = { first: (at) => `<span class="day" data-day="${esc(at)}"></span> `, next: (at) => `<span class="day">${esc(formatDate(at))}</span> ` };
const timeHtml = ({ at, day }) =>
  `<time class="num" title="${esc(messageTime(at, at).title)}">${DAYS[day]?.(at) ?? ''}<span>${esc(formatClock(at))}</span></time>`;
const entryHtml = (entry, body) => `<div class="ent">${timeHtml(entry)}${body}</div>`;
const logHtml = (entry, subject, parts, below = '') =>
  `<div class="ent log">${timeHtml(entry)}<div class="log-line"><b>${esc(subject)}</b> ${dotted(parts)}${below}</div></div>`;
// The pictures have a fixed size and do not change with an update, so they are read once. See .ph-pic for the one that is lost.
function photosHtml(runId, photos) {
  if (!photos) return '';
  const items = photos.map(({ id }, at) => {
    const n = at + 1;
    const src = `/api/flows/photos/${encodeURIComponent(runId)}/${encodeURIComponent(id)}`;
    return `<li class="ph" data-photo><button class="ph-pic" type="button" data-photo-open aria-label="${esc(t('photo.open', { n }))}"><img src="${esc(src)}" alt="" draggable="false"></button><span class="ph-name">${esc(t('photo.name', { n }))}</span></li>`;
  });
  return `<ul class="ph-list sent-photos">${items.join('')}</ul>`;
}

// A message can be photos alone, which gets no empty box.
const mineHtml = (body, photos = '') => `<span class="sr">${esc(t('chat.you'))}</span>${body && `<div class="me">${body}</div>`}${photos}`;
const clipped = (body) => `<div class="clip">${body}</div>`;
const openHtml = (what) => `<button class="txt" type="button" ${what}>${esc(t('talk.open'))}</button>`;
const whoHtml = (name, about, button = '') => `<div class="who"><b>${esc(name)}</b><span>${esc(about)}</span>${button}</div>`;
export const toneHtml = (tone, text) => `<span class="${tone}">${esc(text)}</span>`;
export const factHtml = (name, body, button = '') => `<dt>${esc(name)}</dt><dd>${body}</dd><dd>${button}</dd>`;
export const factsHtml = (rows) => `<dl class="facts">${rows.join('')}</dl>`;

function docHtml(run, artifactId) {
  const doc = run.artifacts.find(({ id }) => id === artifactId);
  return `<button class="txt" type="button" data-doc="${esc(artifactId)}">${esc(`${artifactName(run, doc)} v${doc.version}`)}</button>`;
}

const VERDICTS = { pass: ['', 'talk.pass'], reject: ['bad', 'talk.reject'], skipped: ['note', 'talk.partly'] };

function outcomeHtml({ kind, version, review, tasks }) {
  if (review) {
    const [tone, key] = VERDICTS[review.verdict];
    return toneHtml(tone, t(key, { n: review.round }));
  }
  if (kind === 'write') return esc(t(version > 1 ? 'talk.rewritten' : 'talk.written'));
  return esc(tasks ? t('talk.tasksDone', { n: tasks }) : t('talk.done'));
}

function stepHtml(run, entry) {
  const { nodeId, artifactId, roles, confirmed, review, back } = entry;
  return logHtml(entry, stepLabel(run, nodeId), [
    outcomeHtml(entry),
    review?.findings > 0 && esc(t('talk.findings', { n: review.findings })),
    back && esc(t('talk.back', { step: stepLabel(run, back) })),
    esc(modelsText(roles)),
    confirmed && esc(t('talk.confirmed')),
    docHtml(run, artifactId),
  ]);
}

const subjectOf = (run, { nodeId, taskId }) => dotted([stepLabel(run, nodeId), taskId]);

function didText(run, { nodeId, action, reworkTo, detail, counts, repeats }) {
  // An AI task has two stops with this answer, and what is saved does not tell which one it was.
  if (action === 'continue' && nodeOf(run.definition, nodeId)?.kind === 'job') return t('did.goOnJob');
  const key = `did.${action}`;
  if (!Object.hasOwn(STRINGS, key) || (action === 'rule_findings' && !counts)) return t('log.person', { text: actionName(action) });
  return withRepeats(t(key, { ...counts, detail, ...(reworkTo && { step: stepLabel(run, reworkTo) }) }), repeats);
}

function askedFacts(run, { asked }) {
  const said = askedHtml(run, asked);
  return said && factsHtml([said]);
}

function personHtml(run, entry) {
  // Any other action carries the findings here, which are in the document of the review.
  const said = ['reject', 'job_answer'].includes(entry.action) && entry.comment ? `<p class="said">${esc(entry.comment)}</p>` : '';
  return logHtml(entry, subjectOf(run, entry), [
    esc(didText(run, entry)), entry.noted && toneHtml('note', entry.noted), ...(entry.left ? undoneHtml(run, entry.nodeId) : []), entry.via === 'telegram' && esc(t('talk.fromTelegram')),
  ], askedFacts(run, entry) + said + photosHtml(run.id, entry.photos));
}

function ruledText({ decision, counts, repeats, nothingNew, failed, opinion }) {
  if (failed && (counts || decision === 'ask')) return t('talk.conductorFailed');
  if (nothingNew) return t('talk.nothingNew', { n: repeats });
  const text = !counts ? t('talk.conductor', { decision: actionName(decision) }) : withRepeats(t(counts.ask ? 'talk.ruledAsk' : 'talk.ruled', counts), repeats);
  if (failed) return t('log.failed', { text });
  return opinion ? t('log.opinion', { text }) : text;
}

function conductorHtml(run, entry) {
  const why = entry.reason && `<details><summary class="txt">${esc(t('talk.why'))}</summary><p>${esc(entry.reason)}</p></details>`;
  return logHtml(entry, subjectOf(run, entry), [esc(ruledText(entry)), why]);
}

function autoHtml(run, entry) {
  if (entry.action === 'approval_lapsed') {
    return logHtml(entry, subjectOf(run, entry), [toneHtml('note', t('talk.lapsed')), entry.detail && esc(entry.detail)], askedFacts(run, entry));
  }
  const told = entry.action === 'skip' && entry.detail ? toneHtml('note', entry.detail) : esc(actionName(entry.action));
  return logHtml(entry, subjectOf(run, entry), [told]);
}

function swapHtml(run, entry) {
  const { nodeId, from, to } = entry;
  return logHtml(entry, stepLabel(run, nodeId), [toneHtml('note', t('talk.fellBack', { from: modelsText(from), to: roleText(to) }))]);
}

function requestHtml(run, entry) {
  const body = `<div class="clip lines">${esc(entry.text)}</div><button class="txt" type="button" data-request>${esc(t('talk.readAll'))}</button>`;
  return entryHtml(entry, mineHtml(body, photosHtml(run.id, entry.photos)));
}

function answerHtml(run, entry) {
  const { at, nodeId, role, text, live } = entry;
  const said = readingHtml(text);
  return entryHtml(entry, `<div>${whoHtml(stepLabel(run, nodeId), role ? roleText(role) : '', openHtml(`data-answer="${esc(at)}"`))}${live ? said : clipped(said)}</div>`);
}

function jobHtml(run, entry, documents) {
  const { nodeId, artifactId, roles, answer, active } = entry;
  const said = readingHtml(answer.summary);
  const open = artifactId === undefined ? '' : openHtml(`data-doc="${esc(artifactId)}"`);
  return entryHtml(entry, `<div>${whoHtml(stepLabel(run, nodeId), modelsText(roles), open)}${active ? said : clipped(said)}${jobResultHtml(run, entry, documents)}</div>`);
}

const REPO_CHANGES = { whole: 'ask.repoWhole', none: 'ask.repoNone', cut: 'ask.changes.cut', lost: 'ask.changes.lost' };
// The hub could not confirm the worktree, so it read no further than the commits it had recorded.
const RECORDED_CHANGES = { ...REPO_CHANGES, whole: 'ask.repoRecorded', none: 'ask.repoNoneRecorded' };
const REPO_WHY = {
  off_list: 'ask.whyOffList', moved: 'ask.whyMoved', other_repo: 'ask.whyOtherRepo', worktree: 'ask.whyWorktree', unread: 'ask.whyUnread',
};

function repoReadHtml({ repoId, code, changes, why }) {
  // Codex reads no code whatever the repository, which is told once above them.
  const told = dotted([code !== 'ai' && t(`ask.read.${code}`), t((why === 'worktree' ? RECORDED_CHANGES : REPO_CHANGES)[changes]), why && t(REPO_WHY[why])]);
  return `<b>${esc(repoId)}</b> ${esc(told)}`;
}

function readHtml({ code, changes, docsMissing, repos }) {
  const docs = docsMissing > 0 && t('ask.docs', { n: docsMissing });
  if (repos) return [code === 'ai' && esc(t('ask.read.ai')), ...repos.map(repoReadHtml), docs && esc(docs)].filter(Boolean).join('<br>');
  return esc(dotted([t(`ask.read.${code}`), ['lost', 'cut'].includes(changes) && t(`ask.changes.${changes}`), docs]));
}

function replyHtml(run, entry) {
  const { id, role, status, read, text, error, live } = entry;
  if (status === 'stopped') return entryHtml(entry, `<p class="muted">${esc(t('ask.stopped'))}</p>`);
  if (status === 'failed') return entryHtml(entry, `<p class="unanswered">${esc(t('ask.failed', { reason: error }))}</p>`);
  const said = readingHtml(text);
  return entryHtml(entry, `<div>${whoHtml(t('ask.answer'), roleText(role), openHtml(`data-reply="${esc(id)}"`))}<p class="muted">${readHtml(read)}</p>${live ? said : clipped(said)}</div>`);
}

function reportHtml(run, entry, doc) {
  const said = doc?.text !== undefined ? clipped(readingHtml(doc.text))
    : `<p class="muted">${esc(doc?.error ? t('reader.failed', { reason: wordsOf(doc.error) }) : t('reader.loading'))}</p>`;
  return entryHtml(entry, `<div>${whoHtml(t('talk.report'), '', openHtml(`data-doc="${esc(entry.artifactId)}"`))}${said}</div>`);
}

function fillOfTask(step, id, next) {
  if (step.tasksDone.includes(id)) return 'done';
  const pause = step.tasks ? step.tasks[id]?.pause : id === next && step.pause;
  if (pause) return pause.judging ? 'run' : 'wait';
  if (step.tasks?.[id]?.status === 'failed') return 'fail';
  const works = step.tasks ? WORKING.includes(step.tasks[id]?.status) : step.attempts.some((a) => a.taskId === id && isOpenAttempt(a));
  return works ? 'run' : 'todo';
}

function checkText({ ok, code, timedOut }) {
  if (timedOut) return t('table.checkTimeout');
  return ok ? t('table.checkOk') : t('table.checkFailed', { code });
}

// roleIndex comes only once the call has completed, and does not tell of a model that a person picked.
// The commit finds the call of a round that was kept when the step started again.
function callOfRound(step, { no, commit }) {
  return step.attempts.findLast((a) => a.ai && a.role === 'implement' && a.round === no
    && (a.startedAt >= step.startedAt || (commit !== undefined && a.checkpoint.commits.includes(commit))));
}

function roundsOf(node, step) {
  return step.loop.rounds.map((round) => {
    const { no, roleIndex, commit, check, judge, outcome } = round;
    const role = callOfRound(step, round) ?? rolesOfNode(node)[roleIndex];
    return {
      no, who: role ? roleText(role) : '', commit: commit?.slice(0, COMMIT_SHOWN) ?? '', check: check ? checkText(check) : '',
      verdict: outcome ? t(outcome === 'achieved' ? 'table.achieved' : 'table.notYet') : '', left: judge?.remaining ?? [],
    };
  });
}

function tableOf(run, { nodeId }) {
  const step = run.steps[nodeId];
  const node = nodeOf(run.definition, nodeId);
  if (node.implement?.mode === 'loop') return { rounds: step.loop ? roundsOf(node, step) : [] };
  const next = step.pause?.taskId ?? planTasksOf(run, nodeId).find(({ id }) => !step.tasksDone.includes(id))?.id;
  return { rows: taskRows(run, nodeId).map((row) => {
    const pause = step.tasks?.[row.id]?.pause;
    return { ...row, ...(pause && { status: pauseName(pause.kind) }), fill: fillOfTask(step, row.id, next) };
  }) };
}

const orDash = (text) => (text === '' || text === 0 ? '–' : esc(text));

function taskRowHtml({ id, title, repoId, tier, who, status, fill, attempts }, tiered, inRepos) {
  const notes = who.notes.length ? `<p class="task-notes">${esc(dotted(who.notes))}</p>` : '';
  return `<tr><td class="n num">${esc(id)}</td><td>${esc(title)}${notes}</td>${inRepos ? `<td class="task-repo">${orDash(repoId ?? '')}</td>` : ''}${tiered ? `<td class="n more">${orDash(tier)}</td>` : ''}`
    + `<td class="n more">${orDash(who.main)}</td><td><span class="tag ${fill}">${esc(status)}</span></td><td class="n num more">${orDash(attempts)}</td></tr>`;
}

function tasksTable(rows) {
  const tiered = rows.some(({ tier }) => tier);
  const inRepos = rows.some(({ repoId }) => repoId !== undefined);
  const head = (name) => `<th class="more">${esc(t(name))}</th>`;
  return `<table class="tasks"><thead><tr><th colspan="2">${esc(t('table.task'))}</th>${inRepos ? `<th>${esc(t('past.repo'))}</th>` : ''}${tiered ? head('table.tier') : ''}${head('table.who')}<th>${esc(t('table.status'))}</th>${head('table.calls')}</tr></thead>`
    + `<tbody>${rows.map((row) => taskRowHtml(row, tiered, inRepos)).join('')}</tbody></table>`;
}

function roundsTable(rounds) {
  const columns = [['round'], ['who', 'more'], ['commit', 'more'], ['check', 'more'], ['verdict'], ['left']];
  const head = columns.map(([name, width = '']) => `<th class="${width}">${esc(t(`table.${name}`))}</th>`).join('');
  const rows = rounds.map(({ no, who, commit, check, verdict, left }) => `<tr><td class="n num">${esc(no)}</td><td class="n more">${orDash(who)}</td><td class="n num more">${orDash(commit)}</td>`
    + `<td class="n more">${orDash(check)}</td><td class="n">${orDash(verdict)}</td><td>${left.map(esc).join('<br>')}</td></tr>`);
  return `<table class="tasks"><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

const tableHtml = ({ rows, rounds }) => (rows ? tasksTable(rows) : rounds.length ? roundsTable(rounds) : '');
export const workTableHtml = (run, nodeId) => tableHtml(tableOf(run, { nodeId }));

function tasksHtml(run, entry, table) {
  const { rows } = table;
  const { nodeId } = entry;
  const how = implementText(nodeOf(run.definition, nodeId));
  const count = rows && t('run.tasks', { done: rows.filter(({ fill }) => fill === 'done').length, total: rows.length });
  return entryHtml(entry, `<div>${whoHtml(stepLabel(run, nodeId), dotted([how, count]))}${tableHtml(table)}</div>`);
}

const saidHtml = (run, entry) => entryHtml(entry, mineHtml(esc(entry.text), photosHtml(run.id, entry.photos)));

const LINES = {
  request: requestHtml, me: saidHtml, answer: answerHtml, report: reportHtml, asked: saidHtml, reply: replyHtml,
  step: stepHtml, person: personHtml, conductor: conductorHtml, auto: autoHtml, swap: swapHtml, tasks: tasksHtml, job: jobHtml,
};
// What a line shows that is not in its entry.
const MORE = {
  tasks: tableOf, report: (run, { artifactId }) => readDoc(run.id, artifactId),
  job: (run, { artifactId, answer }) => documentsOf(run, run.artifacts.find(({ id }) => id === artifactId), answer),
};

// Updates come many times a second, and one answer can be 20,000 characters of Markdown.
function lineHtml(run, entry) {
  const more = MORE[entry.type]?.(run, entry);
  const about = JSON.stringify([entry, more]);
  const before = state.runLines.made.get(entry.key);
  if (before?.about === about) return before.markup;
  const markup = LINES[entry.type](run, entry, more);
  state.runLines.made.set(entry.key, { about, markup });
  return markup;
}

// A document that could not be read is tried again when its run is opened again, and with a new connection.
function forgetUnread() {
  for (const [key, doc] of state.docs) if (doc?.error) state.docs.delete(key);
}

function keepLinesOf(id) {
  const { language, knownModels, runLines } = state;
  if (runLines.id !== id) forgetUnread();
  // The names of the models in the lines depend on the models that are known.
  const isSame = runLines.id === id && runLines.language === language && runLines.knownModels === knownModels;
  if (!isSame) state.runLines = { id, language, knownModels, made: new Map() };
}

function itemsOf(full) {
  const { run } = full;
  const dayOf = (at, before) => (!before ? 'first' : isSameDay(before.at, at) ? undefined : 'next');
  const entries = run ? timeline(run).map((entry, no, all) => ({ ...entry, day: dayOf(entry.at, all[no - 1]) })) : [];
  return [...entries.map((entry) => [entry.key, () => lineHtml(run, entry)]), ...readingItems(full)];
}

// Tells that the run is being read, or why it could not be.
export function readingItems({ run, error, reading }) {
  const items = [];
  if (reading && !run) items.push(['reading', () => `<p class="muted">${esc(t('talk.reading'))}</p>`]);
  if (error) {
    items.push(['failed', () => `<div class="talk-failed" role="alert"><p>${esc(t('talk.failed', { reason: wordsOf(error) }))}</p><button class="btn" type="button" data-again>${esc(t('talk.again'))}</button></div>`]);
  }
  return items;
}

export function markCut(root) {
  const boxes = [...root.querySelectorAll('.clip')].filter(({ clientHeight }) => clientHeight);
  // All are measured before the first one changes, so that the page is laid out once.
  const cut = boxes.map(({ scrollHeight, clientHeight }) => scrollHeight > clientHeight + 1);
  boxes.forEach((box, at) => box.classList.toggle('cut', cut[at]));
}

function drawHead(card) {
  setText($('#runTitle'), card?.title ?? '');
  $('#runTitle').title = card?.title ?? '';
  const time = card && [dateText(card.createdAt, Date.now()), formatClock(card.createdAt)].filter(Boolean).join(' ');
  setText($('#runSub'), card ? dotted([routineName(card), repoLabel(card), t('talk.startedAt', { time })]) : '');
  $('#runSub').title = card ? reposTitle(card) : '';
  $('#runDetails').hidden = !card;
  keyed($('#runStrip'), card ? [card.path] : [], { key: () => 'strip', html: stripHtml });
}

function drawRun() {
  const id = state.selectedRun;
  keepLinesOf(id);
  drawHead(state.runs[id]);
  const stream = $('#runStream');
  // Judged before the lines are drawn, as in a session. An update that adds nothing must not pull the reader down.
  notePlace(stream);
  const height = stream.scrollHeight;
  keyed($('#runEntries'), itemsOf(state.fullRuns[id] ?? {}), { key: ([key]) => key, html: ([, html]) => html() });
  markCut($('#runEntries'));
  // It takes its height from the conversation, so it comes before the place in there is settled.
  refresh('runDock');
  if (id !== null && (state.scrollToEnd || stream.scrollHeight !== height)) settleMessagesScroll(stream);
  else offerBottom(stream);
  refresh('steps', 'reader');
}

export function initRunView() {
  const stream = $('#runStream');
  const fit = () => markCut($('#runEntries'));
  register('run', drawRun);
  // Also by itself: the day in it can change while nothing comes from the hub.
  register('runHead', () => drawHead(state.runs[state.selectedRun]));
  initScroller(stream, fit);
  on('connected', forgetUnread);
  onView('run', () => {
    fit();
    settleMessagesScroll(stream);
  });
  $('#runDetails').addEventListener('click', () => openReader({ kind: 'run', runId: state.selectedRun }));
  $('#runStrip').addEventListener('click', ({ target }) => {
    const nodeId = target.closest('[data-node]')?.dataset.node;
    if (nodeId !== undefined) openReader({ kind: 'run', runId: state.selectedRun, nodeId });
  });
  $('#runEntries').addEventListener('click', ({ target }) => {
    const button = target.closest('button');
    if (!button) return;
    const { doc, answer, reply, request, again } = button.dataset;
    const runId = state.selectedRun;
    if (doc !== undefined) openReader({ kind: 'doc', runId, artifactId: doc });
    else if (answer !== undefined) openReader({ kind: 'answer', runId, at: Number(answer) });
    else if (reply !== undefined) openReader({ kind: 'reply', runId, id: reply });
    else if (request !== undefined) openReader({ kind: 'request', runId });
    else if (again !== undefined) void readRunAgain(runId);
  });
}
