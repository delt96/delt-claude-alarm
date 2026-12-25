import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { prepareEntry } from '../src/flow/def-store.js';
import { session } from './helpers/dashboard.js';
import { change, flowDefs, flowOf, mine, openEditor, openLane, order, rename, settle, step, type EditorPage } from './helpers/editor.js';
// @ts-expect-error plain browser module without types
import { changeEdit, hasUnsaved } from '../src/dashboard/js/edit.js';

const DEFS = '/api/flows/definitions';
const SAVE = 'POST ' + DEFS + '/mine';
const REFRESH = 'POST /api/flows/models/refresh';
const AT = new Date(2026, 0, 2, 15, 4).getTime();

const form = (page: EditorPage, selector: string) => page.$('#stepForm ' + selector);
const field = (page: EditorPage, name: string) => form(page, `[data-field="${name}"]`);
const picker = (page: EditorPage, name = 'roles') => page.$(`[data-role-field="${name}"]`);
const chips = (page: EditorPage, name?: string) => [...picker(page, name).querySelectorAll('.chip > span')].map((el: any) => el.textContent);
const adds = (page: EditorPage, name?: string) => [...picker(page, name).querySelectorAll('[data-role-add]')] as any[];
const add = (page: EditorPage, effort: string, name?: string) => adds(page, name).find((el) => JSON.parse(el.dataset.roleAdd).effort === effort);
const open = (page: EditorPage, name?: string) => page.click(picker(page, name).querySelector('[data-role-open]'));
const options = (page: EditorPage, name: string) => [...field(page, name).options].map((el: any) => [el.value, el.textContent]);
const labels = (page: EditorPage) => [...page.document.querySelectorAll('#stepRows .f')].map((el: any) => el.firstChild.textContent);
const nodeNow = (page: EditorPage, id = page.state.editor.node) => page.state.editor.edit.nodes.find((n: any) => n.id === id);
const focused = (page: EditorPage) => page.document.activeElement;
const afterTimers = async () => { await new Promise((done) => setTimeout(done, 5)); };
const leave = async (page: EditorPage) => { focused(page).blur(); await afterTimers(); };
const choose = (page: EditorPage, id: string) => page.click(step(page, id));
const flaw = (page: EditorPage, id: string) => step(page, id).querySelector('.flaw')?.textContent;

/** The answer of the hub about the models of an AI: each name with its efforts */
const book = (list: Record<string, string[]>, over: object = {}) => ({
  readAt: AT, list: Object.entries(list).map(([model, efforts]) => ({ name: 'The ' + model, options: efforts.map((effort) => ({ model, effort })) })), ...over,
});
const astra = (...efforts: string[]) => ({ codex: book({ 'gpt-6.3-astra': efforts }) });

function saved(page: EditorPage) {
  const entry = prepareEntry({ ...page.posted('/mine').at(-1) as any, id: 'mine' });
  assert.ok(entry.ok, JSON.stringify(entry));
  return entry.entry as any;
}

test('what is being typed survives a read of the routines', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('[data-step="chat"]');
  const box = page.$('#stepForm [data-field="instruction"]');
  box.focus();
  page.type(box, '짧게 답');
  page.reply('/api/flows/definitions', () => ({ body: flowDefs({ hash: 'h2' }) }));
  await page.receive({ type: 'flow_config' });
  assert.ok(page.$('#stepForm [data-field="instruction"]') === box, 'the same field');
  assert.equal(box.value, '짧게 답');
  assert.equal(page.state.editor.edit.nodes[0].instruction, '짧게 답');
});

test('a narrow window opens the settings of a step and gives the focus back', async () => {
  const page = await openEditor({ language: 'en', width: 1024 });
  assert.equal(page.state.railOpen, false, 'not for the step that is chosen by itself');
  await page.click('[data-step="plan"]');
  assert.equal(page.state.railOpen, true);
  page.type('#stepForm [data-field="label"]', 'Plan it');
  await page.click('#railClose');
  assert.equal(page.document.activeElement.dataset.step, 'plan');
  assert.match(page.text('[data-step="plan"]'), /Plan it/);
  assert.equal(page.$('#editDirty').hidden, false);
});

test('the settings are there only with the routines, above the rest of the column', async () => {
  const page = await openEditor({ language: 'en' });
  assert.ok(page.$('#railBody').firstElementChild === page.$('#stepForm'));
  assert.deepEqual([page.$('#stepForm').hidden, page.text('#stepTitle'), page.text('#stepKind')], [false, 'Design', 'Chat']);
  await page.click('#settingsButton');
  assert.equal(page.$('#stepForm').hidden, true);
  await page.click('#routinesButton');
  assert.equal(page.$('#stepForm').hidden, false);
  await page.click('#editCopy');
  page.answer(true);
  await page.click('#editRevert');
  assert.equal(page.$('#stepForm').hidden, true, 'no routine is chosen');
});

test('the focus does not stay in settings that are gone', async () => {
  const page = await openEditor({ language: 'en', sessions: [session()] });
  form(page, '[data-tool="later"]').focus();
  await page.click('#settingsButton');
  assert.ok(focused(page) === page.$('#settingsButton'));

  await page.click('#routinesButton');
  form(page, '[data-tool="later"]').focus();
  page.serve({ defs: { hash: 'h2', defs: [] } });
  await page.pushConfig();
  assert.deepEqual([page.$('#stepForm').hidden, focused(page) === page.$('#railBody')], [true, true]);
});

