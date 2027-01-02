import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStoredNode } from '../src/flow/catalog.js';
import { prepareEntry } from '../src/flow/def-store.js';
import { validateDefinition } from '../src/flow/definition.js';
import { asksDecisions, canReworkTo, carriesTo, defaultReworkTo, fixReworkTo, mergeReviewerBefore, pushJobAfter, retestJobBefore } from '../src/flow/job-rules.js';
import { PRESETS } from '../src/flow/presets.js';
import type { FlowDefinition, OnFail, StepKind, StepNode } from '../src/flow/types.js';

type Item = Exclude<StepKind, 'job'> | 'job:test' | 'job:push';

const GOOD: Item[] = ['implement', 'review', 'job:test', 'approve', 'job:push', 'report'];

function nodeFor(item: Item, id: string): StepNode {
  const base = { id, label: id, x: 0, y: 0 };
  if (item === 'job:test' || item === 'job:push') {
    return { ...base, kind: 'job', roles: [{ ai: 'claude' }], instruction: 'Finish the work.', job: { push: item === 'job:push' } };
  }
  return { ...base, kind: item, ...(item !== 'approve' && item !== 'report' && { roles: [{ ai: 'codex' }] }) };
}

// 'job:push' becomes the id 'job-push', and a repeated item gets a number: 'implement', 'implement-2'.
function defOf(items: Item[], rejects: Array<[from: string, to: string]> = []): FlowDefinition {
  const nodes = items.map((item, i) => {
    const no = items.slice(0, i + 1).filter((other) => other === item).length;
    return nodeFor(item, item.replace(':', '-') + (no > 1 ? `-${no}` : ''));
  });
  for (const [from, to] of rejects) {
    const node = nodes.find(({ id }) => id === from)!;
    if (node.kind === 'review') node.review = { reworkTo: to };
    else node.approve = { reworkTo: to };
  }
  return {
    id: 'test-flow', name: 'Test flow', preset: false, nodes,
    edges: [
      ...nodes.slice(1).map(({ id }, i) => ({ from: nodes[i].id, to: id, kind: 'next' as const })),
      ...rejects.map(([from, to]) => ({ from, to, kind: 'reject' as const })),
    ],
  };
}

function errorsOf(def: FlowDefinition) {
  const result = validateDefinition(def, { mode: 'template' });
  return result.ok ? [] : result.errors.map(({ code, nodeId }) => ({ code, nodeId }));
}

const codesOf = (items: Item[], rejects?: Array<[string, string]>) => errorsOf(defOf(items, rejects)).map(({ code }) => code);

function withJob(id: string, change: Partial<StepNode>): FlowDefinition {
  const def = defOf(GOOD);
  Object.assign(def.nodes.find((node) => node.id === id)!, change);
  return def;
}

test('a job follows an implementation, and a push follows an approval of the same work', () => {
  assert.deepEqual(codesOf(GOOD), []);
  assert.deepEqual(codesOf(['implement', 'approve', 'job:push']), []);
  assert.deepEqual(codesOf(['implement', 'approve', 'review', 'job:push']), []);
  assert.deepEqual(codesOf(['implement', 'approve', 'report', 'job:push']), []);
  assert.deepEqual(codesOf(['chat', 'job:test']), ['job_without_implement']);
  assert.deepEqual(codesOf(['chat', 'job:test', 'implement']), ['job_without_implement']);
  assert.deepEqual(codesOf(['implement', 'job:push']), ['push_without_approval']);
  assert.deepEqual(codesOf(['implement', 'approve', 'implement', 'job:push']), ['push_without_approval']);
  assert.deepEqual(codesOf(['implement', 'approve', 'job:test', 'job:push']), ['push_without_approval']);
});

test('a routine pushes once', () => {
  assert.equal(codesOf(['implement', 'approve', 'job:push', 'approve', 'job:push']).includes('push_twice'), true);
  assert.deepEqual(
    errorsOf(defOf(['implement', 'approve', 'job:push', 'implement', 'approve', 'job:push'])),
    [{ code: 'work_after_push', nodeId: 'implement-2' }, { code: 'push_twice', nodeId: 'job-push-2' }],
  );
});

