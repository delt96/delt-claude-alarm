import { copyOf, isPush, nodeOf, pushJobAfter, retestJobBefore } from './flow-model.js';
import { t } from './i18n.js';
import { refresh } from './render.js';
import { request, wordsOf } from './request.js';
import { findingHtml, waitKey } from './run-limits.js';
import { dotted, factHtml, factsHtml, toneHtml } from './run-view.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';
import { onView } from './views.js';

const COMMIT_SHOWN = 8;
const COMMITS_MAX = 50;
// Looking at a document over the run and coming back is not worth another read of the remotes.
const FRESH_MS = 10_000;
const PUSH_TONES = { pushed: 'done', not_pushed: 'fail' };

const lines = (rows) => rows.filter(Boolean).join('<br>');
const muted = (text) => toneHtml('muted', text);
const note = (text) => toneHtml('note', text);
const reposOf = (run) => run.repos?.map(({ repoId }) => repoId) ?? [run.repoId];
const shortHtml = (hash) => `<code>${esc(hash.slice(0, COMMIT_SHOWN))}</code>`;
const readableHtml = (artifactId, label) => `<button class="txt" type="button" data-doc="${esc(artifactId)}">${esc(label)}</button>`;
const namesOf = (push, status) => push.filter((one) => one.status === status).map(({ repoId }) => repoId).join(', ');
const withNote = (text, more) => (more ? `${text} (${more})` : text);

export const isPushApproval = (run, { nodeId, pause }) => pause.kind === 'approve' && pushJobAfter(run.definition, nodeId) !== null;

function reviewText({ verdict, findings, noReviewer }) {
  if (noReviewer) return t('push.review.none');
  if (verdict === 'none') return '';
  return verdict === 'left' ? t('push.review.left', { n: findings }) : t(findings > 0 ? 'push.review.passWith' : 'push.review.pass', { n: findings });
}

function mergeHtml(run, { merges, review }, isPushing) {
  // Nobody reviews what the step that pushes has merged, and its result says no more than that there was no review.
  const told = reviewText(review) || (isPushing ? t('push.review.none') : '');
  const rows = reposOf(run).map((repoId) => {
    const { merged = false, conflicts = 0, took } = merges.find((one) => one.repoId === repoId) ?? {};
    // took.commits has only the first of them.
    const unseen = took?.unseen ?? 0;
    const solved = conflicts > 0 ? note([t('push.solved', { n: conflicts }), told].filter(Boolean).join(', '))
      : muted(t(merged ? 'push.noConflict' : 'push.nothingMerged'));
    return `${esc(repoId)} ${solved}${unseen > 0 ? ` · ${note(t('push.unseen', { n: unseen }))}` : ''}`;
  });
  const isTold = merges.some(({ conflicts }) => conflicts > 0);
  return lines([...rows, told && !isTold && !isPushing && note(t('push.moreChanged', { review: told }))]);
}

function commitsHtml(commits, count = commits.length) {
  const rows = commits.slice(0, COMMITS_MAX).map(({ hash, subject }) => `<li>${shortHtml(hash)} ${esc(subject)}</li>`);
  if (count > rows.length) rows.push(`<li>${esc(t('dock.strayMore', { n: count - rows.length }))}</li>`);
  return `<ul class="commits">${rows.join('')}</ul>`;
}

const unapprovedHtml = ({ unapproved = [] }) => (unapproved.length ? commitsHtml(unapproved) : '');

// After the approval nobody looks at what the step that pushes adds by itself.
function madeHtml({ repoId, made: { commits, count, edited } }) {
  return `<div>${esc(repoId)} ${count > 0 ? note(t('push.madeCommits', { n: count })) : ''}</div>${count > 0 ? commitsHtml(commits, count) : ''}`
    + (edited ? `<div>${note(t('push.madeEdit'))}</div>` : '');
}

