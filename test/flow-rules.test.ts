import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewTargetOf as targetForHub } from '../src/flow/definition.js';
import { FlowEngine } from '../src/flow/engine.js';
import { isCopiedWait as isCopiedForHub, waitLists as waitListsOfHub } from '../src/flow/limit-wait.js';
import { PRESETS } from '../src/flow/presets.js';
import { reviewersOf as reviewersForHub, roleLabel } from '../src/flow/roles.js';
import { commitsIn, hasLeftovers as isLeftForHub, onlyRootLeft as onlyRootForHub } from '../src/flow/run-repos.js';
import { isOpenQuestion } from '../src/flow/run-questions.js';
import type { Attempt, FlowDefinition, FlowRun, LimitWait, RoleList, RoleOverride, RunQuestion, StepState } from '../src/flow/types.js';
import { repoLabel as labelForHub, type RepoNames } from '../src/shared/hub-text.js';
import { questionOf } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { limitView, limitWaitView, modelChoices } from '../src/dashboard/js/flow-limits.js';
// @ts-expect-error plain browser module without types
import * as model from '../src/dashboard/js/flow-model.js';
// @ts-expect-error plain browser module without types
import { isCopiedWait, leftQuestions, pauseActions, retryBlock, rulingsReady, runActions, runBlockedReasons, skipRefusal, taskPauseActions, waitLists } from '../src/dashboard/js/flow-rules.js';
// @ts-expect-error plain browser module without types
import { actionName, conductorRows, implementText, runHistory, settingsRows, stepStatusText, taskRows } from '../src/dashboard/js/flow-text.js';
// @ts-expect-error plain browser module without types
import { setLanguageSetting } from '../src/dashboard/js/i18n.js';
// @ts-expect-error plain browser module without types
import { resetState } from '../src/dashboard/js/state.js';
// @ts-expect-error plain browser module without types
import { reasonOf } from '../src/dashboard/js/waiting.js';

const { mainPathOf, openAttempts, reworkRange, roleListText, roleText, setKnownModels, shortModel } = model;

beforeEach(() => {
  resetState();
  setLanguageSetting('ko');
});

const NOW = Date.UTC(2026, 11, 18, 3, 0, 0);
const MIN = 60_000;
const SOL = { ai: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } as const;
const NEON = { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' } as const;
const OPUS = { ai: 'claude', model: 'opus', effort: 'xhigh' } as const;

const ids = (actions: any[]) => actions.map(({ id }) => id);
const find = (actions: any[], id: string) => actions.find((action) => action.id === id);

function sddRun(over: Partial<FlowRun> = {}): FlowRun {
  const definition = structuredClone(PRESETS.find((p) => p.id === 'sdd')!);
  const steps: Record<string, StepState> = {};
  for (const n of definition.nodes) {
    steps[n.id] = { nodeId: n.id, status: 'pending', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] };
  }
  return {
    id: 'run1', rev: 1, defId: 'sdd', defName: 'SDD', definition, instruction: 'fix it', repoId: 'alarm', repoKey: 'k',
    docDirId: 'docs', worktree: 'C:/wt/run1', branch: 'flow/run1', status: 'awaiting', current: 'chat', steps,
    artifacts: [], chat: [], decisions: [], pauseSeq: 1, createdAt: NOW, updatedAt: NOW, ...over,
  };
}

function paused(run: FlowRun, nodeId: string, pause: any, extra: Partial<StepState> = {}): StepState {
  const step = { ...run.steps[nodeId], status: 'awaiting' as const, pause: { visit: run.pauseSeq, ...pause }, ...extra };
  run.steps[nodeId] = step;
  run.current = nodeId;
  return step;
}

function attempt(termination: string, handles: unknown[] = []) {
  return { no: 1, id: 'a1', ai: 'codex', startedAt: NOW - MIN, handles, termination, checkpoint: { commits: [], artifactIds: [] } } as any;
}

function implementNodeId(run: FlowRun): string {
  return run.definition.nodes.find((n) => n.kind === 'implement')!.id;
}

function parallelRun(): { run: FlowRun; nodeId: string } {
  const run = sddRun();
  const nodeId = implementNodeId(run);
  run.artifacts.push({
    id: 'plan-v1', nodeId: 'plan', version: 1, file: 'p.md', kind: 'plan', active: true, createdAt: NOW,
    tasks: [
      { id: 'T1', title: 'Parse', body: '', done: '', deps: [] },
      { id: 'T2', title: 'Form', body: '', done: '', deps: [], files: ['a.ts'] },
      { id: 'T3', title: 'List', body: '', done: '', deps: ['T1'], files: ['b.ts'] },
      { id: 'T4', title: 'Engine', body: '', done: '' },
      { id: 'T5', title: 'Queue', body: '', done: '', deps: ['T4'] },
      { id: 'T6', title: 'Presets', body: '', done: '', deps: [] },
    ],
  } as any);
  return { run, nodeId };
}

type ShapedStep = [id: string, kind: string, label: string, over?: Record<string, unknown>];

function runOf(steps: ShapedStep[], artifacts: [nodeId: string, version: number, over?: Record<string, unknown>][] = []): FlowRun {
  const definition: any = {
    id: 'shaped', name: 'shaped', preset: false,
    nodes: steps.map(([id, kind, label, over], i) => ({ id, kind, label, x: i * 240, y: 0, roles: kind === 'approve' ? [] : [{ ai: 'claude' }], ...over })),
    edges: steps.slice(1).map(([to], i) => ({ from: steps[i][0], to, kind: 'next' })),
  };
  return sddRun({
    definition,
    current: steps[0][0],
    steps: Object.fromEntries(steps.map(([id]) => [id, { nodeId: id, status: 'pending', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] } as StepState])),
    artifacts: artifacts.map(([nodeId, version, over]) => ({
      id: nodeId + '-v' + version, nodeId, version, file: nodeId + '.md', kind: nodeId === 'prior' ? 'prior' : 'doc', active: true, createdAt: NOW, ...over,
    })) as any,
  });
}

test('the rules of the stops speak the chosen language', () => {
  const run = sddRun();
  paused(run, 'plan', { kind: 'failure', error: 'x' }, { status: 'failed' });
  assert.deepEqual(pauseActions(run.steps.plan, run).map((a: any) => a.label), ['다시 시도', '건너뛰기', '중단']);
  setLanguageSetting('en');
  assert.deepEqual(pauseActions(run.steps.plan, run).map((a: any) => a.label), ['Try again', 'Skip', 'Stop']);
});

test('a review that the conductor let go on to the approval says so', () => {
  const run = sddRun({ conductor: { log: [{ at: NOW, nodeId: 'final-review', kind: 'review_exhausted', decision: 'to_approval', reason: '', by: 'opus', applied: 'auto' }] } });
  assert.equal(conductorRows(run)[0].text, '되돌림 소진: 승인 화면으로 넘김');
});

test('a role label is read back', () => {
  const roles = [
    { ai: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' }, { ai: 'claude', model: 'opus', effort: 'high' },
    { ai: 'gemini', model: 'gemini-4-neon-high' }, { ai: 'codex' },
  ] as const;
  assert.deepEqual(roles.map(roleLabel), ['gpt-6.2-sol xhigh', 'opus high', 'gemini-4-neon-high', 'codex']);
  assert.deepEqual(roles.map((role) => model.roleOfLabel(roleLabel(role))), roles);
});

test('the page reads reviewers and what they read the way the engine does', () => {
  const defs: FlowDefinition[] = structuredClone(PRESETS);
  const roles = (model: string): RoleList => [{ ai: 'codex', model }];
  for (const target of [undefined, 'artifact', 'diff'] as const) {
    for (const kinds of [['chat', 'review', 'implement'], ['implement', 'review'], ['write', 'approve', 'review']] as const) {
      defs.push({
        id: 'made', name: 'made', preset: false,
        nodes: kinds.map((kind) => ({
          id: kind, kind, label: kind, x: 0, y: 0, roles: roles('a'),
          ...(kind === 'review' && { review: { more: [roles('b'), roles('c')], ...(target && { target }) } }),
        })),
        edges: kinds.slice(1).map((to, i) => ({ from: kinds[i], to, kind: 'next' as const })),
      });
    }
  }
  for (const def of defs) {
    for (const node of def.nodes.filter((n) => n.kind === 'review')) {
      assert.equal(model.reviewTargetOf(def, node), targetForHub(def, node), def.nodes.map((n) => n.id).join());
      assert.deepEqual(model.reviewersOf(node), reviewersForHub(node));
    }
  }
});

test('the main path follows next edges and a rework range runs from the target to the deciding node', () => {
  const def = PRESETS.find((p) => p.id === 'sdd')!;
  const path = mainPathOf(def);
  assert.deepEqual(path, ['chat', 'plan', 'approve', 'implement', 'final-review', 'report']);
  assert.deepEqual(reworkRange(path, 'approve', 'plan'), ['plan', 'approve']);
  assert.deepEqual(reworkRange(path, 'approve', 'chat'), ['chat', 'plan', 'approve']);
  assert.deepEqual(reworkRange(path, 'final-review', 'implement'), ['implement', 'final-review']);
  assert.deepEqual(reworkRange(path, 'plan', 'approve'), []);
  assert.deepEqual(reworkRange(path, 'approve', 'approve'), []);
  assert.deepEqual(reworkRange(path, 'approve', 'nope'), []);
});

test('limit view: Gemini blocks at 85% used and says it is a group limit', () => {
  const view = (fiveHour: number, sevenDay: number, kind: string) =>
    limitView('gemini', { fiveHour: { usedPercent: fiveHour, resetsAt: NOW + 90 * MIN }, sevenDay: { usedPercent: sevenDay, resetsAt: null }, updatedAt: NOW }, kind, NOW);
  const v = view(86, 10, 'write');
  assert.equal(v.blocked, true);
  assert.match(v.reason, /5시간 86% 사용/);
  assert.match(v.reason, /그룹 한도/);
  const five = v.windows.find((w: any) => w.key === 'fiveHour');
  assert.deepEqual([five.used, five.left], [86, 14]);

  const chat = view(10, 80, 'chat');
  assert.equal(chat.blocked, true);
  assert.match(chat.reason, /주간 잔여 20%/);
  assert.deepEqual([view(10, 80, 'write').blocked, view(10, 80, 'write').reason], [false, '']);
});

test('the page uses the percentages of the hub', () => {
  const at = { claude: 80, codex: 20, gemini: 85 };
  const snapshot = { fiveHour: { usedPercent: 30, resetsAt: NOW + MIN }, updatedAt: NOW };
  assert.equal(limitView('codex', snapshot, 'write', NOW, at).blocked, true);
  assert.equal(limitView('codex', snapshot, 'write', NOW).blocked, false);

  const week = (used: number) => limitView('codex', { fiveHour: { usedPercent: 10, resetsAt: NOW + MIN }, sevenDay: { usedPercent: used, resetsAt: NOW + 5 * MIN }, updatedAt: NOW }, 'write', NOW, at);
  assert.deepEqual([week(100).blocked, week(100).reason], [true, 'Codex 주간 100% 사용']);
  assert.equal(week(99).blocked, false);
});

test('limit view: an expired window reads 0%, a missing reading is unknown and never blocks', () => {
  const expired = limitView('codex', { fiveHour: { usedPercent: 95, resetsAt: NOW - 1 }, updatedAt: NOW - MIN }, 'implement', NOW);
  const five = expired.windows.find((w: any) => w.key === 'fiveHour');
  assert.deepEqual([five.used, five.left, expired.blocked], [0, 100, false]);
  assert.equal(limitView('codex', { fiveHour: { usedPercent: 80, resetsAt: NOW + MIN }, updatedAt: NOW }, 'implement', NOW).blocked, true);

  for (const snapshot of [null, undefined, { updatedAt: NOW }]) {
    const none = limitView('codex', snapshot, 'implement', NOW);
    assert.equal(none.blocked, false);
    assert.ok(none.windows.every(({ missing }: any) => missing));
  }
});

test('pause actions: limit wait, repository change and exhausted review', () => {
  let run = sddRun();
  let step = paused(run, 'implement', { kind: 'limit_wait', ai: 'codex', reason: 'Codex 5시간 82% 사용', threshold: '5시간 사용 80% 이상이면 차단', resetsAt: NOW + MIN });
  let actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['recheck', 'abort']);
  assert.equal(find(actions, 'recheck').label, '다시 확인');
  assert.equal(find(actions, 'abort').label, '중단');

  run = sddRun();
  step = paused(run, 'implement', { kind: 'repo_changed', before: 'a', after: 'b' });
  actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['continue', 'abort']);
  assert.equal(find(actions, 'continue').label, '계속');
  assert.equal(find(actions, 'continue').via, 'decision');

  run = sddRun();
  step = paused(run, 'final-review', { kind: 'review_exhausted', findings: [], reworkCount: 2, maxRework: 2 });
  actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['proceed', 'extra_rework', 'abort']);
  assert.deepEqual(actions.map((a: any) => a.label), ['진행', '한 번 더', '중단']);

  run = sddRun();
  step = paused(run, 'final-review', rulingPause());
  assert.deepEqual(pauseActions(step, run).map((a: any) => [a.id, a.label, a.via]), [['rule_findings', '판정 보내기', 'decision'], ['abort', '중단', 'resolve']]);

  run = sddRun();
  step = paused(run, 'chat', { kind: 'chat' });
  assert.deepEqual(ids(pauseActions(step, run)), []);
});

