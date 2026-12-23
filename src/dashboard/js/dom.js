import { agoText, messageTime, waitingText } from './format.js';
import { state } from './state.js';

export function $(selector) {
  return document.querySelector(selector);
}

// Writing the same text again would drop the reader's selection.
export function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

// A browser takes the focus away from a control that gets disabled. It gets it back with the lock gone, unless the person
// has gone on to another one: settings.js then forgets it.
export function lock(control, locked) {
  if (locked && control === document.activeElement) state.lockedFocus = control;
  control.disabled = locked;
  if (locked || state.lockedFocus !== control) return;
  state.lockedFocus = null;
  control.focus();
}

const made = new WeakMap();  // child -> { key, markup } it was made from

// One child per key. A child is replaced only when its markup differs from last time and it is not busy, and only
// children that changed their place are moved: moving a node takes away its focus and breaks off text input. A busy child
// stays where it is and the others are moved around it.
// The markup holds no relative time, which would make it differ every time: it carries data-ago, data-wait or data-at instead.
export function keyed(container, items, { key, html, busy }) {
  const old = new Map();
  for (const child of [...container.children]) {
    if (made.has(child)) old.set(made.get(child).key, child);
    else child.remove();
  }
  const wanted = new Map();
  for (const item of items) {
    const name = key(item);
    if (wanted.has(name)) continue;
    const markup = html(item);
    const child = old.get(name);
    old.delete(name);
    if (child && (made.get(child).markup === markup || busy?.(child))) {
      wanted.set(name, child);
      continue;
    }
    const fresh = build(container.ownerDocument, markup);
    made.set(fresh, { key: name, markup });
    refreshTimes(fresh, Date.now());
    child?.replaceWith(fresh);
    wanted.set(name, fresh);
  }
  for (const child of old.values()) child.remove();

  let at = container.firstElementChild;
  for (const child of wanted.values()) {
    // What stands before the child belongs further down: take it out instead of moving all that follow it, or a busy child.
    while (at && at !== child && !busy?.(at) && child.parentNode === container && (at.nextElementSibling === child || busy?.(child))) {
      const next = at.nextElementSibling;
      at.remove();
      at = next;
    }
    if (child === at) at = at.nextElementSibling;
    else container.insertBefore(child, at);
  }
}

function build(owner, markup) {
  const template = owner.createElement('template');
  template.innerHTML = markup;
  return template.content.firstElementChild;
}

export function refreshTimes(root, now) {
  for (const el of marked(root, '[data-ago]')) setText(el, agoText(stamp(el.dataset.ago), now));
  for (const el of marked(root, '[data-wait]')) {
    const since = stamp(el.dataset.wait);
    setText(el, Number.isNaN(since) ? '' : waitingText(since, now));
  }
  for (const el of marked(root, '[data-at]')) {
    const { text, title } = messageTime(stamp(el.dataset.at), now);
    setText(el, text);
    el.title = title;
  }
}

const marked = (root, selector) => [...(root.matches?.(selector) ? [root] : []), ...root.querySelectorAll(selector)];

// Number('') is 0, which would be a time in 1970.
const stamp = (value) => (value === '' ? NaN : Number(value));
