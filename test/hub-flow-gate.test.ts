// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { HubServer, type HubFlowOptions } from '../src/hub/server.js';
import { HUB_FEATURES } from '../src/shared/constants.js';
import { dashboardCookieValue, isCookieOnlyAuth } from '../src/hub/auth.js';

// 7980-7988 are taken by other hub tests that run in parallel with this file.
const OFF = 7960;
const ON = 7961;
const REMOTE = 7962;
const ASSETS = 7963;
const META = 7964;
const TOKEN = 'flow-gate-test';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const COOKIE = { Cookie: `ca_session=${dashboardCookieValue(TOKEN)}` };
const LIB_JS = '/flow/vendor/drawflow/drawflow.min.js';
const LIB_CSS = '/flow/vendor/drawflow/drawflow.min.css';

let tmp: string;
let junction: string;
const hubs: HubServer[] = [];

function hubConfig(port: number, flow?: object) {
  return { hub: { host: '127.0.0.1', port, token: TOKEN }, notifications: { desktop: false, sound: false }, ...(flow ? { flow } : {}) } as any;
}

async function startHub(port: number, flow?: object, options: { flow?: HubFlowOptions } = {}): Promise<HubServer> {
  const hub = new HubServer(hubConfig(port, flow), { ...options, flow: { models: { codex: async () => [], gemini: async () => [] }, ...options.flow } });
  await hub.start();
  hubs.push(hub);
  return hub;
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-flow-gate-'));
  const assets = path.join(tmp, 'assets');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(assets, 'vendor'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(assets, 'flow.html'), '<!doctype html><title>temp flow page</title>');
  fs.writeFileSync(path.join(assets, 'vendor', 'ok.js'), 'window.ok = true;');
  fs.writeFileSync(path.join(outside, 'secret.js'), 'window.secret = true;');
  fs.writeFileSync(path.join(tmp, 'config.json'), '{"secret":true}');
  junction = path.join(assets, 'vendor', 'link');
  fs.symlinkSync(outside, junction, 'junction');

  await startHub(OFF);
  await startHub(ON, { enabled: true });
  await startHub(REMOTE, { enabled: true }, { flow: { isLocalRequest: () => false } });
  await startHub(ASSETS, { enabled: true }, { flow: { assetDir: assets } });
});

after(async () => {
  await Promise.all(hubs.map((h) => h.stop()));
  fs.unlinkSync(junction);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const settle = () => new Promise((r) => setTimeout(r, 200));

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };

// http.get sends the path as written; fetch and new URL() would normalize ../ and %2e%2e before the hub sees them.
function get(port: number, rawPath: string, headers: Record<string, string> = AUTH): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: rawPath, headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
}

function openSocket(port: number, wsPath: string, headers: Record<string, string> = AUTH): Promise<{ ws: WebSocket; inbox: any[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, { headers });
    const inbox: any[] = [];
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, inbox }));
    ws.on('error', reject);
  });
}

function closeSocket(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) { resolve(); return; }
    ws.once('close', () => resolve());
    ws.close();
  });
}

async function dashboardFeatures(port: number): Promise<string[] | undefined> {
  const dash = await openSocket(port, '/ws/dashboard');
  await settle();
  await closeSocket(dash.ws);
  const infos = dash.inbox.filter((m) => m.type === 'hub_info');
  assert.equal(infos.length, 1, 'a dashboard socket gets exactly one hub_info');
  return infos[0].features;
}

test('a hub without flow.enabled answers 404 for the tab, its files and the flow API, and tells dashboards no flow feature', async () => {
  assert.equal((await get(OFF, '/flow')).status, 404);
  assert.equal((await get(OFF, LIB_JS)).status, 404);
  assert.equal((await get(OFF, '/api/flows/runs')).status, 404);
  assert.deepEqual(await dashboardFeatures(OFF), [...HUB_FEATURES]);
});

test('a flow-enabled hub serves a local dashboard the tab page and library files with their own content types', async () => {
  const page = await get(ON, '/flow');
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-type']), /^text\/html/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.body, fs.readFileSync(fileURLToPath(new URL('../src/dashboard/flow.html', import.meta.url)), 'utf8'));

  const js = await get(ON, LIB_JS);
  assert.equal(js.status, 200);
  assert.match(String(js.headers['content-type']), /^text\/javascript/);
  assert.equal(js.headers['x-content-type-options'], 'nosniff');
  const css = await get(ON, LIB_CSS);
  assert.equal(css.status, 200);
  assert.match(String(css.headers['content-type']), /^text\/css/);

  assert.equal((await get(ON, '/flow/vendor/drawflow/LICENSE')).status, 404, 'a file type outside the table is not served');
  assert.equal((await get(ON, '/flow/vendor/drawflow')).status, 404, 'a folder is not served');
});

test('on a flow-enabled hub only the local dashboard socket gets the flow feature; channel sockets keep the old list', async () => {
  assert.deepEqual(await dashboardFeatures(ON), [...HUB_FEATURES, 'flow']);

  const ch = await openSocket(ON, '/ws/channel');
  ch.ws.send(JSON.stringify({ type: 'register', session: { id: 'flow-gate-ch', name: 'ch', status: 'idle', connectedAt: 0, lastActivity: 0, cwd: '/w', channelEnabled: true } }));
  await settle();
  await closeSocket(ch.ws);
  assert.deepEqual(ch.inbox.filter((m) => m.type === 'hub_info'), [{ type: 'hub_info', features: [...HUB_FEATURES] }]);
});

test('an unauthenticated flow request gets 401 before the flag or locality is looked at', async () => {
  for (const port of [OFF, ON, REMOTE]) {
    for (const p of ['/flow', LIB_JS, '/api/flows/runs']) {
      assert.equal((await get(port, p, {})).status, 401, `${port} ${p}`);
    }
  }
});

