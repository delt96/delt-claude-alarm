import { $ } from './dom.js';
import { t } from './i18n.js';
import { register } from './render.js';

const THEME_STORAGE_KEY = 'claude-alarm-theme';

const isDark = () => document.documentElement.dataset.theme === 'dark';

function drawTheme() {
  const label = t(isDark() ? 'list.toLight' : 'list.toDark');
  $('#themeButton').title = label;
  $('#themeButton').setAttribute('aria-label', label);
}

export function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_STORAGE_KEY); } catch {}
  document.documentElement.dataset.theme = saved === 'light' ? 'light' : 'dark';
  register('theme', drawTheme);
  $('#themeButton').addEventListener('click', () => {
    const next = isDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch {}
    drawTheme();
  });
}
