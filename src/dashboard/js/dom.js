import { agoText, waitingText } from './format.js';

export function $(selector) {
  return document.querySelector(selector);
}

// Writing the same text again would drop the reader's selection.
export function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

const made = new WeakMap();  // child -> { key, markup } it was made from

// One child per key. A child is replaced only when its markup differs from last time and it is not busy, and only
// children that changed their place are moved: moving a node takes away its focus and breaks off text input.
// The markup holds no relative time, which would make it differ every time: it carries data-ago or data-wait instead.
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
    if (child !== at && at?.nextElementSibling === child) {
      // The child here belongs further down: take it out instead of moving all that follow it.
      at.remove();
      at = child;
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
}

const marked = (root, selector) => [...(root.matches?.(selector) ? [root] : []), ...root.querySelectorAll(selector)];

// Number('') is 0, which would be a time in 1970.
const stamp = (value) => (value === '' ? NaN : Number(value));
