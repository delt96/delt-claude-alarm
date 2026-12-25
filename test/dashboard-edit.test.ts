import { test } from 'node:test';
import assert from 'node:assert/strict';
import { session } from './helpers/dashboard.js';
import {
  builtIn, flowDefs, flowMeta, mine, openChanged, openEditor, openLane, rename, settle, tab, tabs, type EditorPage,
} from './helpers/editor.js';
// @ts-expect-error plain browser module without types
import { changeEdit, changeNode, hasUnsaved, syncEdit } from '../src/dashboard/js/edit.js';
// @ts-expect-error plain browser module without types
import { refreshModels } from '../src/dashboard/js/routine-meta.js';
// @ts-expect-error plain browser module without types
import { refresh } from '../src/dashboard/js/render.js';

const DEFS = '/api/flows/definitions';
const META = '/api/flows/meta';
const SAVE = 'POST ' + DEFS + '/mine';
const DELETE = SAVE + '/delete';
const CHANGED_ELSEWHERE = /다른 곳에서 바뀌었습니다\. 확인한 뒤 다시 삭제하세요/;
const TURNED_OFF = '작업 루틴이 꺼졌습니다';

const info = (...features: string[]) => ({ type: 'hub_info', features });
const notes = (page: EditorPage) => page.text('#editNotes');
const isShown = (page: EditorPage, selector: string) => !page.$(selector).hidden;
const labelOf = (page: EditorPage, id: string) => page.state.editor.edit.nodes.find((n: any) => n.id === id).label;
const label = (id: string, text: string) => changeNode(id, (node: object) => ({ ...node, label: text }));
const relabeled = (name: string, text: string) => mine({ name, nodes: mine().nodes.map((n) => (n.id === 'implement' ? { ...n, label: text } : n)) });
const focusWindow = async (page: EditorPage) => { page.window.dispatchEvent(new page.window.Event('focus')); await settle(); };
const afterTimers = () => new Promise((done) => setTimeout(done, 5));

/** Presses with the mouse: the focus moves to the button before the click */
async function press(page: EditorPage, selector: string) {
  const button = page.$(selector);
  button.dispatchEvent(new page.window.Event('pointerdown', { bubbles: true }));
  button.focus();
  await afterTimers();
  await page.click(button);
}

test('every way out asks once about an unsaved edit', async () => {
  const page = await openEditor({ language: 'ko', sessions: [session({ id: 's1' }), session({ id: 's2' })] });
  await rename(page, '고친 이름');
  assert.equal(page.$('#editDirty').hidden, false);
  for (const way of ['#routinesView [data-close]', '#settingsButton', '#newButton', '[data-id="s2"]']) {
    page.answer(false);
    await page.click(way);
    assert.deepEqual([page.state.view, page.confirms.length], ['routines', 1], way);
    page.confirms.length = 0;
  }
  page.answer(true);
  await page.click('[data-id="s2"]');
  assert.deepEqual([page.state.view, page.state.selectedSession], ['chat', 's2']);
  await page.click('#routinesButton');
  assert.equal(page.text('#editTitle'), '내 흐름', 'the edit was dropped');
});

test('a change made while saving stays unsaved, and leaving waits for the answer', async () => {
  const page = await openEditor({ language: 'en' });
  await rename(page, 'First');
  const release = page.hold(SAVE);
  await page.click('#editSave');
  assert.equal(page.text('#editMsg'), 'Saving…');
  await rename(page, 'Second');
  page.answer(undefined); // the alert
  await page.click('#settingsButton');
  assert.equal(page.state.view, 'routines');
  assert.deepEqual(page.confirms, ['Still saving or reading. Try again when it is done']);
  await release(200, { id: 'mine', hash: 'h2', warnings: {} });
  assert.equal(page.text('#editMsg'), 'Saved "First". What you changed since is not saved yet');
  assert.equal(page.$('#editDirty').hidden, false);
  assert.equal(page.text('#editTitle'), 'Second');

  page.serve({ defs: { hash: 'h2', defs: [mine({ name: 'First' })] } });
  await page.click('#editSave');
  const [, next] = page.posted('/mine') as any[];
  assert.deepEqual([next.baseHash, next.name], ['h2', 'Second']);
});

test('the own routines come first, and what may be done depends on the routine', async () => {
  const page = await openEditor({ language: 'ko' });
  assert.deepEqual(tabs(page), ['내 흐름', 'SDD']);
  assert.equal(page.text('#editTabs [data-routine="sdd"] small'), '기본');
  const shown = () => ['#editRename', '#editCopy', '#editDelete'].filter((id) => isShown(page, id));
  assert.deepEqual(shown(), ['#editRename', '#editCopy', '#editDelete']);
  assert.deepEqual([page.$('#editSave').disabled, page.$('#editRevert').disabled, isShown(page, '#editDirty')], [false, true, false]);
  await page.click(tab(page, 'sdd'));
  assert.deepEqual(['mine', 'sdd'].map((id) => tab(page, id).getAttribute('aria-pressed')), ['false', 'true']);
  assert.equal(page.text('#editTitle'), 'SDD');
  assert.deepEqual(shown(), ['#editCopy']);
  await page.click('#editNew');
  assert.deepEqual(shown(), ['#editRename']);
  assert.deepEqual(tabs(page), ['새 작업 루틴', '내 흐름', 'SDD']);
});

test('a built-in routine is shown with its name in the language of the page, and copied under it', async () => {
  const preset = { ...builtIn(), id: 'design-then-implement', name: 'Design then implement' };
  const page = await openEditor({ language: 'ko', defs: { defs: [], presets: [preset] } });
  assert.equal(page.text('#editTitle'), '설계 후 바로 구현', 'without an own one the first built-in opens');
  await page.receive({ type: 'language', setting: 'en' });
  assert.deepEqual([page.text('#editTitle'), ...tabs(page)], ['Design, then implement', 'Design, then implement']);
  assert.equal(page.text('#editTabs small'), 'built-in');
  await page.click('#editCopy');
  assert.equal(page.text('#editTitle'), 'Copy of Design, then implement');
});

