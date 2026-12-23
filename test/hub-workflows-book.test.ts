// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { HubServer } from '../src/hub/server.js';
import { until } from './helpers/fake-codex-daemon.js';
import { WorkflowBook, readWorkflowReport, workflowNotice } from '../src/hub/workflows.js';
import type { WorkflowInfo } from '../src/shared/workflows.js';

const wf = (o: Partial<WorkflowInfo>): WorkflowInfo => ({ runId: 'wf_a-1', name: 'demo', status: 'running', phases: [], agentsStarted: 3, agentsFinished: 1, runningLabels: [], ...o });
const HOUR = 60 * 60 * 1000;

test('running then completed fires one completed event', () => {
  const b = new WorkflowBook();
  assert.deepEqual(b.report('s1', 'app', [wf({})], 1), []);
  const ev = b.report('s1', 'app', [wf({ status: 'completed', durationMs: 6_566_009, outputTokens: 4_612_345, agentsStarted: 38, agentsFinished: 38, finishedAt: 2 })], 2);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].kind, 'completed');
  assert.equal(ev[0].workflow.sessionId, 's1');
  assert.equal(ev[0].workflow.session, 'app');
  assert.deepEqual(workflowNotice(ev[0], 'en'), { title: 'Workflow done: demo', message: '38 agents · 1h 49m · 4.6M out', level: 'success', everywhere: true });
  assert.deepEqual(b.report('s1', 'app', [wf({ status: 'completed', finishedAt: 2 })], 3), []);
});

test('first report of a finished run is silent', () => {
  const b = new WorkflowBook();
  assert.deepEqual(b.report('s1', 'app', [wf({ status: 'completed', finishedAt: 5 })], 5), []);
  assert.deepEqual(b.report('s1', 'app', [wf({ status: 'failed', finishedAt: 5 })], 6), []);
});

test('a resumed run is announced again when it ends again', () => {
  const b = new WorkflowBook();
  const events = [
    ...b.report('s1', 'app', [wf({})], 1),
    ...b.report('s1', 'app', [wf({ status: 'completed', finishedAt: 2 })], 2),
    ...b.report('s1', 'app', [wf({})], 3),
    ...b.report('s1', 'app', [wf({ status: 'completed', finishedAt: 4 })], 4),
  ];
  assert.deepEqual(events.map((e) => e.kind), ['completed', 'completed']);
});

test('failed and killed notices', () => {
  const b = new WorkflowBook();
  b.report('s1', 'app', [wf({ runId: 'wf_f-1' }), wf({ runId: 'wf_k-1' })], 1);
  const ev = b.report('s1', 'app', [
    wf({ runId: 'wf_f-1', status: 'failed', durationMs: 4600, error: 'Error: boom\r\n    at x' }),
    wf({ runId: 'wf_k-1', status: 'killed', durationMs: 4600 }),
  ], 2);
  assert.deepEqual(ev.map((e) => e.kind), ['failed', 'killed']);
  assert.deepEqual(workflowNotice(ev[0], 'en'), { title: 'Workflow failed: demo', message: '3 agents · 5s\nError: boom', level: 'error', everywhere: true });
  assert.deepEqual(workflowNotice(ev[1], 'en'), { title: 'Workflow killed: demo', message: '1/3 agents · 5s', level: 'warning', everywhere: false });
});

test('notice copy leaves out blank parts and keeps only the first error line', () => {
  const b = new WorkflowBook();
  b.report('s1', 'app', [wf({ runId: 'wf_x-1' }), wf({ runId: 'wf_y-1' })], 1);
  const ev = b.report('s1', 'app', [
    wf({ runId: 'wf_x-1', status: 'completed', startedAt: 1000, finishedAt: 61_000 }),
    wf({ runId: 'wf_y-1', status: 'failed', error: 'first\nsecond' }),
  ], 2);
  assert.equal(workflowNotice(ev[0], 'en').message, '3 agents · 1m');
  assert.equal(workflowNotice(ev[1], 'en').message, '3 agents\nfirst');
});

