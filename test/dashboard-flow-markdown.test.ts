import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const FLOW_HTML = fs.readFileSync(new URL('../src/dashboard/flow.html', import.meta.url), 'utf8');

function loadHelpers(html: string) {
  const start = html.indexOf('// --- flow helpers ---');
  const end = html.indexOf('// --- end flow helpers ---');
  assert.ok(start > 0 && end > start, 'flow helper anchors not found');
  const ctx: Record<string, unknown> = {};
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end), ctx);
  return ctx as any;
}

const { inlineMarkdown } = loadHelpers(FLOW_HTML);

const INLINE_INPUTS: string[] = [];
function inline(text: string): string {
  INLINE_INPUTS.push(text);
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
  const extra = [
    '<a href="javascript:alert(1)">x</a>',
    '[<img src=x onerror=1>](http://h/)',
    '`</code><script>x</script>`',
    'https://h/<script>',
    '**<script>**',
  ];
  for (const input of [...INLINE_INPUTS, ...extra]) assertNoActiveHtml(inlineMarkdown(input));
});
