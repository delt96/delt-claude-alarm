import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

// Notes what each process was started with, and ends the one under test before it does anything.
const PROBE = `import fs from 'node:fs';
const script = (process.argv[1] ?? '').replaceAll('\\\\', '/');
fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify([script.split('/').slice(-2).join('/'), process.env.CLAUDE_ALARM_FLOW_JOB ?? null]) + '\\n');
if (script.endsWith('/hub/server.js') || script.endsWith('/codex/main.js')) process.exit(0);
`;

test('a hub and a Codex adapter started inside an AI task do not take over its mark', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = path.join(dir, 'probe.mjs');
  fs.writeFileSync(probe, PROBE);
  fs.mkdirSync(path.join(dir, '.claude-alarm'));
  // Port 9 is never a hub, so nothing answers in its place.
  fs.writeFileSync(path.join(dir, '.claude-alarm', 'config.json'), JSON.stringify({ hub: { host: '127.0.0.1', port: 9, token: 'token-of-the-test' } }));
  for (const [args, child] of [[['hub', 'start', '-d'], 'hub/server.js'], [['codex', 'start'], 'codex/main.js']] as const) {
    const log = path.join(dir, child.replace('/', '-'));
    spawnSync(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(probe).href, CLI, ...args], {
      env: {
        ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_ALARM_FLOW_JOB: '1', PROBE_LOG: log,
        NODE_OPTIONS: '--import ' + pathToFileURL(probe).href,
      },
      encoding: 'utf8', timeout: 60_000, windowsHide: true,
    });
    const started = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(started.some(([script, mark]) => script === 'src/cli.ts' && mark === '1'), JSON.stringify(started));
    assert.deepEqual(started.filter(([script]) => script === child), [[child, null]], args.join(' '));
  }
});