test('coming back shows the routine that was open', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click(tab(page, 'sdd'));
  changeEdit({}, 'implement');
  await page.click('#settingsButton');
  await page.click('#routinesButton');
  assert.deepEqual([page.text('#editTitle'), page.state.editor.node], ['SDD', 'implement']);
  assert.equal(page.reads(DEFS), 2, 'and reads the routines again');
});

test('a name that cannot be saved says why and keeps Save off', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('#editRename');
  assert.equal(page.document.activeElement, page.$('#editName'));
  for (const [name, why] of [['  ', '이름을 적으세요'], ['sdd', '같은 이름의 작업 루틴이 있습니다']]) {
    page.type('#editName', name);
    assert.deepEqual([page.text('#editWhy'), page.$('#editSave').title, page.$('#editSave').disabled], [why, why, true]);
    await page.key('Enter');
    assert.equal(isShown(page, '#editName'), true, 'Enter does not take it');
  }
  await page.key('Escape');
  assert.deepEqual([isShown(page, '#editName'), page.text('#editTitle'), page.text('#editWhy'), hasUnsaved()], [false, '내 흐름', '', false]);
  assert.equal(page.document.activeElement, page.$('#editRename'));
});

test('Enter that ends a composed syllable leaves the name box open', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('#editRename');
  page.type('#editName', '한');
  await page.key('Enter', { isComposing: true });
  assert.equal(isShown(page, '#editName'), true);
});

test('saving a built-in flow asks for a name and leaves the original', async () => {
  const page = await openEditor({ language: 'ko' });
  page.reply('POST ' + DEFS, () => ({ status: 201, body: { id: 'copy', hash: 'h2', warnings: {} } }));
  await page.click(tab(page, 'sdd'));
  label('chat', '편집');
  page.answer(' SDD ', null);
  await page.click('#editSave');
  assert.deepEqual(page.defaults, ['SDD 사본', ' SDD ']);
  assert.match(page.prompts[0], /기본 작업 루틴은 바꿀 수 없어/);
  assert.match(page.prompts[1], /같은 이름의 작업 루틴이 있습니다/);
  assert.deepEqual(page.posted(''), []);
  assert.equal(hasUnsaved(), true);

  page.serve({ defs: { hash: 'h2', defs: [mine(), { ...builtIn(), id: 'copy', name: 'SDD 사본' }] } });
  page.answer('SDD 사본');
  await page.click('#editSave');
  const [body] = page.posted('') as any[];
  assert.ok(!('id' in body));
  assert.deepEqual([body.name, body.nodes[0].label, body.baseHash], ['SDD 사본', '편집', 'h1']);
  assert.equal(isShown(page, '#editRename'), true, 'the saved copy becomes an own routine');
  await page.click(tab(page, 'sdd'));
  assert.equal(labelOf(page, 'chat'), builtIn().nodes[0].label);
});

test('nothing is called saved while something is not', async () => {
  const page = await openChanged({ language: 'en' });
  const warnings = { implement: [{ code: 'combo_not_allowed', nodeId: 'implement', message: 'm' }] };
  page.reply(SAVE, () => ({ body: { id: 'mine', hash: 'h2', warnings } }));
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: 'Changed' })] } });
  const told = () => [page.text('#editMsg'), page.$('#editDirty').hidden];
  await page.click('#editSave');
  const saved = ['Saved "Changed" — 1 warning to look at', true];
  assert.deepEqual(told(), saved);
  await rename(page, 'Second');
  assert.deepEqual(told(), ['', false]);
  await rename(page, 'Changed');
  assert.deepEqual(told(), saved, 'the change was undone');
  await openLane(page, 0, 'Design');
  assert.deepEqual(told(), ['', false], 'an open name of a phase');

  page.reply(SAVE, () => ({ status: 500, body: { error: 'disk full' } }));
  await page.click('#editSave');
  assert.match(told()[0] as string, /disk full/);
  await rename(page, 'Third');
  assert.match(told()[0] as string, /disk full/, 'why it was not saved stays');
});

test('after a save the same step stays selected', async () => {
  const page = await openChanged({ language: 'ko' });
  changeEdit({}, 'implement');
  page.reply(SAVE, () => ({ body: { id: 'mine', hash: 'h2', warnings: {} } }));
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: 'Changed' })] } });
  await page.click('#editSave');
  assert.equal(page.state.editor.node, 'implement');
  assert.equal(hasUnsaved(), false);
  assert.equal(page.text('#editMsg'), '"Changed" 저장함');
  assert.equal(page.$('#editDirty').hidden, true);
});

test('a save with warnings says how many there are, and lists them', async () => {
  const page = await openChanged({ language: 'en' });
  const warnings = { implement: [{ code: 'combo_not_allowed', nodeId: 'implement', message: 'm' }] };
  page.reply(SAVE, () => ({ body: { id: 'mine', hash: 'h2', warnings } }));
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: 'Changed' })] } });
  await page.click('#editSave');
  assert.equal(page.text('#editMsg'), 'Saved "Changed" — 1 warning to look at');
  assert.deepEqual([page.$('#editErrors').hidden, page.text('#editWarnings h3')], [true, 'Warnings 1']);
});

