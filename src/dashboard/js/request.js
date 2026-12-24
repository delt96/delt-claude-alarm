import { t } from './i18n.js';

// Resolves to what the hub answered. When it refused or could not be reached, error says why: { text } in the words of the
// hub, or { key, params } for a text of the page, which is put into words only when it is drawn.
export async function request(url, body) {
  const res = await fetch(url, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!res) return { error: { key: 'common.offline' } };
  const answer = await res.json().catch(() => null);
  if (res.ok && answer && !answer.error) return answer;
  return { ...answer, error: answer?.error ? { text: answer.error } : { key: 'common.failed', params: { status: res.status } } };
}

export const wordsOf = (told) => (told ? told.text ?? t(told.key, told.params) : '');