test('pause actions: a failure offers retry, skip and abort, and says why skip is off', () => {
  let run = sddRun();
  let step = paused(run, 'chat', { kind: 'failure', error: 'boom' });
  let actions = pauseActions(step, run);
  assert.deepEqual(ids(actions), ['retry', 'skip', 'abort']);
  assert.deepEqual(actions.map((a: any) => a.label), ['다시 시도', '건너뛰기', '중단']);
  assert.equal(find(actions, 'skip').blocked, null);
  assert.equal(find(actions, 'retry').blocked, null);

  run = sddRun();
  step = paused(run, 'chat', { kind: 'failure', error: 'no tool', permission: true });
  assert.match(find(pauseActions(step, run), 'skip').blocked, /권한 검사 실패/);

  run = sddRun();
  step = paused(run, 'approve', { kind: 'failure', error: 'x' });
  assert.match(find(pauseActions(step, run), 'skip').blocked, /사람 확인/);

  run = sddRun();
  step = paused(run, 'plan', { kind: 'failure', error: 'x' });
  assert.match(find(pauseActions(step, run), 'skip').blocked, /산출물/);
  run.artifacts.push({ id: 'p1', nodeId: 'prior', version: 1, file: 'p.md', kind: 'prior', active: true, createdAt: NOW });
  assert.equal(find(pauseActions(step, run), 'skip').blocked, null);

  run = sddRun();
  step = paused(run, 'implement', { kind: 'failure', error: 'x' });
  assert.match(find(pauseActions(step, run), 'skip').blocked, /구현/);
});

test('pause actions: recovery with a blocked retry, release for unconfirmed calls, worktree-less recovery', () => {
  let run = sddRun();
  let step = paused(run, 'implement', { kind: 'recovery', reason: '허브가 재시작됨' }, { retryBlockedReason: '이전 시도의 커밋을 확인하지 못함' });
  let actions = pauseActions(step, run);
  assert.ok(ids(actions).includes('retry') && ids(actions).includes('skip') && ids(actions).includes('abort'));
  assert.match(find(actions, 'retry').blocked, /이전 시도의 커밋을 확인하지 못함/);
  assert.equal(find(actions, 'release'), undefined);

  run = sddRun();
  step = paused(run, 'implement', { kind: 'failure', error: 'x' }, { attempts: [attempt('unconfirmed', [{ kind: 'process', pid: 123, parentPid: 1, creationTime: null }])] });
  actions = pauseActions(step, run);
  const release = find(actions, 'release');
  assert.ok(release, 'release offered');
  assert.equal(release.via, 'decision');
  assert.match(release.confirm, /프로세스 123/);
  assert.match(find(actions, 'retry').blocked, /종료를 확인하지 못함/);

  run = sddRun();
  step = paused(run, 'implement', { kind: 'recovery', reason: 'x' }, { attempts: [attempt('unconfirmed')] });
  const noHandle = find(pauseActions(step, run), 'release');
  assert.ok(noHandle);
  assert.match(noHandle.confirm, /핸들/);

  run = sddRun();
  step = paused(run, 'implement', { kind: 'failure', error: 'x' }, { attempts: [attempt('confirmed')] });
  assert.equal(find(pauseActions(step, run), 'release'), undefined);

  run = sddRun({ worktree: undefined });
  step = paused(run, 'implement', { kind: 'recovery', reason: 'worktree 없음' });
  assert.deepEqual(ids(pauseActions(step, run)), ['abort', 'cleanup']);
});

test('a flow that preflight refuses blocks the run button even when it is available', () => {
  assert.deepEqual(runBlockedReasons({ id: 'sdd', available: true, reasons: [], preflight: ['Claude 구현은 쓸 수 없음'] }), ['Claude 구현은 쓸 수 없음']);
  assert.deepEqual(runBlockedReasons({ id: 'sdd', available: false, reasons: ['허용 조합 없음'], preflight: [] }), ['허용 조합 없음']);
  assert.deepEqual(runBlockedReasons({ id: 'sdd', available: true, reasons: [], preflight: [] }), []);
  assert.ok(runBlockedReasons(undefined).length > 0);
});

test('the run history keeps inactive artifacts and decisions, marked as such', () => {
  const run = sddRun();
  run.steps.plan.attempts.push({ ...attempt('confirmed'), ai: 'claude', model: 'opus', effort: 'high', outcome: 'completed', endedAt: NOW });
  run.artifacts.push({ id: 'plan-v1', nodeId: 'plan', version: 1, file: 'a.md', kind: 'plan', active: false, createdAt: NOW + 1 });
  run.artifacts.push({ id: 'plan-v2', nodeId: 'plan', version: 2, file: 'b.md', kind: 'plan', active: true, createdAt: NOW + 3 });
  run.decisions.push({ nodeId: 'approve', visit: 1, action: 'reject', comment: '작업 3이 빠졌음', reworkTo: 'plan', active: false, at: NOW + 2 });
  const rows = runHistory(run);
  assert.deepEqual(rows.map((r: any) => r.kind), ['attempt', 'artifact', 'decision', 'artifact']);
  assert.equal(rows[1].active, false);
  assert.match(rows[1].text, /비활성/);
  assert.equal(rows[1].artifactId, 'plan-v1');
  assert.match(rows[2].text, /반려/);
  assert.match(rows[2].text, /작업 3이 빠졌음/);
  assert.match(rows[2].text, /비활성/);
  assert.doesNotMatch(rows[3].text, /비활성/);
});

test('run actions: cancel while running, cleanup and release once finished', () => {
  assert.deepEqual(ids(runActions(sddRun({ status: 'running' }))), ['cancel']);
  const done = sddRun({ status: 'done', finishedAt: NOW });
  assert.deepEqual(ids(runActions(done)), ['cleanup']);
  assert.equal(find(runActions(done), 'cleanup').blocked, null);
  assert.deepEqual(ids(runActions(sddRun({ status: 'done', finishedAt: NOW, worktree: undefined, branch: undefined }))), []);
  const held = sddRun({ status: 'cancelled', finishedAt: NOW, pauseSeq: 4 });
  held.steps.implement.attempts.push(attempt('unconfirmed', [{ kind: 'codex-turn', threadId: 't', turnId: 'u1' }]));
  const actions = runActions(held);
  assert.deepEqual(ids(actions), ['release', 'cleanup']);
  assert.equal(find(actions, 'release').nodeId, 'implement');
  assert.equal(find(actions, 'release').visit, 4);
  assert.match(find(actions, 'release').confirm, /Codex 턴 u1/);
  assert.match(find(actions, 'cleanup').blocked, /종료를 확인하지 못한/);
});

test('run actions: a question that is answered blocks the cleanup, and one whose call is left is released', () => {
  const run = sddRun({ status: 'done', current: null, finishedAt: NOW, pauseSeq: 4 });
  const last = mainPathOf(run.definition).at(-1);
  const left = (id: string, over: Partial<RunQuestion> = {}) => questionOf(id, { status: 'failed', answer: undefined, error: '끊김', termination: 'unconfirmed', ...over });
  run.questions = [questionOf('q1', { status: 'running', answer: undefined, termination: 'running' })];
  assert.deepEqual(ids(runActions(run)), ['cleanup']);
  assert.equal(find(runActions(run), 'cleanup').blocked, '질문에 답하는 중');

  run.questions = [questionOf('q1'), left('q2', { handles: [{ kind: 'process', pid: 7, parentPid: 1, creationTime: null }] })];
  const release = () => find(runActions(run), 'release');
  assert.deepEqual([release().nodeId, release().visit, release().reasons], [last, 4, ['끝난 뒤의 질문 2: 끊김']]);
  assert.match(release().confirm, /1개를 해제.*프로세스 7/);
  assert.match(find(runActions(run), 'cleanup').blocked, /종료를 확인하지 못한/);
  run.current = 'plan';
  assert.equal(release().nodeId, 'plan');
  run.steps.implement.attempts.push(attempt('unconfirmed'));
  assert.deepEqual([release().nodeId, release().reasons.length], ['implement', 2], 'a call of a step names its own');
});

test('the page knows the questions with an open call the way the hub does', () => {
  const statuses = ['running', 'done', 'failed', 'stopped'] as const;
  const ends = ['running', 'confirmed', 'unconfirmed', 'abandoned', 'n/a'] as const;
  const questions = statuses.flatMap((status) => ends.map((termination) => questionOf(`${status} ${termination}`, { status, termination: termination as RunQuestion['termination'] })));
  const expected = questions.flatMap((q, at) => (isOpenQuestion(q) ? [{ no: at + 1, q }] : []));
  assert.ok(expected.length > 0);
  assert.deepEqual(leftQuestions(sddRun({ questions })), expected);
  assert.deepEqual(leftQuestions(sddRun()), []);
});

