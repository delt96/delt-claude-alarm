import { $, setText } from './dom.js';
import { addMessage } from './conversation.js';
import { t } from './i18n.js';
import { buildRouting, closeMentions, initMentions, refreshMentions, takeMentionKey, updateMentions } from './mentions.js';
import { notify } from './notifications.js';
import { refresh, register } from './render.js';
import { chosenSession, displayName } from './sessions.js';
import { on, send } from './socket.js';
import { state } from './state.js';
import { conversationVisible } from './views.js';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_HEIGHT_PX = 120;

const draftOf = (id) => state.drafts[id] ?? { text: '', image: null };

function keepDraft(id, change) {
  const draft = { ...draftOf(id), ...change };
  if (draft.text || draft.image) state.drafts[id] = draft;
  else delete state.drafts[id];
  refresh('shortcut');
}

const isReading = () => state.readingImages[state.selectedSession] !== undefined;

export function composerIsEmpty() {
  return state.drafts[state.selectedSession] === undefined && !isReading();
}

export function showBoxError(text) {
  $('#boxError').hidden = !text;
  setText($('#boxError'), text ?? '');
}

export const showAnswerNotSent = () => showBoxError(`${t('fail.answer')}: ${t('fail.noHub')}`);

// The line under the message box is also used for messages and images, which have to stay.
export function clearAnswerError() {
  if ($('#boxError').textContent.startsWith(t('fail.answer'))) showBoxError(null);
}

export function showNotDelivered(sessionId, label, reason) {
  state.waitingReply[sessionId] = false;
  refresh('conversation');
  if (state.selectedSession === sessionId) showBoxError(`${label}: ${reason}`);
  notify({ sessionId, title: label, message: reason, level: 'warning', time: Date.now() });
}

const failure = (image, text) => t(!image ? 'fail.message' : text ? 'fail.both' : 'fail.image');

function canSend() {
  const session = state.sessions[state.selectedSession];
  return state.connected && session !== undefined && session.agentKind !== 'agy';
}

const canAttach = () => canSend() && state.sessions[state.selectedSession].isLocal === true;

export function sendMessage() {
  const id = state.selectedSession;
  const { text, image } = draftOf(id);
  const content = text.trim();
  if ((!content && !image) || !canSend() || isReading()) return;
  const routing = buildRouting(content);
  if (!routing.ok) return showBoxError(t('box.unknownMention', { names: routing.unknown.join(', ') }));
  const left = send(image
    ? { type: 'image_upload', sessionId: id, imageData: image.data, mimeType: image.mimeType, originalName: image.name, content: routing.content }
    : { type: 'message_to_session', sessionId: id, content: routing.content });
  if (!left) return showBoxError(`${failure(image, content)}: ${t('fail.noHub')}`);
  delete state.drafts[id];
  showDraft();
  refresh('composer');
  addMessage(id, { from: 'dashboard', content, imageData: image?.data ?? null, imageName: image?.name ?? null, time: Date.now() });
}

// The placeholder counts too: the one of a disabled box can take more than one line.
function fitBox() {
  const box = $('#msgInput');
  box.style.height = 'auto';
  const borders = box.offsetHeight - box.clientHeight;
  box.style.height = `${Math.min(box.scrollHeight + borders, MAX_HEIGHT_PX)}px`;
}

function showDraft() {
  $('#msgInput').value = draftOf(state.selectedSession).text;
  closeMentions();
  showBoxError(null);
  fitBox();
}

function drawAttached() {
  const { image } = draftOf(state.selectedSession);
  if (state.boxImage === image) return;
  state.boxImage = image;
  $('#attached').hidden = !image;
  setText($('#attachedName'), image?.name ?? '');
  if (image) $('#attachedImage').src = image.data;
  else $('#attachedImage').removeAttribute('src');
}

// The text is written only when another session is chosen: writing it breaks off text that is being composed.
function drawComposer() {
  const box = $('#msgInput');
  const session = chosenSession();
  const agy = session?.agentKind === 'agy';
  box.disabled = !session || agy;
  const hint = !session ? t('box.none') : agy ? t('box.agy') : t('box.placeholder', { name: displayName(session) });
  if (box.placeholder !== hint) {
    box.placeholder = hint;
    fitBox();
  }
  $('#sendButton').disabled = !canSend() || isReading();
  $('#attachButton').disabled = !canAttach();
  drawAttached();
  if (state.boxSession !== state.selectedSession) {
    state.boxSession = state.selectedSession;
    showDraft();
  } else refreshMentions();
  refresh('shortcut');
}

function attach(file) {
  const id = state.selectedSession;
  if (!file?.type.startsWith('image/') || !canAttach()) return;
  if (file.size > MAX_IMAGE_BYTES) return showBoxError(t('box.tooBig'));
  showBoxError(null);
  const reader = new FileReader();
  const isLatest = () => state.readingImages[id] === reader;
  reader.onload = () => {
    if (isLatest()) keepDraft(id, { image: { data: reader.result, mimeType: file.type, name: file.name } });
  };
  // Also after an error.
  reader.onloadend = () => {
    if (isLatest()) delete state.readingImages[id];
    refresh('composer');
  };
  state.readingImages[id] = reader;
  refresh('composer');
  reader.readAsDataURL(file);
}

function initAttach() {
  const picker = $('#fileInput');
  $('#attachButton').addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    attach(picker.files[0]);
    // The same file can be picked again.
    picker.value = '';
  });
  $('#attachedRemove').addEventListener('click', () => {
    keepDraft(state.selectedSession, { image: null });
    refresh('composer');
  });
  document.addEventListener('paste', (event) => {
    const image = [...(event.clipboardData?.items ?? [])].find((item) => item.type.startsWith('image/'));
    if (!image || !canAttach() || !conversationVisible()) return;
    event.preventDefault();
    attach(image.getAsFile());
  });
}

function initDrop() {
  const view = $('#chatView');
  const hint = $('#dropHint');
  const hasFiles = ({ dataTransfer }) => dataTransfer?.types.includes('Files') === true;
  view.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    // Without this the browser leaves the page and opens the file, also where it can't be attached.
    event.preventDefault();
    hint.hidden = !canAttach();
  });
  view.addEventListener('dragleave', ({ relatedTarget }) => {
    if (!view.contains(relatedTarget)) hint.hidden = true;
  });
  view.addEventListener('drop', (event) => {
    hint.hidden = true;
    if (!hasFiles(event)) return;
    event.preventDefault();
    attach(event.dataTransfer.files[0]);
  });
}

export function initComposer() {
  const box = $('#msgInput');
  register('composer', drawComposer);
  $('#sendButton').addEventListener('click', sendMessage);
  box.addEventListener('keydown', (event) => {
    if (event.isComposing || takeMentionKey(event)) return;
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    // Held down since it chose this session or picked a mention: nobody has asked to send the text.
    if (!event.repeat) sendMessage();
  });
  box.addEventListener('compositionstart', () => { state.composing = box; });
  box.addEventListener('compositionend', () => { state.composing = null; });
  box.addEventListener('input', () => {
    if (state.selectedSession === null) return;
    keepDraft(state.selectedSession, { text: box.value });
    showBoxError(null);
    fitBox();
    updateMentions();
  });
  initMentions();
  initAttach();
  initDrop();
  on('message_rejected', ({ sessionId, reason }) => showNotDelivered(sessionId, failure(false, true), reason));
  on('upload_rejected', ({ sessionId, reason, withText }) => showNotDelivered(sessionId, failure(true, withText), reason));
}
