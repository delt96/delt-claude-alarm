export interface HookIo {
  readStdin(): Promise<string>;
  write(text: string): void;
  post(body: object): Promise<unknown>;
  findAgyPid(): Promise<number | undefined>;
  env: NodeJS.ProcessEnv;
}

const EVENTS = new Set(['SessionStart', 'PreInvocation', 'Stop']);

export async function runAgyHook(io: HookIo): Promise<void> {
  try {
    io.write('{}');
  } catch {
    return;
  }
  try {
    let input: any;
    try {
      input = JSON.parse(await io.readStdin());
    } catch {
      return;
    }
    if (!input || typeof input !== 'object') return;
    const event = input.hookEventName;
    if (typeof event !== 'string' || !EVENTS.has(event)) return;
    const conversationId = input.conversationId ?? io.env.ANTIGRAVITY_CONVERSATION_ID;
    if (typeof conversationId !== 'string' || conversationId === '') return;
    const body: Record<string, unknown> = { event, conversationId };
    if (typeof input.cwd === 'string') body.cwd = input.cwd;
    if (typeof input.fullyIdle === 'boolean') body.fullyIdle = input.fullyIdle;
    if (typeof input.error === 'string') body.error = input.error;
    const answer = (await io.post(body)) as { needPid?: unknown } | undefined;
    if (answer?.needPid === true) {
      const agyPid = await io.findAgyPid();
      if (agyPid !== undefined) await io.post({ ...body, agyPid });
    }
  } catch {}
}
