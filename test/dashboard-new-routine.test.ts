import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS } from '../src/flow/presets.js';
import { session } from './helpers/dashboard.js';
import { endedRun, openRoutines, sddRun } from './helpers/routines.js';

const META = '/api/flows/meta';
const RUNS = 'POST /api/flows/runs';
const REPOS = 'POST /api/settings/features/flow/repos';
const GROUPS = 'POST /api/settings/features/flow/repo-groups';
const LAST = 'claude-alarm-new-routine';
const OFF = '단계 "검토" roles: Gemini가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)';

const entry = (id: string, preflight: string[] = []) => {
  const def = structuredClone(PRESETS.find((preset) => preset.id === id)!);
  return { id, name: def.name, preset: true, runnable: true, def, preflight };
};

/** New, with two routines of which the second cannot start, one repository and one docs folder. Changes to meta show at the next read. */
async function openNewRoutine({ meta: over = {}, ...options }: any = {}) {
  const meta: any = { flows: [entry('sdd'), entry('design-then-implement', [OFF])], empty: false, problems: [], repos: ['app'], docDirs: ['docs'], ...over };
  const page = await openRoutines({ language: 'en', ...options, replies: { [META]: () => ({ body: structuredClone(meta) }), ...options.replies } });
  await page.click('#newButton');
  return { ...page, meta, posts: () => page.calls.filter(({ method }) => method === 'POST') };
}

