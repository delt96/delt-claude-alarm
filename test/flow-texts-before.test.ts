// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { questionBrief } from '../src/flow/question-brief.js';
import { BRIEF_HEAD, buildReport } from '../src/flow/steps.js';
import type { FlowRun } from '../src/flow/types.js';
import { plainTexts } from './helpers/flow-job-fixture.js';

// Written by the code before runs were compared with anything but their base commit.
const textsBefore = () => JSON.parse(fs.readFileSync(path.resolve('test/fixtures/run-texts-1.25.0.json'), 'utf8')) as {
  saved: Record<string, { report: string; question: string }>; fresh: Record<'one' | 'two', Awaited<ReturnType<typeof plainTexts>>>;
};

test('a new run without an AI task gives the same briefs and report as before', async (t) => {
  const { fresh } = textsBefore();
  for (const [name, repoIds] of [['one', ['be']], ['two', ['be', 'fe']]] as const) {
    const now = await plainTexts(t, [...repoIds]);
    for (const [what, text] of Object.entries(fresh[name])) assert.equal(now[what as keyof typeof now], text, `${name}: ${what}`);
  }
});

test('a run without an AI task gives the same brief and report as before', () => {
  const { saved: before } = textsBefore();
  const runs = Object.entries(JSON.parse(fs.readFileSync(path.resolve('test/fixtures/runs-1.25.0.json'), 'utf8')) as Record<string, FlowRun>);
  assert.equal(runs.length, 3);
  for (const [state, run] of runs) {
    const commits = ['1', '2'].map((n) => ({ hash: n.repeat(40), subject: `flow: T${n}` }));
    const report = buildReport(run, { [run.repoId]: { commits, notes: [], sent: [], stat: ' T1.txt | 1 +\n T2.txt | 1 +\n' } });
    const question = questionBrief(run, {
      text: '왜요?', read: { code: 'worktree', changes: 'whole' }, readDoc: ({ id }) => `${id} text`,
      changes: { kind: 'found', diff: '+T1\n+T2\n', stat: ' 2 files changed\n', whole: true },
    });
    assert.equal(report, before[state].report, state);
    assert.equal(question.slice(BRIEF_HEAD.question.length).replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, '<time>'), before[state].question, state);
  }
});
