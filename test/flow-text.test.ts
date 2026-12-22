import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as text from '../src/flow/text.js';

test('isBlank accepts empty strings, JS whitespace and invisible separators', () => {
  for (const value of ['', ' \u00A0\u3000', '\u200B', '\u2060', '\uFEFF', '\t\u200B\u2060\n']) {
    assert.equal(text.isBlank(value), true, JSON.stringify(value));
  }
});

test('isBlank rejects a string with visible text', () => {
  assert.equal(text.isBlank('a\u200B'), false);
});

test('trimBlank removes the same whitespace and invisible separators as isBlank', () => {
  const blanks = '\t\u00A0\u3000\u200B\u2060\uFEFF\n';
  assert.equal(text.trimBlank(''), '');
  assert.equal(text.trimBlank(blanks), '');
  assert.equal(text.trimBlank(blanks + '설계\u200B 준비' + blanks), '설계\u200B 준비');
});

test('nameKey ignores case and edge blanks', () => {
  assert.equal(text.nameKey('\u00A0\u3000\u200B École \u2060'), text.nameKey('école'));
  assert.equal(text.nameKey('ÉCOLE DU NORD'), 'école du nord');
});

test('trimBlank handles a long run of spaces inside a string', () => {
  const middle = 'a' + ' '.repeat(200_000) + 'b';
  const start = performance.now();
  assert.equal(text.trimBlank(' ' + middle + ' '), middle);
  assert.ok(performance.now() - start < 5_000, 'trimming should not scan the interior space run');
});