test('a chat, document or implementation after a push is refused', () => {
  for (const kind of ['chat', 'write', 'implement'] as const) {
    const def = defOf(['implement', 'approve', 'job:push', 'report', kind]);
    assert.deepEqual(errorsOf(def), [{ code: 'work_after_push', nodeId: def.nodes.at(-1)!.id }], kind);
  }
  assert.deepEqual(codesOf(['implement', 'approve', 'job:push', 'review', 'job:test', 'report']), []);
});

test('Codex or Gemini in a job is refused', () => {
  for (const ai of ['codex', 'gemini'] as const) {
    assert.deepEqual(errorsOf(withJob('job-test', { roles: [{ ai: 'claude' }, { ai }] })), [{ code: 'job_not_claude', nodeId: 'job-test' }]);
  }
  assert.deepEqual(errorsOf(withJob('job-test', { roles: [{ ai: 'claude' }, { ai: 'claude' }] })), []);
});

test('a job names one to five models', () => {
  const claudes = (count: number) => withJob('job-test', { roles: Array.from({ length: count }, () => ({ ai: 'claude' as const })) });
  assert.deepEqual(errorsOf(claudes(5)), []);
  for (const count of [0, 6]) assert.deepEqual(errorsOf(claudes(count)), [{ code: 'bad_value', nodeId: 'job-test' }]);
  assert.deepEqual(errorsOf(withJob('job-test', { roles: undefined })), [{ code: 'missing_field', nodeId: 'job-test' }]);
});

test('a blank instruction is refused', () => {
  for (const instruction of [undefined, '', ' \n']) {
    assert.deepEqual(errorsOf(withJob('job-test', { instruction })), [{ code: 'missing_field', nodeId: 'job-test' }]);
  }
});

test('a job says whether it pushes', () => {
  assert.deepEqual(errorsOf(withJob('job-test', { job: undefined })), [{ code: 'missing_field', nodeId: 'job-test' }]);
  const node = nodeFor('job:push', 'push');
  assert.equal(isStoredNode(node), true);
  for (const job of [{}, { push: 'yes' }, true, null]) assert.equal(isStoredNode({ ...node, job }), false, JSON.stringify(job));
});

test('a push job accepts only ask on failure', () => {
  const choices: OnFail[] = [{ mode: 'ask' }, { mode: 'retry', times: 2 }, { mode: 'skip' }];
  const found = (id: string) => choices.map((onFail) => errorsOf(withJob(id, { onFail })).map(({ code }) => code));
  assert.deepEqual(found('job-push'), [[], ['push_only_asks'], ['push_only_asks']]);
  assert.deepEqual(found('job-test'), [[], [], []]);
});

test('a review or approval can send back to a job that does not push', () => {
  assert.deepEqual(codesOf(GOOD, [['approve', 'job-test']]), []);
  assert.deepEqual(codesOf(['implement', 'job:test', 'review', 'approve', 'job:push'], [['review', 'job-test']]), []);
  assert.deepEqual(codesOf(['implement', 'review', 'job:test'], [['review', 'job-test']]), ['bad_reject']);
});

test('nothing after a push job sends back past it', () => {
  const items: Item[] = ['implement', 'job:test', 'approve', 'job:push', 'review'];
  for (const target of ['implement', 'job-test', 'job-push']) {
    assert.deepEqual(errorsOf(defOf(items, [['review', target]])), [{ code: 'bad_reject', nodeId: 'review' }], target);
  }
  assert.deepEqual(codesOf(items), []);
  assert.deepEqual(codesOf([...items, 'approve'], [['approve-2', 'implement']]), ['bad_reject']);
});

test('an approval gets the nearest document or implementation as its default target, never a job', () => {
  const result = validateDefinition(defOf(GOOD), { mode: 'template' });
  assert.ok(result.ok);
  assert.deepEqual(result.def.nodes.find(({ id }) => id === 'approve')!.approve, { reworkTo: 'implement' });
});