test('a refused save lists its problems, and one of a step chooses it', async () => {
  const page = await openChanged({ language: 'en' });
  const errors = [{ code: 'missing_field', nodeId: 'implement', message: 'x' }, { code: 'no_end', message: 'y' }, { code: 'orphan', nodeId: 'gone', message: 'z' }];
  page.reply(SAVE, () => ({ status: 400, body: { error: '정의가 올바르지 않음', errors } }));
  await page.click('#editSave');
  assert.equal(page.text('#editMsg'), 'Not saved: 3 problems to fix');
  assert.deepEqual([...page.$('#editErrors ul').children].map((row: any) => row.querySelector('b').textContent), ['Implement', 'The whole routine', 'gone (removed step)']);
  const buttons = page.document.querySelectorAll('#editIssues button');
  assert.equal(buttons.length, 1, 'only a step that is there can be chosen');
  assert.equal(page.state.editor.node, 'chat');
  await page.click(buttons[0]);
  assert.equal(page.state.editor.node, 'implement');
});

test('an open page takes a file changed elsewhere, unless its edit changed', async () => {
  const page = await openEditor({ language: 'ko' });
  changeEdit({}, 'implement');
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: '다른 이름' })] } });
  await page.pushConfig();
  assert.deepEqual([page.text('#editTitle'), page.state.editor.node], ['다른 이름', 'implement']);
  await rename(page, '고친 이름');
  page.serve({ defs: { hash: 'h3', defs: [], presets: [] } });
  await page.pushConfig();
  assert.equal(page.text('#editTitle'), '고친 이름');
  assert.equal(hasUnsaved(), true);
  await page.click('#editSave');
  assert.equal((page.posted('/mine') as any[])[0].baseHash, 'h2');

  const clean = await openEditor({ language: 'ko' });
  clean.serve({ defs: { hash: 'h2', defs: [] } });
  await clean.pushConfig();
  assert.equal(tab(clean, 'mine'), null);
  assert.equal(notes(clean), '"내 흐름" 작업 루틴이 파일에서 없어졌습니다');
  assert.equal(isShown(clean, '#editEmpty'), true);
});

test('a new flow starts with chat, implement and report', async () => {
  const page = await openEditor({
    language: 'ko', defs: { defs: [mine({ name: '새 작업 루틴' })] },
    meta: { disabledAis: ['claude'], combos: { claude: [{ model: 'c' }], codex: [{ model: 'g' }], gemini: [] } },
  });
  await page.click('#editNew');
  assert.equal(page.text('#editTitle'), '새 작업 루틴 2');
  assert.equal(hasUnsaved(), true);
  page.answer(false);
  await page.click(tab(page, 'mine'));
  assert.match(page.confirms[0], /버리고 나갈까요/);
  assert.equal(hasUnsaved(), true);
  await page.click('#editSave');
  const [body] = page.posted('') as any[];
  assert.equal(body.name, '새 작업 루틴 2');
  assert.deepEqual(body.nodes.map((n: any) => [n.kind, n.label, n.roles?.[0]?.ai]), [
    ['chat', '대화', 'codex'], ['implement', '구현', 'codex'], ['report', '보고', undefined],
  ]);
  assert.deepEqual(body.edges, [{ from: 'chat', to: 'implement', kind: 'next' }, { from: 'implement', to: 'report', kind: 'next' }]);
});

test('a new routine waits until it is known which AIs are on, or that this cannot be read', async () => {
  for (const [status, body, ai] of [[200, flowMeta({ disabledAis: ['claude'] }), 'codex'], [500, { error: 'no' }, 'claude']] as const) {
    let answer!: (value: object) => void;
    const meta: any = new Promise((done) => { answer = done; });
    const page = await openEditor({ replies: { ['GET ' + META]: () => meta } });
    assert.equal(page.text('#editTitle'), '내 흐름');
    assert.equal(page.$('#editNew').disabled, true);
    answer({ status, body });
    await settle();
    assert.equal(page.$('#editNew').disabled, false);
    await page.click('#editNew');
    assert.equal(page.state.editor.edit.nodes[0].roles[0].ai, ai);
  }
});

test('revert and leaving discard edits, including a copied draft', async () => {
  const page = await openChanged({ language: 'ko', sessions: [session()] });
  page.answer(true);
  await page.click('#editRevert');
  assert.deepEqual([page.confirms.pop(), page.text('#editTitle'), hasUnsaved()], ['고친 내용을 버리고 되돌릴까요?', '내 흐름', false]);
  await page.click('#editCopy');
  assert.deepEqual([page.text('#editTitle'), hasUnsaved()], ['내 흐름 사본', true]);
  page.answer(true);
  await page.click('#editRevert');
  assert.deepEqual(tabs(page), ['내 흐름', 'SDD']);
  assert.equal(isShown(page, '#editBar'), false);

  await page.click('#editNew');
  page.answer(true);
  await page.click('[data-id="s1"]');
  assert.equal(page.state.view, 'chat');
  await page.click('#routinesButton');
  assert.deepEqual([page.text('#editTitle'), hasUnsaved()], ['내 흐름', false], 'a dropped draft gives way to the first routine');
});

test('the button of a routine that is nowhere to open again asks nothing', async () => {
  const draft = await openEditor({ language: 'en' });
  await draft.click('#editNew');
  await draft.click('#editTabs [aria-pressed="true"]');
  assert.deepEqual([draft.confirms, draft.text('#editTitle'), hasUnsaved()], [[], 'New routine', true]);
  draft.hold('POST ' + DEFS);
  await draft.click('#editSave');
  await draft.click('#editTabs [aria-pressed="true"]');
  assert.deepEqual(draft.confirms, [], 'nor does it tell of the save that is out');

  const gone = await openChanged({ language: 'en' });
  gone.serve({ defs: { hash: 'h2', defs: [] } });
  await gone.pushConfig();
  await gone.click('#editTabs [aria-pressed="true"]');
  assert.deepEqual([gone.confirms, gone.text('#editTitle'), hasUnsaved()], [[], 'Changed', true]);
});

