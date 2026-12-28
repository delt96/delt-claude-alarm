import './isolate-home.js';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAgent, linearDef, roleOf, setup, ticketOf, type Fixture } from './helpers/flow-engine-fixture.js';

const NEED = '테스트 DB 계정(TEST_DB_USER)이 없음';
const WITHOUT = 'DB 테스트를 돌리지 못함';
const PLAN = ['# 계획', ...[1, 2].map((n) => [`### T${n}: 작업 ${n}`, '본문', '의존: 없음', `파일: f${n}.txt`, '완료 조건: 끝남'].join('\n'))].join('\n');

function defOf(mode: 'sequential' | 'parallel') {
  return { ...linearDef('needs', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'implement', kind: 'implement', ai: 'claude', implement: { mode, taskReview: { reviewers: [[{ ai: 'codex' }]] } } as never },
    { id: 'report', kind: 'report' },
  ]), conductor: { roles: [{ ai: 'claude' as const, model: 'claude-m', effort: 'low' }], autoProceed: true } };
}

/** T1 asks once for something only the person has. */
async function blockedRun(t: TestContext, mode: 'sequential' | 'parallel') {
  const fx = setup(t, { defs: [defOf(mode)] });
  const replies: unknown[] = [];
  fx.agent.script = async (req, role) => {
    if (role === 'plan') return { text: PLAN };
    if (role === 'conductor' && req.brief.includes('# 물음: 구현 AI의 질문')) {
      const value = { answer: '계정이 필요하다', needs: NEED, without: WITHOUT };
      return { text: JSON.stringify(value), structured: value };
    }
    if (role === 'implement' && req.brief.includes('# 작업 T1') && replies.length === 0) {
      replies.push(null);
      replies[0] = await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'conductor', brief: '계정이 없음' }, new AbortController().signal);
    }
    return undefined;
  };
  const { id } = await fx.start({ defId: 'needs' });
  const stopIn = (r: ReturnType<Fixture['get']>) => (mode === 'parallel' ? r.steps.implement.tasks?.T1?.pause : r.steps.implement.pause);
  const run = await fx.until(id, (r) => stopIn(r)?.kind === 'needs_person');
  const pause = stopIn(run)!;
  const spot = { nodeId: 'implement', visit: pause.visit, ...(mode === 'parallel' && { taskId: 'T1' }) };
  return { fx, id, run, pause, spot, replies };
}

const built = (fx: Fixture) => fx.agent.calls.filter((c) => roleOf(c) === 'implement' && c.brief.includes('# 작업 T1'));

for (const mode of ['sequential', 'parallel'] as const) {
  test(`what only a person can give stops a ${mode} task, which goes on with the answer`, async (t) => {
    const { fx, id, run, pause, spot, replies } = await blockedRun(t, mode);
    assert.deepEqual([(pause as any).need, (pause as any).without], [NEED, WITHOUT]);
    assert.match((replies[0] as any).answer, /사용자에게[\s\S]*끝낸다/);
    assert.deepEqual(run.steps.implement.attempts.filter((a) => a.taskId === 'T1' && a.role === 'implement').map((a) => [a.outcome, a.pendingCommit]), [['interrupted', undefined]]);
    if (mode === 'parallel') await fx.until(id, (r) => r.steps.implement.tasks!.T2.status === 'merged');
    await assert.rejects(async () => fx.engine.decide(id, { ...spot, visit: spot.visit + 1, action: 'tell', comment: 'x' }), /정지가 바뀌었음/);

    await fx.engine.decide(id, { ...spot, action: 'tell', comment: '.env를 읽어도 됩니다' });
    const done = await fx.until(id, (r) => r.status === 'done');
    const [first, second, ...rest] = built(fx);
    assert.deepEqual(rest, []);
    assert.equal(second.threadRef?.id, `thread-${fx.agent.calls.indexOf(first)}`, 'the same conversation');
    assert.ok(second.brief.includes(NEED) && second.brief.includes('.env를 읽어도 됩니다'), second.brief);
    assert.deepEqual(done.steps.implement.tasksDone.toSorted(), ['T1', 'T2']);
    assert.deepEqual(done.decisions.filter((d) => d.action === 'tell').map((d) => [d.comment, d.taskId]), [['.env를 읽어도 됩니다', spot.taskId]]);
  });
}

