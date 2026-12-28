import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addStep, builtIn, flowDefs, mine, openEditor, openLane, order, rename, settle, step, tabs, type EditorPage } from './helpers/editor.js';
// @ts-expect-error plain browser module without types
import { changeNode, hasUnsaved } from '../src/dashboard/js/edit.js';

const DEFS = '/api/flows/definitions';
const SAVE = 'POST ' + DEFS + '/mine';
const SAME_NAME = '바로 옆 큰 단계와 이름이 같습니다';
const IDS = ['chat', 'plan', 'approve', 'implement', 'final-review', 'report'];
const PHASES = ['설계', '설계', '구현', '구현', '마무리', '마무리'];

/** The routine of the user in three phases of two steps */
const phased = (over: object = {}) => mine({ nodes: mine().nodes.map((n, i) => ({ ...n, phase: PHASES[i] })), ...over });
const openPhased = (options: Parameters<typeof openEditor>[0] = {}) => openEditor({ language: 'ko', defs: { defs: [phased()] }, ...options });
const ids = (page: EditorPage) => order(page).map(([id]: [string]) => id);
const drawn = (page: EditorPage) => [...page.document.querySelectorAll('#editLanes [data-step]')].map((el: any) => el.dataset.step);
const laneNames = (page: EditorPage) => [...page.document.querySelectorAll('.lane-name')].map((el: any) => el.textContent);
const lines = (page: EditorPage, id: string) => [...step(page, id).children].map((el: any) => el.textContent);
const chosen = (page: EditorPage) => [...page.document.querySelectorAll('[data-step][aria-pressed="true"]')].map((el: any) => el.dataset.step);
const focused = (page: EditorPage) => page.document.activeElement;

/** One event of dragging. Returns whether it was prevented, which for dragover means that it may be dropped there */
function drag(page: EditorPage, type: string, target: any, more: object = {}) {
  const event = new page.window.Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { dataTransfer: { setData() {} }, ...more });
  (typeof target === 'string' ? page.$(target) : target).dispatchEvent(event);
  return event.defaultPrevented as boolean;
}
const end = (lane: number) => `[data-lane="${lane}"] .lane-add`;

test('a row is renamed in place, and a step action applies the name first', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('[data-lane="0"] .lane-name');
  page.type('#laneName', '설계');
  assert.equal(page.$('#editDirty').hidden, false, 'typing counts as unsaved');
  await addStep(page, 0, 'review');
  const [first] = page.state.editor.edit.nodes;
  assert.equal(first.phase, '설계');
  assert.equal(page.$('#laneName'), null);
  assert.equal(page.state.editor.node, 'review');
  assert.equal(focused(page), step(page, 'review'));
});

test('a step moves with the keys and keeps the focus', async () => {
  const page = await openEditor({ language: 'en' });
  step(page, 'plan').focus();
  assert.equal(await page.key('ArrowLeft', { altKey: true }), true, 'the browser would go back');
  assert.deepEqual(page.state.editor.edit.nodes.slice(0, 2).map((n: any) => n.id), ['plan', 'chat']);
  assert.equal(page.document.activeElement.dataset.step, 'plan');
  assert.equal(await page.key('ArrowLeft', { altKey: true }), true);
  assert.equal(await page.key('ArrowLeft'), false);
  assert.deepEqual(ids(page).slice(0, 2), ['plan', 'chat']);
});

test('each phase is a row with its steps, and a step shows its kind, where it goes back to, who does it and how', async () => {
  const page = await openPhased();
  assert.deepEqual(laneNames(page), ['설계', '구현', '마무리']);
  assert.deepEqual(drawn(page), IDS);
  assert.deepEqual(chosen(page), ['chat']);
  changeNode('implement', (n: any) => ({ ...n, implement: { mode: 'parallel', maxParallel: 3 }, roles: [{ ai: 'claude', model: 'claude-opus-5-5', effort: 'high' }] }));
  assert.deepEqual(lines(page, 'implement'), ['Implement', '구현 · 동시에 · 최대 3', 'Opus high']);
  assert.match(lines(page, 'final-review')[1], /^검토 · 되돌릴 곳: Implement · 최대 2회$/);
  assert.equal(lines(page, 'approve').length, 2, 'nobody but a person does it');
  await page.click(step(page, 'approve'));
  assert.deepEqual([chosen(page), page.state.editor.node], [['approve'], 'approve']);
  assert.equal(page.$('#app').dataset.rail, 'closed');
});

