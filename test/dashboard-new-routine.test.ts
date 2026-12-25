import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS } from '../src/flow/presets.js';
import { session } from './helpers/dashboard.js';
import { openRoutines, sddRun } from './helpers/routines.js';

const META = '/api/flows/meta';
const RUNS = 'POST /api/flows/runs';
const REPOS = 'POST /api/settings/features/flow/repos';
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

test('a repository in use names the run that holds it', async () => {
  const page = await openNewRoutine({ language: 'ko', runs: [sddRun({ id: 'r1', instruction: '먼저 하던 일' })] });
  page.type('#startRequest', '새 일');
  page.reply(RUNS, () => ({ status: 409, body: { error: '같은 저장소에서 끝나지 않은 실행이 있음: r1', runs: ['r1'] } }));
  await page.click('#startGo');
  assert.doesNotMatch(page.text('#startError'), /r1/);
  assert.match(page.text('#startError'), /먼저 하던 일$/);
  await page.click('#startError button');
  assert.equal(page.state.selectedRun, 'r1');
  assert.equal(page.$('#startRequest').value, '새 일');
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
  const chosen = (page: any) => [...checked(page), page.$('#startRepo').value, page.$('#startDoc').value];
  const page = await openNewRoutine({ meta });
  assert.equal(page.$('#startDocs').hidden, false);
  assert.deepEqual(chosen(page), ['sdd', 'app', 'docs'], 'the first ones');
  choice(page, 0).focus();
  await page.key('ArrowDown');
  assert.ok(page.document.activeElement === choice(page, 1));
  await change(page, '#startRepo', 'web');
  await change(page, '#startDoc', 'vault');
  page.type('#startRequest', 'New work');
  page.reply(RUNS, () => ({ status: 201, body: { run: sddRun({ id: 'new1' }) } }));
  await page.click('#startGo');
  const last = JSON.parse(page.window.localStorage.getItem(LAST));
  assert.deepEqual(last, { defId: 'flow', repoId: 'web', docDirId: 'vault' });

  assert.deepEqual(chosen(await openNewRoutine({ meta, storage: { [LAST]: last } })), ['flow', 'web', 'vault']);
  const gone = { flows: [entry('sdd'), entry('flow', [OFF])], repos: ['app'], docDirs: ['docs', 'other'] };
  assert.deepEqual(chosen(await openNewRoutine({ meta: gone, storage: { [LAST]: last } })), ['sdd', 'app', 'docs']);
  assert.deepEqual(chosen(await openNewRoutine({ meta, storage: { [LAST]: 'null' } })), ['sdd', 'app', 'docs']);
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
    assert.deepEqual([checked(page), page.$('#startRepo').value, page.$('#startGo').disabled], [['flow'], 'web', false], way);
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

test('an added repository is picked, the topmost of several, and one that is there already is picked too', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: { repos: ['app', 'web'] } });
  assert.equal(page.$('#startRepoAdd').hidden, true);
  const add = async (path: string) => {
    await page.click('#startAddRepo');
    page.type('#startRepoAdd [data-repo="path"]', path);
    await page.click('#startRepoAdd [data-repo="add"]');
  };
  page.reply(REPOS, () => { page.meta.repos = ['app', 'web', 'one']; return { body: { ids: ['one'] } }; });
  await add('C:\\work\\one');
  assert.deepEqual([page.$('#startRepo').value, page.$('#startRepoAdd').hidden], ['one', true]);

  page.reply(REPOS, () => ({ status: 409, body: { error: 'Already added: C:\\work\\web', id: 'web' } }));
  await add('C:\\work\\web');
  assert.deepEqual([page.$('#startRepo').value, page.$('#startRepoAdd').hidden], ['web', true]);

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
  assert.deepEqual([page.$('#startRepo').value, page.$('#startRepoAdd').hidden], ['a', true]);

  page.reply(REPOS, () => ({ status: 400, body: { error: 'Folder not found: C:\\none' } }));
  await add('C:\\none');
  assert.equal(page.text('#startRepoAdd [data-repo="error"]'), 'Folder not found: C:\\none');
  assert.equal(page.$('#startRepo').value, 'a');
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
  assert.equal(page.$('#startGo').disabled, true);
  read.resolve({ body: { ...page.meta, repos: ['app', 'one'] } });
  await page.receive({ type: 'nobody_listens' });
  assert.deepEqual([page.$('#startRepo').value, page.$('#startGo').disabled], ['one', false]);
});

test('an answer to Add picks nothing once the person has gone on', async () => {
  for (const next of ['cancelled', 'chosen']) {
    for (const taken of [true, false]) {
      const page = await openNewRoutine({ features: ['feature_settings'], meta: { repos: ['app', 'web'] } });
      const hub = deferred();
      page.reply(REPOS, () => hub.answer);
      await page.click('#startAddRepo');
      page.type('#startRepoAdd [data-repo="path"]', 'C:\\work\\one');
      await page.click('#startRepoAdd [data-repo="add"]');
      if (next === 'cancelled') await page.click('#startAddClose');
      await change(page, '#startRepo', 'web');
      if (taken) page.meta.repos.push('one');
      hub.resolve(taken ? { body: { ids: ['one'] } } : { status: 400, body: { error: 'Folder not found' } });
      await page.receive({ type: 'nobody_listens' });
      const why = `${next}, ${taken}`;
      assert.equal(page.$('#startRepo').value, 'web', why);
      assert.equal([...page.$('#startRepo').options].some((o: any) => o.value === 'one'), taken, why);
      if (page.$('#startRepoAdd').hidden) await page.click('#startAddRepo');
      assert.equal(page.text('#startRepoAdd [data-repo="error"]'), next === 'chosen' && !taken ? 'Folder not found' : '', why);
    }
  }
});

test('without a repository the box is open', async () => {
  const page = await openNewRoutine({ features: ['feature_settings'], meta: { repos: [] } });
  assert.deepEqual([page.$('#startRepoAdd').hidden, page.$('#startAddRepo').hidden, page.$('#startRepo').hidden], [false, true, true]);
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