// Whatever was not run stands with what the AI could not check, so that nothing of it reads as passed.
function testsHtml(run, { tests, unchecked }) {
  const nameOf = ({ repoId, name }) => (run.repos ? `${repoId}: ${name}` : name);
  const of = (result) => tests.filter((test) => test.result === result);
  const [failed, passed] = [of('fail'), of('pass')];
  const unknown = [
    ...of('not_run').map((test) => esc(withNote(nameOf(test), test.note))),
    ...unchecked.map(({ repoId, item, how }) => esc(nameOf({ repoId, name: item })) + (how.trim() ? ` ${muted(t('push.how', { how }))}` : '')),
  ];
  return lines([
    failed.length > 0 && toneHtml('bad', t('push.failed', { n: failed.length })),
    ...failed.map((test) => esc(withNote(nameOf(test), test.note))),
    passed.length > 0 && `${esc(t('push.passed', { n: passed.length }))} ${muted(passed.map(nameOf).join(', '))}`,
    unknown.length > 0 && note(t('push.unknown', { n: unknown.length })),
    ...unknown,
  ]) || note(t('push.noTests'));
}

// result: the document of the step, or nothing while there is only the answer. copyId is there for a document that can be opened.
export const documentsOf = (run, result, answer) =>
  answer.documents.map(({ title, path }) => ({ title, path, copyId: result && copyOf(run, result, path)?.id }));

function documentsHtml(documents) {
  return lines(documents.map(({ title, path, copyId }) => (copyId === undefined
    ? `${title.trim() ? `${esc(title)} ` : ''}<code>${esc(path)}</code>` : readableHtml(copyId, title.trim() || path))));
}

/** What the AI had said last, which the hub keeps with what was decided then. */
export function askedHtml(run, { reason, tests = [] } = {}) {
  const said = [tests.length > 0 && testsHtml(run, { tests, unchecked: [] }), reason?.trim() && `<span class="lines">${esc(reason)}</span>`].filter(Boolean);
  // The hub keeps a reason only of an answer that had stopped.
  return said.length ? factHtml(t(reason === null ? 'push.askedDone' : 'push.asked'), lines(said)) : '';
}

// older: a note that stands above what the result says, or nothing
function resultParts(run, result, documents, { isPushing = false, readId, older } = {}) {
  // Without merges the hub has not looked at the work yet.
  const { answer, merges, review = { verdict: 'none', findings: 0 } } = result;
  const hasTests = answer.tests.length + answer.unchecked.length > 0;
  const made = merges?.filter((one) => one.made && (one.made.count > 0 || one.made.edited)) ?? [];
  const isTestDoc = !isPushing && documents.length === 1 && documents[0].copyId !== undefined;
  return {
    main: merges && (!isPushing || merges.some(({ merged }) => merged)) && factHtml(t('push.main'), lines([older, mergeHtml(run, { merges, review }, isPushing)]), readId === undefined ? '' : readableHtml(readId, t('dock.read'))),
    made: made.length > 0 && factHtml(t('push.made'), made.map(madeHtml).join('')),
    tests: (hasTests || (merges && !isPushing)) && factHtml(t('push.tests'), lines([older, testsHtml(run, answer)]), isTestDoc ? readableHtml(documents[0].copyId, t('push.testDoc')) : ''),
    docs: documents.length > 0 && !isTestDoc && factHtml(t('push.docs'), documentsHtml(documents)),
  };
}

function pushTableHtml(push, answer) {
  const rows = push.map(({ repoId, status, head, error, unapproved = [] }) => `<tr><td>${esc(repoId)}</td><td><span class="tag ${PUSH_TONES[status] ?? ''}">${esc(t(`push.status.${status}`))}</span>`
    + `${status === 'unread' && error ? ` ${muted(error)}` : ''}${unapproved.length ? `<div>${note(t('push.unapproved', { n: unapproved.length }))}</div>${commitsHtml(unapproved)}` : ''}</td><td class="n num">${esc(head.slice(0, COMMIT_SHOWN))}</td></tr>`);
  const missing = namesOf(push, 'not_pushed');
  const head = ['past.repo', 'push.target', 'table.commit'].map((name) => `<th>${esc(t(name))}</th>`).join('');
  return `<div class="pushed"><b>${esc(t('push.checked'))}</b><table class="tasks"><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table>`
    + `${missing && answer.status === 'done' ? `<p>${toneHtml('bad', t('push.differs', { repos: missing }))}</p>` : ''}</div>`;
}

