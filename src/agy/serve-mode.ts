import type { SessionInfo } from '../shared/types.js';

export interface ServeMode {
  agy: boolean;
  run: boolean;
  /** Started by a call of a routine: no dashboard card and no tools. */
  flow: boolean;
}

export function serveMode(argv: string[], env: NodeJS.ProcessEnv): ServeMode {
  const at = argv.indexOf('--agent');
  const agy = at >= 0 && argv[at + 1] === 'agy';
  return { agy, run: agy && env.CLAUDE_ALARM_AGY_RUN === '1', flow: env.CLAUDE_ALARM_FLOW_JOB === '1' || (agy && env.CLAUDE_ALARM_AGY_RUN === 'flow') };
}

export const AGY_INSTRUCTIONS = `You are connected to the claude-alarm dashboard, which shows this agy session to the user on their PC and phone.

REPLYING: The dashboard user sees only what you send with reply; your terminal output is not shown there. Send results and anything they should read with reply. It renders Markdown. Reply in the user's language.

NOTIFICATIONS: When a task is done or fails, call notify (level success or error). Use notify only for such events, not for steps or questions.

QUESTIONS: The dashboard cannot send you messages. To ask the user something, send the whole question with reply and say they should answer in the agy terminal; the answer arrives there as a normal message.`;

export function agyRegistration(mode: ServeMode, ppid: number): Partial<SessionInfo> {
  return {
    agentKind: 'agy',
    channelEnabled: false,
    agyPid: ppid,
    ...(mode.run ? { title: 'gemini run', quietNotices: true } : {}),
  };
}
