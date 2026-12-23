import { $ } from './dom.js';
import { refresh } from './render.js';
import { state } from './state.js';

// What is pressed right after something has changed was meant for what was there before.
const REST_MS = 400;

// What Enter presses. In a field of one line it presses the button of the form.
const PRESSED_BY_ENTER = 'button, a[href], input';

export const isResting = (name) => state.rests[name] !== undefined;

export function rest(name, ended) {
  clearTimeout(state.rests[name]);
  state.rests[name] = setTimeout(() => {
    delete state.rests[name];
    ended?.();
  }, REST_MS);
}

// For a place whose buttons have moved or have become other ones.
export function restClicks(place, ended) {
  state.outdatedPresses[place] = true;
  rest(place, ended);
}

// take() gets what was clicked, but only a click that was meant for what is there now. atOnce is a selector of the buttons
// that are taken in any case.
export function guardClicks(place, root, take, atOnce) {
  const refuses = (target, rests) => rests && !(atOnce && target.closest(atOnce));
  // A finger tells of its press only here: mousedown and click both come when it is lifted, for what is under it by then.
  document.addEventListener('pointerdown', () => { state.outdatedPresses[place] = isResting(place); }, true);
  // The focus on Allow would let the next Enter allow, and after the mouse the browser shows no sign of it. A click that is
  // not taken leaves it there, and so does a press with the right button or one that is called off. Only buttons: whoever
  // presses an answer field goes on writing, and without the focus the text and its Enter would go somewhere else.
  root.addEventListener('mousedown', (event) => {
    const button = event.target.closest('button');
    if (button && (refuses(button, state.outdatedPresses[place]) || button.matches('[class*="perm-"]'))) event.preventDefault();
  });
  root.addEventListener('click', ({ target, detail }) => {
    // A button that is pressed with the keyboard sends a click without a count, also while the mouse is held down.
    const byMouse = detail > 0;
    if (refuses(target, byMouse ? state.outdatedPresses[place] : isResting(place))) return;
    state.mousePress = byMouse;
    try { take(target); } finally { state.mousePress = false; }
  });
}

// A browser takes the focus away from a control that gets disabled. It gets it back with the lock gone, unless the person
// has gone on to another one: see initPresses().
export function lock(control, locked) {
  if (locked && control === document.activeElement) state.lockedFocus = control;
  control.disabled = locked;
  if (locked || state.lockedFocus !== control) return;
  state.lockedFocus = null;
  control.focus();
}

export function initPresses() {
  document.addEventListener('focusin', () => { state.lockedFocus = null; });
  // While Enter is held down a browser presses the focused button again and again, and also the one that gets the focus in
  // the meantime. Space presses only when it is let go.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.repeat && event.target.matches?.(PRESSED_BY_ENTER)) event.preventDefault();
  }, true);
}

const isGone = (control) => !control.isConnected || control.closest('[hidden]') !== null;
const keyOf = (control) => control.closest('[data-key]')?.dataset.key;

// For what is drawn in the right column. Without the focus on its control the next Enter or Esc would answer a request in
// the dock. So the focus goes to the same control of the item that was drawn anew, or else to the column, where the keys
// do nothing. Whoever pressed with the mouse is not going on with the keys from that button.
export function keepFocus(root, draw) {
  const held = root.contains(document.activeElement) ? document.activeElement : null;
  const key = held && keyOf(held);
  draw();
  if (!held || !isGone(held)) return;
  const again = [...root.querySelectorAll('[data-act]')]
    .find((control) => control.dataset.act === held.dataset.act && keyOf(control) === key && !isGone(control));
  if (again) again.focus({ preventScroll: true });
  else if (!state.mousePress) $('#railBody').focus({ preventScroll: true });
  refresh('shortcut');
}