test('a delete refused as changed reloads and says so', async () => {
  for (const action of ['delete', 'cancel', 'gone', 'clean']) {
    const page = await openEditor({ language: 'ko' });
    if (action === 'clean') changeEdit({}, 'implement');
    else await rename(page, '고친 이름');
    page.reply(DELETE, () => ({ status: 409, body: { error: 'conflict' } }));
    page.serve({ defs: { hash: 'h2', defs: action === 'gone' ? [] : [relabeled('새로 읽은 이름', '새로 읽은 구현')] } });
    page.answer(true);
    await page.click('#editDelete');
    assert.deepEqual(page.posted('/mine/delete'), [{ baseHash: 'h1' }]);
    if (action === 'gone') {
      assert.match(notes(page), /이미 삭제되었습니다/);
      assert.equal(tab(page, 'mine'), null);
      continue;
    }
    assert.match(notes(page), CHANGED_ELSEWHERE);
    page.reply(DELETE, () => ({ body: { hash: 'h9' } }));
    if (action === 'clean') {
      const shown = () => [page.text('#editTitle'), labelOf(page, 'implement'), page.state.editor.node, hasUnsaved()];
      assert.deepEqual(shown(), ['새로 읽은 이름', '새로 읽은 구현', 'implement', false]);
      page.serve({ defs: { hash: 'h3', defs: [relabeled('다시 바뀐 이름', '다시 바뀐 구현')] } });
      await page.pushConfig();
      assert.deepEqual(shown(), ['다시 바뀐 이름', '다시 바뀐 구현', 'implement', false]);
      page.answer(true);
      page.serve({ defs: { hash: 'h9', defs: [] } });
      await page.click('#editDelete');
      assert.match(page.confirms[1], /다시 바뀐 이름[^]*다른 곳에서 바뀐 내용까지 함께 지웁니다/);
      assert.deepEqual(page.posted('/mine/delete')[1], { baseHash: 'h3' });
      assert.equal(tab(page, 'mine'), null);
      continue;
    }
    page.answer(action === 'delete');
    if (action === 'delete') page.serve({ defs: { hash: 'h9', defs: [] } });
    await page.click('#editDelete');
    assert.match(page.confirms[1], /새로 읽은 이름[^]*다른 곳에서 바뀐 내용까지 함께 지웁니다/);
    if (action === 'delete') {
      assert.deepEqual(page.posted('/mine/delete')[1], { baseHash: 'h2' });
      assert.equal(tab(page, 'mine'), null);
      assert.equal(notes(page), '"새로 읽은 이름" 삭제함');
      continue;
    }
    assert.equal(page.posted('/mine/delete').length, 1);
    page.reply(SAVE, () => ({ status: 409, body: { error: 'conflict' } }));
    await page.click('#editSave');
    const [body] = page.posted('/mine') as any[];
    assert.deepEqual([body.name, body.baseHash], ['고친 이름', 'h1']);
    assert.equal(page.text('#editMsg'), '다른 곳에서 파일이 바뀌어 저장하지 못했습니다');
    assert.equal(hasUnsaved(), true);
    page.answer(true);
    await page.click('#editReload');
    assert.equal(page.confirms[2], '고친 내용을 버리고 파일에서 다시 불러올까요?');
    assert.deepEqual([page.text('#editTitle'), hasUnsaved(), isShown(page, '#editReload')], ['새로 읽은 이름', false, false]);
  }
});

test('a delete conflict with the same hash shows the hub reason without offering to delete external changes', async () => {
  const page = await openEditor({ language: 'ko' });
  const error = '파일이 사용 중 — 잠시 뒤 다시 시도';
  page.reply(DELETE, () => ({ status: 409, body: { error } }));
  page.answer(true, true);
  await page.click('#editDelete');
  assert.equal(notes(page), '삭제하지 못했습니다: ' + error);
  await page.click('#editDelete');
  assert.equal(page.confirms[1], page.confirms[0]);
  assert.match(page.confirms[1], /이미 도는 실행은 영향을 받지 않습니다/);
  const [first, second] = page.posted('/mine/delete');
  assert.deepEqual(second, first);
});

test('a save that the hub could not write says why instead of blaming a change elsewhere', async () => {
  const page = await openChanged({ language: 'en' });
  page.reply(SAVE, () => ({ status: 409, body: { error: '파일이 사용 중' } }));
  await page.click('#editSave');
  await settle();
  assert.equal(page.text('#editMsg'), 'Could not save: 파일이 사용 중');
  assert.equal(isShown(page, '#editReload'), true);
  page.reply(SAVE, () => { throw new Error('offline'); });
  await page.click('#editSave');
  assert.equal(page.text('#editMsg'), 'Could not save: Could not reach the hub');
  assert.equal(hasUnsaved(), true);
});

test('a refused save blames the hub only after a read that shows the same file', async () => {
  const elsewhere = 'Not saved: the file was changed elsewhere';
  const refuse = () => ({ status: 409, body: { error: 'conflict' } });
  const replaced = await openChanged({ language: 'en' });
  replaced.reply(SAVE, refuse);
  const old = replaced.hold('GET ' + DEFS);
  await replaced.click('#editSave');
  const newest = replaced.hold('GET ' + DEFS);
  await replaced.receive({ type: 'flow_config' });
  await old(200, flowDefs());
  assert.equal(replaced.text('#editMsg'), elsewhere, 'the read that was replaced tells nothing');
  await newest(200, flowDefs({ hash: 'h2' }));
  assert.equal(replaced.text('#editMsg'), elsewhere);

  const failed = await openChanged({ language: 'en' });
  failed.reply(SAVE, refuse);
  failed.reply('GET ' + DEFS, () => ({ status: 500, body: { error: 'no' } }));
  await failed.click('#editSave');
  await settle();
  assert.equal(failed.text('#editMsg'), elsewhere);
  assert.equal(isShown(failed, '#editReload'), true);
});

