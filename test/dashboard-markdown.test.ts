import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parsePlanTasks } from '../src/flow/tasks.js';
import { assertOnlyAllowedMarkup, BLOCK_INPUTS, INLINE_EXTRA, INLINE_INPUTS } from './helpers/markdown-cases.js';
// @ts-expect-error plain browser module without types
import * as markdown from '../src/dashboard/js/markdown.js';
// @ts-expect-error plain browser module without types
import * as text from '../src/dashboard/js/text.js';

const flowHtml = fs.readFileSync(new URL('../src/dashboard/flow.html', import.meta.url), 'utf8');
const start = flowHtml.indexOf('// --- flow helpers ---');
const end = flowHtml.indexOf('// --- end flow helpers ---');
assert.ok(start > 0 && end > start, 'flow helper anchors not found');
const flow: Record<string, any> = { ...text, ...markdown };
vm.createContext(flow);
vm.runInContext(flowHtml.slice(start, end), flow);
const { previewHtml, tasksHtml } = flow;
const { inlineMarkdown, renderMarkdown } = markdown;

const INPUTS = [...BLOCK_INPUTS, ...INLINE_INPUTS, ...INLINE_EXTRA];

const FILE_INPUTS = [
  '[engine.ts](file:///C:/w/src/engine.ts#L46)',
  '[engine.ts:10](file:///C:/w/src/engine.ts#L10-L20)',
  '[정지 처리](file:///C:/w/src/engine.ts#L46)',
  '[a](file:///C:/w/%EC%84%A4%EA%B3%84.md)',
  '[x](file:///C:/"onmouseover="alert(1).md)',
  '[<img src=x onerror=1>](file:///C:/w/a"<b>.md#L3)',
  '| [`a.ts`](file:///C:/w/a.ts) |\n|---|\n| **[b](file:///C:/w/b.ts)** |',
];

test('the markdown only uses allowed tags and attributes', () => {
  assert.ok(INPUTS.length > 40);
  for (const input of [...INPUTS, ...FILE_INPUTS]) {
    const fileRefs = input.includes('file:///');
    assertOnlyAllowedMarkup(renderMarkdown(input), input, { fileRefs });
    assertOnlyAllowedMarkup(inlineMarkdown(input), input, { fileRefs });
  }
});

const span = (title: string, text: string) => '<p><span class="fref" title="' + title + '">' + text + '</span></p>';

