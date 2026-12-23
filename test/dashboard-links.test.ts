import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LINK_CASES, LINK_CASE_KEEP, SLOW_INPUTS } from './helpers/link-cases.js';
// @ts-expect-error plain browser module without types
import { linkify } from '../src/dashboard/js/text.js';
// @ts-expect-error plain browser module without types
import { readingHtml } from '../src/dashboard/js/conversation.js';
// @ts-expect-error plain browser module without types
import { renderMarkdown } from '../src/dashboard/js/markdown.js';

const A = (href: string, label: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;

for (const c of LINK_CASES) {
  test(`dashboard linkify matches the shared rules: ${c.name}`, () => {
    assert.equal(linkify(c.input, LINK_CASE_KEEP), c.output);
  });
}

test('a markdown link renders as an anchor that opens a new tab', () => {
  assert.equal(renderMarkdown('[문서](http://h/?a=1&b=2)'), `<p>${A('http://h/?a=1&amp;b=2', '문서')}</p>`);
});

test('quotes and angle brackets in links are escaped', () => {
  assert.equal(renderMarkdown('[<b>](http://h/"q)'), `<p>${A('http://h/&quot;q', '&lt;b&gt;')}</p>`);
});

test('a bare url shows decoded text', () => {
  assert.equal(renderMarkdown('보기: http://h/?n=%EC%9D%B4.'), `<p>보기: ${A('http://h/?n=%EC%9D%B4', 'http://h/?n=이')}.</p>`);
});

test('urls inside code stay code and stars inside code stay literal', () => {
  assert.equal(renderMarkdown('`http://h/x` `a*b*c`'), '<p><code>http://h/x</code> <code>a*b*c</code></p>');
  assert.equal(renderMarkdown('```\nhttp://h/x\n```'), '<pre><code>http://h/x</code></pre>');
});

test('stars and underscores in a url do not become emphasis', () => {
  assert.equal(renderMarkdown('http://h/a*b*c'), `<p>${A('http://h/a*b*c', 'http://h/a*b*c')}</p>`);
});

const REGRESSION: Array<[string, string]> = [
  ['**굵게** 그리고 *기울임*', '<p><strong>굵게</strong> 그리고 *기울임*</p>'],
  ['# 제목\n본문', '<h1>제목</h1><p>본문</p>'],
  ['```js\nconst a = 1;\nconst b = 2;\n```\n다음 줄', '<pre><code>const a = 1;\nconst b = 2;</code></pre><p>다음 줄</p>'],
  ['`x` 와 `y`', '<p><code>x</code> 와 <code>y</code></p>'],
  ['- 하나\n- 둘\n\n끝', '<ul><li>하나</li><li>둘</li></ul><p>끝</p>'],
  ['| a | b |\n|---|---|\n| 1 | 2 |\n다음', '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table><p>다음</p>'],
  ['<script>alert(1)</script>', '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'],
  ['줄1\n줄2', '<p>줄1<br>줄2</p>'],
];

for (const [input, output] of REGRESSION) {
  test(`markdown without links renders like the Flow page: ${JSON.stringify(input)}`, () => {
    assert.equal(renderMarkdown(input), output);
  });
}

test('links get a visible style in message bodies', () => {
  const css = fs.readFileSync(new URL('../src/dashboard/css/chat.css', import.meta.url), 'utf8');
  assert.match(readingHtml('http://h/x'), /^<div class="md">/);
  assert.match(css, /\.md a \{[^}]*color: var\(--link\)/);
});

for (const s of SLOW_INPUTS) {
  test(`dashboard linkify stays fast: ${s.name}`, () => {
    const started = performance.now();
    linkify(s.input, LINK_CASE_KEEP);
    assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
  });
}

test('inline code in a link title renders inside the anchor', () => {
  assert.equal(renderMarkdown('[`#123`](https://g/p/123)'), `<p>${A('https://g/p/123', '<code>#123</code>')}</p>`);
});

test('code right after a bare url stays out of the href', () => {
  assert.equal(renderMarkdown('http://h/x`code`'), `<p>${A('http://h/x', 'http://h/x')}<code>code</code></p>`);
});

test('a bold bare url stays bold and links to the right address', () => {
  assert.equal(renderMarkdown('**http://h/x**'), `<p><strong>${A('http://h/x', 'http://h/x')}</strong></p>`);
});

test('placeholder-shaped text in the input is not replaced by kept parts', () => {
  assert.equal(renderMarkdown('\uE0000\uE001 `c`'), '<p>\uFFFD0\uFFFD <code>c</code></p>');
});

test('a table keeps empty cells so columns stay aligned', () => {
  assert.equal(
    renderMarkdown('| | 쪽수 | 깨진 그림 |\n|---|---|---|\n| 상원 | 113 | |\n'),
    '<table><thead><tr><th></th><th>쪽수</th><th>깨진 그림</th></tr></thead>'
      + '<tbody><tr><td>상원</td><td>113</td><td></td></tr></tbody></table>',
  );
});

const flowHtml = fs.readFileSync(new URL('../src/dashboard/flow.html', import.meta.url), 'utf8');

function loadFlow() {
  const start = flowHtml.indexOf('// --- flow helpers ---');
  const end = flowHtml.indexOf('// --- end flow helpers ---');
  assert.ok(start > 0 && end > start, 'flow helper anchors not found');
  const flowCtx: Record<string, any> = {};
  vm.createContext(flowCtx);
  vm.runInContext(flowHtml.slice(start, end), flowCtx);
  return flowCtx;
}

const flowCtx = loadFlow();

for (const c of LINK_CASES) {
  test(`flow linkify matches the shared rules: ${c.name}`, () => {
    assert.equal(flowCtx.linkify(c.input, LINK_CASE_KEEP), c.output);
  });
}

for (const s of SLOW_INPUTS) {
  test(`flow linkify stays fast: ${s.name}`, () => {
    const started = performance.now();
    flowCtx.linkify(s.input, LINK_CASE_KEEP);
    assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
  });
}