test('disconnect stops running runs and keeps them listed', () => {
  const b = new WorkflowBook();
  b.report('s1', 'app', [wf({}), wf({ runId: 'wf_b-1', status: 'completed', finishedAt: 1 })], 1);
  const ev = b.disconnect('s1', 10);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].kind, 'stopped');
  assert.deepEqual(workflowNotice(ev[0], 'en'), { title: 'Workflow stopped: demo', message: 'app disconnected while it ran', level: 'warning', everywhere: false });
  const all = b.all(10);
  assert.equal(all.length, 2);
  assert.equal(all[0].status, 'stopped');
  assert.equal(all[0].finishedAt, 10);
  assert.deepEqual(b.disconnect('s1', 11), []);
});

test('a run cut off by a disconnect is announced when it is reported finished', () => {
  const b = new WorkflowBook();
  b.report('s1', 'app', [wf({})], 1);
  b.disconnect('s1', 2);
  const ev = b.report('s2', 'app', [wf({ status: 'completed', finishedAt: 3 })], 3);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].kind, 'completed');
  assert.equal(ev[0].workflow.sessionId, 's2');
  assert.equal(b.all(3)[0].sessionId, 's2');
});

test("a report replaces the session's own runs only", () => {
  const b = new WorkflowBook();
  b.report('s1', 'one', [wf({ runId: 'wf_a-1' }), wf({ runId: 'wf_b-1' })], 1);
  b.report('s2', 'two', [wf({ runId: 'wf_c-1' })], 1);
  assert.deepEqual(b.report('s1', 'one', [wf({ runId: 'wf_a-1' })], 2), []);
  assert.deepEqual(b.all(2).map((w) => w.runId).sort(), ['wf_a-1', 'wf_c-1']);
});

test('live owners keep separate rows and announce the same run end once', () => {
  const b = new WorkflowBook();
  b.report('s1', 'one', [wf({})], 1);
  b.report('s2', 'two', [wf({})], 2);
  assert.deepEqual(b.all(2).map((w) => [w.sessionId, w.session, w.status]), [
    ['s1', 'one', 'running'], ['s2', 'two', 'running'],
  ]);
  const done = wf({ status: 'completed', finishedAt: 3 });
  assert.deepEqual(b.report('s1', 'one', [done], 3).map((e) => e.workflow.sessionId), ['s1']);
  assert.deepEqual(b.report('s2', 'two', [done], 4), []);
  assert.equal(b.all(4).length, 2);
});

test('a live owner does not inherit another owner\'s running history', () => {
  const b = new WorkflowBook();
  b.report('s1', 'one', [wf({})], 1);
  b.report('s2', 'two', [wf({})], 2);
  assert.deepEqual(b.report('s3', 'three', [wf({ status: 'completed', finishedAt: 3 })], 3), []);
  assert.deepEqual(b.report('s2', 'two', [wf({ status: 'failed', finishedAt: 4 })], 4).map((e) => e.workflow.sessionId), ['s2']);
  b.report('s2', 'two', [], 5);
  assert.equal(b.all(5).find((w) => w.sessionId === 's1')?.status, 'running');
});

test('a finished entry hands over silently and a reporting owner is live again', () => {
  const b = new WorkflowBook();
  b.report('s1', 'one', [wf({})], 1);
  const done = wf({ status: 'completed', finishedAt: 2 });
  assert.equal(b.report('s1', 'one', [done], 2).length, 1);
  b.disconnect('s1', 3);
  assert.deepEqual(b.report('s2', 'two', [done], 4), []);
  assert.deepEqual(b.all(4).map((w) => w.sessionId), ['s2']);
  b.disconnect('s2', 5);
  b.report('s2', 'two', [wf({})], 6);
  b.report('s3', 'three', [wf({})], 7);
  assert.deepEqual(b.all(7).map((w) => w.sessionId), ['s2', 's3']);
});

