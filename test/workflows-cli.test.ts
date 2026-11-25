// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatWorkflowList, resolveWorkflowsHub, workflowsCommand } from '../src/workflows-cli.js';
import { DEFAULT_HUB_HOST, DEFAULT_HUB_PORT } from '../src/shared/constants.js';
import type { HubWorkflow } from '../src/shared/workflows.js';

const NOW = new Date(2026, 10, 25, 13, 0).getTime();
const base = (o: Partial<HubWorkflow>): HubWorkflow => ({
  runId: 'wf_a-1', name: 'demo', status: 'running', phases: [], agentsStarted: 0, agentsFinished: 0, runningLabels: [],
  sessionId: 's1', session: 'claude-alarm', ...o,
});

const running = base({
  runId: 'wf_run-1', name: 'law-secretary-demo-build', session: 'meeting-notes-b4', targetRepo: 'C:\\workspace\\law-secretary',
  phases: [{ title: 'Backend core', started: 18, finished: 18 }, { title: 'Backend law', started: 3, finished: 1 }, { title: 'Frontend', started: 0, finished: 0 }, { title: 'Demo', started: 0, finished: 0 }],
  currentPhase: 'Backend law', agentsStarted: 21, agentsFinished: 19, runningLabels: ['T10 implement', 'T11 review'],
  outputTokens: 2_900_000, startedAt: NOW - 58 * 60_000,
});
const failed = base({ runId: 'wf_fail-1', name: 'wf-fail-probe', status: 'failed', durationMs: 4600, finishedAt: new Date(2026, 10, 25, 12, 57).getTime(), error: 'Error: boom\n    at x.js:1' });
const killed = base({ runId: 'wf_stop-1', name: 'wf-stop-probe', status: 'killed', durationMs: 3000, finishedAt: new Date(2026, 10, 25, 12, 56).getTime() });
const done = base({ runId: 'wf_rev-1', name: 'law-secretary-xhigh-review', status: 'completed', session: 'meeting-notes-b4', durationMs: 41 * 60_000, outputTokens: 1_200_000, finishedAt: new Date(2026, 10, 25, 12, 41).getTime() });

test('formatWorkflowList prints running and finished sections', () => {
  assert.equal(formatWorkflowList([running, failed, killed, done], NOW), [
    'Running',
    '  law-secretary-demo-build  meeting-notes-b4 → C:\\workspace\\law-secretary (guess)',
    '    Backend law 2/4 phases · 19/21 agents · 58m · 2.9M out',
    '    now: T10 implement, T11 review',
    'Finished',
    '  ✗ wf-fail-probe  claude-alarm · 12:57 · 5s · Error: boom',
    '  ■ wf-stop-probe  claude-alarm · 12:56 · 3s · killed',
    '  ✓ law-secretary-xhigh-review  meeting-notes-b4 · 12:41 · 41m · 1.2M out',
  ].join('\n'));
});

test('an empty list says so', () => {
  assert.equal(formatWorkflowList([], NOW), 'No workflows.');
});

test('blank parts are left out with their separators', () => {
  const t = formatWorkflowList([base({}), base({ runId: 'wf_s-1', status: 'stopped' })], NOW);
  assert.equal(t, [
    'Running',
    '  demo  claude-alarm',
    '    0/0 agents',
    'Finished',
    '  ■ demo  claude-alarm · stopped',
  ].join('\n'));
  assert.doesNotMatch(t, /NaN|undefined/);
});

function fakeFetch(res: { status: number; body?: unknown } | Error) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (res instanceof Error) throw res;
    return new Response(JSON.stringify(res.body ?? {}), { status: res.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, o: (s: string) => { out.push(s); }, e: (s: string) => { err.push(s); } };
}

const BASE = 'http://127.0.0.1:7890';

test('--json prints the hub list as JSON', async () => {
  const f = fakeFetch({ status: 200, body: { workflows: [done] } });
  const c = io();
  const code = await workflowsCommand(['--json'], { fetch: f.fn, baseUrl: BASE, token: 'tok', out: c.o, err: c.e });
  assert.equal(code, 0);
  assert.equal(JSON.parse(c.out.join('\n')).workflows[0].runId, 'wf_rev-1');
  assert.equal(f.calls[0].url, `${BASE}/api/workflows`);
  assert.equal((f.calls[0].init?.headers as Record<string, string>).Authorization, 'Bearer tok');
  assert.deepEqual(c.err, []);
});

