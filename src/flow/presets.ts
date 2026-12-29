import type { FlowDefinition } from './types.js';

export const PRESETS: FlowDefinition[] = [
  {
    id: 'design-then-implement',
    name: '설계 후 바로 구현',
    preset: true,
    nodes: [
      { id: 'chat', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude', chat: { aiStarts: true } },
      { id: 'implement', kind: 'implement', label: 'Implement', x: 240, y: 0, ai: 'codex' },
      { id: 'review', kind: 'review', label: 'Review', x: 480, y: 0, ai: 'codex', review: { reworkTo: 'implement' } },
      { id: 'report', kind: 'report', label: 'Report', x: 720, y: 0 },
    ],
    edges: [
      { from: 'chat', to: 'implement', kind: 'next' },
      { from: 'implement', to: 'review', kind: 'next' },
      { from: 'review', to: 'report', kind: 'next' },
      { from: 'review', to: 'implement', kind: 'reject' },
    ],
  },
  {
    id: 'sdd',
    name: 'SDD',
    preset: true,
    nodes: [
      { id: 'chat', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude', chat: { aiStarts: true } },
      { id: 'plan', kind: 'write', label: 'Write plan', x: 240, y: 0, ai: 'claude', write: { plan: true } },
      { id: 'approve', kind: 'approve', label: 'Approve plan', x: 480, y: 0, approve: { reworkTo: 'plan' } },
      { id: 'implement', kind: 'implement', label: 'Implement', x: 720, y: 0, ai: 'codex',
        implement: { mode: 'sequential', reviewEach: { ai: 'codex' } } },
      { id: 'final-review', kind: 'review', label: 'Final review', x: 960, y: 0, ai: 'codex',
        review: { reworkTo: 'implement' } },
      { id: 'report', kind: 'report', label: 'Report', x: 1200, y: 0 },
    ],
    edges: [
      { from: 'chat', to: 'plan', kind: 'next' },
      { from: 'plan', to: 'approve', kind: 'next' },
      { from: 'approve', to: 'implement', kind: 'next' },
      { from: 'implement', to: 'final-review', kind: 'next' },
      { from: 'final-review', to: 'report', kind: 'next' },
      { from: 'approve', to: 'plan', kind: 'reject' },
      { from: 'final-review', to: 'implement', kind: 'reject' },
    ],
  },
  {
    id: 'flow',
    name: '오케스트레이션',
    preset: true,
    nodes: [
      { id: 'chat', kind: 'chat', label: 'Design', x: 0, y: 0, ai: 'claude', chat: { aiStarts: true } },
      { id: 'plan', kind: 'write', label: 'Write plan', x: 240, y: 0, ai: 'claude', write: { plan: true } },
      { id: 'approve', kind: 'approve', label: 'Approve plan', x: 480, y: 0, approve: { reworkTo: 'plan' } },
      { id: 'implement', kind: 'implement', label: 'Implement', x: 720, y: 0, ai: 'codex',
        implement: { mode: 'parallel', maxParallel: 3, reviewEach: { ai: 'codex' } } },
      { id: 'final-review', kind: 'review', label: 'Final review', x: 960, y: 0, ai: 'codex',
        review: { reworkTo: 'implement' } },
      { id: 'report', kind: 'report', label: 'Report', x: 1200, y: 0 },
    ],
    edges: [
      { from: 'chat', to: 'plan', kind: 'next' },
      { from: 'plan', to: 'approve', kind: 'next' },
      { from: 'approve', to: 'implement', kind: 'next' },
      { from: 'implement', to: 'final-review', kind: 'next' },
      { from: 'final-review', to: 'report', kind: 'next' },
      { from: 'approve', to: 'plan', kind: 'reject' },
      { from: 'final-review', to: 'implement', kind: 'reject' },
    ],
  },
];