/** Below the answer of an AI task in the conversation */
export function jobResultHtml(run, entry, documents) {
  const { nodeId, answer, push = [] } = entry;
  const isPushing = isPush(nodeOf(run.definition, nodeId));
  const unread = !isPushing && namesOf(push, 'unread');
  const early = isPushing ? [] : push.filter(({ unapproved = [] }) => unapproved.length > 0);
  const rows = [...Object.values(resultParts(run, entry, documents, { isPushing })), early.length > 0 && factHtml(t('push.early'), lines(early.map((one) => earlyHtml(run, one)))), unread && factHtml(t('push.target'), note(t('push.remoteUnread', { repos: unread })))].filter(Boolean);
  return (rows.length ? factsHtml(rows) : '') + (isPushing && push.length ? pushTableHtml(push, answer) : '');
}

// The step statuses of a run that was ended there. A step that has failed stays failed.
const CUT = ['cancelled', 'aborted', 'failed'];

// What stayed undone, or was not seen, in an AI task that has stopped or ended before it was done: [tone, text]
export function undoneNotes(run, nodeId, { withWhy = false } = {}) {
  const step = run.steps[nodeId];
  const isPushing = isPush(nodeOf(run.definition, nodeId));
  const isSkipped = step?.status === 'skipped';
  const isOver = isSkipped || CUT.includes(step?.status) || ['failure', 'recovery', 'repo_changed'].includes(step?.pause?.kind);
  // Before its first call a task has no state, and from the start of each call until the checks after it no push state.
  if (!step?.job?.push) {
    const isUnknown = step?.job ? isOver : isSkipped && isPushing;
    return isUnknown ? [['note', t('push.unchecked')]] : [];
  }
  const { push } = step.job;
  const missing = isPushing && namesOf(push, 'not_pushed');
  const unread = push.filter(({ status }) => status === 'unread').map(({ repoId, error }) => withNote(repoId, withWhy && error)).join(', ');
  return [
    ...(missing ? [['bad', t('push.leftOut', { repos: missing })]] : []),
    ...(unread ? [['note', t('push.remoteUnread', { repos: unread })]] : []),
  ];
}

export const undoneHtml = (run, nodeId, how) => undoneNotes(run, nodeId, how).map(([tone, text]) => toneHtml(tone, text));

const sizeOf = ({ commits, before, revived = [] }) => commits.length + before.length + revived.length;
const goesUp = ({ status }) => status !== 'none';

const partHtml = (title, commits) => (commits.length ? `<div>${note(t(title))}</div>${commitsHtml(commits)}` : '');

function toUpHtml(repo, isOpen) {
  const { repoId, status, commits, before, revived = [] } = repo;
  const n = sizeOf(repo);
  if (!goesUp(repo) || (status === 'pushed' && n === 0)) return `<div>${esc(repoId)} ${muted(t(`push.status.${status}`))}</div>`;
  const told = dotted([`${esc(repoId)} ${esc(t('detail.repoCommits', { n }))}`, before.length > 0 && note(t('push.before', { n: before.length })),
    revived.length > 0 && note(t('push.revivedIn', { n: revived.length }))]);
  return `<div>${told}</div>${isOpen ? commitsHtml(commits) + partHtml('push.beforeTitle', before) + partHtml('push.revivedTitle', revived) : ''}`;
}

const showHtml = (part, isOpen) => `<button class="txt" type="button" data-show="${part}" aria-expanded="${isOpen}">${esc(t(isOpen ? 'push.hide' : 'push.show'))}</button>`;
const againHtml = () => `<button class="txt" type="button" data-act="readPush">${esc(t('talk.again'))}</button>`;

