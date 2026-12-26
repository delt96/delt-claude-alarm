import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFileText, parseAgyUsage, readAgyLimits } from '../src/agy/usage.js';

const SAMPLE = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9596, reset_time: '2026-12-16T02:17:48Z' },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9584 } ] },
  { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.1 }] } ] } } };

const groupsOf = (groups: unknown[]) => ({ status: 'SUCCESS', command: { data: { groups } } });

test('parseAgyUsage maps the Gemini group to 5h and 7d used percent', () => {
  const l = parseAgyUsage(SAMPLE, 1000)!;
  assert.equal(Math.round(l.fiveHour!.usedPercent * 100) / 100, 4.16);
  assert.equal(l.fiveHour!.resetsAt, null);
  assert.equal(Math.round(l.sevenDay!.usedPercent * 100) / 100, 4.04);
  assert.equal(l.sevenDay!.resetsAt, Date.parse('2026-12-16T02:17:48Z'));
  assert.equal(l.updatedAt, 1000);
});

test('the group is found by bucket id even when renamed', () => {
  const renamed = groupsOf([{ name: 'Gemini', buckets: SAMPLE.command.data.groups[0].buckets }]);
  assert.notEqual(parseAgyUsage(renamed, 1), null);
});

test('parseAgyUsage rejects odd shapes', () => {
  for (const bad of [null, 'x', {}, { status: 'ERROR', command: SAMPLE.command }, { status: 'SUCCESS', command: { data: { groups: [] } } },
    groupsOf([{ name: 'Claude and GPT models', buckets: SAMPLE.command.data.groups[1].buckets }]),
    groupsOf([{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 'a' }] }])])
    assert.equal(parseAgyUsage(bad, 1), null);
});

test('remaining fraction outside 0..1 is clamped', () => {
  const l = parseAgyUsage(groupsOf([{ name: 'Gemini Models', buckets: [
    { id: 'gemini-5h', window: '5h', remaining_fraction: 1.5 },
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: -0.2 } ] }]), 1)!;
  assert.equal(l.fiveHour!.usedPercent, 0);
  assert.equal(l.sevenDay!.usedPercent, 100);
});

test('readAgyLimits returns null when agy is missing', async () => {
  assert.equal(await readAgyLimits({ command: path.join(os.tmpdir(), 'no-such-agy.exe') }), null);
});

test('readAgyLimits parses what the command prints and survives failures', async () => {
  const ok = await readAgyLimits({ exec: async () => JSON.stringify(SAMPLE), now: () => 5 });
  assert.equal(ok!.updatedAt, 5);
  assert.equal(await readAgyLimits({ exec: async () => 'not json' }), null);
  assert.equal(await readAgyLimits({ exec: async () => { throw new Error('timeout'); } }), null);
});

test('what the hub asks agy for carries the mark that keeps its channel server off the dashboard', async () => {
  const env = JSON.parse(await execFileText(process.execPath, ['-e', 'console.log(JSON.stringify(process.env))'], 10_000));
  assert.equal(env.CLAUDE_ALARM_AGY_RUN, 'flow');
  assert.equal(Object.keys(env).length >= Object.keys(process.env).length, true);
});
