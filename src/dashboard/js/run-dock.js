import { $, keyed, refreshTimes, setText } from './dom.js';
import { artifactName, conductorWords, decisionsAt, defaultReworkTo, hasLeftovers, isPush, leftAtApproval, mainPathOf, nodeOf, planTasksOf, reworkRange, reworkSteps, rolesOfNode, roleText, stepLabel, taskList } from './flow-model.js';
import { isCopiedWait, pauseActions, rulingsReady, rulingValue, runActions, taskPauseActions } from './flow-rules.js';
import { actionName } from './flow-text.js';
import { formatDuration } from './format.js';
import { t } from './i18n.js';
import { drawPhotos, idsOf, photosReady, takePhotoClick, unsentNote, withoutSent } from './photos.js';
import { guardClicks, isOutdated, lock, restClicks } from './presses.js';
import { closeReader, openReader } from './reader.js';
import { refresh, register } from './render.js';
import { cancelRun, chooseLimit, confirmTalk, decide, isAnswering, isSendingQuestion, resolvePause, say } from './run-answers.js';
import { drawAsk, initAsk, pressAsk, questionBeingAnswered } from './run-ask.js';
import { draftOf, drawDraft, fixPlace, initDraft, sendDraft, talkKey, talkPlace, unsent } from './run-drafts.js';
import { finishHtml, finishKey, finishTitle } from './run-finish.js';
import { fillPicks, findingHtml, limitHtml, limitOf, picksOf, waitKey } from './run-limits.js';
import {
  askLeave, branchRow, endedPushHtml, initPush, isLeaving, isPushApproval, jobStopHtml, leaveActions, leaveHtml, mayAskAgain,
  pullHtml, readPushAgain, remoteRows, togglePushPart, undoneHtml, watchPush,
} from './run-job.js';
import { pushActions, pushApprovalHtml, pushSum } from './run-push-approval.js';
import { fillRulings, keptGroupsOf, rulingsHtml, splitRulings } from './run-rulings.js';
import { reviewHistory, timeline } from './run-timeline.js';
import { dotted, factHtml, factsHtml, modelsText, toneHtml, withRepeats } from './run-view.js';
import { chosenRun, closeCard, closeErrorOf } from './runs.js';
import { closeStep } from './sessions.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';
import { onView } from './views.js';

const ARMED_MS = 3000;
// The first two are done where the calls and the folder of the run are shown, the third in the box below the cards.
const ELSEWHERE = ['cleanup', 'release', 'job_answer'];
const AT_WORK = ['running', 'reviewing', 'merge_wait'];

const isOff = (runId) => !state.connected || isAnswering(runId);

function taskStopsOf(run, step) {
  const { nodeId, tasks = {} } = step;
  const ids = new Set([...planTasksOf(run, nodeId).map(({ id }) => id), ...Object.keys(tasks)]);
  return [...ids].filter((id) => tasks[id]?.pause).map((taskId) => ({ step, nodeId, taskId, pause: tasks[taskId].pause }));
}

// The stop of a step, or else those of its tasks in the order of the plan. The latter have a taskId. While the conductor
// looks at the one of the step, the list and the notices tell of the tasks that wait, so both are here.
function stopsOf(run) {
  if (run.finishedAt !== undefined) return [];
  const steps = mainPathOf(run.definition).flatMap((id) => run.steps[id] ?? []);
  const step = steps.find((one) => one.pause && !isCopiedWait(one));
  if (!step) return steps.flatMap((one) => taskStopsOf(run, one));
  const own = { step, nodeId: step.nodeId, pause: step.pause };
  return step.pause.judging ? [own, ...taskStopsOf(run, step)] : [own];
}

const stopOf = (run) => stopsOf(run).find(({ taskId }) => taskId === undefined) ?? null;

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

// A step sent back keeps what was said before, so only what came since it began counts.
const hasSpoken = (run, nodeId) => run.chat.some((said) => said.nodeId === nodeId && said.role === 'ai' && said.at >= (run.steps[nodeId].startedAt ?? 0));

function titleOf(run, { nodeId, taskId, pause }) {
  const name = taskId ?? dotted([stepLabel(run, nodeId), pause.taskId]);
  if (isPushApproval(run, { nodeId, pause })) {
    const n = decisionsAt(run, nodeId)?.items.length ?? 0;
    return n > 0 ? t('dock.decidePush', { n }) : t('dock.approvePush');
  }
  if (pause.kind === 'approve') return t('dock.approve', { name: nameOfDoc(run, pause), n: pause.artifactVersion });
  if (pause.kind === 'chat' && !hasSpoken(run, nodeId)) return t('dock.chatStart', { step: name });
  if (pause.kind === 'failure' && pause.permission) return t('dock.permission', { step: name });
  if (pause.kind === 'job') return t(`dock.job.${pause.why}`, { step: name });
  if (pause.kind === 'repo_changed' && nodeOf(run.definition, nodeId)?.kind === 'job') return t('dock.jobRepoChanged', { step: name });
  if (pause.kind === 'conductor_ask') {
    const { fresh, unjudged } = splitRulings(pause);
    if (!unjudged) return t('dock.newFindings', { step: name, n: fresh.length });
  }
  return t(`dock.${pause.kind}`, { step: name, n: pause.reworkCount ?? pause.rounds });
}

