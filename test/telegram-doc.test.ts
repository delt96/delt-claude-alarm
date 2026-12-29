// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutMarkdown, cutText, documentName, isPrivateChatId, mdToHtml, pagesOf, safeHtml, startOf, visibleLength } from '../src/hub/telegram-doc.js';

const NUL = String.fromCharCode(0);
const LONE_SURROGATE = /\p{Surrogate}/u;
const shown = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

function assertNested(html: string): void {
  const open: string[] = [];
  for (const [, slash, name] of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (slash) assert.equal(open.pop(), name, html);
    else open.push(name);
  }
  assert.deepEqual(open, [], html);
}

test('markdown becomes Telegram HTML', () => {
  assert.equal(mdToHtml('## T\n**b** *i* `a<b`'), '<b>T</b>\n<b>b</b> <i>i</i> <code>a&lt;b</code>');
  assert.equal(mdToHtml('|a|b|\n|-|-|\n|1|2|'), '<b>a | b</b>\n1 | 2');
  assert.equal(mdToHtml(`x${NUL}CODE0${NUL}y`), 'xCODE0y');
});

test('safeHtml keeps HTML whose tags nest', () => {
  assert.equal(safeHtml('**a** & <b>'), '<b>a</b> &amp; &lt;b&gt;');
  assert.equal(safeHtml('a\r\n**b**'), 'a\n<b>b</b>');
  assert.equal(safeHtml('|a|b|\r\n|-|-|\r\n|1|2|'), '<b>a | b</b>\n1 | 2');
});

test('safeHtml sends crossed bold and italics as plain text', () => {
  assert.equal(mdToHtml('**a *b** c*'), '<b>a <i>b</b> c</i>');
  assert.equal(safeHtml('**a *b** c* <'), '**a *b** c* &lt;');
});

test('safeHtml sends a code block inside inline code as plain text', () => {
  const md = '`a ```x``` b`';
  assert.equal(safeHtml(md), md);
});

test('a text within the limit is not cut', () => {
  assert.deepEqual(cutMarkdown('**abc**', 3), { html: '<b>abc</b>', truncated: false });
});

test('a cut shows at most the given characters', () => {
  assert.deepEqual(cutMarkdown('abcdef', 4), { html: 'abcd', truncated: true });
  assert.deepEqual(cutMarkdown('&&&&&&', 2), { html: '&amp;&amp;', truncated: true });
});

test('a cut never splits an emoji', () => {
  const family = '👨‍👩‍👧';
  for (let max = 0; max < 30; max++) {
    const { html } = cutMarkdown(family.repeat(5), max);
    assert.ok(visibleLength(html) <= max);
    assert.equal(html, family.repeat(Math.floor(max / family.length)));
  }
});

test('a cut inside formatting leaves the tags nested', () => {
  const md = 'intro\n```js\nconst a = 1;\n```\n**bold `code` [link](https://example.com/x)** *i* **a *b** c*';
  for (let max = 0; max < md.length; max++) {
    const { html } = cutMarkdown(md, max);
    assertNested(html);
    assert.ok(visibleLength(html) <= max, `${max}: ${html}`);
  }
});

test('a cut inside a code block closes it', () => {
  assert.deepEqual(cutMarkdown(`\`\`\`\n${'y'.repeat(50)}\n\`\`\``, 10), { html: `<pre>${'y'.repeat(9)}\n</pre>`, truncated: true });
});

test('a short or empty text is one page', () => {
  assert.deepEqual(pagesOf('**a**\nb'), ['<b>a</b>\nb']);
  assert.deepEqual(pagesOf(''), ['']);
  assert.deepEqual(pagesOf('\n\n'), ['']);
});

