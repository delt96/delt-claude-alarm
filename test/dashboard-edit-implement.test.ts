import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareEntry } from '../src/flow/def-store.js';
import { validateDefinition } from '../src/flow/definition.js';
import { addStep, change, flowDefs, flowOf, mine, openEditor, openLane, rename, settle, step, type EditorPage } from './helpers/editor.js';

const AT = new Date(2026, 0, 2, 15, 4).getTime();

const form = (page: EditorPage, selector: string) => page.$('#stepForm ' + selector);
const all = (page: EditorPage, selector: string) => [...page.document.querySelectorAll('#stepForm ' + selector)] as any[];
const setup = (field: string) => `[data-implement-edit="${field}"]`;
const control = (page: EditorPage, field: string) => form(page, setup(field));
const set = (page: EditorPage, field: string, value: string | boolean) => change(page, setup(field), value);
const field = (page: EditorPage, name: string) => form(page, `[data-field="${name}"]`);
const setField = (page: EditorPage, name: string, value: string | boolean) => change(page, `[data-field="${name}"]`, value);
const showTab = (page: EditorPage, name: string) => page.click(form(page, `[data-implement-tab="${name}"]`));
const picker = (page: EditorPage, name: string): any => [...page.document.querySelectorAll('[data-role-field]')].find((el: any) => el.dataset.roleField === name);
const pickers = (page: EditorPage) => all(page, '[data-role-field]').map((el) => el.dataset.roleField);
const nodeNow = (page: EditorPage, id = page.state.editor.node) => page.state.editor.edit.nodes.find((n: any) => n.id === id);
const settingsNow = (page: EditorPage) => nodeNow(page).implement;
const focused = (page: EditorPage) => page.document.activeElement as any;
const afterTimers = async () => { await new Promise((done) => setTimeout(done, 5)); };
// The rows are drawn anew in a timer when the press takes the focus out of a field.
const press = async (page: EditorPage, field: string) => { await page.click(control(page, field)); await afterTimers(); };
const leave = async (page: EditorPage) => { focused(page).blur(); await afterTimers(); };
const options = (el: any) => [...el.options].map((option: any) => [option.value, option.textContent]);
const pointer = (page: EditorPage, target: any, type: string) => target.dispatchEvent(new page.window.PointerEvent(type, { bubbles: true, button: 0 }));

/** The routine with one implementation, chosen */
async function openImplement(implement?: object, options: Parameters<typeof openEditor>[0] = {}) {
  const def = flowOf(['write'], ['implement', implement && { implement }]);
  const page = await openEditor({ language: 'en', ...options, defs: { defs: [def], ...options.defs } });
  await page.click(step(page, 'implement'));
  return page;
}

const PC_MODELS = {
  claude: ['opus', 'sonnet', 'haiku'], codex: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-terra'], gemini: ['gemini-4-neon', 'gemini-3.8-helium'],
} as const;
const EFFORTS = ['medium', 'high', 'xhigh'];
const MODELS = Object.fromEntries(Object.entries(PC_MODELS).map(([ai, names]) => [ai, {
  list: names.map((name) => ({ name, options: EFFORTS.map((effort) => ({ model: ai === 'gemini' ? `${name}-${effort}` : name, effort })) })), readAt: AT,
}]));

function roleOf(text: string) {
  const [name, effort] = text.split(' ');
  for (const [ai, models] of Object.entries(PC_MODELS)) {
    const model = models.find((m) => m.endsWith(name.toLowerCase()));
    if (model) return { ai, model: ai === 'gemini' ? `${model}-${effort}` : model, effort };
  }
  return assert.fail(text);
}
const rolesOf = (text: string) => text.split(' → ').map(roleOf);

async function pickModels(page: EditorPage, name: string, text: string) {
  const box = () => picker(page, name);
  assert.ok(box(), name);
  while (box().querySelector('[data-role-remove]')) await page.click(box().querySelector('[data-role-remove]'));
  if (box().querySelector('[data-role-open]').getAttribute('aria-expanded') === 'false') await page.click(box().querySelector('[data-role-open]'));
  for (const role of rolesOf(text)) {
    const button = [...box().querySelectorAll('[data-role-add]:not([disabled])')]
      .find((el: any) => { const { ai, model, effort } = JSON.parse(el.dataset.roleAdd); return ai === role.ai && model === role.model && effort === role.effort; });
    assert.ok(button, `${name} ${JSON.stringify(role)}`);
    await page.click(button);
  }
}

test('a wrong list of tiers is explained and not taken', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('[data-step="implement"]');
  await page.click('#stepForm [data-implement-edit="tiers"]');
  const tiers = () => page.state.editor.edit.nodes.find((n: any) => n.id === 'implement').implement.tiers.order;
  assert.deepEqual(tiers(), ['하', '중', '상']);
  await change(page, '[data-implement-edit="tierOrder"]', '하, 상');
  assert.equal(page.text('#tierError'), '아래 규칙에서 쓰는 등급입니다: 중');
  assert.deepEqual(tiers(), ['하', '중', '상']);
  await change(page, '[data-implement-edit="tierOrder"]', '하, 중, 상, 최상');
  assert.deepEqual(tiers(), ['하', '중', '상', '최상']);
});

