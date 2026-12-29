export class FlowError extends Error {
  constructor(
    readonly code: 'bad_request' | 'not_found' | 'conflict' | 'forbidden', message: string,
    // Goes out with every HTTP answer, unlike the reason.
    readonly details?: Record<string, unknown>,
    // busy: the same request can succeed in a moment. changed: what the person saw of the repositories no longer holds.
    readonly reason?: 'busy' | 'changed',
  ) {
    super(message);
    this.name = 'FlowError';
  }
}