const previewOf = (key) => (state.pushPreview?.key === key ? state.pushPreview : null);

function unreadPreviewHtml(preview) {
  return preview?.error ? factHtml(t('push.commits'), toneHtml('bad', t('push.unreadable', { reason: wordsOf(preview.error) })), againHtml())
    : factHtml(t('push.commits'), muted(t('push.reading')));
}

function unfinishedHtml(run, { repoId, unfinished: { merging, files, fileCount } }) {
  const { worktree } = run.repos?.find((repo) => repo.repoId === repoId) ?? run;
  const more = fileCount - files.length;
  return lines([
    `<b>${esc(repoId)}</b> <code>${esc(worktree ?? '')}</code>`,
    merging && toneHtml('bad', t('push.merging')),
    ...files.map((file) => `<code>${esc(file)}</code>`),
    more > 0 && esc(t('dock.strayMore', { n: more })),
  ]);
}

const isLeft = ({ unfinished }) => unfinished !== undefined;
const unfinishedRow = (run, repos, wayOut = '', button = '') => repos.some(isLeft)
  && factHtml(t('push.unfinished'), lines([...repos.filter(isLeft).map((repo) => unfinishedHtml(run, repo)), wayOut]), button);

// Going back to the implementation does not end a merge: it would stop before its first call.
function wayOutHtml({ retest, repos }) {
  const isMerging = repos.some(({ unfinished }) => unfinished?.merging);
  if (retest !== null) return note(t(isMerging ? 'push.unfinishedRetest' : 'push.unfinishedEither'));
  return note(t(isMerging ? 'push.unfinishedMerge' : 'push.unfinishedFix'));
}

// What the remotes have done since, or did not tell: each speaks against approving at once.
function remoteNews({ repos }, open = {}) {
  const listed = (name, part, count, commitsOf, of) => {
    const own = of.filter((repo) => commitsOf(repo).length > 0);
    const html = own.map((repo) => `<div>${note(t(count, { repo: repo.repoId, n: commitsOf(repo).length }))}</div>${open[part] ? commitsHtml(commitsOf(repo)) : ''}`);
    return own.length > 0 && factHtml(t(name), html.join(''), showHtml(part, open[part] === true));
  };
  const up = repos.filter(goesUp);
  const unread = up.filter(({ remote }) => remote === null).map(({ repoId, error }) => `<div>${esc(repoId)} ${note(withNote(t('push.status.unread'), error))}</div>`);
  return [
    listed('push.revived', 'revived', 'push.revivedCount', ({ revived = [] }) => revived, repos),
    listed('push.moved', 'moved', 'push.newCommits', ({ newUpstream }) => newUpstream, up),
    unread.length > 0 && factHtml(t('push.target'), `${unread.join('')}<div>${muted(t('push.unreadNote'))}</div>`, againHtml()),
  ];
}

const upRow = ({ repos }, open = {}) => factHtml(
  t('push.commits'), repos.map((repo) => toUpHtml(repo, open.commits)).join(''),
  repos.some((repo) => goesUp(repo) && sizeOf(repo) > 0) ? showHtml('commits', open.commits === true) : '',
);

/** What stands beside the document that is approved, once it is counted */
export function pushSum(run, stop) {
  const repos = previewOf(waitKey(run.id, stop))?.value?.repos.filter((repo) => goesUp(repo) && sizeOf(repo) > 0) ?? [];
  return repos.length ? [t('push.repos', { n: repos.length }), t('detail.repoCommits', { n: repos.reduce((sum, repo) => sum + sizeOf(repo), 0) })] : [];
}

// Why it is asked again, and what the AI has not had yet of the person
function againRows(run, { nodeId }) {
  const last = run.decisions.findLast((decision) => decision.active && decision.nodeId === nodeId);
  const answer = run.steps[pushJobAfter(run.definition, nodeId)]?.unheard?.comment;
  return [
    ...(last?.action === 'approval_lapsed'
      ? [factHtml(t('push.lapsed'), lines((last.detail ?? '').split(/ · (?=\S+: )/).map(note))), askedHtml(run, last.asked)] : []),
    answer && factHtml(t('push.answered'), lines([`<span class="lines">${esc(answer)}</span>`, muted(t('push.answeredNote'))])),
  ];
}