test('pages are split between lines and lose nothing', () => {
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i} <&> ${'x'.repeat(i % 40)}`);
  const pages = pagesOf(lines.join('\n'));
  assert.ok(pages.length > 1);
  for (const page of pages) assert.ok(visibleLength(page) <= 3500);
  assert.equal(pages.map(shown).join('\n'), lines.join('\n'));
});

test('a code block across pages is closed and opened again', () => {
  const code = Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`);
  const pages = pagesOf(['before', '```ts', ...code, '```', 'after **bold**'].join('\n'), 100);
  assert.ok(pages.length > 3);
  for (const page of pages) {
    assertNested(page);
    assert.ok(visibleLength(page) <= 100, page);
    assert.ok(!page.includes('```') && !page.includes('<pre></pre>'), page);
  }
  for (const page of pages.slice(1, -1)) assert.match(page, /^<pre>[\s\S]*<\/pre>$/);
  const text = pages.map(shown).join('\n');
  for (const line of code) assert.ok(text.includes(line), line);
  assert.ok(pages.at(-1)!.endsWith('after <b>bold</b>'));
});

test('a line longer than a page is split between characters', () => {
  for (const line of ['a'.repeat(95), '😀'.repeat(60), `\`\`\` ${'z'.repeat(95)}\`\`\``]) {
    const pages = pagesOf(line, 21);
    for (const page of pages) {
      assertNested(page);
      assert.ok(visibleLength(page) <= 21, page);
      assert.ok(!LONE_SURROGATE.test(page));
    }
    // A code block adds the line break before its closing fence.
    assert.equal(pages.map(shown).join('').replace(/\n/g, ''), line.replace(/```/g, ''));
  }
});

test('a fence is not cut in two', () => {
  const pages = pagesOf(`${'a'.repeat(9)}\`\`\`\ncode\n\`\`\``, 10);
  assert.equal(pages.map(shown).join('').replace(/\n/g, ''), `${'a'.repeat(9)}code`);
});

test('an unpaired fence is text and opens no block', () => {
  const lines = ['``` is a fence', ...Array.from({ length: 20 }, (_, i) => `line ${i}`)];
  const pages = pagesOf(lines.join('\n'), 40);
  assert.ok(pages.every((page) => !page.includes('<pre>')));
  assert.equal(pages.map(shown).join('\n'), lines.join('\n'));
});

test('every page of a mixed document nests and fits', () => {
  const block = ['# Title', '**a *b** c*', '|k|v|', '|-|-|', '|x|y|', '```', 'a < b && c', '```', `[doc](https://example.com/${'p'.repeat(80)}) 😀`];
  const md = Array.from({ length: 200 }, () => block.join('\n')).join('\n');
  for (const max of [3500, 4000, 60]) {
    for (const page of pagesOf(md, max)) {
      assertNested(page);
      assert.ok(visibleLength(page) <= max, page);
    }
  }
});

test('a document name drops what a file name cannot hold', () => {
  assert.equal(documentName('a/b\\c:d*e?f"g<h>i|j', '-v2.md'), 'abcdefghij-v2.md');
  assert.equal(documentName(`설계\n문서${NUL}${String.fromCharCode(0x202e)}`, '-turn-3.md'), '설계 문서-turn-3.md');
  assert.equal(documentName('..', '-v1.md'), 'document-v1.md');
  assert.equal(documentName('', '.md'), 'document.md');
});

test('a long label is shortened and the suffix kept', () => {
  assert.equal(documentName('x'.repeat(200), '-v12.md'), `${'x'.repeat(60)}-v12.md`);
  assert.equal(documentName('😀'.repeat(200), '.md'), `${'😀'.repeat(30)}.md`);
});

test('only a positive chat id is a private chat', () => {
  for (const id of ['1', '123456', 42]) assert.equal(isPrivateChatId(id), true, String(id));
  for (const id of ['', '0', '012', '-100123', '@channel', '12a', ' 12']) assert.equal(isPrivateChatId(id), false, id);
});

test('text is cut between characters, and the ellipsis counts', () => {
  assert.equal(cutText('abcd', 4), 'abcd');
  assert.equal(cutText('abcde', 4), 'abc…');
  assert.equal(cutText('a👨‍👩‍👧b', 4), 'a…');
  assert.equal(startOf('a👨‍👩‍👧b', 8), 'a');
  assert.equal(startOf('a👨‍👩‍👧b', 9), 'a👨‍👩‍👧');
  assert.equal(startOf('ab', 0), '');
});