test('all orders and prunes', () => {
  const b = new WorkflowBook();
  const now = 100 * HOUR;
  const finished = Array.from({ length: 25 }, (_, i) => wf({ runId: `wf_f-${i}`, status: 'completed', finishedAt: now - i * 1000 }));
  b.report('s1', 'app', [
    wf({ runId: 'wf_old-1', status: 'completed', finishedAt: now - 13 * HOUR }),
    wf({ runId: 'wf_nofinish-1', status: 'failed' }),
    ...finished,
  ], now);
  b.report('s2', 'app', [
    wf({ runId: 'wf_r-b', startedAt: 5 }),
    wf({ runId: 'wf_r-a', startedAt: 5 }),
    wf({ runId: 'wf_r-new', startedAt: 9 }),
    wf({ runId: 'wf_r-none' }),
  ], now);
  const all = b.all(now);
  assert.deepEqual(all.slice(0, 4).map((w) => w.runId), ['wf_r-new', 'wf_r-a', 'wf_r-b', 'wf_r-none']);
  const rest = all.slice(4);
  assert.equal(rest.length, 20);
  assert.deepEqual(rest.map((w) => w.runId), finished.slice(0, 20).map((w) => w.runId));
  assert.ok(!all.some((w) => w.runId === 'wf_old-1' || w.runId === 'wf_nofinish-1'));
  const allowed = new Set([...Object.keys(wf({})), 'sessionId', 'session', 'startedAt', 'finishedAt']);
  for (const w of all) assert.deepEqual(Object.keys(w).filter((k) => !allowed.has(k)), []);
});

test('readWorkflowReport drops malformed entries', () => {
  assert.deepEqual(readWorkflowReport('x'), []);
  assert.deepEqual(readWorkflowReport(null), []);
  assert.deepEqual(readWorkflowReport([
    { runId: '../x' },
    { ...wf({}), status: 'weird' },
    wf({ agentsStarted: -1 }),
    { ...wf({}), phases: 'x' },
    { ...wf({}), name: 5 },
    { ...wf({}), agentsFinished: 1.5 },
    null,
    'wf_a-1',
  ]), []);
  assert.equal(readWorkflowReport(Array.from({ length: 60 }, (_, i) => wf({ runId: `wf_n-${i}` }))).length, 50);

  const [p] = readWorkflowReport([{ ...wf({}), phases: [null, { title: 'P1', started: 1, finished: 0 }, { title: 5, started: 1, finished: 0 }, { title: 'P2', started: -1, finished: 0 }] }]);
  assert.deepEqual(p.phases, [{ title: 'P1', started: 1, finished: 0 }]);
  const [many] = readWorkflowReport([wf({ phases: Array.from({ length: 31 }, (_, i) => ({ title: `P${i}`, started: 0, finished: 0 })) })]);
  assert.equal(many.phases.length, 30);
  const [longPhase] = readWorkflowReport([wf({ phases: [{ title: 'p'.repeat(100), started: 0, finished: 0 }] })]);
  assert.equal(longPhase.phases[0].title.length, 80);

  assert.deepEqual(readWorkflowReport([{ ...wf({}), runningLabels: [{}, 'a', 7, 'b'] }])[0].runningLabels, ['a', 'b']);
  assert.equal(readWorkflowReport([wf({ runningLabels: ['1', '2', '3', '4', '5', '6', '7'] })])[0].runningLabels.length, 5);
  assert.equal(readWorkflowReport([wf({ runningLabels: ['x'.repeat(100)] })])[0].runningLabels[0].length, 80);
  assert.deepEqual(readWorkflowReport([{ ...wf({}), runningLabels: 'a' }])[0].runningLabels, []);

  const [s] = readWorkflowReport([wf({ name: 'n'.repeat(200), currentPhase: 'c'.repeat(100), targetRepo: 't'.repeat(2000), error: 'e'.repeat(400) })]);
  assert.equal(s.name.length, 120);
  assert.equal(s.currentPhase?.length, 80);
  assert.equal(s.targetRepo?.length, 1024);
  assert.equal(s.error?.length, 300);
  assert.ok(!('currentPhase' in readWorkflowReport([{ ...wf({}), currentPhase: 5 }])[0]));

  const [n] = readWorkflowReport([{ ...wf({}), startedAt: -1, durationMs: NaN, outputTokens: Infinity, finishedAt: '5', cacheReadTokens: 7, extra: 'x' }]);
  for (const k of ['startedAt', 'durationMs', 'outputTokens', 'finishedAt', 'extra']) assert.ok(!(k in n), k);
  assert.equal(n.cacheReadTokens, 7);

  const dup = readWorkflowReport([wf({ runId: 'wf_d-1', name: 'first' }), wf({ runId: 'wf_d-1', name: 'second' })]);
  assert.equal(dup.length, 1);
  assert.equal(dup[0].name, 'first');
});

