import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isNpxPath } from '../mod/install.js';
import { writeJsonAtomic } from '../shared/json-file.js';

const NAME = 'claude-alarm';
const ALLOW_RULE = 'mcp(claude-alarm/*)';
// Never add PreToolUse/PostToolUse: agy reads a hook's `{}` there as a denial.
const HOOK_EVENTS = ['SessionStart', 'PreInvocation', 'Stop'] as const;

export interface AgyFiles { mcpConfig: string; hooks: string; settings: string }
export interface AgyLaunch { node: string; cli: string; hook: string }
export type AgyInstallResult = { ok: true; changed: string[] } | { ok: false; reason: 'npx' } | { ok: false; reason: 'bad-json'; file: string };

type Obj = Record<string, unknown>;

export function agyFiles(home: string = os.homedir()): AgyFiles {
  return {
    mcpConfig: path.join(home, '.gemini', 'config', 'mcp_config.json'),
    hooks: path.join(home, '.gemini', 'config', 'hooks.json'),
    settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
  };
}

export function hookCommand(launch: AgyLaunch): string {
  return `"${launch.node}" "${launch.hook}"`;
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function readAll(files: AgyFiles): { docs: Obj[] } | { bad: string } {
  const docs: Obj[] = [];
  for (const file of [files.mcpConfig, files.hooks, files.settings]) {
    if (!fs.existsSync(file)) {
      docs.push({});
      continue;
    }
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.trim() === '') {
      docs.push({});
      continue;
    }
    try {
      const value: unknown = JSON.parse(text);
      if (!isObj(value)) return { bad: file };
      docs.push(value);
    } catch {
      return { bad: file };
    }
  }
  return { docs };
}

function writeChanged(files: AgyFiles, before: Obj[], after: Obj[]): string[] {
  const changed: string[] = [];
  [files.mcpConfig, files.hooks, files.settings].forEach((file, i) => {
    if (JSON.stringify(before[i]) === JSON.stringify(after[i])) return;
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
    writeJsonAtomic(file, after[i], 2);
    changed.push(file);
  });
  return changed;
}

export function installAgy(files: AgyFiles, launch: AgyLaunch): AgyInstallResult {
  if (isNpxPath(launch.cli)) return { ok: false, reason: 'npx' };
  const read = readAll(files);
  if ('bad' in read) return { ok: false, reason: 'bad-json', file: read.bad };
  const [mcp, hooks, settings] = read.docs.map((d) => structuredClone(d));

  const servers = isObj(mcp.mcpServers) ? mcp.mcpServers : {};
  servers[NAME] = { command: launch.node, args: [launch.cli, 'serve', '--agent', 'agy'] };
  mcp.mcpServers = servers;

  const entry = { type: 'command', command: hookCommand(launch), timeout: 10 };
  hooks[NAME] = Object.fromEntries(HOOK_EVENTS.map((event) => [event, [{ ...entry }]]));

  const permissions = isObj(settings.permissions) ? settings.permissions : {};
  const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
  if (!allow.includes(ALLOW_RULE)) allow.push(ALLOW_RULE);
  permissions.allow = allow;
  settings.permissions = permissions;

  return { ok: true, changed: writeChanged(files, read.docs, [mcp, hooks, settings]) };
}

export function uninstallAgy(files: AgyFiles): AgyInstallResult {
  const read = readAll(files);
  if ('bad' in read) return { ok: false, reason: 'bad-json', file: read.bad };
  const [mcp, hooks, settings] = read.docs.map((d) => structuredClone(d));

  if (isObj(mcp.mcpServers)) {
    delete mcp.mcpServers[NAME];
    if (Object.keys(mcp.mcpServers).length === 0) delete mcp.mcpServers;
  }

  delete hooks[NAME];

  if (isObj(settings.permissions)) {
    const permissions = settings.permissions;
    if (Array.isArray(permissions.allow)) {
      const allow = permissions.allow.filter((rule) => rule !== ALLOW_RULE);
      if (allow.length === 0) delete permissions.allow;
      else permissions.allow = allow;
    }
    if (Object.keys(permissions).length === 0) delete settings.permissions;
  }

  return { ok: true, changed: writeChanged(files, read.docs, [mcp, hooks, settings]) };
}