test('an old read that ends after a save changes nothing', async () => {
  for (const [draft, changeWhileSaving] of [[false, false], [false, true], [true, false], [true, true]]) {
    const page = await openEditor({ language: 'ko' });
    if (draft) await page.click('#editNew');
    else await rename(page, '고친 이름');
    changeEdit({}, 'implement');
    const old = page.hold('GET ' + DEFS);
    await page.receive({ type: 'flow_config' });
    const id = draft ? 'created' : 'mine';
    const release = page.hold(draft ? 'POST ' + DEFS : SAVE);
    await page.click('#editSave');
    if (changeWhileSaving) label('implement', '저장하는 동안 변경');
    const [sent] = page.posted(draft ? '' : '/mine') as any[];
    page.serve({ defs: { hash: 'h2', defs: [{ ...builtIn(), ...sent, id }] } });
    await release(200, { id, hash: 'h2', warnings: {} });
    await old(200, flowDefs({ hash: 'old', defs: [] }));
    assert.ok(tab(page, id), id + ' is still there');
    assert.deepEqual([page.state.editor.node, hasUnsaved()], ['implement', changeWhileSaving]);
    const shown = labelOf(page, 'implement');
    await page.click('#editSave');
    const next = page.posted('/' + id).at(-1) as any;
    assert.deepEqual([next.baseHash, next.name], ['h2', sent.name]);
    assert.equal(next.nodes.find((n: any) => n.id === 'implement').label, shown);
  }
});

test('a definition read waits for a save, and a stale read cannot undo a delete', async () => {
  const page = await openEditor({ language: 'ko' });
  const { edit } = page.state.editor;
  const release = page.hold(SAVE);
  await page.click('#editSave');
  page.serve({ defs: { hash: 'elsewhere', defs: [mine({ name: '다른 이름' })] } });
  await page.pushConfig();
  assert.ok(page.state.editor.edit === edit, 'not while it is being saved');
  await release(409, { error: 'conflict' });
  assert.equal(page.text('#editTitle'), '다른 이름');

  const stale = page.hold('GET ' + DEFS);
  await page.receive({ type: 'flow_config' });
  page.reply(DELETE, () => ({ body: { hash: 'h3' } }));
  page.serve({ defs: { hash: 'h3', defs: [] } });
  page.answer(true);
  await page.click('#editDelete');
  assert.deepEqual(page.posted('/mine/delete'), [{ baseHash: 'elsewhere' }]);
  await stale(200, flowDefs());
  assert.equal(tab(page, 'mine'), null);
});

test('delete refuses an outside change that was hidden by field focus when pressed', async () => {
  const page = await openEditor({ language: 'ko' });
  page.$('#stepForm [data-field="label"]').focus();
  page.serve({ defs: { hash: 'h2', defs: [relabeled('새 이름', '새 구현')] } });
  await focusWindow(page);
  assert.equal(page.text('#editTitle'), '내 흐름', 'not under the cursor');
  await press(page, '#editDelete');
  assert.deepEqual([page.confirms, page.posted('/mine/delete')], [[], []]);
  assert.match(notes(page), CHANGED_ELSEWHERE);
  assert.deepEqual([page.text('#editTitle'), labelOf(page, 'implement')], ['새 이름', '새 구현']);
  page.answer(true);
  await press(page, '#editDelete');
  assert.match(page.confirms[0], /새 이름[^]*다른 곳에서 바뀐 내용까지 함께 지웁니다/);
  assert.deepEqual(page.posted('/mine/delete'), [{ baseHash: 'h2' }]);

  const clean = await openEditor({ language: 'ko' });
  clean.serve({ defs: { hash: 'h2', defs: [relabeled('새 이름', '새 구현')] } });
  await focusWindow(clean);
  clean.answer(true);
  await press(clean, '#editDelete');
  assert.equal(clean.confirms[0], '"새 이름" 작업 루틴을 삭제할까요? 이미 도는 실행은 영향을 받지 않습니다');
  assert.deepEqual(clean.posted('/mine/delete'), [{ baseHash: 'h2' }]);
});

test('a change from outside waits until the focus has left the field', async () => {
  const page = await openEditor({ language: 'ko' });
  page.$('#stepForm [data-field="label"]').focus();
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: '다른 이름' })] } });
  await page.pushConfig();
  assert.equal(page.text('#editTitle'), '내 흐름');
  page.$('#editNew').focus();
  await afterTimers();
  assert.equal(page.text('#editTitle'), '다른 이름');
});

test('coming back to the window reads the flows again, but only while they are open', async () => {
  const page = await openEditor({ language: 'ko' });
  const reads = () => [page.reads(DEFS), page.reads(META)];
  const turn = async (state: string) => {
    Object.defineProperty(page.document, 'visibilityState', { value: state, configurable: true });
    page.document.dispatchEvent(new page.window.Event('visibilitychange'));
    await settle();
  };
  await turn('hidden');
  assert.deepEqual(reads(), [1, 1]);
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: '새로 읽은 흐름' })] }, meta: { problems: ['다른 곳에서 생긴 문제'] } });
  await turn('visible');
  assert.deepEqual([page.text('#editTitle'), page.text('#editProblemList')], ['새로 읽은 흐름', '다른 곳에서 생긴 문제']);
  await focusWindow(page);
  assert.deepEqual(reads(), [3, 3]);
  await page.click('#settingsButton');
  await focusWindow(page);
  await turn('visible');
  await page.pushConfig();
  assert.deepEqual(reads(), [3, 3]);
});

test('an own flow with an id differing only by case from a built-in is editable and deletable', async () => {
  const own = mine({ id: 'SDD' });
  const page = await openEditor({ language: 'ko', defs: { defs: [own] } });
  await page.click(tab(page, 'SDD'));
  await rename(page, '고친 이름');
  page.reply(SAVE.replace('mine', 'SDD'), () => ({ body: { id: 'SDD', hash: 'h2', warnings: {} } }));
  page.serve({ defs: { hash: 'h2', defs: [{ ...own, name: '고친 이름' }] } });
  await page.click('#editSave');
  page.answer(true);
  await page.click('#editDelete');
  assert.deepEqual(page.posted('/SDD/delete'), [{ baseHash: 'h2' }]);
});

