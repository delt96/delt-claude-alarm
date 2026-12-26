import { flowCard } from '../../src/flow/card.js';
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
  const answerFor = (id: string) => () => ({ body: { run: structuredClone(known.get(id)) } });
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
      await page.receive({ type: 'flow_run', run, card: flowCard(run) });
    },
  };
}
