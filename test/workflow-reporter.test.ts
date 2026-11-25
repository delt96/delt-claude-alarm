import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowReporter } from '../src/channel/workflow-reporter.js';
import type { WorkflowInfo } from '../src/shared/workflows.js';

function fakeHub(features: string[]) {
  const sent: any[] = [];
  return { sent, hub: { supports: (f: string) => features.includes(f), send: (m: any) => { sent.push(m); return 'sent'; } } };
}

const w1: WorkflowInfo = { runId: 'wf_a-1', name: 'demo', status: 'running', phases: [], agentsStarted: 2, agentsFinished: 0, runningLabels: ['a'] };

test('sends only when the list changes', () => {
  const { sent, hub } = fakeHub(['workflows']);
  const lists: WorkflowInfo[][] = [[], [], [w1], [{ ...w1 }], [{ ...w1, agentsFinished: 1 }]];
  let i = 0;
  const r = new WorkflowReporter(hub, 's1', () => lists[i++]);
  for (let k = 0; k < lists.length; k++) r.refresh();
  assert.deepEqual(sent, [
    { type: 'workflows', sessionId: 's1', workflows: [] },
    { type: 'workflows', sessionId: 's1', workflows: [w1] },
    { type: 'workflows', sessionId: 's1', workflows: [{ ...w1, agentsFinished: 1 }] },
  ]);
});

test('sends nothing to a hub without the feature and does not scan', () => {
  const { sent, hub } = fakeHub(['context_tokens']);
  let reads = 0;
  new WorkflowReporter(hub, 's1', () => { reads++; return [w1]; }).refresh();
  assert.equal(sent.length, 0);
  assert.equal(reads, 0);
});

test('an unreadable session sends nothing and keeps the last list', () => {
  const { sent, hub } = fakeHub(['workflows']);
  const lists: (WorkflowInfo[] | undefined)[] = [[w1], undefined, [w1]];
  let i = 0;
  const r = new WorkflowReporter(hub, 's1', () => lists[i++]);
  r.refresh();
  r.refresh();
  r.refresh();
  assert.equal(sent.length, 1);
});

test('reset sends the same list again after a hub reconnect', () => {
  const { sent, hub } = fakeHub(['workflows']);
  const r = new WorkflowReporter(hub, 's1', () => [w1]);
  r.refresh();
  r.reset();
  r.refresh();
  assert.equal(sent.length, 2);
});