test('choosing a routine or a step shows its settings', async () => {
  const page = await openEditor({ language: 'en' });
  await page.click('#editTabs [data-routine="sdd"]');
  assert.deepEqual([field(page, 'label').value, hasUnsaved()], ['Design', false]);
  page.type(field(page, 'label'), 'Talk');
  await choose(page, 'plan');
  assert.deepEqual([field(page, 'label').value, page.text('#stepKind')], ['Write plan', 'Write'], 'also with the focus still in a field');
  await choose(page, 'chat');
  assert.equal(field(page, 'label').value, 'Talk');
  page.answer(true);
  await page.click('#editTabs [data-routine="mine"]');
  assert.equal(field(page, 'label').value, 'Design', 'the same step of another routine');
});

test('each kind has its rows in the order of the work', async () => {
  const page = await openEditor({ language: 'ko' });
  const shown = async (id: string) => { await choose(page, id); return labels(page); };
  assert.deepEqual(await shown('chat'), ['이름', '담당', '지시문', '실패하면']);
  assert.ok(field(page, 'chat.aiStarts'));
  assert.deepEqual(await shown('plan'), ['이름', '담당', '지시문', '실패하면']);
  assert.equal(field(page, 'write.plan').checked, true);
  assert.deepEqual(await shown('approve'), ['이름', '실패하면', '고칠 것이 있으면']);
  assert.deepEqual(options(page, 'onFail.mode').map(([value]) => value), ['ask', 'retry']);
  assert.deepEqual(await shown('implement'), ['이름', '지시문', '실패하면', '방식', '기본 담당', '작업 폴더 전체 권한']);
  assert.deepEqual(await shown('report'), ['이름', '실패하면']);
  assert.deepEqual(await shown('final-review'), ['이름', '검토자 1', '검토할 것', '고칠 것이 있으면', '최대 되돌림 횟수(0~5)', '지시문', '실패하면']);
});

test('text and numbers are taken as they are typed, without making the fields anew', async () => {
  const page = await openEditor({ language: 'en' });
  const rows = [...page.$('#stepRows').children];
  page.type(field(page, 'label'), 'Talk');
  page.type(field(page, 'instruction'), 'Be short');
  await afterTimers();
  assert.deepEqual([nodeNow(page).label, nodeNow(page).instruction, page.text('#stepTitle')], ['Talk', 'Be short', 'Talk']);
  assert.ok(rows.every((row, i) => row === page.$('#stepRows').children[i]), 'a press that follows finds its button');
  page.type(field(page, 'instruction'), '   ');
  assert.equal(field(page, 'instruction').value, '   ');
  await leave(page);
  assert.deepEqual([field(page, 'instruction').value, 'instruction' in nodeNow(page)], ['', false]);
});

test('a number box shows the value that counts once it is left', async () => {
  const page = await openEditor({ language: 'en' });
  await choose(page, 'final-review');
  const box = field(page, 'review.maxRework');
  assert.equal(box.placeholder, 'usually 2');
  page.type(box, '9');
  assert.deepEqual([nodeNow(page).review.maxRework, box.value], [5, '9']);
  await change(page, '[data-field="review.maxRework"]', '9');
  assert.equal(field(page, 'review.maxRework').value, '5');

  await change(page, '[data-field="onFail.mode"]', 'retry');
  assert.equal(field(page, 'onFail.times').value, '1');
  page.type(field(page, 'onFail.times'), '');
  assert.equal(nodeNow(page).onFail, undefined);
  page.type(field(page, 'onFail.times'), '3');
  assert.deepEqual(nodeNow(page).onFail, { mode: 'retry', times: 3 }, 'the box is still there for another number');
  page.type(field(page, 'onFail.times'), '');
  await leave(page);
  assert.deepEqual([field(page, 'onFail.times'), field(page, 'onFail.mode').value], [null, 'ask']);
});

test('a change of language waits until the focus has left the field', async () => {
  const page = await openEditor({ language: 'ko' });
  const box = field(page, 'label');
  page.type(box, '설ㄱ');
  await page.receive({ type: 'language', setting: 'en' });
  assert.ok(field(page, 'label') === box && focused(page) === box);
  assert.deepEqual(labels(page).slice(0, 3), ['이름', '담당', '지시문']);
  field(page, 'instruction').focus();
  await afterTimers();
  assert.deepEqual(labels(page).slice(0, 4), ['Name', 'Models', '지시문', 'If it fails'], 'the next field is being written in');
  await leave(page);
  assert.deepEqual(labels(page).slice(0, 3), ['Name', 'Models', 'Instruction']);
  assert.equal(field(page, 'label').value, '설ㄱ');
});

test('after a save the place and the field in the settings stay', async () => {
  const page = await openEditor({ language: 'en' });
  await choose(page, 'implement');
  const box = field(page, 'label');
  page.type(box, 'Build');
  page.$('#railBody').scrollTop = 150;
  const nodes = mine().nodes.map((n) => (n.id === 'implement' ? { ...n, label: 'Build' } : n));
  page.reply(SAVE, () => ({ body: { id: 'mine', hash: 'h2', warnings: {} } }));
  page.serve({ defs: { hash: 'h2', defs: [mine({ nodes })] } });
  await page.click('#editSave');
  await settle();
  assert.deepEqual([hasUnsaved(), page.$('#railBody').scrollTop, page.state.editor.node], [false, 150, 'implement']);
  assert.ok(field(page, 'label') === box && focused(page) === box);
});

