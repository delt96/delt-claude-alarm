import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HUB_FEATURES } from '../src/shared/constants.js';
import { WORKFLOWS_FEATURE, formatDuration, formatTokenCount } from '../src/shared/workflows.js';

test('formatDuration', () => {
  const cases: Array<[unknown, string]> = [
    [undefined, ''], [null, ''], [-1, ''], [Number.NaN, ''], ['5', ''],
    [0, '0s'], [4600, '5s'], [59_499, '59s'], [59_500, '1m'], [12 * 60_000 + 30_000, '12m'],
    [3_600_000, '1h 0m'], [6_566_009, '1h 49m'],
  ];
  for (const [i, o] of cases) assert.equal(formatDuration(i), o, String(i));
});

test('formatTokenCount matches the dashboard token chip', () => {
  const cases: Array<[unknown, string]> = [
    [undefined, ''], [0, ''], [-5, ''], ['12', ''], [850, '850'], [1000, '1k'],
    [132_854, '133k'], [999_499, '999k'], [999_500, '1.0M'], [4_612_345, '4.6M'],
  ];
  for (const [i, o] of cases) assert.equal(formatTokenCount(i), o, String(i));
});

test('the hub advertises the workflows feature', () => {
  assert.ok(HUB_FEATURES.includes(WORKFLOWS_FEATURE));
});
