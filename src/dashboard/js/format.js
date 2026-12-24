import { t } from './i18n.js';
import { state } from './state.js';

const locale = () => (state.language === 'ko' ? 'ko-KR' : 'en-US');
const two = (n) => String(n).padStart(2, '0');

export function formatTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '';
  if (n < 1000) return String(Math.round(n));
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return t('time.seconds', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('time.minutes', { n: m });
  return t('time.hours', { h: Math.floor(m / 60), m: m % 60 });
}

export function formatClock(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return two(d.getHours()) + ':' + two(d.getMinutes());
}

export function agoText(ms, now) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return t('time.unknown');
  const s = Math.floor((now - ms) / 1000);
  if (s < 5) return t('time.now');
  if (s < 60) return t('time.secondsAgo', { n: s });
  if (s < 3600) return t('time.minutesAgo', { n: Math.floor(s / 60) });
  if (s < 86400) return t('time.hoursAgo', { n: Math.floor(s / 3600) });
  return new Date(ms).toLocaleDateString(locale());
}

export function waitingText(since, now) {
  return t('time.waiting', { time: formatDuration(Math.max(0, now - since)) });
}

export function isSameDay(a, b) {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

export function formatDate(at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return '';
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

// '' for today
export const dateText = (at, now) => (isSameDay(at, now) ? '' : formatDate(at));

export function messageTime(at, now) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return { text: '', title: '' };
  return { text: dateText(at, now) || formatClock(at), title: new Date(at).toLocaleString(locale()) };
}
