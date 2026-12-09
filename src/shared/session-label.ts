import type { SessionInfo } from './types.js';

export function sessionLabel(session: SessionInfo): string {
  const base = session.displayName || session.cwd?.replace(/^.*[/\\]/, '') || session.name;
  if (session.agentKind === 'codex') return `Codex · ${base}`;
  return session.agentKind === 'agy' ? `agy · ${base}` : base;
}
