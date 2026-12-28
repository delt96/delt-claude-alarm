import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { text as readStreamText } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { codexCommand, loadConfig, loadConfigOrThrow, ensureConfigDir, setupMcpConfig, getOrCreateToken, setCodexEnabled, shouldOfferCodex, setHubToken, readSavedHub, readSavedFlow, ConfigFileError } from './shared/config.js';
import type { AppConfig } from './shared/types.js';
import { findCodex } from './codex/transport.js';
import { runFromCli, type RunIo } from './codex/run.js';
import { geminiRunFromCli } from './agy/run.js';
import { exitAfterFlush } from './codex/shutdown.js';
import { PID_FILE, LOG_FILE, DEFAULT_HUB_HOST, DEFAULT_HUB_PORT, CODEX_PID_FILE, CODEX_LOG_FILE, CONFIG_DIR, CONFIG_FILE, STATUSLINE_ORIGINAL_FILE, CONTROL_DIR, MOD_SETTINGS_BACKUP_FILE, FLOW_DIR } from './shared/constants.js';
import { logger } from './shared/logger.js';
import { installCrashGuard, logStartup } from './shared/crash-guard.js';
import { waitForHub, HUB_START_TIMEOUT_MS } from './hub/readiness.js';
import { hubUrlHost } from './shared/hub-url.js';
import { resolveAdapterHub } from './codex/hub-target.js';
import { startAdapter } from './codex/start-check.js';
import { controlEndpoint, queryOwner, requestStop } from './codex/instance-lock.js';
import { adapterStatus, legacyNote, stopAdapter, type ControlDeps } from './codex/control-cli.js';
import { installStatusLine, uninstallStatusLine } from './statusline/install.js';
import { installMod, isNpxPath, uninstallMod } from './mod/install.js';
import { agyFailure, agyFiles, agyLaunch, installAgy, uninstallAgy, type AgyInstallResult } from './agy/install.js';
import { claudeConfigDir } from './channel/peer-name.js';
import { resolveWorkflowsHub, workflowsCommand } from './workflows-cli.js';
import { FLOW_USAGE, runFlowCli } from './flow-cli.js';
import { FlowPolicy } from './flow/policy.js';
import { RunStore } from './flow/run-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const VERSION_USAGE = 'Usage: claude-alarm [--version | -v | version]';

export function readPackageVersion(pkgPath: string = path.join(__dirname, '..', 'package.json')): string {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: unknown } | null;
  const version = pkg?.version;
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new Error(`${pkgPath} has no valid version: ${JSON.stringify(version)}`);
  }
  return version;
}

type VersionCommandDeps = {
  pkgPath?: string;
  readVersion?: () => string;
  out?: (message: string) => void;
  err?: (message: string) => void;
};

