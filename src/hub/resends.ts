const DELAYS_MS = [10_000, 60_000, 5 * 60_000, 15 * 60_000];

export type Later = (job: () => void, ms: number) => void;

// Unref: a message that waits to be sent must not keep a hub alive that is stopping.
const byTimer: Later = (job, ms) => void setTimeout(job, ms).unref();

/** Tries messages again that could not be sent. A run that waits for a person does not change, so nothing else would bring them back. */
export class Resends {
  private readonly waits = new Map<string, { tries: number; isSet: boolean }>();

  constructor(private readonly later: Later = byTimer) {}

  /** After a send that failed. send has to call this again if it fails too. */
  add(token: string, send: () => Promise<void>): void {
    const wait = this.waits.get(token) ?? { tries: 0, isSet: false };
    this.waits.set(token, wait);
    if (wait.isSet) return;
    wait.isSet = true;
    const delay = DELAYS_MS[Math.min(wait.tries++, DELAYS_MS.length - 1)];
    this.later(() => {
      if (this.waits.get(token) !== wait) return;
      wait.isSet = false;
      void send().finally(() => {
        if (this.waits.get(token) === wait && !wait.isSet) this.waits.delete(token);
      });
    }, delay);
  }

  drop(token: string): void {
    this.waits.delete(token);
  }
}
