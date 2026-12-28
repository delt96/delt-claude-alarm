import { t } from './i18n.js';

const refusalOf = ({ status }, answer) => (answer?.error ? { text: answer.error } : { key: 'common.failed', params: { status } });

// Resolves to what the hub answered. When it refused or could not be reached, error says why: { text } in the words of the
// hub, or { key, params } for a text of the page, which is put into words only when it is drawn. A refusal also has status.
async function answerOf(url, init) {
  const res = await fetch(url, init).catch(() => null);
  if (!res) return { error: { key: 'common.offline' } };
  const answer = await res.json().catch(() => null);
  if (res.ok && answer && !answer.error) return answer;
  return { ...answer, error: refusalOf(res, answer), status: res.status };
}

export const request = (url, body) => answerOf(url, body && {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// The bytes of a file as they are: the hub takes a photo only as this type.
export const upload = (url, file) => answerOf(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });

// The same for a document, which comes as plain text: { text } or { error }.
export async function requestText(url) {
  const res = await fetch(url).catch(() => null);
  if (!res) return { error: { key: 'common.offline' } };
  if (!res.ok) return { error: refusalOf(res, await res.json().catch(() => null)) };
  return res.text().then((text) => ({ text }), () => ({ error: { key: 'common.offline' } }));
}

export const wordsOf = (told) => (told ? told.text ?? t(told.key, told.params) : '');