const choice = (page: any, at: number) => page.document.querySelectorAll('#startRoutines [role="radio"]')[at];
const checked = (page: any) => [...page.document.querySelectorAll('#startRoutines [aria-checked="true"]')].map((el: any) => el.closest('[data-def]').dataset.def);
const tabs = (page: any) => [...page.document.querySelectorAll('#newTabs [role="tab"]')].map((el: any) => el.textContent);
const panes = (page: any) => ['newRoutine', 'newClaude', 'newCodex'].filter((id) => !page.$(`#${id}`).hidden);
const change = async (page: any, selector: string, value: string) => {
  page.$(selector).value = value;
  page.$(selector).dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const boxOf = (page: any, id: string) => [...page.document.querySelectorAll('#startRepos input')].find((el: any) => el.dataset.pick === id) as any;
const repos = (page: any) => [...page.document.querySelectorAll('#startRepos input')].filter((el: any) => el.checked).map((el: any) => el.dataset.pick);
const check = async (page: any, id: string, on = true) => {
  const box = boxOf(page, id);
  box.checked = on;
  box.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const groupOf = (page: any, id: string) => [...page.document.querySelectorAll('#startGroups button')].find((el: any) => el.dataset.group === id) as any;
const pressed = (page: any) => [...page.document.querySelectorAll('#startGroups [aria-pressed="true"]')].map((el: any) => el.dataset.group);
const busy = (page: any) => [...page.document.querySelectorAll('#startBusyRuns button')].map((el: any) => el.textContent);
const canStart = (page: any) => !page.$('#startGo').disabled;
/** What Start sent. The hub refuses it, so the page stays as it is */
async function sentByStart(page: any) {
  page.reply(RUNS, () => ({ status: 400, body: { error: 'no' } }));
  await page.click('#startGo');
  const { defId, instruction, docDirId, ...rest } = page.posts().at(-1).body;
  return rest;
}
const SENATE = { id: 'senate', name: 'Senate', repoIds: ['fe', 'be'] };
const MULTI = { repos: ['be', 'fe', 'lcom'], repoGroups: [SENATE, { id: 'all', name: 'All', repoIds: ['be', 'fe', 'lcom'] }] };
const loopRoutine = () => {
  const made = entry('sdd');
  const node = made.def.nodes.find(({ kind }) => kind === 'implement')!;
  Object.assign(node, { label: 'Fix <all>', implement: { ...node.implement, mode: 'loop' } });
  return made;
};
const adapters = (...ids: string[]) => ({ type: 'codex_adapters', adapters: ids.map((id) => ({ id, host: id, ready: true, isLocal: true })) });
function deferred() {
  let resolve!: (answer: any) => void;
  const answer: any = new Promise((done) => { resolve = done; });
  return { answer, resolve };
}

test('a routine starts from New and its conversation opens', async () => {
  const page = await openNewRoutine({ language: 'ko' });
  assert.equal(page.$('#startDocs').hidden, true);
  assert.equal(page.$('#startGo').disabled, true);
  page.type('#startRequest', '버전 번호를 바꾼다\n자세한 내용');
  assert.equal(await page.key('Enter'), false, 'a new line');
  assert.equal(choice(page, 1).getAttribute('aria-disabled'), 'true');
  assert.match(choice(page, 1).textContent, /시작할 수 없음: .*꺼져 있음/);
  await page.click(choice(page, 1));
  assert.deepEqual(checked(page), ['sdd']);
  assert.match(choice(page, 0).textContent, /^SDD6단계/);
  assert.deepEqual([...choice(page, 0).querySelectorAll('.review, .approve')].map((el: any) => el.textContent), ['Approve plan', 'Final review']);
  page.reply(RUNS, () => ({ status: 201, body: { run: sddRun({ id: 'new1' }) } }));
  await page.click('#startGo');
  assert.deepEqual(page.calls.find((c) => c.method === 'POST')!.body, { defId: 'sdd', instruction: '버전 번호를 바꾼다\n자세한 내용', repoId: 'app', docDirId: 'docs' });
  assert.deepEqual([page.state.view, page.state.selectedRun], ['run', 'new1']);
  assert.equal(page.$('#startRequest').value, '');
});

test('a start is sent once, and one that is refused says why and keeps the request', async () => {
  const page = await openNewRoutine();
  const hub = deferred();
  page.reply(RUNS, () => hub.answer);
  page.type('#startRequest', 'New work');
  await page.click('#startGo');
  assert.deepEqual([page.text('#startGo'), page.$('#startGo').disabled], ['Starting…', true]);
  await page.receive({ type: 'flow_config' });
  page.type('#startRequest', 'New work!');
  await page.click('#startGo');
  assert.equal(page.posts().length, 1);
  hub.resolve({ status: 400, body: { error: '문서 폴더 경로 없음: docs' } });
  await page.receive({ type: 'nobody_listens' });
  assert.equal(page.text('#startError'), 'Could not start: 문서 폴더 경로 없음: docs');
  assert.deepEqual([page.text('#startGo'), page.$('#startGo').disabled, page.$('#startRequest').value, page.state.view], ['Start', false, 'New work!', 'new']);
});

test('runs that are not over in a checked repository are linked and do not keep Start from being pressed', async () => {
  const inRepos = (id: string, instruction: string, ...ids: string[]) => sddRun({
    id, instruction, repoId: ids[0], repos: ids.map((repoId) => ({ repoId, repoKey: repoId, repoPath: repoId, state: 'ready' as const })),
  });
  const first = sddRun({ id: 'r1', repoId: 'be', instruction: '먼저 하던 <b>일</b>' });
  const page = await openNewRoutine({
    language: 'ko', meta: MULTI, runs: [first, inRepos('r2', '두 저장소 일', 'lcom', 'fe'), endedRun({ id: 'r3', repoId: 'be', instruction: '끝난 일' })],
  });
  page.type('#startRequest', '새 일');
  assert.deepEqual([busy(page), canStart(page)], [['먼저 하던 <b>일</b>'], true]);
  assert.match(page.text('#startBusy'), /^진행 중인 실행 있음: /);
  await check(page, 'be', false);
  await check(page, 'fe');
  assert.deepEqual(busy(page), ['두 저장소 일'], 'its second repository');
  await check(page, 'be');
  assert.deepEqual([busy(page).length, canStart(page)], [2, true]);
  await page.push(endedRun({ id: 'r2', repoId: 'lcom', rev: 2, repos: inRepos('r2', '', 'lcom', 'fe').repos }));
  assert.deepEqual(busy(page), ['먼저 하던 <b>일</b>'], 'a push tells that one is over');
  await page.click('#startBusyRuns button');
  assert.equal(page.state.selectedRun, 'r1');
  assert.equal(page.$('#startRequest').value, '새 일');
  await page.click('#newButton');
  await page.push({ ...first, ...endedRun({ id: 'r1', repoId: 'be', rev: 2 }) });
  assert.equal(page.$('#startBusy').hidden, true);
});

test('a start that ends after the person went elsewhere stays in the list', async () => {
  for (const next of ['a session', 'the next request', 'the Claude tab']) {
    const page = await openNewRoutine({ sessions: [session()] });
    const hub = deferred();
    page.reply(RUNS, () => hub.answer);
    page.type('#startRequest', 'New work');
    await page.click('#startGo');
    if (next === 'a session') await page.click('[data-id="s1"]');
    else if (next === 'the Claude tab') await page.click('#claudeNewTab');
    else page.type('#startRequest', 'And then');
    hub.resolve({ status: 201, body: { run: sddRun({ id: 'new1' }) } });
    await page.push(sddRun({ id: 'new1' }));
    assert.equal(page.state.selectedRun, null, next);
    assert.ok(page.$('[data-id="run:new1"]'));
    assert.deepEqual([page.state.view, page.$('#startRequest').value], { 'a session': ['chat', ''], 'the next request': ['new', 'And then'], 'the Claude tab': ['new', ''] }[next]);
  }
});

test('what was chosen last is chosen again unless it is gone', async () => {
  const meta = { flows: [entry('sdd'), entry('flow')], repos: ['app', 'web'], docDirs: ['docs', 'vault'] };
  const chosen = (page: any) => [...checked(page), ...repos(page), page.$('#startDoc').value];
  const page = await openNewRoutine({ meta });
  assert.equal(page.$('#startDocs').hidden, false);
  assert.deepEqual(chosen(page), ['sdd', 'app', 'docs'], 'the first ones');
  choice(page, 0).focus();
  await page.key('ArrowDown');
  assert.ok(page.document.activeElement === choice(page, 1));
  await check(page, 'app', false);
  await check(page, 'web');
  await change(page, '#startDoc', 'vault');
  page.type('#startRequest', 'New work');
  page.reply(RUNS, () => ({ status: 201, body: { run: sddRun({ id: 'new1' }) } }));
  await page.click('#startGo');
  const last = JSON.parse(page.window.localStorage.getItem(LAST));
  assert.deepEqual(last, { defId: 'flow', repoIds: ['web'], groupId: null, docDirId: 'vault' });

  assert.deepEqual(chosen(await openNewRoutine({ meta, storage: { [LAST]: last } })), ['flow', 'web', 'vault']);
  const gone = { flows: [entry('sdd'), entry('flow', [OFF])], repos: ['app'], docDirs: ['docs', 'other'] };
  assert.deepEqual(chosen(await openNewRoutine({ meta: gone, storage: { [LAST]: last } })), ['sdd', 'app', 'docs']);
  assert.deepEqual(chosen(await openNewRoutine({ meta, storage: { [LAST]: 'null' } })), ['sdd', 'app', 'docs']);
  assert.deepEqual(chosen(await openNewRoutine({ meta, storage: { [LAST]: { defId: 'flow', repoId: 'web', docDirId: 'vault' } } })), ['flow', 'web', 'vault'], 'saved by 1.25');
});

test('several repositories and the group that was pressed are chosen again', async () => {
  const page = await openNewRoutine({ meta: MULTI });
  page.type('#startRequest', 'New work');
  await page.click(groupOf(page, 'senate'));
  page.reply(RUNS, () => ({ status: 201, body: { run: sddRun({ id: 'new1' }) } }));
  await page.click('#startGo');
  const last = JSON.parse(page.window.localStorage.getItem(LAST));
  assert.deepEqual(last, { defId: 'sdd', repoIds: ['be', 'fe'], groupId: 'senate', docDirId: 'docs' });

  const chosen = async (meta: any, storage: any = last) => {
    const again = await openNewRoutine({ meta, storage: { [LAST]: storage } });
    return [repos(again), pressed(again)];
  };
  assert.deepEqual(await chosen(MULTI), [['be', 'fe'], ['senate']]);
  assert.deepEqual(await chosen({ ...MULTI, repoGroups: [] }), [['be', 'fe'], []]);
  assert.deepEqual(await chosen({ repos: ['fe', 'lcom'], repoGroups: [{ ...SENATE, repoIds: ['fe'] }] }), [['fe'], ['senate']]);
  assert.deepEqual(await chosen({ repos: ['lcom'] }), [['lcom'], []], 'a hub that tells of no groups');
  assert.deepEqual(await chosen(MULTI, { ...last, groupId: null }), [['be', 'fe'], []]);
});

test('a group checks its repositories, and its name is sent only while they are the checked ones', async () => {
  const twin = { id: 'twin', name: 'Twin', repoIds: ['be', 'fe'] };
  const page = await openNewRoutine({ meta: { ...MULTI, repoGroups: [SENATE, twin, { id: 'one', name: 'One', repoIds: ['lcom'] }] } });
  page.type('#startRequest', 'New work');
  assert.deepEqual([repos(page), pressed(page)], [['be'], []]);
  await check(page, 'fe');
  assert.deepEqual([pressed(page), await sentByStart(page)], [[], { repoIds: ['be', 'fe'] }], 'checked by hand');
  await page.click(groupOf(page, 'twin'));
  assert.deepEqual([repos(page), pressed(page)], [['be', 'fe'], ['twin']]);
  assert.deepEqual(await sentByStart(page), { repoIds: ['be', 'fe'], repoGroupName: 'Twin' });
  await page.click(groupOf(page, 'senate'));
  assert.deepEqual([pressed(page), await sentByStart(page)], [['senate'], { repoIds: ['be', 'fe'], repoGroupName: 'Senate' }]);
  await check(page, 'lcom');
  assert.deepEqual([pressed(page), await sentByStart(page)], [[], { repoIds: ['be', 'fe', 'lcom'] }]);
  await check(page, 'lcom', false);
  await check(page, 'be', false);
  await check(page, 'be');
  assert.deepEqual([pressed(page), await sentByStart(page)], [['senate'], { repoIds: ['be', 'fe'], repoGroupName: 'Senate' }], 'in the order of the list');
  await page.click(groupOf(page, 'one'));
  assert.deepEqual([repos(page), pressed(page), await sentByStart(page)], [['lcom'], ['one'], { repoId: 'lcom' }]);
  await check(page, 'lcom', false);
  assert.deepEqual([canStart(page), page.text('#startBlocked')], [false, 'Choose at least one repository']);
});

test('a group that changes elsewhere leaves the checks alone', async () => {
  const page = await openNewRoutine({ meta: MULTI });
  page.type('#startRequest', 'New work');
  await page.click(groupOf(page, 'senate'));
  const push = async (...groups: any[]) => {
    page.meta.repoGroups = groups;
    await page.receive({ type: 'flow_config' });
  };
  const button = groupOf(page, 'senate');
  button.focus();
  await push({ ...SENATE, name: '<i>Upper</i>' });
  assert.ok(page.document.activeElement === button && button.isConnected);
  assert.equal(button.textContent, '<i>Upper</i>');
  assert.deepEqual(await sentByStart(page), { repoIds: ['be', 'fe'], repoGroupName: '<i>Upper</i>' });
  await push({ ...SENATE, repoIds: ['be', 'lcom'] });
  assert.deepEqual([repos(page), pressed(page), await sentByStart(page)], [['be', 'fe'], [], { repoIds: ['be', 'fe'] }]);
  await push(SENATE);
  assert.deepEqual(pressed(page), ['senate']);
  page.reply(META, () => ({ status: 500, body: { error: 'broken' } }));
  await page.receive({ type: 'flow_config' });
  assert.deepEqual(pressed(page), ['senate'], 'a read that failed says nothing about it');
  page.reply(META, () => ({ body: structuredClone(page.meta) }));
  await push();
  assert.deepEqual([page.$('#startGroupRow').hidden, repos(page)], [true, ['be', 'fe']]);
  await push(SENATE);
  assert.deepEqual([pressed(page), await sentByStart(page)], [[], { repoIds: ['be', 'fe'] }], 'it was deleted: this is another one');
});

test('a checked repository that goes away keeps Start locked until the person chooses again', async () => {
  const page = await openNewRoutine({ meta: MULTI });
  page.type('#startRequest', 'New work');
  await page.click(groupOf(page, 'all'));
  Object.assign(page.meta, { repos: ['be', 'fe'], repoGroups: [{ id: 'all', name: 'All', repoIds: ['be', 'fe'] }] });
  await page.receive({ type: 'flow_config' });
  assert.deepEqual([repos(page), pressed(page), canStart(page)], [['be', 'fe'], [], false]);
  assert.equal(page.text('#startBlocked'), 'Some repositories are no longer in the list. Choose again: lcom');
  await page.click(groupOf(page, 'all'));
  assert.deepEqual([page.text('#startBlocked'), await sentByStart(page)], ['', { repoIds: ['be', 'fe'], repoGroupName: 'All' }]);

  page.meta.repos = ['be'];
  page.meta.repoGroups = [];
  await page.receive({ type: 'flow_config' });
  assert.equal(canStart(page), false);
  await check(page, 'be', false);
  await check(page, 'be');
  assert.deepEqual(await sentByStart(page), { repoId: 'be' });
});

test('a loop step and names that differ only in case keep several repositories from starting, and say why', async () => {
  const page = await openNewRoutine({ language: 'ko', meta: { flows: [entry('sdd'), loopRoutine()].map((flow, i) => ({ ...flow, id: `f${i}` })), repos: ['BE', 'be', 'fe'] } });
  page.type('#startRequest', '새 일');
  await check(page, 'be');
  assert.deepEqual([canStart(page), page.text('#startBlocked')], [false, '이름이 대소문자만 다른 저장소는 함께 고를 수 없습니다: BE, be']);
  await check(page, 'be', false);
  await check(page, 'fe');
  assert.deepEqual([canStart(page), page.text('#startBlocked')], [true, '']);
  await page.click(choice(page, 1));
  assert.deepEqual([canStart(page), page.text('#startBlocked')], [false, '반복 단계가 있는 작업 루틴은 저장소 하나로만 시작할 수 있습니다: Fix <all>']);
  await check(page, 'fe', false);
  assert.deepEqual([canStart(page), page.text('#startBlocked')], [true, '']);
});

test('the checked repositories are saved as a group, which is then the pressed one', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: MULTI });
  page.type('#startRequest', 'New work');
  const save = page.$('#startSaveGroup');
  assert.equal(save.hidden, true, 'one repository');
  await check(page, 'fe');
  assert.equal(save.hidden, true, 'there is a group of these');
  await check(page, 'be', false);
  await check(page, 'lcom');
  assert.equal(save.hidden, false);
  await page.click(save);
  assert.ok(page.document.activeElement === page.$('#startGroupName'));
  assert.deepEqual([save.hidden, page.$('#startGroupSave').disabled], [true, true]);
  page.type('#startGroupName', ' House ');
  page.$('#startGroupName').setSelectionRange(2, 3);
  await page.receive({ type: 'flow_config' });
  assert.deepEqual([page.$('#startGroupName').value, page.$('#startGroupName').selectionStart], [' House ', 2]);
  assert.ok(page.document.activeElement === page.$('#startGroupName'));

  page.reply(GROUPS, () => ({ status: 400, body: { error: 'Repository not found: fe' } }));
  await page.key('Enter', { isComposing: true });
  await page.key('Enter', { repeat: true });
  assert.equal(page.posts().length, 0);
  await page.key('Enter');
  assert.deepEqual(page.posts().at(-1)!.body, { name: 'House', repoIds: ['fe', 'lcom'] });
  assert.equal(page.text('#startGroupError'), 'Repository not found: fe');
  assert.ok(page.document.activeElement === page.$('#startGroupName'));

  const read = deferred();
  page.reply(META, () => read.answer);
  page.reply(GROUPS, () => ({ body: { ok: true, id: 'house' } }));
  await page.key('Enter');
  assert.deepEqual([page.$('#startGroupForm').hidden, save.hidden, pressed(page)], [true, true, ['house']], 'before it has been read');
  assert.ok(page.document.activeElement === groupOf(page, 'house'));
  read.resolve({ body: { ...page.meta, repoGroups: [...page.meta.repoGroups, { id: 'house', name: 'House', repoIds: ['fe', 'lcom'] }] } });
  await page.receive({ type: 'nobody_listens' });
  assert.deepEqual([pressed(page), await sentByStart(page)], [['house'], { repoIds: ['fe', 'lcom'], repoGroupName: 'House' }]);
});

