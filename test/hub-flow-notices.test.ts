// Must stay the first import: it redirects the home directory before any src module reads it.
import { featureHub, gitRepo, until } from './helpers/hub-features-fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { TelegramBot } from '../src/hub/telegram.js';
import { FakeAgent, deferred, linearDef } from './helpers/flow-engine-fixture.js';

const PORT = 7950;
// Longer than the hub gathers the changes of a run before it sends them.
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

test('a failure the conductor settles is not told outside, one left to a person and one a restart cut off are told once', async (t) => {
  const received: Array<{ title: string; message: string; level: string }> = [];
  const webhook = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (chunk) => { body += chunk; }).on('end', () => {
      const { title, message, level } = JSON.parse(body);
      received.push({ title, message, level });
      res.end();
    });
  }).listen(0, '127.0.0.1');
  await once(webhook, 'listening');
  t.after(() => { webhook.closeAllConnections(); webhook.close(); });
  t.mock.method(TelegramBot.prototype, 'startPolling', () => {});
  const telegram = t.mock.method(TelegramBot.prototype, 'sendRoutineNotice', async () => {});

  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  const def = {
    ...linearDef('drafting', [{ id: 'draft', kind: 'write', roles: [{ ai: 'codex', model: 'codex-m', effort: 'high' }] }]),
    conductor: { roles: [{ ai: 'claude', model: 'claude-m', effort: 'low' }] },
  };
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([def]));
  let decision = deferred<string>();
  let writes = 0;
  fx.agent.script = async (req, role) => {
    if (role === 'conductor') return { text: JSON.stringify({ decision: await decision.promise, reason: '이유' }) };
    if (role !== 'write' || ++writes === 2) return undefined;
    if (writes === 4) {
      // Keeps the stopping hub waiting past the moment it sends the changes of a run.
      const ended = await FakeAgent.untilAborted(req);
      await settle();
      return ended;
    }
    return { status: 'failed', text: null, error: '초안 실패' };
  };
  const options = { config: {
    flow: fx.flowConfig, webhooks: [{ url: `http://127.0.0.1:${(webhook.address() as AddressInfo).port}/` }],
    telegram: { enabled: true, botToken: '1:test', chatId: '1' },
  } };
  const hub = await fx.start(options);
  const judging = (id: string) => until(() => fx.run(id), (run) => run.steps.draft.pause?.judging);

  const settled = await fx.startRun(def.id);
  await judging(settled.id);
  await settle();
  assert.deepEqual(received, []);
  decision.resolve('retry');
  await until(() => received.length);
  const done = { title: '[drafting] Finished', message: 'repo', level: 'success' };
  assert.deepEqual(received, [done]);

  decision = deferred<string>();
  const left = await fx.startRun(def.id);
  await judging(left.id);
  await settle();
  assert.equal(received.length, 1);
  decision.resolve('ask');
  await until(() => received.length > 1);
  await settle();
  const failed = { title: '[drafting] Stopped after a failure', message: 'repo · draft', level: 'error' };
  assert.deepEqual(received, [done, failed]);
  assert.deepEqual(telegram.mock.calls.map((c) => c.arguments), [done, failed].map(({ title, message }) => [title, message]));

  const { visit } = (await fx.run(left.id)).steps.draft.pause!;
  assert.equal((await fx.post(`/api/flows/runs/${left.id}/resolve`, { nodeId: 'draft', action: 'retry', visit })).status, 200);
  await until(() => writes === 4);
  await hub.stop();
  await settle();
  assert.deepEqual(received, [done, failed]);
  await fx.start(options);
  await until(() => received.length > 2);
  await settle();
  assert.deepEqual(received.slice(2), [{ title: '[drafting] Cut off by a restart of the hub', message: 'repo · draft', level: 'warning' }]);
});
