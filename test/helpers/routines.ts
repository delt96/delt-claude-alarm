import { mock } from 'node:test';
import { flowCard } from '../../src/flow/card.js';
import { finishOf } from '../../src/flow/finish.js';
import { DEFAULT_PAUSE_AT } from '../../src/flow/limits.js';
import { PRESETS } from '../../src/flow/presets.js';
import type { Attempt, FlowRun, PauseAt, RunQuestion } from '../../src/flow/types.js';
import { openDashboard } from './dashboard.js';
import { emptyStep } from './flow-engine-fixture.js';

const MINUTE = 60_000;

/** Waits for the approval of plan v1 since a minute after it was created */
export function sddRun(over: Partial<FlowRun> = {}): FlowRun {
  const definition = structuredClone(PRESETS.find(({ id }) => id === 'sdd')!);
  const createdAt = over.createdAt ?? Date.now() - 10 * MINUTE;
  const since = createdAt + MINUTE;
  const steps = Object.fromEntries(definition.nodes.map(({ id }) => [id, emptyStep(id)]));
  Object.assign(steps.chat, { status: 'done', startedAt: createdAt, endedAt: createdAt + MINUTE / 2 });
  Object.assign(steps.plan, { status: 'done', startedAt: createdAt + MINUTE / 2, endedAt: since });
  Object.assign(steps.approve, {
    status: 'awaiting', startedAt: since, pause: { kind: 'approve', visit: 3, since, artifactId: 'plan-v1', artifactVersion: 1 },
  });
  return {
    id: 'r1', rev: 1, defId: 'sdd', defName: 'SDD', definition, instruction: 'Show the last activity', repoId: 'app', repoKey: 'k',
    docDirId: 'docs', worktree: 'C:/wt/r1', branch: 'flow/r1', status: 'awaiting', current: 'approve', card: 'open', steps,
    artifacts: [{
      id: 'plan-v1', nodeId: 'plan', version: 1, kind: 'plan', file: 'plan-v1.md', active: true, createdAt: since,
      tasks: ['T1', 'T2'].map((id) => ({ id, title: `Task ${id}`, body: '', done: '' })),
    }],
    chat: [], decisions: [], pauseSeq: 3, createdAt, updatedAt: since, ...over,
  };
}

export function callOf(id: string, over: Partial<Attempt> = {}): Attempt {
  return {
    id, no: 1, ai: 'claude', model: 'opus', effort: 'high', startedAt: Date.now(), outcome: 'completed', handles: [], termination: 'confirmed',
    checkpoint: { commits: [], artifactIds: [] }, ...over,
  };
}

/** The same run, done a minute after it was last changed, with these questions */
export function endedRun(over: Partial<FlowRun> = {}): FlowRun {
  const run = sddRun(over);
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  const finishedAt = run.updatedAt + MINUTE;
  return { ...run, status: 'done', current: null, finishedAt, updatedAt: finishedAt, ...over };
}

export function questionOf(id: string, over: Partial<RunQuestion> = {}): RunQuestion {
  const at = over.at ?? Date.now() - MINUTE;
  return {
    id, text: 'Why this way?', at, ai: 'claude', model: 'opus', effort: 'high', status: 'done', read: { code: 'worktree', changes: 'whole' },
    answer: 'Because of the plan', endedAt: at + MINUTE / 2, handles: [], termination: 'confirmed', ...over,
  };
}

/** The design step has answered with this text, and waits for the person */
export function talkingRun(text: string, over: Partial<FlowRun> = {}): FlowRun {
  const run = sddRun({ current: 'chat', artifacts: [], ...over });
  const at = run.createdAt + MINUTE;
  for (const id of ['plan', 'approve']) run.steps[id] = emptyStep(id);
  run.steps.chat = { ...emptyStep('chat'), status: 'awaiting', startedAt: run.createdAt, attempts: [callOf('a1')], pause: { kind: 'chat', visit: 1, since: at } };
  run.chat = [{ nodeId: 'chat', role: 'ai', text, at, attemptId: 'a1' }];
  return run;
}

/** A dashboard that shows routines. The hub answers for a run with the last one that was pushed. canAsk: false is a hub of 1.24 */
export async function openRoutines({ runs = [], pauseAt = DEFAULT_PAUSE_AT, canAsk = true, ...options }: { runs?: FlowRun[]; pauseAt?: PauseAt; canAsk?: boolean } & Parameters<typeof openDashboard>[0] = {}) {
  const known = new Map(runs.map((run) => [run.id, structuredClone(run)]));
  const replies = { ...options.replies };
  const answerFor = (id: string) => () => ({ body: { run: structuredClone(known.get(id)), finish: finishOf(known.get(id)!) } });
  for (const id of known.keys()) replies[`GET /api/flows/runs/${id}`] ??= answerFor(id);
  const page = await openDashboard({
    ...options, replies, features: ['flow', 'flow_cards', ...(canAsk ? ['flow_questions'] : []), ...(options.features ?? [])],
    greet: () => [{ type: 'flow_runs', runs: [...known.values()].map(flowCard), pauseAt, problems: [] }, ...(options.greet?.() ?? [])],
  });
  return {
    ...page,
    async push(run: FlowRun) {
      if (!known.has(run.id)) page.reply(`GET /api/flows/runs/${run.id}`, answerFor(run.id));
      known.set(run.id, structuredClone(run));
      await page.receive({ type: 'flow_run', run, card: flowCard(run), finish: finishOf(run) });
    },
  };
}

