import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareEntry } from '../src/flow/def-store.js';
import { validateDefinition } from '../src/flow/definition.js';
import { addStep, change, flowOf, openEditor, step, type EditorPage } from './helpers/editor.js';
// @ts-expect-error plain browser module without types
import { fillJob, JOB_TEXTS } from '../src/dashboard/js/edit-job.js';
// @ts-expect-error plain browser module without types
import { insertStep, newNode, reworkProblem, reworkTargets, setRework } from '../src/dashboard/js/edit-model.js';
// @ts-expect-error plain browser module without types
import { applyFormValue, onFailModes } from '../src/dashboard/js/edit-setup.js';
// @ts-expect-error plain browser module without types
import { settingsRows } from '../src/dashboard/js/flow-text.js';
// @ts-expect-error plain browser module without types
import { setLanguageSetting } from '../src/dashboard/js/i18n.js';
// @ts-expect-error plain browser module without types
import { STRINGS } from '../src/dashboard/js/strings.js';

beforeEach(() => setLanguageSetting('ko'));

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const form = (page: EditorPage, selector: string) => page.$('#stepForm ' + selector);
const field = (page: EditorPage, name: string) => form(page, `[data-field="${name}"]`);
const options = (el: any) => [...el.options].map((option: any) => option.value);
const nodeNow = (page: EditorPage, id = page.state.editor.node) => page.state.editor.edit.nodes.find((n: any) => n.id === id);
const lines = (page: EditorPage, id: string) => [...step(page, id).children].map((el: any) => el.textContent);
const fill = (page: EditorPage, which: string) => page.click(form(page, `[data-job-text="${which}"]`));

const job = (push: boolean, over: object = {}) => ({ job: { push }, instruction: '할 일', ...over });
/** Implementation, a merge and test, an approval and a push */
const finishing = (...after: [kind: string, over?: object][]) => flowOf(['implement'], ['job', job(false)], ['approve'], ['job', job(true)], ...after);
const openJob = async (over: object = job(false), options: Parameters<typeof openEditor>[0] = {}) => {
  const page = await openEditor({ language: 'ko', ...options, defs: { defs: [flowOf(['implement'], ['approve'], ['job', over])], ...options.defs } });
  await page.click(step(page, 'job'));
  return page;
};

test('the add menu has the AI task', async () => {
  const page = await openEditor({ language: 'ko', meta: { combos: { claude: [], codex: [{ model: 'gpt', effort: 'high' }], gemini: [] } }, defs: { defs: [flowOf(['implement'])] } });
  await page.click('[data-lane="0"] .lane-add');
  assert.deepEqual([...page.document.querySelectorAll('.kinds button')].map((el: any) => el.textContent), ['대화', '작성', '구현', '검토', '사람 확인', '보고', 'AI 작업']);
  await page.click('[data-kind="job"]');
  const { roles, job: setup, label } = nodeNow(page);
  assert.deepEqual(plain([label, roles, setup]), ['AI 작업', [{ ai: 'claude' }], { push: false }], 'Claude, whatever the combinations are');
  assert.deepEqual(lines(page, 'job'), ['AI 작업', 'AI 작업', 'Claude']);
  const rows = [...page.document.querySelectorAll('#stepRows > *')].map((el: any) => (el.matches('.f') ? el : el.querySelector('.f, .line, .step-tools') ?? el).firstChild.textContent);
  assert.deepEqual(rows, ['이름', '담당', '지시문', '이 단계에서 푸시함', '실패하면', 'AI 작업 허용', '앞으로 옮기기']);
  assert.doesNotMatch(field(page, 'instruction').placeholder, /비워 두면/, 'it has no usual instruction');

  await fill(page, 'test');
  await page.click('#editSave');
  const saved = prepareEntry({ ...page.posted('/mine').at(-1) as any, id: 'mine' });
  assert.ok(saved.ok, JSON.stringify(saved));
});

test('only Claude models are offered', async () => {
  const option = (model: string) => ({ list: [{ name: model, options: [{ model, effort: 'high' }] }], readAt: 1 });
  const models = { claude: option('claude-opus-5-5'), codex: option('gpt-6.2-sol'), gemini: option('gemini-4-neon-high') };
  const page = await openJob(undefined, { meta: { models }, defs: { allowFullAccess: false } });
  const offered = async () => {
    await page.click(form(page, '[data-role-field="roles"] [data-role-open]'));
    return [...page.document.querySelectorAll('#stepForm [data-role-add]')].map((el: any) => [JSON.parse(el.dataset.roleAdd).ai, el.disabled]);
  };
  assert.deepEqual(await offered(), [['claude', false]], 'the switch of implementations has no say in it');
  assert.doesNotMatch(form(page, '.reread').textContent, /Codex|Gemini/);
  assert.match(form(page, '[data-role-field="roles"]').parentElement.textContent, /AI 작업은 Claude만 맡을 수 있습니다/);
  await page.click(step(page, 'implement'));
  assert.deepEqual((await offered()).map(([ai]) => ai), ['claude', 'codex', 'gemini']);
});