test('the problems of the step stand under its name', async () => {
  const page = await openEditor({ language: 'en' });
  const errors = [{ code: 'missing_field', nodeId: 'plan', message: 'x' }, { code: 'bad_value', nodeId: 'chat', message: '<b>roles</b>' }];
  page.reply(SAVE, () => ({ status: 400, body: { error: 'x', errors } }));
  await page.click('#editSave');
  assert.equal(page.text('#stepIssues'), 'Error · This value cannot be used — <b>roles</b>');
  await page.click('#editIssues button');
  assert.equal(page.text('#stepIssues'), 'Error · A value that is needed is empty');
  await choose(page, 'report');
  assert.equal(page.$('#stepIssues').hidden, true);
});

test('an old chat step opens clean and shows the start it will use', async () => {
  const page = await openEditor({ language: 'ko', defs: { defs: [flowOf(['chat'], ['chat'], ['report'], ['chat'], ['chat', { chat: { aiStarts: false } }], ['approve'])] } });
  const shown = async (id: string) => {
    await choose(page, id);
    return [field(page, 'chat.aiStarts').checked, page.text('#stepRows').includes('정하지 않으면 앞 단계의 결과가 있을 때')];
  };
  assert.deepEqual(await shown('chat'), [false, true]);
  assert.deepEqual(await shown('chat-2'), [true, true]);
  assert.deepEqual(await shown('chat-3'), [true, true], 'a report is a result too');
  assert.deepEqual(await shown('chat-4'), [false, false]);
  assert.equal(hasUnsaved(), false);
  await choose(page, 'chat-2');
  await change(page, '[data-field="chat.aiStarts"]', false);
  assert.deepEqual(await shown('chat-2'), [false, false]);
  await page.click('#editSave');
  assert.deepEqual((page.posted('/mine')[0] as any).nodes.map((n: any) => n.chat), [undefined, { aiStarts: false }, undefined, undefined, { aiStarts: false }, undefined]);

  const approved = await openEditor({ defs: { defs: [flowOf(['approve'], ['chat'])] } });
  await choose(approved, 'chat');
  assert.equal(field(approved, 'chat.aiStarts').checked, false, 'a person check is not a result to start from');
});

test('the rework choice writes and clears the reject line', async () => {
  const page = await openEditor({ language: 'ko' });
  await choose(page, 'final-review');
  assert.equal(field(page, 'reworkTo').value, 'implement');
  assert.deepEqual(options(page, 'reworkTo'), [
    ['', '되돌리지 않고 결과를 다음 단계로 넘기기'], ['chat', 'Design 단계로 되돌리기'], ['plan', 'Write plan 단계로 되돌리기'], ['implement', 'Implement 단계로 되돌리기'],
  ]);
  await choose(page, 'approve');
  assert.deepEqual(options(page, 'reworkTo')[0], ['', '바로 앞 작성·구현 단계로 되돌리기']);
  await change(page, '[data-field="reworkTo"]', '');
  await page.click('#editSave');
  assert.deepEqual((page.posted('/mine')[0] as any).edges, mine().edges.filter((e) => e.from !== 'approve' || e.kind !== 'reject'));
});

test('the count is hidden when nothing goes back', async () => {
  const page = await openEditor({ language: 'ko' });
  await choose(page, 'final-review');
  await change(page, '[data-field="reworkTo"]', '');
  assert.equal(field(page, 'review.maxRework'), null);
  assert.deepEqual([field(page, 'reworkTo').value, form(page, '.set-error')], ['', null]);
  assert.ok(focused(page) === field(page, 'reworkTo'));
  await change(page, '[data-field="reworkTo"]', 'plan');
  assert.ok(field(page, 'review.maxRework'));
  await page.click('#editSave');
  assert.equal(saved(page).nodes.find((n: any) => n.id === 'final-review').review.reworkTo, 'plan');
});

test('a review whose step to go back to was removed shows it as removed', async () => {
  const page = await openEditor({ language: 'ko' });
  step(page, 'implement').focus();
  await page.key('Delete');
  await choose(page, 'final-review');
  const removed = () => options(page, 'reworkTo').filter(([, text]) => text === '지운 단계');
  assert.deepEqual([field(page, 'reworkTo').value, removed().length], ['implement', 1]);
  assert.equal(page.text('#stepRows .set-error'), '되돌릴 단계를 고르세요');
  assert.equal(flaw(page, 'final-review'), '오류 · 되돌릴 단계를 고르세요');
  await change(page, '[data-field="reworkTo"]', 'implement');
  assert.equal(removed().length, 1, 'the removed step cannot be picked');
  await change(page, '[data-field="reworkTo"]', 'plan');
  assert.deepEqual([removed(), form(page, '.set-error'), flaw(page, 'final-review')], [[], null, undefined]);
  assert.ok(focused(page) === field(page, 'reworkTo'), 'the list was made anew');
});

test('the panel asks for a step when a person check loses the only one before it', async () => {
  const page = await openEditor({ language: 'ko', defs: { defs: [flowOf(['chat'], ['write'], ['approve'])] } });
  await choose(page, 'approve');
  assert.equal(options(page, 'reworkTo')[0][1], '바로 앞 작성·구현 단계로 되돌리기');
  assert.equal(flaw(page, 'approve'), undefined);
  step(page, 'write').focus();
  await page.key('Delete');
  await choose(page, 'approve');
  assert.equal(options(page, 'reworkTo')[0][1], '되돌릴 단계를 고르세요');
  assert.equal(page.text('#stepRows .set-error'), '되돌릴 단계를 고르세요');
  assert.equal(flaw(page, 'approve'), '오류 · 되돌릴 단계를 고르세요');
  await change(page, '[data-field="reworkTo"]', 'chat');
  assert.equal(flaw(page, 'approve'), undefined);
  await page.click('#editSave');
  saved(page);
});