test('why a group was refused goes away once the name or the checks change, and not with a push', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: { ...MULTI, repoGroups: [] } });
  await check(page, 'fe');
  await page.click('#startSaveGroup');
  page.type('#startGroupName', 'House');
  page.reply(GROUPS, () => ({ status: 400, body: { error: 'Repository not found: fe' } }));
  const changes = { name: () => page.type('#startGroupName', 'House 2'), checks: () => check(page, 'lcom') };
  for (const [what, change] of Object.entries(changes)) {
    await page.click('#startGroupSave');
    await page.receive({ type: 'flow_config' });
    assert.equal(page.text('#startGroupError'), 'Repository not found: fe', what);
    await change();
    assert.equal(page.text('#startGroupError'), '', what);
  }
  assert.deepEqual([page.$('#startGroupForm').hidden, page.$('#startGroupName').value], [false, 'House 2']);
});

test('a read that began before the group was saved does not make it forgotten', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: MULTI });
  await check(page, 'lcom');
  await page.click('#startSaveGroup');
  page.type('#startGroupName', 'House');
  const old = deferred();
  page.reply(META, () => old.answer);
  await page.receive({ type: 'flow_config' });
  const before = structuredClone(page.meta);
  page.reply(GROUPS, () => ({ body: { ok: true, id: 'house' } }));
  await page.click('#startGroupSave');
  page.meta.repoGroups.push({ id: 'house', name: 'House', repoIds: ['be', 'lcom'] });
  page.reply(META, () => ({ body: structuredClone(page.meta) }));
  old.resolve({ body: before });
  await page.receive({ type: 'nobody_listens' });
  assert.deepEqual(pressed(page), ['house']);
});