function nextText(run, nodeId, key) {
  const path = mainPathOf(run.definition);
  const next = path[path.indexOf(nodeId) + 1];
  return next === undefined ? t('dock.endNext') : t(key, { step: stepLabel(run, next) });
}

const againText = (run, nodeId, reworkTo) => {
  const steps = reworkRange(mainPathOf(run.definition), nodeId, reworkTo).map((id) => stepLabel(run, id)).join(' → ');
  return steps && t('fix.again', { steps });
};

const readHtml = (artifactId, style = 'txt') => (artifactId === undefined ? '' : `<button class="${style}" type="button" data-doc="${esc(artifactId)}">${esc(t('dock.read'))}</button>`);
const asIs = (text) => `<span class="lines">${esc(text)}</span>`;

function roundHtml({ round, verdict, findings, ruled, after = [] }) {
  const told = verdict === 'reject' ? toneHtml('bad', t('talk.reject', { n: round })) : esc(verdict ? t('talk.pass', { n: round }) : t('talk.done'));
  return dotted([
    told,
    findings > 0 && esc(t('talk.findings', { n: findings })),
    ruled && esc(ruled.nothingNew ? t('talk.nothingNew', { n: ruled.repeats })
      : withRepeats(t(ruled.by === 'person' ? 'review.ruledByYou' : 'review.ruled', ruled), ruled.repeats)),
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

function unfixedRows(run, nodeId) {
  const left = leftAtApproval(run, nodeId);
  if (left.length === 0) return [];
  const itemHtml = (entry) => {
    const reason = conductorWords(entry);
    return `<li>${findingHtml(entry.finding)}${reason && `<p class="lines">${esc(t('rule.why', { reason }))}</p>`}</li>`;
  };
  return [factHtml(t('dock.left'), `${esc(t('dock.unfixed', { n: left.length }))}<ul class="left">${left.map(itemHtml).join('')}</ul>`)];
}

function approveHtml(run, stop) {
  const { nodeId, pause } = stop;
  const pushes = isPushApproval(run, stop);
  const doc = docOf(run, pause);
  if (!doc) return '';
  const roles = timeline(run).find(({ artifactId }) => artifactId === doc.id)?.roles ?? [];
  const about = dotted([
    `<b>${esc(`${artifactName(run, doc)} v${doc.version}`)}</b>`,
    doc.tasks?.length > 0 && esc(t('dock.tasks', { n: doc.tasks.length })),
    esc(modelsText(roles)),
    ...(pushes ? pushSum(run, stop).map(esc) : []),
  ]);
  const rows = [factHtml(t('dock.toApprove'), about, readHtml(doc.id, 'btn')), ...unfixedRows(run, nodeId), ...historyRows(run, nodeId)];
  return pushes ? pushApprovalHtml(run, stop, { aboutRows: rows }) : factsHtml(rows);
}

const leftHtml = (items) => factsHtml([factHtml(t('dock.left'), `<ul class="left">${items.join('')}</ul>`)]);

const MARKS = { added: '+', changed: '~', deleted: '−' };

function strayRepoHtml({ repoId, worktree, files, fileCount, commits, commitCount, blocked }) {
  const rows = (items, count) => [...items, count > items.length && esc(t('dock.strayMore', { n: count - items.length }))].filter(Boolean).join('<br>');
  const commitHtml = ({ hash, subject, merge }) => `<code>${esc(hash.slice(0, 12))}</code> ${esc(subject)}${merge === undefined ? '' : ` ${toneHtml('note', t('dock.strayMerge', { task: merge }))}`}`;
  const fileHtml = ({ path, change }) => `<code>${esc(`${MARKS[change] ?? ''} ${path}`)}</code>`;
  return [
    factHtml(t('dock.repo'), `<b>${esc(repoId)}</b><br><code>${esc(worktree)}</code>`),
    blocked && factHtml(t('dock.strayBlocked'), toneHtml('bad', blocked)),
    commitCount > 0 && factHtml(t('dock.strayCommits', { n: commitCount }), rows(commits.map(commitHtml), commitCount)),
    fileCount > 0 && factHtml(t('dock.strayFiles', { n: fileCount }), rows(files.map(fileHtml), fileCount)),
  ].filter(Boolean);
}

function strayHtml(run, { pause: { repos, foundBy, running } }) {
  const found = esc(foundBy === undefined ? t('dock.strayBefore') : t('dock.strayAfter', { task: foundBy }));
  const beside = running.length > 0 ? `<br>${esc(t('dock.strayRunning', { tasks: running.join(', ') }))}` : '';
  return `<p>${esc(t('dock.strayNote'))}</p>${factsHtml([factHtml(t('dock.strayFound'), found + beside), ...repos.flatMap(strayRepoHtml)])}`;
}

// repos is only in runs over several repositories: those whose source changed.
function sourceHtml(run, stop) {
  const { repos } = stop.pause;
  const rows = repos ? repos.map(({ repoId, repoPath }) => `<b>${esc(repoId)}</b><br><code>${esc(repoPath)}</code>`) : [`<code>${esc(run.repoPath ?? run.repoId)}</code>`];
  const isJob = nodeOf(run.definition, stop.nodeId)?.kind === 'job';
  return `<p>${esc(t(isJob ? 'dock.jobRepoNote' : 'dock.repoNote'))}</p>${factsHtml([...rows.map((row) => factHtml(t('dock.repo'), row)), branchRow(stop), ...remoteRows(run, stop)].filter(Boolean))}`;
}

// problems counts all of the round, of an AI task only: the result will name that number.
function exhaustedHtml(run, { pause: { findings, problems = 0 } }) {
  const kept = problems - findings.length;
  return leftHtml(findings.map((finding) => `<li>${findingHtml(finding)}</li>`))
    + (kept > 0 ? `<p class="muted">${esc(t('dock.leavesAll', { kept, n: problems }))}</p>` : '');
}

function needHtml(run, { pause: { need, without } }) {
  const field = `<textarea class="field" rows="2" data-need aria-label="${esc(t('dock.needField'))}" placeholder="${esc(t('dock.needPlaceholder'))}"></textarea>`;
  return factsHtml([factHtml(t('dock.need'), asIs(need)), ...(without ? [factHtml(t('dock.without'), asIs(without))] : [])])
    + `${field}<p class="muted">${esc(t('dock.needNote'))}</p>`;
}

// Writing it anew would break off text that is being composed.
function fillNeed(card, text = '') {
  const field = card.querySelector('[data-need]');
  if (field.value !== text) field.value = text;
}

// Why a step stopped, and what the hub could not see of the remotes of an AI task by then
const whyHtml = (name, text) => (run, { nodeId, pause }) => {
  const undone = nodeOf(run.definition, nodeId)?.kind === 'job' ? undoneHtml(run, nodeId) : [];
  return factsHtml([factHtml(t(name), asIs(pause[text])), ...(undone.length ? [factHtml(t('push.target'), undone.join('<br>'))] : [])]);
};

// What each kind of stop shows above its buttons
const STOPS = {
  approve: approveHtml,
  failure: whyHtml('dock.error', 'error'),
  recovery: whyHtml('dock.reason', 'reason'),
  job: jobStopHtml,
  repo_changed: sourceHtml,
  stray_changes: strayHtml,
  needs_person: needHtml,
  review_exhausted: exhaustedHtml,
  loop_max: (run, { pause }) => leftHtml(pause.remaining.map((text) => `<li class="lines">${esc(text)}</li>`)),
  limit_wait: (run, stop) => limitHtml(limitOf(run, stop), (action, look) => buttonHtml(action, look, stop)),
  conductor_ask: rulingsHtml,
  merge_conflict: (run, { pause }) => factsHtml([factHtml(t('dock.files'), pause.files?.length ? pause.files.map((file) => `<code>${esc(file)}</code>`).join('<br>') : esc(t('dock.filesUnknown')))]),
};

// seen: what the person is shown of the repositories, which goes along with the approval, as do the choices
function buttonHtml({ id, label, name, via = '', blocked, locked, seen, choices, reworkTo }, look, { nodeId, taskId, pause }) {
  return `<button class="btn ${look}" type="button" data-act="${id}" data-via="${via}" data-node="${esc(nodeId)}"${taskId === undefined ? '' : ` data-task="${esc(taskId)}"`} data-visit="${pause.visit}" data-version="${pause.artifactVersion ?? ''}"${name ? ` aria-label="${esc(name)}"` : ''}${blocked || locked ? ' data-blocked' : ''}${seen ? ` data-seen="${esc(JSON.stringify(seen))}"` : ''}${choices ? ` data-choices="${esc(JSON.stringify(choices))}"` : ''}${reworkTo === undefined ? '' : ` data-rework="${esc(reworkTo)}"`}>${esc(label)}</button>`;
}

function blockedHtml(actions) {
  const reasons = new Set(actions.map(({ blocked }) => blocked).filter(Boolean));
  return [...reasons].map((reason) => {
    const action = actions.filter(({ blocked }) => blocked === reason).map(({ label }) => label).join(', ');
    return `<p class="muted lines">${esc(t('dock.cannot', { action, reason }))}</p>`;
  }).join('');
}

// The ways to go on from a limit stand above, each with a button of its own. The first way on from a question of an AI is the box below.
const lookOf = ({ id }, at, { kind, why }) => [kind === 'limit_wait' ? 'bare' : at === 0 && id !== 'abort' && why !== 'stopped' && 'go', id === 'abort' && 'bad'].filter(Boolean).join(' ');

// Whose stop it is, where the line above the cards does not tell
function ownerHtml(run, stop, isMixed) {
  const { nodeId, taskId, pause } = stop;
  const title = planTasksOf(run, nodeId).find(({ id }) => id === taskId)?.title;
  const task = () => factsHtml([factHtml(t('table.task'), [`<b>${esc(taskId)}</b>`, title && esc(title)].filter(Boolean).join(' '))]);
  const owner = taskId !== undefined ? task() : isMixed ? `<p class="ask-title">${esc(titleOf(run, stop))}</p>` : '';
  return owner + (isMixed && pause.judging ? `<p class="muted">${esc(t('dock.judging'))}</p>` : '');
}

function taskNote({ step }) {
  const goesOn = taskList(step).some(({ status, pause }) => !pause && AT_WORK.includes(status));
  return dotted([goesOn && t('dock.others'), t('dock.abortNote')]);
}

const detailsHtml = (key, { nodeId = '' } = {}) => `<button class="txt" type="button" data-details="${esc(nodeId)}">${esc(t(key))}</button>`;

// Skipping the step that pushes first shows what would stay where it is.
const asksFirst = (run, nodeId, action) => (action.id === 'skip' && !action.blocked && isPush(nodeOf(run.definition, nodeId)) ? { ...action, id: 'askLeave' } : action);

function actionsOf(run, stop, all) {
  if (stop.taskId === undefined && isLeaving(run, stop)) return leaveActions(run, stop);
  if (isPushApproval(run, stop)) return pushActions(run, stop);
  if (stop.pause.kind === 'approve') return [{ id: 'approve', label: t('act.approve') }, { id: 'fix', label: t('fix.open') }];
  return all.filter(({ id }) => !ELSEWHERE.includes(id)).map((action) => asksFirst(run, stop.nodeId, action));
}

function stopHtml(run, stop, isMixed) {
  const { nodeId, taskId, pause, step } = stop;
  const isTask = taskId !== undefined;
  const isApproval = pause.kind === 'approve';
  const all = isTask ? taskPauseActions(run, step, taskId) : pauseActions(step, run);
  const release = all.find(({ id }) => id === 'release');
  const actions = actionsOf(run, stop, all);
  const opinion = pause.opinion ? `<p class="lines">${esc(t('dock.opinion', { ...pause.opinion, decision: actionName(pause.opinion.decision) }))}</p>` : '';
  const again = actions.some(({ id, blocked }) => id === 'retry' && !blocked) && mayAskAgain(run, stop) ? `<p class="muted">${esc(t('push.retryAsks'))}</p>` : '';
  const back = actions.find(({ id }) => id === 'fixChosen');
  const nextOf = () => (back ? againText(run, nodeId, back.reworkTo) : nextText(run, nodeId, 'dock.approveNext'));
  const next = isApproval || isTask ? `<span class="muted next">${isApproval ? esc(nextOf()) : ''}</span>` : '';
  const acts = isApproval && isFixing(run.id, pause.visit) ? '' : `<div class="acts">${actions.map((action, at) => buttonHtml(action, lookOf(action, at, pause), stop)).join('')}${release ? detailsHtml('dock.toRelease', release) : ''}${next}</div>`;
  // On a phone these may take more of the screen: see css/run.css.
  const isTall = isPushApproval(run, stop) || (!isApproval && nodeOf(run.definition, nodeId)?.kind === 'job');
  return `<div class="ask${isTall ? ' tall' : ''}" data-stop="${esc(waitKey(run.id, stop))}"${isTask ? ` data-task="${esc(taskId)}"` : ''}>${ownerHtml(run, stop, isMixed)}${STOPS[pause.kind](run, stop)}${!isTask && isLeaving(run, stop) ? leaveHtml(run, stop) : ''}${opinion}${again}${blockedHtml(actions)}${acts}</div>`;
}

// finish is there only of a run that is done and has a push step, and its stages tell what became of the push.
function endedHtml(run, finish) {
  const result = ['done', 'cancelled'].includes(run.status) ? run.status : 'aborted';
  const release = runActions(run).find(({ id }) => id === 'release');
  const report = run.artifacts.findLast(({ kind }) => kind === 'report');
  const letBe = keptGroupsOf(run).reduce((sum, { items }) => sum + items.length, 0);
  return `<div class="ended${finish ? ' finish' : ''}"${finish ? ` data-stop="${esc(finishKey(run.id))}"` : ''}><b>${esc(finish ? finishTitle(finish.title) : t(`dock.ended.${result}`))}</b><span class="muted num">${esc(formatDuration(run.finishedAt - run.createdAt))}</span>${finish ? finishHtml(run, finish) : ''}`
    + `<span class="ended-acts">${report ? `<button class="txt" type="button" data-doc="${esc(report.id)}">${esc(t('dock.readReport'))}</button>` : ''}`
    + `${letBe ? `<button class="txt" type="button" data-kept>${esc(t('dock.kept', { n: letBe }))}</button>` : ''}`
    + `${state.runs[run.id]?.shown ? `<button class="txt" type="button" data-act="close">${esc(t('dock.closeCard'))}</button>` : ''}`
    + `${hasLeftovers(run) ? detailsHtml('dock.toCleanup') : ''}${release ? detailsHtml('dock.toRelease', release) : ''}</span>${finish ? '' : endedPushHtml(run)}${pullHtml(run)}</div>`;
}

// The chat step that is current: visit is there while it waits for the person, who names the AI that is answering.
// The AI of an AI task asks only by stopping, and is answered in the same box.
function talkOf(run, stop) {
  if (stop?.pause.kind === 'job' && stop.pause.why === 'stopped') return { nodeId: stop.nodeId, visit: stop.pause.visit, isJob: true, asksAgain: mayAskAgain(run, stop) };
  if (stop) return stop.pause.kind === 'chat' ? { nodeId: stop.nodeId, visit: stop.pause.visit } : null;
  const node = nodeOf(run.definition, run.current);
  const step = run.steps[run.current];
  if (run.finishedAt !== undefined || node?.kind !== 'chat' || step.status !== 'running') return null;
  // Once it is confirmed the AI writes the document, and nothing more is said.
  if (run.decisions.some(({ nodeId, action, active, at }) => nodeId === node.id && action === 'confirm' && active && at >= step.startedAt)) return null;
  // Its call is the current one until the answer is saved, also once the call has ended.
  const calls = step.attempts.filter(({ side }) => !side);
  const who = calls.findLast(({ id }) => step.currentAttemptIds?.includes(id)) ?? calls.findLast(({ termination }) => termination === 'running') ?? rolesOfNode(node)[0];
  return { nodeId: node.id, who: who ? roleText(who) : stepLabel(run, node.id) };
}

function drawError(runId) {
  const card = state.runs[runId];
  const text = state.runErrors[runId] ?? (card ? closeErrorOf(card) : '');
  $('#runError').hidden = !text;
  setText($('#runError'), text);
}

function drawWait(run, stops, talk) {
  const mine = stops.filter(({ pause }) => !pause.judging);
  const isMine = mine.length > 0;
  $('#runWait').hidden = !isMine;
  setText($('#runWaitTitle'), mine.length > 1 ? t('dock.several', { n: mine.length }) : isMine ? titleOf(run, mine[0]) : '');
  const since = $('#runSince');
  const sending = isMine && state.connected && isAnswering(run.id);
  since.classList.toggle('num', !sending);
  if (sending) {
    delete since.dataset.wait;
    setText(since, t('dock.sending'));
  } else {
    since.dataset.wait = isMine ? Math.min(...mine.map(({ pause }) => pause.since ?? run.updatedAt)) : '';
    refreshTimes(since, Date.now());
  }

  const isBusy = run !== null && run.finishedAt === undefined && !stops.length && !talk;
  const isJudged = stops.length > 0 && !isMine;
  const question = questionBeingAnswered(run);
  const isAsking = run !== null && !question && state.connected && isSendingQuestion(run.id);
  $('#runQuiet').hidden = !isBusy && !isJudged && !question && !isAsking;
  const doing = question ? t('ask.answering', { who: roleText(question) }) : isAsking ? t('dock.sending')
    : isBusy ? dotted([t('dock.busy'), run.current && stepLabel(run, run.current)]) : '';
  setText($('#runDoing'), isJudged ? t('dock.judging') : doing);
  const startedAt = question ? question.at : isBusy ? run.steps[run.current]?.startedAt : undefined;
  $('#runBusySince').hidden = startedAt === undefined;
  $('#runBusySince').dataset.wait = startedAt ?? '';
  refreshTimes($('#runBusySince'), Date.now());
  countSeconds(question !== undefined);
}

// An answer often takes only seconds, too short for the times that are drawn anew twice a minute.
function countSeconds(on) {
  if (on === (state.askTimer !== null)) return;
  if (!on) clearInterval(state.askTimer);
  state.askTimer = on ? setInterval(() => refreshTimes($('#runBusySince'), Date.now()), 1000) : null;
}

// Drawn anew, the open list of a select would close and text would be broken off. What has changed comes once the focus leaves the card: see initPicks().
const isPicking = (card) => document.activeElement?.matches('select, textarea') === true && card.contains(document.activeElement);

function drawCards(run, stops) {
  const isMixed = new Set(stops.map(({ pause }) => pause.judging === true)).size > 1;
  const items = run?.finishedAt !== undefined ? [['ended', () => endedHtml(run, state.fullRuns[run.id].finish)]]
    : stops.filter(({ pause }) => STOPS[pause.kind]).map((stop) => [waitKey(run.id, stop), () => stopHtml(run, stop, isMixed)]);
  keyed($('#runCards'), items, { key: ([key]) => key, html: ([, html]) => html(), busy: isPicking });
  for (const stop of stops) {
    const card = cardOf(waitKey(run.id, stop));
    // It changes with the other tasks. Made anew for it, all the cards would go and with them the place that was scrolled to.
    if (stop.taskId !== undefined) setText(card.querySelector('.next'), taskNote(stop));
    if (stop.pause.kind === 'limit_wait') fillPicks(card, limitOf(run, stop));
    if (stop.pause.kind === 'needs_person') fillNeed(card, state.needTexts[card.dataset.stop]);
    if (stop.pause.kind === 'conductor_ask') fillRulings(card, stop.pause, state.rulingPicks[card.dataset.stop], state.repeatsOpen[card.dataset.stop]);
  }
}

const cardOf = (key) => [...$('#runCards').children].find(({ dataset }) => dataset.stop === key);
const askedOf = (run, card) => stopsOf(run).find((stop) => waitKey(run.id, stop) === card.dataset.stop)?.pause;

function isReady(run, act, card) {
  if (act === 'use') return picksOf(card).length > 0;
  return act !== 'rule_findings' || rulingsReady(askedOf(run, card), state.rulingPicks[card.dataset.stop]);
}

function drawButtons(run) {
  const off = !run || isOff(run.id);
  for (const button of $('#runCards').querySelectorAll('[data-act], [data-rule], [data-choice]')) {
    const { act, visit, blocked } = button.dataset;
    if (act === 'abort') drawArmed(button, abortKey(run.id, visit), 'act.abort', 'act.abortConfirm');
    lock(button, off || blocked !== undefined || !isReady(run, act, button.closest('.ask')));
  }
  const cancel = $('#runCancel');
  cancel.hidden = !run || run.finishedAt !== undefined;
  drawArmed(cancel, cancelKey(run?.id), 'act.cancel', 'talk.cancelConfirm');
  lock(cancel, off);
}

function drawSay(run, talk) {
  $('#sayBox').hidden = !talk;
  if (!talk) return;
  const { nodeId, visit, isJob = false, asksAgain } = talk;
  const key = talkKey(run.id);
  drawDraft($('#sayInput'), key);
  const { photos = [], photoNotices } = state.drafts[key] ?? {};
  drawPhotos($('#sayBox'), photos, { notices: photoNotices });
  const text = draftOf(key).trim();
  const isUnsent = text !== '' || photos.length > 0;
  const next = isJob ? t(asksAgain ? 'dock.jobAnswerAsks' : 'dock.jobAnswerNote') : isUnsent ? unsentNote(text) : nextText(run, nodeId, 'dock.confirmNext');
  setText($('#sayNext'), visit === undefined ? t('dock.answering', talk) : next);
  $('#sayConfirm').hidden = isJob;
  setText($('#saySend'), t(isJob ? 'act.job_answer' : 'box.send'));
  $('#saySend').dataset.via = isJob ? 'job' : '';
  for (const button of [$('#sayConfirm'), $('#saySend')]) {
    Object.assign(button.dataset, { node: nodeId, visit: visit ?? '' });
    // The hub takes photos alone as a message of a talk, but not as an answer to an AI task.
    lock(button, visit === undefined || isOff(run.id) || (button.id === 'sayConfirm' ? isUnsent : !photosReady(photos) || (isJob && !text)));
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
  const reworkTo = steps.includes(fix?.reworkTo) ? fix.reworkTo : defaultReworkTo(run, nodeId);
  const select = $('#fixTo');
  keyed(select, steps, { key: (id) => id, html: (id) => `<option value="${esc(id)}">${esc(stepLabel(run, id))}</option>` });
  if (reworkTo !== undefined && select.value !== reworkTo) select.value = reworkTo;
  setText($('#fixAgain'), againText(run, nodeId, reworkTo));
  Object.assign($('#fixSend').dataset, { node: nodeId, visit, version: artifactVersion });
  const photos = fix?.photos ?? [];
  drawPhotos(box, photos, { notices: fix?.photoNotices });
  lock($('#fixSend'), isOff(run.id) || !text.trim() || reworkTo === undefined || !photosReady(photos));
}

// A card that is drawn anew for the same wait, as one of a limit is when the usage changes, has the same buttons.
function sameButton({ dataset }, card) {
  const name = ['act', 'show', 'choice'].find((one) => dataset[one]);
  const about = name && `[data-${name}="${dataset[name]}"]`;
  return card && about && cardOf(card.dataset.stop)?.querySelector(about);
}

function drawDock() {
  const run = chosenRun();
  const dock = $('#runDock');
  const cards = $('#runCards');
  const before = [...cards.children];
  const held = [document.activeElement, state.lockedFocus].find((el) => el && dock.contains(el));

  const stops = run ? stopsOf(run) : [];
  const stop = stops.find(({ taskId }) => taskId === undefined) ?? null;
  const talk = run && talkOf(run, stop);
  watchPush(run, stop);
  drawError(run?.id);
  drawWait(run, stops, talk);
  drawCards(run, stops);
  drawButtons(run);
  drawSay(run, talk);
  drawAsk(run);
  drawFix();

  // Also where the buttons stay the same elements: Confirm would confirm the answer that has come in this moment.
  const asked = run?.questions?.at(-1);
  const shown = JSON.stringify([run?.id, stops.map(({ pause }) => pause.visit), talk?.visit, $('#fixBox').hidden, asked?.id, asked?.status]);
  const isSame = state.runDockShown === shown && before.length === cards.children.length && before.every((card, at) => card === cards.children[at]);
  state.runDockShown = shown;
  if (!isSame) restClicks('run');
  if (held && (!held.isConnected || held.closest('[hidden]')) && !state.reader) {
    const again = sameButton(held, held.closest('.ask, .finish'));
    state.lockedFocus = null;
    (again && !again.disabled ? again : dock).focus({ preventScroll: true });
    // It gets the focus with the lock gone, unless the person has gone on.
    if (again?.disabled) state.lockedFocus = again;
  }
}

export const cancelKey = (runId) => `${runId} cancel`;
const abortKey = (runId, visit) => `${runId} abort ${visit}`;

export function drawArmed(button, key, label, question) {
  const isArmed = state.armed?.key === key;
  button.classList.toggle('armed', isArmed);
  setText(button, t(isArmed ? question : label));
}

// True for the second press on what asks once more.
export function isConfirmed(key) {
  const now = Date.now();
  const step = closeStep(state.armed?.key === key ? state.armed.at : null, now);
  if (step === 'wait') return false;
  const armed = step === 'arm' ? { key, at: now } : null;
  // The question is longer than the label, so the buttons after it move.
  const changed = () => { restClicks('run'); refresh('runDock', 'reader'); };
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

function sendText({ node, visit, via }) {
  const runId = state.selectedRun;
  const at = [runId, node, Number(visit)];
  return sendDraft(talkKey(runId), (text, photos) => (via === 'job'
    ? decide(...at, 'job_answer', { comment: text, ...(photos.length && { photos }) }) : say(...at, text, photos)));
}

// Refused, it is because something there has changed, or may have.
async function approve(at, approved, seen) {
  const taken = await decide(...at, 'approve', { ...approved, ...(seen !== undefined && { seen: JSON.parse(seen) }) });
  if (!taken && seen !== undefined) readPushAgain();
  return taken;
}

// The visit and the version are those that the button was drawn with, and not what the run has come to since.
export async function pressAnswer(target, runId) {
  const button = target.closest('button');
  if (!button) return;
  const { act, via, doc, details, kept, node, task, visit, version, rule, show, seen, choice, choices, rework } = button.dataset;
  const card = button.closest('.ask, .finish');
  const page = shownPage();
  const at = [runId, node, Number(visit)];
  const approved = { artifactVersion: Number(version), ...(choices !== undefined && { choices: JSON.parse(choices) }) };
  // Only over the document that was decided on: another one can have been opened since.
  const leavePage = (taken) => { if (taken && page && shownPage() === page) closeReader(); };
  if (doc !== undefined) openReader({ kind: 'doc', runId, artifactId: doc });
  else if (details !== undefined) openReader({ kind: 'run', runId, nodeId: details || undefined, part: '#detailFolder' });
  else if (kept !== undefined) openReader({ kind: 'kept', runId });
  else if (rule !== undefined) pickRuling(card, button);
  else if (choice !== undefined) pickChoice(card.dataset.stop, choice);
  else if (show !== undefined) togglePushPart(card.dataset.stop, show);
  else if (act === 'readPush') readPushAgain();
  else if (act === 'askLeave') askLeave(card.dataset.stop);
  else if (act === 'keepPush') askLeave(null);
  else if (act === 'fix') openFix(runId);
  else if (act === 'closeFix') closeFix(runId);
  else if (act === 'fixChosen') void decide(...at, 'reject', { ...approved, reworkTo: rework });
  else if (act === 'approve') leavePage(await approve(at, approved, seen));
  else if (act === 'sendFix') {
    const { text: comment, photos = [], photoNotices = [] } = state.fixes[runId];
    const ids = idsOf(photos);
    const taken = await decide(...at, 'reject', { ...approved, comment, reworkTo: $('#fixTo').value, ...(ids.length && { photos: ids }) });
    if (taken) {
      const { text: currentText, photos: currentPhotos = [], photoNotices: currentNotices = [] } = state.fixes[runId];
      const text = unsent(currentText, comment);
      const left = withoutSent(currentPhotos, ids);
      const notices = currentNotices.filter((notice) => !photoNotices.includes(notice));
      if (text || left.length || notices.length) state.fixes[runId] = {
        text, open: false, ...(left.length && { photos: left }), ...(notices.length && { photoNotices: notices }),
      };
      else delete state.fixes[runId];
    }
    refresh('runDock', 'reader');
    leavePage(taken);
  } else if (act === 'say') void sendText(button.dataset);
  else if (act === 'confirm') void confirmTalk(...at);
  else if (['ask', 'stopAsk', 'askAgain'].includes(act)) pressAsk(act);
  else if (act === 'close') closeCard(runId);
  else if (act === 'abort' && !isConfirmed(abortKey(runId, visit))) return;
  else if (act === 'use') void chooseLimit(...at, { action: act, picks: picksOf(card) }, task);
  else if (act === 'ignore') void chooseLimit(...at, { action: act }, task);
  else if (act === 'tell') void tell(at, task, card.dataset.stop);
  else if (act === 'rule_findings') void decide(...at, act, { taskId: task, rulings: rulingsOf(runId, card) });
  else if (via === 'decision') void decide(...at, act, { taskId: task });
  else if (via === 'resolve') void resolvePause(...at, act, task);
}

async function tell(at, taskId, stop) {
  const comment = (state.needTexts[stop] ?? '').trim();
  if (await decide(...at, 'tell', { taskId, ...(comment && { comment }) })) delete state.needTexts[stop];
}

function pickRuling(card, button) {
  const { stop } = card.dataset;
  const { rule, change } = button.dataset;
  state.rulingPicks[stop] = { ...state.rulingPicks[stop], [change ?? button.parentElement.dataset.finding]: rule };
  refresh('runDock');
  if (change === undefined) return;
  button.nextElementSibling.querySelector('[data-rule="fix"]').focus({ preventScroll: true });
  restClicks('run');
}

function pickChoice(stop, pressed) {
  const [id, choice] = pressed.split(':');
  state.pushPicks[stop] = { ...state.pushPicks[stop], [id]: choice };
  refresh('runDock');
}

function toggleRepeats(event) {
  const summary = event.target.closest('.repeats > summary');
  if (!summary) return;
  // The card can be drawn anew, so whether it is open is kept here and not by the element.
  event.preventDefault();
  const { stop } = summary.closest('.ask').dataset;
  state.repeatsOpen[stop] = !state.repeatsOpen[stop];
  refresh('runDock');
  restClicks('run');
}

function rulingsOf(runId, card) {
  const pause = askedOf(state.fullRuns[runId].run, card);
  return Object.fromEntries(pause.findings.map(({ id }) => [id, rulingValue(pause, state.rulingPicks[card.dataset.stop], id)]));
}

function switchAuto(box) {
  const isOn = box.checked;
  // It shows what the hub has, which changes only with its answer.
  box.checked = !isOn;
  const { node, visit, task } = box.closest('.ask').querySelector('[data-act="recheck"]').dataset;
  void chooseLimit(state.selectedRun, node, Number(visit), { action: 'auto', on: isOn }, task);
}

function initPicks() {
  const cards = $('#runCards');
  cards.addEventListener('click', toggleRepeats);
  cards.addEventListener('input', ({ target }) => {
    if (target.matches('[data-need]')) state.needTexts[target.closest('.ask').dataset.stop] = target.value;
  });
  cards.addEventListener('change', ({ target }) => {
    if (target.matches('[data-need]')) return;
    if (target.dataset.act === 'auto') return switchAuto(target);
    const { stop } = target.closest('.ask').dataset;
    state.limitPicks[stop] = { ...state.limitPicks[stop], [target.dataset.roles]: target.value };
    refresh('runDock');
  });
  // Like guardClicks() for the buttons. Called off here, a press of the box or of its label changes nothing.
  cards.addEventListener('click', (event) => {
    if (event.target.closest('.check') && isOutdated('run', event)) event.preventDefault();
  }, true);
  // Within the card the focus goes to the button that is being pressed, which has to stay. Afterwards, as drawing a card
  // can itself take the focus out of it.
  cards.addEventListener('focusout', ({ target, relatedTarget }) => {
    if (!target.closest('.ask')?.contains(relatedTarget)) queueMicrotask(() => refresh('runDock'));
  });
  on('usage_limits', () => refresh('runDock'));
}

function initFix() {
  const writtenRun = () => (approvalOfPage(shownPage()) ? shownPage().runId : state.selectedRun);
  const change = (what) => {
    const runId = writtenRun();
    state.fixes[runId] = { ...state.fixes[runId], ...what };
    drawFix();
  };
  $('#fixBox').addEventListener('click', (event) => takePhotoClick(event, fixPlace(writtenRun())));
  $('#fixInput').addEventListener('input', ({ target }) => change({ text: target.value }));
  $('#fixTo').addEventListener('change', ({ target }) => change({ reworkTo: target.value }));
}

function initSay() {
  const button = $('#saySend');
  initDraft($('#sayInput'), button, { act: 'say', keyOf: talkKey, press: () => void sendText(button.dataset) });
  $('#sayBox').addEventListener('click', (event) => takePhotoClick(event, talkPlace(state.selectedRun)));
}

export function initRunDock() {
  register('runDock', drawDock);
  onView('run', () => restClicks('run'));
  // A choice sends nothing, and the card is drawn anew after each: several are pressed in a row.
  guardClicks('run', $('#runDock'), (target) => void pressAnswer(target, state.selectedRun), '[data-choice]');
  // What is above the cards, and a window of another size, move their buttons.
  const moved = new ResizeObserver(() => restClicks('run'));
  for (const el of [$('#runView'), $('#runCards')]) moved.observe(el);
  $('#runCancel').addEventListener('click', () => {
    const runId = state.selectedRun;
    if (isConfirmed(cancelKey(runId))) void cancelRun(runId);
  });
  initPush();
  initFix();
  initSay();
  initAsk();
  initPicks();
}
