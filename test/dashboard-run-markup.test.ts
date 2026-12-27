import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowRun } from '../src/flow/types.js';
import { callOf, openRoutines, sddRun } from './helpers/routines.js';

// Clicks are not taken right after the buttons have changed.
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 24, 13, 0).getTime() });
const press = (page: any, target: any) => { mock.timers.tick(400); return page.click(target); };

// As text of an element and as the value of an attribute it would make something that has data-evil.
const EVIL = '<b data-evil>"\' data-evil="x">';
const finding = { id: EVIL, severity: 'minor', title: EVIL, detail: EVIL, file: EVIL };
const opinion = { decision: EVIL, reason: EVIL, by: EVIL };
const limit = { kind: 'limit_wait', ai: 'claude', reason: EVIL, threshold: EVIL, resetsAt: null, blocked: [{ roles: [{ ai: 'claude', model: EVIL }], writes: false }] };
const asking = { kind: 'conductor_ask', summary: EVIL, findings: [finding], rulings: [{ id: EVIL, action: 'ask', reason: EVIL, dupOf: EVIL }] };

const STEP_STOPS: object[] = [
  { kind: 'approve', artifactId: 'plan-v1', artifactVersion: 1 },
  { kind: 'failure', error: EVIL, opinion },
  { kind: 'failure', error: EVIL, permission: true },
  { kind: 'recovery', reason: EVIL },
  { kind: 'repo_changed', before: EVIL, after: EVIL },
  { kind: 'review_exhausted', findings: [finding], reworkCount: 1, maxRework: 1 },
  { kind: 'loop_max', rounds: 1, remaining: [EVIL] },
  limit, asking,
];
const TASK_STOPS: object[] = [
  { kind: 'failure', error: EVIL }, { kind: 'review_exhausted', findings: [finding], reworkCount: 1, maxRework: 1 },
  { kind: 'merge_conflict', files: [EVIL], opinion }, limit, asking,
];

function evilRun(over: object = {}): FlowRun {
  const run: any = sddRun({ instruction: EVIL, repoId: EVIL, repoPath: EVIL, defId: 'mine', defName: EVIL, branch: EVIL, baseCommit: EVIL, ...over });
  for (const node of run.definition.nodes) Object.assign(node, { label: EVIL, phase: EVIL, instruction: EVIL });
  const at = run.updatedAt;
  run.chat = ['ai', 'user'].map((role) => ({ nodeId: 'chat', role, text: EVIL, at, attemptId: 'a1' }));
  const model = { ai: 'claude', model: EVIL, effort: EVIL };
  run.steps.chat.attempts = [callOf('a1', { ...model, error: EVIL, fellBack: [model], insteadOf: model } as object)];
  run.steps.plan.attempts = [callOf('a2', { ...model, error: EVIL, outcome: 'interrupted', termination: 'unconfirmed' } as object)];
  run.steps.plan.retryBlockedReason = EVIL;
  Object.assign(run.artifacts[0], { file: EVIL });
  for (const task of run.artifacts[0].tasks) task.title = EVIL;
  run.artifacts.push({ id: EVIL, nodeId: 'final-review', version: 1, kind: 'doc', file: EVIL, active: true, createdAt: at, review: { verdict: 'reject', findings: 1, by: [EVIL] } });
  run.conductor = { log: ['findings', 'failure'].map((kind) => ({ at, nodeId: 'plan', taskId: kind === 'failure' ? EVIL : undefined, kind, decision: EVIL, reason: EVIL, findingIds: [EVIL], by: EVIL, applied: 'opinion' })) };
  run.decisions = ['reject', 'use_model', 'skip', EVIL].map((action) => ({
    at, nodeId: 'approve', taskId: action === EVIL ? EVIL : undefined, visit: 1, action, comment: EVIL, detail: EVIL, reworkTo: 'plan', active: true, ...(action === 'skip' && { by: 'auto' }),
  }));
  return run;
}

function stoppedStep(pause: object): FlowRun {
  const run = evilRun();
  Object.assign(run.steps.approve, { pause: { ...pause, visit: 3, since: run.updatedAt } });
  return run;
}

/** The design step has answered and waits for the person */
function talkingStep(): FlowRun {
  const run = evilRun({ current: 'chat' });
  Object.assign(run.steps.approve, { status: 'pending', pause: undefined });
  Object.assign(run.steps.chat, { status: 'awaiting', pause: { kind: 'chat', visit: 3, since: run.updatedAt } });
  run.chat.reverse(); // the answer that is waited on is the last one, and is shown whole
  return run;
}