test('the names of the tiers stay as typed until they can be taken', async () => {
  const page = await openImplement();
  await set(page, 'tiers', true);
  const box = control(page, 'tierOrder');
  page.type(box, 'Low, High');
  assert.equal(page.text('#tierError'), 'A rule below uses this tier: Middle');
  assert.equal(box.getAttribute('aria-invalid'), 'true');
  await leave(page);
  assert.equal(control(page, 'tierOrder').value, 'Low, High', 'also once the focus is gone');
  await page.pushConfig();
  assert.equal(page.text('#tierError'), 'A rule below uses this tier: Middle');
  await set(page, 'rest', 'High');
  assert.deepEqual([settingsNow(page).tiers.order, page.text('#tierError'), control(page, 'tierOrder').getAttribute('aria-invalid')], [['Low', 'High'], '', 'false'],
    'taken once nothing uses the name any more');

  page.type(control(page, 'tierOrder'), 'Low, High, Top');
  assert.deepEqual(settingsNow(page).tiers.order, ['Low', 'High'], 'not while it is being typed');
  page.type(control(page, 'tierOrder'), 'Low, High,');
  assert.equal(page.text('#tierError'), 'Remove the empty tier');
  await page.click(step(page, 'write'));
  await page.click(step(page, 'implement'));
  assert.deepEqual([control(page, 'tierOrder').value, page.text('#tierError')], ['Low, High', ''], 'another step drops it');
});

test('a refused list of tiers goes with its tiers', async () => {
  const page = await openImplement();
  await set(page, 'tiers', true);
  const names = () => [control(page, 'tierOrder').value, page.text('#tierError')];
  const before = names();
  await set(page, 'tierOrder', 'Low, High');
  assert.equal(page.text('#tierError'), 'A rule below uses this tier: Middle');
  await setField(page, 'implement.mode', 'loop');
  await setField(page, 'implement.mode', 'sequential');
  await set(page, 'tiers', true);
  assert.deepEqual(names(), before);
});

test('a press that takes the focus from the names of the tiers finds its button', async () => {
  const page = await openImplement();
  await set(page, 'tiers', true);
  const box = control(page, 'tierOrder');
  page.type(box, 'Low, Middle, High, Top');
  const remove = control(page, 'ruleRemove.0');
  pointer(page, remove, 'pointerdown');
  box.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  box.blur();
  await afterTimers();
  assert.deepEqual(settingsNow(page).tiers.order, ['Low', 'Middle', 'High', 'Top']);
  assert.ok(control(page, 'ruleRemove.0') === remove, 'the rows wait for the press');
  pointer(page, remove, 'pointerup');
  await page.click(remove);
  await afterTimers();
  assert.equal(settingsNow(page).tiers.rules.length, 1);
  assert.ok(picker(page, 'implement.tiers.roles.Top'));
});

test('the tabs of an implementation', async () => {
  const page = await openImplement({ mode: 'sequential' });
  const tabs = () => all(page, '[role="tab"]').map((el) => [el.textContent, el.getAttribute('aria-selected'), el.tabIndex]);
  assert.deepEqual(tabs(), [['Models', 'true', 0], ['Review and fixes', 'false', -1], ['Help', 'false', -1]]);
  form(page, '[data-implement-tab="tiers"]').focus();
  await page.key('ArrowLeft');
  assert.deepEqual([focused(page).dataset.implementTab, page.text('#implementPanel h3')], ['help', 'Help before the implementation']);
  await page.key('ArrowRight');
  assert.equal(focused(page).dataset.implementTab, 'tiers');
  await page.key('ArrowRight');
  const panel = form(page, '[role="tabpanel"]');
  assert.deepEqual([focused(page).dataset.implementTab, panel.getAttribute('aria-labelledby'), focused(page).getAttribute('aria-controls')], ['review', focused(page).id, panel.id]);

  await setField(page, 'implement.mode', 'parallel');
  assert.equal(tabs()[1][1], 'true', 'the tab stays for the same step');
  await setField(page, 'implement.mode', 'loop');
  assert.deepEqual([tabs(), form(page, '[role="tabpanel"]')], [[], null]);
  await setField(page, 'implement.mode', 'sequential');
  page.serve({ defs: { hash: 'h2' } });
  await page.click(step(page, 'write'));
  await page.click(step(page, 'implement'));
  assert.equal(tabs()[0][1], 'true', 'another step begins with the first tab');
});

