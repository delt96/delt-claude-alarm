import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { assertOnlyAllowedMarkup, BLOCK_INPUTS, INLINE_EXTRA, INLINE_INPUTS } from './helpers/markdown-cases.js';
// @ts-expect-error plain browser module without types
import { inlineMarkdown, renderMarkdown } from '../src/dashboard/js/markdown.js';

const flowHtml = fs.readFileSync(new URL('../src/dashboard/flow.html', import.meta.url), 'utf8');
const start = flowHtml.indexOf('// --- flow helpers ---');
const end = flowHtml.indexOf('// --- end flow helpers ---');
assert.ok(start > 0 && end > start, 'flow helper anchors not found');
const flow: Record<string, any> = {};
vm.createContext(flow);
vm.runInContext(flowHtml.slice(start, end), flow);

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

test('the session markdown equals the Flow page', () => {
  const inputs = INPUTS.filter((input) => !input.includes('file:///'));
  assert.ok(inputs.length > 40);
  for (const input of inputs) {
    assert.equal(renderMarkdown(input), flow.renderMarkdown(input), JSON.stringify(input));
    assert.equal(inlineMarkdown(input), flow.inlineMarkdown(input), JSON.stringify(input));
  }
});

test('the session markdown only uses allowed tags and attributes', () => {
  for (const input of [...INPUTS, ...FILE_INPUTS]) {
    assertOnlyAllowedMarkup(renderMarkdown(input), input, { fileRefs: true });
    assertOnlyAllowedMarkup(inlineMarkdown(input), input, { fileRefs: true });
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