test('a phase without a name asks for one', async () => {
  const page = await openEditor({ language: 'en' });
  assert.deepEqual(laneNames(page), ['+ Phase name']);
  assert.equal(page.$('.lane-add').getAttribute('aria-label'), 'Add a step to Unnamed phase');
  await openLane(page, 0, 'Design');
  await page.key('Enter');
  assert.deepEqual(laneNames(page), ['Design']);
  assert.equal(page.$('.lane-add').getAttribute('aria-label'), 'Add a step to Design');
});

test('a screen reader tells the phases apart', async () => {
  const names = (page: EditorPage) => [...page.document.querySelectorAll('#editLanes .lane')].map((el: any) => [el.getAttribute('aria-label'), el.querySelector('.lane-add').getAttribute('aria-label')]);
  const page = await openEditor({ language: 'ko' });
  await page.click(step(page, 'implement'));
  await page.click('#stepForm [data-tool="split"]');
  assert.deepEqual(names(page), [['이름 없는 큰 단계', '이름 없는 큰 단계에 단계 추가'], ['큰 단계 1', '큰 단계 1에 단계 추가']]);

  const nodes = mine().nodes.map((n, i) => ({ ...n, ...(i > 1 && i < 4 && { phase: 'Build' }) }));
  const two = await openEditor({ language: 'en', defs: { defs: [mine({ nodes })] } });
  assert.deepEqual(names(two).map(([name]) => name), ['Unnamed phase 1', 'Build', 'Unnamed phase 3']);
});

test('a lane rename stays in place during updates and counts as unsaved while typing', async () => {
  const page = await openEditor({ language: 'ko' });
  const input = await openLane(page, 0);
  assert.equal(hasUnsaved(), false);
  page.type(input, ' 계획 ');
  assert.equal(hasUnsaved(), true);
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: '다른 이름' })] } });
  await page.pushConfig();
  await page.receive({ type: 'language', setting: 'en' });
  assert.ok(page.$('#laneName') === input);
  assert.deepEqual([input.value, focused(page) === input], [' 계획 ', true]);
  assert.equal(page.text('#laneApply'), 'Apply');
  await page.key('Enter', { isComposing: true });
  assert.ok(page.$('#laneName') === input, 'that Enter ends a syllable');
  await page.key('Enter');
  await page.letGo('Enter');
  assert.deepEqual(laneNames(page), ['계획']);
  assert.equal(focused(page), page.$('.lane-name'));
  await page.click('#editSave');
  assert.ok(page.posted('/mine')[0].nodes.every((n: any) => n.phase === '계획'));
});

test('Escape and Cancel leave the name of a phase as it was', async () => {
  const page = await openPhased();
  await openLane(page, 1, '버릴 이름');
  await page.key('Escape');
  assert.equal(focused(page), page.$('[data-lane="1"] .lane-name'));
  await openLane(page, 1, '버릴 이름');
  await page.click('#laneCancel');
  assert.deepEqual([laneNames(page), hasUnsaved(), page.$('#laneName')], [['설계', '구현', '마무리'], false, null]);
});

test('a routine changed elsewhere is shown once the untouched name of a phase is closed', async () => {
  for (const close of [(page: EditorPage) => page.key('Escape'), (page: EditorPage) => page.click('#laneApply')]) {
    const page = await openPhased();
    await openLane(page, 0);
    page.serve({ defs: { hash: 'h2', defs: [phased({ name: '새 이름' })] } });
    await page.pushConfig();
    assert.equal(page.text('#editTitle'), '내 흐름');
    await close(page);
    assert.equal(page.text('#editTitle'), '새 이름');
  }
});

