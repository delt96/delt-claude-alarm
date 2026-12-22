import fs from 'node:fs';
import path from 'node:path';
import { findOnPath } from '../codex/transport.js';

const WINGET_PACKAGE_PREFIX = 'Google.AntigravityCLI_';

// A Hub started from a terminal opened before agy was installed keeps an old PATH.
// winget adds agy's package folder to the user PATH and may make no Links shim, so look in both places.
export function findAgy(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const named = env.CLAUDE_ALARM_AGY_COMMAND;
  if (named) return fs.existsSync(named) ? named : undefined;
  const onPath = findOnPath('agy', platform, env);
  if (onPath) return onPath;
  if (platform === 'win32' && env.LOCALAPPDATA) {
    const winget = path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet');
    const link = path.join(winget, 'Links', 'agy.exe');
    if (fs.existsSync(link)) return link;
    return findInWingetPackages(path.join(winget, 'Packages'));
  }
  return undefined;
}

export function agyCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  // Tests name a file that does not exist here, so it must come back as given instead of falling through to the real agy.
  return env.CLAUDE_ALARM_AGY_COMMAND || (findAgy(env, platform) ?? 'agy');
}

function findInWingetPackages(packages: string): string | undefined {
  let dirs: string[];
  try {
    dirs = fs.readdirSync(packages);
  } catch {
    return undefined;
  }
  for (const dir of dirs) {
    if (!dir.startsWith(WINGET_PACKAGE_PREFIX)) continue;
    const exe = path.join(packages, dir, 'agy.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return undefined;
}