test('how the tasks run decides which settings there are', async () => {
  const page = await openImplement();
  assert.deepEqual(options(field(page, 'implement.mode')), [['parallel', 'In parallel (orchestration)'], ['sequential', 'One by one (SDD)'], ['loop', 'Loop until the goal is met']]);
  assert.equal(field(page, 'implement.mode').value, 'sequential');
  assert.equal(field(page, 'implement.maxParallel'), null);
  await setField(page, 'implement.mode', 'parallel');
  await setField(page, 'implement.maxParallel', '9');
  assert.deepEqual([field(page, 'implement.maxParallel').value, settingsNow(page)], ['5', { mode: 'parallel', maxParallel: 5 }]);
  assert.equal(options(field(page, 'onFail.mode')).length, 2, 'no skipping');
  await setField(page, 'implement.mode', 'sequential');
  assert.equal(settingsNow(page), undefined);
});

test('the rules are read as text, and their conditions are set in two lines', async () => {
  const page = await openImplement(undefined, { language: 'ko' });
  await press(page, 'tiers');
  const whens = () => all(page, '[data-when]').map((el) => el.getAttribute('aria-label'));
  assert.deepEqual(whens(), ['표시 어려움', '표시 단순']);
  assert.deepEqual([control(page, 'ruleTier.0').value, control(page, 'rest').value], ['상', '중']);
  await set(page, 'condition.tiers.0.0.0.kind', 'files');
  await press(page, 'condition.tiers.0.0.0.group');
  await set(page, 'condition.tiers.0.1.0.kind', 'deps');
  const box = control(page, 'condition.tiers.0.0.0.value');
  page.type(box, '7');
  assert.ok(control(page, 'condition.tiers.0.0.0.value') === box && focused(page) === box);
  assert.equal(whens()[0], '파일 수 ≥ 7 또는 의존하는 작업 수 ≥ 1');
  await set(page, 'condition.tiers.0.0.0.value', '5000');
  assert.equal(box.value, '999');
  await set(page, 'condition.tiers.0.0.0.op', 'lte');
  await set(page, 'condition.tiers.0.1.0.kind', 'mark');
  await set(page, 'condition.tiers.0.1.0.word', '화면');
  assert.equal(whens()[0], '파일 수 ≤ 999 또는 표시 화면');
  assert.equal(control(page, 'condition.tiers.0.1.0.op'), null);
  await press(page, 'condition.tiers.0.1.0.add');
  await press(page, 'condition.tiers.0.0.0.group');
  assert.equal(whens()[0], '파일 수 ≤ 999 또는 표시 화면 그리고 파일 수 ≥ 1 또는 파일 수 ≥ 1');
  await set(page, 'ruleTier.0', '하');
  assert.equal(settingsNow(page).tiers.rules[0].tier, '하');
});

test('the focus goes on from a button that is gone or has moved', async () => {
  const page = await openImplement();
  await press(page, 'tiers');
  const now = async (name: string) => {
    control(page, name).focus();
    await press(page, name);
    return focused(page).dataset.implementEdit;
  };
  assert.equal(await now('ruleAdd'), 'ruleAdd');
  assert.equal(await now('ruleUp.2'), 'ruleUp.1');
  assert.equal(await now('ruleUp.1'), 'ruleDown.0', 'the button up is off at the top');
  assert.equal(await now('ruleDown.0'), 'ruleDown.1');
  assert.equal(await now('ruleRemove.2'), 'ruleRemove.1');
  await press(page, 'condition.tiers.0.0.0.group');
  assert.equal(await now('condition.tiers.0.1.0.remove'), 'condition.tiers.0.0.0.group');
  assert.equal(await now('condition.tiers.0.0.0.remove'), 'condition.tiers.0.0.0.remove', 'the rule went with its last condition');
  assert.equal(await now('ruleRemove.0'), 'ruleAdd');
  await showTab(page, 'help');
  assert.equal(await now('askAdd'), 'askAdd');
  for (let i = 0; i < 8; i++) await press(page, 'askAdd');
  assert.equal(await now('askAdd'), 'askRemove.9', 'ten are the most');
});

test('adding and removing a reviewer of the tasks keeps the keyboard focus on the matching button', async () => {
  const page = await openImplement();
  await showTab(page, 'review');
  assert.match(page.text('#implementPanel'), /Without a reviewer, tasks are not reviewed/);
  const now = async (name: string) => { await press(page, name); return focused(page).dataset.implementEdit; };
  const seen = [];
  for (const name of ['reviewerAdd', 'reviewerAdd', 'reviewerRemove.1', 'reviewerRemove.0']) seen.push(await now(name));
  assert.deepEqual(seen, ['reviewerAdd', 'reviewerAdd', 'reviewerRemove.0', 'reviewerAdd']);
  assert.equal(nodeNow(page).implement, undefined);
});