test('a name like that of the next phase says why and stays open', async () => {
  const page = await openPhased();
  const input = await openLane(page, 0, '구현');
  await page.click('#laneApply');
  assert.ok(page.$('#laneName') === input && focused(page) === input);
  assert.deepEqual([page.text('#laneWhy'), input.getAttribute('aria-invalid')], [SAME_NAME, 'true']);
  await page.receive({ type: 'language', setting: 'en' });
  assert.equal(page.text('#laneWhy'), 'The phase next to it has the same name');
  page.type(input, '구현 2');
  assert.deepEqual([page.text('#laneWhy'), input.getAttribute('aria-invalid')], ['', 'false']);
});

test('steps move by keyboard and repeated Delete leaves the next step in place', async () => {
  const page = await openEditor({ language: 'en' });
  step(page, 'approve').focus();
  await page.key('ArrowRight', { altKey: true });
  assert.deepEqual(drawn(page), ['chat', 'plan', 'implement', 'approve', 'final-review', 'report']);
  await page.key('Delete');
  assert.equal(step(page, 'approve'), null);
  assert.equal(focused(page), step(page, 'final-review'));
  await page.key('Delete', { repeat: true });
  assert.ok(step(page, 'final-review'));
  assert.deepEqual(chosen(page), ['final-review']);
});

test('the last step cannot be deleted', async () => {
  const page = await openEditor({ language: 'en' });
  step(page, 'chat').focus();
  for (let i = 0; i < 8; i++) await page.key('Delete');
  assert.deepEqual(drawn(page), ['report']);
  assert.equal(focused(page), step(page, 'report'));
});

test('a step action applies the open row name first, or shows why it cannot', async () => {
  const rest = [['approve', '구현'], ['implement', '구현'], ['final-review', '마무리'], ['report', '마무리']];
  const onPlan = (name: string, init?: object) => async (page: EditorPage) => { step(page, 'plan').focus(); await page.key(name, init); };
  const actions: Record<string, { run: (page: EditorPage) => Promise<void>; after: (row: string) => string[][] }> = {
    add: { run: (page) => addStep(page, 0, 'report'), after: (row) => [['chat', row], ['plan', row], ['report-2', row], ...rest] },
    'add a phase': { run: (page) => addStep(page, 'end', 'report'), after: (row) => [['chat', row], ['plan', row], ...rest, ['report-2', '큰 단계 1']] },
    'Delete key': { run: onPlan('Delete'), after: (row) => [['chat', row], ...rest] },
    'Alt+Right': { run: onPlan('ArrowRight', { altKey: true }), after: (row) => [['chat', row], ['plan', '구현'], ...rest] },
    'another row name': { run: async (page) => { await openLane(page, 1); }, after: (row) => [['chat', row], ['plan', row], ...rest] },
    save: { run: async () => {}, after: (row) => [['chat', row], ['plan', row], ...rest] },
    drag: {
      run: async (page) => {
        assert.equal(drag(page, 'dragstart', step(page, 'plan')), true);
        if (page.$('#laneName')) return;
        assert.equal(drag(page, 'dragstart', step(page, 'plan')), false);
        drag(page, 'drop', end(1));
      },
      after: (row) => [['chat', row], ['approve', '구현'], ['implement', '구현'], ['plan', '구현'], ...rest.slice(2)],
    },
  };
  for (const [name, { run, after }] of Object.entries(actions)) {
    for (const value of ['기획', undefined, '구현']) {
      const page = await openPhased();
      const input = await openLane(page, 0, value);
      const before = order(page);
      await run(page);
      if (name === 'save') await page.click('#editSave');
      if (value === '구현') {
        assert.ok(page.$('#laneName') === input, name);
        assert.equal(page.text('#laneWhy'), SAME_NAME, name);
        assert.ok(focused(page) === input, name);
        assert.deepEqual(order(page), before, name);
        assert.equal(page.posted('/mine').length, 0, name);
        await page.click('#laneCancel');
        assert.equal(hasUnsaved(), false, name);
        continue;
      }
      if (name === 'another row name') assert.equal(page.$('#laneName').value, '구현');
      else assert.equal(page.$('#laneName'), null, name);
      if (name !== 'save') await page.click('#editSave');
      assert.deepEqual(page.posted('/mine')[0].nodes.map((n: any) => [n.id, n.phase]), after(value ?? '설계'), name);
    }
  }
});

