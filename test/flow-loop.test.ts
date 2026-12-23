// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest, AgentResult } from '../src/flow/agents.js';
import { JUDGE_SCHEMA, goalSection } from '../src/flow/loop.js';
import { BRIEF_HEAD } from '../src/flow/steps.js';
import type { Attempt, FlowDefinition, FlowRun, LoopSetup, LoopState, RoleList, StepNode } from '../src/flow/types.js';
import {
  emptyStep, linearDef, rejectsWith, roleOf, setup, ticketOf, type Fixture, type SetupOptions,
} from './helpers/flow-engine-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const GEMINI_M = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;
const BUSY = { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 0 };
const REJECT = { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '고칠 것', detail: '이 부분을 고쳐라', file: null }] } };
const REFUSAL = '단계 "loop": 반복의 확인 명령 check를 쓸 수 없음(허용 목록에 없거나 worktree 명령이 아니거나 사람 확인이 필요함)';

// Passes once the round's implementation left done.txt in the worktree; the marker shows whether it ran at all.
const CHECK = {
  id: 'check', label: '완료 파일 확인', cwd: 'worktree', needsApprove: false, timeoutMs: 30_000,
  run: [process.execPath, '-e', "const fs = require('fs'); fs.writeFileSync('ran.txt', 'x'); if (!fs.existsSync('done.txt')) { console.log('missing done.txt'); process.exit(3); } console.log('found');"],
};

type NodeSpec = Partial<StepNode> & { id: string; kind: StepNode['kind'] };

const judged = (achieved: boolean, remaining: string[] = []): Partial<AgentResult> =>
  ({ structured: { achieved, remaining }, text: JSON.stringify({ achieved, remaining }) });
const nextAnswer = (decision: string): Partial<AgentResult> => ({ text: JSON.stringify({ decision, reason: '다음 수의 이유' }) });
const isNext = (req: AgentRequest) => roleOf(req) === 'conductor' && req.brief.includes('# 물음: 다음 수');
const callsOf = (fx: Fixture, role: string) => fx.agent.calls.filter((req) => roleOf(req) === role);
const writeDone = (req: AgentRequest) => fs.writeFileSync(path.join(req.cwd, 'done.txt'), 'ok');

function loopNode(loop: Partial<LoopSetup> = {}, roles: RoleList = [{ ...CLAUDE_M }], over: Partial<StepNode> = {}): NodeSpec {
  return {
    id: 'loop', kind: 'implement', roles, ...over,
    implement: { mode: 'loop', loop: { goal: { from: 'artifact' }, command: 'check', judge: [{ ...CODEX_M }], maxRounds: 5, ...loop }, ...over.implement },
  };
}

// chat → implement(loop) → report, the shape most tests use.
function chatLoopDef(id: string, loop: Partial<LoopSetup> = {}, roles?: RoleList): FlowDefinition {
  return linearDef(id, [{ id: 'chat', kind: 'chat', roles: [{ ...CLAUDE_M }] }, loopNode(loop, roles), { id: 'report', kind: 'report' }]);
}

function textLoopDef(id: string, loop: Partial<LoopSetup> = {}, roles?: RoleList, over?: Partial<StepNode>): FlowDefinition {
  return linearDef(id, [loopNode({ goal: { text: '버튼을 파랗게' }, ...loop }, roles, over), { id: 'report', kind: 'report' }]);
}

function loopFixture(t: TestContext, defs: FlowDefinition[], opts: SetupOptions = {}): Fixture {
  const fx = setup(t, { defs, ...opts });
  fx.setPolicy({ commands: [CHECK] });
  return fx;
}

async function startChatLoop(fx: Fixture, def: FlowDefinition): Promise<string> {
  const { id } = await fx.start({ defId: def.id });
  await fx.confirmChat(id);
  return id;
}