test('the default list stays editable when tiers are on', async () => {
  const page = await openImplement(undefined, { language: 'ko', meta: { models: MODELS } });
  assert.deepEqual(pickers(page), ['roles']);
  await press(page, 'tiers');
  assert.deepEqual(pickers(page), ['하', '중', '상'].map((tier) => 'implement.tiers.roles.' + tier).concat('roles'));
  assert.match(page.text('#implementPanel'), /담당을 고르지 않은 등급은 기본 담당이 합니다/);
  await pickModels(page, 'roles', 'Sol high → Opus medium');
  await pickModels(page, 'implement.tiers.roles.상', 'Opus xhigh');
  assert.deepEqual([nodeNow(page).roles, { ...settingsNow(page).tiers.roles }], [rolesOf('Sol high → Opus medium'), { 상: rolesOf('Opus xhigh') }]);
});

test('the implement form offers the models of this PC', async () => {
  const page = await openImplement({ mode: 'sequential', taskReview: { reviewers: [[]] } }, { language: 'ko', meta: { models: MODELS, geminiWrite: false } });
  const ais = async (name: string) => {
    await page.click(picker(page, name).querySelector('[data-role-open]'));
    const adds = [...picker(page, name).querySelectorAll('[data-role-add]')] as any[];
    return [adds.length, adds.filter((el) => el.disabled).every((el) => JSON.parse(el.dataset.roleAdd).ai === 'gemini'), adds.filter((el) => el.disabled).length];
  };
  assert.deepEqual(await ais('roles'), [24, true, 6]);
  assert.match(picker(page, 'roles').textContent, /Gemini 구현 쓰기를 실측으로 확인하지 못함/);
  await showTab(page, 'review');
  assert.deepEqual(await ais('implement.taskReview.reviewers[0]'), [24, true, 0], 'a reviewer writes nothing');
  assert.deepEqual(await ais('implement.fixAll'), [24, true, 6]);
});

test('the implement form says where full access is set', async () => {
  const page = await openImplement(undefined, { language: 'ko' });
  const line = form(page, '[data-access]').parentElement;
  assert.equal(line.textContent, '작업 폴더 전체 권한켜짐설정의 작업 루틴 탭에 있는 "구현 허용" 하나가 모든 구현 단계에 적용됩니다');
  assert.equal(line.querySelector('input, button, select'), null, 'only read');
});

test('refreshing an implement tab updates the current pickers and preserves form focus', async () => {
  const book = (name: string, model: string) => ({ codex: { list: [{ name, options: [{ model, effort: 'high' }] }], readAt: AT } });
  const REFRESH = 'POST /api/flows/models/refresh';
  const reviewers = [[{ ai: 'codex', model: 'old', effort: 'high' }]];
  const page = await openImplement({ mode: 'sequential', taskReview: { reviewers } }, { meta: { models: book('Old model', 'old') } });
  await showTab(page, 'review');
  const NAMES = ['implement.taskReview.reviewers[0]', 'implement.taskReview.recheck'];
  for (const name of NAMES) await page.click(picker(page, name).querySelector('[data-role-open]'));
  const release = page.hold(REFRESH);
  await page.click(picker(page, NAMES[0]).querySelector('[data-role-reread]'));
  await page.click(picker(page, NAMES[1]).querySelector('[data-role-add]'));
  const label = field(page, 'label');
  page.type(label, '구현 중');
  const boxes = all(page, '#implementPanel > *');
  await release(200, { models: book('GPT-6.3-Astra', 'gpt-6.3-astra') });
  assert.ok(field(page, 'label') === label && focused(page) === label && label.value === '구현 중');
  assert.ok(all(page, '#implementPanel > *').every((el, i) => el === boxes[i]));
  // The second one was added while the list was being read.
  for (const name of NAMES) assert.match(picker(page, name).querySelector('.chip').textContent, /Old high/);
  for (const name of NAMES) assert.match(picker(page, name).textContent, /GPT-6\.3-Astra/);
  assert.equal(picker(page, 'implement.fixAll').querySelector('.model-list'), null, 'one that is closed stays closed');

  page.reply(REFRESH, () => ({ status: 500, body: { error: 'reader unavailable' } }));
  const reread = () => picker(page, NAMES[1]).querySelector('[data-role-reread]');
  reread().focus();
  await page.click(reread());
  assert.ok(focused(page) === reread());
  for (const name of NAMES) assert.match(picker(page, name).textContent, /could not be read again: reader unavailable/);
});

test('a range of rounds says what its number is', async () => {
  const page = await openImplement(undefined, { language: 'ko' });
  await showTab(page, 'review');
  await press(page, 'reviewerAdd');
  assert.equal(control(page, 'fixTo.0').previousElementSibling.textContent, '1회부터');
  assert.equal(control(page, 'fixTo.0').nextElementSibling.textContent, '회까지');
});