test('dropping a step takes the row it lands in', async () => {
  const page = await openPhased();
  const start = () => drag(page, 'dragstart', step(page, 'chat'));
  start();
  assert.equal(drag(page, 'dragover', step(page, 'chat')), false, 'not on itself');
  assert.equal(drag(page, 'dragover', step(page, 'implement')), true);
  assert.equal(page.document.querySelectorAll('.drop').length, 1);
  assert.equal(drag(page, 'dragover', end(2)), true);
  assert.ok(page.$('.drop').matches(end(2)));
  drag(page, 'dragover', step(page, 'implement'));
  drag(page, 'drop', step(page, 'implement'));
  drag(page, 'dragend', step(page, 'chat'));
  assert.deepEqual(order(page).slice(0, 4), [['plan', '설계'], ['approve', '구현'], ['chat', '구현'], ['implement', '구현']]);
  assert.deepEqual([chosen(page), focused(page) === step(page, 'chat')], [['chat'], true]);
  assert.equal(page.$('.drop, .dragging'), null);

  start();
  drag(page, 'drop', end(0));
  assert.deepEqual(order(page).slice(0, 2), [['plan', '설계'], ['chat', '설계']]);

  start();
  drag(page, 'drop', page.$('[data-lane="2"]'));
  assert.deepEqual(order(page).at(-1), ['chat', '마무리'], 'the free space of a row is its end');

  const gap = (id: string) => step(page, id).parentElement;
  start();
  assert.equal(drag(page, 'dragover', gap('chat')), false, 'the gap before itself changes nothing');
  assert.equal(drag(page, 'dragover', gap('implement')), true);
  assert.ok(page.$('.drop') === step(page, 'implement'));
  drag(page, 'drop', gap('implement'));
  assert.deepEqual(order(page).slice(1, 4), [['approve', '구현'], ['chat', '구현'], ['implement', '구현']], 'a gap belongs to the step after it');

  const before = order(page);
  start();
  assert.equal(drag(page, 'dragover', page.$('[data-lane="0"] .lane-name')), false);
  drag(page, 'dragover', step(page, 'report'));
  page.window.dispatchEvent(new page.window.Event('blur'));
  assert.equal(page.$('.drop, .dragging'), null);
  assert.equal(drag(page, 'dragover', step(page, 'report')), false);
  drag(page, 'drop', step(page, 'report'));
  assert.deepEqual(order(page), before, 'the window lost the focus before it was let go');
});

test('nothing is redrawn while a step is dragged', async () => {
  const page = await openEditor({ language: 'en' });
  page.reply(SAVE, () => ({ status: 400, body: { error: 'Invalid', errors: [{ code: 'bad_value', nodeId: 'implement', message: 'invalid' }] } }));
  const dragged = step(page, 'implement');
  drag(page, 'dragstart', dragged);
  await page.click('#editSave');
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: 'Other' })] } });
  await page.pushConfig();
  assert.ok(step(page, 'implement') === dragged && dragged.classList.contains('dragging'));
  assert.doesNotMatch(dragged.textContent, /Error/);
  assert.equal(page.text('#editTitle'), '내 흐름');
  drag(page, 'drop', end(0));
  assert.match(step(page, 'implement').textContent, /Error/);
  assert.equal(ids(page).at(-1), 'implement');

  const untouched = await openEditor({ language: 'en' });
  drag(untouched, 'dragstart', step(untouched, 'implement'));
  untouched.serve({ defs: { hash: 'h2', defs: [mine({ name: 'Other' })] } });
  await untouched.pushConfig();
  drag(untouched, 'dragend', step(untouched, 'implement'));
  assert.equal(untouched.text('#editTitle'), 'Other', 'it is shown once the step was let go');
});

