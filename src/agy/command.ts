import fs from 'node:fs';
import path from 'node:path';
import { findOnPath } from '../codex/transport.js';

// A Hub started before agy was installed keeps an old PATH, so also look where winget links it.
export function agyCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.CLAUDE_ALARM_AGY_COMMAND) return env.CLAUDE_ALARM_AGY_COMMAND;
  const onPath = findOnPath('agy', platform, env);
  if (onPath) return onPath;
  if (platform === 'win32' && env.LOCALAPPDATA) {
    const link = path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'agy.exe');
    if (fs.existsSync(link)) return link;
  }
  return 'agy';
}
