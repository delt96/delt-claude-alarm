export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function stripMarkdown(s) {
  return s
    .replace(/```[\s\S]*?```/g, '')       // code blocks
    .replace(/`([^`]+)`/g, '$1')           // inline code
    .replace(/\*\*(.+?)\*\*/g, '$1')       // bold
    .replace(/\*(.+?)\*/g, '$1')           // italic
    .replace(/^#{1,3}\s+/gm, '')           // headings
    .replace(/^- /gm, '· ')               // list items
    .replace(/\n{2,}/g, '\n')              // multiple newlines
    .trim();
}

export function readableUrl(url) {
  try { return decodeURI(url); } catch { return url; }
}

function splitTrailing(url) {
  const count = (s, ch) => s.split(ch).length - 1;
  let opens = count(url, '('), closes = count(url, ')');
  let openBrackets = count(url, '['), closeBrackets = count(url, ']');
  let end = url.length;
  while (end > 0) {
    const c = url[end - 1];
    if (`.,;:!?'"*_~`.includes(c)) end--;
    else if (c === ')' && closes > opens) { closes--; end--; }
    else if (c === ']' && closeBrackets > openBrackets) { closeBrackets--; end--; }
    else break;
  }
  return [url.slice(0, end), url.slice(end)];
}

// Copy of src/shared/links.ts (used for Telegram); test/dashboard-links.test.ts runs both on one case list.
// keep gets a third argument (true for a bare URL) so inlineMarkdown can tell label sources apart.
export function linkify(text, keep) {
  return text.replace(/\[([^\]\n]{1,300})\]\(([^\s()\u0000\uE000\uE001]*(?:\([^\s()\u0000\uE000\uE001]*\)[^\s()\u0000\uE000\uE001]*)*)\)|(https?:\/\/[^\s<>"'`\u0000\uE000\uE001]+)/gi, (match, title, href, bare) => {
    if (bare === undefined) return /^https?:\/\//i.test(href) ? keep(href, title, false) : match;
    const [url, tail] = splitTrailing(bare);
    return /^https?:\/\/./i.test(url) ? keep(url, readableUrl(url), true) + tail : match;
  });
}
