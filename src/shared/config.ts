import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CONFIG_DIR, CONFIG_FILE, DEFAULT_HUB_HOST, DEFAULT_HUB_PORT } from './constants.js';
import { writeJsonAtomic } from './json-file.js';
import type { AppConfig, FlowConfigInput } from './types.js';
import { isRecord } from './usage-limits.js';

const DEFAULT_CONFIG: AppConfig = {
  hub: {
    host: DEFAULT_HUB_HOST,
    port: DEFAULT_HUB_PORT,
  },
  notifications: {
    desktop: true,
    sound: true,
  },
  webhooks: [],
};

export function ensureConfigDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

function withDefaults(saved: Partial<AppConfig>): AppConfig {
  return { ...DEFAULT_CONFIG, ...saved, hub: { ...DEFAULT_CONFIG.hub, ...saved.hub } };
}

/** For a caller that needs the real settings, such as the hub: a config.json that cannot be read throws ConfigFileError. */
export function loadConfigOrThrow(): AppConfig {
  ensureConfigDir();
  const config = withDefaults(readConfigFile());

  // Auto-generate token if missing
  if (!config.hub.token) {
    config.hub.token = randomUUID();
    saveConfig(config);
  }

  return config;
}

/** While config.json cannot be read this gives the defaults without a token: saving one would erase the file. */
export function loadConfig(): AppConfig {
  try {
    return loadConfigOrThrow();
  } catch (err) {
    if (!(err instanceof ConfigFileError)) throw err;
    return withDefaults({});
  }
}

/** Get the current token, generating one if needed */
export function getOrCreateToken(): string {
  const config = loadConfigOrThrow();
  return config.hub.token!;
}

const MIN_TOKEN_LENGTH = 16;

export function setHubToken(token: string = randomUUID()): string {
  if (token.length < MIN_TOKEN_LENGTH) throw new Error(`The token must be at least ${MIN_TOKEN_LENGTH} characters long.`);
  if (/\s/.test(token)) throw new Error('The token must not contain spaces.');
  const config = loadConfigOrThrow();
  config.hub.token = token;
  saveConfig(config);
  return token;
}

// Unlike loadConfig this never makes a token: a file that is missing for a moment must not get a new one.
export function readSavedToken(): string | undefined {
  return readSavedHub().token;
}

export function readSavedHub(): Partial<AppConfig['hub']> {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
    const hub = JSON.parse(raw.replace(/^\uFEFF/, ''))?.hub;
    if (!hub || typeof hub !== 'object') return {};
    return {
      ...(typeof hub.host === 'string' && hub.host !== '' ? { host: hub.host } : {}),
      ...(Number.isInteger(hub.port) ? { port: hub.port } : {}),
      ...(typeof hub.token === 'string' && hub.token !== '' ? { token: hub.token } : {}),
    };
  } catch {
    return {};
  }
}

export function readSavedFlow(): { ok: true; flow: FlowConfigInput | undefined } | { ok: false; error: string } {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
    const config: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!isRecord(config)) return { ok: false, error: 'config.json must contain an object' };
    if (config.flow !== undefined && !isRecord(config.flow)) {
      return { ok: false, error: 'flow must be an object' };
    }
    return { ok: true, flow: config.flow };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export type TokenSource = string | (() => string | undefined);

export function hubTokenSource(envToken: string | undefined, startToken: string | undefined): TokenSource | undefined {
  if (envToken !== undefined) return envToken;
  return () => readSavedToken() ?? startToken;
}

export function currentToken(source: TokenSource | undefined): string | undefined {
  return typeof source === 'function' ? source() : source;
}

export function saveConfig(config: AppConfig): void {
  ensureConfigDir();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: 0o600 });
}

export class ConfigFileError extends Error {
  override name = 'ConfigFileError';
}

// JSON.parse quotes the text around the mistake, and config.json holds tokens.
function withoutQuotedSource(message: string): string {
  return message.replace(/, (?:\.\.\.)?".*"(?:\.\.\.)? is not valid JSON$/s, ' in JSON');
}

/** config.json exactly as written: unlike loadConfig it adds no defaults and never writes. */
export function readConfigFile(): Record<string, unknown> {
  let config: unknown;
  try {
    config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new ConfigFileError(`config.json can't be read: ${withoutQuotedSource((err as Error).message)}`);
  }
  if (!isRecord(config)) throw new ConfigFileError("config.json can't be read: it must contain an object");
  return config;
}

/** Synchronous from read to write, so no other change made by this process can fall in between. */
export function updateConfig(mutate: (config: Record<string, unknown>) => void): void {
  const config = readConfigFile();
  mutate(config);
  try {
    writeJsonAtomic(CONFIG_FILE, config, 2, 0o600);
  } catch (err) {
    throw new ConfigFileError(`config.json can't be saved: ${(err as Error).message}`);
  }
}

/** `codex.command` as it can be run: config.json is edited by hand, and anything but a string means `codex`. */
export function codexCommand(saved: unknown): string {
  return typeof saved === 'string' ? saved : 'codex';
}

export function setCodexEnabled(enabled: boolean): void {
  updateConfig((config) => {
    config.codex = { ...(isRecord(config.codex) ? config.codex : {}), enabled };
  });
}

export function shouldOfferCodex(config: AppConfig, installed: boolean): boolean {
  return installed && config.codex === undefined;
}

/**
 * Add claude-alarm as an MCP channel server to .mcp.json
 */
export function setupMcpConfig(targetDir?: string): string {
  const dir = targetDir ?? process.cwd();
  const mcpPath = path.join(dir, '.mcp.json');

  let mcpConfig: Record<string, any> = {};
  if (fs.existsSync(mcpPath)) {
    try {
      mcpConfig = JSON.parse(fs.readFileSync(mcpPath, 'utf-8'));
    } catch {
      mcpConfig = {};
    }
  }

  if (!mcpConfig.mcpServers) {
    mcpConfig.mcpServers = {};
  }

  mcpConfig.mcpServers['claude-alarm'] = {
    command: 'npx',
    args: ['-y', '@delt/claude-alarm', 'serve'],
    env: {
      CLAUDE_ALARM_SESSION_NAME: path.basename(dir),
    },
  };

  fs.writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2), 'utf-8');
  return mcpPath;
}
