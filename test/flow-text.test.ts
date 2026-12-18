import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBlank } from '../src/flow/text.js';

test('isBlank accepts empty strings, JS whitespace and invisible separators', () => {
  for (const value of ['', ' \u00A0\u3000', '\u200B', '\u2060', '\uFEFF', '\t\u200B\u2060\n']) {
    assert.equal(isBlank(value), true, JSON.stringify(value));
  }
});

test('isBlank rejects a string with visible text', () => {
  assert.equal(isBlank('a\u200B'), false);
});
