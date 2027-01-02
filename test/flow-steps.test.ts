// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRequest, AgentResult } from '../src/flow/agents.js';
import { saveRulings, type RuledItem } from '../src/flow/kept.js';
import { containedRealPath, writeContainedDoc } from '../src/flow/paths.js';
import { PRESETS } from '../src/flow/presets.js';
import { RunStore } from '../src/flow/run-store.js';
import { TEMP_FILES_RULE } from '../src/flow/temp-files.js';
import { BRIEF_HEAD, REPORT_MAX, REVIEW_DIFF_LIMIT, clipReport, workBefore } from '../src/flow/steps.js';
import { PLAN_TASK_FORMAT } from '../src/flow/tasks.js';
import type { FlowDefinition, FlowRun, ImplementSetup } from '../src/flow/types.js';
import { COMBOS, FakeAgent, PLAN_TEXT, deferred, linearDef, rejectsWith, roleOf, settle, setup, type Script } from './helpers/flow-engine-fixture.js';
import { setupMulti } from './helpers/flow-multi-fixture.js';
import { planOf, put, taskOf } from './helpers/flow-multi-parallel-fixture.js';

const FAIL = (error: string): Partial<AgentResult> => ({ status: 'failed', text: null, error });
const finding = (title: string, detail: string) => ({ severity: 'important', title, detail, file: null });
const REJECT = (title = '고칠 것', detail = '이 부분을 고쳐라') => ({ structured: { verdict: 'reject', findings: [finding(title, detail)] } });
const isFinal = (brief: string) => brief.includes('최종 리뷰');
const real = (p: string) => fs.realpathSync.native(p);

function refsOf(brief: string): Array<{ nodeId: string; version: number; file: string }> {
  const at = brief.indexOf('# 앞선 산출물');
  if (at < 0) return [];
  const section = brief.slice(at).split('\n').slice(1);
  const refs = [];
  for (const line of section) {
    const m = /^- (\S+) v(\d+): (.+)$/.exec(line);
    if (!m) break;
    refs.push({ nodeId: m[1], version: Number(m[2]), file: m[3] });
  }
  return refs;
}

test('chat: a second send during a turn is refused; confirm makes one non-writing summary call that writes <runId>-chat-v1.md', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'chat' ? hold.promise : undefined);
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '첫 메시지');
  await rejectsWith(fx.engine.chatSend(id, 'chat', '둘째'), 'conflict');
  await rejectsWith(fx.engine.chatConfirm(id, 'chat'), 'conflict');
  hold.resolve({ text: '첫 답' });
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatConfirm(id, 'chat');
  const run = await fx.until(id, (r) => r.steps.chat.status === 'done');
  const summaries = fx.agent.calls.filter((c) => roleOf(c) === 'summary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].writes, false);
  const art = run.artifacts.find((a) => a.nodeId === 'chat')!;
  assert.equal(art.file, path.join(real(fx.docs), `${id}-chat-v1.md`));
  assert.equal(fx.readDoc(art.file), '# 설계\n대화 요약');
  assert.deepEqual(run.chat.map((m) => [m.role, m.text]), [['user', '첫 메시지'], ['ai', '첫 답']]);
});

test('chat: a new engine reads the conversation back from the run state and keeps the thread', async (t) => {
  const fx = setup(t);
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '첫 메시지');
  await fx.until(id, (r) => r.chat.length === 2 && r.steps.chat.status === 'awaiting');
  const thread = fx.get(id).steps.chat.threadRef;
  assert.ok(thread);
  await fx.engine.stop();
  const fx2 = fx.restart();
  await fx2.engine.recover();
  assert.deepEqual(fx2.get(id).chat.map((m) => m.text), ['첫 메시지', 'chat answer 0']);
  await fx2.engine.chatSend(id, 'chat', '둘째 메시지');
  await fx2.until(id, (r) => r.chat.length === 4);
  assert.deepEqual(fx2.agent.calls[0].threadRef, thread);
  assert.equal(fx2.agent.calls[0].brief, '둘째 메시지');
});

test('chat: after a restart, retry sends the last user message again', async (t) => {
  const fx = setup(t);
  fx.agent.script = (req, role) => (role === 'chat' ? FakeAgent.untilAborted(req, { terminationConfirmed: true }) : undefined);
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '끊기기 전 메시지');
  await fx.until(id, (r) => r.steps.chat.attempts.length === 1);
  await fx.engine.stop();
  const fx2 = fx.restart();
  await fx2.engine.recover();
  assert.equal(fx2.get(id).steps.chat.pause?.kind, 'recovery');
  await fx2.engine.resolve(id, 'chat', 'retry');
  const run = await fx2.pauseOf(id, 'chat');
  assert.equal(fx2.agent.calls.length, 1);
  assert.match(fx2.agent.calls[0].brief, /끊기기 전 메시지$/);
  assert.deepEqual(run.chat.map((m) => m.role), ['user', 'ai']);
});

test('inputs: earlier artifacts are referenced by node, version and a path inside the docs folder; non-writing calls read the docs folder', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const chat = run.artifacts.find((a) => a.nodeId === 'chat')!;
  const plan = run.artifacts.find((a) => a.nodeId === 'plan')!;

  const planCall = fx.agent.calls.find((c) => roleOf(c) === 'plan')!;
  assert.deepEqual(refsOf(planCall.brief), [{ nodeId: 'chat', version: 1, file: chat.file }]);
  for (const ref of refsOf(planCall.brief)) assert.ok(containedRealPath(fx.docs, ref.file, { mustExist: true }));
  for (const call of fx.agent.calls) assert.deepEqual(call.readDirs, [fx.docs]);

  const implement = fx.agent.calls.filter((c) => roleOf(c) === 'implement');
  assert.equal(implement.length, 2);
  for (const call of implement) {
    assert.deepEqual(refsOf(call.brief).map((r) => [r.nodeId, r.file]), [['chat', chat.file], ['plan', plan.file]]);
    assert.ok(call.brief.includes('대화 요약'), 'the chat body is in the implementation brief');
    assert.ok(call.brief.includes('### T2: 둘째 작업'), 'the plan body is in the implementation brief');
  }
});

test('implement: tools the runner was denied stay on the attempt and in the report', async (t) => {
  const fx = setup(t);
  const denied = [{ tool: 'Bash', detail: '{"command":"curl -o x"}' }];
  fx.agent.script = (_req, role) => (role === 'implement' ? { denied } : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.implement.attempts[0].denied, denied);
  const report = run.artifacts.find((a) => a.kind === 'report')!;
  assert.match(fx.readDoc(report.file), /Bash/);
});

test('write.plan: the brief ends with the format text; a malformed plan fails the step and implement is never called', async (t) => {
  const fx = setup(t);
  fx.agent.script = (_req, role) => (role === 'plan' ? { text: '계획\n### T1 제목만\n본문' } : undefined);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  const planCall = fx.agent.calls.find((c) => roleOf(c) === 'plan')!;
  assert.ok(planCall.brief.trimEnd().endsWith(PLAN_TASK_FORMAT));
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && /2행/.test(pause.error), JSON.stringify(pause));
  assert.equal(fx.get(id).current, 'plan');
  assert.equal(fx.agent.roles().includes('implement'), false);
  assert.equal(fx.get(id).artifacts.some((a) => a.nodeId === 'plan'), false);
});

test('write.plan: the approval shows the parsed tasks and implement receives the same list', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'approve');
  assert.deepEqual(pause.tasks?.map((task) => [task.id, task.title, task.done]), [['T1', '첫 작업', '첫 작업이 끝남'], ['T2', '둘째 작업', '둘째 작업이 끝남']]);
  const plan = fx.get(id).artifacts.find((a) => a.id === pause.artifactId)!;
  assert.equal(plan.kind, 'plan');
  assert.deepEqual(plan.tasks, pause.tasks);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const tasks = run.steps.implement.attempts.filter((a) => a.checkpoint.headBefore).map((a) => a.taskId);
  assert.deepEqual(tasks, pause.tasks!.map((task) => task.id));
});

test('implement: tasks run in order with a commit and checkpoint each', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const work = run.steps.implement.attempts.filter((a) => a.checkpoint.headBefore);
  assert.deepEqual(work.map((a) => [a.taskId, a.checkpoint.headBefore, a.checkpoint.commits]), [['T1', 'base0', ['c1']], ['T2', 'c1', ['c2']]]);
  assert.deepEqual(fx.wt.commits.map((c) => c.subject), ['flow: T1 첫 작업', 'flow: T2 둘째 작업']);
  assert.deepEqual(run.steps.implement.tasksDone, ['T1', 'T2']);
});

test('implement: without a plan artifact the whole input is one task', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.until(id, (r) => r.status === 'done');
  const calls = fx.agent.calls.filter((c) => roleOf(c) === 'implement');
  assert.equal(calls.length, 1);
  assert.match(calls[0].brief, /# 작업 T1: 전체 작업/);
  assert.match(calls[0].brief, /대화 요약/);
  assert.equal(fx.get(id).steps.implement.attempts[0].taskId, 'T1');
});

test('implement: a per-task review sees only that task diff; a reject sends the findings to a fix, commits it and reviews the same range again', async (t) => {
  const fx = setup(t);
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (role === 'review' && req.brief.includes('# 작업 T2:') && !rejected) {
      rejected = true;
      return REJECT('누락', '빈 입력을 처리하라');
    }
    return undefined;
  };
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  await fx.until(id, (r) => r.status === 'done');
  const taskReviews = fx.agent.calls.filter((c) => roleOf(c) === 'review' && !isFinal(c.brief));
  assert.equal(taskReviews.length, 3);
  assert.match(taskReviews[0].brief, /DIFF base0\.\.c1/);
  assert.doesNotMatch(taskReviews[0].brief, /둘째 작업/);
  assert.match(taskReviews[1].brief, /DIFF c1\.\.c2/);
  assert.doesNotMatch(taskReviews[1].brief, /c0\.\.|base0\.\./);
  assert.match(taskReviews[2].brief, /DIFF c1\.\.c3/);
  const fix = fx.agent.calls.find((c) => roleOf(c) === 'fix')!;
  assert.equal(fix.writes, true);
  assert.match(fix.brief, /빈 입력을 처리하라/);
  assert.equal(fix.ai, 'codex');
  assert.deepEqual(fx.wt.commits.map((c) => c.subject), ['flow: T1 첫 작업', 'flow: T2 둘째 작업', 'fix: review round 1']);
  assert.deepEqual(fx.get(id).steps.implement.taskRework, { T2: { count: 1, extra: 0 } });
});

test('implement: past maxRework a per-task review pauses with the task id; one more allows one fix and proceed moves on', async (t) => {
  const fx = setup(t);
  fx.agent.script = (req, role) => (role === 'review' && req.brief.includes('# 작업 T1:') ? REJECT() : undefined);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  await fx.pauseOf(id, 'review_exhausted');
  let pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted' && pause.taskId === 'T1' && pause.reworkCount === 2 && pause.maxRework === 2);
  assert.equal(pause.findings[0].title, '고칠 것');
  assert.equal(fx.get(id).steps.implement.status, 'awaiting');
  assert.equal(fx.agent.roles().filter((r) => r === 'fix').length, 2);

  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'extra_rework', reworkTo: 'chat' }), 'bad_request');
  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'extra_rework' });
  await fx.until(id, (r) => r.steps.implement.pause?.kind === 'review_exhausted' && r.steps.implement.pause.visit > pause.visit);
  pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted' && pause.reworkCount === 3 && pause.maxRework === 3);
  assert.equal(fx.agent.roles().filter((r) => r === 'fix').length, 3);
  const { recheckOf, ...counts } = fx.get(id).steps.implement.taskRework.T1;
  assert.deepEqual(counts, { count: 3, extra: 1 });
  assert.equal(recheckOf?.[0].title, '고칠 것');

  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'proceed' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.implement.tasksDone, ['T1', 'T2']);
  assert.equal(run.steps.implement.taskRework.T1.recheckOf, undefined);
});

test('implement: a changed original repository pauses with repo_changed; continue goes on', async (t) => {
  const fx = setup(t);
  let n = 0;
  fx.wt.snapshot = () => `snap-${n++}`;
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'repo_changed');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'repo_changed' && pause.before === 'snap-0' && pause.after === 'snap-1');
  assert.equal(fx.get(id).steps.implement.status, 'awaiting');
  fx.wt.snapshot = () => 'stable';
  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'continue' });
  await fx.until(id, (r) => r.status === 'done');
});

test('implement: a source change made while the step waits on a limit is found when the step finishes', async (t) => {
  for (const changed of [true, false]) {
    const fx = setup(t);
    fx.wt.snapshot = () => 'snap-start';
    let blocked = false;
    fx.agent.script = (req, role) => {
      if (role === 'review' && req.brief.includes('# 작업 T1:') && !blocked) {
        blocked = true;
        fx.limitValues.codex = { fiveHour: { usedPercent: 95, resetsAt: null }, updatedAt: 0 };
      }
      return undefined;
    };
    const { id } = await fx.start({ defId: 'sdd' });
    await fx.confirmChat(id);
    await fx.approve(id);
    await fx.pauseOf(id, 'limit_wait');
    assert.deepEqual(fx.get(id).steps.implement.tasksDone, ['T1']);
    if (changed) fx.wt.snapshot = () => 'snap-user-edit';
    fx.limitValues.codex = null;
    await fx.engine.resolve(id, 'implement', 'recheck');
    if (changed) {
      await fx.pauseOf(id, 'repo_changed');
      const pause = fx.pause(id);
      assert.ok(pause.kind === 'repo_changed' && pause.before === 'snap-start' && pause.after === 'snap-user-edit', JSON.stringify(pause));
      assert.deepEqual(fx.get(id).steps.implement.tasksDone, ['T1', 'T2']);
    } else {
      const run = await fx.until(id, (r) => r.status === 'done');
      assert.equal(run.decisions.some((d) => d.action === 'continue'), false);
    }
  }
});

test('implement: the start fingerprint is kept in the run file, so a change made before a retry after restart is found', async (t) => {
  const fx = setup(t);
  fx.agent.script = (req, role) => (role === 'implement' && req.brief.includes('# 작업 T2:') ? FAIL('task 2 broke') : undefined);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  await fx.pauseOf(id, 'failure');
  await fx.engine.stop();
  const fx2 = fx.restart();
  await fx2.engine.recover();
  fx2.wt.snapshot = () => 'snap-after-restart';
  await fx2.engine.resolve(id, 'implement', 'retry');
  await fx2.pauseOf(id, 'repo_changed');
  const pause = fx2.pause(id);
  assert.ok(pause.kind === 'repo_changed' && pause.before === 'snap' && pause.after === 'snap-after-restart', JSON.stringify(pause));
});

test('implement: a rework back to implement takes a new start fingerprint', async (t) => {
  const fx = setup(t);
  fx.wt.snapshot = () => 'snap-a';
  let reviews = 0;
  fx.agent.script = (_req, role) => {
    if (role !== 'review' || ++reviews > 1) return undefined;
    // The user edits the source while the first review runs; the reworked implement step starts after that edit.
    fx.wt.snapshot = () => 'snap-b';
    return REJECT();
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles().filter((r) => r === 'fix').length, 1);
  assert.equal(run.decisions.some((d) => d.action === 'continue'), false);
});

test('implement: abort on repo_changed closes the run', async (t) => {
  const fx = setup(t);
  let n = 0;
  fx.wt.snapshot = () => `snap-${n++}`;
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'repo_changed');
  await fx.engine.resolve(id, 'implement', 'abort');
  const run = fx.get(id);
  assert.equal(run.status, 'aborted');
  assert.ok(run.finishedAt);
  assert.equal(run.steps.implement.pause, undefined);
});

test('review: a finding of the wrong shape fails the step; unparsable text fails; a fenced JSON answer is read', async (t) => {
  const bad = setup(t);
  bad.agent.script = (_req, role) => (role === 'review' ? { structured: { verdict: 'pass', findings: [{ severity: 'huge', title: 'x', detail: 'y' }] } } : undefined);
  const { id } = await bad.start();
  await bad.confirmChat(id);
  await bad.pauseOf(id, 'failure');
  const pause = bad.pause(id);
  assert.ok(pause.kind === 'failure' && /리뷰 응답/.test(pause.error));
  assert.equal(bad.get(id).current, 'review');

  const prose = setup(t);
  prose.agent.script = (_req, role) => (role === 'review' ? { structured: null, text: '좋아 보입니다. 통과.' } : undefined);
  const p = await prose.start();
  await prose.confirmChat(p.id);
  await prose.pauseOf(p.id, 'failure');

  const missing = setup(t);
  missing.agent.script = (_req, role) => (role === 'review' ? { structured: { findings: [] } } : undefined);
  const m = await missing.start();
  await missing.confirmChat(m.id);
  await missing.pauseOf(m.id, 'failure');

  const fenced = setup(t);
  fenced.agent.script = (_req, role) => (role === 'review' ? { structured: null, text: '결과:\n```json\n{"verdict":"pass","findings":[]}\n```' } : undefined);
  const f = await fenced.start();
  await fenced.confirmChat(f.id);
  await fenced.until(f.id, (r) => r.status === 'done');
});

