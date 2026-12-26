import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ArtifactRecord } from '../src/flow/types.js';
import { session } from './helpers/dashboard.js';
import { callOf, endedRun, openRoutines, questionOf, sddRun, talkingRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { openReader } from '../src/dashboard/js/reader.js';

// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const texts = (page: any, selector: string): string[] => [...page.document.querySelectorAll(selector)].map((el: any) => el.textContent);
const PLAN = '/api/flows/artifacts/r1/plan-v1';
const planDoc = (version: number, over: Partial<ArtifactRecord> = {}): ArtifactRecord =>
  ({ id: `plan-v${version}`, nodeId: 'plan', version, kind: 'plan', file: `C:/docs/r1-plan-v${version}.md`, active: true, createdAt: Date.now(), ...over });

test('a document opens over the page and leads back to where it was opened', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun()] });
  page.reply(PLAN, () => ({ text: '# Plan\n\n## One\n\n## Two\n\ntext' }));
  await page.click('[data-id="run:r1"]');
  const opener = page.$('#runEntries [data-doc="plan-v1"]');
  opener.focus();
  await page.click(opener);
  assert.equal(page.$('#reader').open, true);
  assert.deepEqual(texts(page, '#readerToc a'), ['Plan', 'One', 'Two']);
  const body = page.$('#readerBody');
  same(page.document.activeElement, body);
  assert.equal(body.classList.contains('opened'), true, 'no ring for the focus that nobody gave it');
  page.$('#readerRaw').focus();
  body.focus();
  assert.equal(body.classList.contains('opened'), false);
  await page.click('#readerRaw');
  assert.match(page.$('#readerBody pre').textContent, /^# Plan/);
  assert.equal(page.$('#readerToc').hidden, true);
  await page.key('Escape');
  assert.equal(page.$('#reader').open, false);
  same(page.document.activeElement, opener);

  await page.click(opener);
  await page.click('#readerClose');
  assert.equal(page.$('#reader').open, false);
  assert.equal(page.calls.filter(({ url }) => url === PLAN).length, 1);
});

test('only a press that begins and ends outside closes the reader', async () => {
  const page = await openRoutines({ runs: [sddRun()], replies: { [PLAN]: () => ({ text: 'x' }) } });
  await page.click('[data-id="run:r1"]');
  await page.click('#runEntries [data-doc]');
  const press = (selector: string) => page.$(selector).dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }));
  press('#readerBody'); // text that is selected with the mouse, out over the edge
  await page.click('#reader');
  assert.equal(page.$('#reader').open, true);
  press('#reader');
  await page.click('#reader');
  assert.equal(page.$('#reader').open, false);
});

test('the focus goes to the dock when the opener is gone, and the conversation stays where it was', async () => {
  const run = talkingRun('answer');
  const page = await openRoutines({ language: 'en', runs: [run] });
  await page.click('[data-id="run:r1"]');
  const stream = page.$('#runStream');
  Object.defineProperties(stream, { clientHeight: { value: 600 }, scrollHeight: { value: 2000 } });
  stream.scrollTop = 1340;
  stream.dispatchEvent(new page.window.Event('scroll'));
  const opener = page.$('#runEntries [data-answer]');
  opener.focus();
  await page.click(opener);
  assert.equal(page.text('#readerPath'), 'Answer in Design');
  assert.match(page.text('#readerMeta'), /^Opus high · /);
  assert.equal(page.text('#readerBody'), 'answer');
  assert.equal(page.$('#readerVersion').hidden && page.$('#readerCopy').hidden, true);
  opener.remove();
  await page.key('Escape');
  same(page.document.activeElement, page.$('#runDock'));
  assert.equal(stream.scrollTop, 1340);
});

test('a request is shown as it was written', async () => {
  const instruction = '# not a title\n  <b>two</b>';
  const page = await openRoutines({ language: 'en', runs: [sddRun({ instruction })] });
  await page.click('[data-id="run:r1"]');
  await page.click('#runEntries [data-request]');
  assert.equal(page.text('#readerPath'), 'Request');
  assert.equal(page.$('#readerBody').textContent, instruction);
  assert.equal(page.$('#readerRaw').hidden, true);
});

