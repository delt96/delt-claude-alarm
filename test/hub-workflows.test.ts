// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { HubServer } from '../src/hub/server.js';

const PORT = 7988;
const settle = () => new Promise((r) => setTimeout(r, 150));

function connect(path: string, inbox: any[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}?token=t`);
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

const wf = (o: Record<string, unknown>) => ({ runId: 'wf_a-1', name: 'demo', status: 'running', phases: [], agentsStarted: 3, agentsFinished: 1, runningLabels: [], ...o });
const lastList = (inbox: any[]) => inbox.filter((m) => m.type === 'workflows_list').pop()?.workflows;
const notifications = (inbox: any[]) => inbox.filter((m) => m.type === 'notification');

test('hub relays workflows, announces the end and serves /api/workflows', async () => {
  const hub = new HubServer({ hub: { host: '127.0.0.1', port: PORT, token: 't' } } as any);
  await hub.start();
  const calls: any[][] = [];
  (hub as any).notifier.notifyWithSession = async (...args: any[]) => { calls.push(args); };
  try {
    const a = await connect('/ws/channel', []);
    a.send(JSON.stringify({ type: 'register', session: { id: 'a', name: 'a', status: 'idle', connectedAt: 0, lastActivity: 0, cwd: '/w/a', channelEnabled: true } }));
    const b = await connect('/ws/channel', []);
    b.send(JSON.stringify({ type: 'register', session: { id: 'b', name: 'b', status: 'idle', connectedAt: 0, lastActivity: 0, cwd: '/w/b', channelEnabled: true } }));
    await settle();
    const dash: any[] = [];
    const d = await connect('/ws/dashboard', dash);
    await settle();
    assert.deepEqual(lastList(dash), []);
    const usageAt = dash.findIndex((m) => m.type === 'usage_limits');
    const listAt = dash.findIndex((m) => m.type === 'workflows_list');
    assert.ok(usageAt >= 0 && listAt > usageAt);

    a.send(JSON.stringify({ type: 'workflows', sessionId: 'a', workflows: [wf({})] }));
    await settle();
    let list = lastList(dash);
    assert.equal(list.length, 1);
    assert.equal(list[0].session, 'a');
    assert.equal(list[0].sessionId, 'a');
    assert.equal(list[0].status, 'running');

    a.send(JSON.stringify({ type: 'workflows', sessionId: 'a', workflows: [wf({ status: 'completed', finishedAt: Date.now(), durationMs: 5000 })] }));
    await settle();
    const done = notifications(dash);
    assert.equal(done.length, 1);
    assert.equal(done[0].title, 'Workflow done: demo');
    assert.equal(done[0].level, 'success');
    assert.equal(done[0].sessionId, 'a');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'a');
    assert.equal(calls[0][1], 'a');
    assert.equal(calls[0][2], '[a] Workflow done: demo');
    assert.equal(calls[0][4], 'success');

    const listsBefore = dash.filter((m) => m.type === 'workflows_list').length;
    b.send(JSON.stringify({ type: 'workflows', sessionId: 'a', workflows: [] }));
    b.send(JSON.stringify({ type: 'workflows', workflows: [wf({ runId: 'wf_c-3' })] }));
    await settle();
    assert.equal(dash.filter((m) => m.type === 'workflows_list').length, listsBefore);
    assert.equal(notifications(dash).length, 1);
    assert.equal(lastList(dash)[0].status, 'completed');

    const ok = await fetch(`http://127.0.0.1:${PORT}/api/workflows`, { headers: { Authorization: 'Bearer t' } });
    assert.equal(ok.status, 200);
    const body = await ok.json() as any;
    assert.equal(body.workflows.length, 1);
    assert.equal(body.workflows[0].status, 'completed');
    const denied = await fetch(`http://127.0.0.1:${PORT}/api/workflows`);
    assert.equal(denied.status, 401);

    a.send(JSON.stringify({ type: 'workflows', sessionId: 'a', workflows: [wf({ runId: 'wf_b-2', name: 'second' })] }));
    await settle();
    a.close();
    await settle();
    const last = notifications(dash).pop();
    assert.equal(last.title, 'Workflow stopped: second');
    assert.equal(last.message, 'a disconnected while it ran');
    assert.equal(last.level, 'warning');
    assert.equal(calls.length, 1);
    list = lastList(dash);
    assert.equal(list.find((w: any) => w.runId === 'wf_b-2')?.status, 'stopped');

    b.send(JSON.stringify({ type: 'workflows', sessionId: 'b', workflows: [wf({ runId: 'wf_d-4', name: 'third' })] }));
    await settle();
    const beforeDelete = dash.length;
    const del = await fetch(`http://127.0.0.1:${PORT}/api/sessions/b`, { method: 'DELETE', headers: { Authorization: 'Bearer t' } });
    assert.equal(del.status, 200);
    await settle();
    assert.equal(notifications(dash).pop().title, 'Workflow stopped: third');
    assert.equal(lastList(dash).find((w: any) => w.runId === 'wf_d-4')?.status, 'stopped');
    const deleted = dash.slice(beforeDelete);
    const disconnectedAt = deleted.findIndex((m) => m.type === 'session_disconnected' && m.sessionId === 'b');
    const stoppedAt = deleted.findIndex((m) => m.type === 'notification' && m.title === 'Workflow stopped: third');
    assert.ok(disconnectedAt >= 0 && stoppedAt > disconnectedAt);
    const beforeMissing = dash.length;
    const missing = await fetch(`http://127.0.0.1:${PORT}/api/sessions/missing`, { method: 'DELETE', headers: { Authorization: 'Bearer t' } });
    assert.equal(missing.status, 404);
    await settle();
    assert.ok(!dash.slice(beforeMissing).some((m) => m.type === 'workflows_list'));

    b.close();
    d.close();
  } finally {
    await hub.stop();
  }
});

