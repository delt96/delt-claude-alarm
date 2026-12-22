import { codexCommand, hubTokenSource, loadConfig, readSavedToken } from '../shared/config.js';
import { CONFIG_DIR } from '../shared/constants.js';
import { installCrashGuard, logStartup } from '../shared/crash-guard.js';
import { logger } from '../shared/logger.js';
import { CodexAdapter } from './adapter.js';
import { startDaemon } from './daemon-start.js';
import { createAdapterShutdown } from './shutdown.js';
import { resolveAdapterHub } from './hub-target.js';
import { acquireLock, controlEndpoint } from './instance-lock.js';

const WAIT_MIN_MS = 2000;
const WAIT_MAX_MS = 30_000;

installCrashGuard('codex adapter');
// Once the hub is gone its pipes break; without listeners every log line would become an uncaught EPIPE.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
const config = loadConfig();
const supervised = process.argv.includes('--watch-stdin');
const endpoint = controlEndpoint(CONFIG_DIR);

let adapter: CodexAdapter | undefined;
let release: (() => Promise<void>) | undefined;
const shutdown = createAdapterShutdown({
  signals: process,
  stdin: supervised ? process.stdin : undefined,
  stop: () => adapter?.stop(),
  release: () => release?.(),
  exit: () => process.exit(0),
});

// On Windows `hub stop` kills the hub without running its exit handlers, so stdin EOF is the only sign the parent is gone.
if (supervised) process.stdin.resume();

function send(message: object, then?: () => void): void {
  if (!process.send || !process.connected) {
    then?.();
    return;
  }
  // With a callback, a channel that closes between the check and the send reports here instead of throwing.
  process.send(message, undefined, undefined, (err: Error | null) => {
    if (err) logger.debug(`Report to the parent not delivered: ${err.message}`);
    then?.();
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function takeLock(): Promise<boolean> {
  let delay = WAIT_MIN_MS;
  let waitReason: string | undefined;
  for (;;) {
    const lock = await acquireLock(endpoint, {
      pid: process.pid,
      token: config.hub.token ?? '',
      currentToken: readSavedToken,
      onStop: () => {
        if (supervised) logger.warn('Stopped by claude-alarm codex stop; the hub will not start the Codex adapter again until you turn Codex (GPT) off and on in Settings or restart the hub');
        shutdown();
      },
    });
    if (lock.kind === 'owner') {
      release = lock.close;
      if (waitReason !== undefined) logger.info('Codex adapter took over: the other adapter has stopped');
      return true;
    }
    if (!supervised) {
      if (lock.kind === 'held') {
        logger.info(`Codex adapter already running (PID: ${lock.pid})`);
        send({ type: 'codex-already-running', pid: lock.pid }, () => process.exit(0));
      } else {
        logger.error(`Codex adapter cannot start: ${lock.error}`);
        send({ type: 'codex-lock-failed', error: lock.error }, () => process.exit(1));
      }
      return false;
    }
    const reason = lock.kind === 'held' ? `held:${lock.pid}` : `unknown:${lock.error}`;
    if (reason !== waitReason) {
      waitReason = reason;
      if (lock.kind === 'held') logger.info(`Another Codex adapter is running (PID: ${lock.pid}); this one takes over when it stops`);
      else logger.warn(`Codex adapter control endpoint is unavailable (${lock.error}); retrying`);
    }
    await sleep(delay);
    delay = Math.min(delay * 2, WAIT_MAX_MS);
  }
}

void takeLock().then(async (owned) => {
  if (!owned) return;
  logStartup('Codex adapter');
  const command = codexCommand(config.codex?.command);
  const daemon = await startDaemon(command);
  if (daemon.ok) logger.info(`Codex daemon: ${daemon.status}`);
  else if (!daemon.notFound) logger.warn(`Codex daemon could not be started: ${daemon.error}`);
  const { host, port } = resolveAdapterHub(config);
  adapter = new CodexAdapter({
    command,
    hub: { host, port, token: hubTokenSource(process.env.CLAUDE_ALARM_HUB_TOKEN, config.hub.token) },
    onFirstConnect: (outcome) => send({ type: 'codex-first-connect', ...outcome }),
  });
  adapter.start();
});