test('the kinds of a + close with Escape and give the focus back', async () => {
  const page = await openPhased();
  for (const opener of [end(1), '#addPhase']) {
    await page.click(opener);
    const kinds = [...page.document.querySelectorAll('[data-kind]')];
    assert.deepEqual(kinds.map((el: any) => el.textContent), ['대화', '작성', '구현', '검토', '사람 확인', '보고', 'AI 작업']);
    assert.equal(page.$(opener).getAttribute('aria-expanded'), 'true');
    assert.ok(focused(page) === kinds[0]);
    assert.equal(await page.key('Escape'), true);
    assert.equal(page.$('[data-kind]'), null);
    assert.equal(page.$(opener).getAttribute('aria-expanded'), 'false');
    assert.ok(focused(page) === page.$(opener), opener);

    await page.click(opener);
    focused(page).blur();
    assert.equal(await page.key('Escape'), true, 'a press on the edge of the list takes the focus to the page');
    assert.deepEqual([page.$('[data-kind]'), focused(page) === page.$(opener)], [null, true]);
    assert.equal(await page.key('Escape'), false, 'nothing is open any more');
  }
});

test('the kinds close with a press outside, with the same + and when the focus goes on', async () => {
  const page = await openPhased();
  const down = (selector: string) => page.$(selector).dispatchEvent(new page.window.Event('pointerdown', { bubbles: true }));
  await page.click(end(0));
  down('[data-kind="write"]');
  assert.ok(page.$('[data-kind]'), 'a press inside is a choice');
  down('#editTitle');
  assert.equal(page.$('[data-kind]'), null);
  await page.click(end(0));
  down(end(0));
  await page.click(end(0));
  assert.equal(page.$('[data-kind]'), null);
  await page.click(end(0));
  step(page, 'plan').focus();
  assert.equal(page.$('[data-kind]'), null);
  assert.ok(focused(page) === step(page, 'plan'));
  await page.click(end(0));
  down(end(1));
  await page.click(end(1));
  assert.equal(page.document.querySelectorAll('[data-kind]').length, 7);
  assert.ok(page.$('[data-lane="1"] [data-kind]'));
});

test('a step can be added to every phase and as a new one', async () => {
  const page = await openPhased();
  await addStep(page, 0, 'write');
  await addStep(page, 'end', 'chat');
  assert.deepEqual(order(page), [
    ['chat', '설계'], ['plan', '설계'], ['write', '설계'], ['approve', '구현'], ['implement', '구현'], ['final-review', '마무리'], ['report', '마무리'], ['chat-2', '큰 단계 1'],
  ]);
  assert.deepEqual([chosen(page), page.$('[data-kind]')], [['chat-2'], null]);
});

test('on a narrow window a step that is pressed, added or picked from the problems opens the right column', async () => {
  const page = await openPhased({ width: 1024 });
  const rail = () => page.$('#app').dataset.rail;
  assert.equal(rail(), 'closed', 'the first step was chosen by itself');
  await page.click(step(page, 'plan'));
  assert.deepEqual([rail(), focused(page) === page.$('#railClose')], ['open', true]);
  await page.click('#railClose');
  assert.deepEqual([rail(), focused(page) === step(page, 'plan')], ['closed', true]);
  await addStep(page, 0, 'write');
  assert.equal(rail(), 'open');
  await page.click('#railClose');
  assert.ok(focused(page) === step(page, 'write'));
  page.reply(SAVE, () => ({ status: 400, body: { error: 'x', errors: [{ code: 'missing_field', nodeId: 'implement', message: 'x' }] } }));
  await page.click('#editSave');
  assert.equal(rail(), 'closed');
  await page.click('#editIssues button');
  assert.deepEqual([rail(), chosen(page)], ['open', ['implement']]);
  await page.click('#railClose');
  step(page, 'implement').focus();
  await page.key('ArrowLeft', { altKey: true });
  assert.equal(rail(), 'closed', 'moving it needs no settings');
});