test('only calls nobody is watching are warned about; the current call and released ones are not', () => {
  const at = (id: string, termination: string) => ({ ...attempt(termination, [{ kind: 'process', pid: 7, parentPid: 1, creationTime: null }]), id });
  const notes = (attempts: any[], currentAttemptId?: string) =>
    openAttempts({ nodeId: 'chat', status: 'running', attempts, currentAttemptId, reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] });
  assert.deepEqual(notes([at('a1', 'running')], 'a1'), []);
  const leftover = notes([at('a1', 'running')]);
  assert.equal(leftover.length, 1);
  assert.equal(leftover[0].kind, 'leftover');
  assert.deepEqual(leftover[0].handles, ['프로세스 7']);
  assert.equal(notes([at('a1', 'unconfirmed')], 'a2')[0].kind, 'unconfirmed');
  const released = notes([at('a1', 'abandoned')]);
  assert.equal(released.length, 1);
  assert.equal(released[0].kind, 'abandoned');
  assert.deepEqual(notes([at('a1', 'confirmed'), at('a2', 'n/a')]), []);
});

test('short model names and role texts', () => {
  const neon = { ai: 'gemini', model: 'gemini-4-neon-medium' };
  const opus = { ai: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
  const sol = { ai: 'codex', model: 'gpt-6.2-sol' };
  assert.equal(shortModel('gemini-4-neon-high'), 'Neon');
  assert.equal(shortModel(sol.model), 'Sol');
  assert.equal(shortModel(opus.model), 'Opus');
  assert.equal(shortModel('gpt-6.2'), 'gpt-6.2');
  assert.equal(roleListText([neon, opus]), 'Neon medium → Opus medium');
  assert.equal(roleText(sol), 'Sol');
  assert.equal(roleText({ ...sol, effort: 'high' }), 'Sol high');
  assert.equal(roleText({ ai: 'claude' }), 'Claude');
});

test('an older model with the same short name shows its version', () => {
  const role = (ai: string, model: string, effort = 'high') => ({ ai, model, effort });
  const astra = role('codex', 'gpt-6.3-astra');
  const older = role('codex', 'gpt-6.2-astra');
  const efforts = ['low', 'medium', 'high', 'xhigh'];
  const neon = efforts.map((effort) => role('gemini', 'gemini-4-neon-' + effort, effort));
  const oldNeon = role('gemini', 'gemini-3.1-neon-high');
  setKnownModels({
    codex: { list: [{ name: 'GPT-6.3-Astra', options: [astra] }, { name: 'GPT-6.2-Astra', options: [older] }], readAt: NOW },
    gemini: { list: [{ name: 'Neon', options: neon }, { name: 'Neon 3.1', options: [oldNeon] }], readAt: NOW },
  });
  assert.equal(roleText(astra), 'Astra high');
  assert.equal(roleText(older), 'Astra 6.2 high');
  assert.equal(roleText(role('codex', 'gpt-6.1-astra')), 'Astra 6.1 high');
  assert.deepEqual(neon.map(roleText), efforts.map((effort) => 'Neon ' + effort));
  assert.equal(roleText(oldNeon), 'Neon 3.1 high');
  setKnownModels(null);
  assert.equal(roleText(astra), 'Astra high');
  assert.equal(roleText(older), 'Astra high');
});

test('old and new node shapes read the same in the settings', () => {
  const first = { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
  const reviewer = { ai: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
  const legacy = { id: 'impl', kind: 'implement', ...first, implement: { mode: 'parallel', reviewEach: { ...reviewer, maxRework: 3 } } };
  const stored = { id: 'impl', kind: 'implement', roles: [first], implement: { mode: 'parallel', taskReview: { reviewers: [[reviewer]], maxRework: 3 } } };
  const conductor = { roles: [reviewer] };
  const rows = settingsRows({ conductor }, stored);
  assert.deepEqual(rows, settingsRows({ conductor }, legacy));
  assert.deepEqual(Object.fromEntries(rows), {
    종류: '구현', 담당: 'Sol high', 방식: '동시에 · 최대 3', '작업마다 리뷰': '검토자 1명 · 되돌림 3회', 지휘자: 'Opus medium', '실패 시': '멈추고 묻기', 지시문: '기본 지시문',
  });
  const loop = { ...stored, roles: [first, reviewer], implement: { mode: 'loop', loop: { maxRounds: 5 } } };
  assert.deepEqual(settingsRows({}, loop).find(([k]: string[]) => k === '반복'), ['반복', '최대 5바퀴']);
  const tiered = { ...stored, implement: { ...stored.implement, tiers: { order: ['하', '중', '상'] } } };
  assert.deepEqual(settingsRows({}, tiered).find(([k]: string[]) => k === '등급'), ['등급', '3개']);
});

test('the text of an implementation says how its tasks are done', () => {
  const taskReview = { reviewers: [[{ ai: 'codex' }], [{ ai: 'claude' }]] };
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'parallel', tiers: { order: ['하', '중', '상'] }, taskReview } }), '동시에 · 최대 3 · 등급 3 · 리뷰 2명');
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'loop', loop: { maxRounds: 5 } } }), '반복 · 최대 5바퀴');
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'parallel', reviewEach: { ai: 'claude' } } }), '동시에 · 최대 3 · 작업마다 리뷰');
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'parallel', maxParallel: 5 } }), '동시에 · 최대 5');
  assert.equal(implementText({ kind: 'implement', implement: { mode: 'sequential', reviewEach: { ai: 'claude' } } }), '하나씩 · 작업마다 리뷰');
  assert.equal(implementText({ kind: 'implement' }), '');
});

test('a stop of an AI task says on the page why it waits', () => {
  const card = { path: [{ id: 'finish', label: '마무리', kind: 'job' }, { id: 'build', label: '구현', kind: 'implement' }] };
  const words = {
    stopped: ['마무리, 답을 기다림', '마무리: your answer'],
    not_pushed: ['마무리, 푸시 확인 안 됨', '마무리: push not confirmed'],
    pushed_early: ['마무리, 승인 안 한 커밋', '마무리: unapproved commits'],
    rewritten: ['마무리, 커밋이 사라짐', '마무리: commits are gone'],
  };
  for (const [why, texts] of Object.entries(words)) {
    const told = ['ko', 'en'].map((language) => { setLanguageSetting(language); return reasonOf(card, { kind: 'job', nodeId: 'finish', why }); });
    assert.deepEqual(told, texts);
  }
  setLanguageSetting('ko');
  const changed = (nodeId: string) => reasonOf(card, { kind: 'repo_changed', nodeId });
  assert.deepEqual([changed('finish'), changed('build')], ['마무리, 원본이 바뀜', '구현, 원본 저장소가 바뀜']);
  const step = { status: 'awaiting', pause: { visit: 1, kind: 'job', why: 'stopped' } };
  assert.deepEqual(['ko', 'en'].map((language) => { setLanguageSetting(language); return stepStatusText(step); }), ['AI 작업 확인', 'AI task stopped']);
});

test('the status of a step counts the tasks that wait for a person', () => {
  const { run, nodeId } = parallelRun();
  const mk = (status: string) => ({ status, failures: 0, conflictRounds: 0, keptBranches: [] });
  const step: any = run.steps[nodeId];
  step.status = 'running';
  step.tasks = { T1: mk('merged'), T3: mk('awaiting'), T4: mk('running'), T5: mk('limit_wait'), T6: mk('reviewing') };
  assert.match(stepStatusText(step), /확인 필요 2/);
  step.tasks.T3.status = 'failed';
  assert.match(stepStatusText(step), /확인 필요 2/);
  assert.doesNotMatch(stepStatusText(step, false), /확인 필요/);
});

test('task rows and task pause actions carry taskId and visit', () => {
  const { run, nodeId } = parallelRun();
  const mk = (status: string, extra: object = {}) => ({ status, failures: 0, conflictRounds: 0, keptBranches: [], ...extra });
  const step: any = run.steps[nodeId];
  step.tasks = {
    T1: mk('merged'), T2: mk('merged', { empty: true }),
    T3: mk('awaiting', { pause: { visit: 7, kind: 'merge_conflict', files: ['same.txt'] } }),
    T4: mk('failed', { pause: { visit: 8, kind: 'failure', error: 'boom' }, retryBlockedReason: 'call not confirmed' }),
    T5: mk('limit_wait', { pause: { visit: 9, kind: 'limit_wait', ai: 'codex', reason: 'r', threshold: 't', resetsAt: null } }),
    T6: mk('awaiting', { pause: { visit: 10, kind: 'review_exhausted', findings: [], reworkCount: 2, maxRework: 2 } }),
  };
  step.attempts.push({ ...attempt('confirmed'), id: 'x1', lane: 'T3' }, { ...attempt('confirmed'), id: 'x2', lane: 'T3' }, { ...attempt('confirmed'), id: 'x3', lane: 'T1' });
  const rows = taskRows(run, nodeId);
  assert.deepEqual(rows.map((r: any) => r.id), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);
  assert.deepEqual(rows.map((r: any) => r.status), ['합침', '합침(변경 없음)', '확인 대기', '실패', '한도 대기', '확인 대기']);
  assert.deepEqual(rows.map((r: any) => r.attempts), [1, 0, 2, 0, 0, 0]);
  assert.equal(rows[2].title, 'List');
  step.tasks.T7 = undefined;
  const conflict = taskPauseActions(run, step, 'T3');
  assert.deepEqual(conflict.map((a: any) => [a.id, a.label, a.via, a.taskId, a.visit]),
    [['rework_task', 'AI 재작업', 'decision', 'T3', 7], ['abort', '중단', 'resolve', 'T3', 7]]);
  const failure = taskPauseActions(run, step, 'T4');
  assert.deepEqual(failure.map((a: any) => [a.id, a.label, a.via, a.taskId, a.visit]),
    [['retry', '다시 시도', 'resolve', 'T4', 8], ['recheck', '종료 다시 확인', 'resolve', 'T4', 8], ['abort', '중단', 'resolve', 'T4', 8]]);
  assert.equal(failure[0].blocked, 'call not confirmed');
  assert.equal(failure[1].blocked, null);
  step.tasks.T4.retryBlockedReason = undefined;
  assert.deepEqual(taskPauseActions(run, step, 'T4').map((a: any) => a.id), ['retry', 'abort'], 'nothing blocks, so no recheck');
  step.attempts.push({ ...attempt('unconfirmed'), id: 'u1', no: 4, lane: 'T4' });
  const openCall = taskPauseActions(run, step, 'T4');
  assert.deepEqual(openCall.map((a: any) => a.id), ['retry', 'recheck', 'abort']);
  assert.match(openCall[0].blocked, /호출 4/);
  step.attempts.push({ ...attempt('unconfirmed'), id: 'u2', no: 5, lane: 'T5' });
  assert.equal(taskPauseActions(run, step, 'T3').find((a: any) => a.id === 'abort').blocked, null, 'another lane does not matter');
  step.tasks.T4.retryBlockedReason = 'call not confirmed';
  step.attempts.pop();
  step.attempts.pop();
  const limit = taskPauseActions(run, step, 'T5');
  assert.deepEqual(limit.map((a: any) => [a.id, a.label, a.via, a.visit]), [['recheck', '다시 확인', 'resolve', 9], ['abort', '중단', 'resolve', 9]]);
  const exhausted = taskPauseActions(run, step, 'T6');
  assert.deepEqual(exhausted.map((a: any) => [a.id, a.label, a.via, a.taskId, a.visit]),
    [['proceed', '진행', 'decision', 'T6', 10], ['extra_rework', '한 번 더', 'decision', 'T6', 10], ['abort', '중단', 'resolve', 'T6', 10]]);
  assert.deepEqual(taskPauseActions(run, step, 'T1'), []);
  assert.deepEqual(taskPauseActions(run, step, 'nope'), []);
});