test('file links show the name and the line and cannot be followed', () => {
  const P = 'C:/w/src/engine.ts';
  assert.equal(renderMarkdown('[engine.ts](file:///C:/w/src/engine.ts#L46)'), span(P, 'engine.ts:46'));
  assert.equal(renderMarkdown('[engine.ts:10](file:///C:/w/src/engine.ts#L10-L20)'), span(P, 'engine.ts:10-20'));
  assert.equal(renderMarkdown('[정지 처리](file:///C:/w/src/engine.ts#L46)'), span(P, '정지 처리 engine.ts:46'));
  assert.equal(renderMarkdown('[a](file:///C:/w/%EC%84%A4%EA%B3%84.md)'), span('C:/w/설계.md', 'a 설계.md'));
  assert.equal(renderMarkdown('[engine.ts:10 정지 처리](file:///C:/w/src/engine.ts#L10)'), span(P, 'engine.ts:10 정지 처리 engine.ts:10'));
  assert.equal(renderMarkdown('[engine.ts:10](file:///C:/w/src/engine.ts)'), span(P, 'engine.ts:10'));
  assert.doesNotMatch(renderMarkdown('[x](file:///C:/"onmouseover="alert(1).md)'), /"onmouseover/);
});

test('a file link name loses its backticks and a path that cannot be decoded stays as written', () => {
  assert.equal(renderMarkdown('[`engine.ts`](file:///C:/w/engine.ts)'), span('C:/w/engine.ts', 'engine.ts'));
  assert.equal(renderMarkdown('[<b>](file:///C:/w/%E0%A4%A.ts)'), span('C:/w/%E0%A4%A.ts', '&lt;b&gt; %E0%A4%A.ts'));
  assert.equal(renderMarkdown('[a.ts](file:///home/u/a.ts)'), span('/home/u/a.ts', 'a.ts'));
});

test('a file address without brackets, or inside code, stays text', () => {
  assert.equal(renderMarkdown('file:///C:/w/a.ts'), '<p>file:///C:/w/a.ts</p>');
  assert.equal(renderMarkdown('`[a](file:///C:/w/a.ts)`'), '<p><code>[a](file:///C:/w/a.ts)</code></p>');
});

test('markers decoded from a file path do not pull in other parts', () => {
  const html = renderMarkdown('`<b>` [a](file:///C:/%EE%80%800%EE%80%81)');
  assert.doesNotMatch(html, /[\uE000\uE001]/);
  assert.equal(html.match(/<code>/g)!.length, 1);
});

test('a long run of brackets stays fast', () => {
  const started = performance.now();
  renderMarkdown('['.repeat(128000));
  renderMarkdown('[a](file:///'.repeat(5000));
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
});

function inline(text: string): string {
  assert.ok(INLINE_INPUTS.includes(text), `add to helpers/markdown-cases.ts: ${JSON.stringify(text)}`);
  return inlineMarkdown(text);
}

function assertNoActiveHtml(html: string) {
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /href\s*=\s*["']?\s*javascript:/i);
  assert.doesNotMatch(html, /href\s*=\s*["']?\s*data:/i);
}

test('inline: raw HTML is shown as text', () => {
  assert.equal(inline('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(inline('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(inline('a <b>bold</b> c'), 'a &lt;b&gt;bold&lt;/b&gt; c');
});

test('inline: code spans are escaped and keep ** literally', () => {
  assert.equal(inline('x `<b>x</b>` y'), 'x <code>&lt;b&gt;x&lt;/b&gt;</code> y');
  assert.equal(inline('`a**b**c`'), '<code>a**b**c</code>');
  assert.equal(inline('**`a**b`**'), '<strong><code>a**b</code></strong>');
});

test('inline: code spans pair backtick runs of the same length', () => {
  assert.equal(inline('``a`b``'), '<code>a`b</code>');
  assert.equal(inline('`` `<b>` ``'), '<code>`&lt;b&gt;`</code>');
  assert.equal(inline('`a`` b`'), '<code>a`` b</code>');
  assert.equal(inline('``a` b'), '``a` b');
  assert.equal(inline('`  `'), '<code>  </code>');
  assert.equal(inline('x ``**y**`` `z`'), 'x <code>**y**</code> <code>z</code>');
});

test('inline: unmatched backtick runs stay fast', () => {
  const line = Array.from({ length: 4000 }, (_, n) => '`'.repeat((n % 60) + 1) + 'a').join('');
  const started = Date.now();
  inlineMarkdown(line);
  inlineMarkdown('`'.repeat(50000));
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
});

test('inline: only http(s) links become anchors', () => {
  const js = inline('[x](javascript:alert(1))');
  assert.doesNotMatch(js, /<a /);
  assert.equal(js, '[x](javascript:alert(1))');
  const data = inline('[x](data:text/html,<script>alert(1)</script>)');
  assert.doesNotMatch(data, /<a /);
  assertNoActiveHtml(data);
});

test('inline: quotes inside href are escaped', () => {
  const html = inline('[a](http://h/"onmouseover=x)');
  const m = html.match(/<a href="([^"]*)"/);
  assert.ok(m, html);
  assert.equal(m![1], 'http://h/&quot;onmouseover=x');
  assert.doesNotMatch(html, /href="[^"]*"onmouseover/);
});

test('inline: link labels are escaped', () => {
  assert.equal(
    inline('[<b>](http://h/)'),
    '<a href="http://h/" target="_blank" rel="noopener noreferrer">&lt;b&gt;</a>',
  );
});

test('inline: code inside a link label stays code', () => {
  assert.equal(
    inline('[`#1`](https://g/1)'),
    '<a href="https://g/1" target="_blank" rel="noopener noreferrer"><code>#1</code></a>',
  );
});

test('inline: placeholder markers in the input cannot pull in kept parts', () => {
  const html = inline('\uE0000\uE001 `c`');
  assert.equal(html, '\uFFFD0\uFFFD <code>c</code>');
  assert.doesNotMatch(html, /[\uE000\uE001]/);
  const tricky = inline('[x](https://h/\uE0000\uE001) `<b>`');
  assert.doesNotMatch(tricky, /href="[^"]*<code>/);
  assert.doesNotMatch(tricky, /[\uE000\uE001]/);
});

test('inline: percent-encoded markers in a bare URL do not restore kept parts into its label', () => {
  const afterCode = inline('`<b>` https://h/%EE%80%800%EE%80%81');
  assert.equal(
    afterCode,
    '<code>&lt;b&gt;</code> <a href="https://h/%EE%80%800%EE%80%81" target="_blank" rel="noopener noreferrer">https://h/\uFFFD0\uFFFD</a>',
  );
  const afterLink = inline('[a](http://x/) https://h/%EE%80%800%EE%80%81');
  assert.equal(
    afterLink,
    '<a href="http://x/" target="_blank" rel="noopener noreferrer">a</a> <a href="https://h/%EE%80%800%EE%80%81" target="_blank" rel="noopener noreferrer">https://h/\uFFFD0\uFFFD</a>',
  );
  assert.equal(afterLink.match(/<a /g)!.length, 2);
  assert.doesNotMatch(afterLink, /<a [^>]*>[^<]*<a /);
  const explicit = inline('`x` [https://h/%EE%80%800%EE%80%81](https://h/%EE%80%800%EE%80%81)');
  assert.doesNotMatch(explicit, /<a [^>]*>[^<]*<code>/);
});

test('inline: code in an explicit label is restored even when the label equals the decoded URL', () => {
  assert.equal(
    inline('[https://h/`x`](https://h/%EE%80%800%EE%80%81)'),
    '<a href="https://h/%EE%80%800%EE%80%81" target="_blank" rel="noopener noreferrer">https://h/<code>x</code></a>',
  );
});

test('inline: bold wraps a link', () => {
  assert.equal(
    inline('**http://h/x**'),
    '<strong><a href="http://h/x" target="_blank" rel="noopener noreferrer">http://h/x</a></strong>',
  );
});

test('inline: no italic conversion', () => {
  assert.equal(inline('a * b * c'), 'a * b * c');
  assert.equal(inline('*x*'), '*x*');
});

test('inline: no active HTML in any result', () => {
  for (const input of [...INLINE_INPUTS, ...INLINE_EXTRA]) assertNoActiveHtml(inlineMarkdown(input));
});

function md(text: string): string {
  assert.ok(BLOCK_INPUTS.includes(text), `add to helpers/markdown-cases.ts: ${JSON.stringify(text)}`);
  return renderMarkdown(text);
}

const A = (href: string, label = href) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;

test('block: headings 1 to 6 need a space and use inline rendering', () => {
  assert.equal(md('# a\n## b\n### c\n#### d\n##### e\n###### `f`'),
    '<h1>a</h1><h2>b</h2><h3>c</h3><h4>d</h4><h5>e</h5><h6><code>f</code></h6>');
  assert.equal(md('#a'), '<p>#a</p>');
  assert.equal(md('####### x'), '<p>####### x</p>');
  assert.equal(md('## 제목 ##'), '<h2>제목</h2>');
  assert.equal(md('# <script>alert(1)</script>'), '<h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1>');
});

test('block: nested bullet list three levels deep', () => {
  assert.equal(md('- a\n  - b\n    - c\n- d'),
    '<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>');
});

test('block: numbered list without a start attribute', () => {
  assert.equal(md('1. a\n2. b\n3) c'), '<ol><li>a</li><li>b</li><li>c</li></ol>');
  assert.equal(md('3. a\n4. b'), '<ol><li>a</li><li>b</li></ol>');
  assert.equal(md('1234567890. 항목'), '<ol><li>항목</li></ol>');
});

test('block: switching between ul and ol opens a new list', () => {
  assert.equal(md('- a\n1. b\n2. c\n- d'), '<ul><li>a</li></ul><ol><li>b</li><li>c</li></ol><ul><li>d</li></ul>');
  assert.equal(md('1. a\n   - b\n   - c\n2. d'), '<ol><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ol>');
});

test('block: nesting compares with the previous item, not the first one', () => {
  assert.equal(md('- a\n - b\n  - c'), '<ul><li>a</li><li>b</li><li>c</li></ul>');
  assert.equal(md('- a\n - b\n   - c'), '<ul><li>a</li><li>b<ul><li>c</li></ul></li></ul>');
  assert.equal(md('- a\n  - b\n   - c\n  - d'), '<ul><li>a<ul><li>b</li><li>c</li><li>d</li></ul></li></ul>');
  assert.equal(md('- a\n    - b\n  - c\n- d'), '<ul><li>a<ul><li>b</li></ul><ul><li>c</li></ul></li><li>d</li></ul>');
});

test('block: list continuation lines and blank lines', () => {
  assert.equal(md('- a\n  more\n- b'), '<ul><li>a<br>more</li><li>b</li></ul>');
  assert.equal(md('- a\n\n- b'), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(md('- a\n\ntext'), '<ul><li>a</li></ul><p>text</p>');
  assert.equal(md('- <script>x</script>'), '<ul><li>&lt;script&gt;x&lt;/script&gt;</li></ul>');
});

test('block: a list right after a paragraph starts a list', () => {
  assert.equal(md('본문\n3) 첫 항목\n4) 둘째 항목'), '<p>본문</p><ol><li>첫 항목</li><li>둘째 항목</li></ol>');
  assert.equal(md('본문\n-'), '<p>본문<br>-</p>');
  assert.equal(md('목록\n- a'), '<p>목록</p><ul><li>a</li></ul>');
  assert.equal(md('목록\n1. a'), '<p>목록</p><ol><li>a</li></ol>');
});

test('block: tables with empty cells, escaped pipes and a following paragraph', () => {
  assert.equal(md('| a | b |\n|---|:-:|\n| 1 |  |\n|  | x \\| y |\n뒤 문단'),
    '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody>'
    + '<tr><td>1</td><td></td></tr><tr><td></td><td>x | y</td></tr></tbody></table><p>뒤 문단</p>');
  assert.equal(md('a | b\n--- | ---\n| 1 | 2 | 3 |'),
    '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td><td>3</td></tr></tbody></table>');
  assert.equal(md('제목\n|---|\n| 값 |'),
    '<table><thead><tr><th>제목</th></tr></thead><tbody><tr><td>값</td></tr></tbody></table>');
  assert.equal(md('| a |\n|---|\n| 1 ||'),
    '<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td><td></td></tr></tbody></table>');
  assert.equal(md('| 제목 |\n:---:\n| 값 |'),
    '<table><thead><tr><th>제목</th></tr></thead><tbody><tr><td>값</td></tr></tbody></table>');
  assert.equal(md('| a |\n|---|\n| 1 |\n\n| 2 |'),
    '<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table><p>| 2 |</p>');
  assert.equal(md('| <script>x</script> |\n|---|\n| [l](https://h/) |'),
    '<table><thead><tr><th>&lt;script&gt;x&lt;/script&gt;</th></tr></thead><tbody><tr><td>' + A('https://h/', 'l') + '</td></tr></tbody></table>');
});

test('block: paragraph text followed by --- is not a table or rule', () => {
  assert.equal(md('a\n---'), '<p>a<br>---</p>');
  assert.equal(md('a\n\n---\n\n***'), '<p>a</p><hr><hr>');
});

test('block: paragraphs split on blank lines and keep line breaks', () => {
  assert.equal(md('a\nb **c**\n\nd'), '<p>a<br>b <strong>c</strong></p><p>d</p>');
  assert.equal(md('a\r\nb'), '<p>a<br>b</p>');
  assert.equal(md('~~~\r\na\rb\r\n~~~'), '<pre><code>a\rb</code></pre>');
});

test('block: frontmatter is shown as raw code', () => {
  assert.equal(md('---\ntitle: <b>x</b>\nstatus: **y**\n---\n# T'),
    '<pre><code>---\ntitle: &lt;b&gt;x&lt;/b&gt;\nstatus: **y**\n---</code></pre><h1>T</h1>');
  assert.equal(md('---\nno end'), '<hr><p>no end</p>');
});

test('inline: a bold bare URL followed by text keeps its own address', () => {
  assert.equal(inline('**https://example.com/a**뒤'),
    '<strong><a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a></strong>뒤');
  assert.equal(inline('**https://example.com/a.**에서'),
    '<strong><a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>.</strong>에서');
});

test('block: a wrapped document is not frontmatter', () => {
  assert.equal(md('---\n# 제목\n본문\n---\n뒤'), '<hr><h1>제목</h1><p>본문<br>---<br>뒤</p>');
});

test('block: an indented paragraph after a blank line keeps the ordered list going', () => {
  assert.equal(md('1. 가\n\n   설명\n\n2. 나'), '<ol><li>가<br><br>설명</li><li>나</li></ol>');
});

test('block: fences keep their contents raw', () => {
  assert.equal(md('~~~\n<b>x</b> **y** `z`\n~~~'), '<pre><code>&lt;b&gt;x&lt;/b&gt; **y** `z`</code></pre>');
  assert.equal(md('````md\n```js\nx\n```\n````\nafter'), '<pre><code>```js\nx\n```</code></pre><p>after</p>');
  assert.equal(md('```\na\n~~~\n```'), '<pre><code>a\n~~~</code></pre>');
  assert.equal(md('```\na\n``` js\n```'), '<pre><code>a\n``` js</code></pre>');
  const notFence = md('``` a`b\n# h');
  assert.doesNotMatch(notFence, /<pre>/);
  assert.match(notFence, /^<p>.*<\/p><h1>h<\/h1>$/);
});

test('block: indented fences are code too', () => {
  assert.equal(md('- item\n  ```\n  # not heading\n    deeper\n  ```\n- next'),
    '<ul><li>item<pre><code># not heading\n  deeper</code></pre></li><li>next</li></ul>');
  assert.equal(md('본문\n  ```\n  # x\n  ```'), '<p>본문</p><pre><code>  # x</code></pre>');
});

test('block: a fence indented under a list item stays in that item and the numbering goes on', () => {
  assert.equal(md('1. 설정\n   ```bash\n   npm i <b>\n   ```\n2. 검증'),
    '<ol><li>설정<pre><code>npm i &lt;b&gt;</code></pre></li><li>검증</li></ol>');
  assert.equal(md('1. 설정\n\n   ```\n   x\n     y\n   ```\n\n2. 검증'),
    '<ol><li>설정<pre><code>x\n  y</code></pre></li><li>검증</li></ol>');
  assert.equal(md('- a\n  - b\n    ~~~\n    c\n    ~~~\n  - d'),
    '<ul><li>a<ul><li>b<pre><code>c</code></pre></li><li>d</li></ul></li></ul>');
  assert.equal(md('1. a\n```\nx\n```\n2. b'), '<ol><li>a</li></ol><pre><code>x</code></pre><ol><li>b</li></ol>');
  assert.equal(md('1. a\n   ```\n   <script>x</script>'), '<ol><li>a<pre><code>&lt;script&gt;x&lt;/script&gt;</code></pre></li></ol>');
});

test('block: a fence opened on the list marker line stays in the item', () => {
  assert.equal(md('1. ```sh\n   npm i <b>\n   ```\n2. 확인\n\n## 다음'),
    '<ol><li><pre><code>npm i &lt;b&gt;</code></pre></li><li>확인</li></ol><h2>다음</h2>');
  assert.equal(md('- ~~~\n  a\n    b\n  ~~~\n- c'), '<ul><li><pre><code>a\n  b</code></pre></li><li>c</li></ul>');
  assert.equal(md('-\t```\n\tx\n\t```'), '<ul><li><pre><code>x</code></pre></li></ul>');
  assert.equal(md('1. ```\n   <script>x</script>'), '<ol><li><pre><code>&lt;script&gt;x&lt;/script&gt;</code></pre></li></ol>');
});

test('block: a closing fence followed by characters the engine counts as blank still closes', () => {
  for (const blank of ['\u200B', '\u2060', ' \u200B ']) {
    const plan = ['### T1: 첫 작업', '본문', '```', 'code', '```' + blank, '완료 조건: 하나', '', '### T2: 둘째 작업', '완료 조건: 둘'].join('\n');
    const parsed = parsePlanTasks(plan);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    assert.deepEqual((parsed as any).tasks.map((t: { id: string }) => t.id), ['T1', 'T2']);
    const html = md(plan);
    assert.equal(html.match(/<h3>/g)!.length, 2, html);
    assert.match(html, /<pre><code>code<\/code><\/pre><p>완료 조건: 하나<\/p>/, html);
  }
  assert.equal(md('```\na\n``` x\u200B\n```'), '<pre><code>a\n``` x\u200B</code></pre>');
});

test('block: a list item right after a table ends the table', () => {
  assert.equal(md('| A | B |\n|---|---|\n| 1 | 2 |\n- 선택지 A | B\n- 둘째'),
    '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'
    + '<ul><li>선택지 A | B</li><li>둘째</li></ul>');
  assert.equal(md('A | B\n---|---\n1. a | b'),
    '<table><thead><tr><th>A</th><th>B</th></tr></thead></table><ol><li>a | b</li></ol>');
});

test('block: table rows without a leading pipe stay in the table', () => {
  assert.equal(md('A | B\n--- | ---\nfoo | bar\nbaz | <b>q</b>\n\n뒤'),
    '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody>'
    + '<tr><td>foo</td><td>bar</td></tr><tr><td>baz</td><td>&lt;b&gt;q&lt;/b&gt;</td></tr></tbody></table><p>뒤</p>');
  assert.equal(md('A | B\n---|---\nfoo | bar\n문단'),
    '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>foo</td><td>bar</td></tr></tbody></table><p>문단</p>');
  assert.equal(md('| A |\n|---|\n| 1 |\n## 제목 | x'),
    '<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table><h2>제목 | x</h2>');
  assert.equal(md('| A |\n|---|\n```\n| 1 |\n```'),
    '<table><thead><tr><th>A</th></tr></thead></table><pre><code>| 1 |</code></pre>');
});

test('block: an unclosed fence runs to the end as escaped code', () => {
  const html = md('text\n```\n<script>alert(1)</script>\n# x');
  assert.equal(html, '<p>text</p><pre><code>&lt;script&gt;alert(1)&lt;/script&gt;\n# x</code></pre>');
  assertNoActiveHtml(html);
});

test('block: fences that tasks.ts treats as code are rendered as code', () => {
  const plans = [
    '~~~\n### T9: hidden\n~~~',
    '````\n```\n### T9: hidden\n```\n````',
    '   ```\n### T9: hidden\n   ```',
    '```\n### T9: hidden\n``` x\n```',
  ];
  for (const fenced of plans) {
    const plan = '### T1: 보이는 작업\n본문\n' + fenced + '\n완료 조건: 끝';
    const parsed = parsePlanTasks(plan);
    assert.ok(parsed.ok, fenced);
    assert.deepEqual(parsed.tasks.map((t: { id: string }) => t.id), ['T1'], fenced);
    const html = md(plan);
    assert.equal(html.match(/<h3>/g)!.length, 1, html);
    assert.match(html, /<pre><code>[^<]*### T9: hidden/, html);
  }
});

test('block: HTML mixed into every kind of block stays text', () => {
  const html = md([
    '<script>alert(1)</script>',
    '# <img src=x onerror=alert(1)>',
    '- <a href="javascript:alert(1)">x</a>',
    '  1. [x](javascript:alert(1)) [y](data:text/html,1)',
    '',
    '| <b>h</b> | [a](http://h/"onmouseover=x) |',
    '|---|---|',
    '| `<b>x</b>` | <iframe> |',
    '',
    '\uE0000\uE001 `c`',
  ].join('\n'));
  assertNoActiveHtml(html);
  assert.doesNotMatch(html, /<b>|<iframe/);
  assert.doesNotMatch(html, /[\uE000\uE001]/);
});

function unescapeHtml(html: string): string {
  return html.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e as 'amp']);
}

const SCRIPT = '<script>alert(1)</script>';

test('tasksHtml: title, body and completion condition are escaped', () => {
  const html = tasksHtml('a-1', [{ id: 'T1', title: SCRIPT, body: '본문 ' + SCRIPT + '\n\n- 항목 ' + SCRIPT, done: '조건 ' + SCRIPT }], new Set());
  assertNoActiveHtml(html);
  assert.match(html, /<summary>T1 &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/summary>/);
  assert.match(html, /<div class="md"><p>본문 &lt;script&gt;/);
  assert.match(html, /<li>항목 &lt;script&gt;/);
  assert.match(html, /<div class="why">완료 조건: 조건 &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/div>/);
  assert.ok(html.startsWith('<ol class="tasks"><li><details data-task-key="a-1:T1">'), html);
  assert.ok(html.endsWith('</details></li></ol>'), html);
});

test('tasksHtml: task key is escaped inside the attribute', () => {
  const html = tasksHtml('a"b', [{ id: 'T"1', title: 't', body: '', done: '' }], new Set());
  assert.match(html, /data-task-key="a&quot;b:T&quot;1"/);
});

test('tasksHtml: only keys in openSet are open', () => {
  const tasks = [
    { id: 'T1', title: 'a', body: 'x', done: 'd' },
    { id: 'T2', title: 'b', body: 'y', done: 'd' },
    { id: 'T3', title: 'c', body: 'z', done: 'd' },
  ];
  const html = tasksHtml('art', tasks, new Set(['art:T2', 'other:T1']));
  const opens = [...html.matchAll(/<details data-task-key="([^"]*)"( open)?>/g)].map((m) => [m[1], Boolean(m[2])]);
  assert.deepEqual(opens, [['art:T1', false], ['art:T2', true], ['art:T3', false]]);
  assert.doesNotMatch(tasksHtml('art', tasks, new Set()), / open>/);
});

test('tasksHtml: empty completion condition and body are omitted', () => {
  const html = tasksHtml('art', [{ id: 'T1', title: 'a', body: '  \n', done: '' }, { id: 'T2', title: 'b', body: 'x', done: '   ' }], new Set());
  assert.doesNotMatch(html, /완료 조건/);
  assert.doesNotMatch(html, /class="why"/);
  assert.equal((html.match(/<div class="md">/g) || []).length, 1);
  assert.equal(tasksHtml('art', [], new Set()), '<ol class="tasks"></ol>');
});

test('tasksHtml: task bodies from parsePlanTasks render as markdown', () => {
  const plan = [
    '### T1: 첫 작업',
    '',
    '본문 **굵게** `code`',
    '',
    '- 항목',
    '',
    '완료 조건: 시험 통과',
  ].join('\n');
  const parsed = parsePlanTasks(plan);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const html = tasksHtml('art', (parsed as any).tasks, new Set(['art:T1']));
  assert.match(html, /<details data-task-key="art:T1" open><summary>T1 첫 작업<\/summary>/);
  assert.match(html, /<strong>굵게<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /완료 조건: 시험 통과/);
});

test('previewHtml: raw view keeps the original text', () => {
  const text = '# 제목\n\n<script>alert("x")</script> & \'q\'\n```\n**b**\n```\n\uE0000\uE001';
  const html = previewHtml({ artifactId: 'a', text, ok: true }, true);
  assert.match(html, /<button type="button" data-preview-raw>렌더링 보기<\/button>/);
  const m = html.match(/<pre class="preview">([\s\S]*)<\/pre>$/);
  assert.ok(m, html);
  assert.equal(unescapeHtml(m![1]), text);
  assertNoActiveHtml(html);
});

test('previewHtml: rendered view uses renderMarkdown', () => {
  const text = '# 제목\n\n**굵게** ' + SCRIPT;
  const html = previewHtml({ artifactId: 'a', text, ok: true }, false);
  assert.match(html, /<button type="button" data-preview-raw>원문 보기<\/button>/);
  assert.ok(html.includes('<div class="preview md">' + renderMarkdown(text) + '</div>'), html);
  assert.match(html, /<h1>제목<\/h1>/);
  assertNoActiveHtml(html);
});

test('previewHtml: a plan wrapped in one fence renders without the wrapper, like the engine parses it', () => {
  const text = [
    '```markdown',
    '# 계획',
    '',
    '```bash',
    'npm test <b>',
    '```',
    '',
    '### T1: 작업',
    '본문 ' + SCRIPT,
    '완료 조건: 끝',
    '```',
    '',
  ].join('\n');
  const parsed = parsePlanTasks(text);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const html = previewHtml({ artifactId: 'a', text, ok: true }, false, true);
  assert.match(html, /<h1>계획<\/h1>/);
  assert.match(html, /<pre><code>npm test &lt;b&gt;<\/code><\/pre>/);
  assert.match(html, /<h3>T1: 작업<\/h3>/);
  assert.doesNotMatch(html, /```/);
  assertNoActiveHtml(html);
  assertOnlyAllowedMarkup(html.slice(html.indexOf('<div class="preview md">') + 24, -6), text);

  const raw = previewHtml({ artifactId: 'a', text, ok: true }, true, true).match(/<pre class="preview">([\s\S]*)<\/pre>$/);
  assert.equal(unescapeHtml(raw![1]), text);

  assert.doesNotMatch(previewHtml({ artifactId: 'a', text, ok: true }, false), /<h1>/);
  for (const notWrapper of ['```js\n# a\n```', '~~~\n# a\n~~~', '```\n# a\n``` x', '# a\n```\nb\n```']) {
    assert.equal(previewHtml({ artifactId: 'a', text: notWrapper, ok: true }, false, true),
      previewHtml({ artifactId: 'a', text: notWrapper, ok: true }, false), notWrapper);
  }
});

test('previewHtml: loading or failure text is not rendered as markdown', () => {
  for (const text of ['불러오는 중…', '**x** 불러오기 실패: ' + SCRIPT]) {
    for (const raw of [false, true]) {
      const html = previewHtml({ artifactId: 'a', text, ok: false }, raw);
      assert.equal(html, '<div class="dim">' + text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!) + '</div>');
      assert.doesNotMatch(html, /<strong>|data-preview-raw/);
    }
  }
  assert.match(previewHtml({ text: '**x**' }, false), /^<div class="dim">\*\*x\*\*<\/div>$/);
});
