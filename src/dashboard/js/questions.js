import { showAnswerNotSent, showBoxError, showNotDelivered } from './composer.js';
import { addMessage, readingHtml, settleMessagesScroll } from './conversation.js';
import { $ } from './dom.js';
import { t } from './i18n.js';
import { flashTitle, notify } from './notifications.js';
import { refresh } from './render.js';
import { on, send } from './socket.js';
import { saveMessages, state } from './state.js';
import { esc } from './text.js';

export const isOpen = (message) => message.kind === 'question' && (message.state === 'open' || message.state === 'sending');

export function openQuestions(sessionId) {
  return (state.messages[sessionId] ?? []).filter(isOpen).sort((a, b) => a.time - b.time);
}

const find = ({ sessionId, requestId }) =>
  state.messages[sessionId]?.find((m) => m.kind === 'question' && m.requestId === requestId);

const noteKey = ({ sessionId, requestId }) => `${sessionId} ${requestId}`;
// After the page was loaded again the questions in the browser's storage are known here, but no notification stands for them.
const needsNote = (question) => !find(question) || !state.questionNotes.has(noteKey(question));

const typedIn = (draft) => draft?.other?.trim() ?? '';

function readyAnswers({ requestId, questions }) {
  const drafts = state.questionDrafts[requestId] ?? {};
  const answers = {};
  for (const { id } of questions) {
    const answer = typedIn(drafts[id]) || drafts[id]?.choice;
    if (!answer) return null;
    answers[id] = answer;
  }
  return answers;
}

function outcomeText({ state: outcome, source }) {
  if (outcome === 'answered') return t('ask.done', { source: t(source === 'telegram' || source === 'api' ? `source.${source}` : 'source.dashboard') });
  const known = ['sending', 'closed', 'expired', 'dismissed'].includes(outcome);
  return t(known ? `ask.${outcome}` : 'ask.gone');
}

// While it is open it stands in the dock with its controls, later in the conversation with its answers.
export function questionHtml(sessionId, message) {
  const { requestId, context, questions, answers, error } = message;
  const open = message.state === 'open';
  const single = questions.length === 1;
  const ids = `data-session-id="${esc(sessionId)}" data-req-id="${esc(requestId)}"`;

  const controls = ({ id, options, allowOther }) => {
    const choice = ({ label, description }, at) =>
      `<button class="choice" type="button" data-act="${esc(`option ${id} ${at}`)}" ${ids} data-q="${esc(id)}" data-i="${at}"><b>${esc(label)}</b>${description ? `<span class="muted">${esc(description)}</span>` : ''}</button>`;
    const hint = esc(t(options ? 'ask.or' : 'ask.type') + (single ? ` ${t('ask.enter')}` : ''));
    return (options ? `<div class="choices">${options.map(choice).join('')}</div>` : '')
      + (allowOther ? `<input class="field ask-other" type="text" autocomplete="off" data-act="${esc(`other ${id}`)}" ${ids} data-q="${esc(id)}" placeholder="${hint}" aria-label="${hint}">` : '');
  };
  const given = ({ id }) => (answers?.[id] ? `<p class="given"><span class="sr">${esc(t('chat.you'))}: </span>${esc(answers[id])}</p>` : '');
  const asked = (one) => `<div class="asked">${one.header ? `<p class="muted">${esc(one.header)}</p>` : ''}${readingHtml(one.question)}${open ? controls(one) : given(one)}</div>`;
  const sendAll = single ? '' : `<button class="btn ask-send" type="button" data-act="send" ${ids}>${esc(t('ask.send'))}</button>`;

  return (context ? readingHtml(context) : '') + questions.map(asked).join('')
    + (open && error ? `<p class="ask-error">${esc(error)}</p>` : '')
    + (open
      ? `<div class="acts">${sendAll}<button class="btn ask-answered bare" type="button" data-act="dismiss question" ${ids} title="${esc(t('perm.answeredTip'))}">${esc(t('perm.answered'))}</button></div>`
      : `<p class="outcome muted">${esc(outcomeText(message))}</p>`);
}

// Written into the card that is there: a card made anew would break off text that is being composed.
export function fillQuestion(card, message) {
  const drafts = state.questionDrafts[message.requestId] ?? {};
  for (const button of message.questions.length > 1 ? card.querySelectorAll('.choice') : []) {
    const { q, i } = button.dataset;
    const { label } = message.questions.find(({ id }) => id === q).options[i];
    button.setAttribute('aria-pressed', String(!typedIn(drafts[q]) && drafts[q]?.choice === label));
  }
  for (const input of card.querySelectorAll('.ask-other')) {
    const text = drafts[input.dataset.q]?.other ?? '';
    if (input.value !== text) input.value = text;
  }
  const sendAll = card.querySelector('.ask-send');
  if (sendAll) sendAll.disabled = !readyAnswers(message);
}