test('copying a changed flow moves every change to the copy and says so', async () => {
  const page = await openEditor({ language: 'ko' });
  await rename(page, '고친 이름');
  label('plan', '고친 단계');
  page.answer(false);
  await page.click('#editCopy');
  assert.match(page.confirms[0], /저장하지 않은 변경은 사본으로 옮기고, 원래 작업 루틴은 저장된 내용 그대로/);
  assert.doesNotMatch(page.confirms[0], /버리고/);
  assert.equal(page.text('#editTitle'), '고친 이름');

  page.answer(true, true);
  await page.click('#editCopy');
  assert.deepEqual(tabs(page), ['고친 이름 사본', '내 흐름', 'SDD']);
  assert.equal(labelOf(page, 'plan'), '고친 단계');
  await page.click('#editRevert');
  await page.click(tab(page, 'mine'));
  assert.deepEqual([hasUnsaved(), page.text('#editTitle'), labelOf(page, 'plan')], [false, '내 흐름', mine().nodes.find((n) => n.id === 'plan')!.label]);
});

test('a second delete closes an untouched name field', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('#editRename');
  page.reply(DELETE, () => ({ status: 409, body: { error: 'conflict' } }));
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: '새로 읽은 이름' })] } });
  page.answer(true, true);
  await page.click('#editDelete');
  assert.equal(isShown(page, '#editName'), true);
  await press(page, '#editDelete');
  assert.equal(isShown(page, '#editName'), false);
  assert.match(page.confirms[1], /새로 읽은 이름[^]*다른 곳에서 바뀐 내용까지 함께 지웁니다/);
  assert.deepEqual(page.posted('/mine/delete')[1], { baseHash: 'h2' });
});

test('a second delete waits while the cursor holds the changed content back', async () => {
  const page = await openEditor({ language: 'ko' });
  page.$('#stepForm [data-field="label"]').focus();
  page.reply(DELETE, () => ({ status: 409, body: { error: 'conflict' } }));
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: '새로 읽은 이름' })] } });
  page.answer(true);
  await page.click('#editDelete');
  await page.click('#editDelete');
  assert.equal(page.confirms.length, 1);
  assert.match(notes(page), /고치던 칸에 커서가 있어/);
  page.answer(true);
  await press(page, '#editDelete');
  assert.match(page.confirms[1], /새로 읽은 이름/);
});

test('flow_config reads the settings once, and the newest read wins', async () => {
  const page = await openEditor({ language: 'ko' });
  const count = () => [page.reads(DEFS), page.reads(META)];
  const older = [page.hold('GET ' + META), page.hold('GET ' + DEFS)];
  await page.receive({ type: 'flow_config' });
  assert.deepEqual(count(), [2, 2]);
  page.serve({ meta: { problems: ['새 문제'] }, defs: { hash: 'h2', defs: [mine({ name: '새 이름' })] } });
  await page.pushConfig();
  await older[0](200, flowMeta({ problems: ['옛 문제'] }));
  await older[1](200, flowDefs());
  assert.deepEqual([page.text('#editTitle'), page.text('#editProblemList')], ['새 이름', '새 문제']);
  assert.deepEqual(count(), [3, 3], 'a replaced read asks for nothing more');

  const failing = [page.hold('GET ' + META), page.hold('GET ' + DEFS)];
  await page.receive({ type: 'flow_config' });
  await page.pushConfig();
  for (const release of failing) await release(500, { error: 'late failure' });
  assert.equal(notes(page), '');
});

test('why the routines could not be read is told once, and each problem of the hub too', async () => {
  const lost = () => { throw new Error('offline'); };
  const page = await openEditor({ language: 'en', replies: { ['GET ' + META]: lost, ['GET ' + DEFS]: lost } });
  assert.equal(notes(page), 'The routines could not be read: Could not reach the hub');
  assert.deepEqual([isShown(page, '#editBar'), page.$('#editNew').disabled, isShown(page, '#editEmpty')], [false, true, false]);
  page.serve({ meta: { problems: ['a', 'b'] }, defs: { problems: ['b', 'c'] } });
  await focusWindow(page);
  assert.equal(notes(page), '');
  assert.deepEqual([...page.$('#editProblemList').children].map((row: any) => row.textContent), ['a', 'b', 'c']);
  assert.equal(page.text('#editTitle'), '내 흐름');
});

test('answers to requests sent before Flow went off are dropped after it is back', async () => {
  const page = await openChanged({ language: 'ko' });
  const late = [page.hold('GET ' + META), page.hold('GET ' + DEFS)];
  await page.receive({ type: 'flow_config' });
  await page.receive(info('codex'));
  assert.ok(notes(page).startsWith(TURNED_OFF), notes(page));
  const { edit } = page.state.editor;
  page.serve({ meta: { problems: ['지금 문제'] } });
  await page.receive(info('codex', 'flow'));
  await settle();
  for (const release of late) await release(404, { error: 'Not found' });
  assert.deepEqual([notes(page), page.text('#editProblemList')], ['', '지금 문제']);
  assert.ok(page.state.editor.edit === edit);
});

test('a tab that reconnects to a hub with Flow off shows no error and keeps the edit', async () => {
  for (const infoFirst of [true, false]) {
    const page = await openChanged({ language: 'ko' });
    const refused = () => ({ status: 404, body: { error: 'Not found' } });
    const late = infoFirst ? [page.hold('GET ' + META), page.hold('GET ' + DEFS)] : [];
    for (const url of [META, DEFS]) page.reply('GET ' + url, refused);
    await page.drop();
    await page.reconnect();
    await page.receive(info('codex'));
    for (const release of late) await release(404, { error: 'Not found' });
    assert.match(notes(page), /^작업 루틴이 꺼졌습니다\.[^]*저장하지 않은 변경은 이 화면에 남아 있습니다$/);
    assert.deepEqual([page.state.view, page.text('#editTitle'), hasUnsaved()], ['routines', 'Changed', true]);
    for (const id of ['#editSave', '#editCopy', '#editDelete', '#editNew']) assert.equal(page.$(id).disabled, true, id);

    const reads = page.reads(DEFS);
    await page.receive(info('codex'));
    await focusWindow(page);
    assert.equal(page.reads(DEFS), reads, 'nothing is asked of a hub with routines off');
    page.serve({ meta: {}, defs: {} });
    await page.receive(info('flow'));
    await settle();
    assert.equal(notes(page), '');
    assert.deepEqual([page.$('#editSave').disabled, hasUnsaved()], [false, true]);
  }
});

