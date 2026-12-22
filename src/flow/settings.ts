import type { Ai } from './types.js';

export const DEFAULT_COMBOS: ReadonlyArray<{ ai: Ai; model: string; effort: string }> = [
  { ai: 'claude', model: 'opus', effort: 'high' },
  { ai: 'claude', model: 'sonnet', effort: 'high' },
  { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
  { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' },
];

export function defaultFlowConfig(docDir: string): Record<string, unknown> {
  return {
    enabled: true,
    combos: DEFAULT_COMBOS.map((combo) => ({ ...combo })),
    repos: [],
    docDirs: [{ id: 'flow-docs', path: docDir }],
    // A block without this key counts as allowed, so the default has to say no.
    allowFullAccessImplement: false,
  };
}
