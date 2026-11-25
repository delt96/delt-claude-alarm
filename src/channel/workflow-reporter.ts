import type { ChannelMessage } from '../shared/types.js';
import { WORKFLOWS_FEATURE, type WorkflowInfo } from '../shared/workflows.js';

interface ReporterHub {
  supports(feature: string): boolean;
  send(msg: ChannelMessage): unknown;
}

export class WorkflowReporter {
  private last: string | undefined;

  constructor(
    private readonly hub: ReporterHub,
    private readonly sessionId: string,
    private readonly read: () => WorkflowInfo[] | undefined,
  ) {}

  refresh(): void {
    if (!this.hub.supports(WORKFLOWS_FEATURE)) return;
    const workflows = this.read();
    if (!workflows) return;
    const key = JSON.stringify(workflows);
    if (key === this.last) return;
    this.last = key;
    this.hub.send({ type: 'workflows', sessionId: this.sessionId, workflows });
  }

  // A new hub connection starts with no list for this session.
  reset(): void {
    this.last = undefined;
  }
}
