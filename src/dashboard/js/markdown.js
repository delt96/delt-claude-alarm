import { esc, linkify } from './text.js';

// The href part is the same balanced-parentheses pattern as in linkify.
const FILE_LINK = /\[([^\]\n]{1,300})\]\(file:\/\/\/([^\s()\u0000\uE000\uE001]*(?:\([^\s()\u0000\uE000\uE001]*\)[^\s()\u0000\uE000\uE001]*)*)\)/gi;

// label is already escaped HTML; target is the address after file:///.
function fileRef(label, target) {
  const hash = /#L(\d+)(?:-L?(\d+))?$/.exec(target);
  let path = hash ? target.slice(0, hash.index) : target;
  try { path = decodeURIComponent(path); } catch {}
  // Decoding can produce the placeholder characters.
  path = path.replace(/[\uE000\uE001]/g, '\uFFFD');
  // Only a drive path is complete without the third slash.
  if (!/^[A-Za-z]:/.test(path)) path = '/' + path;
  const name = esc(path.split(/[\\/]/).pop() || path);
  // A name that is only the file name and a line adds nothing to what follows it; anything more stays in front.
  const own = label.startsWith(name) ? /^(?::\d+(?:-\d+)?)?$/.exec(label.slice(name.length)) : null;
  const lines = hash ? ':' + hash[1] + (hash[2] ? '-' + hash[2] : '') : (own?.[0] ?? '');
  return `<span class="fref" title="${esc(path)}">${own ? '' : label + ' '}${name}${lines}</span>`;
}

// A code span closes only on a backtick run of the same length; precomputing the next run of each length keeps this linear.
function keepCodeSpans(src, keep) {
  const runs = [...src.matchAll(/`+/g)];
  const nextSame = [];
  const seen = new Map();
  for (let k = runs.length - 1; k >= 0; k--) {
    nextSame[k] = seen.get(runs[k][0].length);
    seen.set(runs[k][0].length, k);
  }
  let out = '';
  let pos = 0;
  for (let k = 0; k < runs.length; k++) {
    const open = runs[k];
    const m = nextSame[k];
    if (open.index < pos || m === undefined) continue;
    let body = src.slice(open.index + open[0].length, runs[m].index);
    if (body.length >= 2 && body[0] === ' ' && body.at(-1) === ' ' && body.trim()) body = body.slice(1, -1);
    out += src.slice(pos, open.index) + keep(`<code>${esc(body)}</code>`);
    pos = runs[m].index + runs[m][0].length;
  }
  return out + src.slice(pos);
}

export function inlineMarkdown(text) {
  const kept = [];
  const keep = (part) => `\uE000${kept.push(part) - 1}\uE001`;
  // Single restore pass on purpose: a recursive restore would expand code into href attributes.
  const restore = (html) => html.replace(/\uE000(\d+)\uE001/g, (m, n) => kept[Number(n)] ?? m);
  let src = String(text ?? '').replace(/[\uE000\uE001]/g, '\uFFFD');
  src = keepCodeSpans(src, keep);
  // A browser cannot open file:// from an http page, so these become text. Code spans are kept by now.
  src = src.replace(FILE_LINK, (_m, label, target) => keep(fileRef(restore(esc(label)).replace(/<\/?code>/g, ''), target)));
  const link = (href, label, bare) => {
    // Bare-URL labels come from readableUrl, which can percent-decode markers; only explicit [label](url) text holds real placeholders.
    const text = bare ? esc(label.replace(/[\uE000\uE001]/g, '\uFFFD')) : restore(esc(label));
    return keep(`<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`);
  };
  // A bare URL stops only at whitespace, so text glued after "**url**" would end up in the address; link the bold URL first.
  src = src.replace(/\*\*(https?:\/\/[^\s*<>"'`\u0000\uE000\uE001]+)\*\*/gi, (m, url) => '**' + linkify(url, link) + '**');
  src = linkify(src, link);
  let html = esc(src);
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  return restore(html);
}