test('whoever presses another group while one is being saved keeps that one', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: MULTI });
  await check(page, 'lcom');
  await page.click('#startSaveGroup');
  page.type('#startGroupName', 'House');
  const hub = deferred();
  page.reply(GROUPS, () => hub.answer);
  await page.click('#startGroupSave');
  assert.deepEqual([page.$('#startGroupName').disabled, page.$('#startGroupSave').disabled, page.$('#startGroupCancel').disabled], [true, true, true]);
  await page.click(groupOf(page, 'senate'));
  page.meta.repoGroups.push({ id: 'house', name: 'House', repoIds: ['be', 'lcom'] });
  hub.resolve({ body: { ok: true, id: 'house' } });
  await page.receive({ type: 'nobody_listens' });
  assert.deepEqual([repos(page), pressed(page), !!groupOf(page, 'house')], [['be', 'fe'], ['senate'], true]);
});

test('Cancel closes the box for the name, and a dashboard that may not change settings has none', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: MULTI });
  await check(page, 'lcom');
  await page.click('#startSaveGroup');
  page.type('#startGroupName', 'House');
  page.$('#startGroupCancel').focus();
  await page.click('#startGroupCancel');
  assert.equal(page.$('#startGroupForm').hidden, true);
  assert.ok(page.document.activeElement === page.$('#startSaveGroup'));
  await page.click('#startSaveGroup');
  assert.equal(page.$('#startGroupName').value, '');

  const viewer = await openNewRoutine({ meta: MULTI });
  await check(viewer, 'lcom');
  assert.deepEqual([viewer.$('#startSaveGroup').hidden, viewer.$('#startGroupForm').hidden, viewer.$('#startGroupRow').hidden], [true, true, false]);
});