test('a default text sets the push with it, in the language of the page', () => {
  const node = { ...newNode('job', [], {}, 0), onFail: { mode: 'retry', times: 2 } };
  const push = fillJob(node, 'push');
  assert.equal(push.job.push, true);
  assert.equal('onFail' in push, false, 'the same form as the switch leaves');
  assert.equal(push.instruction, JOB_TEXTS.push[0]);
  const merge = fillJob(node, 'test');
  assert.deepEqual([merge.job.push, merge.onFail, merge.instruction], [false, node.onFail, JOB_TEXTS.test[0]]);
  setLanguageSetting('en');
  assert.equal(fillJob(node, 'push').instruction, JOB_TEXTS.push[1]);
  for (const [ko, en] of Object.values(JOB_TEXTS) as [string, string][]) {
    const numbers = [ko, en].map((text) => text.split('\n').map((line) => line[0]).join(''));
    assert.equal(numbers[0], numbers[1]);
    assert.ok('123456789'.startsWith(numbers[0]), numbers[0]);
    assert.match(ko, /[가-힣]/);
  }
});

test('the default texts keep one work document, from the test to the push', () => {
  const [[testKo, testEn], [pushKo, pushEn]] = [JOB_TEXTS.test, JOB_TEXTS.push] as [string, string][];
  assert.match(testKo, /작업 문서를 하나 쓴다/);
  assert.match(testEn, /Write one work document/);
  for (const text of [testKo, testEn]) assert.doesNotMatch(text, /테스트 문서|test document/);
  assert.match(pushKo, /같은 작업 문서를 고친다.*새로 만들지 않는다/);
  assert.match(pushEn, /same work document.*Do not make a new document/);
  assert.match(pushKo, /'정할 것'은 사용자가 고른 결과로 바꾼다/);
  assert.match(pushEn, /Put what the user chose in place of what was to be decided/);
  assert.match(pushKo, /배포할 것이 남았으면 '배포 대기'로 두고/);
  assert.match(pushEn, /still to be deployed, leave the document marked as waiting for the deployment/);
  assert.deepEqual([testKo, testEn, pushKo, pushEn].map((text) => text.split('\n').length), [7, 7, 6, 6]);
});

test('filling over a written text asks first', async () => {
  const page = await openJob({ job: { push: false } });
  await fill(page, 'test');
  assert.deepEqual([page.confirms.length, field(page, 'instruction').value], [0, JOB_TEXTS.test[0]], 'nothing was written yet');
  page.type(field(page, 'instruction'), '내가 쓴 글');
  page.answer(false);
  await fill(page, 'push');
  assert.deepEqual(plain([nodeNow(page).instruction, nodeNow(page).job]), ['내가 쓴 글', { push: false }]);
  page.answer(true);
  await fill(page, 'push');
  assert.equal(page.confirms.length, 2);
  assert.match(page.confirms[0], /지시문/);
  assert.deepEqual([field(page, 'instruction').value, field(page, 'job.push').checked], [JOB_TEXTS.push[0], true]);
  assert.deepEqual(lines(page, 'job').slice(0, 2), ['job', 'AI 작업 · 푸시함']);
});

test('turning the push on leaves only ask on failure', async () => {
  const page = await openJob(job(false, { onFail: { mode: 'retry', times: 2 } }));
  assert.deepEqual(options(field(page, 'onFail.mode')), ['ask', 'retry', 'skip']);
  assert.equal(field(page, 'job.push').getAttribute('role'), 'switch');
  await change(page, '[data-field="job.push"]', true);
  assert.deepEqual([options(field(page, 'onFail.mode')), field(page, 'onFail.times')], [['ask'], null]);
  assert.equal(nodeNow(page).onFail?.mode ?? 'ask', 'ask');
  await page.click('#editSave');
  const saved = prepareEntry({ ...page.posted('/mine').at(-1) as any, id: 'mine' });
  assert.ok(saved.ok, JSON.stringify(saved));

  await change(page, '[data-field="job.push"]', false);
  assert.deepEqual(options(field(page, 'onFail.mode')), ['ask', 'retry', 'skip']);
  assert.deepEqual(plain(nodeNow(page).job), { push: false });

  const pushing = { kind: 'job', ...job(true) };
  assert.deepEqual(plain(onFailModes('job', pushing)), ['ask']);
  for (const mode of ['retry', 'skip']) assert.equal(applyFormValue(pushing, 'onFail.mode', mode), pushing);
  assert.equal(applyFormValue({ kind: 'write' }, 'job.push', true).job, undefined);
});