test('a flow-enabled hub treats a request it does not see as local like a hub with the flag off', async () => {
  assert.equal((await get(REMOTE, '/flow')).status, 404);
  assert.equal((await get(REMOTE, LIB_JS)).status, 404);
  assert.equal((await get(REMOTE, '/api/flows/runs')).status, 404);
  assert.deepEqual(await dashboardFeatures(REMOTE), [...HUB_FEATURES]);
});

test('options.flow.assetDir is the only place the hub serves flow files from', async () => {
  const page = await get(ASSETS, '/flow');
  assert.equal(page.status, 200);
  assert.equal(page.body, '<!doctype html><title>temp flow page</title>');
  assert.equal((await get(ASSETS, '/flow/vendor/ok.js')).status, 200);
  assert.equal((await get(ASSETS, LIB_JS)).status, 404);
});

test('vendor requests that reach the handler cannot leave the vendor folder', async () => {
  for (const raw of [
    '/flow/vendor/..%5c..%5cconfig.json',
    '/flow/vendor/%2e%2e%5cflow.html',
    '/flow/vendor/..%2fflow.html',
    '/flow/vendor/link/secret.js',
  ]) {
    const reply = await get(ASSETS, raw);
    assert.equal(reply.status, 404, raw);
    assert.doesNotMatch(reply.body, /secret|temp flow page/, raw);
  }
  assert.equal((await get(ASSETS, '/flow/vendor/%E0%A4%A')).status, 404, 'a broken percent-encoding is a 404, not a 500');
});

test('a dashboard socket gets hub_info after the existing initial messages, which keep their order', async () => {
  const dash = await openSocket(ON, '/ws/dashboard');
  await settle();
  await closeSocket(dash.ws);
  const types = dash.inbox.map((m) => m.type);
  assert.equal(types.indexOf('permission_pending'), types.indexOf('sessions_list') + 1);
  const info = types.indexOf('hub_info');
  for (const t of ['sessions_list', 'permission_pending', 'codex_adapters', 'questions_pending', 'usage_limits', 'workflows_list']) {
    assert.ok(types.indexOf(t) >= 0 && types.indexOf(t) < info, `${t} comes before hub_info in ${types.join(',')}`);
  }
});

test('isCookieOnlyAuth is true only for a valid session cookie with no Authorization header and no ?token=', () => {
  const cookie = COOKIE.Cookie;
  const req = (headers: Record<string, string>, url = '/ws/dashboard') => ({ headers, url });
  assert.equal(isCookieOnlyAuth(req({ cookie }), TOKEN), true);
  assert.equal(isCookieOnlyAuth(req({ cookie }), undefined), false);
  assert.equal(isCookieOnlyAuth(req({ cookie: 'ca_session=wrong' }), TOKEN), false);
  assert.equal(isCookieOnlyAuth(req({}), TOKEN), false);
  assert.equal(isCookieOnlyAuth(req({ cookie, authorization: `Bearer ${TOKEN}` }), TOKEN), false);
  assert.equal(isCookieOnlyAuth(req({ cookie, authorization: 'Bearer wrong' }), TOKEN), false);
  assert.equal(isCookieOnlyAuth(req({ cookie }, `/ws/dashboard?token=${TOKEN}`), TOKEN), false);
  assert.equal(isCookieOnlyAuth(req({ cookie }, '/ws/dashboard?token='), TOKEN), false);
});

test('the hub remembers for each dashboard socket whether it is local and authenticated by the cookie alone', async () => {
  const hub = await startHub(META, { enabled: true }, { flow: { isLocalRequest: (req: http.IncomingMessage) => req.headers['x-test-remote'] === undefined } });
  const info = () => [...(hub as any).dashboardSocketInfo.values()];
  const cookieOnly = await openSocket(META, '/ws/dashboard', COOKIE);
  const queryToken = await openSocket(META, `/ws/dashboard?token=${TOKEN}`, COOKIE);
  const remote = await openSocket(META, '/ws/dashboard', { ...COOKIE, 'X-Test-Remote': '1' });
  await settle();
  assert.deepEqual(info(), [
    { isLocal: true, cookieOnly: true },
    { isLocal: true, cookieOnly: false },
    { isLocal: false, cookieOnly: true },
  ]);
  assert.deepEqual(remote.inbox.find((m) => m.type === 'hub_info')?.features, [...HUB_FEATURES]);
  await Promise.all([cookieOnly, queryToken, remote].map((s) => closeSocket(s.ws)));
  await settle();
  assert.deepEqual(info(), []);
});

function post(port: number, rawPath: string, headers: Record<string, string> = AUTH): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'POST', agent: false,
      headers: { ...headers, 'Content-Type': 'application/json' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ name: 'x', nodes: [], edges: [], baseHash: 'none' }));
  });
}

test('the definition editor API needs a token and a local request on a flow-enabled hub', async () => {
  const writes = ['/api/flows/definitions', '/api/flows/definitions/flow-abc', '/api/flows/definitions/flow-abc/delete'];
  for (const port of [OFF, ON, REMOTE]) {
    assert.equal((await get(port, '/api/flows/definitions', {})).status, 401, `${port} GET`);
    for (const p of writes) assert.equal((await post(port, p, {})).status, 401, `${port} ${p}`);
  }
  for (const port of [OFF, REMOTE]) {
    assert.equal((await get(port, '/api/flows/definitions')).status, 404, `${port} GET`);
    for (const p of writes) assert.equal((await post(port, p)).status, 404, `${port} ${p}`);
  }
  assert.equal((await get(ON, '/api/flows/definitions')).status, 200);
});