test('what was chosen never turns into something else before Start', async () => {
  const page = await openNewRoutine({ meta: { flows: [entry('sdd'), entry('flow')], repos: ['app', 'web'] } });
  page.type('#startRequest', 'New work');
  assert.equal(page.$('#startGo').disabled, false);
  page.meta.flows[0].preflight = [OFF];
  await page.receive({ type: 'flow_config' });
  assert.deepEqual([checked(page), page.$('#startGo').disabled], [['sdd'], true]);
  await page.click(choice(page, 1));
  assert.equal(page.$('#startGo').disabled, false);
  page.meta.repos = ['web', 'api'];
  await page.receive({ type: 'flow_config' });
  assert.equal(page.$('#startGo').disabled, true);
});

test('a read that failed as New opened does not let a later push change the choice', async () => {
  const page = await openNewRoutine({ meta: { flows: [entry('sdd'), entry('flow')] } });
  page.type('#startRequest', 'New work');
  await page.click('#settingsButton');
  page.reply(META, () => ({ status: 500, body: { error: 'broken' } }));
  await page.receive({ type: 'flow_config' });
  await page.click('#newButton');
  assert.match(page.text('#startUnread'), /broken/);
  page.meta.flows[0].preflight = [OFF];
  page.reply(META, () => ({ body: structuredClone(page.meta) }));
  await page.receive({ type: 'flow_config' });
  assert.deepEqual([checked(page), page.$('#startGo').disabled], [['sdd'], true]);
});