test('run history lists merges and conflicts in time order', () => {
  const { run, nodeId } = parallelRun();
  const step: any = run.steps[nodeId];
  run.decisions.push(
    { nodeId, visit: 3, action: 'rework_task', taskId: 'T2', active: true, at: NOW + 4 },
    { nodeId, visit: 4, action: 'proceed', taskId: 'T6', active: true, at: NOW + 6 },
  );
  step.taskEvents = [
    { at: NOW + 3, taskId: 'T2', kind: 'conflict', detail: 'same.txt' },
    { at: NOW + 1, taskId: 'T3', kind: 'merged', detail: 'abc1234' },
    { at: NOW + 2, taskId: 'T4', kind: 'merged_empty', detail: 'abc1235' },
    { at: NOW + 4, taskId: 'T2', kind: 'rework', detail: '' },
  ];
  step.attempts.push({ ...attempt('confirmed'), lane: 'T6', outcome: 'completed', startedAt: NOW + 5 });
  const rows = runHistory(run).filter((r: any) => r.kind !== 'artifact');
  const taskRowsText = rows.filter((r: any) => r.kind === 'task').map((r: any) => r.text);
  assert.deepEqual(rows.map((r: any) => r.kind), ['task', 'task', 'task', 'task', 'attempt', 'decision']);
  assert.match(rows[5].text, /작업 T6 진행/);
  const label = run.definition.nodes.find((n) => n.id === nodeId)!.label;
  assert.deepEqual(taskRowsText, [
    label + ' 작업 T3 합침 · abc1234', label + ' 작업 T4 합침(변경 없음)', label + ' 작업 T2 합치기 충돌: same.txt', label + ' 작업 T2 AI 재작업',
  ]);
  assert.match(rows[4].text, / · T6 · /);
});

test('the run history names each AI call by its task and kind, with the call number last', () => {
  const { run, nodeId } = parallelRun();
  const step: any = run.steps[nodeId];
  const base = { ...attempt('confirmed'), model: 'codex-m', effort: 'high' };
  step.attempts.push(
    { ...base, no: 1, id: 'c1', lane: 'T2', taskId: 'T2', role: 'implement', outcome: 'completed', startedAt: NOW + 1 },
    { ...base, no: 2, id: 'c2', lane: 'T2', taskId: 'T2', role: 'review', outcome: 'failed', error: 'bad json', startedAt: NOW + 2 },
    { ...base, no: 3, id: 'c3', role: 'fix', outcome: 'timedOut', termination: 'unconfirmed', startedAt: NOW + 3 },
    { ...base, no: 4, id: 'c4', taskId: 'T5', startedAt: NOW + 4, termination: 'running' },
    { ...base, no: 5, id: 'c5', outcome: 'interrupted', termination: 'abandoned', startedAt: NOW + 5 },
  );
  const label = run.definition.nodes.find((n) => n.id === nodeId)!.label;
  const rows = runHistory(run).filter((r: any) => r.kind === 'attempt');
  assert.deepEqual(rows.map((r: any) => r.text), [
    label + ' · T2 구현 · M high · 완료 (호출 1)',
    label + ' · T2 리뷰 · M high · 실패: bad json (호출 2)',
    label + ' · 수정 · M high · 시간 초과 · 종료 미확인 (호출 3)',
    label + ' · T5 · M high · 진행 중 (호출 4)',
    label + ' · M high · 중단됨 · 해제함 (호출 5)',
  ]);
});

test('a task call left unconfirmed does not block the step retry on the dashboard', () => {
  const { run, nodeId } = parallelRun();
  const step = paused(run, nodeId, { kind: 'recovery', reason: '허브가 재시작됨' }, { attempts: [{ ...attempt('unconfirmed'), lane: 'T1' }] });
  assert.equal(find(pauseActions(step, run), 'retry').blocked, null);
  step.attempts.push({ ...attempt('unconfirmed'), no: 2, id: 'a2' });
  assert.match(find(pauseActions(step, run), 'retry').blocked, new RegExp(nodeId + ' 호출 2\\)'));
});

test('a parallel implement step cannot be skipped on the dashboard', () => {
  const { run, nodeId } = parallelRun();
  const node: any = run.definition.nodes.find((n) => n.id === nodeId)!;
  node.implement = { ...node.implement, mode: 'parallel' };
  const step = paused(run, nodeId, { kind: 'failure', error: 'x' });
  assert.equal(find(pauseActions(step, run), 'skip').blocked, '동시에 구현 단계는 건너뛸 수 없음');
  assert.equal(find(pauseActions(step, run), 'retry').blocked, null);
});

test('an attempt in currentAttemptIds is not a leftover', () => {
  const at = (id: string) => ({ ...attempt('running', [{ kind: 'process', pid: 7, parentPid: 1, creationTime: null }]), id });
  const step = (over: object) => ({ nodeId: 'implement', status: 'running', attempts: [at('a1'), at('a2')], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [], ...over });
  assert.deepEqual(openAttempts(step({ currentAttemptIds: ['a1', 'a2'] })), []);
  assert.equal(openAttempts(step({ currentAttemptIds: ['a1'] })).length, 1);
  assert.deepEqual(openAttempts(step({ currentAttemptId: 'a1', attempts: [at('a1')] })), []);
  assert.equal(openAttempts(step({ currentAttemptId: 'a1' })).length, 1);
});

function rulingPause(): Extract<NonNullable<StepState['pause']>, { kind: 'conductor_ask' }> {
  return {
    kind: 'conductor_ask', visit: 7, summary: '세 지적을 검토함',
    findings: ['F1', 'F2', 'F3'].map((id) => ({ id, severity: 'minor', title: '지적 ' + id, detail: '<지적 원문>' })),
    rulings: [
      { id: 'F1', action: 'fix', reason: '재현됨' },
      { id: 'F2', action: 'keep', reason: '겹침', dupOf: 'F1' },
      { id: 'F3', action: 'ask', reason: '사람 판단 필요' },
    ],
  };
}

test('rulings are ready once each finding is to be fixed or kept', () => {
  const pause = rulingPause();
  assert.deepEqual([{}, { F3: 'ask' }, { F3: 'keep' }].map((picks) => rulingsReady(pause, picks)), [false, false, true]);
});

test('task rows show tier and who ran it with fallbacks, fix rounds and helpers', () => {
  const { run, nodeId } = parallelRun();
  const step = run.steps[nodeId];
  step.taskTiers = { T1: { tier: '하', by: 'rule' }, T2: { tier: '상', by: 'conductor' } };
  step.attempts = [
    { ...attempt('confirmed'), lane: 'T2', role: 'implement', model: 'claude-sonnet', fellBack: [{ ai: 'claude', model: 'claude-opus', effort: 'high', reason: '한도' }] },
    { ...attempt('confirmed'), lane: 'T2', no: 2, role: 'fix', model: 'gemini-sol-high', ai: 'gemini', round: 2 },
    { ...attempt('running'), lane: 'T2', no: 3, role: 'review', model: 'claude-haiku' },
  ];
  step.helperNotes = { T2: ['## Astra — 디자인안을기존화면에맞추기\n본문'] };
  step.asks = { T2: 2 };
  const rows = taskRows(run, nodeId);
  assert.deepEqual(rows.slice(0, 3).map((r: any) => r.tier), ['하', '상↑', '']);
  assert.deepEqual(rows[1].who, {
    main: 'Sol high',
    notes: ['Opus high 한도 초과로 넘김', '수정 2회차', '+ Astra 디자인안을기존화면에(A)', '묻기 2회(B)'],
  });
  assert.deepEqual(rows[0].who, { main: '', notes: [] });
});

test('the tasks of a sequential implementation follow what is done and where it stopped', () => {
  const { run, nodeId } = parallelRun();
  run.definition.nodes.find((n) => n.id === nodeId)!.implement = { mode: 'sequential' };
  const step = paused(run, nodeId, { ...rulingPause(), taskId: 'T2' }, { tasksDone: ['T1'] });
  step.attempts = [
    { ...attempt('confirmed'), taskId: 'T2', role: 'implement' },
    { ...attempt('confirmed'), taskId: 'T2', role: 'review', no: 2 },
    { ...attempt('running'), taskId: 'T3', role: 'implement', no: 3 },
  ];
  assert.deepEqual(taskRows(run, nodeId).slice(0, 4).map((r: any) => [r.status, r.attempts]), [['완료', 0], ['지휘자 질문', 2], ['진행', 1], ['대기', 0]]);
  step.pause = { kind: 'failure', visit: 8, error: 'boom' };
  assert.deepEqual(taskRows(run, nodeId).slice(0, 4).map((r: any) => r.status), ['완료', '실패', '진행', '대기']);
});

test('a run without a plan shows one whole task row', () => {
  const run = sddRun();
  const rows = taskRows(run, implementNodeId(run));
  assert.deepEqual(rows.map((r: any) => [r.id, r.title, r.status]), [['T1', '전체 작업', '대기']]);
});

test('a running conductor call is not shown as a leftover and does not block retry', () => {
  const run = sddRun();
  const nodeId = implementNodeId(run);
  const call = { ...attempt('running'), side: true, role: 'conductor' };
  const step = paused(run, nodeId, { kind: 'failure', error: 'boom' }, { attempts: [call] });
  assert.deepEqual(openAttempts(step), []);
  assert.equal(retryBlock(run, nodeId), null);
  assert.equal(find(pauseActions(step, run), 'retry').blocked, null);
  assert.deepEqual(ids(pauseActions(step, run)), ['retry', 'skip', 'abort']);
  call.termination = 'unconfirmed';
  assert.match(retryBlock(run, nodeId), /호출 1/);
  assert.equal(openAttempts(step)[0].kind, 'unconfirmed');
});