test('the hub applies only complete, valid workflow snapshots from the owning socket', async () => {
  const hub = new HubServer({ hub: { host: '127.0.0.1', port: PORT, token: 't' } } as any);
  await hub.start();
  const calls: any[][] = [];
  (hub as any).notifier.notifyWithSession = async (...args: any[]) => { calls.push(args); };
  try {
    const inbox: any[] = [];
    const dashboard = await connect('/ws/dashboard', inbox);
    let channel = await connect('/ws/channel', []);
    const register = () => channel.send(JSON.stringify({ type: 'register', session: { id: 'a', name: 'a', status: 'idle', connectedAt: 0, lastActivity: 0, cwd: '/w/a', channelEnabled: true } }));
    register();
    const send = (snapshot: number, index: number, count: number, workflows: ReturnType<typeof wf>[]) => {
      channel.send(JSON.stringify({ type: 'workflows', sessionId: 'a', workflows, part: { snapshot, index, count } }));
    };
    const rows = Array.from({ length: 51 }, (_, i) => wf({ runId: `wf_run-${i}` }));
    send(1, 0, 2, rows.slice(0, 50));
    await settle();
    assert.deepEqual(lastList(inbox), []);
    send(1, 1, 2, rows.slice(50));
    await settle();
    assert.equal(lastList(inbox).length, 51);

    const done = wf({ runId: 'wf_run-1', status: 'completed', finishedAt: Date.now() });
    const next = [done, ...rows.slice(2), wf({ runId: 'wf_new-1' })];
    send(2, 0, 2, next.slice(0, 50));
    send(2, 1, 21, next.slice(50));
    await settle();
    assert.ok(lastList(inbox).some((w: any) => w.runId === 'wf_run-0'));
    assert.equal(notifications(inbox).length, 0);
    send(3, 0, 2, next.slice(0, 50));
    send(2, 1, 2, next.slice(50));
    await settle();
    assert.ok(lastList(inbox).some((w: any) => w.runId === 'wf_run-0'));
    send(3, 1, 2, next.slice(50));
    await settle();
    assert.equal(lastList(inbox).length, 51);
    assert.ok(!lastList(inbox).some((w: any) => w.runId === 'wf_run-0'));
    assert.equal(calls.length, 1);

    send(4, 0, 2, rows.slice(0, 50));
    channel.close();
    await settle();
    channel = await connect('/ws/channel', []);
    register();
    send(4, 1, 2, rows.slice(50));
    await settle();
    assert.ok(!lastList(inbox).some((w: any) => w.status === 'running'));
    assert.ok(!lastList(inbox).some((w: any) => w.runId === 'wf_run-0'));
    channel.close();
    dashboard.close();
  } finally {
    await hub.stop();
  }
});
