import { writeSync } from 'node:fs';
import { loadConfig } from '../shared/config.js';
import { resolveWorkflowsHub } from '../workflows-cli.js';
import { findAgyAncestor, listProcesses } from './ancestry.js';
import { runAgyHook } from './hook.js';

const STDIN_CAP = 1024 * 1024;
const STDIN_WAIT_MS = 2000;
const HARD_EXIT_MS = 8500;

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, STDIN_WAIT_MS);
    process.stdin.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > STDIN_CAP) return finish();
      chunks.push(chunk);
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));
setTimeout(() => process.exit(0), HARD_EXIT_MS).unref();

try {
  let hub: ReturnType<typeof resolveWorkflowsHub> | undefined;
  await runAgyHook({
    readStdin,
    write: (text) => { writeSync(1, text); },
    post: async (body) => {
      hub ??= resolveWorkflowsHub(loadConfig().hub);
      const res = await fetch(`${hub.baseUrl}/api/agy/hook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(hub.token ? { Authorization: `Bearer ${hub.token}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(2000),
      });
      return res.json();
    },
    findAgyPid: async () => findAgyAncestor(await listProcesses(), process.pid),
    env: process.env,
  });
} catch {}
process.exit(0);