test('routines turned off without an unsaved edit lead back to the conversation', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.receive(info('codex'));
  assert.deepEqual([page.state.view, isShown(page, '#routinesButton')], ['chat', false]);
});

test('an edit that becomes clean while routines are off leads back to the conversation', async () => {
  const saved = await openChanged();
  const release = saved.hold(SAVE);
  await saved.click('#editSave');
  await saved.receive(info('codex'));
  assert.equal(saved.state.view, 'routines');
  await release(200, { id: 'mine', hash: 'h2', warnings: {} });
  assert.deepEqual([saved.state.view, isShown(saved, '#routinesButton')], ['chat', false]);

  const refused = await openChanged();
  const refuse = refused.hold(SAVE);
  await refused.click('#editSave');
  await refused.receive(info('codex'));
  await refuse(500, { error: 'no' });
  assert.deepEqual([refused.state.view, hasUnsaved()], ['routines', true]);

  const undone = await openChanged();
  await undone.receive(info('codex'));
  changeEdit({ name: '내 흐름' });
  assert.equal(undone.state.view, 'chat');

  const draft = await openEditor();
  await draft.click('#editNew');
  await draft.receive(info('codex'));
  draft.answer(true);
  await draft.click('#editRevert');
  assert.equal(draft.state.view, 'chat');

  const other = await openChanged();
  await other.receive(info('codex'));
  other.answer(true);
  await other.click(tab(other, 'sdd'));
  assert.equal(other.state.view, 'chat');
});

test('a name typed back while routines are off is left alone until its box is left', async () => {
  const page = await openEditor();
  await page.click('#editRename');
  page.type('#editName', 'Changed');
  await page.receive(info('codex'));
  page.type('#editName', '내 흐름');
  assert.equal(page.state.view, 'routines');
  await page.key('Enter');
  assert.equal(page.state.view, 'chat');
  assert.equal(page.document.activeElement.id, 'dock', 'on the page as a whole Enter and Esc would answer a request');

  const changed = await openEditor();
  await changed.click('#editRename');
  changed.type('#editName', 'Changed');
  await changed.receive(info('codex'));
  await changed.key('Enter');
  assert.equal(changed.state.view, 'routines');
  assert.ok(changed.document.activeElement === tab(changed, 'mine'), 'Rename is off');
});

test('a name box that is open when routines go off is closed when they come back', async () => {
  for (const [open, box] of [['#editRename', '#editName'], ['[data-lane="0"] .lane-name', '#laneName']]) {
    const page = await openEditor();
    const isBoxOpen = () => page.$(box)?.hidden === false;
    await page.click(open);
    assert.equal(isBoxOpen(), true, box);
    await page.receive(info('codex'));
    assert.equal(page.state.view, 'chat');
    await page.receive(info('flow', 'flow_cards'));
    page.serve({ defs: { hash: 'h2', defs: [relabeled('Elsewhere', 'Build')] } });
    await page.click('#routinesButton');
    await settle();
    assert.equal(isBoxOpen(), false, box);
    assert.deepEqual([page.text('#editTitle'), labelOf(page, 'implement')], ['Elsewhere', 'Build'], 'what changed meanwhile is taken');
  }
});

test('with Flow off an issue row still selects its node in an open edit', async () => {
  const page = await openChanged({ language: 'ko' });
  page.reply(SAVE, () => ({ status: 400, body: { error: '정의가 올바르지 않음', errors: [{ code: 'missing_field', nodeId: 'implement', message: 'x' }] } }));
  await page.click('#editSave');
  await page.receive(info('codex'));
  assert.equal(page.state.editor.node, 'chat');
  await page.click('#editIssues button');
  assert.equal(page.state.editor.node, 'implement');
});

test('the column on the right stays beside the routines', async () => {
  const note = { type: 'notification', sessionId: 's1', title: 'done', message: '', timestamp: 1 };
  for (const [width, seen] of [[1440, true], [1024, false]] as const) {
    const page = await openEditor({ width, sessions: [session()] });
    await page.receive(note);
    assert.equal(page.$('#notesCount').hidden, seen, 'a notification beside the routines counts as seen');
    assert.equal(page.$('#rail').hidden, false);
    assert.equal(page.$('#app').dataset.rail, 'closed');
  }
});

test('Enter that deletes a routine asks once it is let go', async () => {
  const page = await openEditor({ language: 'en' });
  page.reply(DELETE, () => ({ body: { hash: 'h2' } }));
  page.$('#editDelete').focus();
  await page.holdEnter();
  assert.deepEqual(page.confirms, []);
  page.answer(true);
  page.serve({ defs: { hash: 'h2', defs: [] } });
  await page.letGo('Enter');
  assert.deepEqual(page.confirms, ['Delete the routine "내 흐름"? Runs that have started are not affected']);
  assert.equal(notes(page), 'Deleted "내 흐름"');
});