test('review: the final review sees the whole diff from the base commit and the commit list; a reject adds a fix commit and reviews again', async (t) => {
  const fx = setup(t);
  let reviews = 0;
  fx.agent.script = (_req, role) => (role === 'review' && ++reviews === 1 ? REJECT('최종 지적', '테스트를 더하라') : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const finals = fx.agent.calls.filter((c) => roleOf(c) === 'review');
  assert.equal(finals.length, 2);
  assert.match(finals[0].brief, /DIFF base0\.\.c1/);
  assert.match(finals[0].brief, /c1 flow: T1 전체 작업/);
  const fix = fx.agent.calls.find((c) => roleOf(c) === 'fix')!;
  assert.match(fix.brief, /테스트를 더하라/);
  assert.match(finals[1].brief, /DIFF base0\.\.c2/);
  assert.match(finals[1].brief, /c2 fix: review round 1/);
  assert.deepEqual(fx.wt.commits.map((c) => c.subject), ['flow: T1 전체 작업', 'fix: review round 1']);
  assert.equal(run.steps.review.reworkCount, 1);
  const decision = run.decisions.find((d) => d.action === 'review_reject')!;
  assert.equal(decision.reworkTo, 'implement');
  assert.match(decision.comment ?? '', /테스트를 더하라/);
});

test('approve: a stale visit or artifact version, or a decision already handled, is refused', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'approve');
  const ok = { nodeId: 'approve', visit: pause.visit, action: 'approve' as const, artifactVersion: pause.artifactVersion };
  await rejectsWith(fx.engine.decide(id, { ...ok, visit: pause.visit - 1 }), 'conflict');
  await rejectsWith(fx.engine.decide(id, { ...ok, artifactVersion: pause.artifactVersion + 1 }), 'conflict');
  await rejectsWith(fx.engine.decide(id, { ...ok, nodeId: 'plan' }), 'conflict');
  await fx.engine.decide(id, ok);
  await rejectsWith(fx.engine.decide(id, ok), 'conflict');
});

test('approve: a reject needs a reason that is more than spaces, NBSP or U+3000', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  for (const comment of [undefined, '', '   ', '\u00a0', '\u3000 \n']) {
    await rejectsWith(fx.engine.decide(id, { nodeId: 'approve', visit: pause.visit, action: 'reject', comment }), 'bad_request', /사유/);
  }
  assert.equal(fx.pause(id).visit, pause.visit);
});

test('approve: reworkTo after the node or of a kind that cannot be redone is refused', async (t) => {
  const def = linearDef('review-then-approve', [
    { id: 'chat', kind: 'chat', ai: 'claude' },
    { id: 'implement', kind: 'implement', ai: 'codex' },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
    { id: 'report', kind: 'report' },
  ], [['review', 'implement'], ['approve', 'implement']]);
  const fx = setup(t, { defs: [def] });
  const { id } = await fx.start({ defId: 'review-then-approve' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  const reject = (reworkTo: string) => fx.engine.decide(id, { nodeId: 'approve', visit: pause.visit, action: 'reject', comment: '다시', reworkTo });
  await rejectsWith(reject('report'), 'bad_request');
  await rejectsWith(reject('review'), 'bad_request');
  await rejectsWith(reject('approve'), 'bad_request');
  await rejectsWith(reject('nope'), 'bad_request');
  await reject('chat');
  const run = await fx.pauseOf(id, 'chat');
  assert.equal(run.current, 'chat');
  assert.deepEqual(run.steps.implement.tasksDone, []);
});

test('approve: a reject resets the range, keeps the old artifact inactive, and the same text again is version 2 with a new visit', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const first = fx.pause(id);
  assert.ok(first.kind === 'approve');
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'plan' ? hold.promise : undefined);
  await fx.engine.decide(id, { nodeId: 'approve', visit: first.visit, action: 'reject', comment: '작업을 더 잘게 나눠라' });
  let run = await fx.until(id, (r) => r.steps.plan.status === 'running');
  assert.equal(run.steps.approve.status, 'pending');
  assert.equal(run.steps.chat.status, 'done');
  const old = run.artifacts.find((a) => a.id === first.artifactId)!;
  assert.equal(old.active, false);
  assert.equal(run.decisions.find((d) => d.action === 'reject')?.comment, '작업을 더 잘게 나눠라');
  hold.resolve({ text: PLAN_TEXT });
  await fx.pauseOf(id, 'approve');
  const second = fx.pause(id);
  assert.ok(second.kind === 'approve');
  assert.equal(second.artifactVersion, 2);
  assert.ok(second.visit > first.visit);
  const planCalls = fx.agent.calls.filter((c) => roleOf(c) === 'plan');
  assert.match(planCalls[1].brief, /작업을 더 잘게 나눠라/);
  run = fx.get(id);
  assert.equal(fx.readDoc(run.artifacts.find((a) => a.id === second.artifactId)!.file), PLAN_TEXT);
  assert.equal(fx.readDoc(old.file), PLAN_TEXT);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'approve', visit: first.visit, action: 'approve', artifactVersion: first.artifactVersion }), 'conflict');
  await rejectsWith(fx.engine.decide(id, { nodeId: 'approve', visit: second.visit, action: 'approve', artifactVersion: first.artifactVersion }), 'conflict');
  await fx.engine.decide(id, { nodeId: 'approve', visit: second.visit, action: 'approve', artifactVersion: second.artifactVersion });
  await fx.until(id, (r) => r.status === 'done');
});

test('report: artifacts, attempts, limits before and after as account values, commits and a diff summary', async (t) => {
  const def = linearDef('gemini-chat', [
    { id: 'chat', kind: 'chat', ai: 'gemini' },
    { id: 'implement', kind: 'implement', ai: 'codex' },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  fx.limitValues.gemini = { fiveHour: { usedPercent: 40, resetsAt: null }, sevenDay: { usedPercent: 20, resetsAt: null }, updatedAt: 0 };
  fx.limitValues.codex = { fiveHour: { usedPercent: 12, resetsAt: null }, updatedAt: 0 };
  const { id } = await fx.start({ defId: 'gemini-chat' });
  await fx.confirmChat(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const report = run.artifacts.find((a) => a.kind === 'report')!;
  assert.equal(path.basename(report.file), `${id}-report-v1.md`);
  const text = fx.readDoc(report.file);
  for (const a of run.artifacts.filter((x) => x.kind !== 'report')) assert.ok(text.includes(path.basename(a.file)), a.file);
  assert.match(text, /gemini-4-neon-low/);
  assert.match(text, /codex-m/);
  assert.match(text, /completed/);
  assert.match(text, /계정/);
  assert.match(text, /이 실행이 쓴 양이 아니다/);
  assert.match(text, /그룹 한도/);
  assert.match(text, /40%/);
  assert.match(text, /12%/);
  assert.match(text, /flow: T1 전체 작업/);
  assert.match(text, /1 files changed/);
});

test('docs: a junction inside the docs folder that points outside blocks writing and reading', async (t) => {
  const fx = setup(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(fx.docs, 'escape.md'), 'junction');
  assert.throws(() => writeContainedDoc(fx.docs, 'escape.md', 'x'));
  assert.throws(() => writeContainedDoc(path.join(fx.docs, 'missing'), 'a.md', 'x'));
  assert.equal(fs.existsSync(path.join(fx.docs, 'missing')), false);
  assert.equal(writeContainedDoc(fx.docs, 'ok.md', 'fine'), path.join(real(fx.docs), 'ok.md'));

  const { id } = await fx.start();
  await fx.confirmChat(id);
  const run = await fx.until(id, (r) => r.steps.chat.status === 'done');
  const art = run.artifacts[0];
  assert.equal(fx.engine.readArtifact(id, art.id), '# 설계\n대화 요약');
  assert.equal(fx.engine.readArtifact(id, 'nope-v1'), null);
  assert.equal(fx.engine.readArtifact(id, '../x'), null);
  assert.equal(fx.engine.readArtifact('../x', art.id), null);
  fs.rmSync(art.file);
  fs.symlinkSync(outside, art.file, 'junction');
  assert.equal(fx.engine.readArtifact(id, art.id), null);
});

test('docs: two runs that share the docs folder write separate files', async (t) => {
  const fx = setup(t, { extraRepos: [] });
  const repo2 = path.join(fx.root, 'repo2');
  fs.mkdirSync(repo2);
  fx.setPolicy({ repos: [{ id: 'repo', path: fx.repo }, { id: 'repo2', path: repo2 }] });
  const a = await fx.start();
  const b = await fx.start({ repoId: 'repo2' });
  await fx.confirmChat(a.id);
  await fx.confirmChat(b.id);
  const ra = await fx.until(a.id, (r) => r.steps.chat.status === 'done');
  const rb = await fx.until(b.id, (r) => r.steps.chat.status === 'done');
  assert.notEqual(ra.artifacts[0].file, rb.artifacts[0].file);
  assert.equal(path.dirname(ra.artifacts[0].file), path.dirname(rb.artifacts[0].file));
  assert.ok(fs.existsSync(ra.artifacts[0].file) && fs.existsSync(rb.artifacts[0].file));
});

test('an artifact write fails if the name already exists', (t) => {
  const fx = setup(t);
  const file = writeContainedDoc(fx.docs, 'run-design-v1.md', 'original');
  assert.throws(() => writeContainedDoc(fx.docs, 'run-design-v1.md', 'replacement'), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
});

test('a blocked per-task fix persists findings across a restart and charges one dispatched round', async (t) => {
  const fx = setup(t);
  fx.agent.script = (_req, role) => {
    if (role !== 'review') return undefined;
    fx.limitValues.codex = { fiveHour: { usedPercent: 95, resetsAt: null }, updatedAt: 0 };
    return REJECT('Retain this finding', 'The fix needs this exact detail');
  };
  const { id } = await fx.start({ defId: 'sdd', startKind: 'write' });
  await fx.approve(id);
  const waiting = await fx.pauseOf(id, 'limit_wait');
  assert.equal(waiting.steps.implement.taskRework.T1.count, 0);
  assert.equal(waiting.steps.implement.taskRework.T1.pendingFix?.findings[0].title, 'Retain this finding');
  await fx.engine.stop();
  const resumed = fx.restart();
  resumed.wt.head = fx.wt.head;
  await resumed.engine.recover();
  await resumed.engine.resolve(id, 'implement', 'recheck');
  const finished = await resumed.until(id, (r) => r.status === 'done');
  assert.equal(roleOf(resumed.agent.calls[0]), 'fix');
  assert.match(resumed.agent.calls[0].brief, /The fix needs this exact detail/);
  assert.equal(finished.steps.implement.taskRework.T1.count, 1);
  assert.equal(finished.steps.implement.taskRework.T1.pendingFix, undefined);
});

test('per-task review retains its original base after a commit made before checkpoint persistence', async (t) => {
  const fx = setup(t);
  const held = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => role === 'implement' ? held.promise : undefined;
  const { id } = await fx.start({ defId: 'sdd', startKind: 'write' });
  await fx.approve(id);
  await fx.waitFor(() => fx.agent.roles().includes('implement'));
  const run = fx.get(id);
  const crashed = { ...run, steps: structuredClone(run.steps) };
  crashed.steps.implement.attempts[0].termination = 'confirmed';
  held.resolve({ status: 'interrupted' });
  await fx.engine.stop();
  fs.writeFileSync(path.join(fx.runsDir, id + '.json'), JSON.stringify(crashed));
  const resumed = fx.restart();
  resumed.wt.head = 'commit-from-before-restart';
  resumed.wt.nothingToCommit = true;
  resumed.wt.commits.push({ hash: resumed.wt.head, subject: 'earlier task change' });
  await resumed.engine.recover();
  await resumed.engine.resolve(id, 'implement', 'retry');
  await resumed.waitFor(() => resumed.agent.roles().includes('review'));
  const review = resumed.agent.calls.find((req) => roleOf(req) === 'review')!;
  assert.match(review.brief, /DIFF base0\.\.commit-from-before-restart/);
  await resumed.until(id, (r) => r.status === 'done');
});

test('review briefs keep short diffs and provide the complete range and metadata for oversized diffs', async (t) => {
  const fx = setup(t);
  const huge = 'large-change\n'.repeat(4_000) + 'end-of-diff';
  let calls = 0;
  fx.wt.diffRange = async () => calls++ === 0 ? huge : 'short-diff';
  const { id } = await fx.start({ defId: 'sdd', startKind: 'write' });
  await fx.approve(id);
  await fx.until(id, (r) => r.status === 'done');
  const reviews = fx.agent.calls.filter((req) => roleOf(req) === 'review').map((req) => req.brief);
  assert.match(reviews[0], /git stat/);
  assert.match(reviews[0], /file-one\.txt\nfile-two\.txt/);
  assert.match(reviews[0], /git diff --binary --no-ext-diff --no-textconv base0 c1 --/);
  assert.match(reviews[0], /large-change/);
  assert.doesNotMatch(reviews[0], /end-of-diff/);
  assert.match(reviews[1], /\nshort-diff\n/);
  assert.doesNotMatch(reviews[1], /git diff/);
});

test('a review with no step to go back to hands its findings on', async (t) => {
  const def = {
    ...linearDef('review-only', [{ id: 'write', kind: 'write' }, { id: 'review', kind: 'review' }, { id: 'report', kind: 'report' }]),
    conductor: { roles: [{ ai: 'claude' as const }] },
  };
  for (const node of def.nodes) if (node.kind !== 'report') node.ai = 'claude';
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (_req, role) => (role === 'review' ? REJECT() : undefined);
  const { id } = await fx.start({ defId: 'review-only' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(run.steps.review.status, 'done');
  assert.equal(run.steps.review.reworkCount, 0);
  assert.deepEqual(fx.agent.roles(), ['write', 'review']);
  assert.deepEqual(run.decisions, []);
  const doc = run.artifacts.find((a) => a.nodeId === 'review')!;
  assert.match(fx.readDoc(doc.file), /이 부분을 고쳐라/);
});

const afterDesign = (id: string, rest: Parameters<typeof linearDef>[1], rejects?: Parameters<typeof linearDef>[2]) =>
  linearDef(id, [{ id: 'design', kind: 'write', ai: 'claude' }, ...rest], rejects);
const DESIGN = '# 설계 본문\n파랗게 만든다';

test('approve: the plan is what a person approves, with the review next to it', async (t) => {
  const fx = setup(t, { defs: [linearDef('reviewed', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'check', kind: 'review', ai: 'codex' },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex' },
  ], [['approve', 'plan']])] });
  const run = await fx.start({ defId: 'reviewed' });
  await fx.pauseOf(run.id, 'approve');
  const pause = fx.pause(run.id);
  assert.ok(pause.kind === 'approve');
  assert.equal(pause.artifactId, 'plan-v1');
  assert.deepEqual(pause.reviews, ['check-v1']);
  assert.deepEqual(pause.tasks?.map((x) => x.id), ['T1', 'T2']);
});

test('approve: without a review nothing else is shown', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  assert.equal('reviews' in fx.pause(id), false);
});

test('the step after a review gets the work and every review of it', async (t) => {
  const fx = setup(t, { defs: [afterDesign('two-reviews', [
    { id: 'first', kind: 'review', ai: 'codex' },
    { id: 'second', kind: 'review', ai: 'codex' },
    { id: 'draft', kind: 'write', ai: 'claude' },
  ])] });
  let reviews = 0;
  fx.agent.script = (req, role) => {
    if (role === 'review') return REJECT(`검토 지적 ${++reviews}`);
    return role === 'write' && reviews === 0 ? { text: DESIGN } : undefined;
  };
  const { id } = await fx.start({ defId: 'two-reviews' });
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['write', 'review', 'review', 'write']);
  const [, , second, draft] = fx.agent.calls;
  assert.ok(second.brief.includes(`# 직전 산출물: design v1\n${DESIGN}`), second.brief);
  assert.ok(second.brief.includes('# 검토 결과: first v1\n'), second.brief);
  assert.ok(draft.brief.includes(`# 직전 산출물: design v1\n${DESIGN}\n\n# 검토 결과: first v1\n`), draft.brief);
  assert.ok(draft.brief.includes('# 검토 결과: second v1\n'), draft.brief);
  assert.match(draft.brief, /검토 지적 1[\s\S]*# 검토 결과: second v1[\s\S]*검토 지적 2/);
});

test('without a plan the design is built, not its review', async (t) => {
  const fx = setup(t, { defs: [afterDesign('review-then-build', [
    { id: 'check', kind: 'review', ai: 'codex' },
    { id: 'implement', kind: 'implement', ai: 'codex' },
  ])] });
  fx.agent.script = (_req, role) => (role === 'review' ? REJECT('검토에서만 나오는 말') : role === 'write' ? { text: DESIGN } : undefined);
  const { id } = await fx.start({ defId: 'review-then-build' });
  await fx.until(id, (r) => r.status === 'done');
  const brief = fx.agent.calls.find((c) => roleOf(c) === 'implement')!.brief;
  const task = brief.slice(brief.indexOf('# 작업 T1'));
  assert.ok(task.startsWith(`# 작업 T1: 전체 작업\n${DESIGN}`), task);
  assert.equal(task.includes('검토에서만 나오는 말'), false, task);
});

test('review results alone are not work', async (t) => {
  const fx = setup(t, { defs: [afterDesign('review-only-left', [
    { id: 'check', kind: 'review', ai: 'codex' },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'design' } },
  ], [['approve', 'design']])] });
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'review' ? hold.promise : undefined);
  const { id } = await fx.start({ defId: 'review-only-left' });
  await fx.waitFor(() => fx.agent.roles().includes('review'));
  fx.store.update(id, (r) => { r.artifacts.find((a) => a.nodeId === 'design')!.active = false; });
  hold.resolve({});
  const run = await fx.pauseOf(id, 'failure');
  assert.equal(run.artifacts.some((a) => a.active && a.nodeId === 'check'), true);
  assert.equal(workBefore(run, 'approve'), null);
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.error === '승인할 산출물이 없음', JSON.stringify(pause));
});