test('a step with a problem says which, and an error hides a warning', async () => {
  const page = await openEditor({ language: 'en' });
  const errors = [{ code: 'missing_field', nodeId: 'plan', message: 'x' }];
  page.reply(SAVE, () => ({ status: 400, body: { error: 'x', errors } }));
  await page.click('#editSave');
  assert.equal(lines(page, 'plan').at(-1), 'Error · A value that is needed is empty');
  assert.equal(page.document.querySelectorAll('.flaw').length, 1);
  page.reply(SAVE, () => ({ body: { id: 'mine', hash: 'h2', warnings: { plan: [{ code: 'combo_not_allowed', nodeId: 'plan', message: 'm' }] } } }));
  page.serve({ defs: { hash: 'h2' } });
  await page.click('#editSave');
  assert.equal(lines(page, 'plan').at(-1), 'Warning · Not in the list of models that may be used');
  step(page, 'implement').focus();
  await page.key('Delete');
  assert.equal(lines(page, 'final-review').at(-1), 'Error · Pick a step to go back to', 'known without the hub');
});

test('a review that only hands on says so', async () => {
  const page = await openEditor({ language: 'ko' });
  const { edit } = page.state.editor;
  assert.equal(lines(page, 'final-review')[1], '검토 · 되돌릴 곳: Implement · 최대 2회');
  edit.edges = edit.edges.filter((e: any) => e.kind !== 'reject');
  changeNode('chat', (n: any) => ({ ...n, instruction: 'x' }));
  assert.equal(lines(page, 'final-review')[1], '검토 · 결과를 다음 단계로');
  assert.equal(step(page, 'final-review').querySelector('.flaw'), null);
});

test('a step with several reviewers names them all', async () => {
  const page = await openEditor({ language: 'ko' });
  const list = (ai: string, model: string) => [{ ai, model, effort: 'high' }, { ai: 'claude', model: 'claude-sonnet-4-6' }];
  const review = (change: object) => changeNode('final-review', (n: any) => ({ ...n, ...change }));
  const more = [list('gemini', 'gemini-4-neon-high'), list('codex', 'gpt-6.2-sol'), list('codex', 'gpt-6.3-astra')];
  review({ roles: list('claude', 'claude-opus-5-5'), review: { more } });
  assert.equal(lines(page, 'final-review')[2], 'Opus, Neon, Sol, Astra 동시');
  review({ review: {} });
  assert.equal(lines(page, 'final-review')[2], 'Opus high 외 1');
  review({ roles: [{ ai: 'codex' }], review: { more: [[]] } });
  assert.equal(lines(page, 'final-review')[2], 'Codex, AI 없음 동시');
});

test('steps escape names and phases', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const nodes = mine().nodes.map((n) => ({ ...n, label: evil, phase: evil }));
  const page = await openEditor({ language: 'en', defs: { defs: [mine({ nodes })] } });
  await openLane(page, 0);
  assert.equal(page.$('#laneName').value, evil);
  await page.key('Escape');
  changeNode('chat', (n: any) => ({ ...n, label: '' }));
  assert.equal(lines(page, 'chat')[0], 'chat', 'a step without a name shows its id');
  assert.equal(page.$('#editSteps img'), null);
  assert.deepEqual([laneNames(page), lines(page, 'plan')[0]], [[evil], evil]);
});