test('a review after a report names the report but goes back to the work before it', async () => {
  const page = await openEditor({ language: 'ko', defs: { defs: [flowOf(['write'], ['report', { label: '보고' }], ['review', { review: { target: 'artifact' } }])] } });
  await choose(page, 'review');
  assert.equal(field(page, 'review.target').value, 'artifact');
  assert.deepEqual(options(page, 'review.target')[0], ['artifact', '앞 단계 결과 (보고)']);
  assert.deepEqual(options(page, 'reworkTo').map(([value]) => value), ['', 'write']);
});

test('code changes cannot be picked before an implementation', async () => {
  const page = await openEditor({ language: 'ko', defs: { defs: [flowOf(['chat', { label: '설계 <계획>' }], ['approve'], ['review'], ['implement'], ['review'])] } });
  const target = () => [field(page, 'review.target').value, ...options(page, 'review.target').map(([, text]) => text), field(page, 'review.target').options[1].disabled];
  await choose(page, 'review');
  assert.deepEqual(target(), ['artifact', '앞 단계 결과 (설계 <계획>)', '이 실행의 코드 변경 전체', true]);
  await choose(page, 'review-2');
  assert.deepEqual(target(), ['diff', '앞 단계 결과 (implement)', '이 실행의 코드 변경 전체', false]);
  assert.equal(hasUnsaved(), false, 'the default of an old review is only shown');
  await change(page, '[data-field="review.target"]', 'artifact');
  assert.deepEqual([target()[0], nodeNow(page).review.target], ['artifact', 'artifact']);
});

test('adding and removing a reviewer keeps the keyboard focus on the matching button', async () => {
  const page = await openEditor({ language: 'ko', defs: { defs: [flowOf(['write'], ['review'])] } });
  await choose(page, 'review');
  assert.equal(form(page, '[data-reviewer="0"]'), null, 'the only reviewer stays');
  const press = async (which: string) => {
    const button = form(page, `[data-reviewer="${which}"]`);
    button.focus();
    await page.click(button);
    return focused(page).dataset.reviewer;
  };
  const pressed = [];
  for (const which of ['add', 'add', 'add', '3', '0', '1']) pressed.push(await press(which));
  assert.deepEqual(pressed, ['add', 'add', '3', '2', '0', 'add'], 'the button to add is off at four');
  assert.equal(form(page, '[data-reviewer="add"]').disabled, false);
  assert.equal(form(page, '[data-role-field^="review.more"]'), null);
});

test('several reviewers say who decides on their findings, while something goes back', async () => {
  const page = await openEditor({ language: 'ko' });
  await choose(page, 'final-review');
  const note = () => page.$('#stepRows .reviewers .muted')?.textContent;
  assert.equal(note(), undefined);
  await page.click(form(page, '[data-reviewer="add"]'));
  assert.equal(note(), '한 명이라도 반려하면 되돌립니다');
  changeEdit({ conductor: { roles: [{ ai: 'codex' }] } });
  assert.equal(note(), '검토자들의 지적은 지휘자가 모아서 판정합니다');
  await change(page, '[data-field="reworkTo"]', '');
  assert.equal(note(), undefined);
});

test('the buttons under the settings move, split and delete the step', async () => {
  const page = await openEditor({ language: 'en', defs: { defs: [flowOf(['chat', { phase: 'A' }], ['write', { phase: 'A' }], ['report', { phase: 'B' }])] } });
  const locked = () => ['earlier', 'later', 'split', 'delete'].filter((name) => form(page, `[data-tool="${name}"]`).disabled);
  const tool = async (name: string) => { form(page, `[data-tool="${name}"]`).focus(); await page.click(form(page, `[data-tool="${name}"]`)); };
  assert.deepEqual(locked(), ['earlier', 'split']);
  await tool('later');
  assert.deepEqual(order(page).map(([id]: any) => id), ['write', 'chat', 'report']);
  assert.equal(focused(page).dataset.tool, 'later');
  await tool('split');
  assert.deepEqual(order(page), [['write', 'A'], ['chat', 'Phase 1'], ['report', 'B']]);
  assert.equal(focused(page).dataset.tool, 'earlier', 'it cannot be split again');
  await tool('later');
  await tool('later');
  assert.deepEqual([order(page).at(-1), locked()], [['chat', 'B'], ['later']]);
  assert.equal(focused(page).dataset.tool, 'earlier');
  await tool('delete');
  assert.deepEqual([page.state.editor.node, focused(page) === step(page, 'report'), field(page, 'label').value], ['report', true, 'report']);
  await tool('delete');
  assert.deepEqual(locked(), ['earlier', 'later', 'split', 'delete']);
});

test('the buttons under the settings apply the open name of a phase first, or show why they cannot', async () => {
  const phased = mine({ nodes: mine().nodes.map((n, i) => ({ ...n, phase: ['설계', '설계', '구현', '구현', '마무리', '마무리'][i] })) });
  const rest = [['approve', '구현'], ['implement', '구현'], ['final-review', '마무리'], ['report', '마무리']];
  const after: Record<string, (row: string) => string[][]> = {
    delete: (row) => [['chat', row], ...rest],
    later: (row) => [['chat', row], ['plan', '구현'], ...rest],
    earlier: (row) => [['plan', row], ['chat', row], ...rest],
    split: (row) => [['chat', row], ['plan', '큰 단계 1'], ...rest],
  };
  for (const [name, expected] of Object.entries(after)) {
    for (const width of [1440, 1024]) {
      for (const value of ['기획', undefined, '구현']) {
        const page = await openEditor({ language: 'ko', width, defs: { defs: [phased] } });
        await choose(page, 'plan');
        const input = await openLane(page, 0, value);
        const before = order(page);
        await page.click(form(page, `[data-tool="${name}"]`));
        if (value !== '구현') {
          assert.equal(page.$('#laneName'), null, name);
          assert.deepEqual(order(page), expected(value ?? '설계'), name);
          continue;
        }
        assert.ok(page.$('#laneName') === input && focused(page) === input, name);
        assert.equal(page.text('#laneWhy'), '바로 옆 큰 단계와 이름이 같습니다', name);
        assert.deepEqual([order(page), page.state.railOpen], [before, false], 'the box is not under the column');
      }
    }
  }
});

