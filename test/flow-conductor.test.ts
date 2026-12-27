import './isolate-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONDUCTOR_SCHEMAS, STREAK_MAX, conductorBrief, parseNext, parseRulings, streakCount } from '../src/flow/conductor.js';
import type { ConductorEntry, FlowRun } from '../src/flow/types.js';
import { emptyStep, linearDef } from './helpers/flow-engine-fixture.js';

const spot = { nodeId: 'implement', taskId: 'T1', kind: 'failure' } as const;
const entry = (at: number, over: Partial<ConductorEntry> = {}): ConductorEntry => ({
  ...spot, at, decision: `결정 ${at}`, reason: `이유 ${at}`, by: 'claude-m low', applied: 'auto', ...over,
});

function runWith(log: ConductorEntry[]): FlowRun {
  const definition = linearDef('flow', [{ id: 'implement', kind: 'implement' }]);
  return {
    id: 'run', rev: 0, defId: definition.id, defName: '흐름 이름', definition, instruction: '작업 지시',
    repoId: 'repo', repoKey: 'repo', docDirId: 'docs', status: 'running', current: 'implement',
    steps: { implement: emptyStep('implement', { startedAt: 50 }) }, conductor: { log },
    artifacts: [], chat: [], decisions: [], pauseSeq: 0, createdAt: 0, updatedAt: 50,
  };
}

const fix = { id: 'F1', action: 'fix', reason: '고친다', dupOf: '' };
const keep = { id: 'F2', action: 'keep', reason: '둔다', dupOf: '' };
const answer = (...rulings: unknown[]) => ({ rulings, summary: '판정 요약' });

test('parseRulings needs every id exactly once', () => {
  const ids = ['F1', 'F2'];
  assert.deepEqual(parseRulings(answer(fix, keep), ids), {
    rulings: [{ id: 'F1', action: 'fix', reason: '고친다' }, { id: 'F2', action: 'keep', reason: '둔다' }], summary: '판정 요약',
  });
  assert.equal(parseRulings(answer(fix), ids), null);
  assert.equal(parseRulings(answer(fix, { ...keep, id: 'F3' }), ids), null);
  assert.equal(parseRulings(answer(fix, fix, keep), ids), null);
});

test('parseNext accepts only the allowed decisions', () => {
  const value = { decision: 'retry', reason: '다시 시도' };
  assert.deepEqual(parseNext(value, ['retry', 'person']), value);
  assert.equal(parseNext(value, ['person']), null);
  assert.equal(parseNext({ ...value, reason: 1 }, ['retry']), null);
});

test('conductorBrief carries the log only on a fresh thread', () => {
  const run = runWith(Array.from({ length: 21 }, (_, i) => entry(i + 1)));
  const start = '지휘 단계다. 이 흐름 실행의 판단을 맡는다. 파일을 만들거나 고치지 않는다. 묻는 것에 정해진 형식으로만 답한다.';
  const question = '# 물음: 다음 수';
  const fresh = conductorBrief(run, 'failure', question, { fresh: true, photos: '' });
  const resumed = conductorBrief(run, 'failure', question, { fresh: false, photos: '' });
  for (const brief of [fresh, resumed]) {
    assert.ok(brief.startsWith(start));
    assert.match(brief, /# 물음: 다음 수[\s\S]+# 답 형식[\s\S]+decision[\s\S]+reason/);
  }
  assert.match(fresh, /# 흐름 실행[\s\S]+흐름 이름[\s\S]+작업 지시[\s\S]+implement/);
  assert.match(fresh, /# 지금까지의 판단\n- \[failure\] 결정 2 — 이유 2/);
  assert.match(fresh, /- \[failure\] 결정 21 — 이유 21/);
  assert.doesNotMatch(fresh, /결정 1 — 이유 1\n/);
  assert.doesNotMatch(resumed, /# 흐름 실행|# 지금까지의 판단|이유 21/);
});

test('conductorBrief puts the photos after the run, before the repositories, and after its role on a thread that goes on', () => {
  const photos = '# 붙인 사진\n- 사진 1: /p/a.png';
  const run = { ...runWith([]), repos: [{ repoId: 'a' }, { repoId: 'b' }] } as unknown as FlowRun;
  const fresh = conductorBrief(run, 'failure', '# 물음: 다음 수', { fresh: true, photos });
  const resumed = conductorBrief(run, 'failure', '# 물음: 다음 수', { fresh: false, photos });
  assert.ok(fresh.includes(`지금 노드: implement\n\n${photos}\n\n# 참여 저장소\n`), fresh);
  assert.ok(resumed.includes(`정해진 형식으로만 답한다.\n\n${photos}\n\n# 물음: 다음 수`), resumed);
});

test('streakCount counts auto decisions at the same spot since the run started or the last person decision', () => {
  const log = [entry(1), entry(2), entry(3, { applied: 'person' }), entry(4),
    entry(5, { taskId: 'T2', applied: 'person' }), entry(6, { nodeId: 'other' }), entry(7, { kind: 'review_exhausted' }),
    entry(8, { taskId: undefined }), entry(9, { applied: 'opinion' }), entry(10, { applied: 'failed' }), entry(51)];
  assert.equal(STREAK_MAX, 3);
  assert.equal(streakCount(runWith(log.slice(0, 2)), spot), 2);
  assert.equal(streakCount(runWith(log), spot), 2);
  assert.equal(streakCount(runWith(log), { nodeId: spot.nodeId, kind: spot.kind }), 1);
});

test('parseRulings accepts a duplicate kept under its representative', () => {
  const duplicate = { ...keep, dupOf: 'F1' };
  const ids = ['F1', 'F2'];
  assert.deepEqual(parseRulings(answer(duplicate, fix), ids), {
    rulings: [duplicate, { id: 'F1', action: 'fix', reason: '고친다' }], summary: '판정 요약',
  });
  assert.equal(parseRulings(answer(fix, { ...duplicate, action: 'fix' }), ids), null);
  assert.equal(parseRulings(answer(fix, { ...duplicate, dupOf: 'F2' }), ids), null);
  assert.equal(parseRulings(answer(fix, { ...duplicate, dupOf: 'F3' }), ids), null);
  assert.equal(parseRulings(answer({ ...fix, action: 'keep', dupOf: 'F3' }, duplicate, { ...fix, id: 'F3' }), [...ids, 'F3']), null);
});

test('the schemas follow the strict structured output rules', () => {
  type Schema = { type: string; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; items?: Schema };
  function check(schema: Schema) {
    if (schema.type === 'object') {
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual([...(schema.required ?? [])].sort(), Object.keys(schema.properties!).sort());
      Object.values(schema.properties!).forEach(check);
    }
    if (schema.type === 'array') {
      assert.ok(schema.items);
      check(schema.items);
    }
  }
  assert.deepEqual(Object.keys(CONDUCTOR_SCHEMAS).sort(), ['brief', 'findings', 'next']);
  assert.deepEqual(CONDUCTOR_SCHEMAS.findings.properties.rulings.items.properties.action.enum, ['fix', 'keep', 'ask']);
  Object.values(CONDUCTOR_SCHEMAS).forEach(check);
});