const PLAN_REVIEW = linearDef('plan-review', [
  { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
  { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', more: [[{ ai: 'claude' }]] } },
  { id: 'implement', kind: 'implement', ai: 'codex' },
], [['check', 'plan']]);
const BUSY = { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 0 };
const PASS = { structured: { verdict: 'pass', findings: [] } };
const reviewsBy = (fx: { agent: FakeAgent }) => fx.agent.calls.filter((c) => roleOf(c) === 'review').map((c) => c.ai).toSorted();
const ruling = (...rulings: Array<[string, 'fix' | 'keep' | 'ask']>) => ({
  text: JSON.stringify({ rulings: rulings.map(([id, action]) => ({ id, action, reason: `${id} 이유`, dupOf: '' })), summary: '판정 요약' }),
});
const conducted = (def: ReturnType<typeof linearDef>, id: string) => ({ ...structuredClone(def), id, conductor: { roles: [{ ai: 'claude' as const }] } });

test('review: a rejected plan is written again with the findings, then reviewed again', async (t) => {
  const fx = setup(t, { defs: [PLAN_REVIEW] });
  let reviews = 0;
  fx.agent.script = (_req, role) => {
    if (role !== 'review') return undefined;
    reviews += 1;
    return reviews === 1 ? REJECT('빠진 작업', 'd') : PASS;
  };
  const run = await fx.start({ defId: 'plan-review' });
  const done = await fx.until(run.id, (r) => r.status === 'done');
  assert.equal(reviews, 4);
  assert.equal(done.steps.check.reworkCount, 1);
  const plans = fx.agent.calls.filter((c) => roleOf(c) === 'plan');
  assert.equal(plans.length, 2);
  assert.match(plans[1].brief, /빠진 작업/);
  assert.deepEqual(done.artifacts.filter((a) => a.nodeId === 'plan').map((a) => a.active), [false, true]);
  assert.deepEqual(done.artifacts.filter((a) => a.nodeId === 'check').map((a) => [a.version, a.active]), [[1, false], [2, true]]);
});

test('review: reviewers run at the same time and all must answer', async (t) => {
  const fx = setup(t, { defs: [PLAN_REVIEW] });
  const holds = { codex: deferred<Partial<AgentResult>>(), claude: deferred<Partial<AgentResult>>() };
  fx.agent.script = (req, role) => (role === 'review' ? holds[req.ai as 'codex' | 'claude'].promise : undefined);
  const { id } = await fx.start({ defId: 'plan-review' });
  await fx.waitFor(() => reviewsBy(fx).length === 2);
  holds.codex.resolve(PASS);
  const waiting = await fx.until(id, (r) => r.steps.check.reviewRounds?.['']?.results[0] != null);
  await settle();
  assert.equal(fx.get(id).steps.check.status, 'running');
  assert.equal(waiting.steps.check.reviewRounds?.[''].results[1], null);
  assert.equal(waiting.artifacts.some((a) => a.nodeId === 'check'), false);
  holds.claude.resolve(PASS);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(reviewsBy(fx), ['claude', 'codex']);
  assert.deepEqual(run.steps.check.attempts.map((a) => [a.role, a.reviewer]), [['review', 0], ['review', 1]]);
});

test('review: a retry calls only the reviewer that failed', async (t) => {
  const failing = (fx: ReturnType<typeof setup>) => {
    let failed = false;
    fx.agent.script = (req, role) => {
      if (role !== 'review' || req.ai !== 'claude' || failed) return undefined;
      failed = true;
      return FAIL('끊김');
    };
  };
  const retried = setup(t, { defs: [PLAN_REVIEW] });
  failing(retried);
  const a = await retried.start({ defId: 'plan-review' });
  await retried.pauseOf(a.id, 'failure');
  await retried.engine.resolve(a.id, 'check', 'retry');
  await retried.until(a.id, (r) => r.status === 'done');
  assert.deepEqual(reviewsBy(retried), ['claude', 'claude', 'codex']);

  const limited = setup(t, { defs: [PLAN_REVIEW] });
  limited.agent.script = (_req, role) => {
    if (role === 'plan') limited.limitValues.claude = BUSY;
    return undefined;
  };
  const b = await limited.start({ defId: 'plan-review' });
  await limited.pauseOf(b.id, 'limit_wait');
  assert.deepEqual(reviewsBy(limited), ['codex']);
  limited.limitValues.claude = null;
  await limited.engine.resolve(b.id, 'check', 'recheck');
  await limited.until(b.id, (r) => r.status === 'done');
  assert.deepEqual(reviewsBy(limited), ['claude', 'codex']);

  const stopped = setup(t, { defs: [PLAN_REVIEW] });
  failing(stopped);
  const c = await stopped.start({ defId: 'plan-review' });
  await stopped.pauseOf(c.id, 'failure');
  await stopped.engine.stop();
  const again = stopped.restart();
  await again.engine.recover();
  await again.engine.resolve(c.id, 'check', 'retry');
  await again.until(c.id, (r) => r.status === 'done');
  assert.deepEqual(reviewsBy(again), ['claude']);
});

test('review: a retry after the worktree changed asks every reviewer again', async (t) => {
  for (const [changed, expected] of [[false, ['claude', 'claude', 'codex']], [true, ['claude', 'claude', 'codex', 'codex']]] as const) {
    const fx = setup(t, { defs: [linearDef('code-review', [
      { id: 'implement', kind: 'implement', ai: 'codex' },
      { id: 'check', kind: 'review', ai: 'codex', review: { more: [[{ ai: 'claude' }]] } },
    ])] });
    let failed = false;
    fx.agent.script = (req, role) => {
      if (role !== 'review' || req.ai !== 'claude' || failed) return undefined;
      failed = true;
      return FAIL('끊김');
    };
    const { id } = await fx.start({ defId: 'code-review' });
    await fx.pauseOf(id, 'failure');
    const head = fx.wt.head;
    fx.wt.dirty = changed;
    await fx.engine.resolve(id, 'check', 'retry');
    await fx.until(id, (r) => r.status === 'done');
    assert.equal(fx.wt.head, head);
    assert.deepEqual(reviewsBy(fx), expected);
  }
});

test('review: a change beyond the shown part of the diff asks every reviewer again', async (t) => {
  const fx = setup(t, { defs: [linearDef('long-review', [
    { id: 'implement', kind: 'implement', ai: 'codex' },
    { id: 'check', kind: 'review', ai: 'codex', review: { more: [[{ ai: 'claude' }]] } },
  ])] });
  let failed = false;
  fx.agent.script = (req, role) => {
    if (role === 'implement') fx.wt.uncommitted = `${'x'.repeat(REVIEW_DIFF_LIMIT + 100)}old`;
    if (role !== 'review' || req.ai !== 'claude' || failed) return undefined;
    failed = true;
    return FAIL('끊김');
  };
  const { id } = await fx.start({ defId: 'long-review' });
  await fx.pauseOf(id, 'failure');
  fx.wt.uncommitted = fx.wt.uncommitted.replace('old', 'new');
  await fx.engine.resolve(id, 'check', 'retry');
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(reviewsBy(fx), ['claude', 'claude', 'codex', 'codex']);
  const [first, , again] = fx.agent.calls.filter((c) => roleOf(c) === 'review').map((c) => c.brief);
  assert.equal(again, first, 'the brief itself does not show the change');
});

test('review: a rework that changes nothing is still reviewed again', async (t) => {
  const fx = setup(t, { defs: [linearDef('code-rework', [
    { id: 'implement', kind: 'implement', ai: 'codex' },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
  ], [['check', 'implement']])] });
  fx.wt.nothingToCommit = true;
  fx.agent.script = (_req, role) => (role === 'review' && reviewsBy(fx).length === 1 ? REJECT() : undefined);
  const { id } = await fx.start({ defId: 'code-rework' });
  await fx.until(id, (r) => r.status === 'done');
  assert.equal(reviewsBy(fx).length, 2);
});

const THREE_REVIEWERS = linearDef('three-reviewers', [
  { id: 'plan', kind: 'write', ai: 'claude' },
  { id: 'check', kind: 'review', ai: 'codex', review: { more: [[{ ai: 'gemini' }], [{ ai: 'claude' }]] } },
]);

const CODEX_ROLE = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const CLAUDE_ROLE = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const GEMINI_ROLE = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;
const busyUntil = (resetsAt: number) => ({ fiveHour: { usedPercent: 90, resetsAt }, updatedAt: 0 });

// The next limit wait of the step after the given visit.
async function nextWait(fx: ReturnType<typeof setup>, id: string, nodeId: string, after = 0) {
  const run = await fx.until(id, (r) => r.steps[nodeId].pause?.kind === 'limit_wait' && r.steps[nodeId].pause.visit > after);
  const pause = run.steps[nodeId].pause!;
  assert.ok(pause.kind === 'limit_wait');
  return pause;
}

test('a waiting reviewer is handed to another model for the rest of the step', async (t) => {
  const fx = setup(t, { defs: [PLAN_REVIEW] });
  fx.limitValues.codex = BUSY;
  let reviews = 0;
  fx.agent.script = (_req, role) => (role === 'review' && ++reviews === 1 ? REJECT('빠진 작업') : undefined);
  const { id } = await fx.start({ defId: 'plan-review' });
  await fx.pauseOf(id, 'limit_wait');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'limit_wait');
  assert.deepEqual(pause.blocked, [{ roles: [{ ai: 'codex', model: 'codex-m', effort: 'high' }], writes: false }]);
  await fx.engine.chooseLimit(id, 'check', { visit: pause.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });

  // The implementation has the same list, and the choice made for the review does not reach it.
  const next = await fx.until(id, (r) => r.steps.implement.pause?.kind === 'limit_wait');
  const calls = next.steps.check.attempts.map((a) => [a.ai, a.insteadOf?.model]);
  assert.deepEqual(calls.slice(0, 2), [['claude', undefined], ['gemini', 'codex-m']]);
  assert.deepEqual(calls.slice(2).toSorted(), [['claude', undefined], ['gemini', 'codex-m']]);
  assert.deepEqual(next.definition.nodes.find((n) => n.id === 'check')!.roles, [{ ai: 'codex', model: 'codex-m', effort: 'high' }]);
  assert.deepEqual(next.decisions.filter((d) => d.action === 'use_model').map((d) => d.detail), ['codex-m high → gemini-4-neon-low']);
  assert.deepEqual(new RunStore(fx.runsDir).get(id), fx.get(id));
});

test('two blocked reviewers show in one wait and only the picked one goes on', async (t) => {
  const fx = setup(t, { defs: [PLAN_REVIEW] });
  fx.agent.script = (_req, role) => {
    if (role === 'plan') Object.assign(fx.limitValues, { codex: busyUntil(9_000_000), claude: busyUntil(5_000_000) });
    return undefined;
  };
  const { id } = await fx.start({ defId: 'plan-review' });
  const first = await nextWait(fx, id, 'check');
  assert.equal(first.ai, 'codex');
  assert.equal(first.reason, 'codex-m high: Codex 5시간 90% 사용 / claude-m low: Claude 5시간 90% 사용');
  assert.equal(first.threshold, '5시간 사용 80% 이상이면 차단');
  assert.equal(first.resetsAt, 5_000_000);
  assert.deepEqual(first.blocked, [{ roles: [CODEX_ROLE], writes: false }, { roles: [CLAUDE_ROLE], writes: false }]);

  await fx.engine.chooseLimit(id, 'check', { visit: first.visit, action: 'use', picks: [{ list: 1, role: GEMINI_ROLE }] });
  const second = await nextWait(fx, id, 'check', first.visit);
  assert.deepEqual(second.blocked, [{ roles: [CODEX_ROLE], writes: false }]);
  assert.equal(second.resetsAt, 9_000_000);
  assert.deepEqual(fx.get(id).steps.check.attempts.map((a) => [a.ai, a.reviewer, a.insteadOf?.model]), [['gemini', 1, 'claude-m']]);
});

test('reviewers with the same list are both handed over', async (t) => {
  const fx = setup(t, { defs: [linearDef('twins', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { more: [[{ ai: 'codex' }]] } },
  ])] });
  fx.limitValues.codex = BUSY;
  const { id } = await fx.start({ defId: 'twins' });
  const pause = await nextWait(fx, id, 'check');
  assert.deepEqual(pause.blocked, [{ roles: [CODEX_ROLE], writes: false }]);
  await fx.engine.chooseLimit(id, 'check', { visit: pause.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.check.attempts.map((a) => [a.ai, a.insteadOf?.model]), [['gemini', 'codex-m'], ['gemini', 'codex-m']]);
});

const DRAFT = linearDef('draft-only', [{ id: 'draft', kind: 'write', roles: [CODEX_ROLE, CLAUDE_ROLE] }, { id: 'report', kind: 'report' }]);

