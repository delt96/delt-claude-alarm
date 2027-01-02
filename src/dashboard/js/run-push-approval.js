import { decisionsAt, fixReworkTo, formerChoices, keptForPush, pushJobAfter, retestJobBefore, reviewsChanges, skippedDecisions } from './flow-model.js';
import { t } from './i18n.js';
import {
  againHtml, askedHtml, commitsHtml, documentsHtml, documentsOf, goesUp, isLeft, lines, mergeHtml, muted, note, previewOf, readableHtml, sizeOf,
  testLines, toUpHtml, unfinishedRow, unreadPreviewHtml, withNote,
} from './run-job.js';
import { findingHtml, waitKey } from './run-limits.js';
import { dotted, factHtml, factsHtml, toneHtml } from './run-view.js';
import { state } from './state.js';
import { esc } from './text.js';

const showHtml = (part, isOpen) => `<button class="txt" type="button" data-show="${part}" aria-expanded="${isOpen}">${esc(t(isOpen ? 'push.hide' : 'push.show'))}</button>`;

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

const upOf = ({ repos }) => repos.filter((repo) => goesUp(repo) && sizeOf(repo) > 0);
const countText = (repos) => t('detail.repoCommits', { n: repos.reduce((sum, repo) => sum + sizeOf(repo), 0) });