test('choices that went away while New was not shown are made anew', async () => {
  for (const way of ['Settings', 'the Claude tab']) {
    const page = await openNewRoutine({ meta: { flows: [entry('sdd'), entry('flow')], repos: ['app', 'web'], docDirs: ['docs', 'vault'] } });
    page.type('#startRequest', 'New work');
    await page.click(way === 'Settings' ? '#settingsButton' : '#claudeNewTab');
    page.meta.flows[0].preflight = [OFF];
    Object.assign(page.meta, { repos: ['web'], docDirs: ['vault'] });
    await page.receive({ type: 'flow_config' });
    await page.click(way === 'Settings' ? '#newButton' : '#routineNewTab');
    assert.deepEqual([checked(page), repos(page), page.$('#startGo').disabled], [['flow'], ['web'], false], way);
    assert.deepEqual([page.$('#startDocs').hidden, page.$('#startDoc').value], [false, 'vault'], 'another folder is shown');
  }
});

test('another document folder is used only once it was chosen', async () => {
  const page = await openNewRoutine();
  page.type('#startRequest', 'New work');
  page.meta.docDirs = ['vault'];
  await page.receive({ type: 'flow_config' });
  assert.deepEqual([page.$('#startDocs').hidden, page.$('#startDoc').value, page.$('#startGo').disabled], [false, '', true]);
  await change(page, '#startDoc', 'vault');
  assert.deepEqual([page.$('#startDocs').hidden, page.$('#startGo').disabled], [false, false]);
});