// Clicks are not taken right after the buttons have changed. For tests that have put the timers in their own hands.
export const press = (page: any, target: any) => { mock.timers.tick(400); return page.click(target); };
export const later = (run: any) => Object.assign(run, { rev: run.rev + 1, updatedAt: run.updatedAt + 1 });
export const answers = (page: any): any[] => page.sent.filter(({ type }: any) => type === 'flow_decision');
export const act = (id: string) => `#runCards [data-act="${id}"]`;
const textOf = (el: any): string => {
  const body = el.cloneNode(true);
  for (const br of body.querySelectorAll('br')) br.replaceWith(' ');
  for (const block of body.querySelectorAll('h3, p, li, div, dt, dd')) block.append(' ');
  return body.textContent.replace(/\s+/g, ' ').trim();
};
/** What stands in the row with this name */
export const row = (page: any, name: string, root = '#runCards'): string => {
  const dt = [...page.document.querySelectorAll(`${root} dt`)].find((el: any) => el.textContent === name) as any;
  return dt ? textOf(dt.nextElementSibling) : '';
};
/** The parts of an approval before a push, and what stands in one of them */
export const sections = (page: any): string[] => [...page.document.querySelectorAll('#runCards [data-part]')].map((el: any) => el.dataset.part);
export const partOf = (page: any, name: string): string => { const el = page.$(`#runCards [data-part="${name}"]`); return el ? textOf(el) : ''; };
export const unfold = (page: any) => press(page, '#runCards [data-show="more"]');

const CLAUDE = [{ ai: 'claude', model: 'opus', effort: 'high' }];
export const NODES: any[] = [
  { id: 'impl', kind: 'implement', label: 'Implement', roles: CLAUDE, implement: { mode: 'sequential' } },
  { id: 'final', kind: 'review', label: 'Final review', roles: CLAUDE, review: { reworkTo: 'impl' } },
  { id: 'test', kind: 'job', label: 'Merge and test', roles: CLAUDE, instruction: 'x', job: { push: false } },
  { id: 'ok', kind: 'approve', label: 'Approve the push', approve: { reworkTo: 'impl' } },
  { id: 'push', kind: 'job', label: 'Push', roles: CLAUDE, instruction: 'x', job: { push: true } },
  { id: 'report', kind: 'report', label: 'Report' },
];
export const defOf = (nodes: any[]): any => ({
  id: 'mine', name: 'Mine', preset: false, nodes: nodes.map((node, i) => ({ x: i, y: 0, ...structuredClone(node) })),
  edges: nodes.slice(1).map(({ id }, i) => ({ from: nodes[i].id, to: id, kind: 'next' })),
});

export const answerOf = (over: object = {}): any => ({ status: 'done', summary: 'Merged **both**.', reason: null, tests: [], unchecked: [], documents: [], ...over });
export const resultOf = (over: any = {}): any => ({
  push: [], merges: [{ repoId: 'be', conflicts: 0, merged: true }, { repoId: 'fe', conflicts: 1, merged: true }], review: { verdict: 'pass', findings: 0 },
  ...over, answer: answerOf(over.answer),
});
/** Waits at the approval before the push. result: null when nothing was merged and tested */
export function jobRun({ nodes = NODES, result = resultOf() as any, over = {} as any } = {}): any {
  const run: any = sddRun({ definition: defOf(nodes), current: 'ok', defId: 'mine', defName: 'Mine', repoId: 'be', repoPath: 'C:/src/be', ...over });
  const at = run.createdAt;
  run.repos = ['be', 'fe'].map((repoId) => ({
    repoId, repoKey: repoId, repoPath: `C:/src/${repoId}`, state: 'ready', worktree: `C:/wt/${repoId}`, branch: 'flow/r1', baseCommit: 'b',
    target: { remote: 'origin', branch: 'main' },
  }));
  run.steps = Object.fromEntries(nodes.map(({ id }) => [id, emptyStep(id)]));
  for (const id of ['impl', 'final', 'test']) if (run.steps[id]) Object.assign(run.steps[id], { status: 'done', startedAt: at, endedAt: at + 1 });
  run.artifacts = [{ id: 'impl-v1', nodeId: 'impl', version: 1, kind: 'doc', file: 'impl-v1.md', active: true, createdAt: at + 10 }];
  if (run.steps.test && result) {
    run.steps.test.attempts = [callOf('t1', { startedAt: at + 11, endedAt: at + 19 })];
    run.artifacts.push({ id: 'test-v1', nodeId: 'test', version: 1, kind: 'doc', file: 'test-v1.md', active: true, createdAt: at + 20, job: result });
  }
  Object.assign(run.steps.ok ?? {}, { status: 'awaiting', startedAt: at + 30, pause: { kind: 'approve', visit: 3, since: at + 30, artifactId: 'impl-v1', artifactVersion: 1 } });
  return run;
}

export const line = (hash: string, subject: string) => ({ hash: hash.padEnd(40, '0'), subject });
export const repoOf = (repoId: string, over: object = {}): any => ({
  repoId, target: { remote: 'origin', branch: 'main' }, head: `${repoId}-head`, remote: `${repoId}-remote`, status: 'not_pushed',
  commits: [line('a1', `${repoId} one`)], before: [], newUpstream: [], ...over,
});
export const previewOf = (over: object = {}): any => ({ pushStep: 'push', retest: 'test', result: null, repos: [repoOf('be'), repoOf('fe')], ...over });
export const PREVIEW = 'GET /api/flows/runs/r1/push-preview';

export async function openRun(run: any, { preview = previewOf() as any, ...options }: any = {}) {
  const page: any = await openRoutines({ language: 'en', runs: [run], replies: { [PREVIEW]: () => ({ body: { preview } }) }, ...options });
  await page.click('[data-id="run:r1"]');
  return page;
}