// A step that was skipped after a call can have merged all the same.
function untestedRow(step) {
  if (!step?.job) return factHtml(t('push.main'), note(t('push.noTest')));
  const { fix, fixing = [] } = step.job;
  const left = fix ?? fixing;
  return factHtml(t('push.main'), lines([
    note(t('push.testCut')), left.length > 0 && note(t('push.testLeft', { n: left.length })), ...left.map(({ severity, title }) => findingHtml({ severity, title })),
  ]));
}

// The result is about the HEAD of its time. Commits can have come since, from a later step or by hand.
function olderNote({ push = [] }, preview) {
  const changed = (preview?.value?.repos ?? []).filter((repo) => goesUp(repo) && push.some(({ repoId, head }) => repoId === repo.repoId && head !== repo.head));
  return changed.length > 0 && note(t('push.older', { repos: changed.map(({ repoId }) => repoId).join(', ') }));
}

function testedParts(run, result, preview) {
  const { job } = result;
  const older = olderNote(job, preview);
  const { main, tests, docs } = resultParts(run, job, documentsOf(run, result, job.answer), { readId: result.id, older });
  const { verdict, noReviewer } = job.review;
  const mainFirst = verdict === 'left' || noReviewer === true;
  const testsFirst = Boolean(older) || job.answer.tests.some((test) => test.result === 'fail');
  return { against: [testsFirst && tests, mainFirst && main], others: [!mainFirst && main, !testsFirst && tests, docs] };
}

/**
 * The rows of an approval before a push. against: what speaks against approving, or keeps it locked, which stands above what is
 * approved. What was merged and tested is in the run, so it is there before the remotes are read.
 */
export function pushRows(run, stop) {
  const key = waitKey(run.id, stop);
  const testedIn = retestJobBefore(run.definition, stop.nodeId);
  const result = run.artifacts.findLast(({ active, nodeId, job }) => active && job && nodeId === testedIn);
  const preview = previewOf(key);
  const value = preview?.value;
  const open = state.pushOpen[key];
  const step = run.steps[testedIn];
  const untested = untestedRow(step);
  const tested = result ? testedParts(run, result, preview) : step?.job ? { against: [untested], others: [] } : { against: [], others: [untested] };
  const counted = value ? upRow(value, open) : unreadPreviewHtml(preview);
  const isBroken = !value && Boolean(preview?.error);
  return {
    against: [
      value && unfinishedRow(run, value.repos, wayOutHtml(value), againHtml()), isBroken && counted, ...againRows(run, stop),
      ...(value ? remoteNews(value, open) : []), ...tested.against,
    ].filter(Boolean),
    others: [...tested.others, !isBroken && counted].filter(Boolean),
  };
}

/** The buttons of an approval before a push. It is locked until the person has seen what it is about, and while the hub would refuse it. */
export function pushActions(run, stop) {
  const preview = previewOf(waitKey(run.id, stop));
  const value = preview?.reading ? null : preview?.value;
  const seen = value && !value.repos.some(isLeft) && Object.fromEntries(value.repos.map(({ repoId, head, remote }) => [repoId, { head, remote }]));
  return [
    { id: 'approve', label: t('act.approve'), ...(seen ? { seen } : { locked: true }) },
    ...((preview?.value?.retest ?? null) === null ? [] : [{ id: 'job_retest', label: t('act.job_retest'), via: 'decision' }]),
    { id: 'fix', label: t('fix.open') },
  ];
}

const statusRow = (push, status) => {
  const own = push.filter((one) => one.status === status);
  return own.length > 0 && factHtml(t(`push.status.${status}`), lines(own.map(({ repoId, error }) => esc(withNote(repoId, status === 'unread' && error)))));
};