test('added repositories are checked, all of several, and one that is there already too', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: { repos: ['app', 'web'] } });
  assert.equal(page.$('#startRepoAdd').hidden, true);
  const add = async (path: string) => {
    await page.click('#startAddRepo');
    page.type('#startRepoAdd [data-repo="path"]', path);
    await page.click('#startRepoAdd [data-repo="add"]');
  };
  page.reply(REPOS, () => { page.meta.repos = ['app', 'web', 'one']; return { body: { ids: ['one'] } }; });
  assert.deepEqual(repos(page), ['app'], 'only filled in');
  await add('C:\\work\\one');
  assert.deepEqual([repos(page), page.$('#startRepoAdd').hidden], [['one'], true]);

  page.reply(REPOS, () => ({ status: 409, body: { error: 'Already added: C:\\work\\web', id: 'web' } }));
  await add('C:\\work\\web');
  assert.deepEqual([repos(page), page.$('#startRepoAdd').hidden], [['web', 'one'], true]);

  const candidates = ['z', 'a', 'web'].map((name) => ({ path: `C:\\work\\${name}`, name, added: name === 'web' }));
  page.reply(REPOS, () => ({ status: 400, body: { error: 'Not a git repository', candidates } }));
  await add('C:\\work');
  const boxes = [...page.document.querySelectorAll('#startRepoAdd [data-pick]')] as any[];
  assert.deepEqual(boxes.map((box) => box.disabled), [false, false, true]);
  for (const box of boxes.slice(0, 2)) {
    box.checked = true;
    box.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  }
  page.reply(REPOS, () => { page.meta.repos = ['app', 'a', 'web', 'one', 'z']; return { body: { ids: ['z', 'a'] } }; });
  await page.click('#startRepoAdd [data-repo="addPicked"]');
  assert.deepEqual(page.posts().at(-1)!.body, { paths: ['C:\\work\\z', 'C:\\work\\a'] });
  assert.deepEqual([repos(page), page.$('#startRepoAdd').hidden], [['a', 'web', 'one', 'z'], true]);

  page.reply(REPOS, () => ({ status: 400, body: { error: 'Folder not found: C:\\none' } }));
  await add('C:\\none');
  assert.equal(page.text('#startRepoAdd [data-repo="error"]'), 'Folder not found: C:\\none');
  assert.deepEqual(repos(page), ['a', 'web', 'one', 'z']);
});

test('adding a repository leaves out a checked one that is gone', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: { repos: ['app', 'web'] } });
  page.type('#startRequest', 'New work');
  await check(page, 'web');
  page.meta.repos = ['app'];
  await page.receive({ type: 'flow_config' });
  assert.equal(canStart(page), false);
  page.reply(REPOS, () => { page.meta.repos = ['app', 'one']; return { body: { ids: ['one'] } }; });
  await page.click('#startAddRepo');
  page.type('#startRepoAdd [data-repo="path"]', 'C:\\work\\one');
  await page.click('#startRepoAdd [data-repo="add"]');
  assert.deepEqual([page.text('#startBlocked'), await sentByStart(page)], ['', { repoIds: ['app', 'one'] }]);
});

test('nothing starts in the old repository while the added one is still being read', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'] });
  page.type('#startRequest', 'New work');
  await page.click('#startAddRepo');
  page.type('#startRepoAdd [data-repo="path"]', 'C:\\work\\one');
  const read = deferred();
  page.reply(META, () => read.answer);
  page.reply(REPOS, () => ({ body: { ids: ['one'] } }));
  await page.click('#startRepoAdd [data-repo="add"]');
  assert.deepEqual([page.$('#startGo').disabled, page.text('#startBlocked')], [true, '']);
  assert.ok(page.document.activeElement === page.$('#startAddRepo'));
  await check(page, 'app');
  assert.equal(page.$('#startGo').disabled, true);
  read.resolve({ body: { ...page.meta, repos: ['app', 'one'] } });
  await page.receive({ type: 'nobody_listens' });
  assert.deepEqual([repos(page), page.$('#startGo').disabled], [['app', 'one'], false]);
});

test('an answer to Add checks nothing once the box was closed, and adds to what was checked meanwhile', async () => {
  for (const next of ['cancelled', 'chosen']) {
    for (const taken of [true, false]) {
      const page = await openNewRoutine({ features: ['feature_settings'], meta: { repos: ['app', 'web'] } });
      const hub = deferred();
      page.reply(REPOS, () => hub.answer);
      await page.click('#startAddRepo');
      page.type('#startRepoAdd [data-repo="path"]', 'C:\\work\\one');
      await page.click('#startRepoAdd [data-repo="add"]');
      if (next === 'cancelled') await page.click('#startAddClose');
      await check(page, 'app', false);
      await check(page, 'web');
      if (taken) page.meta.repos.push('one');
      hub.resolve(taken ? { body: { ids: ['one'] } } : { status: 400, body: { error: 'Folder not found' } });
      await page.receive({ type: 'nobody_listens' });
      const why = `${next}, ${taken}`;
      assert.deepEqual(repos(page), next === 'chosen' && taken ? ['web', 'one'] : ['web'], why);
      assert.equal(!!boxOf(page, 'one'), taken, why);
      if (page.$('#startRepoAdd').hidden) await page.click('#startAddRepo');
      assert.equal(page.text('#startRepoAdd [data-repo="error"]'), next === 'chosen' && !taken ? 'Folder not found' : '', why);
    }
  }
});