test('an update of the run leaves the open document alone', async () => {
  const run = sddRun();
  const page = await openRoutines({ language: 'en', runs: [run], replies: { [PLAN]: () => ({ text: '# Plan' }) } });
  await page.click('[data-id="run:r1"]');
  await page.click('#runEntries [data-doc]');
  const title = page.$('#readerBody h1');
  page.$('#readerBody').scrollTop = 70;
  run.artifacts[0].active = false;
  run.artifacts.push(planDoc(2));
  run.rev += 1;
  await page.push(run);
  same(page.$('#readerBody h1'), title);
  assert.equal(page.$('#readerBody').scrollTop, 70);
  assert.deepEqual(texts(page, '#readerVersion option'), ['v1', 'v2 (current)']);

  await page.receive({ type: 'hub_info', features: ['flow'] });
  assert.equal(page.$('#reader').open, false, 'routines are off');
});

test('no key answers a request behind the reader, and what comes counts as unread', async () => {
  const page = await openRoutines({ runs: [sddRun()], sessions: [session()], replies: { [PLAN]: () => ({ text: 'x' }) } });
  await page.click('[data-id="s1"]');
  await page.receive({ type: 'permission_request', sessionId: 's1', requestId: 'p1', toolName: 'Bash', description: 'ls', inputPreview: '{"command":"ls"}', timestamp: Date.now() });
  openReader({ kind: 'doc', runId: 'r1', artifactId: 'plan-v1' });
  const answers = () => page.sent.filter(({ type }) => type === 'permission_response').length;
  const press = (name: string) => {
    page.document.activeElement.blur();
    page.state.rests = {}; // the time after a change in which no key is taken is over
    return page.key(name);
  };
  await press('Enter');
  await press('Escape');
  assert.equal(answers(), 0);
  assert.equal(page.$('#reader').open, false);
  await press('Enter');
  assert.equal(answers(), 1, 'the same key without the reader');

  openReader({ kind: 'doc', runId: 'r1', artifactId: 'plan-v1' });
  await page.receive({ type: 'reply_from_session', sessionId: 's1', content: 'done', timestamp: Date.now() });
  assert.equal(page.state.unread.s1, 1);
  await page.click('#readerClose');
  assert.equal(page.state.unread.s1, 0);
});

test('a notification that came behind the reader is still there and new once it is closed', async () => {
  for (const [width, count] of [[1440, ''], [1000, '1']] as const) {
    const page = await openRoutines({ language: 'en', width, runs: [sddRun({ status: 'done', finishedAt: Date.now() })], sessions: [session()] });
    await page.click('[data-id="s1"]');
    await page.click('#pastButton');
    await page.receive({ type: 'notification', sessionId: 's1', title: 'Built', message: 'ok', timestamp: Date.now() });
    assert.equal(page.text('#notesCount'), '1');
    await page.click('#readerClose');
    assert.deepEqual(texts(page, '.note-title'), ['Built'], `${width}`);
    assert.equal(page.text('#notesCount'), count);
  }
});

test('an earlier version can be chosen', async () => {
  const run = sddRun({ artifacts: [planDoc(1, { active: false }), planDoc(2), { ...planDoc(1), id: 'report-v1', kind: 'report' }] });
  run.steps.plan.attempts = [callOf('a1', { checkpoint: { commits: [], artifactIds: ['plan-v2'] } })];
  const page = await openRoutines({ language: 'en', runs: [run], replies: {
    [PLAN]: () => ({ text: 'first' }), '/api/flows/artifacts/r1/plan-v2': () => ({ text: '```markdown\n# second\n```' }),
  } });
  await page.click('[data-id="run:r1"]');
  await page.click('#runEntries [data-doc="plan-v2"]');
  assert.equal(page.text('#readerPath'), 'Write plan');
  assert.equal(page.$('#readerTitle').title, 'C:/docs/r1-plan-v2.md');
  assert.match(page.text('#readerMeta'), /^Opus high · /);
  assert.equal(page.text('#readerBody h1'), 'second', 'the fence around a plan is not part of it');
  const select = page.$('#readerVersion');
  assert.deepEqual([texts(page, '#readerVersion option'), select.value], [['v1', 'v2 (current)'], 'plan-v2']);
  select.value = 'plan-v1';
  select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.click('#readerTitle');
  assert.equal(page.text('#readerBody'), 'first');
  assert.equal(texts(page, '#readerPath li').length, 1);

  openReader({ kind: 'request', runId: 'r1' });
  assert.deepEqual(texts(page, '#readerPath li'), ['Write plan', 'Request']);
  await page.click('#readerPath button');
  assert.deepEqual([texts(page, '#readerPath li'), page.text('#readerBody')], [['Write plan'], 'first']);
});