test('a running conductor call neither locks task retry nor offers release', () => {
  const { run, nodeId } = parallelRun();
  const step = paused(run, nodeId, { kind: 'failure', error: 'step failed' }, {
    tasks: { T2: { status: 'failed', failures: 1, conflictRounds: 0, keptBranches: [], pause: { kind: 'failure', visit: 4, error: 'boom' } } },
    attempts: [{ ...attempt('running'), side: true, role: 'conductor', lane: 'T2' }],
  });
  assert.deepEqual(taskPauseActions(run, step, 'T2').map((a: any) => [a.id, a.blocked]), [['retry', null], ['abort', null]]);
  assert.doesNotMatch(pauseActions(step, run).map((a: any) => a.label).join(' '), /종료 다시 확인|해제/);
  run.finishedAt = NOW;
  assert.deepEqual(ids(runActions(run)), ['cleanup']);
  assert.equal(find(runActions(run), 'cleanup').blocked, null);
});

test('conductor rows read the log in time order with how it was applied', () => {
  const run = sddRun();
  const nodeId = implementNodeId(run);
  const base = { nodeId, taskId: 'T2', by: 'Opus' };
  run.conductor = { log: [
    { ...base, at: NOW + 4, kind: 'ask', decision: '답함', reason: '기존 변수를 쓰세요', applied: 'auto' },
    { ...base, at: NOW + 2, kind: 'findings', decision: '고침 1 · 둠 1', reason: '<겹침>', findingIds: ['F1', 'F2'], applied: 'person' },
    { ...base, at: NOW + 3, kind: 'merge_conflict', decision: 'rework_task', reason: '재작업 실패', applied: 'failed' },
    { ...base, at: NOW, kind: 'brief', decision: '메모 더함', reason: '설계 보강', applied: 'auto' },
    { ...base, nodeId: 'final-review', at: NOW + 1, kind: 'failure', decision: 'tier_up:상', reason: '다른 담당 필요', applied: 'opinion' },
  ] };
  const rows = conductorRows(run);
  assert.deepEqual(rows.map((r: any) => r.at), [NOW, NOW + 1, NOW + 2, NOW + 3, NOW + 4]);
  assert.deepEqual(rows.map((r: any) => r.text), [
    'T2 브리프 보강: 메모 더함', 'T2 실패: 등급 올려 다시(상) (의견만)', 'T2 리뷰 지적 2건: 고침 1 · 둠 1 (사람)',
    'T2 합치기 충돌: AI 재작업 (실패)', 'T2 구현 AI 질문 → 지휘자가 답함',
  ]);
  assert.match(rows[2].detail, /<겹침>[\s\S]*F1, F2/);
  assert.equal(conductorRows(run, nodeId).length, 4);
});

test('loop_max actions lock next model at the end of the list', () => {
  const run = sddRun();
  const nodeId = implementNodeId(run);
  const node = run.definition.nodes.find((n) => n.id === nodeId)!;
  node.implement = { mode: 'loop', loop: { goal: { text: '통과' }, judge: [{ ai: 'claude' }] } };
  node.roles = [{ ai: 'codex' }, { ai: 'claude' }];
  const step = paused(run, nodeId, { kind: 'loop_max', rounds: 1, remaining: ['고칠 것'] }, {
    loop: { roleIndex: 0, budget: 1, remaining: ['고칠 것'], rounds: [{ no: 1, roleIndex: 1, outcome: 'not_yet' }] },
  });
  const actions = pauseActions(step, run);
  assert.deepEqual(actions.map((a: any) => [a.id, a.via, a.blocked]),
    [['loop_more', 'decision', null], ['loop_next_model', 'decision', '다음 모델이 없음'], ['abort', 'resolve', null]]);
  step.loop!.rounds[0].roleIndex = 0;
  assert.equal(find(pauseActions(step, run), 'loop_next_model').blocked, null);
});

test('tier_up decisions read with their tier', () => {
  assert.equal(actionName('tier_up:상'), '등급 올려 다시(상)');
  assert.equal(actionName('tier_up'), '등급 올려 다시');
  assert.equal(actionName('ask'), '사람에게');
  assert.equal(actionName('rule_findings'), '지적 판정');
  assert.equal(actionName('loop_next_model'), '다음 모델로');
});

test('run history lists fallbacks and conductor lines', () => {
  const run = sddRun();
  const nodeId = implementNodeId(run);
  run.steps[nodeId].attempts.push(
    { ...attempt('confirmed'), no: 2, startedAt: NOW, ai: 'gemini', model: 'gemini-sol-high', role: 'helper',
      fellBack: [{ ai: 'claude', model: 'claude-opus', effort: 'high', reason: '한도' }] },
    { ...attempt('confirmed'), no: 3, startedAt: NOW + 2, role: 'judge' },
    { ...attempt('confirmed'), no: 4, startedAt: NOW + 3, role: 'conductor' },
  );
  run.conductor = { log: [{ at: NOW + 1, nodeId, taskId: 'T1', kind: 'failure', decision: 'retry', reason: '일시 오류', by: 'Opus', applied: 'opinion' }] };
  const texts = runHistory(run).map((row: any) => row.text);
  assert.match(texts[0], / · 도움 · /);
  assert.equal(texts[1], '호출 2: Opus high 한도 초과 → Sol high');
  assert.equal(texts[2], '지휘자: T1 실패: 다시 시도 (의견만)');
  assert.match(texts[3], / · 판정 · /);
  assert.match(texts[4], / · 지휘 · /);
});

test('what blocks a routine names each switched-off AI once and keeps the other reasons', () => {
  const gptOff = 'Codex(GPT)가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)';
  const geminiOff = 'Gemini가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)';
  const claudeMissing = 'Claude 조합이 없음(config.json의 flow.combos)';
  const implement = '단계 "implement" roles(codex): ' + gptOff;
  const review = '단계 "review" roles(codex): ' + gptOff;
  const conductor = (reason: string) => 'Conductor (x). conductor.roles[0]: ' + reason;
  const other = '단계 "plan" roles(claude): 담당 AI·모델·effort가 없음';
  const preflight = [implement, review, other, '단계 "write" roles(claude): ' + claudeMissing];
  // Told in the preflight, a reason is left out of the others.
  const reasons = ['Node "implement" (codex). roles[0]: ' + gptOff, conductor(geminiOff), '허용 조합 없음', conductor(claudeMissing)];
  assert.deepEqual(runBlockedReasons({ reasons, preflight }), [conductor(geminiOff), '허용 조합 없음', implement, other, preflight[3]]);
  assert.deepEqual(runBlockedReasons({ reasons: [reasons[0]], preflight: [] }), [reasons[0]], 'each routine by itself');
});

test('the settings of a review name the result that it read', () => {
  const run = runOf([
    ['plan', 'write', '계획'], ['extra', 'write', '덧붙임'], ['check', 'review', '검토', { review: { target: 'artifact' } }],
  ], [['plan', 1], ['prior', 1]]);
  const shown = () => settingsRows(run.definition, run.definition.nodes[2], run).find(([key]: string[]) => key === '검토할 것')[1];
  run.current = 'check';
  assert.equal(shown(), '앞 단계 결과 (덧붙임)');
  run.steps.extra.status = 'skipped';
  run.steps.check.reviewRounds = { '': { head: 'artifact:plan-v1', scope: 'full', reviewers: [], results: [] } };
  assert.equal(shown(), '앞 단계 결과 (계획)');
  run.steps.check.reviewRounds[''].head = 'artifact:prior-v1';
  assert.equal(shown(), '앞 단계 결과 (이전 산출물)');
});

const limitWait = (over: Partial<LimitWait> = {}): LimitWait => ({
  kind: 'limit_wait', ai: 'codex', reason: 'gpt-6.2-sol xhigh: Codex 5시간 81% 사용', threshold: '5시간 사용 80% 이상이면 차단',
  resetsAt: Date.now() + 90 * MIN, blocked: [{ roles: [SOL], writes: false }], autoResume: true, ...over,
});

function limitRun(over: Partial<LimitWait> = {}, step: Partial<StepState> = {}, reviewers: RoleList[] = [[SOL]]) {
  const [roles, ...more] = reviewers;
  const run = runOf([
    ['draft', 'write', '작성'],
    ['check', 'review', '계획 검토', { roles, review: { target: 'artifact', more } }],
    ['ok', 'approve', '계획 승인'],
  ], [['draft', 1]]);
  paused(run, 'check', limitWait(over), { status: 'limit_wait', ...step });
  return run;
}

function overrideRun() {
  const run = limitRun();
  const step = run.steps.check;
  delete step.pause;
  step.status = 'done';
  run.status = 'done';
  step.overrides = [
    { roles: [SOL, NEON], use: OPUS, by: 'person', at: NOW },
    { roles: [NEON], ignoreLimit: true, by: 'person', at: NOW },
  ];
  step.attempts.push(
    { ...attempt('confirmed'), ...OPUS, no: 1, role: 'review', outcome: 'completed', insteadOf: SOL, startedAt: NOW },
    { ...attempt('confirmed'), ...NEON, no: 2, id: 'b', role: 'review', outcome: 'completed', ignoredLimit: true, startedAt: NOW + 1 },
  );
  return run;
}

test('the step settings and history say who worked instead of whom', () => {
  const run = overrideRun();
  const node = run.definition.nodes[1];
  const rows = settingsRows(run.definition, node, run);
  assert.deepEqual(rows.filter(([key]: string[]) => key.startsWith('한도')), [
    ['한도 때문에 바꿈', 'Sol xhigh 대신 Opus xhigh(사용자)'], ['한도 무시', 'Neon high(사용자)'],
  ]);
  assert.deepEqual(runHistory(run).filter((r: any) => r.kind === 'override').map((r: any) => r.text), [
    '호출 1: 한도 때문에 Sol xhigh 대신 Opus xhigh(사용자)', '호출 2: 한도 기준을 무시하고 부름(사용자)',
  ]);

  run.steps.check.overrides = [{ roles: [SOL], use: OPUS, ignoreLimit: true, by: 'person', at: NOW }];
  assert.deepEqual(settingsRows(run.definition, node, run).filter(([key]: string[]) => key.startsWith('한도')), [
    ['한도 때문에 바꿈', 'Sol xhigh 대신 Opus xhigh(사용자)'], ['한도 무시', 'Opus xhigh(사용자)'],
  ]);
  assert.ok(!settingsRows(run.definition, node).some(([key]: string[]) => key.startsWith('한도')));

  const write = { ...attempt('confirmed'), ...OPUS, lane: 'T1', role: 'implement' as const, insteadOf: SOL, ignoredLimit: true as const };
  const { run: tasks, nodeId } = parallelRun();
  tasks.steps[nodeId].attempts = [write, { ...write, no: 2, id: 'b', role: 'fix' as const }];
  assert.deepEqual(taskRows(tasks, nodeId)[0].who.notes, ['Sol xhigh 대신(사용자)', '한도 무시(사용자)']);
});

