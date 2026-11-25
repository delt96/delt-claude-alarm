import type { ChannelMessage } from '../shared/types.js';
import { MAX_WORKFLOW_PARTS, WORKFLOWS_FEATURE, WORKFLOWS_PER_MESSAGE, type WorkflowInfo } from '../shared/workflows.js';

interface ReporterHub {
  supports(feature: string): boolean;
  send(msg: ChannelMessage): unknown;
}

export class WorkflowReporter {
  private last: string | undefined;
  private snapshot = 0;

  constructor(
    private readonly hub: ReporterHub,
    private readonly sessionId: string,
    private readonly read: () => WorkflowInfo[] | undefined,
  ) {}

  refresh(): void {
    if (!this.hub.supports(WORKFLOWS_FEATURE)) return;
    const workflows = this.read();
    if (!workflows) return;
    const count = Math.ceil(workflows.length / WORKFLOWS_PER_MESSAGE);
    if (count > MAX_WORKFLOW_PARTS) return;
    const key = JSON.stringify(workflows);
    if (key === this.last) return;
    this.last = key;
    if (count <= 1) {
      this.hub.send({ type: 'workflows', sessionId: this.sessionId, workflows });
      return;
    }
    const snapshot = ++this.snapshot;
    for (let index = 0; index < count; index++) {
      const start = index * WORKFLOWS_PER_MESSAGE;
      this.hub.send({
        type: 'workflows', sessionId: this.sessionId,
        workflows: workflows.slice(start, start + WORKFLOWS_PER_MESSAGE),
        part: { snapshot, index, count },
      });
    }
  }

  // A new hub connection starts with no list for this session.
  reset(): void {
    this.last = undefined;
  }
}
