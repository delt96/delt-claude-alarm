import assert from 'node:assert/strict';
import type { PushPreview } from '../../src/flow/push-preview.js';
import type { ArtifactRecord, FlowRun, StepNode } from '../../src/flow/types.js';
import { readApprovalPress, type ApprovalSheet } from '../../src/hub/approval-message.js';
import { visibleLength, type Keyboard } from '../../src/hub/telegram-doc.js';

export const TOKEN = '0123456789abcdef';

export const node = (id: string, kind: StepNode['kind'], label: string, more: Partial<StepNode> = {}): StepNode => ({ id, kind, label, x: 0, y: 0, ...more });
export const NODES: StepNode[] = [
  node('talk', 'chat', '요구 정리'),
  node('plan', 'write', '계획 작성'),
  node('check', 'review', '계획 검토'),
  node('ok', 'approve', '계획 승인', { approve: { reworkTo: 'plan' } }),
  node('build', 'implement', '구현'),
  node('merge', 'job', '합치기·테스트', { job: { push: false } } as Partial<StepNode>),
  node('ship', 'approve', '반영 승인', { approve: { reworkTo: 'build' } }),
  node('push', 'job', '반영', { job: { push: true } } as Partial<StepNode>),
];

export const doc = (over: Partial<ArtifactRecord>): ArtifactRecord =>
  ({ id: 'a1', nodeId: 'plan', version: 2, file: 'x.md', kind: 'plan', active: true, createdAt: 100, ...over });
export const reviewDoc = (id: string, version: number, createdAt: number, verdict: 'pass' | 'reject' | 'skipped', findings = 0, active = true) =>
  doc({ id, nodeId: 'check', kind: 'doc', version, createdAt, active, review: { verdict, findings, by: ['opus high'] } });

export type Over = {
  nodes?: StepNode[]; artifacts?: ArtifactRecord[]; decisions?: Array<Record<string, unknown>>; steps?: Record<string, unknown>;
  repoIds?: string[]; defName?: string;
};

export function runOf({ nodes = NODES, artifacts = [doc({})], decisions = [], steps = {}, repoIds = ['repo'], defName = '내 작업 방식' }: Over = {}): FlowRun {
  return {
    id: 'run1', defId: 'mine', defName, repoId: repoIds[0], artifacts, decisions, steps, chat: [],
    ...(repoIds.length > 1 && { repos: repoIds.map((repoId) => ({ repoId })) }),
    definition: { id: 'mine', name: defName, preset: false, nodes, edges: nodes.slice(1).map((to, i) => ({ from: nodes[i].id, to: to.id, kind: 'next' })) },
  } as unknown as FlowRun;
}

export const sheetOf = (over: Partial<ApprovalSheet> = {}): ApprovalSheet => ({ token: TOKEN, gen: 1, nodeId: 'ok', artifactId: 'a1', artifactVersion: 2, ...over });
export const SHIP = sheetOf({ nodeId: 'ship' });

export type Repo = PushPreview['repos'][number];
export const repoOf = (over: Partial<Repo> = {}): Repo => ({
  repoId: 'repo', target: { remote: 'origin', branch: 'main' }, head: 'h'.repeat(40), remote: 'r'.repeat(40), status: 'not_pushed', targetId: 't1',
  commits: [{ hash: '1234567890abcdef', subject: '버튼 추가' }], before: [], newUpstream: [], ...over,
});

type Result = NonNullable<PushPreview['result']>;
export const resultOf = (over: Partial<Result['answer']> = {}, more: Partial<Result> = {}): Result => ({
  answer: { status: 'done', summary: '', reason: null, tests: [{ repoId: 'repo', name: '단위 테스트', result: 'pass', note: '' }], unchecked: [], documents: [], ...over },
  push: [], merges: [{ repoId: 'repo', conflicts: 0, merged: true }], review: { verdict: 'none', findings: 0 }, ...more,
});

export const previewOf = (over: Partial<PushPreview> = {}): PushPreview => ({ pushStep: 'push', retest: 'merge', result: resultOf(), repos: [repoOf()], ...over });

export const labels = (keyboard: Keyboard) => keyboard.map((row) => row.map(({ text }) => text));
export const actions = (keyboard: Keyboard) => keyboard.map((row) => row.map(({ callback_data }) => readApprovalPress(callback_data)!.action));
export const fits = ({ html, keyboard }: { html: string; keyboard: Keyboard }, what = '') => {
  assert.ok(visibleLength(html) <= 4000, `${what} ${visibleLength(html)}`);
  assert.ok(html.isWellFormed(), what);
  const open: string[] = [];
  for (const [, slash, tag] of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (slash) assert.equal(open.pop(), tag, what);
    else open.push(tag);
  }
  assert.deepEqual(open, [], what);
  assert.ok(keyboard.flat().every(({ callback_data }) => Buffer.byteLength(callback_data) <= 64 && readApprovalPress(callback_data)), what);
};
export const inOrder = (html: string, parts: string[]) => {
  let from = 0;
  for (const part of parts) {
    const at = html.indexOf(part, from);
    assert.ok(at >= 0, `missing or out of order: ${part}\n${html}`);
    from = at + part.length;
  }
};