test('the history tells an automatic resume and a skip apart from a person', () => {
  const run = limitRun();
  const base = { nodeId: 'check', visit: 1, active: true };
  run.decisions.push(
    { ...base, action: 'use_model', detail: 'Sol xhigh → Opus xhigh', at: NOW + 1 },
    { ...base, action: 'ignore_limit', detail: 'Sol xhigh', taskId: 'T1', at: NOW + 2 },
    { ...base, action: 'auto_resume', by: 'auto', at: NOW + 3 },
    { ...base, action: 'skip', detail: '한도로 건너뜀(Codex 5시간 90% 사용)', at: NOW + 4 },
    { ...base, action: 'skip', detail: '실패해 자동으로 건너뜀(bad json)', by: 'auto', at: NOW + 5 },
    { ...base, action: 'recheck', at: NOW + 6 },
    { ...base, action: 'cancel', at: NOW + 7 },
  );
  assert.deepEqual(runHistory(run).filter((r: any) => r.kind === 'decision').map((r: any) => r.text), [
    '계획 검토 다른 모델로 진행: Sol xhigh → Opus xhigh',
    '계획 검토 작업 T1 한도 무시하고 진행: Sol xhigh',
    '계획 검토 초기화되어 자동으로 이음',
    '계획 검토 건너뜀: 한도로 건너뜀(Codex 5시간 90% 사용)',
    '계획 검토 건너뜀: 실패해 자동으로 건너뜀(bad json)',
    '계획 검토 다시 확인',
    '계획 검토 취소',
  ]);
});

test('the page refuses a skip for the same reason as the hub', () => {
  const engineRefusal = (FlowEngine.prototype as any).skipRefusal;
  const both = (run: FlowRun, nodeId: string, expected: string | null, pause: any = { kind: 'failure', error: 'x' }) => {
    const step = paused(run, nodeId, pause);
    assert.equal(engineRefusal.call(null, run, nodeId, step.pause), expected, 'engine at ' + nodeId);
    assert.equal(skipRefusal(run, step), expected, 'page at ' + nodeId);
  };
  const artifactReview: ShapedStep[] = [['draft', 'write', '작성'], ['check', 'review', '검토', { review: { target: 'artifact' } }]];
  both(runOf(artifactReview), 'draft', '건너뛰면 다음 검토 단계가 볼 산출물이 없어짐');
  both(runOf(artifactReview, [['prior', 1]]), 'draft', null);

  const diffReview: ShapedStep[] = [['first', 'implement', '구현'], ['draft', 'write', '작성'], ['build', 'implement', '구현 2'], ['check', 'review', '검토']];
  both(runOf(diffReview.slice(2)), 'build', '건너뛰면 다음 검토 단계 앞에 완료된 구현이 없어짐');
  const built = runOf(diffReview);
  built.steps.first.status = 'done';
  both(built, 'build', null);
  for (const left of [{ pendingCommit: 'flow: T1' }, { refused: true }]) {
    built.steps.build.attempts = [left as Attempt];
    both(built, 'build', '완료된 AI 작업의 커밋이 남아 있음');
  }

  const approval: ShapedStep[] = [
    ['design', 'write', '설계'], ['check', 'review', '검토', { review: { target: 'artifact' } }], ['draft', 'write', '작성'], ['ok', 'approve', '승인'],
  ];
  both(runOf(approval, [['check', 1]]), 'draft', '건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐');
  both(runOf(approval, [['design', 1], ['check', 1]]), 'draft', null);

  both(runOf(artifactReview, [['prior', 1]]), 'draft', '한도 대기는 건너뛸 수 없음', { kind: 'limit_wait' });
  both(runOf(artifactReview, [['draft', 1]]), 'check', null, { kind: 'limit_wait' });
  both(runOf([...artifactReview, ['ok', 'approve', '승인']]), 'check', '건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐', { kind: 'limit_wait' });
});

test('the result of an AI task is nothing to approve or to review, for the page as for the hub', () => {
  const engineRefusal = (FlowEngine.prototype as any).skipRefusal;
  const run = runOf([['tidy', 'job', '정리', { job: { push: false } }], ['draft', 'write', '작성'], ['ok', 'approve', '승인']], [['tidy', 1]]);
  const step = paused(run, 'draft', { kind: 'failure', error: 'x' });
  const expected = '건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐';
  assert.deepEqual([engineRefusal.call(null, run, 'draft', step.pause), skipRefusal(run, step)], [expected, expected]);
});

test('pause actions: each stop of an AI task offers what the hub takes', () => {
  const steps: ShapedStep[] = [
    ['build', 'implement', '구현'], ['test', 'job', '합치기·테스트', { job: { push: false } }], ['ok', 'approve', '반영 승인'], ['push', 'job', '반영', { job: { push: true } }],
  ];
  const offered = (why: string, shaped = steps, extra: Partial<StepState> = {}) => {
    const run = runOf(shaped);
    return pauseActions(paused(run, 'push', { kind: 'job', why }, extra), run).map(({ id, via, blocked }: any) => [id, via, blocked !== null]);
  };
  const [skip, abort] = [['skip', 'resolve', false], ['abort', 'resolve', false]];
  assert.deepEqual(offered('stopped'), [['job_answer', 'decision', false], ['job_retest', 'decision', false], skip, abort]);
  assert.deepEqual(offered('stopped', steps.filter(([id]) => id !== 'test')), [['job_answer', 'decision', false], skip, abort]);
  assert.deepEqual(offered('not_pushed'), [['recheck', 'resolve', false], ['retry', 'resolve', false], skip, abort]);
  assert.deepEqual(offered('pushed_early'), [['continue', 'decision', false], abort]);
  assert.deepEqual(offered('rewritten'), [['recheck', 'resolve', false], ['continue', 'decision', false], abort]);
  assert.deepEqual(offered('not_pushed', steps, { attempts: [attempt('unconfirmed')] }).map(([id, , blocked]: any) => [id, blocked]),
    [['recheck', true], ['retry', true], ['skip', true], ['abort', false]]);
});

test('step settings list each reviewer, what they read and where the work goes back', () => {
  const run = runOf([
    ['design', 'chat', '설계'],
    ['check', 'review', '설계 검토', { roles: [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }], review: { target: 'artifact', more: [[{ ai: 'claude' }, { ai: 'codex' }]] } }],
    ['build', 'implement', '구현'],
    ['final', 'review', '최종 검토', { review: { reworkTo: 'build', maxRework: 1 } }],
  ]);
  const rows = (id: string) => Object.fromEntries(settingsRows(run.definition, run.definition.nodes.find((n) => n.id === id)));
  assert.deepEqual(rows('check'), {
    종류: '검토', '검토자 1': 'Sol high', '검토자 2': 'Claude → Codex', '검토할 것': '앞 단계 결과 (설계)',
    '반려 시 되돌림': '없음(결과를 다음 단계로)', '실패 시': '멈추고 묻기', 지시문: '기본 지시문',
  });
  assert.deepEqual(rows('final'), {
    종류: '검토', 검토자: 'Claude', '검토할 것': '이 실행의 코드 변경 전체',
    '반려 시 되돌림': '구현', '최대 되돌림': '1회', '실패 시': '멈추고 묻기', 지시문: '기본 지시문',
  });
  const chat = run.definition.nodes[0];
  for (const [aiStarts, text] of [[undefined, '앞 단계의 결과가 있으면'], [true, '켜짐'], [false, '꺼짐']] as const) {
    chat.chat = aiStarts === undefined ? undefined : { aiStarts };
    assert.equal(rows('design')['AI가 먼저 시작'], text);
  }
  assert.equal(rows('build')['AI가 먼저 시작'], undefined);
});

