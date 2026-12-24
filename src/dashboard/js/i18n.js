import { state } from './state.js';
import { STRINGS } from './strings.js';

export function t(key, params = {}) {
  if (!Object.hasOwn(STRINGS, key)) throw new Error(`no screen text: ${key}`);
  const text = STRINGS[key][state.language === 'ko' ? 0 : 1];
  return text.replace(/\{(\w+)(?::([^/}]+)\/([^}]+))?\}/g, (whole, name, one, more) => {
    if (!Object.hasOwn(params, name)) return whole;
    return one === undefined ? String(params[name]) : Number(params[name]) === 1 ? one : more;
  });
}

export function resolveLanguage(setting, browserLanguage) {
  if (setting === 'ko' || setting === 'en') return setting;
  return /^ko(-|$)/i.test(browserLanguage ?? '') ? 'ko' : 'en';
}

export function setLanguageSetting(setting) {
  const language = resolveLanguage(setting, globalThis.navigator?.language);
  const changed = language !== state.language;
  state.languageSetting = setting;
  state.language = language;
  if (typeof document !== 'undefined') document.documentElement.lang = language;
  return changed;
}

const MARKS = [
  ['data-t', (el, text) => { el.textContent = text; }],
  ['data-t-title', (el, text) => el.setAttribute('title', text)],
  ['data-t-label', (el, text) => el.setAttribute('aria-label', text)],
  ['data-t-placeholder', (el, text) => el.setAttribute('placeholder', text)],
];

export function applyLanguage(root) {
  for (const [mark, put] of MARKS) {
    for (const el of root.querySelectorAll(`[${mark}]`)) put(el, t(el.getAttribute(mark)));
  }
}