/** What stands beside the document that is approved, once it is counted */
export function pushSum(run, stop) {
  const value = previewOf(waitKey(run.id, stop))?.value;
  const repos = value ? upOf(value) : [];
  return repos.length ? [t('push.repos', { n: repos.length }), countText(repos)] : [];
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

const titleOf = (run, { repoId, title }) => (run.repos && repoId ? `${repoId}: ${title}` : title);

// Nobody has decided on these, and nothing is chosen here: the step that named them was skipped.
function noticedRow(run, nodeId) {
  const rows = skippedDecisions(run, nodeId).map(({ repoId, title, impact }) =>
    `<li><b>${esc(titleOf(run, { repoId, title }))}</b>${impact.trim() ? `<p class="lines">${esc(impact)}</p>` : ''}</li>`);
  return rows.length > 0 && factHtml(t('push.noticed'), `<ul class="left">${rows.join('')}</ul>`);
}

// The result is about the HEAD of its time. Commits can have come since, from a later step or by hand.
function olderRow({ push = [] }, value) {
  const changed = (value?.repos ?? []).filter((repo) => goesUp(repo) && push.some(({ repoId, head }) => repoId === repo.repoId && head !== repo.head));
  return changed.length > 0 && factHtml(t('push.changed'), note(t('push.older', { repos: changed.map(({ repoId }) => repoId).join(', ') })));
}

const mainRow = (run, { id, job: { merges, review = { verdict: 'none', findings: 0 } } }) => merges
  && factHtml(t('push.main'), mergeHtml(run, { merges, review }, false), readableHtml(id, t('dock.read')));

const CHOICES = { fix: 'push.choice.fix', keep: 'push.choice.keep' };
const RULED_BY = { 사람: 'push.ruledByYou', 지휘자: 'push.ruledByConductor', 검토자: 'push.ruledByReviewer' };

/** What is sent for each problem to decide: what was pressed, else what was chosen before for the same document, else what the AI recommends */
export function choicesOf(run, stop) {
  const picks = state.pushPicks[waitKey(run.id, stop)];
  const former = formerChoices(run, stop.nodeId);
  return Object.fromEntries((decisionsAt(run, stop.nodeId)?.items ?? []).map(({ id, recommend }) => [id, picks?.[id] ?? former?.[id] ?? recommend]));
}

function decideHtml(run, stop) {
  const { items } = decisionsAt(run, stop.nodeId) ?? { items: [] };
  if (items.length === 0) return '';
  const choices = choicesOf(run, stop);
  const itemHtml = ({ id, repoId, title, impact, recommend, why, ruled }) => {
    const name = titleOf(run, { repoId, title });
    const buttons = Object.entries(CHOICES).map(([choice, label]) => `<button class="btn" type="button" data-choice="${esc(`${id}:${choice}`)}" aria-pressed="${choices[id] === choice}">${esc(t(label))}</button>`);
    return `<li><b>${esc(name)}</b><p class="lines">${esc(impact)}</p><p class="muted lines">${esc([t('push.recommend', { choice: t(CHOICES[recommend]) }), why.trim()].filter(Boolean).join('. '))}</p>`
      + (ruled ? `<p class="muted lines">${esc([t(ruled.left ? 'push.ruledLeft' : RULED_BY[ruled.by]), ruled.reason].filter(Boolean).join(': '))}</p>` : '')
      + `<div class="rule" role="group" aria-label="${esc(name)}">${buttons.join('')}</div></li>`;
  };
  return `<h3>${esc(t('push.decide'))}</h3><ul class="decide">${items.map(itemHtml).join('')}</ul>`;
}

// What failed, was not run or could not be checked stands below the line of numbers and is never folded.
function checkedHtml(run, { nodeId }, result, preview) {
  const { answer = { tests: [], unchecked: [] }, merges = [] } = result?.job ?? {};
  const countOf = (wanted) => answer.tests.filter((test) => test.result === wanted).length;
  const [passed, failed] = [countOf('pass'), countOf('fail')];
  const tested = t('push.tested', { n: passed, failed });
  const conflicts = merges.reduce((sum, merge) => sum + merge.conflicts, 0);
  const kept = keptForPush(run, nodeId).filter(({ entry }) => !entry.left).length;
  const keptText = t('push.kept', { n: kept });
  const told = dotted([
    passed + failed === 0 ? note(t('push.noTests')) : failed > 0 ? toneHtml('bad', tested) : esc(tested),
    merges.length > 0 && (conflicts > 0 ? note(t('push.solved', { n: conflicts })) : esc(t('push.noConflict'))),
    preview?.value ? esc(countText(upOf(preview.value))) : !preview?.error && muted(t('push.counting')),
    reviewsChanges(run, nodeId) && (kept > 0 ? `<button class="txt" type="button" data-kept>${esc(keptText)}</button>` : esc(keptText)),
  ]);
  const open = testLines(run, answer);
  return `<h3>${esc(t('push.found'))}</h3><p>${told}</p>${[...open.failed, ...open.unknown].map((line) => `<div>${line}</div>`).join('')}`;
}

function passedRow(run, { answer }, testDoc) {
  const passed = answer.tests.filter(({ result }) => result === 'pass');
  if (passed.length === 0 && testDoc === undefined) return '';
  const rows = passed.map(({ repoId, name, note: said }) => muted(withNote(run.repos ? `${repoId}: ${name}` : name, said)));
  return factHtml(t('push.tests'), lines([passed.length > 0 && esc(t('push.passed', { n: passed.length })), ...rows]), testDoc === undefined ? '' : readableHtml(testDoc, t('push.testDoc')));
}

function resultRows(run, result) {
  const documents = documentsOf(run, result, result.job.answer);
  const testDoc = documents.length === 1 ? documents[0].copyId : undefined;
  return [passedRow(run, result.job, testDoc), documents.length > 0 && testDoc === undefined && factHtml(t('push.docs'), documentsHtml(documents))];
}

const partHtml = (name, html) => (html ? `<section data-part="${name}">${html}</section>` : '');
const rowsHtml = (rows) => { const own = rows.filter(Boolean); return own.length ? factsHtml(own) : ''; };

/**
 * An approval before a push: what keeps it locked, what there is to decide, what speaks against it, what was checked, and the records.
 * What was merged and tested is in the run, so it is there before the remotes are read. aboutRows: what is approved, and its reviews.
 */
export function pushApprovalHtml(run, stop, { aboutRows }) {
  const key = waitKey(run.id, stop);
  const testedIn = retestJobBefore(run.definition, stop.nodeId);
  const result = run.artifacts.findLast(({ active, nodeId, job }) => active && job && nodeId === testedIn);
  const preview = previewOf(key);
  const value = preview?.value;
  const isBroken = !value && Boolean(preview?.error);
  const open = state.pushOpen[key];
  const isOpen = open?.more === true;
  const main = result ? mainRow(run, result) : untestedRow(run.steps[testedIn]);
  const isMainAgainst = !result || result.job.review?.verdict === 'left' || result.job.review?.noReviewer === true;
  const records = () => rowsHtml([
    ...aboutRows, !isBroken && (value ? upRow(value, open) : unreadPreviewHtml(preview)), !isMainAgainst && main, ...(result ? resultRows(run, result) : []),
  ]);
  return partHtml('blocked', rowsHtml([value && unfinishedRow(run, value.repos, wayOutHtml(value), againHtml()), isBroken && unreadPreviewHtml(preview)]))
    + partHtml('decide', decideHtml(run, stop))
    + partHtml('caution', rowsHtml([...againRows(run, stop), ...(value ? remoteNews(value, open) : []), result && olderRow(result.job, value), isMainAgainst && main, noticedRow(run, stop.nodeId)]))
    + partHtml('checked', checkedHtml(run, stop, result, preview))
    + partHtml('more', `<button class="txt" type="button" data-show="more" aria-expanded="${isOpen}">${esc(t('push.more'))}</button>${isOpen ? records() : ''}`);
}

/** Its buttons. The approval is locked until the person has seen what it is about, and while the hub would refuse it. Going back pushes nothing. */
export function pushActions(run, stop) {
  const preview = previewOf(waitKey(run.id, stop));
  const value = preview?.reading ? null : preview?.value;
  const seen = value && !value.repos.some(isLeft) && Object.fromEntries(value.repos.map(({ repoId, head, remote }) => [repoId, { head, remote }]));
  const choices = choicesOf(run, stop);
  const n = Object.values(choices).filter((choice) => choice === 'fix').length;
  const asked = Object.keys(choices).length > 0 && { choices };
  return [
    // Where there is something to decide there is a step to go back to: the AI task that named it.
    n > 0 ? { id: 'fixChosen', label: t('act.fixChosen', { n }), reworkTo: fixReworkTo(run, stop.nodeId), ...asked }
      : { id: 'approve', label: t('act.approvePush'), ...(seen ? { seen } : { locked: true }), ...asked },
    ...((preview?.value?.retest ?? null) === null ? [] : [{ id: 'job_retest', label: t('act.job_retest'), via: 'decision' }]),
    { id: 'fix', label: t('fix.open') },
  ];
}