test('models of an AI that is not limited come first, and a limited AI says so', () => {
  const row = (ai: string, model: string) => ({ ai, name: model, options: [{ model, effort: 'high', disabled: false, why: '' }] });
  const limitOf = (ai: string) => (ai === 'claude' ? { blocked: true, reason: 'Claude 5시간 85% 사용' } : { blocked: false, reason: '' });
  const groups = modelChoices([row('claude', 'opus'), row('codex', 'gpt-6.2-sol'), row('gemini', 'gemini-4-neon-high')], limitOf);
  assert.deepEqual(groups.map((g: any) => [g.ai, g.limited]), [['codex', false], ['gemini', false], ['claude', true]]);
  assert.match(groups[2].label, /한도 걸림\(5시간 85% 사용\)/);
  assert.deepEqual(groups.map((g: any) => g.label), ['Codex', 'Gemini', 'Claude · 한도 걸림(5시간 85% 사용)']);
  assert.deepEqual(groups[0].options, [{ role: { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, text: 'gpt-6.2-sol high', disabled: false, why: '' }]);

  const gemini = modelChoices([row('gemini', 'neon'), { ai: 'codex', name: '', options: [] }], () => ({ blocked: true, reason: 'Gemini 5시간 86% 사용 (그룹 한도)' }));
  assert.deepEqual(gemini.map((g: any) => g.label), ['Gemini · 한도 걸림(5시간 86% 사용)'], 'an AI without models has no group');
});

function parallelLimitRun(tasks: Record<string, Partial<LimitWait>>) {
  const { run, nodeId } = parallelRun();
  run.definition.nodes.find((n) => n.id === nodeId)!.implement = { mode: 'parallel' };
  run.current = nodeId;
  const step = run.steps[nodeId];
  step.status = 'limit_wait';
  step.tasks = Object.fromEntries(Object.entries(tasks).map(([id, over], i) => [id, {
    status: 'limit_wait', failures: 0, conflictRounds: 0, keptBranches: [], pause: { visit: 5 + i, ...limitWait(over) },
  }]));
  return { run, nodeId, step };
}

test('the page reads the waiting lists the way the hub does', () => {
  const both = (run: FlowRun, nodeId: string, wait: LimitWait, expected: unknown) => {
    assert.deepEqual(waitListsOfHub(run, nodeId, wait), expected, 'hub');
    assert.deepEqual(waitLists(run, nodeId, wait), expected, 'page');
  };
  const old = limitWait({ blocked: undefined });
  const review = (...reviewers: RoleList[]) => limitRun({}, {}, reviewers);
  const saved = [{ roles: [NEON], writes: false }, { roles: [SOL], writes: true }];
  both(review([SOL], [NEON]), 'check', limitWait({ blocked: saved }), saved);
  both(review([SOL, NEON]), 'check', old, [{ roles: [SOL, NEON], writes: false }]);
  both(review([SOL], [NEON]), 'check', old, null);
  both(review([SOL], [SOL]), 'check', old, [{ roles: [SOL], writes: false }]);
  both(runOf([['say', 'chat', '대화', { roles: undefined, ...SOL }]]), 'say', old, [{ roles: [SOL], writes: false }]);

  const implement = (setup: Record<string, unknown>) => runOf([['build', 'implement', '구현', { roles: [SOL], implement: setup }]]);
  const only = [{ roles: [SOL], writes: true }];
  both(implement({ mode: 'sequential' }), 'build', old, only);
  both(implement({ mode: 'parallel', taskReview: { reviewers: [[SOL]], fixRounds: [{ upTo: 2, by: 'same' }] } }), 'build', old, only);
  for (const more of [
    { tiers: { order: ['상'], rules: [], rest: '상', roles: { 상: [NEON] } } }, { fixAll: [NEON] }, { taskReview: { reviewers: [[NEON]] } },
    { taskReview: { reviewers: [[SOL]], recheck: [NEON] } }, { taskReview: { reviewers: [[SOL]], fixRounds: [{ upTo: 2, by: [NEON] }] } },
    { reviewEach: NEON }, { loop: { goal: { from: 'artifact' }, judge: [NEON] } },
  ]) both(implement({ mode: 'sequential', ...more }), 'build', old, null);
  both(implement({ mode: 'parallel', helpers: [{ when: [], roles: [NEON], task: '조사' }], askable: [{ name: 'a', roles: [NEON], about: '조사' }] }), 'build', old, only);

  both(runOf([['push', 'job', '반영', { roles: [OPUS], job: { push: true } }]]), 'push', old, [{ roles: [OPUS], writes: true }]);

  const { step } = parallelLimitRun({ T1: {} });
  for (const [pause, copied] of [[old, true], [limitWait(), false], [{ kind: 'failure', error: 'x' }, false], [undefined, false]] as const) {
    step.pause = pause && { visit: 1, ...pause };
    assert.equal(isCopiedForHub(step), copied);
    assert.equal(isCopiedWait(step), copied);
  }
});

const LIMIT_MODELS = {
  claude: { list: [{ name: 'Claude Opus', options: [{ model: 'opus', effort: 'high' }, { model: 'opus', effort: 'xhigh' }] }], readAt: NOW },
  codex: { list: [{ name: 'GPT-6.2-Sol', options: [{ model: 'gpt-6.2-sol', effort: 'xhigh' }] }], readAt: NOW },
  gemini: { list: [{ name: 'Gemini 4 Neon', options: [{ model: 'gemini-4-neon-high', effort: 'high' }] }], readAt: NOW },
};
const usage = (fiveHour: number, sevenDay?: number) => {
  const at = Date.now();
  return {
    fiveHour: { usedPercent: fiveHour, resetsAt: at + 90 * MIN }, ...(sevenDay !== undefined && { sevenDay: { usedPercent: sevenDay, resetsAt: at + 5_000 * MIN } }), updatedAt: at,
  };
};

const meta = (over: object = {}) => ({ models: LIMIT_MODELS, disabledAis: [], geminiWrite: null, ...over });

/** What the box of the limit that this step waits for shows */
function viewOf(run: FlowRun, nodeId: string, over: Record<string, unknown> = {}) {
  const step = run.steps[nodeId];
  return limitWaitView(run, step, step.pause, { meta: meta(), limits: null, writesAllowed: true, now: Date.now(), ...over });
}

test('a limit wait offers another model, going past the limit and skipping', () => {
  const view = viewOf(limitRun(), 'check', { limits: { claude: usage(20, 30), codex: usage(81, 40), gemini: usage(10, 20) } });
  assert.deepEqual(view.lists.map(({ label, groups }: any) => [label, groups.map((group: any) => group.label)]), [['', ['Claude', 'Gemini', 'Codex · 한도 걸림(5시간 81% 사용)']]]);
  assert.equal(view.ignore, 'Sol xhigh · Codex에 19% 남음. 바닥나면 다시 멈춤');
  assert.deepEqual(view.skip, { text: '검토하지 않은 채 계획 승인 단계로 넘어감', blocked: null });
  assert.equal(view.auto.on, true);

  const last = limitRun();
  last.definition.nodes.pop();
  last.definition.edges.pop();
  assert.equal(viewOf(last, 'check').skip.text, '검토하지 않은 채 끝남');
});

test('two waiting reviewers are named, with the model of now and the answers so far', () => {
  const blocked = [{ roles: [SOL, NEON], writes: false }, { roles: [NEON], writes: false }];
  const run = limitRun({ blocked }, {
    overrides: [{ roles: [NEON], use: { ...OPUS, effort: 'high' }, by: 'person', at: 1 }],
    reviewRounds: { '': { head: 'h', results: [null, { verdict: 'pass', findings: [], by: 'x' }, null] } } as any,
  }, [[SOL, NEON], [NEON], [OPUS]]);
  const view = viewOf(run, 'check', { limits: { claude: usage(20, 30), codex: usage(81, 40) } });
  assert.deepEqual(view.lists.map(({ label }: any) => label), ['Sol xhigh → Neon high', 'Neon high · 지금 Opus high']);
  assert.equal(view.ignore, 'Sol xhigh · Codex에 19% 남음, Opus high · Claude에 주간 70% 남음. 바닥나면 다시 멈춤');
  assert.match(view.skip.text, /계획 승인 단계로 넘어감\. 답한 1명의 의견은 남음/);
});

test('only a review can be skipped at a limit, and one that cannot says why', () => {
  const run = limitRun();
  paused(run, 'draft', limitWait(), { status: 'limit_wait' });
  assert.equal(viewOf(run, 'draft').skip, null);
  const alone = limitRun();
  alone.artifacts = [];
  assert.equal(viewOf(alone, 'check').skip.blocked, '건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐');
  assert.match(viewOf(limitRun({}, { attempts: [attempt('unconfirmed')] }), 'check').skip.blocked, /이전 AI 호출의 종료를 확인하지 못함\(check 호출 1\)/);
  const { run: tasks, step } = parallelLimitRun({ T1: {} });
  assert.equal(limitWaitView(tasks, step, step.tasks!.T1.pause, { taskId: 'T1', meta: meta(), limits: null, writesAllowed: true, now: NOW }).skip, null);
});

test('going on by itself tells the time, with the date on another day', () => {
  assert.equal(viewOf(limitRun({ resetsAt: null }), 'check').auto, null);
  const label = (resetsAt: number, now: number) => viewOf(limitRun({ resetsAt }), 'check', { now }).auto.text;
  const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).getTime();
  assert.equal(label(at(23, 18, 37), at(23, 9, 0)), '18:37에 초기화되면 자동으로 이어서 진행');
  assert.equal(label(at(24, 6, 5), at(23, 23, 50)), '12/24 06:05에 초기화되면 자동으로 이어서 진행');
});

test('the box tells the pause percentage of now when it is not the one that stopped the call', () => {
  const now = (over: Partial<LimitWait>, pauseAt: unknown, reviewers?: RoleList[], step?: Partial<StepState>) =>
    viewOf(limitRun(over, step, reviewers), 'check', { meta: meta({ pauseAt }) }).threshold;
  const same = { claude: 80, codex: 80, gemini: 85 };
  assert.equal(now({}, same), '');
  assert.equal(now({}, { ...same, codex: 100 }), '지금 기준: Codex 5시간 사용 100% 이상');
  assert.equal(now({}, { ...same, codex: 8 }), '지금 기준: Codex 5시간 사용 8% 이상');
  assert.equal(now({}, { ...same, claude: 50 }), '', 'an AI that did not stop');
  assert.equal(now({}, undefined), '', 'not read yet');

  const both = { threshold: '5시간 사용 80% 이상이면 차단 / 5시간 사용 85% 이상이면 차단', blocked: [{ roles: [SOL], writes: false }, { roles: [NEON], writes: false }] };
  assert.equal(now(both, same, [[SOL], [NEON]]), '');
  assert.equal(now(both, { ...same, codex: 85, gemini: 100 }, [[SOL], [NEON]]), '지금 기준: Codex 5시간 사용 85% 이상 / Gemini 5시간 사용 100% 이상');
  const once = { ...both, threshold: '5시간 사용 80% 이상이면 차단' };
  const atOnce = { claude: 80, codex: 80, gemini: 80 };
  assert.equal(now(once, atOnce, [[SOL], [NEON]]), '', 'the same percentage is written once');
  assert.equal(now(once, { ...atOnce, gemini: 90 }, [[SOL], [NEON]]), '지금 기준: Gemini 5시간 사용 90% 이상');

  // The stop names the percentage of the first model alone, so nothing tells whether the one of the others changed.
  assert.equal(now({ blocked: [{ roles: [SOL, NEON], writes: false }] }, same, [[SOL, NEON]]), '');
  assert.equal(now({ threshold: '주간 사용 100%이면 차단' }, { ...same, codex: 90 }), '', 'stopped by the week');
  const picked = { overrides: [{ roles: [SOL], use: NEON, by: 'person' as const, at: 1 }] };
  assert.equal(now({ threshold: '5시간 사용 85% 이상이면 차단' }, { ...same, codex: 100 }, [[SOL]], picked), '');
  assert.equal(now({ threshold: '5시간 사용 85% 이상이면 차단' }, { ...same, gemini: 95 }, [[SOL]], picked), '지금 기준: Gemini 5시간 사용 95% 이상');
});

test('an automatic check that turned itself off says why', () => {
  const why = '3번 다시 확인했지만 계속 막혀 자동으로 잇기를 껐습니다';
  const step = (limitAuto?: StepState['limitAuto']) => viewOf(limitRun({ autoResume: !limitAuto?.off }, { limitAuto }), 'check').auto.why;
  assert.equal(step({ checks: 3, lastAt: 1, off: true }), why);
  for (const limitAuto of [undefined, { checks: 2, lastAt: 1 }, { checks: 0, off: true as const }, { checks: 2, lastAt: 1, off: true as const }]) {
    assert.equal(step(limitAuto), '', JSON.stringify(limitAuto));
  }

  const { run, step: build } = parallelLimitRun({ T1: { autoResume: false }, T2: { autoResume: false } });
  build.limitAuto = { checks: 3, lastAt: 1, off: true };
  build.tasks!.T1.limitAuto = { checks: 3, lastAt: 1, off: true };
  build.tasks!.T2.limitAuto = { checks: 0, off: true };
  const whyOf = (taskId: string) => limitWaitView(run, build, build.tasks![taskId].pause, { taskId, meta: meta(), limits: null, writesAllowed: true, now: NOW }).auto.why;
  assert.deepEqual([whyOf('T1'), whyOf('T2')], [why, '']);
});

test('a wait saved by an older version offers no lists where there were several', () => {
  const old = viewOf(limitRun({ blocked: undefined, autoResume: undefined }, {}, [[SOL], [NEON]]), 'check');
  assert.deepEqual([old.lists, old.ignore, old.auto.on], [null, null, false]);
  assert.notEqual(old.skip, null);
  const one = viewOf(limitRun({ blocked: undefined }), 'check');
  assert.deepEqual([one.lists.length, one.ignore !== null], [1, true], 'a step with one list needs no saved lists');
});

