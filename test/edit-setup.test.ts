import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareEntry } from '../src/flow/def-store.js';
import {
  newNode, isDirty, startEdit, editSaveBody, applyConductor,
  // @ts-expect-error plain browser module without types
} from '../src/dashboard/js/edit-model.js';
import {
  addRole, removeRole, moveRole, applyRoles, formFieldsFor, onFailModes, implementTabs, defaultTiers, addTierRule,
  moveTierRule, removeTierRule, setRuleTier, setCondition, addCondition, addGroup, removeCondition, setRestTier,
  parseTierOrder, applyTierOrder, addReviewer, removeReviewer, addTaskReviewer, removeTaskReviewer, fixRoundRows,
  setFixRound, addFixRound, removeFixRound, loopCommandChoices, applyImplementEdit, applyFormValue, applyRetryCount,
  formNumberValue,
  // @ts-expect-error plain browser module without types
} from '../src/dashboard/js/edit-setup.js';
// @ts-expect-error plain browser module without types
import { reviewersOf } from '../src/dashboard/js/flow-model.js';
// @ts-expect-error plain browser module without types
import { setLanguageSetting } from '../src/dashboard/js/i18n.js';

beforeEach(() => setLanguageSetting('ko'));

// What the hub gets and stores: plain data without empty keys.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test('the first reviewer can be removed while others remain', () => {
  const list = (model: string) => [{ ai: 'codex', model }];
  const one = { id: 'review', kind: 'review', label: '검토', roles: list('a'), review: { target: 'diff' } };
  const three = applyRoles(applyRoles(addReviewer(addReviewer(one)), 'review.more[0]', list('b')), 'review.more[1]', list('c'));
  assert.deepEqual(plain(three), { ...one, review: { target: 'diff', more: [list('b'), list('c')] } });
  assert.equal(applyRoles(three, 'review.more[2]', list('d')), three, 'no such reviewer');
  const rest = removeReviewer(three, 0);
  assert.deepEqual(plain(rest), { ...one, roles: list('b'), review: { target: 'diff', more: [list('c')] } });
  assert.deepEqual(plain(removeReviewer(three, 1).review.more), [list('c')]);
  const last = removeReviewer(rest, 1);
  assert.deepEqual(plain(last), { ...one, roles: list('b') });
  assert.equal(removeReviewer(last, 0), last);
  assert.deepEqual(plain(reviewersOf(last)), [list('b')]);
  const { review: _review, ...bare } = one;
  assert.deepEqual(plain(removeReviewer(addReviewer(bare), 1)), bare, 'adding and removing leaves the step as it was');
});

test('a fifth reviewer cannot be added', () => {
  let node = { id: 'review', kind: 'review', label: '검토', roles: [{ ai: 'codex' }] };
  for (let count = 1; count < 4; count++) node = addReviewer(node);
  assert.equal(reviewersOf(node).length, 4);
  assert.equal(addReviewer(node), node);
});

test('role list edits keep order, skip duplicates and stop at five', () => {
  const roles = Array.from({ length: 5 }, (_, i) => ({ ai: 'codex', model: `model-${i}`, effort: 'high' }));
  const four = roles.slice(0, 4);
  assert.deepEqual(plain(addRole(four, { ...roles[0] })), four);
  assert.deepEqual(plain(addRole(four, roles[4])), roles);
  assert.deepEqual(plain(addRole(roles, { ai: 'claude' })), roles);
  assert.deepEqual(plain(removeRole(four, 1)), [roles[0], roles[2], roles[3]]);
  assert.deepEqual(plain(moveRole(four, 0, 2)), [roles[1], roles[2], roles[0], roles[3]]);
  assert.deepEqual(plain(moveRole(four, 3, 0)), [roles[3], roles[0], roles[1], roles[2]]);
  assert.deepEqual(four, roles.slice(0, 4), 'the original stays in order');
});