test('turning the push on and off again is no change', async () => {
  const page = await openJob();
  await change(page, '[data-field="job.push"]', true);
  assert.equal(page.$('#editDirty').hidden, false);
  await change(page, '[data-field="job.push"]', false);
  assert.equal(page.$('#editDirty').hidden, true);
});

test('steps that cannot be sent back to are not offered', () => {
  const targets = (def: any, id: string) => reworkTargets(def, def.nodes.find((n: any) => n.id === id)).map((n: any) => n.id);
  const accepted = (def: any, from: string, to: string) => {
    const edges = setRework(def.edges, from, to);
    const nodes = def.nodes.map((n: any) => (n.id === from ? { ...n, [n.kind]: { ...n[n.kind], reworkTo: to } } : n));
    const checked = validateDefinition({ ...def, nodes, edges, preset: false }, { mode: 'template' });
    return checked.ok || !checked.errors.some((e) => e.code === 'bad_reject' && e.nodeId === from);
  };
  const def = finishing(['job', job(false)], ['review', { review: { target: 'diff' } }], ['report']);
  assert.deepEqual(targets(def, 'approve'), ['implement', 'job']);
  assert.deepEqual(targets(def, 'review'), ['job-3'], 'neither the step that pushes nor anything before it');
  for (const from of ['approve', 'review']) {
    const before = def.nodes.slice(0, def.nodes.findIndex((n: any) => n.id === from)).map((n: any) => n.id);
    assert.deepEqual(targets(def, from), before.filter((to: string) => accepted(def, from, to)), `the hub agrees on ${from}`);
  }
});

test('a line back over a push is explained, and a new review after one has none', () => {
  const PAST = '푸시하는 단계나 그 앞으로는 되돌릴 수 없습니다';
  const nodeIn = (def: any, id: string) => def.nodes.find((n: any) => n.id === id);
  const def = finishing(['review', { review: { target: 'diff' } }], ['approve']);
  assert.equal(reworkProblem(def, nodeIn(def, 'review')), '', 'it only hands its findings on');
  assert.equal(reworkProblem(def, nodeIn(def, 'approve-2')), PAST, 'nothing is left to go back to');
  for (const id of ['review', 'approve-2']) {
    const lined = { ...def, edges: setRework(def.edges, id, 'implement') };
    assert.equal(reworkProblem(lined, nodeIn(lined, id)), PAST);
  }
  const short = finishing();
  const added = { ...short, ...insertStep(short, newNode('review', short.nodes, {}), 'job-2') };
  assert.deepEqual(added.edges.filter((e: any) => e.kind === 'reject'), []);
  const saved = prepareEntry(plain(added));
  assert.ok(saved.ok, JSON.stringify(saved));
});

test('the switch state in Settings is shown', async () => {
  for (const [allowAiWork, text] of [[true, '켜짐'], [false, '꺼짐'], [undefined, '알 수 없음']] as const) {
    const page = await openJob(undefined, { defs: { allowAiWork, allowFullAccess: allowAiWork !== true } });
    const line = form(page, '[data-access]').parentElement;
    assert.equal(form(page, '[data-access]').textContent, text);
    assert.match(line.textContent, /^AI 작업 허용.*설정의 작업 루틴 탭/);
    assert.equal(line.querySelector('input, button, select'), null, 'only read');
    if (allowAiWork !== false) continue;
    page.serve({ defs: { allowAiWork: true, defs: page.state.editor.defs.defs } });
    await page.pushConfig();
    assert.equal(form(page, '[data-access]').textContent, '켜짐');
  }
});

test('the settings of a step tell whether it pushes', () => {
  const rows = (push: boolean) => Object.fromEntries(settingsRows({}, { id: 'job', kind: 'job', roles: [{ ai: 'claude' }], ...job(push) }));
  assert.deepEqual([rows(true)['종류'], rows(true)['이 단계에서 푸시함'], rows(false)['이 단계에서 푸시함']], ['AI 작업', '켜짐', '꺼짐']);
});

test('each new definition error has words in both languages', () => {
  const codes = ['job_without_implement', 'job_not_claude', 'push_without_approval', 'push_twice', 'push_only_asks', 'work_after_push'];
  for (const code of codes) {
    const [ko, en] = STRINGS[`issue.${code}`];
    assert.match(ko, /[가-힣]/, code);
    assert.doesNotMatch(en, /[가-힣]/, code);
  }
  for (const code of ['bad_reject', 'review_without_work']) {
    const [ko, en] = STRINGS[`issue.${code}`];
    assert.ok(ko.includes('AI 작업') && en.includes('AI task'), code);
  }
});