test('a document that cannot be read says why', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun()], replies: { [PLAN]: () => ({ status: 404, body: { error: 'gone <b>' } }) } });
  await page.click('[data-id="run:r1"]');
  await page.click('#runEntries [data-doc]');
  assert.equal(page.text('#readerBody'), 'The document could not be read: gone <b>');
  await page.key('Escape');
  page.reply(PLAN, () => ({ text: 'here' }));
  await page.click('#runEntries [data-doc]');
  assert.equal(page.text('#readerBody'), 'here');
});

test('markup in a document is text', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const run = sddRun();
  run.artifacts = [planDoc(1, { id: evil, file: evil }), planDoc(2, { file: evil })];
  Object.assign(run.steps.approve.pause!, { artifactId: evil });
  for (const node of run.definition.nodes) node.label = evil;
  const page = await openRoutines({ language: 'en', runs: [run], replies: {
    [`/api/flows/artifacts/r1/${encodeURIComponent(evil)}`]: () => ({ text: `# ${evil}\n\n# ${evil}\n\n# ${evil}` }),
  } });
  await page.click('[data-id="run:r1"]');
  await page.click('#runEntries [data-doc]');
  assert.equal(page.text('#readerToc a'), evil);
  assert.equal(page.text('#readerTitle'), evil);
  await page.click('#readerRaw');
  assert.equal(page.$('#readerBody pre').textContent, `# ${evil}\n\n# ${evil}\n\n# ${evil}`);
  openReader({ kind: 'answer', runId: 'r1', at: 0 });
  assert.equal(page.text('#readerPath button'), evil);
  assert.equal(page.document.querySelectorAll('#reader img, #runDock img').length, 0);
});

test('a path is copied, or it says that the browser refused', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun()], replies: { [PLAN]: () => ({ text: 'x' }) } });
  await page.click('[data-id="run:r1"]');
  await page.click('#runEntries [data-doc]');
  const copied: string[] = [];
  let refuses = true;
  Object.defineProperty(page.window.navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => {
    if (refuses) throw new Error('not allowed');
    copied.push(text);
  } } });
  await page.click('#readerCopy');
  assert.equal(page.text('#readerCopy'), 'Could not copy');
  refuses = false;
  await page.click('#readerCopy');
  assert.equal(page.text('#readerCopy'), 'Copied');
  assert.deepEqual(copied, ['plan-v1.md']);
});

test('an answer opens in the reader, as written too', async () => {
  const at = Date.now() - 60_000;
  const run = endedRun({ questions: [questionOf('q1', { at, answer: '**first**' }), questionOf('q2', { at: at + 1, answer: '**second** <img src=x>' })] });
  const page = await openRoutines({ language: 'en', runs: [run] });
  await page.click('[data-id="run:r1"]');
  await page.click('#runEntries [data-reply="q2"]');
  assert.equal(page.text('#readerPath'), 'Answer');
  assert.match(page.text('#readerMeta'), /^Opus high · /);
  assert.equal(page.text('#readerBody strong'), 'second');
  assert.equal(page.$('#readerBody img'), null);
  await page.click('#readerRaw');
  assert.equal(page.$('#readerBody pre').textContent, '**second** <img src=x>');
  await page.key('Escape');
  await page.click('#runEntries [data-reply="q1"]');
  assert.equal(page.text('#readerBody strong'), 'first');
});
