import { t } from './i18n.js';

const refusalOf = ({ status }, answer) => (answer?.error ? { text: answer.error } : { key: 'common.failed', params: { status } });

// Resolves to what the hub answered. When it refused or could not be reached, error says why: { text } in the words of the
// hub, or { key, params } for a text of the page, which is put into words only when it is drawn. A refusal also has status.
export async function request(url, body) {
  const res = await fetch(url, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!res) return { error: { key: 'common.offline' } };
  const answer = await res.json().catch(() => null);
  if (res.ok && answer && !answer.error) return answer;
  return { ...answer, error: refusalOf(res, answer), status: res.status };
}

// The same for a document, which comes as plain text: { text } or { error }.
export async function requestText(url) {
  const res = await fetch(url).catch(() => null);
  if (!res) return { error: { key: 'common.offline' } };
  if (!res.ok) return { error: refusalOf(res, await res.json().catch(() => null)) };
  return res.text().then((text) => ({ text }), () => ({ error: { key: 'common.offline' } }));
}

export const wordsOf = (told) => (told ? told.text ?? t(told.key, told.params) : '');
