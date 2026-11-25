import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8');

test('the phone layout keeps the workflow panel visible and truncates long rows', () => {
  const phone = html.indexOf('@media (max-width: 768px)');
  assert.ok(phone >= 0);
  assert.doesNotMatch(html.slice(phone), /\.workflows-panel\s*\{[^}]*display:\s*none/);
  assert.match(html, /\.workflows-panel\[hidden\] \{ display: none; \}/);
  for (const selector of ['wf-name', 'wf-session', 'wf-labels', 'wf-done']) {
    const rule = html.match(new RegExp(`\\.${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    assert.match(rule, /overflow: hidden;/);
    assert.match(rule, /text-overflow: ellipsis;/);
    assert.match(rule, /white-space: nowrap;/);
  }
});

test('workflow lines truncate left text and reserve space for right-hand values', () => {
  const left = html.match(/\.wf-line > span:first-child\s*\{([^}]*)\}/)?.[1] ?? '';
  const right = html.match(/\.wf-line > span:last-child\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(left, /min-width: 0;/);
  assert.match(left, /flex: 1 1 auto;/);
  assert.match(left, /overflow: hidden;/);
  assert.match(left, /text-overflow: ellipsis;/);
  assert.match(left, /white-space: nowrap;/);
  assert.match(right, /flex-shrink: 0;/);

  const { ctx, panel } = load({ workflows: [running] });
  ctx.renderWorkflows(NOW);
  assert.match(panel.innerHTML, /<div class="wf-line"><span>Backend law .*?<\/span><span>19\/21 · 58m<\/span><\/div>/);
  assert.match(panel.innerHTML, /<div class="wf-line"><span><span class="wf-labels">.*?<\/span><\/span><span><span [^>]+>2\.9M out<\/span><\/span><\/div>/);
});

function load(opts: { sessions?: Record<string, any>; workflows?: any[]; noWorkflowState?: boolean } = {}) {
  const start = html.indexOf('  function formatTokens(n) {');
  const end = html.indexOf('  function bindSessionCards(el) {');
  assert.ok(start > 0 && end > start, 'anchors not found');
  const sessions = opts.sessions ?? {};
  const list = { innerHTML: '' };
  const panel = { innerHTML: '', hidden: true };
  const state: Record<string, any> = { sessions, selectedSession: null, unread: {}, closeArmed: null };
  if (!opts.noWorkflowState) {
    state.workflows = opts.workflows ?? [];
    state.workflowChips = {};
  }
  const ctx: Record<string, any> = {
    $: (sel: string) => (sel === '#sessionsList' ? list : sel === '#workflowsPanel' ? panel : null),
    state,
    getOrderedSessionIds: () => Object.keys(sessions),
    sessionDisplayName: (s: any) => s.name,
    closeStep: () => 'arm',
    bindSessionCards: () => {},
    updateImageUI: () => {},
    esc: (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end), ctx);
  return { ctx, list, panel };
}

const text = (s: string) =>
  s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

const card = (id: string, name = id) => ({ id, name, status: 'idle', connectedAt: 0, cwd: 'C:\\w\\app' });

const NOW = new Date(2026, 10, 25, 13, 0).getTime();
const at = (h: number, m: number) => new Date(2026, 10, 25, h, m).getTime();
const running = {
  runId: 'wf_a-1', name: 'law-secretary-demo-build', status: 'running', sessionId: 's1', session: 'meeting-notes-b4',
  phases: [{ title: 'Backend core', started: 18, finished: 18 }, { title: 'Backend law', started: 3, finished: 1 }, { title: 'Frontend', started: 0, finished: 0 }, { title: 'Demo', started: 0, finished: 0 }],
  currentPhase: 'Backend law', agentsStarted: 21, agentsFinished: 19, runningLabels: ['T10 implement', 'T11 review'],
  outputTokens: 2_912_000, cacheReadTokens: 10, cacheCreationTokens: 5, targetRepo: 'C:\\workspace\\law-secretary', startedAt: NOW - 58 * 60_000,
};
const finished = (o: object) => ({
  runId: 'wf_f-1', name: 'f', status: 'completed', sessionId: 's1', session: 'meeting-notes-b4',
  phases: [], agentsStarted: 3, agentsFinished: 3, runningLabels: [], ...o,
});

test('a session with a running workflow gets a chip, others do not', () => {
  const { ctx, list } = load({
    sessions: { s1: card('s1'), s2: card('s2') },
    workflows: [running, { ...running, runId: 'wf_b-2', status: 'completed', agentsStarted: 5, agentsFinished: 5 }],
  });
  ctx.renderSessions();
  const [s1, s2] = list.innerHTML.split('data-id="s2"');
  assert.ok(s1.includes('<span class="workflow-chip" title="law-secretary-demo-build">⚙ 1 · 19/21</span>'), s1);
  assert.doesNotMatch(s2, /workflow-chip/);
});

test('cards re-render only when a chip changes', () => {
  const { ctx } = load({ sessions: { s1: card('s1') } });
  let calls = 0;
  ctx.renderSessions = () => { calls++; };
  ctx.applyWorkflows([running]);
  assert.equal(calls, 1);
  ctx.applyWorkflows([{ ...running, outputTokens: 3_000_000 }]);
  assert.equal(calls, 1);
  ctx.applyWorkflows([]);
  assert.equal(calls, 2);
});

test('the token chip test context without state.workflows still renders', () => {
  const { ctx, list } = load({ sessions: { s1: card('s1') }, noWorkflowState: true });
  ctx.renderSessions();
  assert.match(list.innerHTML, /session-card/);
  assert.doesNotMatch(list.innerHTML, /workflow-chip/);
});

test('a running row shows name, target guess, phase, progress, labels and tokens', () => {
  const { ctx, panel } = load({ workflows: [running] });
  ctx.renderWorkflows(NOW);
  const t = text(panel.innerHTML);
  assert.match(t, /Workflows/);
  assert.match(t, /law-secretary-demo-build/);
  assert.match(t, /meeting-notes-b4 → law-secretary \(guess\)/);
  assert.match(t, /Backend law 2\/4 phases/);
  assert.match(t, /19\/21 · 58m/);
  assert.match(t, /▶ T10 implement · T11 review/);
  assert.match(t, /2\.9M out/);
  assert.match(panel.innerHTML, /title="C:\\workspace\\law-secretary"/);
  assert.match(panel.innerHTML, /title="cache read 10, cache creation 5"/);
  assert.match(panel.innerHTML, /width:90%/);
  assert.match(panel.innerHTML, /data-session-id="s1"/);
  assert.equal(panel.hidden, false);
});

test('a row shows the dashboard name of a known session', () => {
  const { ctx, panel } = load({ sessions: { s1: { id: 's1', name: 'renamed' } }, workflows: [running] });
  ctx.renderWorkflows(NOW);
  const t = text(panel.innerHTML);
  assert.match(t, /renamed → law-secretary \(guess\)/);
  assert.doesNotMatch(t, /meeting-notes-b4/);
});

const rows = (s: string) => s.match(/<div class="wf-row wf-done"[^>]*>.*?<\/div>/g) ?? [];

test('finished rows: exact text, same order as the CLI; at most five', () => {
  const four = [
    finished({ runId: 'wf_a-1', name: 'done-a', durationMs: 41 * 60_000, finishedAt: at(12, 41) }),
    finished({ runId: 'wf_b-1', name: 'fail-b', status: 'failed', durationMs: 4600, finishedAt: at(12, 57), error: 'Error: boom\nat x' }),
    finished({ runId: 'wf_c-1', name: 'kill-c', status: 'killed', startedAt: at(12, 56) - 3000, finishedAt: at(12, 56) }),
    finished({ runId: 'wf_d-1', name: 'stop-d', status: 'stopped', startedAt: at(12, 56) - 3000, finishedAt: at(12, 56) }),
  ];
  const { ctx, panel } = load({ workflows: four });
  ctx.renderWorkflows(NOW);
  const r = rows(panel.innerHTML);
  assert.equal(r.length, 4);
  assert.deepEqual(r.map(text), ['✓ done-a · 12:41 · 41m', '✗ fail-b · 12:57 · 5s', '■ kill-c · 12:56 · 3s · killed', '■ stop-d · 12:56 · 3s · stopped']);
  assert.match(r[1], /title="✗ fail-b · 12:57 · 5s · Error: boom"/);
  for (const row of r) assert.match(row, /data-session-id="s1"/);

  const seven = Array.from({ length: 7 }, (_, i) => finished({ runId: `wf_${i}-1`, name: `n${i}`, durationMs: 1000, finishedAt: at(12, i) }));
  const many = load({ workflows: seven });
  many.ctx.renderWorkflows(NOW);
  assert.equal(rows(many.panel.innerHTML).length, 5);
});

test('finished rows older than 12 h are not shown', () => {
  const { ctx, panel } = load({ workflows: [finished({ durationMs: 1000, finishedAt: NOW - 13 * 60 * 60 * 1000 })] });
  ctx.renderWorkflows(NOW);
  assert.equal(panel.hidden, true);
  assert.equal(panel.innerHTML, '');
});

test('no target, no labels, no tokens, no phases leave those parts out', () => {
  const bare = { ...running, targetRepo: undefined, runningLabels: [], outputTokens: undefined, cacheReadTokens: undefined, cacheCreationTokens: undefined, phases: [], currentPhase: undefined };
  const { ctx, panel } = load({ workflows: [bare] });
  ctx.renderWorkflows(NOW);
  const t = text(panel.innerHTML);
  assert.match(t, /meeting-notes-b4/);
  assert.doesNotMatch(t, /→/);
  assert.doesNotMatch(t, /▶/);
  assert.doesNotMatch(t, / out/);
  assert.doesNotMatch(t, /phases/);
  assert.match(t, /19\/21 · 58m/);
});

test('a just-launched run without a start time leaves the duration out', () => {
  const fresh = { ...running, agentsStarted: 0, agentsFinished: 0, phases: [], runningLabels: [], startedAt: undefined };
  const { ctx, panel } = load({ workflows: [fresh] });
  ctx.renderWorkflows(NOW);
  const t = text(panel.innerHTML);
  assert.match(t, /0\/0/);
  assert.doesNotMatch(t, /0\/0 · /);
  assert.doesNotMatch(panel.innerHTML, /NaN/);
  assert.match(panel.innerHTML, /width:0%/);
});

test('formatClock', () => {
  const { ctx } = load();
  assert.equal(ctx.formatClock(at(9, 5)), '09:05');
  assert.equal(ctx.formatClock(undefined), '');
  assert.equal(ctx.formatClock(Number.NaN), '');
  assert.equal(ctx.formatClock('5'), '');
});

test('formatDuration', () => {
  const { ctx } = load();
  const cases: Array<[unknown, string]> = [
    [undefined, ''], [null, ''], [-1, ''], [Number.NaN, ''], ['5', ''],
    [0, '0s'], [4600, '5s'], [59_499, '59s'], [59_500, '1m'], [12 * 60_000 + 30_000, '12m'],
    [3_600_000, '1h 0m'], [6_566_009, '1h 49m'],
  ];
  for (const [i, o] of cases) assert.equal(ctx.formatDuration(i), o, String(i));
});

test('an empty list hides the panel', () => {
  const { ctx, panel } = load({ workflows: [] });
  panel.hidden = false;
  panel.innerHTML = 'old';
  ctx.renderWorkflows(NOW);
  assert.equal(panel.hidden, true);
  assert.equal(panel.innerHTML, '');
});

test('names and labels are escaped', () => {
  const { ctx, panel } = load({ workflows: [{ ...running, name: '<b>x</b>', runningLabels: ['<i>y</i>'] }] });
  ctx.renderWorkflows(NOW);
  assert.match(panel.innerHTML, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.match(panel.innerHTML, /&lt;i&gt;y&lt;\/i&gt;/);
  assert.doesNotMatch(panel.innerHTML, /<b>x/);
});

test('quotes in workflow text cannot leave an attribute', () => {
  const { ctx, panel, list } = load({
    sessions: { s1: card('s1') },
    workflows: [
      { ...running, name: 'a"b', targetRepo: 'C:\\q"x' },
      finished({ runId: 'wf_e-1', name: 'f', status: 'failed', finishedAt: at(12, 57), durationMs: 4600, error: 'bad "x" onmouseover="alert(1)"' }),
    ],
  });
  ctx.renderWorkflows(NOW);
  ctx.renderSessions();
  assert.doesNotMatch(panel.innerHTML, /onmouseover="/);
  assert.doesNotMatch(list.innerHTML, /onmouseover="/);
  assert.match(list.innerHTML, /<span class="workflow-chip" title="a&quot;b">/);
  assert.match(panel.innerHTML, /title="C:\\q&quot;x"/);
  assert.match(panel.innerHTML, /title="✗ f · 12:57 · 5s · bad &quot;x&quot; onmouseover=&quot;alert\(1\)&quot;"/);
});