// Same fence rules as readFence/closesFence in src/flow/tasks.ts, so task parsing and the preview agree on what is code.
function mdFence(line) {
  const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
  if (!marker) return undefined;
  const info = line.slice(marker.length).trim();
  if (marker[0] === '`' && info.includes('`')) return undefined;
  return { marker, info };
}

// Same as isBlank in src/flow/text.ts: the engine counts U+200B and U+2060 as blank, so a closing fence followed by them still closes.
export function isBlank(s) {
  return !/[^\s\u200B\u2060]/u.test(s);
}

function mdClosesFence(opener, line) {
  const close = mdFence(line.trim());
  return !!close && close.marker.startsWith(opener.marker) && isBlank(close.info);
}

function mdIndent(line) {
  let width = 0;
  for (const c of line) {
    if (c === ' ') width++;
    else if (c === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
}

function mdColumns(s) {
  let width = 0;
  for (const c of s) width += c === '\t' ? 4 - (width % 4) : 1;
  return width;
}

// Same wrapper rule as parsePlanTasks in src/flow/tasks.ts: the engine parses a plan without its outer fence but stores the text as is.
export function unwrapPlanFence(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const first = lines.findIndex((l) => !isBlank(l));
  if (first === -1) return String(text ?? '');
  let last = lines.length - 1;
  while (last > first && isBlank(lines[last])) last--;
  const opening = mdFence(lines[first].trim());
  const closing = mdFence(lines[last].trim());
  if (first < last && opening && opening.marker[0] === '`' && closing && ['', 'markdown', 'md'].includes(opening.info.toLowerCase())
    && closing.marker.startsWith(opening.marker) && isBlank(closing.info)) {
    return lines.slice(first + 1, last).join('\n');
  }
  return String(text ?? '');
}

function mdDedent(line, width) {
  let col = 0;
  let k = 0;
  while (k < line.length && col < width && (line[k] === ' ' || line[k] === '\t')) {
    col += line[k] === '\t' ? 4 - (col % 4) : 1;
    k++;
  }
  return line.slice(k);
}

const MD_TABLE_SEP = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
const MD_PIPE = /(?<!\\)\|/;
const MD_ITEM = /^([ \t]*)([-*+]|(\d+)[.)])(?:[ \t]+(.*))?$/;

function mdCells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

export function renderMarkdown(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let para = [];
  const lists = [];
  let listGap = false;
  const code = (body) => '<pre><code>' + esc(body) + '</code></pre>';
  const flushPara = () => {
    if (para.length) out.push('<p>' + para.map(inlineMarkdown).join('<br>') + '</p>');
    para = [];
  };
  const closeLists = () => {
    while (lists.length) out.push('</li></' + lists.pop().type + '>');
    listGap = false;
  };
  const flush = () => { flushPara(); closeLists(); };
  // Returns the index of the closing fence line (or lines.length when the fence is never closed).
  const codeBlock = (start, fence, dedent) => {
    const body = [];
    let j = start;
    for (; j < lines.length && !mdClosesFence(fence, lines[j]); j++) body.push(dedent ? mdDedent(lines[j], dedent) : lines[j]);
    out.push(code(body.join('\n')));
    return j;
  };

  let i = 0;
  if (lines[0].trimEnd() === '---') {
    const end = lines.findIndex((l, n) => n > 0 && l.trimEnd() === '---');
    // Only YAML-looking lines count; a document wrapped in "---" rules must not turn into one code block.
    if (end > 0 && lines.slice(1, end).every((l) => /^(?:\s*|\s*#.*|\s+\S.*|\s*-(?:\s.*)?|[^\s:][^:]*:(?:\s.*)?)$/.test(l))) {
      out.push(code(lines.slice(0, end + 1).join('\n')));
      i = end + 1;
    }
  }

  for (; i < lines.length; i++) {
    const line = lines[i];
    const content = line.trim();

    const fence = mdFence(content);
    if (fence) {
      const fenceIndent = mdIndent(line);
      // A fence indented past the current item's marker belongs to that item, so the list (and its numbering) goes on after it.
      const inItem = lists.length > 0 && fenceIndent > lists[lists.length - 1].last;
      if (inItem) flushPara();
      else flush();
      i = codeBlock(i + 1, fence, inItem ? fenceIndent : 0);
      if (inItem) listGap = false;
      continue;
    }

    if (!content) {
      flushPara();
      if (lists.length) listGap = true;
      continue;
    }

    const heading = /^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?$/.exec(content);
    if (heading) {
      flush();
      const n = heading[1].length;
      out.push('<h' + n + '>' + inlineMarkdown(heading[2]) + '</h' + n + '>');
      continue;
    }

    if (!para.length && /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(content)) {
      flush();
      out.push('<hr>');
      continue;
    }

    const next = lines[i + 1];
    // A pipe on either the header or the separator is required, otherwise "text\n---" would become a table.
    if (next !== undefined && MD_TABLE_SEP.test(next.trim()) && (MD_PIPE.test(content) || next.includes('|'))) {
      flush();
      const head = mdCells(content);
      const rows = [];
      let j = i + 2;
      for (; j < lines.length; j++) {
        const row = lines[j].trim();
        if (!row || !MD_PIPE.test(row) || mdFence(row) || /^#{1,6}[ \t]/.test(row) || MD_ITEM.test(lines[j])) break;
        rows.push(mdCells(lines[j]));
      }
      const cell = (tag, c) => '<' + tag + '>' + inlineMarkdown(c) + '</' + tag + '>';
      out.push('<table><thead><tr>' + head.map((c) => cell('th', c)).join('') + '</tr></thead>'
        + (rows.length ? '<tbody>' + rows.map((r) => '<tr>' + Array.from({ length: Math.max(head.length, r.length) }, (_, k) => cell('td', r[k] ?? '')).join('') + '</tr>').join('') + '</tbody>' : '')
        + '</table>');
      i = j - 1;
      continue;
    }

    const item = MD_ITEM.exec(line);
    if (item && (!para.length || item[4])) {
      flushPara();
      const indent = mdIndent(item[1]);
      const type = item[3] === undefined ? 'ul' : 'ol';
      // base: first item's indent, closes the level when a later item is shallower; last: previous item's indent, decides nesting.
      let top = lists[lists.length - 1];
      if (top && indent < top.last + 2) {
        while (lists.length > 1 && indent < top.base) {
          out.push('</li></' + lists.pop().type + '>');
          top = lists[lists.length - 1];
        }
      }
      if (!top || indent >= top.last + 2) {
        out.push('<' + type + '><li>');
        lists.push({ type, base: indent, last: indent });
      } else if (top.type !== type) {
        out.push('</li></' + top.type + '><' + type + '><li>');
        top.type = type;
        top.base = indent;
        top.last = indent;
      } else {
        out.push('</li><li>');
        top.last = indent;
      }
      listGap = false;
      const itemFence = item[4] && mdFence(item[4].trim());
      if (itemFence) {
        i = codeBlock(i + 1, itemFence, mdColumns(line.slice(0, line.length - item[4].length)));
        continue;
      }
      out.push(inlineMarkdown((item[4] ?? '').trim()));
      continue;
    }

    if (lists.length && !listGap) {
      out.push('<br>' + inlineMarkdown(content));
      continue;
    }
    // An indented line after a blank line is still part of the current item, so the list keeps its numbering.
    if (lists.length && mdIndent(line) > lists[lists.length - 1].last) {
      out.push('<br><br>' + inlineMarkdown(content));
      listGap = false;
      continue;
    }
    closeLists();
    para.push(content);
  }
  flush();
  return out.join('');
}