test('without a repository the box is open', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: { repos: [] } });
  assert.deepEqual([page.$('#startRepoAdd').hidden, page.$('#startAddRepo').hidden, repos(page), page.text('#startBlocked')], [false, true, [], '']);
});

test('a dashboard that may not change settings offers no adding', async () => {
  const page = await openNewRoutine({ meta: { repos: [] } });
  assert.deepEqual([page.$('#startRepoAdd').hidden, page.$('#startAddRepo').hidden], [true, true]);
  assert.equal(page.document.querySelectorAll('#startRoutines [data-settings]').length, 0);
  await page.receive({ type: 'hub_info', features: ['flow', 'flow_cards', 'feature_settings'] });
  assert.equal(page.$('#startRepoAdd').hidden, false);
  await page.click('#startRoutines [data-settings]');
  assert.deepEqual([page.state.view, page.state.settingsPane], ['settings', 'routine']);
});

test('the tabs of New follow what there is, and the one seen last opens again', async () => {
  const page = await openNewRoutine({ sessions: [session()] });
  assert.deepEqual([tabs(page), panes(page)], [['Routine', 'Claude'], ['newRoutine']]);
  await page.receive(adapters('a1'));
  assert.deepEqual(tabs(page), ['Routine', 'Claude', 'Codex']);
  page.type('#startRequest', 'Half a requ');
  page.$('#newTabs [aria-selected="true"]').focus();
  await page.key('ArrowLeft');
  assert.deepEqual([page.document.activeElement.textContent, panes(page)], ['Codex', ['newCodex']]);
  await page.click('[data-id="s1"]');
  await page.click('#newButton');
  assert.deepEqual(panes(page), ['newCodex']);
  await page.receive(adapters());
  assert.deepEqual([tabs(page), panes(page)], [['Routine', 'Claude'], ['newRoutine']]);
  assert.equal(page.$('#startRequest').value, 'Half a requ');

  await page.receive({ type: 'hub_info', features: ['flow'] });
  assert.deepEqual([tabs(page), page.$('#newTabs').hidden, panes(page)], [[], true, ['newClaude']], 'routines are off');
});

test('problems the hub tells are shown', async () => {
  const page = await openNewRoutine({
    features: ['feature_settings'],
    meta: { flows: [], empty: true, repos: [], docDirs: [], problems: ['Definition "<b>x</b>" is invalid.'] },
  });
  assert.match(page.text('#startNotes'), /There is a problem with the settings\s*Definition "<b>x<\/b>" is invalid\./);
  assert.match(page.text('#startNotes'), /To start, there must be a model, a repository and a document folder to use/);
  assert.equal(page.$('#startSettings').hidden, false);
  Object.assign(page.meta, { flows: [entry('sdd')], empty: false, repos: ['app'], docDirs: ['docs'], problems: [] });
  await page.receive({ type: 'flow_config' });
  assert.equal(page.$('#startNotes').hidden, true);

  page.reply(META, () => ({ status: 500, body: { error: 'broken' } }));
  await page.receive({ type: 'flow_config' });
  assert.equal(page.text('#startUnread'), 'The routines could not be read: broken');
  assert.deepEqual([page.$('#startProblems').hidden, page.$('#startSettings').hidden], [true, true]);
  page.reply(META, () => ({ body: page.meta }));
  await page.click('#newView [data-close]');
  await page.click('#newButton');
  assert.equal(page.$('#startNotes').hidden, true, 'read again');
});

test('the button for Settings stays while the problems above it change', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: { problems: ['One'] } });
  const button = page.$('#startSettings');
  button.focus();
  page.meta.problems = ['Two'];
  await page.receive({ type: 'flow_config' });
  assert.match(page.text('#startNotes'), /Two/);
  assert.ok(page.document.activeElement === button && page.$('#startSettings') === button);
  await page.click(button);
  assert.deepEqual([page.state.view, page.state.settingsPane], ['settings', 'routine']);
});