function placeHtml(run, { repoId, remote }) {
  const target = run.repos ? run.repos.find((repo) => repo.repoId === repoId)?.target : run.repoGit?.target;
  const at = [target && esc(`${target.remote}/${target.branch}`), remote && shortHtml(remote)].filter(Boolean).join(' ');
  return `<b>${esc(repoId)}</b> ${at}`;
}

const earlyHtml = (run, push) => placeHtml(run, push) + unapprovedHtml(push);

/** What the remotes have when an AI task stops because a source folder has changed */
export function remoteRows(run, { nodeId, pause: { pushedEarly = [], lost = [] } }) {
  if (nodeOf(run.definition, nodeId)?.kind !== 'job') return [];
  const undone = undoneHtml(run, nodeId, { withWhy: true });
  return [
    lost.length > 0 && factHtml(t('push.lost'), lost.map((one) => lostHtml(run, [], one)).join('')),
    pushedEarly.length > 0 && factHtml(t('push.early'), lines([...pushedEarly.map((push) => earlyHtml(run, push)), muted(t('push.earlyLater'))])),
    undone.length > 0 && factHtml(t('push.target'), lines(undone)),
  ].filter(Boolean);
}

export function branchRow({ pause: { branches = [] } }) {
  const nameOf = (branch) => (branch === null ? muted(t('push.noBranch')) : `<code>${esc(branch)}</code>`);
  return branches.length > 0 && factHtml(t('push.branch'), lines(branches.map(({ repoId, from, to }) => `<b>${esc(repoId)}</b> ${nameOf(from)} → ${nameOf(to)}`)));
}

function lostHtml(run, push, { repoId, commits, count }) {
  const place = placeHtml(run, push.find((one) => one.repoId === repoId) ?? { repoId, remote: null });
  return `<div>${place} · ${note(t('detail.repoCommits', { n: count }))}</div>${commitsHtml(commits, count)}`;
}

/** What each stop of an AI task shows above its buttons */
export function jobStopHtml(run, { nodeId, step, pause: { why, reason, push = [], lost = [] } }) {
  // The stop is only about some of the remotes. Another one that could not be read must not pass in silence.
  const undone = undoneHtml(run, nodeId, { withWhy: true });
  const others = undone.length > 0 ? [factHtml(t('push.target'), lines(undone))] : [];
  if (why === 'rewritten') {
    return `${factsHtml([factHtml(t('push.lost'), lost.map((one) => lostHtml(run, push, one)).join('')), ...others])}<p class="muted">${esc(t('push.lostNote'))}</p>`;
  }
  if (why === 'pushed_early') {
    return `${factsHtml([...push.map((one) => factHtml(t('dock.repo'), earlyHtml(run, one))), ...others])}<p class="muted">${esc(t('push.earlyNote'))}</p>`;
  }
  const states = why === 'stopped' ? (step.job?.push ?? []) : push;
  // Where every remote was read and nothing is up, the states say nothing about a question of the AI.
  const isTold = why === 'not_pushed' || states.some(({ status }) => status === 'pushed' || status === 'unread');
  return factsHtml([
    why === 'stopped' && factHtml(t('dock.reason'), `<span class="lines">${esc(reason ?? '')}</span>`),
    ...(isTold ? ['not_pushed', 'unread', 'pushed', 'none'].map((status) => statusRow(states, status)) : []),
  ].filter(Boolean));
}

/**
 * Whether the hub compares the repositories before the next call of the push, and asks for the approval again when they have changed.
 * After a call that the hub died in, it has nothing to compare them with. A failure after a whole answer has only the checks done again.
 */
export function mayAskAgain(run, { nodeId, step: { job }, pause }) {
  if (!isPush(nodeOf(run.definition, nodeId))) return false;
  if (job === undefined) return true;
  return job.leftAt !== undefined && (pause.kind === 'job' || !job.answer || job.fix !== undefined || job.resume !== undefined);
}