test('applyRoles writes each path and drops empty optional lists', () => {
  const roles = [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }];
  const lowerTierRoles = [{ ai: 'claude' }];
  const node = {
    kind: 'implement', roles: [], implement: {
      tiers: { roles: { 하: lowerTierRoles } }, taskReview: { reviewers: [[]], fixRounds: [{ upTo: 1, by: 'same' }, { upTo: 3, by: 'tierUp' }] },
      helpers: [{ roles: [] }], askable: [{ roles: [] }], loop: {},
    },
  };
  const paths = [
    'roles', 'implement.tiers.roles.상', 'implement.fixAll', 'implement.taskReview.reviewers[0]',
    'implement.taskReview.recheck', 'implement.taskReview.fixRounds[1]', 'implement.helpers[0].roles',
    'implement.askable[0].roles', 'implement.loop.judge',
  ];
  const edited = paths.reduce((n, field) => applyRoles(n, field, roles), node);
  assert.deepEqual(plain(edited), {
    kind: 'implement', roles, implement: {
      tiers: { roles: { 하: lowerTierRoles, 상: roles } }, fixAll: roles,
      taskReview: { reviewers: [roles], recheck: roles, fixRounds: [{ upTo: 1, by: 'same' }, { upTo: 3, by: roles }] },
      helpers: [{ roles }], askable: [{ roles }], loop: { judge: roles },
    },
  });
  const cleared = ['roles', 'implement.tiers.roles.상', 'implement.fixAll', 'implement.taskReview.recheck', 'implement.taskReview.fixRounds[1]', 'implement.loop.judge']
    .reduce((n, field) => applyRoles(n, field, []), edited);
  assert.deepEqual(plain(cleared.roles), []);
  assert.deepEqual(plain(cleared.implement.tiers.roles), { 하: lowerTierRoles });
  assert.deepEqual(plain(edited.implement.tiers.roles), { 하: lowerTierRoles, 상: roles });
  const withoutTierRoles = { ...node, implement: { ...node.implement, tiers: {} } };
  assert.equal('roles' in applyRoles(withoutTierRoles, 'implement.tiers.roles.상', []).implement.tiers, false);
  assert.deepEqual(plain(applyRoles(withoutTierRoles, 'implement.tiers.roles.상', roles).implement.tiers.roles), { 상: roles });
  const namedTier = applyRoles(withoutTierRoles, 'implement.tiers.roles.__proto__', roles).implement.tiers.roles;
  assert.equal(Object.hasOwn(namedTier, '__proto__'), true);
  assert.deepEqual(plain(namedTier.__proto__), roles);
  assert.deepEqual(plain(cleared.implement.taskReview.fixRounds[1]), { upTo: 3, by: [] });
  assert.equal('fixAll' in cleared.implement, false);
  assert.equal('recheck' in cleared.implement.taskReview, false);
  assert.equal('judge' in cleared.implement.loop, false);
  assert.equal(node.implement.taskReview.fixRounds[1].by, 'tierUp');
  assert.deepEqual(plain(applyRoles({ kind: 'implement', roles }, 'implement.fixAll', roles).implement), { mode: 'sequential', fixAll: roles });
});

test('node forms show a role list instead of ai, model and effort', () => {
  for (const kind of ['chat', 'write', 'implement', 'review']) {
    const fields = formFieldsFor(kind);
    assert.ok(fields.includes('roles'), kind);
    assert.ok(!fields.some((field: string) => ['ai', 'model', 'effort'].includes(field)), kind);
  }
  for (const kind of ['approve', 'report']) assert.ok(!formFieldsFor(kind).includes('roles'), kind);
  assert.ok(!formFieldsFor('implement').includes('reviewEach'));
});