test('ignoring calls the head of the list past the percentage', async (t) => {
  const fx = setup(t, { defs: [DRAFT] });
  Object.assign(fx.limitValues, { codex: BUSY, claude: BUSY });
  const { id } = await fx.start({ defId: 'draft-only' });
  const pause = await nextWait(fx, id, 'draft');
  assert.deepEqual(pause.blocked, [{ roles: [CODEX_ROLE, CLAUDE_ROLE], writes: false }]);
  await fx.engine.chooseLimit(id, 'draft', { visit: pause.visit, action: 'ignore' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [attempt, ...rest] = run.steps.draft.attempts;
  assert.deepEqual(rest, []);
  assert.deepEqual([attempt.ai, attempt.roleIndex, attempt.ignoredLimit, attempt.insteadOf, attempt.fellBack], ['codex', 0, true, undefined, undefined]);
  assert.equal(attempt.limitBefore?.limits?.fiveHour?.usedPercent, 90);
  assert.deepEqual(run.decisions.map((d) => [d.nodeId, d.visit, d.action, d.detail, d.active]), [['draft', pause.visit, 'ignore_limit', 'codex-m high', true]]);
});

test('ignoring after a pick calls the picked model, and a new pick ends the ignoring', async (t) => {
  const fx = setup(t, { defs: [linearDef('two-visits', [
    { id: 'plan', kind: 'write', roles: [CODEX_ROLE] },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']])] });
  Object.assign(fx.limitValues, { codex: BUSY, gemini: BUSY });
  const { id } = await fx.start({ defId: 'two-visits' });
  const overrides = () => fx.get(id).steps.plan.overrides?.map((o) => [o.use?.model, o.ignoreLimit]);
  const first = await nextWait(fx, id, 'plan');
  await fx.engine.chooseLimit(id, 'plan', { visit: first.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
  const second = await nextWait(fx, id, 'plan', first.visit);
  assert.equal(second.ai, 'gemini');
  assert.deepEqual(second.blocked, [{ roles: [CODEX_ROLE], writes: false }]);
  assert.deepEqual(overrides(), [['gemini-4-neon-low', undefined]]);
  await fx.engine.chooseLimit(id, 'plan', { visit: second.visit, action: 'ignore' });
  const drafted = await fx.pauseOf(id, 'approve');
  assert.deepEqual(overrides(), [['gemini-4-neon-low', true]]);
  assert.deepEqual(drafted.steps.plan.attempts.map((a) => [a.ai, a.insteadOf?.model, a.ignoredLimit]), [['gemini', 'codex-m', true]]);
  assert.deepEqual(drafted.decisions.map((d) => d.detail), ['codex-m high → gemini-4-neon-low', 'gemini-4-neon-low']);

  // A redo of the step keeps the choice, so only a wait saved by hand lets the person pick again here.
  fx.store.update(id, (r) => {
    r.pauseSeq += 1;
    r.current = 'plan';
    delete r.steps.approve.pause;
    r.steps.approve.status = 'pending';
    r.steps.plan.status = 'limit_wait';
    r.steps.plan.pause = { visit: r.pauseSeq, kind: 'limit_wait', ai: 'gemini', reason: 'r', threshold: 't', resetsAt: null, blocked: second.blocked };
  });
  await fx.engine.chooseLimit(id, 'plan', { visit: fx.pause(id).visit, action: 'use', picks: [{ list: 0, role: CLAUDE_ROLE }] });
  const again = await fx.until(id, (r) => r.steps.plan.attempts.length === 2 && r.steps.approve.pause?.kind === 'approve');
  assert.deepEqual(overrides(), [['claude-m', undefined]]);
  const last = again.steps.plan.attempts[1];
  assert.deepEqual([last.ai, last.insteadOf?.model, last.ignoredLimit], ['claude', 'codex-m', undefined]);
});

test('a redo of the step keeps the picked model', async (t) => {
  const fx = setup(t, { defs: [linearDef('redo', [
    { id: 'plan', kind: 'write', roles: [CODEX_ROLE] },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']])] });
  fx.limitValues.codex = BUSY;
  const { id } = await fx.start({ defId: 'redo' });
  const wait = await nextWait(fx, id, 'plan');
  await fx.engine.chooseLimit(id, 'plan', { visit: wait.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
  await fx.pauseOf(id, 'approve');
  await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시' });
  const run = await fx.until(id, (r) => r.steps.plan.attempts.length === 2 && r.steps.approve.pause?.kind === 'approve');
  assert.deepEqual(run.steps.plan.attempts.map((a) => a.ai), ['gemini', 'gemini']);
  assert.equal(fx.agent.calls[1].threadRef?.id, 'thread-0');
});

test('a conductor over its limit is not handed over', async (t) => {
  const def = {
    ...linearDef('same-list', [
      { id: 'plan', kind: 'write', ai: 'claude' },
      { id: 'check', kind: 'review', roles: [CODEX_ROLE], review: { reworkTo: 'plan' } },
    ], [['check', 'plan']]),
    conductor: { roles: [CODEX_ROLE] },
  };
  for (const action of ['use', 'ignore'] as const) {
    const fx = setup(t, { defs: [def] });
    fx.limitValues.codex = BUSY;
    fx.agent.script = (_req, role) => (role === 'review' ? REJECT() : undefined);
    const { id } = await fx.start({ defId: 'same-list' });
    const { visit } = await nextWait(fx, id, 'check');
    await fx.engine.chooseLimit(id, 'check', action === 'use' ? { visit, action, picks: [{ list: 0, role: GEMINI_ROLE }] } : { visit, action });
    await fx.pauseOf(id, 'conductor_ask');
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'conductor_ask' && /지휘자 판정 실패: codex-m high: Codex 5시간 90% 사용/.test(pause.summary), JSON.stringify(pause));
    assert.deepEqual(fx.agent.roles(), ['write', 'review']);
    assert.equal(fx.agent.calls[1].ai, action === 'use' ? 'gemini' : 'codex');
  }
});

test('a permission stop is shown before the limit wait of another reviewer', async (t) => {
  const fx = setup(t, {
    defs: [THREE_REVIEWERS],
    limitsFor: (ai) => {
      // Turned off while its own limit is read, so the review step itself was still allowed to start.
      if (ai === 'gemini') fx.setPolicy({ disabledAis: ['gemini'] });
      return ai === 'codex' ? BUSY : null;
    },
  });
  const { id } = await fx.start({ defId: 'three-reviewers' });
  const run = await fx.until(id, (r) => r.steps.check.pause !== undefined);
  const pause = run.steps.check.pause!;
  assert.ok(pause.kind === 'failure' && pause.permission === true && /gemini/.test(pause.error), JSON.stringify(pause));
});

test('a reviewer that failed past the limit is not hidden by one that waits', async (t) => {
  const fx = setup(t, { defs: [THREE_REVIEWERS] });
  fx.limitValues.codex = BUSY;
  // Gemini fails beside the first wait, so it is called again and by then is over its own limit.
  fx.agent.script = (req, role) => (role === 'review' && req.ai !== 'claude' ? FAIL('boom') : undefined);
  const { id } = await fx.start({ defId: 'three-reviewers' });
  const { visit } = await nextWait(fx, id, 'check');
  fx.limitValues.gemini = BUSY;
  await fx.engine.chooseLimit(id, 'check', { visit, action: 'ignore' });
  const run = await fx.until(id, (r) => r.steps.check.pause !== undefined && r.steps.check.pause.visit > visit);
  assert.deepEqual(run.steps.check.pause, {
    visit: run.steps.check.pause!.visit, since: run.steps.check.pause!.since, kind: 'failure', person: true, error: '한도를 무시하고 부른 호출이 실패함: boom',
  });
  assert.deepEqual(reviewsBy(fx), ['claude', 'codex', 'gemini']);
});

test('the report says who worked instead of whom', async (t) => {
  const fx = setup(t, { defs: [linearDef('told', [
    { id: 'draft', kind: 'write', roles: [CODEX_ROLE] },
    { id: 'final', kind: 'write', roles: [CLAUDE_ROLE] },
    { id: 'report', kind: 'report' },
  ])] });
  Object.assign(fx.limitValues, { codex: BUSY, gemini: BUSY });
  const { id } = await fx.start({ defId: 'told' });
  const first = await nextWait(fx, id, 'draft');
  await fx.engine.chooseLimit(id, 'draft', { visit: first.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
  const second = await nextWait(fx, id, 'draft', first.visit);
  await fx.engine.chooseLimit(id, 'draft', { visit: second.visit, action: 'ignore' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const text = fx.readDoc(run.artifacts.find((a) => a.kind === 'report')!.file);
  const section = (nodeId: string) => text.slice(text.indexOf(`(${nodeId}): done`)).split('\n### ')[0].split('\n## ')[0];
  assert.ok(section('draft').endsWith([
    ' |', '', '- 호출 1: 한도 때문에 codex-m high 대신 gemini-4-neon-low(사용자)', '- 호출 1: 한도 기준을 무시하고 부름(사용자)', '',
  ].join('\n')), section('draft'));
  assert.doesNotMatch(section('final'), /- 호출/);
});

// One reviewer answers, one is over its limit and the first call of the last one ends without its end being confirmed.
async function mixedRound(t: Parameters<typeof setup>[0], first: Partial<AgentResult>, onFail?: { mode: 'skip' } | { mode: 'retry'; times: number }) {
  const def = structuredClone(THREE_REVIEWERS);
  if (onFail) def.nodes[1].onFail = onFail;
  const fx = setup(t, { defs: [def], confirmEnded: async () => 'unknown' });
  fx.limitValues.gemini = BUSY;
  let called = false;
  fx.agent.script = (req, role) => {
    if (role !== 'review' || req.ai !== 'claude' || called) return undefined;
    called = true;
    req.onHandle({ kind: 'process', pid: 7, parentPid: 1, creationTime: 'c' });
    return { ...first, terminationConfirmed: false };
  };
  const { id } = await fx.start({ defId: 'three-reviewers' });
  await fx.until(id, (r) => r.steps.check.pause !== undefined);
  return { fx, id };
}

test('review: a reviewer whose last call may still run stops the step as a failure, not a limit wait', async (t) => {
  for (const onFail of [undefined, { mode: 'retry', times: 2 }, { mode: 'skip' }] as const) {
    const { fx, id } = await mixedRound(t, FAIL('끊김'), onFail);
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'failure' && /끊김/.test(pause.error), JSON.stringify(pause));
    assert.equal(fx.get(id).steps.check.status, 'failed');
    fx.limitValues.gemini = null;
    const refused = /이전 AI 호출의 종료를 확인하지 못함\(check 호출 \d\)/;
    await rejectsWith(fx.engine.resolve(id, 'check', 'retry'), 'conflict', refused);
    await rejectsWith(fx.engine.resolve(id, 'check', 'skip'), 'conflict', refused);
    await fx.engine.resolve(id, 'check', 'recheck');
    await rejectsWith(fx.engine.resolve(id, 'check', 'retry'), 'conflict', refused);
    await settle();
    assert.deepEqual(reviewsBy(fx), ['claude', 'codex']);
    assert.deepEqual(fx.get(id).steps.check.reviewRounds?.[''].results.map((r) => r?.by), ['codex-m high', undefined, undefined]);

    fx.termination.confirmEnded = async () => 'ended';
    await fx.engine.resolve(id, 'check', 'recheck');
    await fx.engine.resolve(id, 'check', 'retry');
    await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(reviewsBy(fx), ['claude', 'claude', 'codex', 'gemini']);
  }
});

test('review: an answer whose call may still run also stops a limited round as a failure', async (t) => {
  const { fx, id } = await mixedRound(t, {});
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.error === '이전 AI 호출의 종료를 확인하지 못함', JSON.stringify(pause));
  fx.limitValues.gemini = null;
  fx.termination.confirmEnded = async () => 'ended';
  await fx.engine.resolve(id, 'check', 'recheck');
  await fx.engine.resolve(id, 'check', 'retry');
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(reviewsBy(fx), ['claude', 'codex', 'gemini']);
});

const CONDUCTED_APPROVAL = conducted(linearDef('conducted-approval', [
  { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
  { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', more: [[{ ai: 'claude' }]] } },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  { id: 'implement', kind: 'implement', ai: 'codex' },
], [['check', 'plan'], ['approve', 'plan']]), 'conducted-approval');

test('review: a restart while the conductor rules keeps one review document', async (t) => {
  const fx = setup(t, { defs: [CONDUCTED_APPROVAL] });
  fx.agent.script = (req, role) => {
    if (role === 'conductor') return FakeAgent.untilAborted(req);
    return role === 'review' ? REJECT('지적') : undefined;
  };
  const { id } = await fx.start({ defId: 'conducted-approval' });
  await fx.waitFor(() => fx.agent.roles().includes('conductor'));
  await fx.engine.stop();
  const again = fx.restart();
  again.agent.script = (_req, role) => (role === 'conductor' ? ruling(['F1', 'keep'], ['F2', 'keep']) : undefined);
  await again.engine.recover();
  await again.engine.resolve(id, 'check', 'retry');
  const run = await again.pauseOf(id, 'approve');
  assert.deepEqual(again.agent.roles(), ['conductor']);
  assert.deepEqual(run.artifacts.filter((a) => a.nodeId === 'check').map((a) => [a.id, a.active]), [['check-v1', true]]);
  const pause = again.pause(id);
  assert.ok(pause.kind === 'approve');
  assert.deepEqual(pause.reviews, ['check-v1']);
});

test('review: another result in the same visit replaces the review document', async (t) => {
  const def = conducted(linearDef('conducted-code', [
    { id: 'implement', kind: 'implement', ai: 'codex' },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
  ], [['check', 'implement']]), 'conducted-code');
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (role === 'conductor') return req.brief.includes('리뷰 지적 판정') ? FakeAgent.untilAborted(req) : undefined;
    return role === 'review' ? REJECT('첫 지적') : undefined;
  };
  const { id } = await fx.start({ defId: 'conducted-code' });
  await fx.waitFor(() => fx.get(id).artifacts.some((a) => a.nodeId === 'check'));
  await fx.engine.stop();
  // The restarted fake worktree is at another HEAD, so the reviewer is asked again.
  const again = fx.restart();
  again.agent.script = (_req, role) => (role === 'conductor' ? ruling(['F1', 'keep']) : role === 'review' ? REJECT('다른 지적') : undefined);
  await again.engine.recover();
  await again.engine.resolve(id, 'check', 'retry');
  const run = await again.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.artifacts.filter((a) => a.nodeId === 'check').map((a) => [a.id, a.active]), [['check-v1', false], ['check-v2', true]]);
});

test('review: a new round that fails leaves no document of the old one', async (t) => {
  for (const changed of [true, false]) {
    const fx = setup(t, { defs: [conducted(linearDef('superseded', [
      { id: 'implement', kind: 'implement', ai: 'codex' },
      { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
      { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
    ], [['check', 'implement'], ['approve', 'implement']]), 'superseded')] });
    fx.agent.script = (req, role) => {
      if (role === 'conductor') return req.brief.includes('리뷰 지적 판정') ? FakeAgent.untilAborted(req) : undefined;
      return role === 'review' ? REJECT('첫 지적') : undefined;
    };
    const { id } = await fx.start({ defId: 'superseded' });
    await fx.waitFor(() => fx.get(id).artifacts.some((a) => a.nodeId === 'check'));
    await fx.engine.stop();
    const again = fx.restart();
    again.wt.head = fx.wt.head;
    again.wt.dirty = changed;
    again.agent.script = (_req, role) => (role === 'review' ? FAIL('끊김') : role === 'conductor' ? ruling(['F1', 'keep']) : undefined);
    await again.engine.recover();
    await again.engine.resolve(id, 'check', 'retry');
    if (changed) {
      await again.pauseOf(id, 'failure');
      await again.engine.resolve(id, 'check', 'skip');
    }
    const run = await again.pauseOf(id, 'approve');
    const pause = again.pause(id);
    assert.ok(pause.kind === 'approve');
    assert.deepEqual(pause.reviews, changed ? undefined : ['check-v1']);
    assert.deepEqual(run.artifacts.filter((a) => a.nodeId === 'check').map((a) => [a.id, a.active]), [['check-v1', !changed]]);
  }
});

const REFUSED = [{ tool: 'run_command', detail: 'permission check failed' }];

test('an unusable answer after a refused tool names the tool, a usable one passes', async (t) => {
  const def = (id: string) => linearDef(id, [{ id: 'design', kind: 'write', ai: 'claude' }, { id: 'check', kind: 'review', ai: 'codex' }]);
  const stderr = { tool: null, detail: 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.' };
  for (const [at, reply, error] of [
    ['write', { text: '', denied: REFUSED }, '거부된 도구를 쓰려 함: run_command (AI 답이 비어 있음)'],
    ['review', { text: null, structured: null, denied: [...REFUSED, ...REFUSED] }, '거부된 도구를 쓰려 함: run_command (리뷰 응답이 {verdict, findings} 형식이 아님)'],
    ['review', { text: null, structured: null, denied: [stderr] }, '거부된 도구를 쓰려 함: command (리뷰 응답이 {verdict, findings} 형식이 아님)'],
  ] as const) {
    const fx = setup(t, { defs: [conducted(def('refused'), 'refused')] });
    fx.agent.script = (_req, role) => (role === at ? { ...reply, denied: [...reply.denied] } : undefined);
    const { id } = await fx.start({ defId: 'refused' });
    const run = await fx.until(id, (r) => Object.values(r.steps).some((s) => s.pause?.kind === 'failure' && s.pause.opinion !== undefined));
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'failure');
    assert.equal(pause.error, error);
    assert.equal(run.steps[run.current!].attempts.find((a) => a.role !== 'conductor')!.error, error);
    const question = fx.agent.calls.find((c) => roleOf(c) === 'conductor')!.brief;
    assert.ok(question.includes(error), question);
  }

  const usable = setup(t, { defs: [def('usable')] });
  usable.agent.script = () => ({ denied: REFUSED });
  const { id } = await usable.start({ defId: 'usable' });
  const run = await usable.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.check.attempts.map((a) => [a.outcome, a.error, a.denied]), [['completed', undefined, REFUSED]]);
});

test('review: a reviewer is told not to reject for what it could not check', async (t) => {
  const fx = setup(t, { defs: [PLAN_REVIEW] });
  const { id } = await fx.start({ defId: 'plan-review' });
  await fx.until(id, (r) => r.status === 'done');
  const { brief } = fx.agent.calls.find((c) => roleOf(c) === 'review')!;
  assert.ok(brief.includes('\n도구나 명령이 막혀 확인하지 못했다는 사실만으로 reject하지 않는다. 읽을 수 있는 내용으로 판단하고, 확인하지 못한 것은 minor 지적으로 적는다.'), brief);
});

test('review: a document review reads the document and no changes', async (t) => {
  const fx = setup(t, { defs: [linearDef('doc-review', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex' },
  ])] });
  fx.wt.refused = new Set(['headOf', 'diffSince', 'commitsSince']);
  fx.agent.script = (_req, role) => (role === 'write' ? { text: PLAN_TEXT } : undefined);
  const { id } = await fx.start({ defId: 'doc-review' });
  await fx.until(id, (r) => r.status === 'done');
  const call = fx.agent.calls.find((c) => roleOf(c) === 'review')!;
  assert.ok(call.brief.startsWith(`${BRIEF_HEAD.reviewDoc}\n\n# 작업 지시\n`), call.brief);
  assert.ok(call.brief.includes(PLAN_TEXT), call.brief);
  assert.ok(call.brief.endsWith('\n\n다음 단계에 필요한 자료를 찾았으면 detail에 내용과 출처를 적는다.'), call.brief);
  assert.doesNotMatch(call.brief, /DIFF|# 커밋/);
  assert.equal(call.writes, false);
});

test('review: a document review without a document fails', async (t) => {
  const fx = setup(t, { defs: [linearDef('no-doc', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'first', kind: 'review', ai: 'codex' },
    { id: 'second', kind: 'review', ai: 'codex' },
  ])] });
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'review' ? hold.promise : undefined);
  const { id } = await fx.start({ defId: 'no-doc' });
  await fx.waitFor(() => fx.agent.roles().includes('review'));
  fx.store.update(id, (r) => { r.artifacts[0].active = false; });
  hold.resolve({});
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.error === '검토할 산출물이 없음', JSON.stringify(pause));
});

test('review: the conductor rules the findings of every reviewer', async (t) => {
  const byReviewer = (fx: ReturnType<typeof setup>, answer: ReturnType<typeof ruling>) => {
    fx.agent.script = (req, role) => {
      if (role === 'conductor') return req.brief.includes('리뷰 지적 판정') ? answer : undefined;
      if (role !== 'review' || fx.agent.roles().filter((r) => r === 'plan').length > 1) return undefined;
      return req.ai === 'codex' ? REJECT('첫째') : { structured: { verdict: 'pass', findings: [finding('둘째', 'd')] } };
    };
  };
  const plansOf = (fx: ReturnType<typeof setup>) => fx.agent.calls.filter((c) => roleOf(c) === 'plan').map((c) => c.brief);

  const auto = setup(t, { defs: [CONDUCTED_APPROVAL] });
  byReviewer(auto, ruling(['F1', 'fix'], ['F2', 'keep']));
  const a = await auto.start({ defId: 'conducted-approval' });
  const ruled = await auto.pauseOf(a.id, 'approve');
  const question = auto.agent.calls.find((c) => roleOf(c) === 'conductor')!.brief;
  assert.match(question, /- F1 \[important\] 첫째 — codex-m high: .*\n- F2 \[important\] 둘째 — claude-m low: d/);
  assert.ok(question.includes(`# 단계: check\n검토 대상: ${ruled.artifacts.find((x) => x.id === 'plan-v1')!.file}`), question);
  assert.equal(plansOf(auto).length, 2);
  assert.match(plansOf(auto)[1], /- F1 \[important\] 첫째/);
  assert.doesNotMatch(plansOf(auto)[1], /둘째 —/);

  const asked = setup(t, { defs: [CONDUCTED_APPROVAL] });
  byReviewer(asked, ruling(['F1', 'keep'], ['F2', 'ask']));
  const b = await asked.start({ defId: 'conducted-approval' });
  await asked.pauseOf(b.id, 'conductor_ask');
  await asked.engine.decide(b.id, { nodeId: 'check', visit: asked.pause(b.id).visit, action: 'rule_findings', rulings: { F1: 'keep', F2: 'fix' } });
  const run = await asked.pauseOf(b.id, 'approve');
  assert.equal(run.steps.check.reworkCount, 1);
  assert.equal(plansOf(asked).length, 2);
  assert.match(plansOf(asked)[1], /- F2 \[important\] 둘째 — claude-m low: d/);
});

test('review: past the limit a person can send a plan back once more or go on', async (t) => {
  const def = structuredClone(PLAN_REVIEW);
  def.nodes[1].review!.maxRework = 0;
  const exhausted = async () => {
    const fx = setup(t, { defs: [def] });
    fx.agent.script = (_req, role) => (role === 'review' && reviewsBy(fx).length <= 2 ? REJECT('빠진 작업') : undefined);
    const { id } = await fx.start({ defId: 'plan-review' });
    await fx.pauseOf(id, 'review_exhausted');
    return { fx, id, visit: fx.pause(id).visit };
  };
  const more = await exhausted();
  await more.fx.engine.decide(more.id, { nodeId: 'check', visit: more.visit, action: 'extra_rework' });
  await more.fx.until(more.id, (r) => r.status === 'done');
  assert.deepEqual(more.fx.agent.roles().filter((r) => r !== 'review'), ['plan', 'plan', 'implement', 'implement']);
  assert.equal(reviewsBy(more.fx).length, 4);

  const on = await exhausted();
  await on.fx.engine.decide(on.id, { nodeId: 'check', visit: on.visit, action: 'proceed' });
  await on.fx.until(on.id, (r) => r.status === 'done');
  assert.deepEqual(on.fx.agent.roles().filter((r) => r !== 'review'), ['plan', 'implement', 'implement']);
  assert.equal(reviewsBy(on.fx).length, 2);
});

test('review: a design review can go back to the chat', async (t) => {
  const fx = setup(t, { defs: [linearDef('design-review', [
    { id: 'chat', kind: 'chat', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'chat' } },
  ], [['check', 'chat']])] });
  fx.agent.script = (_req, role) => (role === 'review' && reviewsBy(fx).length === 1 ? REJECT('빠진 결정') : undefined);
  const { id } = await fx.start({ defId: 'design-review' });
  await fx.confirmChat(id);
  const back = await fx.until(id, (r) => r.steps.check.reworkCount === 1 && r.steps.chat.pause?.kind === 'chat');
  assert.equal(back.current, 'chat');
  assert.equal(back.steps.check.status, 'pending');
  await fx.confirmChat(id);
  await fx.until(id, (r) => r.status === 'done');
});

test('review: the record says who reviewed and how it ended', async (t) => {
  const fx = setup(t, { defs: [PLAN_REVIEW] });
  fx.agent.script = (req, role) => (role === 'review' && req.ai === 'codex' && reviewsBy(fx).length <= 2 ? REJECT('빠진 작업', 'd') : undefined);
  const { id } = await fx.start({ defId: 'plan-review' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [first, second] = run.artifacts.filter((a) => a.nodeId === 'check');
  assert.deepEqual(first.review, { verdict: 'reject', findings: 1, by: ['codex-m high', 'claude-m low'] });
  assert.deepEqual(second.review, { verdict: 'pass', findings: 0, by: ['codex-m high', 'claude-m low'] });
  assert.equal(run.artifacts.some((a) => a.nodeId !== 'check' && a.review !== undefined), false);
  assert.equal(fx.readDoc(first.file), [
    '# 리뷰: check', '', '판정: 반려', '- codex-m high: 반려', '- claude-m low: 통과', '', '## 지적', '', '- F1 [important] 빠진 작업 — codex-m high: d',
  ].join('\n'));

  const single = structuredClone(PLAN_REVIEW);
  delete single.nodes[1].review!.more;
  const alone = setup(t, { defs: [single] });
  alone.agent.script = (_req, role) => (role === 'review' && reviewsBy(alone).length === 1 ? REJECT('빠진 작업', 'd') : undefined);
  const other = await alone.start({ defId: 'plan-review' });
  const [doc] = (await alone.until(other.id, (r) => r.status === 'done')).artifacts.filter((a) => a.nodeId === 'check');
  assert.deepEqual(doc.review, { verdict: 'reject', findings: 1, by: ['codex-m high'] });
  assert.equal(alone.readDoc(doc.file), ['# 리뷰: check', '', '판정: 반려', '', '## 지적', '', '- [important] 빠진 작업: d'].join('\n'));
});

const talkAfterWrite = (id: string, chat?: { aiStarts: boolean }) => linearDef(id, [
  { id: 'design', kind: 'write', ai: 'claude' },
  { id: 'settle', kind: 'chat', ai: 'claude', ...(chat && { chat }) },
]);
const talkOf = (run: { chat: Array<{ nodeId: string; role: string; text: string }> }, nodeId: string) =>
  run.chat.filter((m) => m.nodeId === nodeId).map((m) => m.role);
const OPENING = '# 첫 말\n앞 산출물, 검토 결과, 반려 의견을 읽고 먼저 말한다. 사용자가 정해야 할 것을 묻고, 이미 정해진 것은 다시 묻지 않는다.';
const PREVIOUS = '# 이 단계에서 지난번에 쓴 문서\n';

test('chat: after a design review the AI speaks first, with the design and the findings', async (t) => {
  const fx = setup(t, { defs: [linearDef('design', [
    { id: 'chat', kind: 'chat', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex' },
    { id: 'settle', kind: 'chat', ai: 'claude' },
  ])] });
  fx.agent.script = (_req, role) => role === 'review'
    ? { structured: { verdict: 'reject', findings: [{ severity: 'minor', title: '저장 위치가 없음', detail: 'd', file: null }] } } : undefined;
  const run = await fx.start({ defId: 'design' });
  await fx.confirmChat(run.id);
  const waiting = await fx.until(run.id, (r) => r.steps.settle.pause?.kind === 'chat');
  assert.deepEqual(talkOf(waiting, 'settle'), ['ai']);
  const brief = fx.agent.calls.at(-1)!.brief;
  assert.match(brief, /대화 요약/);
  assert.match(brief, /저장 위치가 없음/);
  assert.ok(brief.startsWith(BRIEF_HEAD.chat) && brief.endsWith(OPENING), brief);
});

test('chat: the design of every built-in routine starts from the request, without a message of the user', async (t) => {
  for (const { id: defId } of PRESETS) {
    const fx = setup(t);
    const { id } = await fx.start({ defId });
    await fx.pauseOf(id, 'chat');
    assert.deepEqual(talkOf(fx.get(id), 'chat'), ['ai'], defId);
    assert.ok(fx.agent.calls[0].brief.includes(fx.get(id).instruction), defId);
  }
});

test('chat: the first step of an old flow still waits for the user', async (t) => {
  const old = setup(t, { defs: [linearDef('old', [{ id: 'chat', kind: 'chat', ai: 'claude' }])] });
  const { id } = await old.start({ defId: 'old' });
  await old.pauseOf(id, 'chat');
  assert.equal(old.agent.calls.length, 0);

  const eager = setup(t, { defs: [linearDef('eager', [{ id: 'chat', kind: 'chat', ai: 'claude', chat: { aiStarts: true } }])] });
  const a = await eager.start({ defId: 'eager' });
  await eager.pauseOf(a.id, 'chat');
  assert.equal(eager.agent.calls.length, 1);
  assert.deepEqual(talkOf(eager.get(a.id), 'chat'), ['ai']);

  const quiet = setup(t, { defs: [talkAfterWrite('quiet', { aiStarts: false })] });
  const q = await quiet.start({ defId: 'quiet' });
  await quiet.pauseOf(q.id, 'chat');
  assert.deepEqual(quiet.agent.roles(), ['write']);
});

test('chat: a failed first message is tried again and kept once', async (t) => {
  const failed = setup(t, { defs: [talkAfterWrite('retried')] });
  let tries = 0;
  failed.agent.script = (_req, role) => (role === 'chat' && ++tries === 1 ? FAIL('끊김') : undefined);
  const a = await failed.start({ defId: 'retried' });
  await failed.pauseOf(a.id, 'failure');
  await failed.engine.resolve(a.id, 'settle', 'retry');
  await failed.pauseOf(a.id, 'chat');
  assert.deepEqual(talkOf(failed.get(a.id), 'settle'), ['ai']);
  assert.deepEqual(failed.agent.roles(), ['write', 'chat', 'chat']);

  const cut = setup(t, { defs: [talkAfterWrite('cut')] });
  cut.agent.script = (req, role) => (role === 'chat' ? FakeAgent.untilAborted(req, { terminationConfirmed: true }) : undefined);
  const b = await cut.start({ defId: 'cut' });
  await cut.waitFor(() => cut.agent.roles().includes('chat'));
  await cut.engine.stop();
  const next = cut.restart();
  await next.engine.recover();
  assert.equal(next.get(b.id).steps.settle.pause?.kind, 'recovery');
  await next.engine.resolve(b.id, 'settle', 'retry');
  await next.pauseOf(b.id, 'chat');
  assert.deepEqual(talkOf(next.get(b.id), 'settle'), ['ai']);
  assert.equal(next.agent.calls.length, 1);
});

test('chat: a review that sends the design back makes the AI open the talk', async (t) => {
  const fx = setup(t, { defs: [linearDef('sent-back', [
    { id: 'chat', kind: 'chat', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'chat' } },
  ], [['check', 'chat']])] });
  fx.agent.script = (_req, role) => (role === 'review' && reviewsBy(fx).length === 1 ? REJECT('빠진 결정') : undefined);
  const { id } = await fx.start({ defId: 'sent-back' });
  await fx.confirmChat(id);
  const back = await fx.until(id, (r) => r.steps.check.reworkCount === 1 && r.steps.chat.pause?.kind === 'chat');
  assert.deepEqual(talkOf(back, 'chat'), ['ai']);
  assert.match(fx.agent.calls.at(-1)!.brief, /빠진 결정/);

  const person = setup(t, { defs: [linearDef('rejected', [
    { id: 'chat', kind: 'chat', ai: 'claude' },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'chat' } },
  ], [['approve', 'chat']])] });
  const b = await person.start({ defId: 'rejected' });
  await person.confirmChat(b.id);
  await person.pauseOf(b.id, 'approve');
  await person.engine.decide(b.id, { nodeId: 'approve', visit: person.pause(b.id).visit, action: 'reject', comment: '다시' });
  await person.pauseOf(b.id, 'chat');
  assert.deepEqual(person.agent.roles(), ['summary']);
});

test('chat: another model opens a sent-back talk and closes it with the last talk and document', async (t) => {
  const fx = setup(t, { defs: [linearDef('other-model', [
    { id: 'chat', kind: 'chat', roles: [{ ai: 'claude' }, { ai: 'codex' }] },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'chat' } },
  ], [['check', 'chat']])] });
  fx.agent.script = (_req, role) => {
    if (role !== 'review' || reviewsBy(fx).length > 1) return undefined;
    fx.limitValues.claude = BUSY;
    return REJECT('빠진 결정');
  };
  const { id } = await fx.start({ defId: 'other-model' });
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '파랗게 하자');
  await fx.until(id, (r) => r.chat.length === 2 && r.steps.chat.status === 'awaiting');
  await fx.confirmChat(id);
  await fx.until(id, (r) => r.steps.check.reworkCount === 1 && r.steps.chat.pause?.kind === 'chat');
  const opening = fx.agent.calls.at(-1)!;
  assert.equal(opening.ai, 'codex');
  assert.ok(opening.brief.includes('# 지금까지의 대화\n## 사용자\n파랗게 하자'), opening.brief);
  assert.ok(opening.brief.includes(`${PREVIOUS}# 설계\n대화 요약`), opening.brief);
  assert.ok(opening.brief.endsWith(OPENING), opening.brief);

  fx.limitValues.claude = null;
  await fx.confirmChat(id);
  await fx.until(id, (r) => r.status === 'done');
  const summary = fx.agent.calls.filter((c) => roleOf(c) === 'summary').at(-1)!;
  assert.equal(summary.ai, 'claude');
  assert.ok(summary.brief.includes(`${PREVIOUS}# 설계\n대화 요약`), summary.brief);
});

test('chat: an old unanswered message is not answered on a later visit', async (t) => {
  const fx = setup(t, { defs: [linearDef('unanswered', [
    { id: 'design', kind: 'write', ai: 'claude' },
    { id: 'settle', kind: 'chat', ai: 'claude', chat: { aiStarts: false } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'settle' } },
  ], [['approve', 'settle']])] });
  fx.agent.script = (_req, role) => (role === 'chat' ? FAIL('끊김') : undefined);
  const { id } = await fx.start({ defId: 'unanswered' });
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'settle', '답 못 받은 말');
  await fx.pauseOf(id, 'failure');
  await fx.engine.resolve(id, 'settle', 'skip');
  await fx.pauseOf(id, 'approve');
  await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시' });
  await fx.pauseOf(id, 'chat');
  const before = fx.agent.calls.length;
  await fx.engine.chatConfirm(id, 'settle');
  await fx.pauseOf(id, 'approve');
  assert.deepEqual(fx.agent.calls.slice(before).map(roleOf), ['summary']);
});

test('chat: the input is not sent twice in one conversation', async (t) => {
  const fx = setup(t, { defs: [talkAfterWrite('once')] });
  const { id } = await fx.start({ defId: 'once' });
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'settle', '파랗게 하자');
  await fx.until(id, (r) => r.chat.length === 3);
  assert.equal(fx.agent.calls.at(-1)!.brief, '파랗게 하자');
});

test('chat: a reopened talk confirmed without a word still gets what came back', async (t) => {
  const lastSummary = (fx: ReturnType<typeof setup>) => fx.agent.calls.filter((c) => roleOf(c) === 'summary').at(-1)!;

  const reviewed = setup(t, { defs: [linearDef('reviewed-talk', [
    { id: 'chat', kind: 'chat', ai: 'claude', chat: { aiStarts: false } },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'chat' } },
  ], [['check', 'chat']])] });
  reviewed.agent.script = (_req, role) => (role === 'review' && reviewsBy(reviewed).length === 1 ? REJECT('빠진 결정') : undefined);
  const a = await reviewed.start({ defId: 'reviewed-talk' });
  await reviewed.confirmChat(a.id);
  await reviewed.until(a.id, (r) => r.steps.check.reworkCount === 1 && r.steps.chat.pause?.kind === 'chat');
  await reviewed.confirmChat(a.id);
  await reviewed.until(a.id, (r) => r.status === 'done');
  assert.ok(lastSummary(reviewed).threadRef, 'the conversation goes on');
  assert.match(lastSummary(reviewed).brief, /빠진 결정/);

  const talked = async (say: boolean) => {
    const fx = setup(t, { defs: [linearDef('second-talk', [
      { id: 'design', kind: 'write', ai: 'claude' },
      { id: 'settle', kind: 'chat', ai: 'claude', chat: { aiStarts: false } },
      { id: 'approve', kind: 'approve', approve: { reworkTo: 'design' } },
    ], [['approve', 'design']])] });
    fx.agent.script = (_req, role) => (role === 'write' ? { text: `설계 ${fx.agent.roles().filter((r) => r === 'write').length}판` } : undefined);
    const { id } = await fx.start({ defId: 'second-talk' });
    const reject = async (reworkTo: string, comment: string) => {
      await fx.pauseOf(id, 'approve');
      const pause = fx.pause(id);
      assert.ok(pause.kind === 'approve');
      await fx.engine.decide(id, { nodeId: 'approve', visit: pause.visit, artifactVersion: pause.artifactVersion, action: 'reject', comment, reworkTo });
      await fx.pauseOf(id, 'chat');
    };
    await fx.pauseOf(id, 'chat');
    await fx.engine.chatConfirm(id, 'settle');
    await reject('design', '설계를 다시');
    if (say) {
      await fx.engine.chatSend(id, 'settle', '파랗게 하자');
      await fx.until(id, (r) => r.chat.length === 2 && r.steps.settle.status === 'awaiting');
    }
    await fx.engine.chatConfirm(id, 'settle');
    await fx.pauseOf(id, 'approve');
    const redone = lastSummary(fx);
    if (!say) {
      await reject('settle', '색을 정하라');
      await fx.engine.chatConfirm(id, 'settle');
      await fx.pauseOf(id, 'approve');
    }
    return { redone, last: lastSummary(fx) };
  };
  const quiet = await talked(false);
  assert.ok(quiet.redone.threadRef && quiet.last.threadRef);
  assert.match(quiet.redone.brief, /설계 2판/);
  assert.match(quiet.last.brief, /색을 정하라/);
  const spoken = await talked(true);
  assert.equal(spoken.redone.brief, BRIEF_HEAD.summary);
});

test('write: a last version that cannot be read is left out', async (t) => {
  const fx = setup(t, { defs: [linearDef('lost-document', [
    { id: 'plan', kind: 'write', roles: [{ ai: 'claude' }, { ai: 'codex' }] },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan' } },
  ], [['check', 'plan']])] });
  let id = '';
  fx.agent.script = (_req, role) => {
    if (role !== 'review' || reviewsBy(fx).length > 1) return undefined;
    fx.limitValues.claude = BUSY;
    fs.rmSync(fx.get(id).artifacts.find((a) => a.nodeId === 'plan')!.file);
    return REJECT('빠진 작업');
  };
  ({ id } = await fx.start({ defId: 'lost-document' }));
  await fx.until(id, (r) => r.status === 'done');
  const again = fx.agent.calls.filter((c) => roleOf(c) === 'write')[1];
  assert.equal(again.ai, 'codex');
  assert.doesNotMatch(again.brief, /지난번에 쓴 문서/);
  assert.match(again.brief, /빠진 작업/);
});

test('write: another model gets the last version to fix', async (t) => {
  const rewritten = async (busy: boolean) => {
    const fx = setup(t, { defs: [linearDef('rewritten', [
      { id: 'plan', kind: 'write', roles: [{ ai: 'claude' }, { ai: 'codex' }], write: { plan: true } },
      { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan' } },
      { id: 'implement', kind: 'implement', ai: 'codex' },
    ], [['check', 'plan']])] });
    fx.agent.script = (_req, role) => {
      if (role !== 'review' || reviewsBy(fx).length > 1) return undefined;
      if (busy) fx.limitValues.claude = BUSY;
      return REJECT('빠진 작업');
    };
    const { id } = await fx.start({ defId: 'rewritten' });
    await fx.until(id, (r) => r.status === 'done');
    return fx.agent.calls.filter((c) => roleOf(c) === 'plan')[1];
  };
  const other = await rewritten(true);
  assert.equal(other.ai, 'codex');
  assert.ok(other.brief.includes(`${PREVIOUS}${PLAN_TEXT}`), other.brief);
  assert.match(other.brief, /빠진 작업/);
  assert.ok(other.brief.endsWith(PLAN_TASK_FORMAT), other.brief);

  const same = await rewritten(false);
  assert.equal(same.ai, 'claude');
  assert.equal(same.brief.includes(PREVIOUS), false, same.brief);
  assert.match(same.brief, /빠진 작업/);
});

test('chat: a reopened talk that moves to another model gets the document it is redoing', async (t) => {
  const reopened = async (busy: boolean) => {
    const fx = setup(t, { defs: [linearDef('reopened', [
      { id: 'chat', kind: 'chat', roles: [{ ai: 'claude' }, { ai: 'codex' }], chat: { aiStarts: false } },
      { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'chat' } },
    ], [['check', 'chat']])] });
    fx.agent.script = (_req, role) => {
      if (role !== 'review' || reviewsBy(fx).length > 1) return undefined;
      if (busy) fx.limitValues.claude = BUSY;
      return REJECT('빠진 결정');
    };
    const { id } = await fx.start({ defId: 'reopened' });
    await fx.confirmChat(id);
    await fx.until(id, (r) => r.steps.check.reworkCount === 1 && r.steps.chat.pause?.kind === 'chat');
    await fx.engine.chatSend(id, 'chat', '파랗게 하자');
    await fx.until(id, (r) => r.chat.length === 2 && r.steps.chat.status === 'awaiting');
    return fx.agent.calls.at(-1)!;
  };
  const other = await reopened(true);
  assert.equal(other.ai, 'codex');
  assert.ok(other.brief.includes(`${PREVIOUS}# 설계\n대화 요약`), other.brief);
  assert.ok(other.brief.endsWith('# 사용자 메시지\n파랗게 하자'), other.brief);

  const same = await reopened(false);
  assert.equal(same.ai, 'claude');
  assert.equal(same.brief.includes(PREVIOUS), false, same.brief);
});

const SKIPPABLE = linearDef('skippable', [
  { id: 'plan', kind: 'write', ai: 'claude' },
  { id: 'check', kind: 'review', ai: 'codex' },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  { id: 'report', kind: 'report' },
], [['approve', 'plan']]);
const skippableWith = (check: Partial<(typeof SKIPPABLE)['nodes'][number]>) => {
  const def = structuredClone(SKIPPABLE);
  Object.assign(def.nodes[1], check);
  return def;
};
const skipsOf = (run: FlowRun) => run.decisions.filter((d) => d.action === 'skip').map(({ at, ...d }) => d);

test('skipping a review that waits on a limit keeps the answers and tells the approval', async (t) => {
  const def = linearDef('skip-review', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { more: [[{ ai: 'claude' }]] } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']]);
  const fx = setup(t, { defs: [def] });
  fx.limitValues.codex = BUSY;
  fx.agent.script = (_req, role) => (role === 'review' ? REJECT('빠진 작업') : undefined);
  const { id } = await fx.start({ defId: def.id });
  const waiting = await fx.pauseOf(id, 'limit_wait');
  const { visit } = waiting.steps.check.pause!;
  await fx.engine.resolve(id, 'check', 'skip', { visit });
  const run = await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'approve');
  assert.equal(pause.artifactId, 'plan-v1');
  assert.deepEqual(pause.reviews, ['check-v1']);
  assert.deepEqual(pause.skipped, [{ nodeId: 'check', detail: '한도로 건너뜀(codex-m high: Codex 5시간 90% 사용)' }]);
  assert.deepEqual(skipsOf(run), [{ nodeId: 'check', visit, action: 'skip', detail: '한도로 건너뜀(codex-m high: Codex 5시간 90% 사용)', active: true }]);
  const doc = run.artifacts.find((a) => a.id === 'check-v1')!;
  assert.deepEqual(doc.review, { verdict: 'skipped', findings: 1, by: ['claude-m low'] });
  assert.match(fx.readDoc(doc.file), /판정: 건너뜀\(일부 검토\)[\s\S]*빠진 작업/);
  assert.equal(fx.readDoc(doc.file), [
    '# 리뷰: check', '', '판정: 건너뜀(일부 검토)', '이유: 한도로 건너뜀(codex-m high: Codex 5시간 90% 사용)', '- claude-m low: 반려', '', '## 지적', '',
    '- F1 [important] 빠진 작업 — claude-m low: 이 부분을 고쳐라',
  ].join('\n'));
  assert.deepEqual([run.steps.check.status, run.steps.check.pause], ['skipped', undefined]);
  assert.deepEqual(new RunStore(fx.runsDir).get(id), fx.get(id));
});

test('the step after a skipped review reads the answers it has', async (t) => {
  const def = linearDef('review-then-write', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { more: [[{ ai: 'claude' }]] } },
    { id: 'revise', kind: 'write', ai: 'gemini' },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  fx.limitValues.codex = BUSY;
  fx.agent.script = (_req, role) => (role === 'review' ? REJECT('빠진 작업') : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'limit_wait');
  await fx.engine.resolve(id, 'check', 'skip');
  await fx.until(id, (r) => r.status === 'done');
  const { ai, brief } = fx.agent.calls.at(-1)!;
  assert.equal(ai, 'gemini');
  assert.match(brief, /# 검토 결과: check v1\n[\s\S]*판정: 건너뜀\(일부 검토\)[\s\S]*- F1 \[important\] 빠진 작업 — claude-m low: 이 부분을 고쳐라/);
});

test('a skipped review without an answer leaves only the reason', async (t) => {
  const fx = setup(t, { defs: [SKIPPABLE] });
  fx.limitValues.codex = BUSY;
  const { id } = await fx.start({ defId: SKIPPABLE.id });
  await fx.pauseOf(id, 'limit_wait');
  await fx.engine.resolve(id, 'check', 'skip');
  const run = await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  assert.deepEqual(pause, {
    visit: pause.visit, since: pause.since, kind: 'approve', artifactId: 'plan-v1', artifactVersion: 1,
    skipped: [{ nodeId: 'check', detail: '한도로 건너뜀(codex-m high: Codex 5시간 90% 사용)' }],
  });
  assert.deepEqual(run.artifacts.map((a) => a.id), ['plan-v1']);
});

test('every way of skipping a review is recorded', async (t) => {
  const broken = '실패해 건너뜀(AI 호출 실패: 끊김)';
  for (const [way, detail, by] of [
    ['failure', broken, undefined],
    ['recovery', '중단된 뒤 건너뜀(허브 재시작으로 중단)', undefined],
    ['onFail', '실패해 자동으로 건너뜀(AI 호출 실패: 끊김)', 'auto'],
  ] as const) {
    let fx = setup(t, { defs: [way === 'onFail' ? skippableWith({ onFail: { mode: 'skip' } }) : SKIPPABLE] });
    fx.agent.script = (req, role) => (role !== 'review' ? undefined
      : way === 'recovery' ? FakeAgent.untilAborted(req, { terminationConfirmed: true }) : FAIL('끊김\n둘째 줄'));
    const { id } = await fx.start({ defId: SKIPPABLE.id });
    let visit = 0;
    if (way === 'recovery') {
      await fx.waitFor(() => fx.agent.roles().includes('review'));
      await fx.engine.stop();
      fx = fx.restart();
      await fx.engine.recover();
    }
    if (way !== 'onFail') {
      ({ visit } = (await fx.pauseOf(id, way)).steps.check.pause!);
      await fx.engine.resolve(id, 'check', 'skip', { visit });
    }
    const run = await fx.pauseOf(id, 'approve');
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'approve');
    assert.deepEqual(pause.skipped, [{ nodeId: 'check', detail }], way);
    assert.deepEqual(skipsOf(run), [{ nodeId: 'check', visit, action: 'skip', detail, ...(by && { by }), active: true }], way);

    await fx.approve(id);
    const done = await fx.until(id, (r) => r.status === 'done');
    const report = fx.readDoc(done.artifacts.find((a) => a.kind === 'report')!.file);
    assert.ok(report.includes(`### check (check): skipped\n\n- ${detail}\n\n| 번호 |`), report);
    assert.equal(report.split(detail).length, 2, way);
  }
});

test('a review skipped after every answer does not read as passed', async (t) => {
  const def = conducted(linearDef('ruled', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', more: [[{ ai: 'claude' }]] } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['check', 'plan'], ['approve', 'plan']]), 'ruled');
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => (role === 'conductor' ? FakeAgent.untilAborted(req)
    : role === 'review' ? { structured: { verdict: 'pass', findings: req.ai === 'codex' ? [finding('사소한 것', 'd')] : [] } } : undefined);
  const { id } = await fx.start({ defId: 'ruled' });
  await fx.waitFor(() => fx.agent.roles().includes('conductor'));
  assert.equal(fx.get(id).artifacts.find((a) => a.id === 'check-v1')!.review?.verdict, 'pass');
  await fx.engine.stop();
  const again = fx.restart();
  await again.engine.recover();
  await again.engine.resolve(id, 'check', 'skip');
  const run = await again.pauseOf(id, 'approve');
  const pause = again.pause(id);
  assert.ok(pause.kind === 'approve');
  assert.deepEqual(pause.reviews, ['check-v2']);
  assert.deepEqual(pause.skipped?.map((s) => s.nodeId), ['check']);
  const [first, second] = run.artifacts.filter((a) => a.nodeId === 'check');
  assert.deepEqual([first.active, second.active], [false, true]);
  assert.deepEqual(second.review, { verdict: 'skipped', findings: 1, by: ['codex-m high', 'claude-m low'] });
  const text = again.readDoc(second.file);
  assert.match(text, /^판정: 건너뜀\(일부 검토\)\n이유: 중단된 뒤 건너뜀\(.*\)\n- codex-m high: 통과\n- claude-m low: 통과\n\n## 지적\n\n- F1 /m);
});

test('a skip that cannot save the answers does not skip', async (t) => {
  let broken = true;
  const docsWriter = (dir: string, name: string, text: string) => {
    if (broken && name.includes('-check-')) throw new Error('disk full');
    return writeContainedDoc(dir, name, text);
  };
  const reason = '검토 의견을 남기지 못해 건너뛰지 않음: 문서를 쓰지 못함(문서 폴더 docs): disk full';
  const review = { more: [[{ ai: 'claude' as const }]] };

  const limited = setup(t, { defs: [skippableWith({ review })], docsWriter });
  limited.limitValues.codex = BUSY;
  const a = await limited.start({ defId: SKIPPABLE.id });
  const waiting = await limited.pauseOf(a.id, 'limit_wait');
  const refused = await rejectsWith(limited.engine.resolve(a.id, 'check', 'skip'), 'conflict');
  assert.equal(refused.message, reason);
  await settle();
  assert.deepEqual(limited.get(a.id), waiting);
  broken = false;
  await limited.engine.resolve(a.id, 'check', 'skip');
  assert.deepEqual((await limited.pauseOf(a.id, 'approve')).artifacts.map((x) => x.id), ['plan-v1', 'check-v1']);

  broken = true;
  const failing = setup(t, { defs: [skippableWith({ review, onFail: { mode: 'skip' } })], docsWriter });
  failing.agent.script = (req, role) => (role === 'review' && req.ai === 'codex' ? FAIL('끊김') : undefined);
  const b = await failing.start({ defId: SKIPPABLE.id });
  const stopped = await failing.pauseOf(b.id, 'failure');
  const pause = failing.pause(b.id);
  assert.deepEqual(pause, { visit: pause.visit, since: pause.since, kind: 'failure', error: `AI 호출 실패: 끊김\n${reason}` });
  assert.equal(stopped.steps.check.status, 'failed');
  assert.deepEqual([skipsOf(stopped), stopped.artifacts.map((x) => x.id)], [[], ['plan-v1']]);
  broken = false;
  await failing.engine.resolve(b.id, 'check', 'skip', { visit: pause.visit });
  assert.deepEqual(skipsOf(await failing.pauseOf(b.id, 'approve')).map((d) => [d.detail, d.by]), [['실패해 건너뜀(AI 호출 실패: 끊김)', undefined]]);

  const moved = setup(t, { defs: [skippableWith({ review, onFail: { mode: 'skip' } })] });
  const elsewhere = path.join(moved.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  let id = '';
  moved.agent.script = async (req, role) => {
    if (role !== 'review' || req.ai !== 'codex') return undefined;
    await moved.waitFor(() => moved.get(id).steps.check.reviewRounds?.[''].results[1] != null);
    moved.setPolicy({ docDirs: [{ id: 'docs', path: elsewhere }] });
    return FAIL('끊김');
  };
  ({ id } = await moved.start({ defId: SKIPPABLE.id }));
  await moved.pauseOf(id, 'failure');
  const kept = moved.pause(id);
  assert.ok(kept.kind === 'failure');
  assert.equal(kept.error, 'AI 호출 실패: 끊김\n검토 의견을 남기지 못해 건너뛰지 않음: 문서 폴더 경로가 바뀌었거나 없음: docs');
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('a skip whose run cannot be saved can be asked for again', async (t) => {
  const fx = setup(t, { defs: [skippableWith({ review: { more: [[{ ai: 'claude' }]] } })] });
  fx.limitValues.codex = BUSY;
  const { id } = await fx.start({ defId: SKIPPABLE.id });
  const waiting = await fx.pauseOf(id, 'limit_wait');
  const files = fs.readdirSync(fx.docs);
  const broken = t.mock.method(fx.store, 'update', () => { throw new Error('disk full'); });
  await assert.rejects(fx.engine.resolve(id, 'check', 'skip'), { message: 'disk full' });
  broken.mock.restore();
  assert.deepEqual(fx.get(id), waiting);
  assert.deepEqual(fs.readdirSync(fx.docs), files);

  // A file someone else put there is not the engine's to remove.
  const taken = path.join(fx.docs, `${id}-check-v1.md`);
  fs.writeFileSync(taken, '남의 문서');
  await rejectsWith(fx.engine.resolve(id, 'check', 'skip'), 'conflict', /EEXIST/);
  assert.equal(fx.readDoc(taken), '남의 문서');
  fs.rmSync(taken);

  await fx.engine.resolve(id, 'check', 'skip');
  assert.deepEqual((await fx.pauseOf(id, 'approve')).artifacts.map((a) => a.id), ['plan-v1', 'check-v1']);
});

test('only a review can be skipped while it waits on a limit', async (t) => {
  for (const kind of ['write', 'implement'] as const) {
    const fx = setup(t, { defs: [linearDef('no-skip', [
      { id: 'plan', kind: 'write', ai: 'claude' }, { id: 'work', kind, ai: 'codex' }, { id: 'report', kind: 'report' },
    ])] });
    fx.limitValues.codex = BUSY;
    const { id } = await fx.start({ defId: 'no-skip' });
    const { visit } = await nextWait(fx, id, 'work');
    await rejectsWith(fx.engine.resolve(id, 'work', 'skip', { visit }), 'bad_request', /^한도 대기는 건너뛸 수 없음$/);
    assert.equal(fx.pause(id).visit, visit);
  }

  const fx = setup(t, { defs: [SKIPPABLE] });
  fx.limitValues.codex = BUSY;
  const { id } = await fx.start({ defId: SKIPPABLE.id });
  const { visit } = await nextWait(fx, id, 'check');
  await rejectsWith(fx.engine.resolve(id, 'check', 'retry', { visit }), 'bad_request', /^실패·복구 정지에서만 할 수 있음$/);
  fx.store.update(id, (r) => { r.steps.check.retryBlockedReason = 'AI 호출 1의 종료를 확인하지 못함'; });
  await rejectsWith(fx.engine.resolve(id, 'check', 'skip', { visit }), 'conflict', /종료를 확인하지 못함/);
  fx.store.update(id, (r) => {
    delete r.steps.check.retryBlockedReason;
    r.artifacts[0].active = false;
  });
  await rejectsWith(fx.engine.resolve(id, 'check', 'skip', { visit }), 'bad_request', /^건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐$/);
  assert.equal(fx.pause(id).visit, visit);
});

test('a rejected approval reviews again and drops the skip', async (t) => {
  const fx = setup(t, { defs: [skippableWith({ review: { more: [[{ ai: 'claude' }]] } })] });
  fx.limitValues.codex = BUSY;
  const { id } = await fx.start({ defId: SKIPPABLE.id });
  await fx.pauseOf(id, 'limit_wait');
  await fx.engine.resolve(id, 'check', 'skip');
  await fx.pauseOf(id, 'approve');
  fx.limitValues.codex = null;
  const { visit } = fx.pause(id);
  await fx.engine.decide(id, { nodeId: 'approve', visit, action: 'reject', comment: '다시' });
  const run = await fx.until(id, (r) => (r.steps.approve.pause?.visit ?? 0) > visit);
  const pause = fx.pause(id);
  assert.deepEqual(pause, { visit: pause.visit, since: pause.since, kind: 'approve', artifactId: 'plan-v2', artifactVersion: 2, reviews: ['check-v2'] });
  assert.equal(run.steps.check.status, 'done');
  assert.deepEqual(skipsOf(run).map((d) => d.active), [false]);
  assert.deepEqual(run.artifacts.filter((a) => a.nodeId === 'check').map((a) => [a.id, a.active, a.review?.verdict]), [
    ['check-v1', false, 'skipped'], ['check-v2', true, 'pass'],
  ]);
});

test('an approval tells only of the reviews skipped after the work it shows', async (t) => {
  // The review passed over by a later start has no record, and the first review was skipped for work that was replaced since.
  const def = linearDef('two-reviews', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'first', kind: 'review', ai: 'codex', onFail: { mode: 'skip' } },
    { id: 'build', kind: 'implement', ai: 'claude', onFail: { mode: 'skip' } },
    { id: 'second', kind: 'review', ai: 'codex', onFail: { mode: 'skip' }, review: { target: 'artifact' } },
    { id: 'third', kind: 'review', ai: 'codex', onFail: { mode: 'skip' }, review: { target: 'artifact' } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']]);
  const skippedAt = async (over: Parameters<ReturnType<typeof setup>['start']>[0], failing: string[]) => {
    const fx = setup(t, { defs: [def] });
    fx.agent.script = (_req, role) => (failing.includes(role) ? FAIL('끊김') : undefined);
    const { id } = await fx.start({ defId: def.id, ...over });
    const run = await fx.pauseOf(id, 'approve');
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'approve');
    return { shown: pause.artifactId, skipped: pause.skipped?.map((s) => s.nodeId), passed: run.steps.first.status };
  };
  assert.deepEqual(await skippedAt({}, ['review']), { shown: 'build-v1', skipped: ['second', 'third'], passed: 'skipped' });
  assert.deepEqual(await skippedAt({}, ['review', 'implement']), { shown: 'plan-v1', skipped: ['first', 'second', 'third'], passed: 'skipped' });
  assert.deepEqual(await skippedAt({ startKind: 'implement', priorArtifact: '세션에서 끝낸 설계' }, ['review', 'implement']), {
    shown: 'prior-v1', skipped: ['second', 'third'], passed: 'skipped',
  });
});

test('what the worker reports reaches the review of the task and the result document', async (t) => {
  const fx = setup(t);
  const said = '통과 12, 실패 0\nDB 테스트는 계정이 없어 돌리지 못함';
  fx.agent.script = (_req, role) => (role === 'implement' ? { text: said } : undefined);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const review = fx.agent.calls.find((req) => roleOf(req) === 'review')!;
  assert.match(review.brief, /# 작업자 보고\n.*\n\n## 구현 \(codex-m high\)\n통과 12, 실패 0/);
  const doc = fx.readDoc(run.artifacts.find((a) => a.nodeId === 'implement')!.file);
  assert.match(doc, /## 작업자 보고\n\n### T1 첫 작업 · 구현 \(codex-m high\)\n\n통과 12/);
});

test('a long report is cut and does not swallow what follows', () => {
  const text = clipReport('```\n' + 'x'.repeat(7_000));
  assert.ok(text.length < REPORT_MAX + 40);
  assert.equal((text.match(/^```/gm) ?? []).length % 2, 0);
  assert.match(text, /뒤 생략/);
  assert.equal(clipReport('짧은 글'), '짧은 글');
  const inline = '돌린 명령:\n```npm test```\n통과';
  assert.equal(clipReport(inline), inline);
  const split = clipReport('x'.repeat(REPORT_MAX - 21) + '😀'.repeat(20));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(split));
});

test('a fix adds its own report, and the implementation keeps its one', async (t) => {
  const def = linearDef('reported', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'sequential', taskReview: { reviewers: [[COMBOS[1]]], recheck: [COMBOS[1]] } } },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
    { id: 'report', kind: 'report' },
  ], [['review', 'implement']]);
  const fx = setup(t, { defs: [def] });
  let reviews = 0;
  let finals = 0;
  fx.agent.script = (req, role) => {
    if (role === 'implement') return { text: '처음 만든 것' };
    if (role === 'fix') return { text: req.brief.includes('# 작업 T1:') ? '지적을 고친 것' : '전체를 고친 것' };
    if (role !== 'review') return undefined;
    if (isFinal(req.brief)) return ++finals === 1 ? REJECT() : undefined;
    return ++reviews === 1 ? REJECT() : undefined;
  };
  const { id } = await fx.start({ defId: 'reported' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const recheck = fx.agent.calls.find((req) => req.brief.includes('# 재검토'))!;
  assert.match(recheck.brief, /# 작업 T1: [\s\S]*## 구현 \(codex-m high\)\n처음 만든 것\n\n## 수정 \(codex-m high\)\n지적을 고친 것\n\n# 수정 변경/);
  const docs = run.artifacts.filter((a) => a.nodeId === 'implement').map((a) => fx.readDoc(a.file));
  assert.match(docs[0], /### T1 첫 작업 · 구현 \(codex-m high\)\n\n처음 만든 것\n\n### T1 첫 작업 · 수정 \(codex-m high\)\n\n지적을 고친 것\n\n### T2 /);
  assert.match(docs[1], /## 작업자 보고\n\n### 전체 수정 \(codex-m high\)\n\n전체를 고친 것$/);
});

const LOCK = { severity: 'critical', title: '잠금 없음', detail: '두 창이 함께 쓴다', file: null };
const OLD_SCRIPT = { severity: 'minor', title: '옛 스크립트', detail: '아직 옛 경로를 쓴다', file: null };
const NEW_FIELD = { severity: 'important', title: '빠진 필드', detail: '계획에 없다', file: null };
const reviewBriefs = (fx: { agent: FakeAgent }) => fx.agent.calls.filter((c) => roleOf(c) === 'review').map((c) => c.brief);
const rulingsText = (...rulings: Array<[id: string, action: 'fix' | 'keep' | 'ask', reason: string, dupOf?: string]>) => ({
  text: JSON.stringify({ rulings: rulings.map(([id, action, reason, dupOf = '']) => ({ id, action, reason, dupOf })), summary: '판정 요약' }),
});

// The review rejects twice and then passes. With askFirst the conductor's first ruling leaves the old script to the person and calls the lock a duplicate of it.
async function startPlanReview(
  t: Parameters<typeof setup>[0], { conductor, askFirst = false, maxRework = 2 }: { conductor: boolean; askFirst?: boolean; maxRework?: number },
) {
  const plain = linearDef('plan-rounds', [
    { id: 'chat', kind: 'chat', ai: 'claude' },
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', maxRework } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex' },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
  ], [['check', 'plan'], ['approve', 'plan'], ['review', 'implement']]);
  const fx = setup(t, { defs: [conductor ? conducted(plain, 'plan-rounds') : plain] });
  let rulings = 0;
  fx.agent.script = (req, role) => {
    if (role === 'conductor') {
      if (!req.brief.includes('리뷰 지적 판정')) return { text: JSON.stringify({ decision: 'proceed', reason: '구현에서 다룸' }) };
      return ++rulings === 1
        ? askFirst ? rulingsText(['F1', 'keep', '겹침', 'F2'], ['F2', 'ask', '이번 범위 밖']) : rulingsText(['F1', 'fix', '꼭 필요함'], ['F2', 'keep', '이번 범위 밖'])
        : rulingsText(['F1', 'fix', '계획에 넣어야 함']);
    }
    const round = role === 'review' ? reviewBriefs(fx).length : 0;
    if (round !== 1 && round !== 2) return undefined;
    return { structured: { verdict: 'reject', findings: round === 1 ? [LOCK, OLD_SCRIPT] : [NEW_FIELD] } };
  };
  const { id } = await fx.start({ defId: 'plan-rounds' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, askFirst ? 'conductor_ask' : !conductor && maxRework === 0 ? 'review_exhausted' : 'approve');
  return { fx, id };
}

test('a document that comes back is reviewed with what was decided about it', async (t) => {
  const { fx, id } = await startPlanReview(t, { conductor: true });
  const rounds = reviewBriefs(fx);
  assert.equal(rounds.length, 3);
  assert.doesNotMatch(rounds[0], /# 앞선 검토/);
  assert.match(rounds[1], /## 고치기로 한 지적\n고쳐졌는지, 고치는 방향이 적혀 있으면 그대로 했는지 먼저 확인한다\..*\n- \[critical\] 잠금 없음: .* \(고치는 방향: 꼭 필요함\)/);
  assert.match(rounds[1], /## 그대로 두기로 한 지적\n.*\n- \[minor\] 옛 스크립트: .* \(이유: 이번 범위 밖\)\n\n# 재검토에서 반려할 수 있는 것/);
  assert.match(rounds[2], /옛 스크립트/, 'a kept finding stays known in every later round');
  assert.match(rounds[2], /- \[important\] 빠진 필드/);
  assert.doesNotMatch(rounds[2], /잠금 없음/);
  assert.deepEqual(fx.get(id).steps.check.ruled?.map((r) => [r.finding.title, r.action, r.by]), [['옛 스크립트', 'keep', '지휘자']]);
});

test('the ruling of a person is handed on too', async (t) => {
  const { fx, id } = await startPlanReview(t, { conductor: true, askFirst: true });
  assert.equal(fx.get(id).steps.check.ruled, undefined);
  await fx.engine.decide(id, { nodeId: 'check', visit: fx.pause(id).visit, action: 'rule_findings', rulings: { F1: 'keep', F2: 'fix' } });
  await fx.pauseOf(id, 'approve');
  const rounds = reviewBriefs(fx);
  // The lock is a duplicate of the script that is to be fixed, so it goes along with it and is not kept.
  assert.match(rounds[1], /## 고치기로 한 지적\n.*\n- \[minor\] 옛 스크립트: 아직 옛 경로를 쓴다 \(같은 문제를 적은 다른 지적: \[critical\] 잠금 없음: 두 창이 함께 쓴다\)\n\n# 재검토에서 반려할 수 있는 것/);
  assert.deepEqual(fx.get(id).steps.check.ruled, []);

  const kept = await startPlanReview(t, { conductor: true, askFirst: true });
  await kept.fx.engine.decide(kept.id, { nodeId: 'check', visit: kept.fx.pause(kept.id).visit, action: 'rule_findings', rulings: { F1: 'keep', F2: 'keep' } });
  await kept.fx.pauseOf(kept.id, 'approve');
  assert.deepEqual(kept.fx.get(kept.id).steps.check.ruled?.map((r) => [r.finding.title, r.action, r.by]), [['옛 스크립트', 'keep', '사람']]);
  await kept.fx.engine.decide(kept.id, { nodeId: 'approve', visit: kept.fx.pause(kept.id).visit, action: 'reject', comment: '다시', reworkTo: 'plan' });
  await kept.fx.waitFor(() => reviewBriefs(kept.fx).length >= 2);
  assert.match(reviewBriefs(kept.fx)[1], /## 그대로 두기로 한 지적\n.*\n- \[minor\] 옛 스크립트: 아직 옛 경로를 쓴다\n/);
});

test('findings left over by going on past the limit are handed on as kept', async (t) => {
  for (const conductor of [true, false]) {
    const { fx, id } = await startPlanReview(t, { conductor, maxRework: 0 });
    if (!conductor) {
      await fx.engine.decide(id, { nodeId: 'check', visit: fx.pause(id).visit, action: 'proceed' });
      await fx.pauseOf(id, 'approve');
    }
    const lock = fx.get(id).steps.check.ruled?.find((r) => r.finding.title === '잠금 없음');
    assert.deepEqual([lock?.action, lock?.by, lock?.reason], conductor ? ['keep', '지휘자', '구현에서 다룸'] : ['keep', '사람', undefined]);
    await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시', reworkTo: 'plan' });
    await fx.waitFor(() => reviewBriefs(fx).length === 2);
    const brief = reviewBriefs(fx)[1];
    assert.doesNotMatch(brief, /## 고치기로 한 지적/);
    assert.match(brief, conductor ? /- \[critical\] 잠금 없음: 두 창이 함께 쓴다 \(이유: 구현에서 다룸\)\n/ : /- \[critical\] 잠금 없음: 두 창이 함께 쓴다\n/);
    assert.match(brief, /- \[minor\] 옛 스크립트: /);
  }
});

test('without a conductor, a kept finding is handed on without its reviewer and stays when a review that passes repeats it', async (t) => {
  const def = linearDef('two-reviewers', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', maxRework: 0, more: [[{ ai: 'claude' }]] } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['check', 'plan'], ['approve', 'plan']]);
  const fx = setup(t, { defs: [def] });
  let verdict = 'reject';
  fx.agent.script = (req, role) => (role === 'review' ? { structured: { verdict, findings: [req.ai === 'codex' ? LOCK : OLD_SCRIPT] } } : undefined);
  const { id } = await fx.start({ defId: 'two-reviewers' });
  await fx.pauseOf(id, 'review_exhausted');
  await fx.engine.decide(id, { nodeId: 'check', visit: fx.pause(id).visit, action: 'proceed' });
  await fx.pauseOf(id, 'approve');
  const kept = fx.get(id).steps.check.ruled;
  verdict = 'pass';
  await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시', reworkTo: 'plan' });
  await fx.pauseOf(id, 'approve');
  const briefs = reviewBriefs(fx);
  assert.equal(briefs.length, 4);
  assert.match(briefs[2], /## 그대로 두기로 한 지적\n.*\n- \[critical\] 잠금 없음: 두 창이 함께 쓴다\n- \[minor\] 옛 스크립트: 아직 옛 경로를 쓴다\n/);
  assert.equal(kept?.length, 2);
  assert.deepEqual(fx.get(id).steps.check.ruled, kept);
});

test('sending the work back behind the document forgets the rulings', async (t) => {
  const { fx, id } = await startPlanReview(t, { conductor: true });
  const sendBack = async (reworkTo: string) => {
    await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시', reworkTo });
    if (reworkTo === 'chat') await fx.confirmChat(id);
    await fx.pauseOf(id, 'approve');
    return reviewBriefs(fx).at(-1)!;
  };
  const again = await sendBack('plan');
  assert.match(again, /옛 스크립트/);
  assert.doesNotMatch(again, /## 고치기로 한 지적/, 'the round before had no findings');
  assert.doesNotMatch(await sendBack('chat'), /# 앞선 검토/);
  assert.equal(reviewBriefs(fx).length, 5);
});

test('the second review of the changes is told what was ruled, before the commits', async (t) => {
  const { fx, id } = await startPlanReview(t, { conductor: false });
  const [, second, third] = reviewBriefs(fx);
  assert.match(second, /## 고치기로 한 지적\n.*\n- \[critical\] 잠금 없음: .*\n- \[minor\] 옛 스크립트: /);
  assert.doesNotMatch(second, /## 그대로 두기로 한 지적/);
  assert.doesNotMatch(third, /옛 스크립트/);
  let finals = 0;
  fx.agent.script = (_req, role) => (role === 'review' && ++finals === 1 ? REJECT() : undefined);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const [first, again, ...rest] = reviewBriefs(fx).filter(isFinal);
  assert.equal(rest.length, 0);
  assert.doesNotMatch(first, /# 앞선 검토/);
  assert.match(again, /# 앞선 검토\n이 변경은 아래 지적을 받고 고친 것이다\. 전체 변경을 다시 검토한다\.\n\n## 고치기로 한 지적\n.*\n- \[important\] 고칠 것: 이 부분을 고쳐라\n\n# 커밋\n/);
  assert.deepEqual(run.steps.review.ruled, []);
});

test('a duplicate of a finding to fix is not handed on as kept, and a round ruled twice counts once', () => {
  const [head, twin, left] = ['대표', '겹침', '둘 것']
    .map((title, i) => ({ id: `F${i + 1}`, severity: 'minor' as const, title, detail: 'd' }));
  const items: RuledItem[] = [
    { finding: head, action: 'fix' }, { finding: twin, action: 'keep', dupOf: 'F1' }, { finding: left, action: 'keep', reason: '범위 밖' },
  ];
  const step: FlowRun['steps'][string] = { nodeId: 'check', status: 'running', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] };
  saveRulings(step, { items, by: '지휘자', round: 1 });
  saveRulings(step, { items, by: '지휘자', round: 1 });
  assert.deepEqual(step.ruled?.map((r) => [r.finding.title, r.action, r.rounds]), [['둘 것', 'keep', [1]], ['대표', 'fix', undefined]]);
});

test('a run saved without reports is summed up as before', async (t) => {
  const fx = setup(t);
  fx.agent.script = (req, role) => (role === 'review' && req.brief.includes('# 작업 T2:') ? FAIL('리뷰 실패') : undefined);
  const { id } = await fx.start({ defId: 'sdd', startKind: 'write' });
  await fx.approve(id);
  await fx.pauseOf(id, 'failure');
  await fx.engine.stop();
  assert.ok(fx.get(id).steps.implement.attempts.some((a) => a.report !== undefined));
  fx.store.update(id, (r) => { for (const a of r.steps.implement.attempts) delete a.report; });
  const resumed = fx.restart();
  resumed.wt.head = fx.wt.head;
  await resumed.engine.recover();
  await resumed.engine.resolve(id, 'implement', 'retry');
  const run = await resumed.until(id, (r) => r.status === 'done');
  const doc = resumed.readDoc(run.artifacts.find((a) => a.nodeId === 'implement')!.file);
  assert.match(doc, /^# 구현 결과: .*\n\n- T1 첫 작업: 완료, 커밋 c1\n- T2 둘째 작업: 완료, 커밋 c2$/);
});

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const GEMINI_M = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;

// Every kind of call an engine makes: talk, plan, both reviews, notes and rulings of a conductor, a helper, a fix and its recheck.
function everyCallDef(mode: 'sequential' | 'parallel'): FlowDefinition {
  const implement: ImplementSetup = {
    mode, ...(mode === 'parallel' && { maxParallel: 2 }),
    taskReview: { reviewers: [[{ ...CODEX_M }]], recheck: [{ ...GEMINI_M }] },
    helpers: [{ when: [[{ kind: 'deps', op: 'gte', value: 0 }]], roles: [{ ...GEMINI_M }], task: '조사' }],
  };
  return {
    ...linearDef('every-call', [
      { id: 'chat', kind: 'chat', roles: [{ ...CLAUDE_M }], chat: { aiStarts: false } },
      { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
      { id: 'check', kind: 'review', roles: [{ ...CODEX_M }], review: { reworkTo: 'plan' } },
      { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
      { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement },
      { id: 'final', kind: 'review', roles: [{ ...CODEX_M }] },
      { id: 'report', kind: 'report' },
    ], [['check', 'plan'], ['approve', 'plan']]),
    conductor: { roles: [{ ...CLAUDE_M }] },
  };
}

function everyCallScript(plan: string, work: (req: AgentRequest) => void = () => {}): Script {
  let rejected = false;
  return (req, role) => {
    if (role === 'plan') return { text: plan };
    if (role === 'implement') work(req);
    if (role === 'review' && !rejected && req.brief.includes('# 작업별 리뷰')) {
      rejected = true;
      return REJECT();
    }
    if (role !== 'conductor') return undefined;
    return {
      text: JSON.stringify(req.brief.includes('# 물음: 작업 브리프 보강') ? { addition: '메모' }
        : { rulings: [{ id: 'F1', action: 'fix', reason: '고친다', dupOf: '' }], summary: '판정' }),
    };
  };
}

const writeTaskFiles = (req: AgentRequest) => {
  put(req.cwd, 'src/a.ts', `${taskOf(req)}\n`);
  put(req.cwd, `${taskOf(req)}.txt`, `${taskOf(req)}\n`);
};

type Runner = Pick<ReturnType<typeof setup>, 'engine' | 'pauseOf' | 'until' | 'get' | 'confirmChat' | 'approve'> & {
  agent: FakeAgent;
  start(over: { defId: string; photos?: string[] }): Promise<FlowRun>;
};

async function runEveryCall(fx: Runner, photos?: string[]): Promise<string> {
  const { id } = await fx.start({ defId: 'every-call', ...(photos && { photos }) });
  for (const [i, text] of ['첫 메시지', '둘째 메시지'].entries()) {
    await fx.pauseOf(id, 'chat');
    await fx.engine.chatSend(id, 'chat', text);
    await fx.until(id, (r) => r.chat.length === 2 * (i + 1) && r.steps.chat.pause?.kind === 'chat');
  }
  await fx.confirmChat(id);
  await fx.approve(id);
  await fx.until(id, (r) => r.status === 'done', 60_000);
  return id;
}

const LOOP_DEF = linearDef('every-round', [
  { id: 'loop', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'loop', loop: { goal: { text: '버튼을 파랗게' }, judge: [{ ...CODEX_M }] } } },
  { id: 'report', kind: 'report' },
]);

async function runLoop(fx: Runner, photos?: string[]): Promise<string> {
  let judged = 0;
  fx.agent.script = (_req, role) => (role === 'judge' && ++judged === 1
    ? { structured: { achieved: false, remaining: ['남음'] }, text: '{}' } : undefined);
  const { id } = await fx.start({ defId: LOOP_DEF.id, ...(photos && { photos }) });
  await fx.until(id, (r) => r.status === 'done');
  return id;
}

// Each routine gives the run and every request the fake AI got.
const ROUTINES: Record<string, (t: TestContext, withPhoto: boolean) => Promise<{ root: string; folder: string; runId: string; calls: AgentRequest[] }>> = {
  ...Object.fromEntries((['sequential', 'parallel'] as const).flatMap((mode) => [
    [mode, async (t: TestContext, withPhoto: boolean) => {
      const fx = setup(t, { defs: [everyCallDef(mode)] });
      fx.agent.script = everyCallScript(PLAN_TEXT);
      const runId = await runEveryCall(fx, withPhoto ? [fx.attach()] : undefined);
      return { root: fx.root, folder: fx.photos.folder(runId), runId, calls: fx.agent.calls };
    }],
    [`${mode} over two repositories`, async (t: TestContext, withPhoto: boolean) => {
      const fx = setupMulti(t, { defs: [everyCallDef(mode)] });
      fx.agent.script = everyCallScript(planOf([['backend'], ['frontend', 'T1']]), writeTaskFiles);
      const runId = await runEveryCall(fx, withPhoto ? [fx.attach()] : undefined);
      return { root: fx.root, folder: fx.photos.folder(runId), runId, calls: fx.agent.calls };
    }],
  ])),
  loop: async (t, withPhoto) => {
    const fx = setup(t, { defs: [LOOP_DEF] });
    const runId = await runLoop(fx, withPhoto ? [fx.attach()] : undefined);
    return { root: fx.root, folder: fx.photos.folder(runId), runId, calls: fx.agent.calls };
  },
};

const SECTION = '# 붙인 사진\n';
const sectionsIn = (brief: string) => brief.split(SECTION).length - 1;
// A conversation that goes on has been given the photos: its next message, its summary, and a fix in the thread of the implementation.
const goesOn = ({ brief }: AgentRequest) => brief === '둘째 메시지'
  || [BRIEF_HEAD.summary, BRIEF_HEAD.fix, BRIEF_HEAD.fixRepos].some((head) => brief.startsWith(head));

for (const [name, routine] of Object.entries(ROUTINES)) {
  test(`photos: every AI of a ${name} run is told of them once and may read their folder`, async (t) => {
    const { folder, calls } = await routine(t, true);
    const heads: string[] = Object.values(BRIEF_HEAD);
    for (const req of calls) {
      assert.ok(req.readDirs.includes(folder), `${JSON.stringify(req.readDirs)}\n${req.brief}`);
      assert.equal(sectionsIn(req.brief), goesOn(req) ? 0 : 1, req.brief);
      if (goesOn(req)) continue;
      const before = req.brief.slice(0, req.brief.indexOf(SECTION)).trimEnd();
      assert.ok(before.endsWith('# 작업 지시\n할 일') || heads.includes(before) || /\n# 흐름 실행\n[^#]*지금 노드: \S*$/.test(before), req.brief);
      assert.match(req.brief, /\n## 요청: 할 일\n- 사진 1: .+\.png(\n|$)/);
    }
    if (name === 'loop') assert.deepEqual([...new Set(calls.map(roleOf))], ['loop', 'judge']);
    else assert.deepEqual([...new Set(calls.map(roleOf))].sort(), ['chat', 'conductor', 'fix', 'helper', 'implement', 'plan', 'review', 'summary']);
  });
}

// The briefs and folders of each call, with what differs from one test run to the next taken out.
function digests(root: string, runId: string, calls: AgentRequest[]): string[] {
  const forward = (text: string) => text.replaceAll('\\', '/');
  const places: Array<[string, string]> = [[root, '<root>'], [os.homedir(), '<home>']];
  const names = places.flatMap(([place, name]) => [fs.realpathSync.native(place), place].map((found): [string, string] => [forward(found), name]))
    .sort(([a], [b]) => b.length - a.length);
  const plain = (text: string) => names.reduce((out, [found, name]) => out.replaceAll(found, name), forward(text))
    .replaceAll(runId, '<run>').replace(/m[0-9a-f]{8}-\d+/g, '<id>').replace(/\b[0-9a-f]{7,64}\b/g, '<hash>').replace(/answer \d+/g, 'answer');
  // Added since cd5ba74 for every run alike.
  const TASK_FOLDER = /\n\n# 바뀐 코드가 있는 폴더\n.*\n(.*)/;
  const asBefore = (brief: string) => brief.replace(`\n\n${TEMP_FILES_RULE}`, '').replace(TASK_FOLDER, '')
    .replace('판정하기 전에 지적이 가리키는 코드를 읽고 맞는지 확인한다. 읽지 못한 것이 있으면 무엇을 읽지 못했는지 summary에 적는다.\n\n', '')
    .replace(',"why":"danger" 또는 "ask" 또는 빈 문자열', '').replace(/\nwhy에는 물음의 .*/, '');
  const dirsBefore = ({ brief, readDirs }: AgentRequest) => readDirs.filter((dir) => dir !== TASK_FOLDER.exec(brief)?.[1]);
  return calls.map((req) => createHash('sha256').update(JSON.stringify([plain(asBefore(req.brief)), dirsBefore(req).map(plain)])).digest('hex').slice(0, 12));
}

// Taken from code that tells no AI about photos (cd5ba74): a run without one must not differ by a character.
const WITHOUT_PHOTOS: Record<string, string> = {
  sequential: 'ad8a2e119bc4 5ee8bccd0a15 333433fff0bd 0babe63e443e 22dc1a5ddbf2 8050551cb32a 9097aa82eb8d 47ec54fc27a7 363f5085009d 25f24e9395bd 5c33018c0c13 e7b26cad679e e1b33276c800 2eca54d54b35 b8d52ffe0486 d05397fd9bb4 a4ba93d1ad35',
  'sequential over two repositories': '545e1d958cbd 5ee8bccd0a15 333433fff0bd 7121ddf26eb4 876626e3658f c5f10c78c0d3 623e417ebcab 79a32e50d8ec fcaf8230fa16 88fbea0a7efa 6bb20246e601 551275171769 5d1fbb63b901 d4f0a7f0ead7 3c2dda6fea1a 01019a8497a1 2fcb8f045c8e',
  parallel: 'ad8a2e119bc4 5ee8bccd0a15 333433fff0bd 0babe63e443e 22dc1a5ddbf2 8050551cb32a 9097aa82eb8d 0c235ab125a4 363f5085009d 25f24e9395bd 5c33018c0c13 e7b26cad679e 3365dc889648 2eca54d54b35 ccccb9c744b3 29c542e9d804 6547041502f5',
  'parallel over two repositories': '545e1d958cbd 5ee8bccd0a15 333433fff0bd 7121ddf26eb4 876626e3658f c5f10c78c0d3 e02abb363a6f 5afdd6387515 2e7e8bc416a1 88fbea0a7efa 6bb20246e601 20fa4608474c 604ca83a17d8 66c9d9fe86c5 5a1fbef2f858 043b2e70ef4b 533119766772',
  loop: '5337ba14cbf7 a4a8ec27d6c2 fb6ca74a6d38 981512046843',
};

for (const [name, routine] of Object.entries(ROUTINES)) {
  test(`photos: a ${name} run without one is briefed as before`, async (t) => {
    const { root, runId, calls } = await routine(t, false);
    assert.deepEqual(digests(root, runId, calls), WITHOUT_PHOTOS[name].split(' '));
  });
}

test('report: says how many photos the run has and where they are, and nothing without any', async (t) => {
  const def = linearDef('photo-report', [{ id: 'chat', kind: 'chat', ai: 'claude' }, { id: 'report', kind: 'report' }]);
  for (const withPhotos of [false, true]) {
    const fx = setup(t, { defs: [def] });
    const { id } = await fx.start({ defId: def.id, ...(withPhotos && { photos: [fx.attach('one'), fx.attach('two')] }) });
    await fx.pauseOf(id, 'chat');
    if (withPhotos) {
      await fx.engine.chatSend(id, 'chat', '', undefined, [fx.attach('three')]);
      await fx.until(id, (r) => r.chat.length === 2 && r.steps.chat.pause?.kind === 'chat');
    }
    await fx.confirmChat(id);
    const run = await fx.until(id, (r) => r.status === 'done');
    const text = fx.readDoc(run.artifacts.find((a) => a.kind === 'report')!.file);
    const line = withPhotos ? `붙인 사진: 3장 (${fx.photos.folder(id)})\n\n` : '';
    assert.ok(text.includes(`## 작업 지시\n\n할 일\n\n${line}## 산출물\n`), text);
  }
});
