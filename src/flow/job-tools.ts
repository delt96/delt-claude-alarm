import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHANNEL_SERVER_NAME } from '../shared/constants.js';
import { readJsonObject } from '../shared/json-file.js';
import { logger } from '../shared/logger.js';
import { isRecord } from '../shared/usage-limits.js';

const GUIDE_FILES = ['CLAUDE.md', 'CLAUDE.local.md'];

export interface FolderTools {
  servers: Record<string, unknown>;
  guides: string[];
  /** Files that could not be used in full. Only their paths: what is in them can be a token. */
  problems: string[];
}

function folderKey(folder: string): string {
  const full = path.resolve(folder);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function foldersUp(from: string): string[] {
  const folders = [path.resolve(from)];
  for (;;) {
    const parent = path.dirname(folders[folders.length - 1]);
    if (parent === folders[folders.length - 1]) return folders;
    folders.push(parent);
  }
}

const isFile = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;

/** What Claude would find by itself in the repositories' own folders, which the folder of a run is not under. */
export function folderTools(repoPaths: string[], opts: { home?: string } = {}): FolderTools {
  const servers = new Map<string, unknown>();
  const guides = new Set<string>();
  const problems = new Set<string>();

  const read = (file: string): Record<string, unknown> => {
    const found = readJsonObject(file);
    if (!found.ok) problems.add(file);
    return (found.ok && found.value) || {};
  };
  const add = (file: string, found: unknown, off?: Set<string>) => {
    if (found === undefined) return;
    if (!isRecord(found)) {
      problems.add(file);
      return;
    }
    for (const [name, server] of Object.entries(found)) {
      if (name === CHANNEL_SERVER_NAME || off?.has(name) || servers.has(name)) continue;
      if (isRecord(server)) servers.set(name, server);
      else problems.add(file);
    }
  };

  const homeFile = path.join(opts.home ?? os.homedir(), '.claude.json');
  const { projects } = read(homeFile);
  // Keys that differ only in slashes or case name one folder on Windows, so a folder can have several entries.
  const entries = new Map<string, Array<Record<string, unknown>>>();
  for (const [folder, entry] of Object.entries(isRecord(projects) ? projects : {})) {
    if (isRecord(entry)) entries.set(folderKey(folder), [...(entries.get(folderKey(folder)) ?? []), entry]);
  }

  for (const repoPath of repoPaths) {
    const folders = foldersUp(repoPath);
    // Claude started in a folder also reads the .mcp.json files above it, so a name switched off there stays off further up.
    const off = new Set<string>();
    for (const folder of folders) {
      const own = entries.get(folderKey(folder)) ?? [];
      for (const { mcpServers, disabledMcpjsonServers } of own) {
        add(homeFile, mcpServers);
        if (Array.isArray(disabledMcpjsonServers)) for (const name of disabledMcpjsonServers) off.add(name);
      }
      const mcpFile = path.join(folder, '.mcp.json');
      add(mcpFile, read(mcpFile).mcpServers, off);
    }
    for (const folder of folders.reverse()) {
      for (const name of GUIDE_FILES) if (isFile(path.join(folder, name))) guides.add(path.join(folder, name));
    }
  }
  return { servers: Object.fromEntries(servers), guides: [...guides], problems: [...problems] };
}

function removeFile(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    logger.warn(`flow MCP file not removed, the next hub start clears it: ${(err as Error).message}`);
  }
}

/** The file can hold tokens, so the caller removes it as soon as the call ends. */
export function writeMcpFile(dir: string, runId: string, servers: Record<string, unknown>): { file: string; remove(): void } | null {
  if (Object.keys(servers).length === 0) return null;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${runId}-${randomUUID()}.json`);
  try {
    fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    removeFile(file);
    throw err;
  }
  return { file, remove: () => removeFile(file) };
}

/** For the start of a hub, when no call of its own is running yet. */
export function clearMcpFiles(dir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn(`flow MCP folder not read: ${(err as Error).message}`);
    return;
  }
  for (const name of names) if (name.endsWith('.json')) removeFile(path.join(dir, name));
}
