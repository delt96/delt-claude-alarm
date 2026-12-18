export type StepKind = 'chat' | 'write' | 'implement' | 'review' | 'approve' | 'report';
export type Ai = 'claude' | 'codex' | 'gemini';
export type OnFail = { mode: 'ask' } | { mode: 'retry'; times: number } | { mode: 'skip' };

export type StepNode = {
  id: string;
  kind: StepKind;
  label: string;
  x: number;
  y: number;
  ai?: Ai;
  model?: string;
  effort?: string;
  instruction?: string;
  onFail?: OnFail;
  write?: { plan: boolean };
  implement?: { mode: 'sequential'; reviewEach?: { ai: Ai; model?: string; effort?: string; maxRework?: number } };
  review?: { maxRework?: number; reworkTo: string };
  approve?: { reworkTo?: string };
};

export type Edge = { from: string; to: string; kind: 'next' | 'reject' };
export type FlowDefinition = { id: string; name: string; preset: boolean; nodes: StepNode[]; edges: Edge[] };
export type PlanTask = { id: string; title: string; body: string; done: string };
