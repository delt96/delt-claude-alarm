// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentResult } from '../src/flow/agents.js';
import { containedRealPath, writeContainedDoc } from '../src/flow/paths.js';
import { workBefore } from '../src/flow/steps.js';
import { PLAN_TASK_FORMAT } from '../src/flow/tasks.js';
import { FakeAgent, PLAN_TEXT, deferred, linearDef, rejectsWith, roleOf, setup } from './helpers/flow-engine-fixture.js';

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
  const { id } = await fx.start();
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
  const { id } = await fx.start();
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
  const { id } = await fx.start();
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