/** What stays where it is when the step that pushes is left out */
export function leaveHtml(run, stop) {
  const preview = previewOf(waitKey(run.id, stop));
  const left = preview?.value?.repos.filter((repo) => goesUp(repo) && repo.status !== 'pushed');
  const uncommitted = preview?.value && unfinishedRow(run, preview.value.repos);
  if (left?.length === 0) return `<p>${esc(t('push.nothingLeft'))}</p>${uncommitted ? factsHtml([uncommitted]) : ''}`;
  // The card of a failure has told it above.
  const known = preview?.error && stop.pause.kind === 'job' ? undoneHtml(run, stop.nodeId).map((text) => `<p>${text}</p>`).join('') : '';
  const rows = !left ? [unreadPreviewHtml(preview)]
    : left.map((repo) => factHtml(repo.remote === null ? withNote(t('push.status.unread'), repo.error) : t('push.status.not_pushed'), toUpHtml(repo, true)));
  return `<p>${esc(t('push.leave'))}</p>${factsHtml([...rows, uncommitted].filter(Boolean))}${known}`;
}

export function leaveActions(run, stop) {
  const preview = previewOf(waitKey(run.id, stop));
  return [
    { id: 'skip', label: t('act.leavePush'), via: 'resolve', locked: !preview?.value && !preview?.error },
    { id: 'keepPush', label: t('common.cancel') },
  ];
}

export const isLeaving = (run, stop) => state.leavingPush === waitKey(run.id, stop);

export function askLeave(key) {
  state.leavingPush = key;
  refresh('runDock');
}

/** Of a run that has ended: what a skipped push, or the AI task it ended at, has left, and where its work has yet to be fetched. */
export function endedPushHtml(run) {
  const isCut = (node) => node.kind === 'job' && CUT.includes(run.steps[node.id]?.status);
  const left = run.definition.nodes.filter((node) => isCut(node) || (isPush(node) && run.steps[node.id]?.status === 'skipped')).flatMap(({ id }) => undoneHtml(run, id));
  const folders = run.repos ? run.repos.filter(({ pushed }) => pushed !== undefined).map(({ repoPath }) => repoPath)
    : run.repoGit?.pushed === undefined ? [] : [run.repoPath ?? run.repoId];
  return (left.length ? `<p class="ended-push">${dotted(left)}</p>` : '')
    + (folders.length ? `<p class="ended-push muted">${esc(t('push.pull'))}<br>${lines(folders.map((folder) => `<code>${esc(folder)}</code>`))}</p>` : '');
}

export function togglePushPart(key, part) {
  state.pushOpen[key] = { ...state.pushOpen[key], [part]: !state.pushOpen[key]?.[part] };
  refresh('runDock');
}

async function readPreview(preview) {
  if (preview.reading) return;
  preview.reading = true;
  const url = `/api/flows/runs/${encodeURIComponent(preview.runId)}/push-preview?node=${encodeURIComponent(preview.nodeId)}`;
  const { preview: value = null, error = null } = await request(url);
  if (state.pushPreview !== preview) return;
  Object.assign(preview, { value, error, reading: false, readAt: Date.now() });
  refresh('runDock');
}

/** Keeps what is on screen until the new contents have come. */
export function readPushAgain() {
  if (!state.pushPreview) return;
  void readPreview(state.pushPreview);
  refresh('runDock');
}

/** Has what the stop is about read, once for each time that it comes on screen. */
export function watchPush(run, stop) {
  const isWanted = stop && state.view === 'run' && (isPushApproval(run, stop) || isLeaving(run, stop));
  const key = isWanted ? waitKey(run.id, stop) : null;
  if ((state.pushPreview?.key ?? null) === key) return;
  state.pushPreview = key === null ? null : { key, runId: run.id, nodeId: stop.nodeId, value: null, error: null, reading: false, readAt: 0 };
  if (key !== null) void readPreview(state.pushPreview);
}

export function initPush() {
  on('connected', () => { state.pushPreview = null; });
  onView('run', () => { if (state.pushPreview && Date.now() - state.pushPreview.readAt > FRESH_MS) readPushAgain(); });
}