test('rework edits from the focused review preserve ranges across a temporary lower value', async () => {
  const page = await openImplement();
  await showTab(page, 'review');
  await press(page, 'reviewerAdd');
  const MAX = 'implement.taskReview.maxRework';
  const ranges = () => all(page, '[data-implement-edit^="fixTo."]').map((el) => [el.parentElement.textContent, el.value, control(page, el.dataset.implementEdit.replace('To', 'By')).value]);
  const before = [['Rounds 1 to', '3', 'same'], ['Rounds 4 to', '5', 'tierUp']];
  assert.deepEqual(ranges(), before);
  const box = field(page, MAX);
  page.type(box, '1');
  assert.deepEqual(ranges(), [['Rounds 1 to', '1', 'tierUp']]);
  assert.match(page.text('#implementPanel'), /left after 1 fix, you are asked/);
  page.type(box, '10');
  assert.ok(field(page, MAX) === box && focused(page) === box, 'the box stays');
  assert.deepEqual(ranges(), [before[0], ['Rounds 4 to', '10', 'tierUp']]);
  page.type(box, '0');
  assert.deepEqual(ranges(), []);
  page.type(box, '');
  assert.deepEqual(settingsNow(page).taskReview.fixRounds, [{ upTo: 2, by: 'tierUp' }]);
  page.type(box, '1');
  await leave(page);
  page.type(field(page, MAX), '5');
  assert.deepEqual(ranges(), [['Rounds 1 to', '5', 'tierUp']], 'once left, the lower count is what counts');
});

test('the end of a range moves the next one and the number of fixes', async () => {
  const page = await openImplement();
  await showTab(page, 'review');
  await press(page, 'reviewerAdd');
  const first = control(page, 'fixTo.0');
  page.type(first, '2');
  assert.ok(control(page, 'fixTo.0') === first && focused(page) === first);
  assert.match(control(page, 'fixTo.1').parentElement.textContent, /Rounds 3 to/);
  assert.equal(control(page, 'fixTo.1').min, '3');
  page.type(control(page, 'fixTo.1'), '8');
  assert.deepEqual([control(page, 'fixTo.0').max, field(page, 'implement.taskReview.maxRework').value], ['7', '8']);
  await set(page, 'fixTo.0', '9');
  assert.equal(control(page, 'fixTo.0').value, '7');
  await press(page, 'fixAdd');
  assert.equal(settingsNow(page).taskReview.fixRounds.length, 3);
  await press(page, 'fixRemove.2');
  await press(page, 'fixRemove.0');
  await press(page, 'fixRemove.0');
  assert.equal('fixRounds' in settingsNow(page).taskReview, false);
});

test('who decides on what is left depends on the conductor', async () => {
  const implement = { mode: 'sequential', taskReview: { reviewers: [[], []], maxRework: 3 } };
  const page = await openImplement(implement);
  await showTab(page, 'review');
  assert.match(page.text('#implementPanel'), /One rejection is enough to send it back.*after 3 fixes, you are asked/);
  const def = { ...flowOf(['write'], ['implement', { implement }]), conductor: { roles: [{ ai: 'claude' }] } };
  page.serve({ defs: { hash: 'h2', defs: [def] } });
  await page.pushConfig();
  assert.match(page.text('#implementPanel'), /The conductor collects the findings and decides.*after 3 fixes, the conductor decides/);
});

test('a loop offers only the commands that need no approval', async () => {
  const commands = [
    { id: 'tests', label: 'Tests', cwd: 'worktree', needsApprove: false }, { id: 'lint', label: 'Lint', cwd: 'worktree', needsApprove: false },
    { id: 'build', label: 'Build', cwd: 'worktree', needsApprove: true }, { id: 'far', label: 'Far', cwd: 'repo', needsApprove: false },
  ];
  const page = await openImplement(undefined, { meta: { commands } });
  await setField(page, 'implement.mode', 'loop');
  assert.equal(control(page, 'commandCheck').disabled, false);
  assert.equal(field(page, 'implement.loop.command'), null);
  await set(page, 'commandCheck', true);
  assert.deepEqual(options(field(page, 'implement.loop.command')), [['tests', 'Tests'], ['lint', 'Lint']]);
  await setField(page, 'implement.loop.command', 'lint');
  assert.equal(settingsNow(page).loop.command, 'lint');
  page.serve({ meta: { commands: commands.slice(2) } });
  await page.pushConfig();
  await leave(page);
  assert.deepEqual([options(field(page, 'implement.loop.command')), field(page, 'implement.loop.command').value], [[['', 'A command that is not allowed']], '']);
  assert.match(page.text('#implementPanel'), /No command may run without approval/);
  assert.equal(control(page, 'commandCheck').disabled, false, 'it can still be taken away');
  await set(page, 'commandCheck', false);
  assert.deepEqual([control(page, 'commandCheck').disabled, 'command' in settingsNow(page).loop], [true, false]);
});