test('an approval after a push job gets no default target', () => {
  const { id, name, nodes, edges } = defOf(['implement', 'approve', 'job:push', 'approve']);
  const saved = prepareEntry({ id, name, nodes, edges });
  assert.ok(!saved.ok);
  assert.deepEqual(saved.errors.map((error) => [error.code, error.nodeId]), [['missing_field', 'approve-2']]);
});

test('a saved job keeps its fields', () => {
  const { id, name, nodes, edges } = defOf(GOOD);
  const saved = prepareEntry({ id, name, nodes, edges });
  assert.ok(saved.ok);
  assert.deepEqual(saved.entry.nodes, nodes);
});

test('pushJobAfter finds the push an approval leads to', () => {
  assert.equal(pushJobAfter(defOf(GOOD), 'approve'), 'job-push');
  assert.equal(pushJobAfter(defOf(['implement', 'approve', 'review', 'job:push']), 'approve'), 'job-push');
  const twice = defOf(['write', 'approve', 'implement', 'approve', 'job:push']);
  assert.equal(pushJobAfter(twice, 'approve'), null);
  assert.equal(pushJobAfter(twice, 'approve-2'), 'job-push');
  assert.equal(pushJobAfter(defOf(['implement', 'approve', 'job:test']), 'approve'), null);
  assert.equal(pushJobAfter(defOf(GOOD), 'review'), null);
  assert.equal(pushJobAfter(defOf(GOOD), 'gone'), null);
});

test('retestJobBefore finds the nearest job that ran after the last implementation', () => {
  assert.equal(retestJobBefore(defOf(GOOD), 'approve'), 'job-test');
  assert.equal(retestJobBefore(defOf(['implement', 'job:test', 'job:test', 'approve']), 'approve'), 'job-test-2');
  assert.equal(retestJobBefore(defOf(['implement', 'job:test', 'implement', 'approve', 'job:push']), 'approve'), null);
  assert.equal(retestJobBefore(defOf(['implement', 'approve', 'job:push']), 'approve'), null);
  const across = defOf(['implement', 'job:test', 'approve', 'job:push', 'job:test']);
  assert.equal(retestJobBefore(across, 'job-test-2'), null);
  assert.equal(retestJobBefore(across, 'job-push'), 'job-test');
});

test('asksDecisions is true only of the job that tests before the approval of a push', () => {
  const asking = (items: Item[]) => {
    const def = defOf(items);
    return def.nodes.filter(({ id }) => asksDecisions(def, id)).map(({ id }) => id);
  };
  assert.deepEqual(asking(GOOD), ['job-test']);
  assert.deepEqual(asking(['implement', 'job:test', 'job:test', 'approve', 'job:push']), ['job-test-2']);
  assert.deepEqual(asking(['implement', 'job:test', 'approve', 'approve', 'job:push', 'job:test']), ['job-test']);
  assert.deepEqual(asking(['implement', 'job:test', 'approve', 'implement', 'job:push']), []);
  assert.deepEqual(asking(['implement', 'job:test', 'approve']), []);
  assert.deepEqual(asking(['implement', 'approve', 'job:push']), []);
});

test('defaultReworkTo is the step named, else the last one that is no AI task, else the last', () => {
  const to = (items: Item[], reworkTo?: string) => {
    const def = defOf(items);
    const node = def.nodes.findLast(({ kind }) => kind === 'approve')!;
    if (reworkTo === undefined) delete node.approve;
    else node.approve = { reworkTo };
    return defaultReworkTo(def, node.id);
  };
  assert.equal(to(['write', 'implement', 'job:test', 'approve', 'job:push'], 'write'), 'write');
  assert.equal(to(['write', 'implement', 'job:test', 'approve', 'job:push'], 'job-test'), 'job-test');
  assert.equal(to(['write', 'implement', 'review', 'job:test', 'approve', 'job:push'], 'review'), 'implement');
  assert.equal(to(['write', 'implement', 'job:test', 'approve', 'job:push']), 'implement');
  assert.equal(to(['implement', 'approve', 'job:push', 'job:test', 'approve'], 'implement'), 'job-test');
  assert.equal(to(['approve', 'implement']), undefined);
});