export function versionCommand(args: string[], {
  pkgPath, readVersion = () => readPackageVersion(pkgPath), out = console.log, err = console.error,
}: VersionCommandDeps = {}): number {
  if (args.length > 0) {
    err(VERSION_USAGE);
    return 1;
  }
  try {
    out(readVersion());
    return 0;
  } catch (e) {
    err(`Unable to read the version: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function loginLink(displayHost: string, port: number, token?: string): string {
  return `http://${displayHost}:${port}/${token ? `?token=${encodeURIComponent(token)}` : ''}`;
}

function printUsage() {
  console.log(`
claude-alarm - Monitor Claude Code sessions with notifications

Usage:
  claude-alarm init             Setup everything and show next steps
  claude-alarm hub start [-d]   Start the hub server (-d for daemon)
  claude-alarm hub stop         Stop the hub daemon
  claude-alarm hub status       Show hub status
  claude-alarm setup [dir]      Add claude-alarm to .mcp.json
  claude-alarm test             Send a test notification
  claude-alarm token            Show current auth token
  claude-alarm token new        Replace the auth token with a new random one
  claude-alarm token set <token>
                                Use your own token (16+ characters), e.g. the hub's token on another PC
  claude-alarm codex enable     Start the Codex adapter together with the hub
  claude-alarm codex disable    Stop starting the Codex adapter with the hub
  claude-alarm codex start      Run the Codex adapter on its own (e.g. Codex on another PC)
  claude-alarm codex stop       Stop a running Codex adapter
  claude-alarm codex status     Show Codex adapter status
  claude-alarm codex run --brief <file|-> [--cwd <dir>] [--thread <id>] [--name <title>]
                         [--output-schema <file>] [--effort <level>] [--model <name>] [--approval-timeout <min>] [--timeout <min>] [--yolo]
                                Hand a task to Codex through the shared daemon and print the result as JSON
                                (--effort: the turn's reasoning effort, one the model offers, e.g. low, medium, high, xhigh;
                                 it carries over to later turns on the thread)
                                (--model: the turn's model in place of the config.toml default, e.g. gpt-6.2-astra)
                                (--yolo: no sandbox and no approvals, like codex --yolo)
                                (claude-alarm codex run --help: every option, the result JSON and exit codes)
  claude-alarm gemini run --brief <file|-> [--cwd <dir>] [--conversation <id>] [--output-schema <file>]
                         [--effort <level>] [--model <name>] [--mode <plan|accept-edits|auto>] [--timeout <min>] [--yolo]
                                Hand a task to agy (Antigravity CLI) headless and print the result as JSON
                                (claude-alarm gemini run --help: every option, the result JSON and exit codes)
  claude-alarm statusline install [--replace]
                                Show Claude 5-hour and weekly usage in the dashboard through Claude Code's status line
                                (--replace: replace an existing status line; uninstall puts it back)
  claude-alarm statusline uninstall
                                Remove the claude-alarm status line
  claude-alarm mod install      Let the dashboard run /compact and /clear in Claude Code sessions (a Claude Code mod)
  claude-alarm mod uninstall    Remove the claude-alarm mod from Claude Code settings
  claude-alarm agy install      Show agy (Antigravity CLI) windows on the dashboard: adds claude-alarm to agy's MCP servers, hooks and permissions
  claude-alarm agy uninstall    Remove claude-alarm from agy's settings
  claude-alarm workflows [--json]   List running and recently finished Claude Code workflows of connected sessions
${FLOW_USAGE}
  claude-alarm --version        Show version (-v, version)
  claude-alarm help             Show this help

Quick start:
  claude-alarm init
`);
}

async function checkForUpdates() {
  try {
    const currentVersion = readPackageVersion();

    const res = await fetch('https://registry.npmjs.org/@delt/claude-alarm/latest', {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return;
    const data = await res.json() as { version: string };
    const latestVersion = data.version;

    if (latestVersion !== currentVersion) {
      console.log(`\n⚠ New version available: ${currentVersion} → ${latestVersion}`);
      console.log(`  Run: npm install -g @delt/claude-alarm\n`);
    }
  } catch {
    // Silent fail - don't block startup
  }
}

// An AI task of a routine marks its environment so that the sessions in it stay off the dashboard. A hub or an adapter that it starts
// outlives it, and would hand the mark on to every session of its own.
function leaveFlowJob(): void {
  delete process.env.CLAUDE_ALARM_FLOW_JOB;
}

async function hubStart(daemon: boolean) {
  leaveFlowJob();
  const config = loadConfigOrThrow();
  const host = config.hub.host ?? DEFAULT_HUB_HOST;
  const port = config.hub.port ?? DEFAULT_HUB_PORT;
  const displayHost = hubUrlHost(host);

  // Check for updates (non-blocking)
  checkForUpdates();

  // Check if already running
  if (fs.existsSync(PID_FILE)) {
    const pid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
    if (isProcessRunning(pid)) {
      console.log(`Hub is already running (PID: ${pid}). Dashboard: ${loginLink(displayHost, port, config.hub.token)}`);
      return;
    }
    // Stale PID file
    fs.unlinkSync(PID_FILE);
  }

  if (daemon) {
    ensureConfigDir();
    const logFd = fs.openSync(LOG_FILE, 'a');
    const hubScript = path.join(__dirname, 'hub', 'server.js');

    const child = spawn(process.execPath, [hubScript], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env },
    });

    const pid = child.pid;
    if (!pid) {
      console.error('Failed to start hub daemon');
      process.exit(1);
    }
    fs.writeFileSync(PID_FILE, String(pid), 'utf-8');
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.unref();

    const startup = await waitForHub({
      url: `http://${displayHost}:${port}/api/status`,
      token: config.hub.token,
      pid,
      isAlive: () => !exited,
    });
    if (startup !== 'ready') {
      if (!exited) child.kill();
      if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
      console.error(startup === 'exited'
        ? `Hub exited during startup. See ${LOG_FILE}`
        : `Hub did not answer at http://${displayHost}:${port} within ${HUB_START_TIMEOUT_MS / 1000}s and was stopped. See ${LOG_FILE}`);
      process.exit(1);
    }

    console.log(`Hub started as daemon (PID: ${pid})`);
    console.log(`Dashboard: ${loginLink(displayHost, port, config.hub.token)}`);
    console.log(`Token: ${config.hub.token}`);
    console.log(`Logs: ${LOG_FILE}`);
  } else {
    // Foreground mode - import and run directly
    console.log(`Starting hub on http://${displayHost}:${port} (press Ctrl+C to stop)`);
    console.log(`Dashboard: ${loginLink(displayHost, port, config.hub.token)}`);
    console.log(`Token: ${config.hub.token}`);
    console.log(`Logs: ${LOG_FILE}`);
    installCrashGuard('hub foreground');
    logStartup('Hub foreground');
    const { HubServer } = await import('./hub/server.js');
    const shutdown = async () => {
      console.log('\nShutting down...');
      await hub.stop();
      removeHubPid(PID_FILE, process.pid);
      process.exit(0);
    };
    const hub = new HubServer(config, { onShutdown: shutdown });
    await hub.start();

    // Write PID file even in foreground
    ensureConfigDir();
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf-8');

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
}

function readHubPid(file: string): number | undefined {
  try {
    const text = fs.readFileSync(file, 'utf-8').trim();
    return /^\d+$/.test(text) ? Number(text) : NaN;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  }
}

function removeHubPid(file: string, pid: number): void {
  try {
    if (readHubPid(file) === pid) fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

async function listeningPid(port: number): Promise<number | undefined> {
  const [command, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess`]]
    : ['lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']];
  const { stdout } = await promisify(execFile)(command, args, { windowsHide: true, timeout: 5000, encoding: 'utf8' });
  const owners = new Set(stdout.trim().split(/\s+/).map(Number));
  const [owner] = owners;
  return owners.size === 1 && Number.isSafeInteger(owner) && owner > 0 ? owner : undefined;
}

type HubStopDeps = {
  pidFile?: string;
  hub?: Partial<AppConfig['hub']>;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  ownerPid?: typeof listeningPid;
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number) => void;
  out?: (message: string) => void;
  err?: (message: string) => void;
};

export async function hubStop({
  pidFile = PID_FILE, hub, env, fetch: hubFetch = fetch, ownerPid = listeningPid, isAlive = hubProcessExists,
  kill = (pid) => process.kill(pid, 'SIGTERM'), out = console.log, err = console.error,
}: HubStopDeps = {}): Promise<number> {
  const pid = readHubPid(pidFile);
  if (pid === undefined) {
    out('Hub is not running (no PID file found)');
    return 0;
  }
  const { baseUrl, token } = resolveWorkflowsHub(hub ?? readSavedHub(), env);
  const port = Number(new URL(baseUrl).port || 80);
  const refuse = () => {
    err(`Unable to verify the hub. No process was stopped (PID: ${pid}, port: ${port}).`);
    return 1;
  };
  const stopped = () => {
    removeHubPid(pidFile, pid);
    out(`Hub stopped (PID: ${pid})`);
    return 0;
  };
  if (!Number.isSafeInteger(pid) || pid <= 0) return refuse();

  const notFound = () => {
    removeHubPid(pidFile, pid);
    out('Hub process not found');
    return 0;
  };
  if (!isAlive(pid)) return notFound();

  const headers = authHeaders(token);
  let shutdownAccepted = false;
  try {
    const status = await hubFetch(`${baseUrl}/api/status`, { headers, redirect: 'manual', signal: AbortSignal.timeout(3000) });
    if (status.ok) {
      const body = await status.json().catch(() => null) as { pid?: unknown } | null;
      if (body?.pid !== pid) return refuse();
      const shutdown = await hubFetch(`${baseUrl}/api/shutdown`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}',
        redirect: 'manual', signal: AbortSignal.timeout(3000),
      });
      shutdownAccepted = shutdown.ok;
      if (shutdownAccepted) await shutdown.arrayBuffer();
    }
  } catch (error) {
    logger.debug('Hub shutdown request failed:', error);
  }
  if (shutdownAccepted) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (!isAlive(pid)) return stopped();
      await delay(100);
    }
  }

  try {
    const owner = await ownerPid(port);
    if (!isAlive(pid)) return notFound();
    if (owner !== pid) return refuse();
    kill(pid);
  } catch (error) {
    if (!isAlive(pid)) return notFound();
    logger.debug('Hub port owner could not be stopped:', error);
    return refuse();
  }
  return stopped();
}

async function hubStatus() {
  const config = loadConfig();
  const host = config.hub.host ?? DEFAULT_HUB_HOST;
  const port = config.hub.port ?? DEFAULT_HUB_PORT;
  const displayHost = hubUrlHost(host);

  // Check PID file
  let pidInfo = 'not running';
  if (fs.existsSync(PID_FILE)) {
    const pid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
    if (isProcessRunning(pid)) {
      pidInfo = `running (PID: ${pid})`;
    } else {
      pidInfo = 'not running (stale PID file)';
    }
  }

  // Try to reach the hub HTTP API
  try {
    const res = await fetch(`http://${displayHost}:${port}/api/status`, { headers: authHeaders(config.hub.token) });
    if (res.ok) {
      const data = await res.json() as any;
      console.log(`Hub: running (PID: ${data.pid})`);
      console.log(`Port: ${data.port}`);
      console.log(`Sessions: ${data.sessions}`);
      console.log(`Uptime: ${Math.round(data.uptime / 1000)}s`);
      console.log(`Dashboard: http://${displayHost}:${port}`);
      const token = config.hub.token;
      if (token) {
        console.log(`Token: ${token.slice(0, 8)}...(masked)`);
      }
      return;
    }
  } catch {
    // Hub not reachable
  }

  console.log(`Hub: ${pidInfo}`);
  console.log(`Configured: http://${displayHost}:${port}`);
}

function setup(targetDir?: string) {
  const mcpPath = setupMcpConfig(targetDir);
  console.log(`Added claude-alarm to ${mcpPath}`);
  console.log('\nTo use with Claude Code:');
  console.log('  1. Start the hub: claude-alarm hub start -d');
  console.log('  2. Run Claude Code: claude --dangerously-load-development-channels server:claude-alarm');
}

async function test() {
  const config = loadConfig();
  const host = config.hub.host ?? DEFAULT_HUB_HOST;
  const port = config.hub.port ?? DEFAULT_HUB_PORT;

  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.hub.token) {
      headers['Authorization'] = `Bearer ${config.hub.token}`;
    }
    const res = await fetch(`http://${hubUrlHost(host)}:${port}/api/notify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Test Notification',
        message: 'Claude Alarm is working! This is a test notification.',
        level: 'success',
      }),
    });

    if (res.ok) {
      console.log('Test notification sent! Check your desktop for the toast.');
    } else {
      console.error(`Hub returned ${res.status}. Is the hub running?`);
    }
  } catch {
    console.error('Could not reach hub. Start it first: claude-alarm hub start');
  }
}

function modFiles() {
  return { settingsFile: path.join(claudeConfigDir(), 'settings.json'), delimiter: path.delimiter, backupFile: MOD_SETTINGS_BACKUP_FILE };
}

function installModFromCli(): void {
  const files = modFiles();
  const result = installMod({ ...files, modDir: path.join(__dirname, '..', 'mod'), controlDir: CONTROL_DIR });
  if (result.ok) {
    console.log(`✓ claude-alarm mod ${result.action} in ${files.settingsFile}. Claude Code sessions started from now on show /compact and /clear on the dashboard.`);
  } else if (result.reason === 'npx') {
    console.error('Install claude-alarm globally first (npm i -g @delt/claude-alarm); an npx copy can move.');
    process.exitCode = 1;
  } else {
    console.error(`${files.settingsFile} is not valid JSON; nothing was changed.`);
    process.exitCode = 1;
  }
}

function agyFromCli(action: 'install' | 'uninstall'): void {
  const files = agyFiles();
  let result: AgyInstallResult;
  if (action === 'install') {
    const launch = agyLaunch(__dirname);
    if (!launch) {
      console.error('The claude-alarm build files were not found next to the CLI.');
      process.exitCode = 1;
      return;
    }
    result = installAgy(files, launch);
  } else {
    result = uninstallAgy(files);
  }
  if (!result.ok) {
    console.error(agyFailure(result));
    process.exitCode = 1;
    return;
  }
  if (result.changed.length === 0) {
    console.log(action === 'install' ? 'claude-alarm is already set up in agy.' : 'claude-alarm is not set up in agy.');
    return;
  }
  for (const file of result.changed) console.log(`✓ ${file}`);
  console.log('Restart open agy windows to pick this up.');
  if (action === 'install') {
    console.log('If claude-alarm or Node moves (e.g. npm reinstalls it elsewhere, or a Node version manager switches paths), run claude-alarm agy install again.');
    console.log('If the claude-alarm Hub was started before this version, restart it: claude-alarm hub stop, then claude-alarm hub start -d.');
  }
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function init() {
  const dir = process.cwd();
  const projectName = path.basename(dir);

  console.log(`\nclaude-alarm init for "${projectName}"\n`);

  const remote = await ask('Connect to a remote hub? (y/N): ');

  let env: Record<string, string> = {
    CLAUDE_ALARM_SESSION_NAME: projectName,
  };

  if (remote.toLowerCase() === 'y') {
    const host = await ask('Hub host (e.g. 192.168.1.100): ');
    const port = await ask('Hub port (default: 7900): ');
    const token = await ask('Hub token: ');

    if (!host) {
      console.error('Host is required.');
      process.exit(1);
    }
    env.CLAUDE_ALARM_HUB_HOST = host;
    if (port) env.CLAUDE_ALARM_HUB_PORT = port;
    if (token) env.CLAUDE_ALARM_HUB_TOKEN = token;
  }

  // Write .mcp.json
  const mcpPath = path.join(dir, '.mcp.json');
  let mcpConfig: Record<string, any> = {};
  if (fs.existsSync(mcpPath)) {
    try { mcpConfig = JSON.parse(fs.readFileSync(mcpPath, 'utf-8')); } catch { mcpConfig = {}; }
  }
  if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {};
  mcpConfig.mcpServers['claude-alarm'] = {
    command: 'npx',
    args: ['-y', '@delt/claude-alarm', 'serve'],
    env,
  };
  fs.writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2), 'utf-8');

  console.log(`\n✓ Created ${mcpPath}`);

  if (remote.toLowerCase() !== 'y') {
    // Check if hub is running locally
    const config = loadConfig();
    const host = config.hub.host ?? DEFAULT_HUB_HOST;
    const port = config.hub.port ?? DEFAULT_HUB_PORT;
    const displayHost = hubUrlHost(host);
    let hubRunning = false;
    try {
      const res = await fetch(`http://${displayHost}:${port}/api/status`, { headers: authHeaders(config.hub.token) });
      hubRunning = res.ok;
    } catch {}

    if (hubRunning) {
      console.log('✓ Hub is running');
    } else {
      console.log('✗ Hub is not running. Start it with:');
      console.log(`  claude-alarm hub start`);
    }
    console.log(`  Dashboard: http://${displayHost}:${port}`);

    if (shouldOfferCodex(config, findCodex('codex') !== undefined)) {
      const answer = await ask('\nCodex is installed. Show Codex conversations on the dashboard too? (y/N): ');
      if (answer.toLowerCase() === 'y') codexEnable(true);
      else saveCodexEnabled(false);
    }
  }

  if (isNpxPath(__dirname)) {
    console.log('\nFor /compact and /clear buttons on the dashboard, install globally (npm i -g @delt/claude-alarm) and run: claude-alarm mod install');
  } else {
    const control = await ask('\nShow /compact and /clear buttons on the dashboard for Claude Code sessions on this PC? (Y/n): ');
    if (control.toLowerCase() !== 'n') installModFromCli();
  }

  console.log(`\nNext step:`);
  console.log(`  claude --dangerously-load-development-channels server:claude-alarm`);
  console.log(`\nTo skip permission prompts (allows remote control without approval):`);
  console.log(`  claude --dangerously-load-development-channels server:claude-alarm --dangerously-skip-permissions`);
  console.log(`\n  WARNING: --dangerously-skip-permissions allows Claude to execute any action`);
  console.log(`  without your approval. Only use in trusted, isolated environments.\n`);
}

function showToken() {
  const token = getOrCreateToken();
  console.log(`Token: ${token}`);
}

function changeToken(value?: string) {
  let token: string;
  try {
    token = setHubToken(value);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  const config = loadConfig();
  const displayHost = hubUrlHost(config.hub.host ?? DEFAULT_HUB_HOST);
  console.log(`Token changed in ${CONFIG_FILE}`);
  console.log(`Token: ${token}`);
  console.log(`Dashboard: ${loginLink(displayHost, config.hub.port ?? DEFAULT_HUB_PORT, token)}`);
  const pid = fs.existsSync(PID_FILE) ? parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10) : NaN;
  if (!Number.isNaN(pid) && isProcessRunning(pid)) {
    console.log(`\nThe hub (PID: ${pid}) still uses the old token. Restart it to apply:`);
    console.log('  claude-alarm hub stop');
    console.log('  claude-alarm hub start -d');
  }
  console.log('\nSessions on this PC reconnect with the new token by themselves. Open the dashboard with the new link.');
  console.log(`On other PCs that connect to this hub, run: claude-alarm token set ${token}`);
  console.log('Projects whose .mcp.json sets CLAUDE_ALARM_HUB_TOKEN keep their own token; update or remove it there.');
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Only for hub stop. EPERM (a process of another user or SYSTEM) counts as alive so
// stop keeps the PID file of a hub it cannot signal. hub start/status must keep
// isProcessRunning: Windows reuses PIDs, and a stale file would block every start.
function hubProcessExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readCodexPid(): number | undefined {
  if (!fs.existsSync(CODEX_PID_FILE)) return undefined;
  const pid = parseInt(fs.readFileSync(CODEX_PID_FILE, 'utf-8').trim(), 10);
  return Number.isNaN(pid) ? undefined : pid;
}

function saveCodexEnabled(enabled: boolean): boolean {
  try {
    setCodexEnabled(enabled);
    return true;
  } catch (err) {
    if (!(err instanceof ConfigFileError)) throw err;
    console.error(err.message);
    process.exitCode = 1;
    return false;
  }
}

function codexEnable(enabled: boolean) {
  if (!saveCodexEnabled(enabled)) return;
  console.log(enabled
    ? 'Codex adapter enabled. Restart the hub to apply: claude-alarm hub stop, then claude-alarm hub start'
    : 'Codex adapter disabled. Restart the hub to apply.');
}

async function codexStart() {
  leaveFlowJob();
  // Before spawning: on a fresh PC this creates and saves the token, so the adapter reads the same one.
  const config = loadConfig();
  ensureConfigDir();
  legacyNote(controlDeps());
  const code = await startAdapter({
    hub: resolveAdapterHub(config),
    command: codexCommand(config.codex?.command),
    logFile: CODEX_LOG_FILE,
    queryOwner: () => queryOwner(controlEndpoint(CONFIG_DIR)),
    spawnAdapter: () => {
      const logFd = fs.openSync(CODEX_LOG_FILE, 'a');
      return spawn(process.execPath, [path.join(__dirname, 'codex', 'main.js')], {
        detached: true,
        stdio: ['ignore', logFd, logFd, 'ipc'],
        windowsHide: true,
        env: { ...process.env },
      });
    },
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
  if (code !== 0) process.exit(code);
}

function controlDeps(): ControlDeps {
  const endpoint = controlEndpoint(CONFIG_DIR);
  const token = loadConfig().hub.token ?? '';
  return {
    queryOwner: () => queryOwner(endpoint),
    requestStop: () => requestStop(endpoint, token),
    legacyPid: readCodexPid,
    isRunning: isProcessRunning,
    removeLegacyPidFile: () => {
      try { fs.unlinkSync(CODEX_PID_FILE); } catch {}
    },
    legacyPidFile: CODEX_PID_FILE,
    configFile: CONFIG_FILE,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

const codexRun = (argv: string[]) => runWithSignals(argv, runFromCli);
const geminiRun = (argv: string[]) => runWithSignals(argv, geminiRunFromCli);

async function runWithSignals(argv: string[], run: (argv: string[], io: RunIo) => Promise<number>): Promise<number> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    return await run(argv, {
      readFile: (file) => fs.promises.readFile(file, 'utf-8'),
      readStdin: async () => {
        let text = '';
        for await (const chunk of process.stdin) text += chunk;
        return text;
      },
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
      cwd: process.cwd(),
      signal: abort.signal,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

// --- Main CLI ---
async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const sub = args[1];

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printUsage();
    return;
  }

  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    process.exitCode = versionCommand(args.slice(1));
    return;
  }

  if (cmd === 'serve') {
    // Start channel server (used by MCP)
    await import('./channel/server.js');
    return;
  }

  if (cmd === 'agy' && (sub === 'install' || sub === 'uninstall')) {
    agyFromCli(sub);
    return;
  }

  if (cmd === 'agy' && sub === 'hook') {
    await import('./agy/hook-main.js');
    return;
  }

  if (cmd === 'init') {
    await init();
    return;
  }

  if (cmd === 'hub') {
    if (sub === 'start') {
      const daemon = args.includes('-d') || args.includes('--daemon');
      await hubStart(daemon);
    } else if (sub === 'stop') {
      process.exitCode = await hubStop();
    } else if (sub === 'status') {
      await hubStatus();
    } else {
      console.error(`Unknown hub command: ${sub}`);
      printUsage();
      process.exit(1);
    }
    return;
  }

  if (cmd === 'codex') {
    if (sub === 'enable') codexEnable(true);
    else if (sub === 'disable') codexEnable(false);
    else if (sub === 'start') await codexStart();
    else if (sub === 'stop') process.exitCode = await stopAdapter(controlDeps(), loadConfig().codex?.enabled === true);
    else if (sub === 'status') process.exitCode = await adapterStatus(controlDeps(), loadConfig().codex?.enabled === true);
    else if (sub === 'run') {
      const code = await codexRun(args.slice(2));
      // A surviving proxy can retain pipe handles even after cleanup resolves.
      exitAfterFlush(code, process.stdout, process.stderr);
    }
    else {
      console.error(`Unknown codex command: ${sub}`);
      printUsage();
      process.exit(1);
    }
    return;
  }

  if (cmd === 'gemini') {
    if (sub === 'run') {
      const code = await geminiRun(args.slice(2));
      exitAfterFlush(code, process.stdout, process.stderr);
    } else {
      console.error(sub ? `Unknown gemini command: ${sub}` : 'Missing gemini command (try: claude-alarm gemini run --help)');
      printUsage();
      process.exit(1);
    }
    return;
  }

  if (cmd === 'statusline') {
    const files = { settingsFile: path.join(claudeConfigDir(), 'settings.json'), originalFile: STATUSLINE_ORIGINAL_FILE, scriptPath: path.join(__dirname, 'statusline.js') };
    if (sub === 'install') {
      const result = installStatusLine({ ...files, replace: args.includes('--replace') });
      if (result.ok) {
        console.log(`✓ Status line ${result.action} in ${files.settingsFile}. New Claude Code sessions report their usage limits.`);
      } else if (result.reason === 'npx') {
        console.error('Install claude-alarm globally first (npm i -g @delt/claude-alarm); an npx copy can move.');
        process.exitCode = 1;
      } else if (result.reason === 'bad-settings') {
        console.error(`${files.settingsFile} is not valid JSON; nothing was changed.`);
        process.exitCode = 1;
      } else {
        console.error(`A status line is already set: ${result.detail}\nRun with --replace to replace it (uninstall puts it back).`);
        process.exitCode = 1;
      }
    } else if (sub === 'uninstall') {
      const result = uninstallStatusLine(files);
      if (result.ok) {
        console.log(result.action === 'absent' ? 'No status line is set.' : `✓ Status line ${result.action} in ${files.settingsFile}.`);
      } else if (result.reason === 'bad-settings') {
        console.error(`${files.settingsFile} is not valid JSON; nothing was changed.`);
        process.exitCode = 1;
      } else {
        console.error(`The status line is not claude-alarm's; left as is: ${result.detail}`);
        process.exitCode = 1;
      }
    } else {
      console.error(`Unknown statusline command: ${sub}`);
      printUsage();
      process.exit(1);
    }
    return;
  }

  if (cmd === 'mod') {
    if (sub === 'install') {
      installModFromCli();
    } else if (sub === 'uninstall') {
      const files = modFiles();
      const result = uninstallMod(files);
      if (result.ok) {
        console.log(result.action === 'absent' ? 'The claude-alarm mod is not installed.' : `✓ claude-alarm mod removed from ${files.settingsFile}. Open sessions keep it until they restart.`);
      } else {
        console.error(`${files.settingsFile} is not valid JSON; nothing was changed.`);
        process.exitCode = 1;
      }
    } else {
      console.error(`Unknown mod command: ${sub}`);
      printUsage();
      process.exit(1);
    }
    return;
  }

  if (cmd === 'setup') {
    setup(args[1]);
    return;
  }

  if (cmd === 'test') {
    await test();
    return;
  }

  if (cmd === 'workflows') {
    const config = loadConfig();
    process.exitCode = await workflowsCommand(args.slice(1), {
      fetch,
      ...resolveWorkflowsHub(config.hub),
      out: console.log,
      err: console.error,
    });
    return;
  }

  if (cmd === 'flow') {
    const config: AppConfig = {
      hub: { host: DEFAULT_HUB_HOST, port: DEFAULT_HUB_PORT, ...readSavedHub() },
      notifications: { desktop: false, sound: false },
      webhooks: [],
    };
    process.exitCode = await runFlowCli(args.slice(1), {
      config,
      env: process.env,
      hubFetch: fetch,
      get store() { return new RunStore(path.join(FLOW_DIR, 'runs')); },
      get policy() {
        const saved = readSavedFlow();
        if (!saved.ok) throw new Error(`config.json의 작업 루틴 정책을 읽지 못함 (${saved.error})`);
        return new FlowPolicy(saved.flow);
      },
      readFile: (file) => fs.readFileSync(file, 'utf8'),
      readStdin: () => readStreamText(process.stdin),
      out: console.log,
      err: console.error,
    });
    return;
  }

  if (cmd === 'token') {
    if (args[1] === 'new') changeToken();
    else if (args[1] === 'set' && args[2]) changeToken(args[2]);
    else if (args[1] === undefined) showToken();
    else {
      console.error('Usage: claude-alarm token [new | set <token>]');
      process.exit(1);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exit(1);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    if (err instanceof ConfigFileError) console.error(err.message);
    else logger.error('CLI error:', err);
    process.exit(1);
  });
}