test('a loop has its goal, its models, its check and its rounds in one panel', async () => {
  const page = await openImplement(undefined, { meta: { models: MODELS } });
  await setField(page, 'implement.mode', 'loop');
  assert.deepEqual([control(page, 'goalMode').value, control(page, 'goalText')], ['artifact', null]);
  await set(page, 'goalMode', 'direct');
  const goal = control(page, 'goalText');
  page.type(goal, '모든 시험');
  await page.pushConfig();
  page.type(goal, '모든 시험 통과');
  assert.ok(control(page, 'goalText') === goal && focused(page) === goal);
  await set(page, 'judgeCheck', true);
  await pickModels(page, 'implement.loop.judge', 'Opus high');
  await setField(page, 'implement.loop.maxRounds', '99');
  assert.equal(field(page, 'implement.loop.maxRounds').value, '20');
  assert.match(page.text('#implementPanel'), /Questions for each round/);
  await setField(page, 'implement.askLimit', '4');
  assert.deepEqual(settingsNow(page), { mode: 'loop', askLimit: 4, loop: { goal: { text: '모든 시험 통과' }, maxRounds: 20, judge: rolesOf('Opus high') } });
  await set(page, 'judgeCheck', false);
  assert.equal('judge' in settingsNow(page).loop, false);
});

test('help before a task and the models that may be asked', async () => {
  const page = await openImplement(undefined, { meta: { models: MODELS } });
  await showTab(page, 'help');
  await press(page, 'helpAdd');
  await set(page, 'condition.helpers.0.0.0.kind', 'mark');
  await set(page, 'condition.helpers.0.0.0.word', 'screen');
  assert.equal(form(page, '[data-when="helpers.0"]').getAttribute('aria-label'), 'Mark screen');
  await pickModels(page, 'implement.helpers[0].roles', 'Opus high');
  await set(page, 'helpTask.0', 'Sketch it');
  await press(page, 'askAdd');
  await set(page, 'askName.0', 'design');
  await set(page, 'askAbout.0', 'Looks');
  await pickModels(page, 'implement.askable[0].roles', 'Neon high');
  assert.match(page.text('#implementPanel'), /Questions for each task/);
  assert.deepEqual(settingsNow(page), {
    mode: 'sequential', helpers: [{ when: [[{ kind: 'mark', word: 'screen' }]], roles: rolesOf('Opus high'), task: 'Sketch it' }],
    askable: [{ name: 'design', roles: rolesOf('Neon high'), about: 'Looks' }],
  });
  await press(page, 'askRemove.0');
  await press(page, 'condition.helpers.0.0.0.remove');
  assert.equal(settingsNow(page), undefined, 'the help goes with its last condition');
});

test('a word that is being written in the settings of an implementation is left alone', async () => {
  const page = await openImplement({ mode: 'sequential', askable: [{ name: '', roles: [], about: '' }] });
  await showTab(page, 'help');
  const box = control(page, 'askName.0');
  page.type(box, '디자');
  page.serve({ meta: { models: MODELS }, defs: { hash: 'h2', defs: [mine()] } });
  await page.pushConfig();
  await page.receive({ type: 'language', setting: 'ko' });
  assert.ok(control(page, 'askName.0') === box && focused(page) === box && box.value === '디자');
  page.type(box, '디자인');
  assert.equal(settingsNow(page).askable[0].name, '디자인');
  const about = control(page, 'askAbout.0');
  about.focus();
  await afterTimers();
  assert.match(page.text('#implementPanel'), /물어볼 모델 추가/, 'the rest follows once the focus is gone');
  assert.equal(control(page, 'askName.0').value, '디자인');
  assert.ok(control(page, 'askAbout.0') === about && focused(page) === about, 'but not the field that has the focus now');
});

test('what is typed in the names of helpers and models is escaped', async () => {
  const evil = '<img src=x onerror=alert(1)>"\'';
  const when = [[{ kind: 'mark', word: evil }]];
  const roles = [{ ai: 'claude', model: evil, effort: evil }];
  const tiers = { order: [evil, 'b'], rules: [{ tier: evil, when }], rest: evil, roles: { [evil]: roles } };
  const page = await openImplement({
    mode: 'sequential', tiers, taskReview: { reviewers: [roles] }, helpers: [{ when, roles, task: evil }], askable: [{ name: evil, roles, about: evil }],
  });
  const clean = () => assert.equal(form(page, 'img'), null);
  clean();
  assert.deepEqual([control(page, 'condition.tiers.0.0.0.word').value, control(page, 'rest').value, control(page, 'tierOrder').value], [evil, evil, evil + ', b']);
  assert.ok(picker(page, 'implement.tiers.roles.' + evil).querySelector('.chip'));
  await showTab(page, 'review');
  clean();
  await showTab(page, 'help');
  clean();
  assert.deepEqual(['helpTask.0', 'askName.0', 'askAbout.0'].map((name) => control(page, name).value), [evil, evil, evil]);
  await setField(page, 'implement.mode', 'loop');
  await set(page, 'goalMode', 'direct');
  await set(page, 'goalText', '</textarea>' + evil);
  await leave(page);
  clean();
  assert.equal(control(page, 'goalText').value, '</textarea>' + evil);
});

