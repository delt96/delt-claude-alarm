import { findAgy } from '../agy/command.js';
import { codexInstalled, defaultSpawn, findCodex, killTree } from '../codex/transport.js';
import type { Ai } from '../flow/types.js';
import type { LoginState, LoginStates } from '../shared/types.js';
import { isRecord } from '../shared/usage-limits.js';

export type LoginProbe = (command: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

const PROBE_TIMEOUT_MS = 10_000;

/** `code` is null when the command did not end in time. */
export const cliProbe = (timeoutMs = PROBE_TIMEOUT_MS): LoginProbe => (command, args) => new Promise((resolve, reject) => {
  const child = defaultSpawn(command, args);
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr?.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin?.on('error', () => {});
  child.stdin?.end();
  const timer = setTimeout(() => {
    resolve({ code: null, stdout, stderr });
    killTree(child).catch(() => {});
  }, timeoutMs);
  child.on('error', (err) => {
    clearTimeout(timer);
    reject(err);
  });
  child.once('close', (code) => {
    clearTimeout(timer);
    resolve({ code, stdout, stderr });
  });
});

function claudeState(stdout: string): LoginState {
  const answer: unknown = JSON.parse(stdout);
  const loggedIn = isRecord(answer) ? answer.loggedIn : undefined;
  if (typeof loggedIn !== 'boolean') return 'unknown';
  return loggedIn ? 'in' : 'out';
}

async function readLogin(ai: Ai, command: string | undefined, probe: LoginProbe): Promise<LoginState> {
  if (command === undefined) return 'missing';
  try {
    if (ai === 'claude') {
      const { code, stdout } = await probe(command, ['auth', 'status']);
      return code === null ? 'unknown' : claudeState(stdout);
    }
    const { code, stdout, stderr } = await probe(command, ai === 'codex' ? ['login', 'status'] : ['login', '--status']);
    if (code === 0) return 'in';
    const out = ai === 'codex' ? code !== null && /Not logged in/.test(`${stdout}\n${stderr}`) : code === 1;
    return out ? 'out' : 'unknown';
  } catch {
    // Not logged: the error can quote the command's output, which names the account.
    return 'unknown';
  }
}

export async function readLogins(commands: Partial<Record<Ai, string>>, probe: LoginProbe = cliProbe()): Promise<LoginStates> {
  const [claude, codex, gemini] = await Promise.all([
    readLogin('claude', commands.claude, probe),
    readLogin('codex', commands.codex, probe),
    readLogin('gemini', commands.gemini, probe),
  ]);
  return { claude, codex, gemini };
}

export function loginCommands(codexCommand: string, env: NodeJS.ProcessEnv = process.env): Partial<Record<Ai, string>> {
  // The lookup resolveCommand makes when a flow runs claude; it also finds an npm install that is not on PATH.
  const claude = findCodex('claude', process.platform, env);
  // Any codex on this PC will do: they all share the sign-in in ~/.codex.
  const codex = [codexCommand, 'codex'].find((command) => codexInstalled(command, process.platform, env));
  const gemini = findAgy(env);
  return { ...(claude && { claude }), ...(codex && { codex }), ...(gemini && { gemini }) };
}
