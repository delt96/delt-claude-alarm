export class FlowError extends Error {
  constructor(readonly code: 'bad_request' | 'not_found' | 'conflict' | 'forbidden', message: string) {
    super(message);
    this.name = 'FlowError';
  }
}