test('drawing again keeps the focus on the same step', async () => {
  const page = await openEditor({ language: 'en' });
  step(page, 'plan').focus();
  const before = step(page, 'plan');
  changeNode('plan', (n: any) => ({ ...n, label: 'Other' }));
  assert.ok(step(page, 'plan') !== before && focused(page) === step(page, 'plan'));
  page.serve({ defs: { hash: 'h2', defs: [mine({ nodes: mine().nodes.filter(({ id }) => id !== 'plan') })] } });
  page.answer(true);
  await page.click('#editRevert');
  await settle();
  assert.ok(focused(page) === step(page, 'chat'), 'or on the chosen one when it is gone');
});

test('a routine that comes back in another order keeps the focus on the same step', async () => {
  const swapped = (i: number) => { const { nodes } = mine(); [nodes[i], nodes[i + 1]] = [nodes[i + 1], nodes[i]]; return nodes; };
  for (let i = 0; i < IDS.length - 1; i++) {
    for (const id of [IDS[i], IDS[i + 1]]) {
      const page = await openEditor({ language: 'en' });
      step(page, id).focus();
      const nodes = swapped(i);
      const edges = nodes.slice(1).map((n, at) => ({ from: nodes[at].id, to: n.id, kind: 'next' as const }));
      page.serve({ defs: { hash: 'h2', defs: [mine({ nodes, edges })] } });
      await page.pushConfig();
      assert.deepEqual(drawn(page), nodes.map((n) => n.id));
      assert.equal(focused(page).dataset.step, id, 'swapped ' + IDS[i] + ' and ' + IDS[i + 1]);
    }
  }
});

test('an empty routine list shows the hint', async () => {
  const page = await openEditor({ defs: { defs: [], presets: [] }, meta: { flows: [] } });
  assert.deepEqual([page.$('#editEmpty').hidden, page.$('#editSteps').hidden], [false, true]);
  page.serve({ defs: { hash: 'h2' } });
  await page.click('#editNew');
  assert.deepEqual([page.$('#editEmpty').hidden, page.$('#editSteps').hidden, drawn(page)], [true, false, ['chat', 'implement', 'report']]);
});

test('a copy takes the open name of a phase, or is not made', async () => {
  const change = async (name: string) => {
    const page = await openPhased();
    await rename(page, '고친 이름');
    await openLane(page, 0, name);
    return page;
  };
  const page = await change('기획');
  const input = page.$('#laneName');
  page.answer(false);
  await page.click('#editCopy');
  assert.ok(page.$('#laneName') === input && input.value === '기획');
  page.answer(true, true);
  await page.click('#editCopy');
  assert.deepEqual([tabs(page)[0], laneNames(page)[0]], ['고친 이름 사본', '기획']);
  await page.click('#editRevert');
  await page.click('#editTabs [data-routine="mine"]');
  assert.deepEqual([hasUnsaved(), laneNames(page)[0]], [false, '설계']);

  const refused = await change('구현');
  refused.answer(true);
  await refused.click('#editCopy');
  assert.equal(refused.text('#laneWhy'), SAME_NAME);
  assert.deepEqual(tabs(refused), ['고친 이름', builtIn().name]);
});

test('a second delete closes an untouched name of a phase', async () => {
  const page = await openPhased();
  await openLane(page, 0);
  page.reply(SAVE + '/delete', () => ({ status: 409, body: { error: 'conflict' } }));
  page.serve({ defs: { hash: 'h2', defs: [phased({ name: '새로 읽은 이름' })] } });
  page.answer(true, true);
  await page.click('#editDelete');
  assert.ok(page.$('#laneName'));
  page.$('#editDelete').focus();
  await page.click('#editDelete');
  assert.equal(page.$('#laneName'), null);
  assert.match(page.confirms[1], /새로 읽은 이름[^]*다른 곳에서 바뀐 내용까지 함께 지웁니다/);
  assert.deepEqual(page.posted('/mine/delete')[1], { baseHash: flowDefs({ hash: 'h2' }).hash });
});
