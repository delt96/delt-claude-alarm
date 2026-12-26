import { isResting } from './presses.js';
import { refresh } from './render.js';
import { state } from './state.js';

// The texts for a run that are not sent yet. A key is the kind of the field and the id of the run.
export const draftOf = (key) => state.drafts[key]?.text ?? '';

function keepDraft(key, text) {
  if (text) state.drafts[key] = { text };
  else delete state.drafts[key];
}

// Something more can have been written until the hub answered.
export const unsent = (now, sent) => (now.startsWith(sent) ? now.slice(sent.length) : now);

export function drawDraft(input, key) {
  const text = draftOf(key);
  // Writing it anew would break off text that is being composed.
  if (input.value !== text) input.value = text;
}

// send(text) resolves to whether the hub took it.
export async function sendDraft(key, send) {
  const text = draftOf(key);
  if (!text.trim() || !(await send(text))) return;
  keepDraft(key, unsent(draftOf(key), text));
  refresh('runDock');
}

// Enter does what a press of the button does, but only while that is this act.
export function initDraft(input, button, { act, keyOf, press }) {
  input.addEventListener('input', () => {
    keepDraft(keyOf(state.selectedRun), input.value);
    refresh('runDock');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    // While it rests, an answer has only just come that the text was not written for.
    if (!event.repeat && !button.disabled && button.dataset.act === act && !isResting('run')) press();
  });
}
