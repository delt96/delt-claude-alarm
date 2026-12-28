import { idsOf, photosReady, placeOf, withoutSent } from './photos.js';
import { isResting } from './presses.js';
import { refresh } from './render.js';
import { state } from './state.js';

// What is written for a run and not sent yet, with the photos for it. A key is the kind of the field and the id of the run.
export const draftOf = (key) => state.drafts[key]?.text ?? '';
export const talkKey = (runId) => `run:${runId}`;

function keepDraft(key, change) {
  const { text, photos = [], photoNotices = [] } = { text: '', ...state.drafts[key], ...change };
  if (!text && !photos.length && !photoNotices.length) delete state.drafts[key];
  else state.drafts[key] = { text, ...(photos.length && { photos }), ...(photoNotices.length && { photoNotices }) };
}

export const talkPlace = (runId) => {
  const key = talkKey(runId);
  return placeOf(() => state.drafts[key], (change) => keepDraft(key, change), () => refresh('runDock'));
};

export const fixPlace = (runId) => placeOf(() => state.fixes[runId],
  (change) => { state.fixes[runId] = { text: '', ...state.fixes[runId], ...change }; },
  () => refresh('runDock', 'reader'));

// Something more can have been written until the hub answered.
export const unsent = (now, sent) => (now.startsWith(sent) ? now.slice(sent.length) : now);

export function drawDraft(input, key) {
  const text = draftOf(key);
  // Writing it anew would break off text that is being composed.
  if (input.value !== text) input.value = text;
}

// send(text, photoIds) resolves to whether the hub took it. The talk can send photos without a text.
export async function sendDraft(key, send) {
  const { text = '', photos = [], photoNotices = [] } = state.drafts[key] ?? {};
  const ids = idsOf(photos);
  if ((!text.trim() && !photos.length) || !photosReady(photos) || !(await send(text, ids))) return;
  const { photos: currentPhotos = [], photoNotices: currentNotices = [] } = state.drafts[key] ?? {};
  keepDraft(key, {
    text: unsent(draftOf(key), text),
    photos: withoutSent(currentPhotos, ids),
    photoNotices: currentNotices.filter((notice) => !photoNotices.includes(notice)),
  });
  refresh('runDock');
}

// Enter does what a press of the button does, but only while that is this act.
export function initDraft(input, button, { act, keyOf, press }) {
  input.addEventListener('input', () => {
    keepDraft(keyOf(state.selectedRun), { text: input.value });
    refresh('runDock');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    // While it rests, an answer has only just come that the text was not written for.
    if (!event.repeat && !button.disabled && button.dataset.act === act && !isResting('run')) press();
  });
}
