// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import { BRIEF_HEAD } from '../src/flow/steps.js';
import { PLAN_TASK_FORMAT, planTaskFormat } from '../src/flow/tasks.js';
import type { FlowDefinition, FlowRun } from '../src/flow/types.js';
import { linearDef, roleOf, type Script } from './helpers/flow-engine-fixture.js';
import { setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const BOTH = ['backend', 'frontend'];
const REPOS = '# 참여 저장소\n';
const TALK = '# 지금까지의 대화';
const PREVIOUS = '# 이 단계에서 지난번에 쓴 문서\n';

const planned: FlowDefinition = {
  ...linearDef('planned', [
    { id: 'chat', kind: 'chat', roles: [{ ...CLAUDE_M }], chat: { aiStarts: false } },
    { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
    { id: 'check', kind: 'review', roles: [{ ...CODEX_M }], review: { reworkTo: 'plan' } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    // Only here because a plan must have one after it.
    { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }] },
  ], [['check', 'plan'], ['approve', 'plan']]),
  conductor: { roles: [{ ...CLAUDE_M }] },
};

const planText = (repos: Array<string | null>) => ['# 계획', ...repos.flatMap((repo, i) => [
  `### T${i + 1}: 작업 ${i + 1}`, `본문 ${i + 1}`, ...(repo === null ? [] : [`저장소: ${repo}`]), '의존: 없음', '파일: src/a.ts', '완료 조건: 끝남',
])].join('\n');

const isPlan = (req: AgentRequest) => req.brief.startsWith(BRIEF_HEAD.write);
const callsBy = (fx: MultiFixture, head: keyof typeof BRIEF_HEAD) => fx.agent.calls.filter((req) => req.brief.startsWith(BRIEF_HEAD[head]));
const rootOf = (fx: MultiFixture, run: FlowRun) => fx.location(run.id).worktree;

/** Rejects the first rejects plans, and the conductor has every finding fixed. */
const script = (rejects: number, plan = planText(BOTH)): Script => {
  let reviews = 0;
  return (req, role) => {
    if (isPlan(req)) return { text: plan };
    if (role === 'review' && ++reviews <= rejects) {
      return { structured: { verdict: 'reject', findings: [{ severity: 'important', title: `지적 ${reviews}`, detail: '빠짐', file: null }] } };
    }
    if (role === 'conductor') {
      return { text: JSON.stringify({ rulings: [{ id: 'F1', action: 'fix', reason: '고친다', dupOf: '' }], summary: `판정 ${reviews}` }) };
    }
    return undefined;
  };
};

async function rejectPlan(fx: MultiFixture, runId: string, comment: string): Promise<void> {
  await fx.pauseOf(runId, 'approve');
  const pause = fx.pause(runId);
  assert.ok(pause.kind === 'approve');
  await fx.engine.decide(runId, { nodeId: 'approve', visit: pause.visit, artifactVersion: pause.artifactVersion, action: 'reject', comment });
}

async function say(fx: MultiFixture, runId: string, text: string): Promise<AgentRequest> {
  await fx.pauseOf(runId, 'chat');
  const said = fx.get(runId).chat.length;
  await fx.engine.chatSend(runId, 'chat', text);
  await fx.until(runId, (r) => r.chat.length === said + 2 && r.steps.chat.pause?.kind === 'chat');
  return fx.agent.calls.at(-1)!;
}

describe('design, plan and conductor steps over several repositories', { concurrency: 4 }, () => {
  test('a run goes from design to an approved plan in the folder around the repositories, and each new conversation is told of them', async (t) => {
    const fx = setupMulti(t, { defs: [planned] });
    fx.agent.script = script(2);
    const run = await fx.start({ defId: 'planned' });
    await say(fx, run.id, '첫 메시지');
    assert.equal((await say(fx, run.id, '둘째 메시지')).brief, '둘째 메시지');
    await fx.confirmChat(run.id);
    await fx.pauseOf(run.id, 'approve');
    const calls = [...fx.agent.calls];
    await fx.approve(run.id);
    const done = await fx.until(run.id, (r) => r.steps.approve.status === 'done');

    const root = rootOf(fx, run);
    assert.deepEqual([...new Set(calls.map(({ cwd }) => cwd))], [root]);
    assert.ok(calls.every(({ writes }) => !writes));
    const plans = callsBy(fx, 'write');
    const checks = callsBy(fx, 'reviewDoc');
    const judged = callsBy(fx, 'conductor');
    assert.deepEqual([callsBy(fx, 'chat').length, callsBy(fx, 'summary').length, plans.length, checks.length, judged.length], [1, 1, 3, 3, 2]);

    const told = [callsBy(fx, 'chat')[0], plans[0], ...checks, judged[0]];
    for (const { brief } of told) {
      const section = brief.slice(brief.indexOf(REPOS)).split('\n\n')[0];
      assert.ok(brief.includes(REPOS), brief);
      assert.ok(section.includes('\n- backend: backend/\n- frontend: frontend/\n'), section);
      assert.match(section, /git 명령은 .*각 저장소 폴더 안에서/);
      assert.match(section, /CLAUDE\.md나 AGENTS\.md가 있으면 .*직접 읽는다/);
    }
    assert.deepEqual(calls.filter(({ brief }) => brief.includes(REPOS)), calls.filter((req) => told.includes(req)));
    for (const { brief } of plans) assert.ok(brief.endsWith(planTaskFormat(BOTH)), brief);
    assert.deepEqual([plans[1].threadRef !== undefined, judged[1].threadRef !== undefined], [true, true]);

    const plan = done.artifacts.findLast(({ kind }) => kind === 'plan')!;
    assert.deepEqual(plan.tasks!.map(({ id, repoId }) => [id, repoId]), [['T1', 'backend'], ['T2', 'frontend']]);
    assert.deepEqual([done.steps.chat.threadRef?.cwd, done.steps.plan.threadRef?.cwd, done.conductor?.threadRef?.cwd], [root, root, root]);
  });

  test('a plan with a task that names no repository of the run stops as a format error', async (t) => {
    for (const [repos, error] of [[['backend', null], /계획 형식 오류: 8행: .*저장소/], [['backend', 'mobile'], /계획 형식 오류: .*mobile/]] as const) {
      const fx = setupMulti(t, { defs: [{ ...planned, conductor: undefined }] });
      fx.agent.script = script(0, planText([...repos]));
      const run = await fx.start({ defId: 'planned' });
      await fx.confirmChat(run.id);
      await fx.pauseOf(run.id, 'failure');
      const pause = fx.pause(run.id);
      assert.ok(pause.kind === 'failure');
      assert.match(pause.error, error);
      assert.equal(fx.get(run.id).artifacts.some(({ kind }) => kind === 'plan'), false);
    }
  });

  test('a design conversation of another folder is not resumed: a new one gets the context, and takes its place', async (t) => {
    const fx = setupMulti(t, { defs: [planned] });
    fx.agent.script = script(0);
    const run = await fx.start({ defId: 'planned' });
    const move = () => fx.store.update(run.id, (r) => { r.steps.chat.threadRef!.cwd = path.join(rootOf(fx, run), 'backend'); });
    await say(fx, run.id, '첫 메시지');
    move();

    const moved = await say(fx, run.id, '둘째 메시지');
    assert.equal(moved.threadRef, undefined);
    for (const part of [BRIEF_HEAD.chat, REPOS, '# 작업 지시\n할 일', TALK, '첫 메시지', '# 사용자 메시지\n둘째 메시지']) assert.ok(moved.brief.includes(part), part);
    assert.equal(fx.get(run.id).steps.chat.threadRef!.cwd, rootOf(fx, run));
    const next = await say(fx, run.id, '셋째 메시지');
    assert.deepEqual([next.threadRef?.id, next.brief], ['thread-1', '셋째 메시지']);

    move();
    await fx.confirmChat(run.id);
    await fx.pauseOf(run.id, 'approve');
    const [summary] = callsBy(fx, 'summary');
    assert.equal(summary.threadRef, undefined);
    for (const part of [REPOS, '# 작업 지시\n할 일', TALK, '셋째 메시지']) assert.ok(summary.brief.includes(part), part);
  });

  test('a plan and a conductor conversation of another folder start again with what they had been given', async (t) => {
    const fx = setupMulti(t, { defs: [planned] });
    fx.agent.script = script(2);
    const run = await fx.start({ defId: 'planned' });
    // Moved between the first and the second ruling, when the plan is being written again.
    fx.atSave('after', (r) => r.steps.check.reworkCount === 1, () => queueMicrotask(() => fx.store.update(run.id, (r) => {
      r.conductor!.threadRef!.cwd = 'elsewhere';
    })));
    await fx.confirmChat(run.id);
    await fx.pauseOf(run.id, 'approve');
    const [, judged] = callsBy(fx, 'conductor');
    assert.equal(judged.threadRef, undefined);
    for (const part of [REPOS, '# 흐름 실행', '판정 1']) assert.ok(judged.brief.includes(part), part);

    fx.store.update(run.id, (r) => { r.steps.plan.threadRef!.cwd = 'elsewhere'; });
    await rejectPlan(fx, run.id, '다시 나눠라');
    await fx.until(run.id, (r) => r.artifacts.filter(({ kind }) => kind === 'plan').length === 4);
    const again = callsBy(fx, 'write').at(-1)!;
    assert.equal(again.threadRef, undefined);
    for (const part of [REPOS, `${PREVIOUS}# 계획`, '다시 나눠라']) assert.ok(again.brief.includes(part), part);
    assert.ok(again.brief.endsWith(planTaskFormat(BOTH)));
  });

  test('a conversation saved without its folder goes on', async (t) => {
    const fx = setupMulti(t, { defs: [planned] });
    const run = await fx.start({ defId: 'planned' });
    await say(fx, run.id, '첫 메시지');
    fx.store.update(run.id, (r) => { delete r.steps.chat.threadRef!.cwd; });
    const next = await say(fx, run.id, '둘째 메시지');
    assert.deepEqual([next.threadRef?.id, next.brief], ['thread-0', '둘째 메시지']);
  });

  test('a run over one repository is told and saves nothing of this', async (t) => {
    const fx = setupMulti(t, { defs: [planned] });
    fx.agent.script = script(1, planText([null, null]));
    const run = await fx.start({ defId: 'planned', repoIds: ['backend'] });
    await say(fx, run.id, '첫 메시지');
    await fx.confirmChat(run.id);
    await fx.pauseOf(run.id, 'approve');
    assert.equal(fx.agent.calls[0].brief, `${BRIEF_HEAD.chat}\n\n# 작업 지시\n할 일\n\n# 사용자 메시지\n첫 메시지`);
    assert.deepEqual(fx.agent.calls.filter(({ brief }) => brief.includes(REPOS)), []);
    const plans = callsBy(fx, 'write');
    assert.ok(plans.length === 2 && plans.every((req) => roleOf(req) === 'plan' && req.brief.endsWith(`# 계획 형식\n${PLAN_TASK_FORMAT}`)));
    const { steps, conductor } = fx.get(run.id);
    for (const ref of [steps.chat.threadRef, steps.plan.threadRef, conductor?.threadRef]) assert.deepEqual(Object.keys(ref!).sort(), ['ai', 'effort', 'id', 'model']);
  });
});
