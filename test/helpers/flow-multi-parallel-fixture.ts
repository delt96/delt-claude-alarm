// Must stay the first import: it redirects the home directory before any src module reads it.
import '../isolate-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../../src/flow/agents.js';
import type { FlowDefinition, FlowRun, ImplementSetup, StepNode, TaskState } from '../../src/flow/types.js';
import { tasksFolder } from '../../src/flow/worktree.js';
import { linearDef, type Role, type Script } from './flow-engine-fixture.js';
import { git, type MultiFixture } from './flow-multi-fixture.js';

export const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
export const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
export const GEMINI_M = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;
export const REVIEWED: Partial<ImplementSetup> = { taskReview: { reviewers: [[{ ...CODEX_M }]] } };

export const defOf = (implement: Partial<ImplementSetup> = {}, node: Partial<StepNode> = {}): FlowDefinition => linearDef('parallel', [
  { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
  { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], ...node, implement: { mode: 'parallel', ...implement } },
]);

export type Spec = [repo: string, deps?: string, files?: string];
export const planOf = (specs: Spec[]) => ['# 계획', ...specs.flatMap(([repo, deps = '없음', files = 'src/a.ts'], i) => [
  `### T${i + 1}: 작업 ${i + 1}`, `본문 ${i + 1}`, `저장소: ${repo}`, `의존: ${deps}`, `파일: ${files}`, '완료 조건: 끝남',
])].join('\n');

export const put = (folder: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  fs.writeFileSync(path.join(folder, file), text);
};
export const taskOf = (req: AgentRequest) => /^# 작업 (T\d+):/m.exec(req.brief)?.[1];
export const callsOf = (fx: MultiFixture, role: Role) => fx.agent.calls.filter((_req, i) => fx.agent.roles()[i] === role);
export const REJECT = { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '빠짐', detail: '고쳐라', file: null }] } };

/** Each implementation writes src/a.ts and <task>.txt in the folder it was called in, before work runs. */
export const script = (specs: Spec[], work: Script = () => undefined): Script => (req, role, index) => {
  if (role === 'plan') return { text: planOf(specs) };
  if (role === 'implement') {
    put(req.cwd, 'src/a.ts', `${taskOf(req)}\n`);
    put(req.cwd, `${taskOf(req)}.txt`, `${taskOf(req)}\n`);
  }
  return work(req, role, index);
};

export const start = (fx: MultiFixture) => fx.start({ defId: 'parallel' });
export const done = (fx: MultiFixture, runId: string) => fx.until(runId, (r) => r.status === 'done', 60_000);
export const taskIn = (run: FlowRun, taskId: string): TaskState => run.steps.implement.tasks![taskId];
export const firstRun = (fx: MultiFixture) => fx.store.list()[0].id;
export const wtOf = (fx: MultiFixture, repoId: string) => fx.location(firstRun(fx), repoId).worktree;
export const mergesOf = (fx: MultiFixture, taskId: string) => fx.calls.filter(({ op, args }) => op === 'mergeTask' && String(args[1]).endsWith(`-${taskId}`)).length;
export const isMergeOf = (taskId: string) => (_worktree: string, branch: string) => branch.endsWith(`-${taskId}`);

export async function taskError(fx: MultiFixture, runId: string, taskId: string, permission = true): Promise<string> {
  const run = await fx.until(runId, (r) => r.steps.implement.tasks?.[taskId]?.pause !== undefined, 60_000);
  const pause = taskIn(run, taskId).pause!;
  assert.ok(pause.kind === 'failure', JSON.stringify(pause));
  assert.equal(pause.permission === true, permission, pause.error);
  return pause.error;
}

export async function strayOf(fx: MultiFixture, runId: string, taskId: string, after = 0) {
  const run = await fx.until(runId, (r) => (r.steps.implement.tasks?.[taskId]?.pause?.visit ?? 0) > after, 60_000);
  const pause = taskIn(run, taskId).pause!;
  assert.ok(pause.kind === 'stray_changes', JSON.stringify(pause));
  return pause;
}

export const recheck = (fx: MultiFixture, runId: string, taskId: string) =>
  fx.engine.resolve(runId, 'implement', 'recheck', { taskId, visit: taskIn(fx.get(runId), taskId).pause!.visit });
export const commitChanges = (fx: MultiFixture, runId: string, taskId: string) =>
  fx.engine.decide(runId, { nodeId: 'implement', taskId, visit: taskIn(fx.get(runId), taskId).pause!.visit, action: 'commit_changes' });

export const retry = (fx: MultiFixture, runId: string, taskId: string) =>
  fx.engine.resolve(runId, 'implement', 'retry', { taskId, visit: taskIn(fx.get(runId), taskId).pause!.visit });

/** Nothing of the run is left once it is cleaned up, the folders around the task worktrees included. */
export async function cleansUp(fx: MultiFixture, runId: string): Promise<void> {
  await fx.engine.cleanup(runId);
  const run = fx.get(runId);
  assert.deepEqual([run.worktree, run.branch, run.folderIds, run.leftovers], [undefined, undefined, undefined, undefined]);
  assert.deepEqual([fs.existsSync(fx.location(runId).worktree), fs.existsSync(tasksFolder(runId))], [false, false]);
  for (const repoId of fx.repoIds) {
    assert.deepEqual(fx.look(runId, repoId).branches, []);
    assert.equal(git(fx.paths[repoId], 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length, 1);
  }
}
