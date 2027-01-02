import { readingHtml } from './conversation.js';
import { $, keyed, setText } from './dom.js';
import { artifactName, leftAtApproval, pushJobAfter, roleText, stepLabel } from './flow-model.js';
import { dateText, formatClock, messageTime } from './format.js';
import { t } from './i18n.js';
import { unwrapPlanFence } from './markdown.js';
import { guardClicks, lock, restClicks } from './presses.js';
import { drawDetail, drawPast, drawRunTools, initReaderRuns, runTitle } from './reader-runs.js';
import { refresh, register } from './render.js';
import { requestText, wordsOf } from './request.js';
import { isAnswering } from './run-answers.js';
import { approvalOfPage, drawFix, isFixing, pressAnswer } from './run-dock.js';
import { keptListHtml } from './run-rulings.js';
import { timeline } from './run-timeline.js';
import { dotted, readingItems } from './run-view.js';
import { dropUnwantedRuns, needRun } from './runs.js';
import { state } from './state.js';
import { esc } from './text.js';
import { coverConversation } from './views.js';

const COPIED_MS = 2000;
const TOC_FROM = 3;
const HEADING_GAP = 16;

const keyOf = (runId, artifactId) => `${runId}/${artifactId}`;

async function read(key, runId, artifactId) {
  state.docs.set(key, undefined);
  state.docs.set(key, await requestText(`/api/flows/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(artifactId)}`));
  refresh('run');
}

export function readDoc(runId, artifactId) {
  const key = keyOf(runId, artifactId);
  if (!state.docs.has(key)) void read(key, runId, artifactId);
  return state.docs.get(key);
}

const topPage = () => state.reader.pages.at(-1);
const runOf = ({ runId }) => state.fullRuns[runId]?.run ?? null;

// A report is counted by itself, though it names the step that was the last one. So is the copy of each document that an AI task wrote.
function versionsOf(run, doc) {
  const isReport = ({ kind }) => kind === 'report';
  return run.artifacts.filter((other) => other.kind !== 'prior' && other.nodeId === doc.nodeId && isReport(other) === isReport(doc) && other.copyOf === doc.copyOf);
}

function drawKept(body, { runId }) {
  const full = state.fullRuns[runId] ?? {};
  const { run } = full;
  keyed(body, [...(run ? [['list', () => keptListHtml(run)]] : []), ...readingItems(full)], { key: ([key]) => key, html: ([, html]) => html() });
}

const ABOUT = {
  kept: () => ({ title: t('reader.kept'), draw: drawKept }),
  runs: () => ({ title: t('list.past'), draw: drawPast }),
  run: (run, { runId }) => ({ title: runTitle(runId), draw: drawDetail }),
  request(run) {
    return { title: t('reader.request'), at: run?.createdAt, asWritten: true, said: run && { text: run.instruction } };
  },
  answer(run, { runId, at }) {
    const entry = run && timeline(run).find((other) => other.type === 'answer' && other.at === at);
    return { title: entry ? t('reader.answer', { step: stepLabel(run, entry.nodeId) }) : runTitle(runId), at, roles: [entry?.role].filter(Boolean), said: entry };
  },
  reply(run, { id }) {
    const entry = run && timeline(run).find(({ key }) => key === `reply:${id}`);
    return { title: t('ask.answer'), at: entry?.at, roles: [entry?.role].filter(Boolean), said: entry };
  },
  doc(run, { runId, artifactId }) {
    const said = readDoc(runId, artifactId);
    const doc = run?.artifacts.find(({ id }) => id === artifactId);
    if (!doc) return { title: artifactId, said };
    return {
      title: doc.kind === 'report' ? t('talk.report') : artifactName(run, doc), at: doc.createdAt, file: doc.file, versions: versionsOf(run, doc), said,
      roles: timeline(run).find((entry) => entry.artifactId === artifactId)?.roles, isPlan: doc.kind === 'plan',
    };
  },
};
const aboutOf = (page) => ABOUT[page.kind](runOf(page), page);