test('each dashboard gets a workflow notice in its own language', async (t) => {
  const PORT = 7949;
  const hub = new HubServer({ hub: { host: '127.0.0.1', port: PORT, token: 't' }, language: 'ko', notifications: { desktop: false, sound: false } } as any);
  const outbound: unknown[][] = [];
  (hub as any).notifier.notifyWithSession = async (...args: unknown[]) => { outbound.push(args); };
  await hub.start();
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await hub.stop();
  });
  const open = async (path: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}?token=t`);
    sockets.push(ws);
    const inbox: any[] = [];
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    return { ws, inbox };
  };
  const korean = await open('/ws/dashboard');
  const english = await open('/ws/dashboard');
  const silent = await open('/ws/dashboard');
  korean.ws.send(JSON.stringify({ type: 'dashboard_language', language: 'ko' }));
  english.ws.send(JSON.stringify({ type: 'dashboard_language', language: 'en' }));
  const spoken = () => [...(hub as any).dashboardSocketInfo.values()].filter((i: any) => i.language).length;
  await until(() => spoken() === 2);

  const channel = await open('/ws/channel');
  channel.ws.send(JSON.stringify({ type: 'register', session: { id: 'a', name: 'a', status: 'idle', connectedAt: 0, lastActivity: 0, cwd: '/w/a', channelEnabled: true } }));
  const report = (run: WorkflowInfo) => channel.ws.send(JSON.stringify({ type: 'workflows', sessionId: 'a', workflows: [run] }));
  report(wf({ name: 'review' }));
  report(wf({ name: 'review', status: 'completed', finishedAt: Date.now(), durationMs: 5000 }));

  const titles: Array<[{ inbox: any[] }, string, string]> = [
    [korean, '워크플로 완료: review', '에이전트 3개 · 5초'],
    [english, 'Workflow done: review', '3 agents · 5s'],
    [silent, '워크플로 완료: review', '에이전트 3개 · 5초'],
  ];
  for (const [dash, title, message] of titles) {
    const note = await until(() => dash.inbox.find((m) => m.type === 'notification'));
    assert.deepEqual([note.title, note.message, note.level, note.sessionId], [title, message, 'success', 'a']);
  }
  assert.deepEqual(outbound, [['a', 'a', '[a] 워크플로 완료: review', '에이전트 3개 · 5초', 'success']]);
});

test('workflow notices have Korean wording for every outcome', () => {
  const b = new WorkflowBook();
  b.report('s1', 'app', [wf({ runId: 'wf_c-1' }), wf({ runId: 'wf_f-1' }), wf({ runId: 'wf_k-1' }), wf({ runId: 'wf_s-1' })], 1);
  const ended = b.report('s1', 'app', [
    wf({ runId: 'wf_c-1', status: 'completed', durationMs: 4600, outputTokens: 4_612_345 }),
    wf({ runId: 'wf_f-1', status: 'failed', error: 'boom' }),
    wf({ runId: 'wf_k-1', status: 'killed' }),
    wf({ runId: 'wf_s-1' }),
  ], 2);
  const notices = [...ended, ...b.disconnect('s1', 3)].map((e) => workflowNotice(e, 'ko'));
  assert.deepEqual(notices.map((n) => [n.title, n.message]), [
    ['워크플로 완료: demo', '에이전트 3개 · 5초 · 출력 4.6M'],
    ['워크플로 실패: demo', '에이전트 3개\nboom'],
    ['워크플로 강제 종료: demo', '에이전트 1/3개'],
    ['워크플로 중단: demo', '실행 중에 app 연결이 끊겼습니다'],
  ]);
});