test('deleting a step in an opened column leads back to the steps', async () => {
  const page = await openEditor({ language: 'en', width: 390 });
  await choose(page, 'plan');
  await page.click(form(page, '[data-tool="later"]'));
  assert.equal(page.state.railOpen, true, 'moving it keeps the settings open');
  await page.click(form(page, '[data-tool="delete"]'));
  assert.deepEqual([page.state.railOpen, focused(page) === step(page, 'implement')], [false, true]);
});

test('the picker lists every model of the AIs that are on, then the extra combinations', async () => {
  const custom = { model: 'my-model', effort: 'high' };
  const meta = {
    disabledAis: ['gemini'], combos: { claude: [], codex: [custom, { model: 'gpt-6.3-astra', effort: 'ultra' }], gemini: [] },
    models: { ...astra('high'), claude: book({ opus: ['medium'] }), gemini: book({ 'gemini-4-neon': ['high'] }) },
  };
  const page = await openEditor({ language: 'en', meta, defs: { defs: [flowOf(['chat', { roles: [{ ai: 'codex', model: 'gpt-6.3-astra', effort: 'high' }] }])] } });
  assert.deepEqual([chips(page), adds(page).length], [['Astra high'], 0]);
  await open(page);
  assert.deepEqual([...picker(page).querySelectorAll('h3')].map((el: any) => el.textContent), ['Claude', 'Codex']);
  assert.deepEqual([...picker(page).querySelectorAll('.model')].map((el: any) => [...el.querySelectorAll('span, button')].map((part: any) => part.textContent)), [
    ['The opus', 'medium'], ['The gpt-6.3-astra', 'high', 'ultra'], ['my-model', 'high'],
  ]);
  const [, high, ultra] = adds(page);
  assert.deepEqual([high.getAttribute('aria-pressed'), high.disabled, ultra.disabled, ultra.getAttribute('aria-label')], ['true', true, false, 'The gpt-6.3-astra ultra']);
  await page.click(ultra);
  assert.deepEqual(chips(page), ['Astra high', 'Astra ultra']);
  assert.match(picker(page).textContent, /Drag to change the order/);
  assert.ok(focused(page).matches('[data-role-open][aria-expanded="true"]'), 'the list stays open');
  await page.click(picker(page).querySelector('[data-role-remove="0"]'));
  assert.deepEqual(nodeNow(page).roles, [{ ai: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' }]);
  await open(page);
  assert.equal(adds(page).length, 0);
});

test('the efforts of a Gemini model stand in one row, once the list tells its name', async () => {
  const neon = (effort: string) => ({ model: 'gemini-4-neon-' + effort, effort });
  const combos = { claude: [], codex: [], gemini: [neon('high'), neon('low'), neon('low')] };
  const rows = async (list: object[]) => {
    const page = await openEditor({ language: 'en', meta: { combos, models: { gemini: { list, readAt: AT } } } });
    await open(page);
    return [...picker(page).querySelectorAll('.model')].map((el: any) => [...el.querySelectorAll('span, button')].map((part: any) => part.textContent));
  };
  assert.deepEqual(await rows([]), [['gemini-4-neon-high', 'high'], ['gemini-4-neon-low', 'low']]);
  assert.deepEqual(await rows([{ name: 'Neon', options: [neon('high')] }]), [['Neon', 'high', 'low']]);
});

test('five models are the most', async () => {
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const page = await openEditor({ language: 'en', meta: { models: astra(...efforts) }, defs: { defs: [flowOf(['chat', { roles: [] }])] } });
  await open(page);
  for (const effort of efforts.slice(0, 5)) await page.click(add(page, effort));
  assert.equal(chips(page).length, 5);
  assert.match(picker(page).textContent, /You can pick up to 5 models/);
  assert.ok(adds(page).every((el) => el.disabled));
});

test('models that may not write are off for an implementation, and say why', async () => {
  const combos = { claude: [{ model: 'opus', effort: 'medium' }], codex: [], gemini: [{ model: 'gemini-4-neon-high', effort: 'high' }] };
  const page = await openEditor({ language: 'ko', meta: { combos, geminiWrite: false } });
  await choose(page, 'implement');
  await open(page);
  assert.deepEqual(adds(page).map((el) => el.disabled), [false, true]);
  assert.match(picker(page).textContent, /Gemini 구현 쓰기를 실측으로 확인하지 못함/);
  page.serve({ defs: { allowFullAccess: false } });
  await page.pushConfig();
  assert.deepEqual(adds(page).map((el) => el.disabled), [true, true]);
  assert.match(picker(page).textContent, /구현 전체 권한이 꺼져 있음/);
  await choose(page, 'plan');
  await open(page);
  assert.ok(adds(page).every((el) => !el.disabled), 'only an implementation writes');
  page.serve({ meta: { combos, geminiWrite: true }, defs: { allowFullAccess: true } });
  await page.pushConfig();
  await choose(page, 'implement');
  await open(page);
  assert.deepEqual(adds(page).map((el) => el.disabled), [false, false]);
});

test('a failed list still offers the last one and says why', async () => {
  const error = 'Command failed: C:/Users/test/agy.exe models\n<stderr>';
  const page = await openEditor({ language: 'ko', meta: { models: { gemini: book({ 'gemini-4-neon': ['high'] }, { error }) } } });
  await open(page);
  assert.equal(adds(page).length, 1);
  const why = picker(page).querySelector('.unread');
  assert.equal(why.textContent, '모델 목록을 읽지 못해 마지막으로 읽은 목록을 보입니다: Command failed: C:/Users/test/agy.exe models');
  assert.equal(why.title, error);
  assert.equal(picker(page).querySelector('stderr'), null);
  assert.ok(picker(page).querySelector('[data-role-reread]'));
});

test('a failed first read says why while no previous model list exists', async () => {
  const page = await openEditor({ language: 'ko', meta: { models: { gemini: { readAt: null, list: [], error: '모델 파일이 잠겼습니다' } } } });
  await open(page);
  assert.equal(picker(page).querySelector('.unread').textContent, '모델 목록을 읽지 못했습니다: 모델 파일이 잠겼습니다');
  assert.equal(adds(page).length, 0);
  assert.match(picker(page).textContent, /읽은 시각: Gemini\s아직\s읽지\s않음/);
  page.serve({ meta: { models: {} } });
  await page.pushConfig();
  assert.match(picker(page).textContent, /고를 수 있는 모델이 없습니다/);
});

test('a model that left the list is marked, an unread list marks nothing', async () => {
  const roles = [{ ai: 'codex', model: 'gpt-6.1-astra', effort: 'high' }, { ai: 'codex', model: 'my-model', effort: 'high' }];
  const combos = { claude: [], codex: [{ model: 'my-model', effort: 'high' }], gemini: [] };
  const page = await openEditor({ language: 'ko', meta: { combos, models: { codex: { list: [], readAt: AT } } }, defs: { defs: [flowOf(['chat', { roles }])] } });
  const titles = () => [...picker(page).querySelectorAll('.chip')].map((el: any) => [el.title, el.matches('.unlisted')]);
  assert.deepEqual(titles(), [['gpt-6.1-astra high\n이 PC의 모델 목록에 없는 모델', true], ['my-model high', false]]);
  assert.equal(picker(page).querySelector('.unread').textContent, 'Astra high: 이 PC의 모델 목록에 없는 모델', 'a finger cannot see the title');
  page.serve({ meta: { combos, models: { codex: { list: [], readAt: null } } } });
  await page.pushConfig();
  assert.deepEqual(titles().map(([, unlisted]) => unlisted), [false, false]);
});

test('the time of the last read follows the language', async () => {
  const page = await openEditor({ language: 'ko', meta: { models: astra('high') } });
  await open(page);
  const shown = () => picker(page).textContent.replaceAll('\u00a0', ' ');
  assert.ok(shown().includes('읽은 시각: Codex ' + new Date(AT).toLocaleString('ko-KR')));
  await page.receive({ type: 'language', setting: 'en' });
  assert.ok(shown().includes('Read at: Codex ' + new Date(AT).toLocaleString('en-US')));
  assert.ok(adds(page).length, 'the list stays open');
});

test('only a drag that ends on another model changes the order', async () => {
  const roles = ['low', 'medium', 'high'].map((effort) => ({ ai: 'codex', model: 'gpt-6.3-astra', effort }));
  const page = await openEditor({ language: 'en', defs: { defs: [flowOf(['write', { roles }], ['review', { roles, review: { more: [roles] } }])] } });
  const chip = (i: number, name?: string) => picker(page, name).querySelector(`[data-role-index="${i}"]`);
  const drag = (type: string, target: any) => {
    const event = new page.window.Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { dataTransfer: { setData() {} } });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const efforts = () => nodeNow(page).roles.map((role: any) => role.effort);
  drag('dragstart', chip(0));
  assert.equal(drag('dragover', chip(0)), false);
  drag('drop', chip(0));
  drag('dragend', chip(0));
  assert.deepEqual([efforts(), hasUnsaved()], [['low', 'medium', 'high'], false], 'not on itself');
  drag('dragstart', chip(0));
  assert.equal(drag('dragover', step(page, 'review')), false, 'a model is no step');
  drag('drop', page.$('#stepTitle'));
  drag('dragend', chip(0));
  assert.equal(hasUnsaved(), false, 'nor beside the models');

  drag('dragstart', chip(0));
  const dragged = chip(0);
  page.serve({ meta: { models: astra('low') }, defs: { hash: 'h2', defs: [mine()] } });
  await page.pushConfig();
  assert.ok(chip(0) === dragged && page.state.editor.edit.nodes[0].id === 'write', 'nothing is replaced under the pointer');
  assert.equal(drag('dragover', chip(2)), true);
  assert.ok(chip(2).matches('.drop.after'));
  drag('drop', chip(2));
  assert.deepEqual([efforts(), page.$('.chip.drop, .chip.dragging')], [['medium', 'high', 'low'], null]);

  await choose(page, 'review');
  drag('dragstart', chip(0));
  assert.equal(drag('dragover', chip(1, 'review.more[0]')), false, 'not into the list of another reviewer');
  page.window.dispatchEvent(new page.window.Event('blur'));
  drag('drop', chip(1));
  assert.deepEqual(efforts(), ['low', 'medium', 'high'], 'the window lost the focus before it was let go');
});

test('a routine changed elsewhere while a model is dragged is shown once the drag is over', async () => {
  const roles = ['low', 'high'].map((effort) => ({ ai: 'codex', model: 'gpt-6.3-astra', effort }));
  const own = (over: object = {}) => ({ ...flowOf(['write', { roles }]), conductor: { roles }, ...over });
  const fire = (page: EditorPage, type: string, target: any) => {
    target.dispatchEvent(Object.assign(new page.window.Event(type, { bubbles: true, cancelable: true }), { dataTransfer: { setData() {} } }));
  };
  for (const name of ['roles', 'conductor.roles']) {
    for (const how of ['dragend', 'blur', 'drop']) {
      const page = await openEditor({ language: 'en', defs: { defs: [own()] } });
      const chip = (i: number) => picker(page, name).querySelector(`[data-role-index="${i}"]`);
      const efforts = () => (name === 'roles' ? nodeNow(page) : page.state.editor.edit.conductor).roles.map((role: any) => role.effort);
      if (name !== 'roles') await page.click('#conductorChange');
      fire(page, 'dragstart', chip(0));
      page.serve({ defs: { hash: 'h2', defs: [own({ name: 'Other' })] } });
      await page.pushConfig();
      assert.equal(page.text('#editTitle'), '내 흐름', 'not while it is dragged');
      if (how === 'blur') page.window.dispatchEvent(new page.window.Event('blur'));
      else fire(page, how, chip(how === 'drop' ? 1 : 0));
      const { edit } = page.state.editor;
      const what = `${name} ${how}`;
      if (how === 'drop') assert.deepEqual([page.text('#editTitle'), edit.hash, efforts(), hasUnsaved()], ['내 흐름', 'h1', ['high', 'low'], true], what);
      else assert.deepEqual([page.text('#editTitle'), edit.hash, efforts(), hasUnsaved()], ['Other', 'h2', ['low', 'high'], false], what);
      assert.equal(page.$('.chip.dragging, .chip.drop'), null, what);
    }
  }
});

test('the order of the models is told everywhere, dragging only where there is a mouse', async () => {
  const roles = ['low', 'high'].map((effort) => ({ ai: 'codex', model: 'gpt-6.3-astra', effort }));
  const page = await openEditor({ language: 'en', defs: { defs: [flowOf(['write', { roles }])] } });
  const hint = picker(page).querySelector('.chips + p');
  assert.equal(hint.textContent, 'When one is over its limit the next one takes over. Drag to change the order');
  assert.equal(hint.querySelector('.by-mouse').textContent, '. Drag to change the order');
  const css = fs.readFileSync(new URL('../src/dashboard/css/edit.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(pointer: coarse\) \{\s*\.by-mouse \{ display: none; \}\s*\}/);
});

test('the conductor is one line under the steps, and opens in place', async () => {
  const conductor = { roles: [{ ai: 'codex' as const }], autoProceed: true };
  const page = await openEditor({ language: 'ko', meta: { models: astra('high') }, defs: { defs: [mine({ conductor })] } });
  const now = () => page.text('#conductorNow');
  assert.deepEqual([now(), page.$('#conductorForm').hidden], ['Codex · 정하고 바로 진행', true]);
  await page.click('#conductorChange');
  assert.deepEqual([page.$('#conductorForm').hidden, page.$('#conductorChange').getAttribute('aria-expanded')], [false, 'true']);
  const auto = page.$('#conductorAuto');
  auto.checked = false;
  auto.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  assert.equal(now(), 'Codex · 의견만 내고 나에게 물음');
  await page.click('#editSave');
  assert.deepEqual((page.posted('/mine')[0] as any).conductor, { ...conductor, autoProceed: false });
  await page.click(picker(page, 'conductor.roles').querySelector('[data-role-remove]'));
  assert.deepEqual([now(), auto.disabled], ['없음. 결정이 필요하면 모두 나에게 묻습니다', true]);
  await page.click('#editSave');
  assert.equal('conductor' in (page.posted('/mine')[1] as any), false);
});

test('refreshing the conductor picker offers the new models without losing the edit', async () => {
  const old = { codex: book({ old: ['high'] }) };
  const page = await openEditor({ language: 'ko', meta: { models: old } });
  await page.click('#conductorChange');
  await open(page, 'conductor.roles');
  await open(page);
  const reread = () => picker(page, 'conductor.roles').querySelector('[data-role-reread]');
  const release = page.hold(REFRESH);
  reread().focus();
  await page.click(reread());
  assert.deepEqual([reread().textContent, reread().getAttribute('aria-disabled'), focused(page) === reread()], ['목록을 읽는 중…', 'true', true]);
  await page.click(reread());
  assert.equal(page.calls.filter(({ url }) => REFRESH.endsWith(url)).length, 1);
  await rename(page, '고친 이름');
  await page.click('#editRename');
  const name = page.$('#editName');
  page.type(name, '새 이름');
  await page.pushConfig();
  await release(200, { models: astra('high') });
  assert.ok(focused(page) === name && name.value === '새 이름');
  for (const field of ['conductor.roles', 'roles']) {
    assert.match(picker(page, field).textContent, /gpt-6\.3-astra/);
    assert.doesNotMatch(picker(page, field).textContent, /The old/);
  }
  await page.click(add(page, 'high', 'conductor.roles'));
  assert.deepEqual(chips(page, 'conductor.roles'), ['Astra high']);
  await page.click('#editSave');
  const body = page.posted('/mine')[0] as any;
  assert.deepEqual([body.name, body.conductor.roles], ['새 이름', [{ ai: 'codex', model: 'gpt-6.3-astra', effort: 'high' }]]);

  page.reply(REFRESH, () => ({ status: 500, body: { error: 'reader <unavailable>' } }));
  reread().focus();
  await page.click(reread());
  await settle();
  assert.match(picker(page).textContent, /목록을 다시 읽지 못했습니다: reader <unavailable>/, 'every open list says so');
  assert.ok(focused(page) === reread());
});

test('a model update keeps the focus on the same control of an open picker', async () => {
  const conductor = { roles: [{ ai: 'codex' as const, model: 'gpt-6.3-astra', effort: 'low' }] };
  const defs = { defs: [mine({ conductor })] };
  const page = await openEditor({ language: 'en', defs, meta: { models: astra('low', 'high') } });
  await choose(page, 'implement');
  await page.click('#conductorChange');
  const NAME = 'conductor.roles';
  await open(page, NAME);
  await open(page);
  const update = async (efforts: string[], more: object = {}) => {
    page.serve({ meta: { models: astra(...efforts) }, defs: { ...defs, ...more } });
    await page.pushConfig();
  };
  const landed = (before: any, now: any, what: string) => assert.ok(now && now !== before && focused(page) === now, what);
  const button = (kind: string) => picker(page, NAME).querySelector(`[data-role-${kind}]`);
  const focus = (control: any) => { control.focus(); return control; };

  let before = focus(add(page, 'high', NAME));
  await update(['low', 'medium', 'high']);
  landed(before, add(page, 'high', NAME), 'effort button');
  before = focus(button('remove'));
  await update(['low', 'high']);
  landed(before, button('remove'), 'chip remove');
  before = focus(button('open'));
  await update(['low', 'medium', 'high']);
  landed(before, button('open'), 'the button that opened it');
  before = focus(add(page, 'high', NAME));
  await update(['low', 'medium']);
  landed(before, button('open'), 'a model that is gone');
  await update(['low', 'high']);
  before = focus(add(page, 'high'));
  await update(['low', 'high'], { allowFullAccess: false });
  assert.equal(add(page, 'high').disabled, true);
  landed(before, picker(page).querySelector('[data-role-open]'), 'a disabled button');
});

test('accepted settings redraw only changed role pickers and the full access line', async () => {
  const old = { codex: book({ old: ['high'] }) };
  const page = await openEditor({ language: 'ko', meta: { models: old, disabledAis: ['gemini'] } });
  await choose(page, 'implement');
  await page.click('#conductorChange');
  await open(page, 'conductor.roles');
  await open(page);
  const access = () => form(page, '[data-access]');
  const pickers = [picker(page, 'conductor.roles'), picker(page)];
  assert.equal(access().textContent, '켜짐');
  const box = field(page, 'label');
  page.type(box, '고치는 중');
  const rows = [...page.$('#stepRows').children];

  const now = { meta: { models: { ...old, gemini: book({ new: ['low'] }) }, disabledAis: ['codex'], geminiWrite: true }, defs: { allowFullAccess: false } };
  page.serve(now);
  await page.pushConfig();
  assert.ok(field(page, 'label') === box && focused(page) === box && box.value === '고치는 중');
  assert.ok(rows.every((row, i) => row === page.$('#stepRows').children[i]));
  for (const el of pickers) {
    assert.match(el.textContent, /The new/);
    assert.doesNotMatch(el.textContent, /The old/);
  }
  assert.equal(access().textContent, '꺼짐');
  assert.deepEqual(['conductor.roles', 'roles'].map((name) => adds(page, name)[0].disabled), [false, true]);

  const choices = ['conductor.roles', 'roles'].map((name) => adds(page, name)[0]);
  await page.pushConfig();
  assert.ok(picker(page, 'conductor.roles') === pickers[0] && picker(page) === pickers[1]);
  assert.ok(choices.every((el, i) => el === adds(page, ['conductor.roles', 'roles'][i])[0]));
});

test('full access that could not be read is unknown', async () => {
  const page = await openEditor({ language: 'en', defs: { allowFullAccess: undefined } });
  await choose(page, 'implement');
  assert.equal(form(page, '[data-access]').textContent, 'Unknown');
});

test('an open list closes with another step, and stays for a change from outside', async () => {
  const page = await openEditor({ language: 'en', meta: { models: astra('high') } });
  await page.click('#conductorChange');
  await open(page, 'conductor.roles');
  await open(page);
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: 'Other' })] } });
  await page.pushConfig();
  assert.deepEqual([page.text('#editTitle'), adds(page).length], ['Other', 1]);
  await choose(page, 'plan');
  assert.deepEqual([adds(page).length, adds(page, 'conductor.roles').length], [0, 1]);
});

test('names, models and instructions are escaped', async () => {
  const evil = '<img src=x onerror=alert(1)>"\'';
  const roles = [{ ai: 'claude', model: evil, effort: evil }];
  const def = flowOf(['write', { label: evil, roles }], ['review', { label: evil, roles, instruction: `</textarea>${evil}` }]);
  const page = await openEditor({ language: 'en', defs: { defs: [{ ...def, conductor: { roles } }] }, meta: { combos: { claude: [{ model: evil, effort: evil }], codex: [], gemini: [] } } });
  await choose(page, 'review');
  await change(page, '[data-field="reworkTo"]', 'write');
  await page.click('#conductorChange');
  await open(page);
  await open(page, 'conductor.roles');
  assert.equal(page.$('#stepForm img, #conductor img'), null);
  assert.deepEqual([page.text('#stepTitle'), field(page, 'label').value, field(page, 'instruction').value], [evil, evil, `</textarea>${evil}`]);
  assert.deepEqual(options(page, 'reworkTo')[1], ['write', `Go back to ${evil}`]);
  assert.equal(JSON.parse(adds(page)[0].dataset.roleAdd).model, evil);
});
