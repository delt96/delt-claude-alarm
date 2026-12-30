// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DecisionInput } from '../src/flow/engine.js';
import { put, setupJob } from './helpers/flow-job-fixture.js';
import { openRoutines } from './helpers/routines.js';

const rested = () => new Promise((resolve) => { setTimeout(resolve, 450); });

test('the page approves a real push with the preview of the engine', async (t) => {
  const fx = setupJob(t, { changed: ['be', 'fe'] });
  await fx.runTo('test', { job: () => { fx.teammate('be'); fx.merge('be'); } });
  const mate = fx.teammate('fe');
  fx.commit('fe', 'by-hand.txt');
  put(fx.wt('be'), 'left.txt');
  const shown = structuredClone(fx.run());
  // Read ahead: while a page is open its fake window stands in for the globals that the engine could use.
  const [left, clean] = [await fx.preview(), (fs.rmSync(path.join(fx.wt('be'), 'left.txt')), await fx.preview())];
  assert.ok(left.repos[0].unfinished, 'the first preview has something left');

  const route = `GET /api/flows/runs/${shown.id}/push-preview`;
  let preview = left;
  const page: any = await openRoutines({ language: 'en', runs: [shown], replies: { [route]: () => ({ body: JSON.parse(JSON.stringify({ preview })) }) } });
  await page.click(`[data-id="run:${shown.id}"]`);
  assert.equal(page.text('#runWaitTitle'), 'Push these changes?');
  const card = () => page.text('#runCards');
  assert.match(card(), /Left uncommitted\s*be.*left\.txt/);
  const approve = () => page.$('#runCards [data-act="approve"]');
  assert.equal(approve().disabled, true);

  preview = clean;
  await rested();
  await page.click('#runCards [data-act="readPush"]');
  assert.match(card(), /HEAD has changed since this result: fe\..*no conflicts · 4 commits/);
  assert.match(card(), /1 new commit on fe/);
  assert.equal(page.$('#runCards [data-act="job_retest"]') !== null, true);
  for (const part of ['more', 'commits', 'moved']) {
    await rested();
    await page.click(`#runCards [data-show="${part}"]`);
  }
  assert.match(card(), /2 repositories · 4 commits.*Latest main\s*be no conflicts/);
  for (const { commits } of clean.repos) for (const { hash, subject } of commits) assert.ok(card().includes(`${hash.slice(0, 8)} ${subject}`), subject);
  assert.ok(card().includes(mate.slice(0, 8)));

  await rested();
  await page.click(approve());
  const { type, runId, ...decision } = page.sent.at(-1);
  assert.deepEqual([type, runId], ['flow_decision', shown.id]);
  await fx.engine.decide(runId, decision as DecisionInput);
  assert.deepEqual(fx.run().decisions.at(-1)!.seen, decision.seen);
  await fx.stopped();
});