/** Implements, with a task for each pause */
function stoppedTasks(pauses: object[]): FlowRun {
  const run: any = evilRun({ status: 'running', current: 'implement' });
  Object.assign(run.steps.approve, { status: 'done', pause: undefined });
  run.definition.nodes.find(({ id }: any) => id === 'implement').implement = { mode: 'parallel' };
  const tasks = pauses.map((pause, at) => [`T${at + 1}`, { status: 'awaiting', failures: 0, conflictRounds: 0, keptBranches: [], pause: { ...pause, visit: 4 + at, since: run.updatedAt } }]);
  Object.assign(run.steps.implement, { status: 'running', startedAt: run.updatedAt, tasks: Object.fromEntries(tasks) });
  return run;
}

function endedRun(): FlowRun {
  const run = evilRun({ status: 'done', current: null, finishedAt: Date.now() });
  Object.assign(run.steps.approve, { status: 'done', pause: undefined });
  run.artifacts.push({ id: 'report-v1', nodeId: 'report', version: 1, kind: 'report', file: EVIL, active: true, createdAt: Date.now() });
  return run;
}

function overRepos(run: FlowRun): FlowRun {
  run.repos = [EVIL, 'web'].map((repoId) => ({ repoId, repoKey: EVIL, repoPath: EVIL, state: 'ready', worktree: EVIL, branch: EVIL, baseCommit: EVIL }));
  run.leftovers = [{ repoId: EVIL, folders: [EVIL], reason: EVIL }, { folders: [EVIL], reason: 'x' }];
  for (const task of run.artifacts[0].tasks!) task.repoId = EVIL;
  Object.assign(run.steps.implement, { status: 'done', startedAt: run.updatedAt });
  return run;
}

const models = { claude: { list: [{ name: EVIL, options: [{ ai: 'claude', model: EVIL, effort: EVIL }] }] }, codex: { list: [], error: EVIL }, gemini: { list: [] } };
const replies = {
  'GET /api/flows/meta': () => ({ body: { models, combos: { claude: [], codex: [], gemini: [] }, disabledAis: [], geminiWrite: null, allowFullAccess: true } }),
  '/api/flows/artifacts/r1/report-v1': () => ({ text: `# ${EVIL}` }),
};

async function look(name: string, run: FlowRun, isSaidInDock = true) {
  const page = await openRoutines({ language: 'en', runs: [run], replies });
  const clean = (places: string[]) => {
    assert.equal(page.document.querySelectorAll('[data-evil]').length, 0, `${name}: ${places}`);
    for (const place of places) assert.ok(page.$(place).textContent.includes(EVIL), `${name}: nothing to see in ${place}`);
  };
  await page.click('[data-id="run:r1"]');
  clean(['#side', '#runHead', '#runEntries', '#stepsList', ...(isSaidInDock ? ['#runDock'] : [])]);
  await press(page, '#runDetails');
  for (const node of ['chat', 'plan']) {
    await press(page, `#readerBody [data-node="${node}"]`);
    clean(['#readerPath', '#detailStep', '#detailRun']);
  }
  if (page.$('#detailFolder [data-act="askRelease"]')) await press(page, '#detailFolder [data-act="askRelease"]');
  clean(['#readerBody']);
  await page.key('Escape');
  await press(page, '#pastButton');
  clean(['#pastRows']);
  return page;
}

test('markup in what people and AIs wrote is text, whatever the run waits for', async () => {
  for (const pause of STEP_STOPS) await look((pause as { kind: string }).kind, stoppedStep(pause));
  const talk = await look('chat', talkingStep());
  assert.equal(talk.$('#sayBox').hidden, false);
  const page = await look('tasks', stoppedTasks(TASK_STOPS));
  assert.equal(page.$('#runCards').children.length, TASK_STOPS.length);
  await page.key('Escape');
  await press(page, '#runCards [data-rule="fix"]');
  assert.equal(page.$('#runCards [data-act="rule_findings"]').disabled, false, 'the id of a finding is found again');
  await look('running', stoppedTasks([]));
  await look('ended', endedRun(), false);
  await look('repositories', overRepos(endedRun()), false);
});