test('going past the limit names the called model and the smaller remainder', () => {
  const text = (limits: unknown, overrides?: RoleOverride[]) => viewOf(limitRun({}, { overrides }), 'check', { limits }).ignore;
  assert.equal(text({ codex: usage(81, 40) }), 'Sol xhigh · Codex에 19% 남음. 바닥나면 다시 멈춤');
  assert.equal(text({ codex: usage(81, 97) }), 'Sol xhigh · Codex에 주간 3% 남음. 바닥나면 다시 멈춤');
  assert.equal(text({ codex: usage(81) }), 'Sol xhigh · Codex에 19% 남음. 바닥나면 다시 멈춤');
  assert.equal(text({ codex: null }), 'Sol xhigh · 남은 양을 알 수 없음. 바닥나면 다시 멈춤');
  assert.equal(text({ codex: { updatedAt: NOW } }), 'Sol xhigh · 남은 양을 알 수 없음. 바닥나면 다시 멈춤');
  assert.equal(text({ claude: usage(90, 10), codex: usage(81, 40) }, [{ roles: [SOL], use: OPUS, by: 'person', at: 1 }]), 'Opus xhigh · Claude에 10% 남음. 바닥나면 다시 멈춤');
  const run = limitRun({ blocked: [{ roles: [SOL], writes: false }, { roles: [SOL, NEON], writes: false }] });
  assert.equal(viewOf(run, 'check', { limits: { codex: usage(81) } }).ignore, 'Sol xhigh · Codex에 19% 남음. 바닥나면 다시 멈춤', 'the same model is named once');
});

test('a model that may not write cannot be picked and says why', () => {
  const build = (writes: boolean, roles: RoleList = [SOL]) => {
    const run = runOf([['build', 'implement', '구현', { roles: [OPUS, SOL], implement: { mode: 'sequential', taskReview: { reviewers: [[NEON]] } } }]]);
    paused(run, 'build', limitWait({ blocked: [{ roles, writes }] }), { status: 'limit_wait' });
    return run;
  };
  const usable = (run: FlowRun, over: Record<string, unknown> = {}) => {
    const [list] = viewOf(run, 'build', over).lists;
    return { ais: list.groups.filter((g: any) => g.options.some((o: any) => !o.disabled)).map((g: any) => g.ai), whys: list.whys };
  };
  const noGemini = { ais: ['claude', 'codex'], whys: ['Gemini 구현 쓰기를 실측으로 확인하지 못함'] };
  assert.deepEqual(usable(build(true)), noGemini);
  assert.deepEqual(usable(build(false)), noGemini, 'the rest of a writing list also answers its writing calls');
  assert.deepEqual(usable(build(false, [NEON])), { ais: ['claude', 'codex', 'gemini'], whys: [] });
  assert.deepEqual(usable(build(true), { meta: meta({ geminiWrite: '1.0' }) }), { ais: ['claude', 'codex', 'gemini'], whys: [] });
  assert.deepEqual(usable(build(true), { writesAllowed: false }), { ais: [], whys: ['구현 전체 권한이 꺼져 있음'] });
  const picked = (role: object) => viewOf(build(true), 'build', { picks: [JSON.stringify(role)] }).lists[0].value;
  assert.deepEqual([picked(NEON), picked(OPUS)], ['', JSON.stringify(OPUS)], 'a pick that is no longer allowed is dropped');
});

test('only Claude can take over an AI task, and any model the review inside it', () => {
  const usable = (roles: RoleList, writes: boolean, over: object = { allowAiWork: true }) => {
    const run = runOf([['push', 'job', '반영', { roles: [OPUS, { ...OPUS, effort: 'high' }], job: { push: false } }]]);
    paused(run, 'push', limitWait({ blocked: [{ roles, writes }] }), { status: 'limit_wait' });
    const [list] = viewOf(run, 'push', { meta: meta(over), writesAllowed: false }).lists;
    return { ais: list.groups.filter((g: any) => g.options.some((o: any) => !o.disabled)).map((g: any) => g.ai), whys: list.whys };
  };
  const own = [OPUS, { ...OPUS, effort: 'high' }];
  assert.deepEqual(usable(own, true), { ais: ['claude'], whys: ['AI 작업은 Claude만 맡을 수 있습니다'] });
  assert.deepEqual(usable(own, true, {}), { ais: [], whys: ['AI 작업 허용이 꺼져 있음'] });
  assert.deepEqual(usable([SOL], false), { ais: ['claude', 'codex', 'gemini'], whys: [] });
  assert.deepEqual(usable(own.slice(1), false).ais, ['claude', 'codex', 'gemini'], 'the rest of its list is only the one of a review');
});

test('changes outside the tasks offer a commit, another look and a stop, and no commit where the repository is not right', () => {
  const stray = (blocked?: string) => ({
    kind: 'stray_changes', running: [], repos: [{ repoId: 'be', worktree: 'w' }, { repoId: 'fe', worktree: 'w', ...(blocked && { blocked }) }],
  });
  const sent = (actions: any[]) => actions.map((a) => [a.id, a.label, a.via, a.blocked]);
  const expected = (blocked: string | null) => [
    ['commit_changes', '커밋하고 계속', 'decision', blocked], ['recheck', '다시 확인', 'resolve', null], ['abort', '중단', 'resolve', null],
  ];
  const { run, nodeId } = parallelRun();
  for (const [reason, blocked] of [[undefined, null], ['x', 'fe 저장소를 먼저 바로잡아야 함']] as const) {
    assert.deepEqual(sent(pauseActions(paused(run, nodeId, stray(reason)), run)), expected(blocked));
    const step: any = run.steps[nodeId];
    step.tasks = { T1: { status: 'awaiting', pause: { ...stray(reason), visit: 7 } } };
    const actions = taskPauseActions(run, step, 'T1');
    assert.deepEqual(sent(actions), expected(blocked));
    assert.deepEqual(actions.map((a: any) => [a.taskId, a.visit])[0], ['T1', 7]);
  }
});

test('between two tasks the step has stopped, not the next task, and an answer not carried out cannot be skipped', () => {
  const { run, nodeId } = parallelRun();
  const step: any = paused(run, nodeId, { kind: 'stray_changes', running: [], foundBy: 'T1', repos: [] });
  step.tasksDone = ['T1'];
  assert.deepEqual(taskRows(run, nodeId).slice(0, 2).map((r: any) => r.status), ['완료', '대기']);
  assert.equal(stepStatusText(step), '작업 밖의 변경 확인');
  step.strayAnswers = [{ repoId: 'be', running: [] }];
  step.pause = { visit: 4, kind: 'failure', error: 'x' };
  assert.equal(find(pauseActions(step, run), 'skip').blocked, '확인한 변경의 처리가 남아 있음');
});

const HASH = (letter: string) => letter.repeat(40);

/** Ended, over the repositories api, web and app */
function reposRun(over: Partial<FlowRun> = {}): FlowRun {
  const repo = (repoId: string) => ({ repoId, repoKey: repoId, repoPath: repoId, state: 'ready' as const, worktree: `C:/wt/run1/${repoId}`, branch: 'flow/run1', baseCommit: HASH('0'), confirmedHead: HASH('0') });
  return sddRun({ repoId: 'api', repos: ['api', 'web', 'app'].map(repo), status: 'done', finishedAt: NOW, ...over });
}

test('the page names the repositories of a run the way the hub does', () => {
  const cards: RepoNames[] = [
    { repoId: 'api' }, { repoId: 'api', repoIds: ['api'], repoGroupName: 'All' }, { repoId: 'api', repoIds: ['api', 'web', 'app'] },
    { repoId: 'api', repoIds: ['api', 'web'], repoGroupName: 'All' },
  ];
  for (const language of ['ko', 'en'] as const) {
    setLanguageSetting(language);
    assert.deepEqual(cards.map(model.repoLabel), cards.map((card) => labelForHub(language, card)));
  }
  assert.deepEqual(cards.map(model.reposTitle), ['', '', 'api, web, app', 'api, web']);
});

test('a run over several repositories has something to clean up until the folder around them is gone', () => {
  const cleaned = reposRun().repos!.map((repo) => ({ ...repo, state: 'cleaned' as const, worktree: undefined, branch: undefined }));
  const runs = [
    reposRun(), reposRun({ repos: [cleaned[0], ...reposRun().repos!.slice(1)] }), reposRun({ repos: cleaned }),
    reposRun({ repos: cleaned, worktree: undefined }), reposRun({ repos: cleaned, worktree: undefined, branch: undefined }), sddRun(),
  ];
  assert.deepEqual(runs.map(model.hasLeftovers), runs.map(isLeftForHub));
  assert.deepEqual(runs.map(model.onlyRootLeft), runs.map(onlyRootForHub));
  assert.deepEqual(runs.slice(0, 5).map((run) => ids(runActions(run))), [['cleanup'], ['cleanup'], ['cleanup'], ['cleanup'], []]);
});

test('the state of a repository counts its recorded commits once and tells of changes that are in no call', () => {
  const run = reposRun();
  const [api, web, app] = run.repos!;
  run.steps.implement.attempts = [
    { ...attempt('confirmed'), repoId: 'api', checkpoint: { commits: [HASH('a'), HASH('b')], artifactIds: [] } },
    { ...attempt('confirmed'), repoWork: { api: { headBefore: HASH('b'), status: 'committed', commits: [HASH('b'), HASH('c')] }, web: { headBefore: HASH('0'), status: 'unchanged', commits: [] } } },
  ];
  web.confirmedHead = HASH('d');
  const states = () => run.repos!.map((repo) => model.repoStateText(run, repo));
  assert.deepEqual(states(), ['커밋 3개', '변경 있음', '변경 없음']);
  const { attempts } = run.steps.implement;
  assert.equal(new Set(attempts.flatMap((a) => commitsIn(run, a, 'api'))).size, 3, 'as the hub reads them');
  Object.assign(api, { state: 'cleaned' });
  Object.assign(app, { state: 'planned' });
  assert.deepEqual(states(), ['정리됨', '변경 있음', '만들다 멈춤']);
  Object.assign(run, { status: 'running', finishedAt: undefined, worktree: undefined });
  assert.equal(states()[2], '만드는 중');
});

test('the tasks of a run over several repositories name theirs, and one task over all of them is not done side by side', () => {
  const { run, nodeId } = parallelRun();
  run.definition.nodes.find(({ id }) => id === nodeId)!.implement = { mode: 'parallel' };
  assert.deepEqual(taskRows(run, nodeId).map((r: any) => r.repoId).filter(Boolean), []);
  run.repos = reposRun().repos;
  const tasks = run.artifacts[0].tasks!;
  tasks.forEach((task, at) => { task.repoId = ['api', 'web'][at % 2]; });
  run.steps[nodeId].tasks = { T1: { status: 'merged', failures: 0, conflictRounds: 0, keptBranches: [] } } as any;
  assert.deepEqual(taskRows(run, nodeId).slice(0, 3).map((r: any) => [r.repoId, r.status]), [['api', '합침'], ['web', '대기'], ['api', '대기']]);

  run.artifacts = [];
  delete run.steps[nodeId].tasks;
  const row = () => { const [{ status, repoId }] = taskRows(run, nodeId); return [status, repoId]; };
  run.steps[nodeId].attempts = [{ ...attempt('running'), taskId: 'T1', role: 'implement' }];
  assert.deepEqual(row(), ['진행', undefined]);
  run.steps[nodeId].tasksDone = ['T1'];
  assert.deepEqual(row(), ['완료', undefined]);
});