test('a saved node reopens as it was', () => {
  const claude = { ai: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
  const roles = addRole(addRole([], { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }), claude);
  const node = applyRoles(newNode('chat', [], {}, 0), 'roles', roles);
  const edit = startEdit({ nodes: [node], edges: [] }, { name: 'A', hash: 'none' });
  applyConductor(edit, addRole([], claude), false);
  const saved = prepareEntry({ id: 'flow-a', ...plain(editSaveBody(edit)) });
  assert.ok(saved.ok, JSON.stringify(saved));
  const reopened = startEdit(saved.entry, { ...saved.entry, hash: 'h1' });
  assert.equal(isDirty(reopened), false);
  assert.deepEqual(plain(reopened.nodes[0]), plain(node));
  assert.deepEqual(plain(reopened.conductor), plain(edit.conductor));
});

test('the node form shows the rows each kind takes', () => {
  const fields = (kind: string) => plain(formFieldsFor(kind));
  assert.deepEqual(fields('chat'), ['label', 'roles', 'instruction', 'onFail', 'chat.aiStarts']);
  assert.deepEqual(fields('write'), ['label', 'roles', 'instruction', 'onFail', 'write.plan']);
  assert.deepEqual(fields('implement'), ['label', 'roles', 'instruction', 'onFail', 'implement.mode', 'fullAccess']);
  assert.deepEqual(fields('review'), ['label', 'roles', 'instruction', 'onFail', 'review.target', 'reworkTo']);
  assert.deepEqual(plain(formFieldsFor('review', { review: { reworkTo: 'plan' } })),
    ['label', 'roles', 'instruction', 'onFail', 'review.target', 'review.maxRework', 'reworkTo'], 'a count only when work goes back');
  assert.deepEqual(fields('approve'), ['label', 'onFail', 'reworkTo'], 'no AI row on a person step');
  assert.deepEqual(fields('report'), ['label', 'onFail'], 'the hub writes the report');
  assert.deepEqual(plain(onFailModes('approve')), ['ask', 'retry'], 'approval cannot be skipped');
  assert.deepEqual(plain(onFailModes('implement')), ['ask', 'retry', 'skip']);
});

test('form values go into the node; an emptied field loses its key', () => {
  const chat = { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex', model: 'gpt-5', effort: 'high' };
  const set = (node: any, ...pairs: Array<[string, unknown]>) => plain(pairs.reduce((n, [f, v]) => applyFormValue(n, f, v), node));

  assert.deepEqual(set(chat, ['label', 'Talk'], ['instruction', 'be brief']),
    { ...chat, label: 'Talk', instruction: 'be brief' });
  assert.equal(set(chat, ['label', '']).label, '', 'the file needs a label string, so it stays');
  assert.deepEqual(set(chat, ['model', ''], ['effort', '']), { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex' });
  assert.deepEqual(set({ ...chat, instruction: 'x' }, ['instruction', '   ']), chat);
  assert.deepEqual(set(chat, ['ai', 'claude']), { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'claude' }, 'another AI drops the old model and effort');
  assert.deepEqual(set(chat, ['ai', 'codex']), chat, 'the same AI keeps them');
  assert.equal(applyFormValue(chat, 'ai', 'gpt'), chat, 'unknown AI is ignored');
  assert.equal(applyFormValue(chat, 'nope', 'x'), chat);
  assert.notEqual(applyFormValue(chat, 'label', 'Talk'), chat, 'a new node, the old one untouched');
  assert.equal(chat.label, 'Chat');

  // Failure handling: ask is the default, so it is no key.
  const retry = set(chat, ['onFail.mode', 'retry']);
  assert.deepEqual(retry.onFail, { mode: 'retry', times: 1 });
  assert.deepEqual(set(retry, ['onFail.times', '9']).onFail, { mode: 'retry', times: 5 });
  assert.deepEqual(set(retry, ['onFail.times', '0']).onFail, { mode: 'retry', times: 1 });
  assert.deepEqual(set(retry, ['onFail.times', '2.6']).onFail, { mode: 'retry', times: 3 });
  assert.equal('onFail' in set({ ...chat, onFail: { mode: 'retry', times: 4 } }, ['onFail.times', '']), false, 'retry needs a count; emptied, it falls back to ask');
  assert.equal('onFail' in set(retry, ['onFail.times', '  ']), false);
  assert.deepEqual(set(retry, ['onFail.times', 'abc']).onFail, { mode: 'retry', times: 1 });
  assert.deepEqual(set({ ...chat, onFail: { mode: 'retry', times: 4 } }, ['onFail.mode', 'retry']).onFail, { mode: 'retry', times: 4 });
  assert.equal('onFail' in set(retry, ['onFail.mode', 'ask']), false);
  assert.deepEqual(set(chat, ['onFail.mode', 'skip']).onFail, { mode: 'skip' });
  assert.equal(set(chat, ['onFail.times', '3']).onFail, undefined, 'no count without retry');

  // Person steps and the report run no AI.
  const approve = { id: 'approve', kind: 'approve', label: 'OK', x: 0, y: 0 };
  assert.equal(applyFormValue(approve, 'onFail.mode', 'skip'), approve, 'approval cannot be skipped');
  assert.deepEqual(set(approve, ['onFail.mode', 'retry']).onFail, { mode: 'retry', times: 1 });
  for (const kind of ['approve', 'report']) {
    const n = { id: kind, kind, label: kind, x: 0, y: 0 };
    for (const [field, value] of [['ai', 'codex'], ['model', 'm'], ['effort', 'e'], ['instruction', 'i']] as const) {
      assert.equal(applyFormValue(n, field, value), n, `${kind} takes no ${field}`);
    }
  }

  // Plan output belongs to write steps only.
  const write = { id: 'plan', kind: 'write', label: 'Plan', x: 0, y: 0, ai: 'claude' };
  assert.deepEqual(set(write, ['write.plan', true]).write, { plan: true });
  assert.equal('write' in set({ ...write, write: { plan: true } }, ['write.plan', false]), false);
  assert.equal(applyFormValue(chat, 'write.plan', true), chat);

  // Per-task review on implement steps.
  const impl = { id: 'implement', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'codex' };
  const on = set(impl, ['reviewEach', true]);
  assert.deepEqual(on.implement, { mode: 'sequential', reviewEach: { ai: 'codex' } });
  assert.deepEqual(set(on, ['reviewEach.ai', 'claude'], ['reviewEach.model', 'opus'], ['reviewEach.effort', 'high'], ['reviewEach.maxRework', '7']).implement,
    { mode: 'sequential', reviewEach: { ai: 'claude', model: 'opus', effort: 'high', maxRework: 5 } });
  const full = set(on, ['reviewEach.model', 'gpt-5'], ['reviewEach.maxRework', '3']);
  assert.deepEqual(set(full, ['reviewEach.model', ''], ['reviewEach.maxRework', '']).implement, { mode: 'sequential', reviewEach: { ai: 'codex' } });
  assert.deepEqual(set(full, ['reviewEach.ai', 'gemini']).implement.reviewEach, { ai: 'gemini', maxRework: 3 }, 'another AI drops the old model');
  assert.deepEqual(set(full, ['reviewEach.maxRework', '-2']).implement.reviewEach.maxRework, 0);
  assert.equal('implement' in set(full, ['reviewEach', false]), false, 'nothing left but the mode, so no key');
  assert.deepEqual(set(impl, ['reviewEach', true], ['reviewEach', false]), impl, 'on and off again is the node it was');
  assert.deepEqual(set(full, ['reviewEach', true]).implement, full.implement, 'turning on again keeps the settings');
  assert.equal(applyFormValue(impl, 'reviewEach.model', 'x'), impl, 'no per-task review to set');
  assert.equal(applyFormValue(chat, 'reviewEach', true), chat);

  // Review rework count; the reject line, not the form, sets reworkTo.
  const review = { id: 'review', kind: 'review', label: 'Review', x: 0, y: 0, ai: 'codex' };
  assert.deepEqual(set(review, ['review.maxRework', '3']).review, { maxRework: 3 });
  assert.deepEqual(set({ ...review, review: { reworkTo: 'implement', maxRework: 3 } }, ['review.maxRework', '']).review, { reworkTo: 'implement' });
  assert.deepEqual(set(review, ['review.maxRework', '3'], ['review.maxRework', '']), review, 'a count typed and cleared leaves no placeholder');
  assert.deepEqual(set(review, ['review.maxRework', '10']).review.maxRework, 5);
  assert.equal(set(review, ['review.maxRework', 'x']).review, undefined);
  assert.equal(applyFormValue(chat, 'review.maxRework', '3'), chat);
  assert.deepEqual(set({ ...review, review: { target: 'diff' } }, ['review.maxRework', '3'], ['review.maxRework', '']).review, { target: 'diff' });

  assert.deepEqual(set(review, ['review.target', 'diff']).review, { target: 'diff' });
  assert.equal(applyFormValue(review, 'review.target', 'other'), review);
  assert.equal(applyFormValue(chat, 'review.target', 'diff'), chat);
  assert.deepEqual(set(chat, ['chat.aiStarts', false]).chat, { aiStarts: false });
  assert.equal(applyFormValue(review, 'chat.aiStarts', true), review);
});

test('a node edited through the form still passes the hub shape check', async () => {
  const { isStoredNode } = await import('../src/flow/catalog.js');
  for (const kind of ['chat', 'write', 'implement', 'review', 'approve', 'report']) {
    let n = newNode(kind, [], { codex: [{ model: 'gpt-5', effort: 'high' }] }, 0);
    for (const [field, value] of [
      ['label', 'L'], ['model', 'gpt-5'], ['effort', 'high'], ['instruction', 'do it'], ['onFail.mode', 'retry'], ['onFail.times', '2'],
      ['write.plan', true], ['reviewEach', true], ['reviewEach.maxRework', '1'], ['review.maxRework', '4'], ['review.target', 'artifact'], ['chat.aiStarts', false],
    ] as const) n = applyFormValue(n, field, value);
    const node = plain(n);
    assert.equal(isStoredNode(node), true, `${kind}: ${JSON.stringify(node)}`);
  }
});

test('a new model clears an effort it has no allowed pair with, on the node and on per-task review', () => {
  const combos = { codex: [{ model: 'm1', effort: 'high' }, { model: 'm2', effort: 'low' }, { model: 'm3', effort: 'high' }, { model: 'm3', effort: 'low' }] };
  const node = { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex', model: 'm1', effort: 'high' };
  const set = (n: any, field: string, value: unknown) => plain(applyFormValue(n, field, value, combos));

  assert.deepEqual(set(node, 'model', 'm2'), { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex', model: 'm2' },
    'm2/high is not allowed, so the hub fills m2\'s own effort');
  assert.equal(set(node, 'model', 'm3').effort, 'high', 'm3/high is allowed');
  assert.equal(set(node, 'model', '').effort, 'high', 'no model: the hub picks one that pairs with the effort');
  assert.equal(set(node, 'model', 'outside').effort, 'high', 'a model outside the list has no pairs to check');
  assert.equal(plain(applyFormValue(node, 'model', 'm2')).effort, 'high', 'without combos nothing is checked');

  const impl = { id: 'implement', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'claude',
    implement: { mode: 'sequential', reviewEach: { ai: 'codex', model: 'm1', effort: 'high', maxRework: 1 } } };
  assert.deepEqual(set(impl, 'reviewEach.model', 'm2').implement.reviewEach, { ai: 'codex', model: 'm2', maxRework: 1 });
  assert.equal(set(impl, 'reviewEach.model', 'm3').implement.reviewEach.effort, 'high');
});

test('the retry count box applies every keystroke, an emptied box included', () => {
  const chat = { id: 'chat', kind: 'chat', label: 'Chat', x: 0, y: 0, ai: 'codex', onFail: { mode: 'retry', times: 4 } };
  const emptied = plain(applyRetryCount(chat, ''));
  assert.equal('onFail' in emptied, false, 'an emptied count turns retry off at once');
  assert.deepEqual(plain(applyRetryCount(emptied, '2')).onFail, { mode: 'retry', times: 2 }, 'the next digit typed in the same box turns it back on');
  assert.deepEqual(plain(applyRetryCount(chat, '9')).onFail, { mode: 'retry', times: 5 });
  assert.deepEqual(plain(applyRetryCount(chat, 'x')).onFail, { mode: 'retry', times: 4 }, 'not a number: ignored');
  const approve = { id: 'approve', kind: 'approve', label: 'OK', x: 0, y: 0 };
  assert.deepEqual(plain(applyRetryCount(approve, '3')).onFail, { mode: 'retry', times: 3 });

  assert.equal(formNumberValue(chat, 'onFail.times'), '4');
  assert.equal(formNumberValue(emptied, 'onFail.times'), '');
  assert.equal(formNumberValue({ ...chat, onFail: { mode: 'skip' } }, 'onFail.times'), '');
  assert.equal(formNumberValue({ kind: 'review', review: { reworkTo: 'i', maxRework: 0 } }, 'review.maxRework'), '0');
  assert.equal(formNumberValue({ kind: 'review', review: { reworkTo: 'i' } }, 'review.maxRework'), '');
  assert.equal(formNumberValue({ kind: 'implement', implement: { mode: 'sequential', reviewEach: { ai: 'codex', maxRework: 3 } } }, 'reviewEach.maxRework'), '3');
  assert.equal(formNumberValue({ kind: 'implement' }, 'reviewEach.maxRework'), '');
});

test('an implement block holding only its mode does not count as a change', () => {
  const withMode = { id: 'implement', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'codex', implement: { mode: 'sequential' } };
  const edit = startEdit({ id: 'f', name: 'F', nodes: [withMode], edges: [] }, { id: 'f', name: 'F', hash: 'h' });
  edit.nodes = [applyFormValue(applyFormValue(edit.nodes[0], 'reviewEach', true), 'reviewEach', false)];
  assert.equal('implement' in edit.nodes[0], false);
  assert.equal(isDirty(edit), false, 'the file block said nothing the kind does not');
  edit.nodes = [applyFormValue(edit.nodes[0], 'reviewEach', true)];
  assert.equal(isDirty(edit), true);
  const bare = startEdit({ id: 'f', name: 'F', nodes: [{ ...withMode, implement: undefined }], edges: [] }, { id: 'f', name: 'F', hash: 'h' });
  bare.nodes[0].implement = { mode: 'sequential' };
  assert.equal(isDirty(bare), false);
  bare.nodes[0].implement = { mode: 'parallel' };
  assert.equal(isDirty(bare), true, 'only the one mode there is compares as nothing');
});

test('the implement form switches mode, keeps reviewEach and drops skip for parallel', () => {
  const base = { id: 'implement', kind: 'implement', label: 'Build', x: 0, y: 0, ai: 'codex' };
  assert.deepEqual(plain(formFieldsFor('implement')), ['label', 'roles', 'instruction', 'onFail', 'implement.mode', 'fullAccess']);
  const par = applyFormValue({ ...base, onFail: { mode: 'skip' } }, 'implement.mode', 'parallel');
  assert.deepEqual(plain(par.implement), { mode: 'parallel' });
  assert.equal('onFail' in par, false, 'skip is not allowed for parallel');
  assert.deepEqual(plain(formFieldsFor('implement', par)), ['label', 'roles', 'instruction', 'onFail', 'implement.mode', 'implement.maxParallel', 'fullAccess']);
  assert.deepEqual(plain(onFailModes('implement', par)), ['ask', 'retry']);
  assert.deepEqual(plain(onFailModes('implement', base)), ['ask', 'retry', 'skip']);
  const retry = applyFormValue({ ...base, onFail: { mode: 'retry', times: 2 } }, 'implement.mode', 'parallel');
  assert.deepEqual(plain(retry.onFail), { mode: 'retry', times: 2 });
  assert.equal(applyFormValue(base, 'implement.maxParallel', '4'), base, 'maxParallel needs parallel');
  const four = applyFormValue(par, 'implement.maxParallel', '4');
  assert.equal(four.implement.maxParallel, 4);
  assert.equal(formNumberValue(four, 'implement.maxParallel'), '4');
  assert.equal(applyFormValue(par, 'implement.maxParallel', '9').implement.maxParallel, 5);
  assert.equal(applyFormValue(par, 'implement.maxParallel', '1').implement.maxParallel, 2);
  assert.equal('maxParallel' in applyFormValue(four, 'implement.maxParallel', '').implement, false);
  const each = applyFormValue(four, 'reviewEach', true);
  assert.equal(each.implement.mode, 'parallel', 'turning on the review keeps the mode');
  assert.equal(each.implement.maxParallel, 4);
  const noEach = applyFormValue(applyFormValue(par, 'reviewEach', true), 'reviewEach', false);
  assert.deepEqual(plain(noEach.implement), { mode: 'parallel' }, 'parallel stays when the review goes');
  const seq = applyFormValue(applyFormValue(four, 'reviewEach', true), 'implement.mode', 'sequential');
  assert.equal('maxParallel' in seq.implement, false);
  assert.equal(seq.implement.mode, 'sequential');
  assert.ok(seq.implement.reviewEach);
  const plainSeq = applyFormValue(four, 'implement.mode', 'sequential');
  assert.equal('implement' in plainSeq, false, 'only the mode left, so the block goes');
  assert.equal(applyFormValue({ ...base, kind: 'review' }, 'implement.mode', 'parallel').implement, undefined);
});

test('switching to loop drops task settings, keeps askable and askLimit, and back drops the loop', () => {
  const roles = [{ ai: 'codex' }];
  const askable = [{ name: 'design', roles, about: '디자인' }];
  const node = { kind: 'implement', roles, implement: {
    mode: 'parallel', maxParallel: 4, tiers: {}, taskReview: { reviewers: [roles] },
    reviewEach: { ai: 'claude' }, helpers: [{}], fixAll: roles, askable, askLimit: 4,
  } };
  const loop = applyFormValue(node, 'implement.mode', 'loop');
  assert.deepEqual(plain(loop.implement), { mode: 'loop', loop: { goal: { from: 'artifact' }, maxRounds: 5 }, askable, askLimit: 4 });
  assert.deepEqual(plain(implementTabs(loop)), ['loop']);
  assert.deepEqual(plain(onFailModes('implement', loop)), ['ask', 'retry', 'skip']);
  for (const mode of ['sequential', 'parallel']) {
    const back = applyFormValue(loop, 'implement.mode', mode);
    assert.deepEqual(plain(back.implement), { mode, askable, askLimit: 4 });
    assert.deepEqual(plain(implementTabs(back)), ['tiers', 'review', 'help']);
  }
  assert.equal(node.implement.maxParallel, 4);
});

test('tier rule edits', () => {
  const tiers = defaultTiers();
  assert.deepEqual(plain(tiers), { order: ['하', '중', '상'], rules: [
    { tier: '상', when: [[{ kind: 'files', op: 'gte', value: 5 }], [{ kind: 'deps', op: 'gte', value: 3 }]] },
    { tier: '하', when: [[{ kind: 'files', op: 'eq', value: 1 }, { kind: 'deps', op: 'eq', value: 0 }]] },
  ], rest: '중', roles: {} });
  const moved = moveTierRule(setRuleTier(addTierRule(tiers), 2, '중'), 2, -1);
  assert.deepEqual(plain(moved.rules.map((rule: { tier: string }) => rule.tier)), ['상', '중', '하']);
  const edited = setCondition(addCondition(addGroup(moved, 1), 1, 1), 1, 1, 1, { kind: 'mark', word: '화면' });
  assert.equal(edited.rules[1].when[1][1].word, '화면');
  const trimmed = removeCondition(edited, 1, 1, 1);
  assert.equal(trimmed.rules[1].when[1].length, 1);
  const oneGroup = removeCondition(trimmed, 1, 1, 0);
  assert.equal(oneGroup.rules[1].when.length, 1);
  assert.deepEqual(plain(removeCondition(oneGroup, 1, 0, 0)), plain(removeTierRule(moved, 1)));
  assert.equal(tiers.rules.length, 2);
  const rest = setRestTier(tiers, '하');
  assert.equal(rest.rest, '하');
});

test('tier order input refuses blanks, duplicates, more than five and removing a tier a rule or the rest uses', () => {
  const tiers = defaultTiers();
  assert.deepEqual(plain(parseTierOrder('하, 중, 상', tiers)), { ok: true, order: ['하', '중', '상'] });
  for (const text of ['', '하, , 중, 상', '하, 중, 상, 하', '하, 중, 상, A, B, C']) {
    assert.equal(parseTierOrder(text, tiers).ok, false, text);
  }
  for (const [text, removed] of [['하, 중', '상'], ['하, 상', '중']]) {
    const result = parseTierOrder(text, tiers);
    assert.equal(result.ok, false, text);
    assert.ok(result.why.includes(removed));
  }
  const roles = [{ ai: 'codex' }];
  const extended = { ...tiers, order: ['하', '중', '상', '특'], roles: { 하: roles, 특: roles } };
  assert.deepEqual(plain(applyTierOrder(extended, ['하', '중', '상']).roles), { 하: roles });
  assert.deepEqual(Object.keys(extended.roles), ['하', '특']);
});

test('first reviewer brings the new defaults and the last range follows maxRework', () => {
  const node = addTaskReviewer({ kind: 'implement' });
  const review = node.implement.taskReview;
  assert.equal(review.reviewers.length, 1);
  assert.equal(review.maxRework, 5);
  assert.deepEqual(plain(fixRoundRows(review)), [{ from: 1, to: 3, by: 'same' }, { from: 4, to: 5, by: 'tierUp' }]);
  const six = setFixRound(review, 1, { upTo: 6 });
  assert.equal(six.maxRework, 6);
  assert.deepEqual(plain(fixRoundRows(six).at(-1)), { from: 4, to: 6, by: 'tierUp' });
  assert.equal(review.maxRework, 5);
  const three = applyFormValue(node, 'implement.taskReview.maxRework', 3).implement.taskReview;
  assert.deepEqual(plain(three.fixRounds), [{ upTo: 3, by: 'tierUp' }]);
  assert.deepEqual(plain(applyFormValue(node, 'implement.taskReview.maxRework', 0).implement.taskReview.fixRounds), []);
  const added = addFixRound(review);
  assert.equal(added.fixRounds.length, 3);
  assert.equal(added.fixRounds.at(-1).upTo, added.maxRework);
  assert.equal(removeFixRound(added, 2).fixRounds.at(-1).upTo, added.maxRework);
});

test('removing a reviewer preserves the other reviewers and their settings', () => {
  const node = { kind: 'implement', roles: [{ ai: 'codex' }] };
  const first = addTaskReviewer(node);
  assert.equal(first.implement.mode, 'sequential');
  assert.deepEqual(plain(removeTaskReviewer(first, 0)), node);

  const remaining = [{ ai: 'claude' }];
  const two = applyRoles(addTaskReviewer(first), 'implement.taskReview.reviewers[1]', remaining);
  const { maxRework, fixRounds } = plain(two.implement.taskReview);
  const after = removeTaskReviewer(two, 0);
  assert.deepEqual(plain(after.implement.taskReview), { reviewers: [remaining], maxRework, fixRounds });
});

test('removing the last fix range deletes the key and keeps the rework limit', () => {
  const review = { reviewers: [[{ ai: 'codex' }]], maxRework: 2, fixRounds: [{ upTo: 2, by: 'same' }] };
  assert.deepEqual(plain(removeFixRound(review, 0)), { reviewers: review.reviewers, maxRework: 2 });
});

test('editing maxRework keeps implicit fix ranges absent and clears empty ranges above zero', () => {
  const field = 'implement.taskReview.maxRework';
  const reviewers = [[{ ai: 'codex' }]];
  const implicit = { kind: 'implement', implement: { mode: 'sequential', taskReview: { reviewers, maxRework: 2 } } };
  const zero = applyFormValue(implicit, field, 0);
  assert.equal(zero.implement.taskReview.maxRework, 0);
  assert.equal('fixRounds' in zero.implement.taskReview, false);
  assert.deepEqual(plain(applyFormValue(zero, field, 2)), implicit);

  const explicit = addTaskReviewer({ kind: 'implement' });
  const cleared = applyFormValue(explicit, field, 0);
  assert.deepEqual(plain(cleared.implement.taskReview.fixRounds), []);
  const raised = applyFormValue(cleared, field, 2);
  assert.equal(raised.implement.taskReview.maxRework, 2);
  assert.equal('fixRounds' in raised.implement.taskReview, false);
});

test('rework edits from the focused review preserve ranges across a temporary lower value', () => {
  const focused = addTaskReviewer({ kind: 'implement' });
  const field = 'implement.taskReview.maxRework';
  const one = applyFormValue(focused, field, '1');
  assert.deepEqual(plain(one.implement.taskReview.fixRounds), [{ upTo: 1, by: 'tierUp' }]);
  const ten = applyFormValue(focused, field, '10');
  assert.deepEqual(plain(ten.implement.taskReview.fixRounds), [{ upTo: 3, by: 'same' }, { upTo: 10, by: 'tierUp' }]);
});

test('loop check commands list only worktree commands without approval', () => {
  const commands = [
    { id: 'tests', label: 'Tests', cwd: 'worktree', needsApprove: false },
    { id: 'build', label: 'Build', cwd: 'worktree', needsApprove: true },
    { id: 'lint', label: 'Lint', cwd: 'repo', needsApprove: false },
  ];
  assert.deepEqual(plain(loopCommandChoices(commands)), [{ value: 'tests', text: 'Tests' }]);
  assert.deepEqual(plain(loopCommandChoices(undefined)), []);
  const loop = applyFormValue({ kind: 'implement' }, 'implement.mode', 'loop');
  const checked = applyImplementEdit(loop, 'commandCheck', true, commands);
  assert.deepEqual(plain(applyImplementEdit(checked, 'commandCheck', false, commands)), plain(loop));
});

test('every tab setting survives a save and reopen', () => {
  const roles = [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }];
  const other = [{ ai: 'claude', model: 'claude-opus-5-5', effort: 'high' }];
  let tasks = applyRoles(newNode('implement', [], {}, 0), 'roles', roles);
  tasks = applyFormValue(tasks, 'implement.mode', 'parallel');
  tasks = applyFormValue(tasks, 'implement.maxParallel', 4);
  for (const [action, value] of [
    ['tiers', true], ['rest', '상'], ['reviewerAdd'], ['reviewerAdd'], ['fixBy.1', 'direct'],
    ['helpAdd'], ['condition.helpers.0.0.0.kind', 'mark'], ['condition.helpers.0.0.0.word', '화면'],
    ['helpTask.0', '디자인 안을 쓴다'], ['askAdd'], ['askName.0', 'design'], ['askAbout.0', '디자인'],
  ] as const) tasks = applyImplementEdit(tasks, action, value);
  tasks = applyFormValue(tasks, 'implement.askLimit', 4);
  for (const [field, list] of [
    ['implement.tiers.roles.상', other], ['implement.taskReview.reviewers[0]', other],
    ['implement.taskReview.reviewers[1]', roles], ['implement.taskReview.fixRounds[1]', roles],
    ['implement.taskReview.recheck', other], ['implement.fixAll', roles],
    ['implement.helpers[0].roles', other], ['implement.askable[0].roles', other],
  ] as const) tasks = applyRoles(tasks, field, list);
  let loop = { ...applyFormValue(tasks, 'implement.mode', 'loop'), id: 'repeat' };
  loop = applyFormValue(loop, 'implement.loop.goal', { text: '모든 시험 통과' });
  loop = applyFormValue(loop, 'implement.loop.command', 'tests');
  loop = applyFormValue(loop, 'implement.loop.maxRounds', 7);
  loop = applyRoles(loop, 'implement.loop.judge', other);
  const edit = startEdit({ nodes: [tasks, loop], edges: [{ from: tasks.id, to: loop.id, kind: 'next' }] }, { name: 'A', hash: 'none' });
  const saved = prepareEntry({ id: 'flow-a', ...plain(editSaveBody(edit)) });
  assert.ok(saved.ok, JSON.stringify(saved));
  const reopened = startEdit(saved.entry, { ...saved.entry, hash: 'h1' });
  assert.equal(isDirty(reopened), false);
  assert.deepEqual(plain(reopened.nodes), plain([tasks, { ...loop, x: 240 }]));
});

test('tier names of a new setup follow the language', () => {
  setLanguageSetting('en');
  const tiers = defaultTiers();
  assert.deepEqual(tiers.order, ['Low', 'Middle', 'High']);
  assert.deepEqual(tiers.rules.map((rule: any) => rule.tier), ['High', 'Low']);
  assert.equal(tiers.rest, 'Middle');
});
