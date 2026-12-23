import { refresh } from './render.js';
import { on } from './socket.js';
import { saveMessages, state } from './state.js';
import { conversationVisible } from './views.js';

const isOpen = (message) => message.kind === 'question' && (message.state === 'open' || message.state === 'sending');

export function openQuestions(sessionId) {
  return (state.messages[sessionId] ?? []).filter(isOpen).sort((a, b) => a.time - b.time);
}

const find = ({ sessionId, requestId }) =>
  state.messages[sessionId]?.find((m) => m.kind === 'question' && m.requestId === requestId);

function take({ sessionId, requestId, context, questions, timestamp }) {
  const known = find({ sessionId, requestId });
  if (known) {
    // A hub that was restarted has forgotten how the question ended here and asks again.
    Object.assign(known, { state: 'open', answers: null, source: null });
    return known;
  }
  const card = {
    from: 'session', kind: 'question', requestId, context: context || '', questions,
    state: 'open', answers: null, source: null, error: null, time: timestamp || Date.now(),
  };
  (state.messages[sessionId] ??= []).push(card);
  state.waitingReply[sessionId] = false;
  if (state.selectedSession !== sessionId || !conversationVisible()) state.unread[sessionId] = (state.unread[sessionId] || 0) + 1;
  return card;
}

function changed() {
  saveMessages();
  refresh('sessions');
}

export function initQuestions() {
  on('question', (message) => {
    take(message);
    changed();
  });
  on('questions_pending', ({ requests }) => {
    for (const messages of Object.values(state.messages)) {
      for (const message of messages) if (isOpen(message)) message.state = 'gone';
    }
    for (const request of requests) {
      const card = take(request);
      if (request.sending) Object.assign(card, { state: 'sending', answers: request.answers ?? null, source: request.source ?? null });
    }
    changed();
  });
  on('question_sending', (message) => {
    const card = find(message);
    if (!card || !isOpen(card)) return;
    Object.assign(card, { state: 'sending', answers: message.answers, source: message.source, error: null });
    changed();
  });
  on('question_resolved', (message) => {
    const card = find(message);
    if (!card) return;
    Object.assign(card, { state: message.state, answers: message.answers ?? card.answers, source: message.source ?? null, error: null });
    delete state.questionDrafts[message.requestId];
    changed();
  });
  on('question_rejected', (message) => {
    const card = find(message);
    if (!card || !isOpen(card)) return;
    // Another answer got there first; the card already shows it, and its own outcome follows.
    if (card.state === 'sending' && message.reason === 'the question is already being answered') return;
    Object.assign(card, { state: 'open', answers: null, error: message.reason });
    changed();
  });
}