test('every other question waits for Enter too', async () => {
  for (const [selector, prepare] of [
    ['#editRevert', undefined], ['#editCopy', undefined], ['#editNew', undefined], ['#editTabs [data-routine="sdd"]', undefined],
    ['#editSave', (page: EditorPage) => { page.answer(true); return page.click(tab(page, 'sdd')); }],
  ] as const) {
    const page = await openChanged({ language: 'en' });
    await prepare?.(page);
    const asked = () => page.confirms.length + page.prompts.length;
    const before = asked();
    page.$(selector).focus();
    await page.holdEnter();
    assert.equal(asked(), before, selector);
    page.answer(selector === '#editSave' ? null : false);
    await page.letGo('Enter');
    assert.equal(asked(), before + 1, selector);
  }
});

test('leaving while a save is out waits for Enter before it tells so', async () => {
  const page = await openEditor({ language: 'en' });
  page.hold(SAVE);
  await page.click('#editSave');
  page.$('#settingsButton').focus();
  await page.holdEnter();
  assert.deepEqual(page.confirms, []);
  page.answer(undefined);
  await page.letGo('Enter');
  assert.deepEqual([page.confirms.length, page.state.view], [1, 'routines']);
});

test('closing the window asks only with an unsaved edit', async () => {
  const page = await openEditor();
  const close = () => {
    const event = new page.window.Event('beforeunload', { cancelable: true });
    page.window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(close(), false);
  await rename(page, 'Changed');
  assert.equal(close(), true);
  await rename(page, '내 흐름');
  assert.equal(close(), false);
});

test('changing the language keeps the edit and an open name box', async () => {
  const page = await openEditor({ language: 'en' });
  await page.click('#editRename');
  const input = page.$('#editName');
  page.type(input, '쓰던 이');
  input.setSelectionRange(2, 2);
  assert.equal(page.text('#editSave'), 'Save');
  await page.receive({ type: 'language', setting: 'ko' });
  assert.deepEqual([page.$('#editName').hidden, input.value, input.selectionStart, page.text('#editSave')], [false, '쓰던 이', 2, '저장']);
  assert.ok(page.document.activeElement === input);
  assert.equal(page.text('#editDirty'), '저장 안 됨');
});

test('a message is put into words again when the language changes', async () => {
  const page = await openChanged({ language: 'en' });
  page.reply(SAVE, () => ({ status: 503, body: null }));
  await page.click('#editSave');
  assert.equal(page.text('#editMsg'), 'Could not save: Request failed (503)');
  await page.receive({ type: 'language', setting: 'ko' });
  assert.equal(page.text('#editMsg'), '저장하지 못했습니다: 요청이 실패했습니다(503)');
});

test('names and reasons are escaped', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const nodes = mine().nodes.map((n) => (n.id === 'implement' ? { ...n, label: evil } : n));
  const page = await openEditor({ language: 'en', defs: { defs: [mine({ id: 'a"b', name: evil, nodes })], problems: [evil] } });
  page.reply('POST ' + DEFS + '/a%22b', () => ({
    status: 400, body: { error: evil, errors: [{ code: 'other', nodeId: 'implement', message: evil }, { code: 'other', nodeId: evil, message: evil }] },
  }));
  await page.click('#editSave');
  page.reply('POST ' + DEFS + '/a%22b/delete', () => ({ status: 500, body: { error: evil } }));
  page.answer(true);
  await page.click('#editDelete');
  assert.equal(page.$('#routinesView img'), null);
  assert.equal(page.text('#editTitle'), evil);
  assert.equal(notes(page), 'Could not delete: ' + evil);
  assert.equal(page.$('#editErrors ul').children.length, 2);
  assert.equal(page.$('#editTabs button').dataset.routine, 'a"b');
});

test('an unchanged step draws nothing', async () => {
  const page = await openEditor();
  const { edit } = page.state.editor;
  const { nodes } = edit;
  changeNode('plan', (node: any) => ({ ...node, instruction: undefined }));
  changeNode('nobody', () => assert.fail('there is no such step'));
  assert.ok(edit.nodes === nodes);
  changeNode('plan', (node: any) => ({ ...node, instruction: 'x' }));
  assert.equal(hasUnsaved(), true);
});

test('an open name of a phase counts as unsaved once it differs, and holds a change from outside back', async () => {
  const page = await openEditor();
  page.state.editor.lane = { index: 0, text: '', error: '' };
  assert.equal(hasUnsaved(), false);
  page.serve({ defs: { hash: 'h2', defs: [mine({ name: 'Other' })] } });
  await page.pushConfig();
  assert.equal(page.text('#editTitle'), '내 흐름');
  page.state.editor.lane = { index: 0, text: 'Design', error: '' };
  refresh('editor');
  assert.equal(isShown(page, '#editDirty'), true);
  page.state.editor.lane = null;
  syncEdit();
  assert.equal(page.text('#editTitle'), 'Other');
});

test('refreshed models are not undone by an answer that was already on its way', async () => {
  const page = await openEditor({ meta: { models: { codex: 'old' } } });
  const release = page.hold('GET ' + META);
  await page.receive({ type: 'flow_config' });
  page.reply('POST /api/flows/models/refresh', () => ({ body: { models: { codex: 'new' } } }));
  assert.equal((await refreshModels()).error, undefined);
  await release(200, flowMeta({ models: { codex: 'old' } }));
  assert.deepEqual(page.state.routineMeta.value.models, { codex: 'new' });
  page.reply('POST /api/flows/models/refresh', () => ({ status: 500, body: { error: 'no' } }));
  assert.deepEqual((await refreshModels()).error, { text: 'no' });
  assert.deepEqual(page.state.routineMeta.value.models, { codex: 'new' });
});

test('an edit draws nothing for the updates of a run', async () => {
  const page = await openChanged({ greet: () => [{ type: 'flow_runs', runs: [], problems: [] }] });
  page.$('#editTitle').textContent = 'untouched';
  await page.receive({ type: 'flow_run', run: { id: 'r1' }, card: { id: 'r1', rev: 1, path: [], waits: [], title: 'x', createdAt: 1 } });
  assert.equal(page.text('#editTitle'), 'untouched');
});