test('going on without it is told to every later call and in the report', async (t) => {
  const { fx, id, spot } = await blockedRun(t, 'sequential');
  const at = fx.agent.calls.length;
  await fx.engine.decide(id, { ...spot, action: 'go_without' });
  const done = await fx.until(id, (r) => r.status === 'done');
  const later = fx.agent.calls.slice(at);
  assert.ok(['implement', 'review', 'conductor'].every((role) => later.some((c) => roleOf(c) === role)));
  for (const call of later) assert.match(call.brief, /없이 진행하기로 함/, roleOf(call));
  const report = done.artifacts.find(({ kind }) => kind === 'report')!;
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(report.file, 'utf8');
  assert.ok(text.includes(NEED) && text.includes(WITHOUT));
});

test('a question the conductor can answer stops nothing, also as plain text', async (t) => {
  for (const answer of [JSON.stringify({ answer: '파란색', needs: '', without: '' }), '파란색']) {
    const fx = setup(t, { defs: [defOf('sequential')] });
    const replies: unknown[] = [];
    fx.agent.script = async (req, role) => {
      if (role === 'plan') return { text: PLAN };
      if (role === 'conductor' && req.brief.includes('# 물음: 구현 AI의 질문')) return { text: answer };
      if (role === 'implement') replies.push(await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'conductor', brief: '색은?' }, new AbortController().signal));
      return undefined;
    };
    const { id } = await fx.start({ defId: 'needs' });
    await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(replies, [{ ok: true, answer: '파란색' }, { ok: true, answer: '파란색' }]);
  }
});

test('a restart during the call after the answer keeps what the stopped call left', async (t) => {
  const { fx, id, run, spot } = await blockedRun(t, 'parallel');
  const { worktree } = run.steps.implement.tasks!.T1;
  await fx.until(id, (r) => r.steps.implement.tasks!.T2.status === 'merged');
  fs.writeFileSync(path.join(worktree!, 'made.txt'), 'made');
  fx.agent.script = (req, role) => (role === 'implement' ? FakeAgent.untilAborted(req) : undefined);
  await fx.engine.decide(id, { ...spot, action: 'tell' });
  await fx.until(id, () => built(fx).length === 2);
  await fx.engine.stop();

  const next = fx.restart();
  next.wt.seedTask(id, 'T1', run.steps.implement.tasks!.T1.headBefore!);
  await next.engine.recover();
  next.agent.script = (_req, role) => (role === 'implement' ? { text: fs.readdirSync(worktree!).join() } : undefined);
  await next.engine.resolve(id, 'implement', 'retry');
  const done = await next.until(id, (r) => r.status === 'done');
  assert.deepEqual(next.wt.taskCreated, [], 'the worktree is not made again');
  assert.match(done.steps.implement.attempts.filter((a) => a.lane === 'T1' && a.role === 'implement').at(-1)!.report!, /made\.txt/);
});

test('a new conversation after the answer is told of the changes, and the files the stopped call named stay out', async (t) => {
  const { fx, id, run, spot } = await blockedRun(t, 'sequential');
  fs.writeFileSync(path.join(run.worktree!, 'Tmp.java'), 'x');
  fx.store.update(id, (r) => {
    const s = r.steps.implement;
    Object.assign(s.attempts.find((a) => a.needs)!, { leftFiles: ['Tmp.java'], report: '절반을 만들었다' });
    delete s.taskThreads;
  });
  await fx.engine.decide(id, { ...spot, action: 'go_without' });
  const done = await fx.until(id, (r) => r.status === 'done');
  const second = built(fx)[1];
  assert.equal(second.threadRef, undefined);
  assert.match(second.brief, /# 앞선 호출이 남긴 것[\s\S]*절반을 만들었다/);
  assert.equal(fs.existsSync(path.join(run.worktree!, 'Tmp.java')), false);
  assert.deepEqual(done.steps.implement.attempts.flatMap((a) => a.setAside ?? []), ['Tmp.java']);
  assert.doesNotMatch(fx.agent.calls.filter((c) => roleOf(c) === 'implement').at(-1)!.brief, /# 앞선 호출이 남긴 것/, 'the next task is not told');
});