function bodyHtml({ said, asWritten, isPlan }) {
  if (said?.text === undefined) {
    return `<p class="muted">${esc(said?.error ? t('reader.failed', { reason: wordsOf(said.error) }) : t('reader.loading'))}</p>`;
  }
  if (asWritten) return `<div class="reader-asis">${esc(said.text)}</div>`;
  if (state.reader.raw) return `<pre class="reader-raw">${esc(said.text)}</pre>`;
  return readingHtml(isPlan ? unwrapPlanFence(said.text) : said.text);
}

const headings = () => [...$('#readerBody').querySelectorAll('h1, h2, h3')];

function markPlace() {
  if ($('#readerToc').hidden) return;
  const body = $('#readerBody');
  const { top } = body.getBoundingClientRect();
  const all = headings();
  // The last ones never get to the top.
  const isAtEnd = body.scrollTop > 0 && body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
  const now = isAtEnd ? all.length - 1 : Math.max(0, all.findLastIndex((heading) => heading.getBoundingClientRect().top <= top + HEADING_GAP + 1));
  const toc = $('#readerToc');
  for (const [at, link] of [...toc.children].entries()) {
    if (at === now) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
  const link = toc.children[now];
  if (!link) return;
  const [box, place] = [toc.getBoundingClientRect(), link.getBoundingClientRect()];
  if (place.top < box.top) toc.scrollTop -= box.top - place.top;
  else if (place.bottom > box.bottom) toc.scrollTop += place.bottom - box.bottom;
}

function drawToc() {
  const all = headings();
  const level = ({ tagName }) => Number(tagName[1]);
  const first = Math.min(...all.map(level));
  const isShown = all.length >= TOC_FROM;
  $('#readerToc').hidden = !isShown;
  $('#readerToc').innerHTML = isShown ? all.map((heading) => `<a href="#" data-level="${level(heading) - first}">${esc(heading.textContent)}</a>`).join('') : '';
  markPlace();
}

// Updates of the run come many times a second: the text is made again only when it is another one, or its place would be lost.
function drawBody(about) {
  const { said, isPlan, draw } = about;
  const page = topPage();
  const { kind, runId, artifactId, at, id } = page;
  const isRead = said?.text !== undefined;
  const shown = [kind, runId, artifactId, at, id, ...(draw ? [] : [state.reader.raw, isPlan, said?.text, !isRead && said?.error, !isRead && state.language])];
  const isSame = shown.every((value, no) => value === state.readerShown?.[no]);
  if (isSame && !draw) return;
  state.readerShown = shown;
  const body = $('#readerBody');
  if (!isSame) {
    body.dataset.page = kind;
    body.innerHTML = draw ? '' : bodyHtml(about);
    $('#readerToc').hidden = true;
  }
  draw?.(body, page);
  if (isSame) return;
  body.scrollTop = page.top ?? 0;
  delete page.top;
  if (page.part) $(page.part)?.scrollIntoView({ block: 'center' });
  delete page.part;
  if (!draw) drawToc();
}

function drawVersions({ versions = [] }) {
  const select = $('#readerVersion');
  select.hidden = versions.length < 2;
  keyed(select, versions, {
    key: ({ id }) => id,
    html: ({ id, version, active }) => `<option value="${esc(id)}">${esc(active ? t('reader.now', { n: version }) : `v${version}`)}</option>`,
  });
  select.value = topPage().artifactId ?? '';
}

function drawHead({ title, file, at, roles = [], asWritten, draw }) {
  const { pages, raw } = state.reader;
  // The table of past runs has no heading of its own.
  const tag = topPage().kind === 'runs' ? 'h1' : 'b';
  const items = pages.map((page, no) => (no === pages.length - 1
    ? `<li><${tag} id="readerTitle" title="${esc(file ?? title)}">${esc(title)}</${tag}></li>`
    : `<li><button class="txt" type="button" data-page="${no}">${esc(aboutOf(page).title)}</button></li>`));
  keyed($('#readerPath ol'), [...items.entries()], { key: ([no]) => no, html: ([, html]) => html });
  const time = [dateText(at, Date.now()), formatClock(at)].filter(Boolean).join(' ');
  setText($('#readerRoles'), [...new Set(roles.map(roleText))].map((role) => `${role} · `).join(''));
  setText($('#readerTime'), time);
  $('#readerTime').title = messageTime(at, at).title;
  $('#readerRaw').hidden = asWritten === true || draw !== undefined;
  $('#readerRaw').setAttribute('aria-pressed', String(raw));
  $('#readerCopy').hidden = !file;
  const copied = state.copied?.path !== undefined && state.copied.path === file ? state.copied : null;
  setText($('#readerCopy'), t(!copied ? 'reader.copyPath' : copied.failed ? 'reader.copyFailed' : 'new.copied'));
}

// The document can be approved where it is read, as long as the run waits for just this version of it.
function drawFoot({ title }) {
  const { kind, runId, artifactId } = topPage();
  const approval = approvalOfPage(topPage());
  if (approval) state.readerAsked = { runId, artifactId };
  const isGone = !approval && kind === 'doc' && state.readerAsked?.runId === runId && state.readerAsked.artifactId === artifactId;
  const writes = approval !== null && isFixing(runId, approval.visit);
  const isHeld = $('#readerFoot').contains(document.activeElement);
  $('#readerAsk').hidden = !approval || writes;
  $('#readerGone').hidden = !isGone;
  const error = ((approval || kind === 'run') && state.runErrors[runId]) || '';
  $('#readerFoot').hidden = !approval && !isGone && !error;
  $('#readerError').hidden = !error;
  setText($('#readerError'), error);
  // The commits that would go up are not shown here, so they are not approved here either.
  const isPush = approval !== null && pushJobAfter(runOf(topPage()).definition, approval.nodeId) !== null;
  $('#readerAsk [data-act="approve"]').hidden = isPush;
  if (approval) {
    const left = leftAtApproval(runOf(topPage()), approval.nodeId).length;
    const question = dotted([t('dock.approve', { name: title, n: approval.artifactVersion }), left > 0 && t('dock.unfixed', { n: left })]);
    setText($('#readerQuestion'), isPush ? t('push.readerNote') : question);
  }
  for (const button of $('#readerAsk').querySelectorAll('button')) {
    if (approval) Object.assign(button.dataset, { node: approval.nodeId, visit: approval.visit, version: approval.artifactVersion });
    lock(button, !approval || !state.connected || isAnswering(runId));
  }
  drawFix();
  if (isHeld && !$('#readerFoot').contains(document.activeElement) && !state.lockedFocus) $('#readerBody').focus({ preventScroll: true });

  const shown = JSON.stringify([runId, artifactId, approval?.visit, writes]);
  if (state.readerFootShown === shown) return;
  state.readerFootShown = shown;
  restClicks('run');
}

// Without the focus on what was pressed the next Tab would begin at the top of the window.
function keepHeld(draw) {
  const held = [document.activeElement, state.lockedFocus].find((el) => el && $('#reader').contains(el));
  draw();
  if (!held || (held.isConnected && !held.closest('[hidden]'))) return;
  state.lockedFocus = null;
  const about = JSON.stringify(held.dataset);
  const again = [...$('#readerBody').querySelectorAll('button')].find(({ dataset }) => JSON.stringify(dataset) === about);
  const section = held.closest('section[id]');
  for (const el of [Object.keys(held.dataset).length ? again : null, section && $(`#${section.id}`), $('#readerBody')]) {
    el?.focus({ preventScroll: true });
    if (el && document.activeElement === el) return;
  }
}

function drawReader() {
  if (!state.reader) return;
  const page = topPage();
  const about = aboutOf(page);
  drawHead(about);
  drawVersions(about);
  keepHeld(() => {
    drawRunTools(page);
    drawBody(about);
  });
  drawFoot(about);
}

function showPages(pages) {
  const { runId, artifactId } = pages.at(-1);
  // What could not be read is tried again.
  if (state.docs.get(keyOf(runId, artifactId))?.error) state.docs.delete(keyOf(runId, artifactId));
  const before = topPage();
  if (before !== pages.at(-1)) before.top = $('#readerBody').scrollTop;
  state.reader.pages = pages;
  state.releasing = null;
  dropUnwantedRuns();
  if (runId !== undefined) needRun(runId);
  drawReader();
  // The second press of a double click is not for what has come up under it.
  restClicks('run');
  const body = $('#readerBody');
  // The control that was pressed can be gone with the page before.
  if (!$('#reader').contains(document.activeElement)) body.focus({ preventScroll: true });
  body.classList.toggle('opened', document.activeElement === body);
}

export function openReader(page) {
  if (state.reader) return showPages([...state.reader.pages, page]);
  Object.assign(state, { readerOpener: document.activeElement, readerShown: null, readerAsked: null, readerFootShown: null });
  coverConversation({ pages: [page], raw: false });
  $('#reader').showModal();
  showPages([page]);
}

export function closeReader() {
  if (!state.reader) return;
  const places = [$('#stream'), $('#runStream')].map((stream) => [stream, stream.scrollTop]);
  coverConversation(null);
  $('#reader').close();
  dropUnwantedRuns();
  // The field for what has to be changed goes back there, and what was under the window is under the pointer now.
  refresh('runDock');
  restClicks('run');
  // A conversation that comes into sight again goes to its end when that is near. Behind the window it was never away.
  for (const [stream, top] of places) stream.scrollTop = top;
  for (const el of [state.readerOpener, $('#runDock'), $('#dock')]) {
    if (!el.isConnected) continue;
    el.focus({ preventScroll: true });
    if (document.activeElement === el) break;
  }
  state.readerOpener = null;
}

async function copyPath() {
  const path = $('#readerTitle').title;
  const copied = { path };
  // A browser refuses it while the page does not have the focus, or when the person has not allowed it.
  try { await navigator.clipboard.writeText(path); } catch { copied.failed = true; }
  state.copied = copied;
  setTimeout(() => {
    if (state.copied !== copied) return;
    state.copied = null;
    refresh('reader');
  }, COPIED_MS);
  refresh('reader');
}

function goToHeading(at) {
  const body = $('#readerBody');
  body.scrollTop += headings()[at].getBoundingClientRect().top - body.getBoundingClientRect().top - HEADING_GAP;
}

export function initReader() {
  const reader = $('#reader');
  initReaderRuns();
  register('reader', drawReader);
  // The browser closes the window by itself on Esc, unless the key is taken here first.
  reader.addEventListener('close', closeReader);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing || !state.reader) return;
    event.preventDefault();
    closeReader();
  });
  // Outside the window a press is for the dialog itself. Text that is selected out over the edge began inside.
  reader.addEventListener('mousedown', ({ target }) => { state.pressedOutside = target === reader; });
  reader.addEventListener('click', ({ target }) => { if (target === reader && state.pressedOutside) closeReader(); });
  $('#readerClose').addEventListener('click', closeReader);
  $('#readerPath').addEventListener('click', ({ target }) => {
    const button = target.closest('[data-page]');
    if (button) showPages(state.reader.pages.slice(0, Number(button.dataset.page) + 1));
  });
  $('#readerVersion').addEventListener('change', ({ target }) => showPages(state.reader.pages.with(-1, { ...topPage(), artifactId: target.value })));
  $('#readerRaw').addEventListener('click', () => {
    state.reader.raw = !state.reader.raw;
    drawReader();
  });
  $('#readerCopy').addEventListener('click', copyPath);
  $('#readerToc').addEventListener('click', (event) => {
    event.preventDefault();
    const at = [...$('#readerToc').children].indexOf(event.target.closest('a'));
    if (at >= 0) goToHeading(at);
  });
  $('#readerBody').addEventListener('scroll', markPlace);
  // It also loses the focus with its browser window, and gets it back with that.
  $('#readerBody').addEventListener('blur', ({ target }) => { if (document.activeElement !== target) target.classList.remove('opened'); });
  guardClicks('run', $('#readerFoot'), (target) => void pressAnswer(target, topPage().runId));
}
