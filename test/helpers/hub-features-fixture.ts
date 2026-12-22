// Must stay the first import: it redirects the home directory before any src module reads it.
import '../isolate-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import WebSocket from 'ws';
import type { FlowRun } from '../../src/flow/types.js';
import { dashboardCookieValue } from '../../src/hub/auth.js';
import type { FeatureOptions } from '../../src/hub/features.js';
import { HubServer, type HubFlowOptions } from '../../src/hub/server.js';
import { CONFIG_FILE } from '../../src/shared/constants.js';
import type { AppConfig, FlowConfigInput } from '../../src/shared/types.js';
import { ALL_CAPS, COMBOS, FakeAgent } from './flow-engine-fixture.js';

type Headers = Record<string, string>;

export const TOKEN = 'isolated-hub-features-token';
export const AUTH: Headers = { Authorization: `Bearer ${TOKEN}` };
export const COOKIE: Headers = { Cookie: `ca_session=${dashboardCookieValue(TOKEN)}` };
export const REMOTE: Headers = { ...COOKIE, 'X-Test-Remote': '1' };
export const FEATURES = '/api/settings/features';
const RUNS = '/api/flows/runs';

export type StartOptions = {
  /** Everything in config.json besides `hub`; the hub starts with the same values. */
  config?: Record<string, unknown>;
  features?: FeatureOptions;
  flow?: HubFlowOptions;
  withoutToken?: boolean;
};

export async function until<T>(read: () => T | Promise<T>, ready: (value: T) => unknown = Boolean): Promise<T> {
  const end = Date.now() + 8_000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  } while (Date.now() < end);
  assert.fail('timed out waiting for hub state');
}

export function gitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' });
  git('init', '--quiet');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'start');
  return dir;
}

export function featureHub(t: TestContext, port: number) {
  assert.equal(os.homedir(), process.env.HOME);
  assert.equal(os.homedir(), process.env.USERPROFILE);
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'hub-features-'));
  const repo = path.join(dir, 'repo');
  const docs = path.join(dir, 'docs');
  fs.mkdirSync(docs);
  const agent = new FakeAgent();
  const flowConfig: FlowConfigInput = {
    enabled: true,
    combos: COMBOS.map((combo) => ({ ...combo })),
    repos: [{ id: 'repo', path: repo }],
    docDirs: [{ id: 'docs', path: docs }],
  };

  // fetch refuses to send a Host header of its own, so every request goes through http.request.
  function request(url: string, { method = 'GET', headers = COOKIE, body }: { method?: string; headers?: Headers; body?: string } = {}) {
    return new Promise<{ status: number; text: string; json: any }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: url, method, agent: false,
        headers: { ...(method === 'POST' && { 'Content-Type': 'application/json' }), ...headers },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          const isJson = String(res.headers['content-type']).startsWith('application/json');
          resolve({ status: res.statusCode ?? 0, text, json: isJson ? JSON.parse(text) : undefined });
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  const fx = {
    dir, repo, docs, agent, flowConfig, request,

    async start({ config = {}, features, flow, withoutToken = false }: StartOptions = {}): Promise<HubServer> {
      const hubConfig = { host: '127.0.0.1', port, token: TOKEN };
      fx.write({ hub: hubConfig, ...config });
      const hub = new HubServer({
        ...config,
        hub: withoutToken ? { host: hubConfig.host, port } : hubConfig,
        notifications: { desktop: false, sound: false },
      } as AppConfig, {
        features,
        flow: {
          dir, caps: ALL_CAPS, agent: agent.run,
          termination: { confirmEnded: async () => 'ended', endHandle: async () => {} },
          limits: async (ai, model) => ({ ai, model, limits: null, readAt: Date.now() }),
          isLocalRequest: (req) => req.headers['x-test-remote'] === undefined,
          ...flow,
        },
        readGeminiLimits: async () => null,
      });
      t.after(async () => {
        await hub.stop();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
      });
      await hub.start();
      return hub;
    },

    write(content: unknown): void {
      fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
      fs.writeFileSync(CONFIG_FILE, typeof content === 'string' ? content : JSON.stringify(content));
    },
    bytes: (): Buffer => fs.readFileSync(CONFIG_FILE),
    saved: (): any => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')),

    get: (url: string, headers?: Headers) => request(url, { headers }),
    post: (url: string, body: unknown = {}, headers?: Headers) => request(url, { method: 'POST', headers, body: JSON.stringify(body) }),
    setFlow: (enabled: boolean) => fx.post(`${FEATURES}/flow`, { enabled }),

    async startRun(defId = 'sdd'): Promise<FlowRun> {
      const res = await fx.post(RUNS, { defId, instruction: '작업 지시', repoId: 'repo', docDirId: 'docs' });
      assert.equal(res.status, 201, res.text);
      return res.json.run;
    },
    async run(id: string): Promise<FlowRun> {
      const res = await fx.get(`${RUNS}/${id}`);
      assert.equal(res.status, 200, res.text);
      return res.json.run;
    },

    async socket(headers: Headers = COOKIE, query = '') {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/dashboard${query}`, { headers });
      t.after(() => ws.terminate());
      const inbox: any[] = [];
      ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const features = (): string[] | undefined => inbox.findLast((m) => m.type === 'hub_info')?.features;
      await until(features);
      return { ws, inbox, features };
    },
  };
  return fx;
}