test('a tier can have the name of what every object has', async () => {
  const page = await openImplement(undefined, { meta: { models: MODELS } });
  await press(page, 'tiers');
  await set(page, 'tierOrder', 'Low, Middle, High, constructor, __proto__');
  await leave(page);
  await pickModels(page, 'implement.tiers.roles.__proto__', 'Opus high');
  await pickModels(page, 'implement.tiers.roles.constructor', 'Sol high');
  assert.equal(picker(page, 'implement.tiers.roles.__proto__').querySelectorAll('.chip').length, 1);
  assert.deepEqual(Object.keys(settingsNow(page).tiers.roles), ['__proto__', 'constructor']);
});

test('the step tells how its tasks are done', async () => {
  const roles = { Low: rolesOf('Haiku medium'), High: rolesOf('Opus high → Sol high') };
  const page = await openImplement({
    mode: 'parallel', tiers: { order: ['Low', 'Middle', 'High'], rules: [], rest: 'Middle', roles }, taskReview: { reviewers: [[], []] },
  }, { language: 'ko' });
  const lines = () => [...step(page, 'implement').querySelectorAll('span')].map((el: any) => el.textContent);
  assert.deepEqual(lines(), ['구현 · 동시에 · 최대 3 · 등급 3 · 리뷰 2명', 'High Opus · Middle Claude · Low Haiku']);
  await showTab(page, 'review');
  await press(page, 'reviewerRemove.0');
  assert.equal(lines()[0], '구현 · 동시에 · 최대 3 · 등급 3 · 작업마다 리뷰');
  await setField(page, 'implement.mode', 'loop');
  assert.equal(lines()[0], '구현 · 반복 · 최대 5바퀴');
});