test('text output without a token sends no Authorization header', async () => {
  const f = fakeFetch({ status: 200, body: { workflows: [] } });
  const c = io();
  assert.equal(await workflowsCommand([], { fetch: f.fn, baseUrl: BASE, out: c.o, err: c.e }), 0);
  assert.deepEqual(c.out, ['No workflows.']);
  assert.equal((f.calls[0].init?.headers as Record<string, string> | undefined)?.Authorization, undefined);
});

test('a 200 with an unexpected body is an error', async () => {
  for (const body of ['<html>', '{}', 'null']) {
    const c = io();
    const fetchBody: typeof fetch = async () => new Response(body, { status: 200 });
    assert.equal(await workflowsCommand([], { fetch: fetchBody, baseUrl: BASE, out: c.o, err: c.e }), 1, body);
    assert.deepEqual(c.err, ['Hub answered 200 with an unexpected body.']);
    assert.deepEqual(c.out, []);
  }
});

test('workflow hub target prefers environment, then config, then defaults', () => {
  const config = { host: '127.0.0.2', port: 7981, token: 'config-token' };
  assert.deepEqual(resolveWorkflowsHub(config, {
    CLAUDE_ALARM_HUB_HOST: '::1', CLAUDE_ALARM_HUB_PORT: '7982', CLAUDE_ALARM_HUB_TOKEN: 'env-token',
  }), { baseUrl: 'http://[::1]:7982', token: 'env-token', tokenFromEnv: true });
  assert.deepEqual(resolveWorkflowsHub(config, {}), {
    baseUrl: 'http://127.0.0.2:7981', token: 'config-token', tokenFromEnv: false,
  });
  assert.deepEqual(resolveWorkflowsHub({}, {}), {
    baseUrl: `http://${DEFAULT_HUB_HOST}:${DEFAULT_HUB_PORT}`, token: undefined, tokenFromEnv: false,
  });
});

test('a rejected environment token is attributed to its variable', async () => {
  const c = io();
  assert.equal(await workflowsCommand([], { fetch: fakeFetch({ status: 401 }).fn, baseUrl: BASE, tokenFromEnv: true, out: c.o, err: c.e }), 1);
  assert.deepEqual(c.err, ['The hub rejected the token in CLAUDE_ALARM_HUB_TOKEN.']);
});

test('a hub that is not running is reported, exit 1', async () => {
  const f = fakeFetch(new TypeError('fetch failed'));
  const c = io();
  assert.equal(await workflowsCommand([], { fetch: f.fn, baseUrl: BASE, out: c.o, err: c.e }), 1);
  assert.match(c.err.join('\n'), /Hub is not running at http:\/\/127\.0\.0\.1:7890\. Start it with: claude-alarm hub start -d/);
});

test('401, 404 and unknown arguments', async () => {
  let c = io();
  assert.equal(await workflowsCommand([], { fetch: fakeFetch({ status: 401 }).fn, baseUrl: BASE, out: c.o, err: c.e }), 1);
  assert.deepEqual(c.err, ['The hub rejected the token in ~/.claude-alarm/config.json (claude-alarm token).']);

  c = io();
  assert.equal(await workflowsCommand([], { fetch: fakeFetch({ status: 404 }).fn, baseUrl: BASE, out: c.o, err: c.e }), 1);
  assert.deepEqual(c.err, ['Hub answered 404. Update and restart the hub.']);

  c = io();
  assert.equal(await workflowsCommand([], { fetch: fakeFetch({ status: 500 }).fn, baseUrl: BASE, out: c.o, err: c.e }), 1);
  assert.deepEqual(c.err, ['Hub answered 500.']);

  c = io();
  const f = fakeFetch({ status: 200, body: { workflows: [] } });
  assert.equal(await workflowsCommand(['--x'], { fetch: f.fn, baseUrl: BASE, out: c.o, err: c.e }), 1);
  assert.deepEqual(c.err, ['Usage: claude-alarm workflows [--json]']);
  assert.equal(f.calls.length, 0);
});