function changed() {
  saveMessages();
  refresh('sessions', 'conversation', 'notifications');
}

// The line under the message box is also used for messages and images, which have to stay.
function clearAnswerError() {
  if ($('#boxError').textContent.startsWith(t('fail.answer'))) showBoxError(null);
}

function answer(sessionId, requestId, answers) {
  const message = find({ sessionId, requestId });
  if (!send({ type: 'question_answer', sessionId, requestId, answers })) return showAnswerNotSent();
  Object.assign(message, { state: 'sending', answers, source: 'dashboard', error: null });
  clearAnswerError();
  changed();
}

function changeDraft({ sessionId, requestId, questionId }, draft) {
  (state.questionDrafts[requestId] ??= {})[questionId] = draft;
  refresh('drafts');
}

export function pickOption(at, index) {
  const { questions } = find(at);
  const { label } = questions.find(({ id }) => id === at.questionId).options[index];
  if (questions.length === 1) answer(at.sessionId, at.requestId, { [at.questionId]: label });
  else changeDraft(at, { choice: label, other: '' });
}

export function typeAnswer(at, text) {
  const { choice = '' } = state.questionDrafts[at.requestId]?.[at.questionId] ?? {};
  changeDraft(at, { choice: text.trim() ? '' : choice, other: text });
}

export function sendAnswers({ sessionId, requestId }) {
  const answers = readyAnswers(find({ sessionId, requestId }));
  if (answers) answer(sessionId, requestId, answers);
}

export function dismissQuestion({ sessionId, requestId }) {
  if (!send({ type: 'question_dismiss', sessionId, requestId })) return showAnswerNotSent();
  settle({ sessionId, requestId, state: 'dismissed' });
}

function settle({ sessionId, requestId, state: outcome, answers, source }) {
  const message = find({ sessionId, requestId });
  if (!message) return;
  Object.assign(message, { state: outcome, answers: answers ?? message.answers, source: source ?? null, error: null });
  delete state.questionDrafts[requestId];
  changed();
  if (state.selectedSession !== sessionId) return;
  clearAnswerError();
  settleMessagesScroll($('#stream'));
}

const firstLine = ({ questions }) => {
  const line = questions[0].question.split('\n')[0].trim();
  return questions.length > 1 ? `${line} ${t('ask.more', { n: questions.length - 1 })}` : line;
};

function tell(questions, title, message, quiet) {
  for (const question of questions) state.questionNotes.add(noteKey(question));
  const isOver = () => !questions.some((question) => isOpen(find(question) ?? {}));
  notify({ sessionId: questions[0].sessionId, title, message, level: 'warning', time: Date.now(), inChat: true, isOver });
  if (!quiet) flashTitle(title);
}

function take({ sessionId, requestId, context, questions, timestamp }) {
  const known = find({ sessionId, requestId });
  if (known) {
    // A hub that was restarted has forgotten how the question ended here and asks again.
    Object.assign(known, { state: 'open', answers: null, source: null, error: null });
    return known;
  }
  const card = {
    from: 'session', kind: 'question', requestId, context: context || '', questions,
    state: 'open', answers: null, source: null, error: null, time: timestamp || Date.now(),
  };
  addMessage(sessionId, card);
  return card;
}

export function initQuestions() {
  on('question', (message) => {
    const known = find(message) !== undefined;
    const untold = needsNote(message);
    take(message);
    if (untold) tell([message], t('ask.notice'), firstLine(message), known);
    changed();
  });
  on('questions_pending', ({ requests }) => {
    const isNew = requests.some((request) => !find(request));
    const untold = requests.filter(needsNote);
    const listed = new Set(requests.map(find));
    for (const messages of Object.values(state.messages)) {
      for (const message of messages) if (isOpen(message) && !listed.has(message)) message.state = 'gone';
    }
    for (const request of requests) {
      const card = take(request);
      if (request.sending) Object.assign(card, { state: 'sending', answers: request.answers ?? null, source: request.source ?? null });
    }
    if (untold.length) tell(untold, t('ask.restored', { n: untold.length }), untold.slice(0, 3).map(firstLine).join(' · '), !isNew);
    clearAnswerError();
    changed();
  });
  on('question_sending', (message) => {
    const card = find(message);
    if (!card || !isOpen(card)) return;
    Object.assign(card, { state: 'sending', answers: message.answers, source: message.source, error: null });
    changed();
  });
  on('question_resolved', settle);
  on('question_rejected', (message) => {
    const card = find(message);
    if (!card || !isOpen(card)) return;
    // Another answer got there first; the card already shows it, and its own outcome follows.
    if (card.state === 'sending' && message.reason === 'the question is already being answered') return;
    Object.assign(card, { state: 'open', answers: null, error: message.reason });
    changed();
    showNotDelivered(message.sessionId, t('fail.answer'), message.reason);
  });
}