test('the whole working style can be built by clicking', async () => {
  const page = await openEditor({ language: 'ko', meta: { models: MODELS, geminiWrite: true } });
  const chosen = () => page.state.editor.node;
  const add = async (kind: string, lane: number | 'end', label: string) => {
    await addStep(page, lane, kind);
    await setField(page, 'label', label);
  };
  const name = async (lane: number, text: string) => { await openLane(page, lane, text); await page.key('Enter'); await page.letGo('Enter'); };

  await page.click('#editNew');
  await rename(page, '내 작업 방식');
  for (const id of ['report', 'implement']) { step(page, id).focus(); await page.key('Delete'); }
  await name(0, '설계');
  await page.click(step(page, 'chat'));
  await setField(page, 'label', '설계 계획');
  await pickModels(page, 'roles', 'Neon xhigh');
  await add('review', 0, '설계 검토');
  assert.equal(options(field(page, 'review.target'))[0][1], '앞 단계 결과 (설계 계획)');
  assert.equal(field(page, 'review.target').value, 'artifact');
  await pickModels(page, 'roles', 'Astra high');
  await add('chat', 0, '설계 확정');
  await pickModels(page, 'roles', 'Neon high');

  await add('write', 'end', '구현 계획');
  await name(1, '계획');
  await setField(page, 'write.plan', true);
  await pickModels(page, 'roles', 'Opus xhigh');
  await add('review', 1, '계획 검토');
  await setField(page, 'review.maxRework', '2');
  await pickModels(page, 'roles', 'Sol xhigh');
  await add('approve', 1, '계획 승인');
  await setField(page, 'reworkTo', 'write');

  await add('implement', 'end', '구현');
  await name(2, '구현');
  assert.equal(chosen(), 'implement');
  await setField(page, 'implement.mode', 'parallel');
  await setField(page, 'implement.maxParallel', '3');
  await set(page, 'tiers', true);
  await set(page, 'condition.tiers.0.0.0.kind', 'files');
  await set(page, 'condition.tiers.0.0.0.value', '3');
  await press(page, 'condition.tiers.0.0.0.group');
  await set(page, 'condition.tiers.0.1.0.kind', 'deps');
  await set(page, 'condition.tiers.0.1.0.value', '2');
  await set(page, 'condition.tiers.1.0.0.kind', 'files');
  await set(page, 'condition.tiers.1.0.0.op', 'eq');
  await press(page, 'condition.tiers.1.0.0.add');
  await set(page, 'condition.tiers.1.0.1.kind', 'deps');
  await set(page, 'condition.tiers.1.0.1.op', 'eq');
  await set(page, 'condition.tiers.1.0.1.value', '0');
  const tierRoles = {
    하: 'Haiku medium → Helium medium → Terra medium',
    중: 'Sonnet high → Opus medium → Sol medium → Helium high',
    상: 'Opus high → Sol high → Neon high',
  };
  for (const [tier, text] of Object.entries(tierRoles)) await pickModels(page, 'implement.tiers.roles.' + tier, text);
  await showTab(page, 'review');
  await press(page, 'reviewerAdd');
  await press(page, 'reviewerAdd');
  await pickModels(page, 'implement.taskReview.reviewers[0]', 'Opus high');
  await pickModels(page, 'implement.taskReview.reviewers[1]', 'Sol high');
  await set(page, 'fixBy.1', 'direct');
  await pickModels(page, 'implement.taskReview.fixRounds[1]', tierRoles.하);
  await pickModels(page, 'implement.taskReview.recheck', 'Opus medium → Sonnet high');

  await add('review', 2, '최종 검토');
  for (let i = 0; i < 3; i++) await page.click(form(page, '[data-reviewer="add"]'));
  for (const [i, text] of ['Opus high', 'Neon high', 'Sol high', 'Astra high'].entries()) await pickModels(page, i ? `review.more[${i - 1}]` : 'roles', text);
  assert.match(page.text('#stepForm'), /한 명이라도 반려하면 되돌립니다/);
  await page.click('#conductorChange');
  await pickModels(page, 'conductor.roles', 'Neon medium');
  assert.match(page.text('#stepForm'), /지적은 지휘자가 모아서 판정합니다/);
  assert.match(page.text('#editSteps'), /Opus, Neon, Sol, Astra 동시/);
  assert.equal(page.$('#editSteps .flaw'), null);

  await page.click('#editSave');
  const saved = prepareEntry({ ...page.posted('').at(-1) as any, id: 'flow-mine' });
  assert.ok(saved.ok, JSON.stringify(saved));
  const checked = validateDefinition({ ...saved.entry, preset: false }, { mode: 'runnable', comboAllowed: () => true });
  assert.ok(!checked.ok && checked.errors.every((e) => /^roles\[0\]\.(model|effort) is required/.test(e.message) && e.nodeId === 'implement'),
    'only the default list of the implementation is left to the hub: ' + JSON.stringify(checked));
  const filled = validateDefinition({ ...saved.entry, preset: false }, { mode: 'template' });
  assert.ok(filled.ok);
  const { nodes, conductor } = filled.def;
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
  assert.equal(saved.entry.name, '내 작업 방식');
  assert.deepEqual(conductor, { roles: rolesOf('Neon medium'), autoProceed: true });
  const more = ['Neon high', 'Sol high', 'Astra high'].map(rolesOf);
  assert.deepEqual(nodes.map(({ phase, label, kind, roles, chat, write, review, approve }) =>
    plain({ phase, label, kind, roles: kind === 'implement' ? undefined : roles, chat, write, review, approve })), [
    { phase: '설계', label: '설계 계획', kind: 'chat', roles: rolesOf('Neon xhigh'), chat: { aiStarts: true } },
    { phase: '설계', label: '설계 검토', kind: 'review', roles: rolesOf('Astra high'), review: { target: 'artifact', maxRework: 2 } },
    { phase: '설계', label: '설계 확정', kind: 'chat', roles: rolesOf('Neon high'), chat: { aiStarts: true } },
    { phase: '계획', label: '구현 계획', kind: 'write', roles: rolesOf('Opus xhigh'), write: { plan: true } },
    { phase: '계획', label: '계획 검토', kind: 'review', roles: rolesOf('Sol xhigh'), review: { target: 'artifact', maxRework: 2, reworkTo: 'write' } },
    { phase: '계획', label: '계획 승인', kind: 'approve', approve: { reworkTo: 'write' } },
    { phase: '구현', label: '구현', kind: 'implement' },
    { phase: '구현', label: '최종 검토', kind: 'review', roles: rolesOf('Opus high'), review: { target: 'diff', maxRework: 2, reworkTo: 'implement', more } },
  ]);
  assert.deepEqual(plain(nodes.find((n) => n.id === 'implement')!.implement), {
    mode: 'parallel', maxParallel: 3,
    tiers: {
      order: ['하', '중', '상'], rest: '중',
      rules: [
        { tier: '상', when: [[{ kind: 'files', op: 'gte', value: 3 }], [{ kind: 'deps', op: 'gte', value: 2 }]] },
        { tier: '하', when: [[{ kind: 'files', op: 'eq', value: 1 }, { kind: 'deps', op: 'eq', value: 0 }]] },
      ],
      roles: Object.fromEntries(Object.entries(tierRoles).map(([tier, text]) => [tier, rolesOf(text)])),
    },
    taskReview: {
      reviewers: [rolesOf('Opus high'), rolesOf('Sol high')], maxRework: 5, recheck: rolesOf('Opus medium → Sonnet high'),
      fixRounds: [{ upTo: 3, by: 'same' }, { upTo: 5, by: rolesOf(tierRoles.하) }],
    },
  });
});