test('fixReworkTo never goes to a step after the one that named the problems', () => {
  const to = (items: Item[], reworkTo?: string) => {
    const def = defOf(items);
    const node = def.nodes.findLast(({ kind }) => kind === 'approve')!;
    if (reworkTo === undefined) delete node.approve;
    else node.approve = { reworkTo };
    return [defaultReworkTo(def, node.id), fixReworkTo(def, node.id)];
  };
  const WITH_DOC: Item[] = ['write', 'implement', 'review', 'job:test', 'chat', 'approve', 'job:push'];
  assert.deepEqual(to(WITH_DOC), ['chat', 'implement']);
  assert.deepEqual(to(WITH_DOC, 'chat'), ['chat', 'implement']);
  for (const named of ['write', 'implement', 'job-test']) assert.deepEqual(to(WITH_DOC, named), [named, named]);
  assert.deepEqual(to(['implement', 'implement', 'job:test', 'job:test', 'chat', 'approve', 'job:push']), ['chat', 'implement-2']);
  // Nothing was built since the last push, so only the step itself can look again.
  assert.deepEqual(to(['implement', 'approve', 'job:push', 'job:test', 'chat', 'approve']), ['chat', 'job-test']);
  assert.deepEqual(to(['implement', 'chat', 'approve', 'job:push']), ['chat', 'chat'], 'no step has named any');
  assert.deepEqual(to(['approve', 'implement']), [undefined, undefined]);
});

test('canReworkTo stops at a push', () => {
  const def = defOf(['implement', 'job:test', 'approve', 'job:push', 'job:test', 'review']);
  assert.equal(canReworkTo(def, 'approve', 'implement'), true);
  assert.equal(canReworkTo(def, 'approve', 'job-test'), true);
  assert.equal(canReworkTo(def, 'review', 'job-test-2'), true);
  assert.equal(canReworkTo(def, 'review', 'job-push'), false);
  assert.equal(canReworkTo(def, 'review', 'implement'), false);
  assert.equal(canReworkTo(def, 'approve', 'review'), false);
});

test('mergeReviewerBefore is the last review of the changes', () => {
  const def = defOf(['write', 'review', 'implement', 'review', 'review', 'review', 'job:test', 'review']);
  def.nodes.find(({ id }) => id === 'review-4')!.review = { target: 'artifact' };
  assert.equal(mergeReviewerBefore(def, 'job-test')?.id, 'review-3');
  assert.equal(mergeReviewerBefore(defOf(['write', 'review', 'implement', 'job:test']), 'job-test'), null);
});

test('a review out of rounds goes on where an approval shows what it left', () => {
  const carried = (items: Item[], plan?: string) => {
    const def = defOf(items);
    if (plan) def.nodes.find(({ id }) => id === plan)!.write = { plan: true };
    return def.nodes.filter(({ kind }) => kind === 'review').map(({ id }) => carriesTo(def, id));
  };
  assert.deepEqual(carried(['chat', 'review', 'chat', 'write', 'review', 'approve', 'implement', 'review', 'job:test', 'approve', 'job:push'], 'write'), [null, 'plan', 'push']);
  assert.deepEqual(carried(['write', 'review', 'review', 'approve', 'implement', 'review', 'report'], 'write'), ['plan', 'plan', null]);
  assert.deepEqual(carried(['write', 'review', 'approve', 'implement']), [null], 'a document that is no plan');
  assert.deepEqual(carried(['write', 'review', 'implement', 'review', 'approve', 'job:push'], 'write'), [null, null]);
  assert.deepEqual(carried(['implement', 'review', 'job:test', 'implement', 'job:test', 'approve', 'job:push']), [null]);
  assert.equal(carriesTo(PRESETS.find(({ id }) => id === 'sdd')!, 'final-review'), null);
  for (const id of ['implement', 'job-test', 'none']) assert.equal(carriesTo(defOf(GOOD), id), null);
});