const progressFile = (fx: Fixture, runId: string) => path.join(fx.runDir, runId, 'loop-loop.md');
const progressOf = (fx: Fixture, runId: string) => fs.readFileSync(progressFile(fx, runId), 'utf8');
const roundHeads = (text: string) => text.match(/^## 바퀴 \d+$/gm) ?? [];

test('goalSection takes the 성공 목표 section up to the next heading of its level or higher, outside code fences', () => {
  const doc = [
    '# 설계',
    '~~~',
    '## 성공 목표',
    '울타리 안',
    '~~~',
    '## 성공 목표 ##',
    '목표 A',
    '#### 세부',
    '세부 B',
    '\x60\x60\x60md',
    '## 코드 속 제목',
    '\x60\x60\x60',
    '## 다른 절',
    '다른 C',
  ].join('\n');
  assert.equal(goalSection(doc), '목표 A\n#### 세부\n세부 B\n\x60\x60\x60md\n## 코드 속 제목\n\x60\x60\x60');
  assert.equal(goalSection('### 성공 목표\n목표\n### 다음\n다음'), '목표');
  assert.equal(goalSection('### 성공 목표\n목표\n# 위\n위'), '목표');
  assert.equal(goalSection('# 성공 목표\n끝까지\n## 아래\n아래'), '끝까지\n## 아래\n아래');
  assert.equal(goalSection('# 설계\n목표 절이 없음'), null);
  assert.equal(goalSection('## 성공 목표\n  \n\u200B\n## 다음\n내용'), null);
  assert.equal(goalSection('## 성공 목표들\n비슷한 제목'), null);
});

test('a loop runs rounds until the command and the judge both pass', async (t) => {
  const def = chatLoopDef('loop-basic');
  const fx = loopFixture(t, [def]);
  let judges = 0;
  fx.agent.script = (req, role) => {
    if (role === 'loop') writeDone(req);
    if (role === 'judge') return ++judges === 1 ? judged(false, ['b']) : judged(true);
  };
  const id = await startChatLoop(fx, def);
  const run = await fx.until(id, (r) => r.status === 'done');

  const rounds = callsOf(fx, 'loop');
  assert.equal(rounds.length, 2);
  for (const req of rounds) {
    assert.ok(req.brief.startsWith(BRIEF_HEAD.loop + '\n\n# 성공 목표\n# 설계\n대화 요약\n\n# 진행 기록\n'), req.brief);
    assert.equal(req.threadRef, undefined);
    assert.equal(req.writes, true);
    assert.equal(req.cwd, run.worktree);
    assert.ok(req.readDirs.includes(path.join(fx.runDir, id)), JSON.stringify(req.readDirs));
    assert.ok(!req.readDirs.includes(fx.runDir), JSON.stringify(req.readDirs));
  }
  assert.match(rounds[0].brief, /# 진행 기록\n\(첫 바퀴\)\n\n# 작업 지시\n할 일/);
  assert.doesNotMatch(rounds[0].brief, /# 남은 것/);
  assert.match(rounds[1].brief, /# 진행 기록\n## 바퀴 1\n/);
  assert.match(rounds[1].brief, /# 남은 것\n- b\n\n# 작업 지시/);

  const judgeCalls = callsOf(fx, 'judge');
  assert.deepEqual(judgeCalls.map((req) => [req.ai, req.model, req.writes, req.cwd]), [
    ['codex', 'codex-m', false, run.worktree], ['codex', 'codex-m', false, run.worktree],
  ]);
  for (const req of judgeCalls) {
    assert.deepEqual(req.outputSchema, JUDGE_SCHEMA);
    assert.ok(req.readDirs.includes(path.join(fx.runDir, id)));
    assert.match(req.brief, /# 성공 목표\n# 설계\n대화 요약/);
    assert.match(req.brief, /# 확인 명령 결과\n완료 파일 확인: 통과/);
    assert.match(req.brief, /# 변경 요약/);
  }

  const loop = run.steps.loop.loop!;
  assert.deepEqual(loop.rounds.map((r) => [r.no, r.roleIndex, r.commit, r.check?.ok, r.judge?.achieved, r.outcome, r.logged]), [
    [1, 0, 'c1', true, false, 'not_yet', true],
    [2, 0, 'c2', true, true, 'achieved', true],
  ]);
  assert.equal(loop.done, true);
  assert.deepEqual(fx.wt.commits.map((c) => c.subject), ['flow: loop round 1', 'flow: loop round 2']);
  assert.deepEqual(run.steps.loop.attempts.map((a) => [a.role, a.round, a.outcome]), [
    ['implement', 1, 'completed'], ['judge', 1, 'completed'], ['implement', 2, 'completed'], ['judge', 2, 'completed'],
  ]);

  const progress = progressOf(fx, id);
  assert.deepEqual(roundHeads(progress), ['## 바퀴 1', '## 바퀴 2']);
  assert.match(progress, /## 바퀴 1\n- 커밋: c1\n- 확인 명령: 통과\n- 판정: 남음\n- 남은 것:\n  - b\n/);
  assert.match(progress, /## 바퀴 2\n- 커밋: c2\n- 확인 명령: 통과\n- 판정: 달성\n- 남은 것: 없음\n/);

  const summary = run.artifacts.find((a) => a.nodeId === 'loop')!;
  const text = fx.readDoc(summary.file);
  assert.match(text, /^- 바퀴 1: c1 · 확인 통과 · 판정 남음$/m);
  assert.match(text, /^- 바퀴 2: c2 · 확인 통과 · 판정 달성$/m);
});

test('a direct-text loop runs without a plan', async (t) => {
  const def = textLoopDef('loop-text', { command: undefined });
  const fx = setup(t, { defs: [def] });
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['loop', 'judge']);
  assert.match(callsOf(fx, 'loop')[0].brief, /^# 성공 목표\n버튼을 파랗게$/m);
  assert.doesNotMatch(callsOf(fx, 'judge')[0].brief, /# 확인 명령 결과/);
  assert.equal(run.steps.loop.loop!.rounds[0].check, undefined);
  assert.match(progressOf(fx, id), /- 확인 명령: 없음\n- 판정: 달성\n/);
});

test('a loop whose artifact goal has no artifact fails before any round', async (t) => {
  const def = linearDef('loop-no-goal', [loopNode(), { id: 'report', kind: 'report' }]);
  const fx = loopFixture(t, [def]);
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && !pause.permission);
  assert.equal(pause.error, '반복의 성공 목표가 없음');
  assert.deepEqual(fx.agent.calls, []);
  assert.equal(fx.get(id).steps.loop.loop?.rounds.length ?? 0, 0);
});

test('a check command removed from the config stops the round on permissions', async (t) => {
  const def = chatLoopDef('loop-removed');
  const fx = loopFixture(t, [def]);
  fx.agent.script = (req, role) => {
    if (role !== 'loop') return;
    writeDone(req);
    fx.setPolicy({});
  };
  const id = await startChatLoop(fx, def);
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission === true, JSON.stringify(pause));
  assert.equal(pause.error, REFUSAL);
  const run = fx.get(id);
  assert.equal(fs.existsSync(path.join(run.worktree!, 'ran.txt')), false);
  assert.deepEqual(run.steps.loop.loop!.rounds, [{ no: 1, roleIndex: 0, commit: 'c1' }]);
  assert.deepEqual(fx.agent.roles(), ['summary', 'loop']);

  fx.setPolicy({ commands: [CHECK] });
  await fx.engine.resolve(id, 'loop', 'retry');
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['summary', 'loop', 'judge']);
  assert.equal(done.steps.loop.loop!.rounds[0].check?.ok, true);
});

test('an unreadable judge answer fails the round', async (t) => {
  const def = textLoopDef('loop-bad-judge', { command: undefined });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (_req, role) => (role === 'judge' ? { text: '달성한 것 같다', structured: null } : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure');
  assert.equal(pause.error, '판정 응답이 {achieved, remaining} 형식이 아님');
  const run = fx.get(id);
  const judge = run.steps.loop.attempts.find((a) => a.role === 'judge')!;
  assert.deepEqual([judge.outcome, judge.error], ['failed', '판정 응답이 {achieved, remaining} 형식이 아님']);
  assert.equal(run.steps.loop.loop!.rounds[0].outcome, undefined);
});

test('a judge without an answer after a refused tool names the tool', async (t) => {
  const def = textLoopDef('loop-refused-judge', { command: undefined });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (_req, role) => (role === 'judge' ? { text: null, structured: null, denied: [{ tool: 'run_command', detail: 'x' }] } : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure');
  assert.equal(pause.error, '거부된 도구를 쓰려 함: run_command (판정 응답이 {achieved, remaining} 형식이 아님)');
});

test('the goal comes from the 성공 목표 section of the earlier artifact', async (t) => {
  const def = linearDef('loop-section', [{ id: 'design', kind: 'write', roles: [{ ...CODEX_M }] }, loopNode({ command: undefined }), { id: 'report', kind: 'report' }]);
  const fx = setup(t, { defs: [def] });
  const doc = ['# 설계', '배경', '## 성공 목표', '목표 A', '### 세부', '세부 B', '## 다른 절', '다른 C'].join('\n');
  fx.agent.script = (_req, role) => (role === 'write' ? { text: doc } : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status === 'done');
  const goal = '# 성공 목표\n목표 A\n### 세부\n세부 B\n\n';
  assert.ok(callsOf(fx, 'loop')[0].brief.startsWith(BRIEF_HEAD.loop + '\n\n' + goal + '# 진행 기록'), callsOf(fx, 'loop')[0].brief);
  assert.ok(callsOf(fx, 'judge')[0].brief.includes(goal), callsOf(fx, 'judge')[0].brief);
});

test('a failing check feeds its output tail into the next round', async (t) => {
  const def = chatLoopDef('loop-tail');
  const fx = loopFixture(t, [def]);
  let rounds = 0;
  fx.agent.script = (req, role) => {
    if (role === 'loop' && ++rounds === 2) writeDone(req);
    if (role === 'judge') return judged(true);
  };
  const id = await startChatLoop(fx, def);
  const run = await fx.until(id, (r) => r.status === 'done');
  const [first, second] = callsOf(fx, 'loop');
  assert.doesNotMatch(first.brief, /# 남은 것/);
  assert.match(second.brief, /# 남은 것\n- 확인 명령 실패\(코드 3\): missing done\.txt/);
  assert.match(callsOf(fx, 'judge')[0].brief, /# 확인 명령 결과\n완료 파일 확인: 실패\(코드 3\)\n[^]*missing done\.txt/);
  const [one, two] = run.steps.loop.loop!.rounds;
  assert.deepEqual([one.check?.ok, one.check?.code, one.judge?.achieved, one.outcome], [false, 3, true, 'not_yet']);
  assert.equal(two.outcome, 'achieved');
  assert.match(progressOf(fx, id), /## 바퀴 1\n- 커밋: c1\n- 확인 명령: 실패\(코드 3\)\n- 판정: 남음\n- 남은 것:\n  - 확인 명령 실패\(코드 3\): missing done\.txt/);
});

test('loop_max pauses after maxRounds and loop_more gives more rounds', async (t) => {
  const def = textLoopDef('loop-more', { command: undefined, maxRounds: 2 });
  const fx = setup(t, { defs: [def] });
  let judges = 0;
  fx.agent.script = (_req, role) => (role === 'judge' ? (++judges < 3 ? judged(false, ['x' + judges]) : judged(true)) : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'loop_max');
  const pause = fx.pause(id);
  assert.deepEqual({ ...pause, visit: 0 }, { kind: 'loop_max', rounds: 2, remaining: ['x2'], visit: 0 });
  assert.equal(fx.get(id).steps.loop.status, 'awaiting');
  await rejectsWith(fx.engine.decide(id, { nodeId: 'loop', visit: pause.visit, action: 'proceed' }), 'bad_request');
  await rejectsWith(fx.engine.decide(id, { nodeId: 'loop', visit: pause.visit + 1, action: 'loop_more' }), 'conflict');

  await fx.engine.decide(id, { nodeId: 'loop', visit: pause.visit, action: 'loop_more' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const loop = run.steps.loop.loop!;
  assert.deepEqual([loop.budget, loop.rounds.length, loop.roleIndex], [4, 3, 0]);
  assert.equal(callsOf(fx, 'loop').length, 3);
  assert.match(callsOf(fx, 'loop')[2].brief, /# 남은 것\n- x2/);
  assert.deepEqual(run.decisions.map((d) => [d.action, d.by]), [['loop_more', undefined]]);
});

test('loop_next_model moves to the next model and refuses past the end', async (t) => {
  const def = textLoopDef('loop-next', { command: undefined, maxRounds: 1 }, [{ ...CLAUDE_M }, { ...CODEX_M }]);
  const fx = setup(t, { defs: [def] });
  let judges = 0;
  fx.agent.script = (_req, role) => (role === 'judge' ? (++judges < 3 ? judged(false, ['y']) : judged(true)) : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'loop_max');
  await fx.engine.decide(id, { nodeId: 'loop', visit: fx.pause(id).visit, action: 'loop_next_model' });
  await fx.until(id, (r) => r.steps.loop.pause?.kind === 'loop_max' && r.steps.loop.loop!.rounds.length === 2);
  assert.deepEqual(fx.get(id).steps.loop.loop!.rounds.map((r) => r.roleIndex), [0, 1]);
  const last = fx.pause(id);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'loop', visit: last.visit, action: 'loop_next_model' }), 'bad_request', /다음 모델이 없음/);
  assert.equal(fx.pause(id).visit, last.visit);
  await fx.engine.decide(id, { nodeId: 'loop', visit: last.visit, action: 'loop_more' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(callsOf(fx, 'loop').map((req) => req.model), ['claude-m', 'codex-m', 'codex-m']);
  assert.deepEqual([run.steps.loop.loop!.roleIndex, run.steps.loop.loop!.budget], [1, 3]);
});

test('loop_next_model counts from the model that actually ran', async (t) => {
  const limitsFor = (ai: string) => (ai === 'claude' ? BUSY : null);
  const three = textLoopDef('loop-ran', { command: undefined, maxRounds: 1 }, [{ ...CLAUDE_M }, { ...CODEX_M }, { ...GEMINI_M }]);
  const fx = setup(t, { defs: [three], limitsFor });
  let judges = 0;
  fx.agent.script = (_req, role) => (role === 'judge' ? (++judges < 2 ? judged(false) : judged(true)) : undefined);
  const { id } = await fx.start({ defId: three.id });
  await fx.pauseOf(id, 'loop_max');
  assert.deepEqual(fx.get(id).steps.loop.loop!.rounds.map((r) => r.roleIndex), [1]);
  await fx.engine.decide(id, { nodeId: 'loop', visit: fx.pause(id).visit, action: 'loop_next_model' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(callsOf(fx, 'loop').map((req) => req.model), ['codex-m', 'gemini-4-neon-low']);
  assert.deepEqual(run.steps.loop.loop!.rounds.map((r) => r.roleIndex), [1, 2]);

  const two = {
    ...textLoopDef('loop-ran-last', { command: undefined, maxRounds: 1 }, [{ ...CLAUDE_M }, { ...CODEX_M }]),
    conductor: { roles: [{ ...CODEX_M }], autoProceed: false },
  };
  const fx2 = setup(t, { defs: [two], limitsFor });
  fx2.agent.script = (req, role) => {
    if (role === 'judge') return judged(false, ['z']);
    if (isNext(req)) return nextAnswer('loop_more');
  };
  const second = await fx2.start({ defId: two.id });
  const waiting = await fx2.until(second.id, (r) => r.steps.loop.pause?.opinion !== undefined);
  const pause = waiting.steps.loop.pause!;
  assert.equal(pause.kind, 'loop_max');
  assert.deepEqual(waiting.steps.loop.loop!.rounds.map((r) => r.roleIndex), [1]);
  const question = fx2.agent.calls.find(isNext)!.brief;
  assert.match(question, /^- loop_more: /m);
  assert.doesNotMatch(question, /loop_next_model/);
  await rejectsWith(fx2.engine.decide(second.id, { nodeId: 'loop', visit: pause.visit, action: 'loop_next_model' }), 'bad_request', /다음 모델이 없음/);
});

test('the conductor picks loop_next_model at loop_max', async (t) => {
  const def = {
    ...textLoopDef('loop-conductor', { command: undefined, maxRounds: 1 }, [{ ...CLAUDE_M }, { ...CODEX_M }]),
    conductor: { roles: [{ ...GEMINI_M }] },
  };
  const fx = setup(t, { defs: [def] });
  let judges = 0;
  fx.agent.script = (req, role) => {
    if (role === 'judge') return ++judges === 1 ? judged(false, ['w']) : judged(true);
    if (isNext(req)) return nextAnswer('loop_next_model');
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(callsOf(fx, 'loop').map((req) => req.model), ['claude-m', 'codex-m']);
  const question = fx.agent.calls.find(isNext)!.brief;
  assert.match(question, /일시정지 종류: loop_max/);
  assert.match(question, /^- w$/m);
  assert.match(question, /^- loop_more: /m);
  assert.match(question, /^- loop_next_model: /m);
  assert.match(question, /^- ask: /m);
  const log = (run.conductor?.log ?? []).filter((e) => e.kind === 'loop_max');
  assert.deepEqual(log.map((e) => [e.decision, e.applied]), [['loop_next_model', 'auto']]);
  assert.deepEqual(run.decisions.map((d) => [d.action, d.by]), [['loop_next_model', 'conductor']]);
});

test('a rework into the loop node runs one more round with the findings as remaining', async (t) => {
  const def = linearDef('loop-rework', [
    { id: 'chat', kind: 'chat', roles: [{ ...CLAUDE_M }] },
    loopNode(),
    { id: 'review', kind: 'review', roles: [{ ...CODEX_M }], review: { reworkTo: 'loop' } },
    { id: 'report', kind: 'report' },
  ], [['review', 'loop']]);
  const fx = loopFixture(t, [def]);
  let reviews = 0;
  fx.agent.script = (req, role) => {
    if (role === 'loop') writeDone(req);
    if (role === 'judge') return judged(true);
    if (role === 'review' && ++reviews === 1) return REJECT;
  };
  const id = await startChatLoop(fx, def);
  const run = await fx.until(id, (r) => r.status === 'done');
  const rounds = callsOf(fx, 'loop');
  assert.equal(rounds.length, 2);
  assert.match(rounds[1].brief, /# 남은 것\n- \[important\] 고칠 것: 이 부분을 고쳐라/);
  assert.match(rounds[1].brief, /# 진행 기록\n## 바퀴 1\n/);
  const loop = run.steps.loop.loop!;
  assert.deepEqual(loop.rounds.map((r) => [r.no, r.outcome]), [[1, 'achieved'], [2, 'achieved']]);
  assert.equal(loop.budget, 2);
  assert.deepEqual(roundHeads(progressOf(fx, id)), ['## 바퀴 1', '## 바퀴 2']);
});

test('a changed upstream goal starts the loop over', async (t) => {
  const def = linearDef('loop-upstream', [
    { id: 'design', kind: 'write', roles: [{ ...CODEX_M }] },
    loopNode({ command: undefined }),
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'design' } },
    { id: 'report', kind: 'report' },
  ], [['approve', 'design']]);
  const fx = setup(t, { defs: [def] });
  let writes = 0;
  let judges = 0;
  fx.agent.script = (_req, role) => {
    if (role === 'write') return { text: '## 성공 목표\n' + (++writes === 1 ? '첫 목표' : '둘째 목표') };
    if (role === 'judge') return ++judges === 1 ? judged(false, ['old']) : judged(true);
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.steps.loop.loop?.rounds.length === 2);
  await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  await fx.engine.decide(id, { nodeId: 'approve', visit: pause.visit, action: 'reject', comment: '목표를 바꾼다', reworkTo: 'design' });
  await fx.until(id, (r) => r.current === 'approve' && r.steps.approve.pause?.kind === 'approve');
  const loop = fx.get(id).steps.loop.loop!;
  assert.deepEqual(loop.rounds.map((r) => [r.no, r.outcome]), [[1, 'achieved']]);
  const rounds = callsOf(fx, 'loop');
  assert.equal(rounds.length, 3);
  assert.match(rounds[2].brief, /# 성공 목표\n둘째 목표\n\n# 진행 기록\n\(첫 바퀴\)/);
  assert.doesNotMatch(rounds[2].brief, /# 남은 것/);
  assert.deepEqual(roundHeads(progressOf(fx, id)), ['## 바퀴 1']);
});

function seedLoop(fx: Fixture, def: FlowDefinition, id: string, loop: LoopState, attempts: Attempt[], decisions: FlowRun['decisions'] = []): FlowRun {
  const worktree = path.join(fx.root, 'wt-' + id);
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, 'done.txt'), 'ok');
  const real = fs.realpathSync.native(fx.repo);
  const run: FlowRun = {
    id, rev: 0, defId: def.id, defName: def.name, definition: def, instruction: '할 일', repoId: 'repo',
    repoKey: process.platform === 'win32' ? real.toLowerCase() : real, docDirId: 'docs', worktree, branch: 'flow/' + id, baseCommit: 'base0',
    status: 'running', current: 'loop', pauseSeq: 0, createdAt: 1, updatedAt: 1, artifacts: [], chat: [], decisions,
    steps: {
      ...Object.fromEntries(def.nodes.map((n) => [n.id, emptyStep(n.id)])),
      loop: emptyStep('loop', { status: 'running', startedAt: 10, attempts, loop }),
    },
  };
  fx.store.create(run);
  return run;
}

const builtAttempt = (over: Partial<Attempt> = {}): Attempt => ({
  no: 1, id: 'a1', ai: 'claude', model: 'claude-m', effort: 'low', role: 'implement', round: 1, roleIndex: 0,
  startedAt: 20, endedAt: 30, outcome: 'completed', handles: [], termination: 'confirmed',
  checkpoint: { base: 'base0', commits: ['c9'], artifactIds: [] }, ...over,
});

async function restartAndRetry(fx: Fixture, ids: string[]): Promise<Fixture> {
  await fx.engine.stop();
  const restarted = fx.restart();
  restarted.setPolicy({ commands: [CHECK] });
  await restarted.engine.recover();
  for (const id of ids) {
    assert.equal(restarted.get(id).steps.loop.pause?.kind, 'recovery');
    await restarted.engine.resolve(id, 'loop', 'retry');
  }
  for (const id of ids) await restarted.until(id, (r) => r.status === 'done');
  return restarted;
}

const SEED_DEF = textLoopDef('loop-seed', { maxRounds: 3 });

test('a restart in the middle of a round resumes at its stage', async (t) => {
  const fx = loopFixture(t, [SEED_DEF]);
  seedLoop(fx, SEED_DEF, 'seed', { roleIndex: 0, budget: 3, remaining: [], rounds: [{ no: 1 }] }, [builtAttempt()]);
  const restarted = await restartAndRetry(fx, ['seed']);
  assert.deepEqual(restarted.agent.roles(), ['judge']);
  const run = restarted.get('seed');
  const [round] = run.steps.loop.loop!.rounds;
  assert.deepEqual([round.roleIndex, round.commit, round.check?.ok, round.outcome, round.logged], [0, 'c9', true, 'achieved', true]);
  assert.deepEqual(roundHeads(progressOf(restarted, 'seed')), ['## 바퀴 1']);
});

test('recovering the last allowed round finishes it instead of pausing at loop_max', async (t) => {
  const fx = loopFixture(t, [SEED_DEF]);
  const pending = builtAttempt({ outcome: undefined, pendingCommit: 'flow: loop round 1', checkpoint: { base: 'base0', commits: [], artifactIds: [] } });
  seedLoop(fx, SEED_DEF, 'seed', { roleIndex: 0, budget: 1, remaining: [], rounds: [{ no: 1 }] }, [pending]);
  const restarted = await restartAndRetry(fx, ['seed']);
  assert.deepEqual(restarted.agent.roles(), ['judge']);
  const run = restarted.get('seed');
  assert.deepEqual(restarted.wt.commits.map((c) => c.subject), ['flow: loop round 1']);
  assert.deepEqual(run.steps.loop.loop!.rounds.map((r) => [r.no, r.commit, r.outcome]), [[1, 'c1', 'achieved']]);
  assert.equal(run.steps.loop.attempts[0].outcome, 'completed');
});

test('each loop run reads only its own run folder', async (t) => {
  const def = textLoopDef('loop-own-folder');
  const fx = loopFixture(t, [def]);
  fx.agent.script = (req, role) => {
    if (role === 'loop') writeDone(req);
  };
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const { id } = await fx.start({ defId: def.id });
    await fx.until(id, (r) => r.status === 'done');
    ids.push(id);
  }
  for (const [mine, other] of [ids, [...ids].reverse()]) {
    const calls = fx.agent.calls.filter((req) => ['loop', 'judge'].includes(roleOf(req)) && req.cwd === fx.get(mine).worktree);
    assert.equal(calls.length, 2, mine);
    for (const req of calls) {
      assert.ok(req.readDirs.includes(path.join(fx.runDir, mine)), JSON.stringify(req.readDirs));
      assert.ok(!req.readDirs.includes(path.join(fx.runDir, other)), JSON.stringify(req.readDirs));
      assert.ok(!req.readDirs.includes(fx.runDir), JSON.stringify(req.readDirs));
    }
    assert.match(progressOf(fx, mine), /^## 바퀴 1\n/);
  }
});

test('a restart between a round outcome and its progress entry writes the entry once', async (t) => {
  const fx = loopFixture(t, [SEED_DEF]);
  const finished: LoopState = {
    roleIndex: 0, budget: 3, remaining: [], done: true,
    rounds: [{ no: 1, roleIndex: 0, commit: 'c9', check: { ok: true, code: 0, tail: 'found', timedOut: false }, judge: { achieved: true, remaining: [] }, outcome: 'achieved' }],
  };
  seedLoop(fx, SEED_DEF, 'seed-a', structuredClone(finished), [builtAttempt()]);
  seedLoop(fx, SEED_DEF, 'seed-b', structuredClone(finished), [builtAttempt()]);
  fs.mkdirSync(path.dirname(progressFile(fx, 'seed-a')), { recursive: true });
  fs.writeFileSync(progressFile(fx, 'seed-a'), '## 바퀴 1\n- 커밋: c9\n- 확인 명령: 통과\n- 판정: 달성\n- 남은 것: 없음\n');
  const restarted = await restartAndRetry(fx, ['seed-a', 'seed-b']);
  assert.deepEqual(restarted.agent.calls, []);
  for (const id of ['seed-a', 'seed-b']) {
    assert.deepEqual(roundHeads(progressOf(restarted, id)), ['## 바퀴 1'], id);
    assert.equal(restarted.get(id).steps.loop.loop!.rounds[0].logged, true);
  }
  assert.match(progressOf(restarted, 'seed-b'), /^## 바퀴 1\n- 커밋: c9\n- 확인 명령: 통과\n- 판정: 달성\n- 남은 것: 없음\n$/);
});

test('a loop round brief carries an ask ticket', async (t) => {
  const def = textLoopDef('loop-ask', { command: undefined }, undefined, {
    implement: { mode: 'loop', askable: [{ name: 'design', roles: [{ ...GEMINI_M }], about: '디자인 의견' }] },
  });
  const fx = setup(t, { defs: [def] });
  let answer: unknown;
  fx.agent.script = async (req, role) => {
    if (role !== 'loop') return undefined;
    answer = await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '색은?' }, new AbortController().signal);
    return undefined;
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.match(callsOf(fx, 'loop')[0].brief, /# 다른 모델에게 묻기/);
  assert.deepEqual(answer, { ok: true, answer: 'helper answer 1' });
  assert.deepEqual(run.steps.loop.asks, { 'loop-1': 1 });
});

test('a first round that changes nothing records no commit', async (t) => {
  const def = textLoopDef('loop-empty', { command: undefined });
  const fx = setup(t, { defs: [def] });
  fx.wt.nothingToCommit = true;
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [round] = run.steps.loop.loop!.rounds;
  assert.equal('commit' in round, false);
  assert.match(progressOf(fx, id), /^## 바퀴 1\n- 커밋: 없음\n/);
  const summary = run.artifacts.find((a) => a.nodeId === 'loop')!;
  assert.match(fx.readDoc(summary.file), /^- 바퀴 1: 커밋 없음 · 확인 없음 · 판정 달성$/m);
});

test('a rework into the loop node seen first after a restart still runs one more round, and only once', async (t) => {
  const def = linearDef('loop-rework-seed', [
    loopNode({ goal: { text: '버튼을 파랗게' }, maxRounds: 3 }),
    { id: 'review', kind: 'review', roles: [{ ...CODEX_M }], review: { reworkTo: 'loop' } },
    { id: 'report', kind: 'report' },
  ], [['review', 'loop']]);
  const fx = loopFixture(t, [def]);
  const achieved = { no: 1, roleIndex: 0, commit: 'c9', check: { ok: true, code: 0, tail: 'found', timedOut: false }, judge: { achieved: true, remaining: [] }, outcome: 'achieved' as const, logged: true as const };
  const rework: FlowRun['decisions'] = [{
    nodeId: 'review', visit: 0, action: 'review_reject', comment: '- [important] 고칠 것: 이 부분을 고쳐라', reworkTo: 'loop', active: true, at: 50,
  }];
  // Not yet applied: the hub stopped after the step turned running, before loopStep ran.
  seedLoop(fx, def, 'seed-new', { roleIndex: 0, budget: 3, remaining: [], done: true, rounds: [structuredClone(achieved)] }, [builtAttempt()], structuredClone(rework));
  // Applied already, and its extra round is done.
  seedLoop(fx, def, 'seed-old', {
    roleIndex: 0, budget: 2, remaining: ['고칠 것'], done: true, reworkAt: 50,
    rounds: [structuredClone(achieved), { ...structuredClone(achieved), no: 2, commit: 'c10' }],
  }, [builtAttempt(), builtAttempt({ no: 2, id: 'a2', round: 2, startedAt: 60, checkpoint: { base: 'c9', commits: ['c10'], artifactIds: [] } })], structuredClone(rework));
  const restarted = await restartAndRetry(fx, ['seed-new', 'seed-old']);

  const rounds = callsOf(restarted, 'loop');
  assert.equal(rounds.length, 1);
  assert.match(rounds[0].brief, /# 남은 것\n- \[important\] 고칠 것: 이 부분을 고쳐라\n/);
  const fresh = restarted.get('seed-new').steps.loop.loop!;
  assert.deepEqual([fresh.rounds.map((r) => r.outcome), fresh.budget, fresh.reworkAt], [['achieved', 'achieved'], 2, 50]);
  const old = restarted.get('seed-old').steps.loop.loop!;
  assert.deepEqual([old.rounds.length, old.budget], [2, 2]);
  assert.equal(restarted.get('seed-old').steps.loop.attempts.length, 2);
});

test('stop waits for a running check command until its process is gone', async (t) => {
  const slow = {
    ...CHECK,
    run: [process.execPath, '-e', "const fs = require('fs'); fs.writeFileSync('pid.txt', String(process.pid)); setTimeout(() => fs.writeFileSync('late.txt', 'x'), 15000);"],
  };
  const def = textLoopDef('loop-stop');
  const fx = setup(t, { defs: [def] });
  fx.setPolicy({ commands: [slow] });
  const { id } = await fx.start({ defId: def.id });
  const worktree = fx.get(id).worktree!;
  const pidFile = path.join(worktree, 'pid.txt');
  await fx.waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(alive(), true);
  await fx.engine.stop();
  // Gone without its marker: it was killed, since its own end comes 15 s after the start and writes the marker first.
  assert.equal(alive(), false, 'stop resolved while the check command was still running');
  assert.equal(fs.existsSync(path.join(worktree, 'late.txt')), false);
  assert.equal(fx.get(id).steps.loop.loop!.rounds[0].check, undefined);
});

test('a loop takes its goal from the design behind a review', async (t) => {
  const def = linearDef('loop-reviewed', [
    { id: 'design', kind: 'write', roles: [{ ...CODEX_M }] },
    { id: 'check', kind: 'review', roles: [{ ...CODEX_M }] },
    loopNode({ command: undefined }),
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  const review = { verdict: 'reject', findings: [{ severity: 'important', title: '고칠 것', detail: '\n## 성공 목표\n검토의 목표', file: null }] };
  fx.agent.script = (_req, role) =>
    (role === 'write' ? { text: '# 설계\n## 성공 목표\n설계의 목표' } : role === 'review' ? { structured: review } : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status === 'done');
  const brief = callsOf(fx, 'loop')[0].brief;
  assert.ok(brief.startsWith(BRIEF_HEAD.loop + '\n\n# 성공 목표\n설계의 목표\n\n# 진행 기록'), brief);
});
