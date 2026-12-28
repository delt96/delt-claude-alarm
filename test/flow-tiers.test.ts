import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlanTasks } from '../src/flow/tasks.js';
import { higherTier, markFormatLine, markWord, markWords, matches, taskFacts, tierFor } from '../src/flow/tiers.js';
import type { ImplementSetup, TierSetup } from '../src/flow/types.js';

const setup: TierSetup = {
  order: ['하', '중', '상'],
  rules: [
    { tier: '상', when: [[{ kind: 'files', op: 'gte', value: 5 }], [{ kind: 'deps', op: 'gte', value: 3 }]] },
    { tier: '하', when: [[{ kind: 'files', op: 'eq', value: 1 }, { kind: 'deps', op: 'eq', value: 0 }]] },
  ],
  rest: '중',
  roles: {},
};

test('conditions OR groups and AND within a group', () => {
  assert.equal(tierFor(setup, { files: 6, deps: 0, marks: [] }), '상');
  assert.equal(tierFor(setup, { files: 1, deps: 3, marks: [] }), '상');
  assert.equal(tierFor(setup, { files: 1, deps: 0, marks: [] }), '하');
  assert.equal(tierFor(setup, { files: 1, deps: 1, marks: [] }), '중');
  assert.equal(tierFor(setup, { files: null, deps: 0, marks: [] }), '중');

  const facts = { files: 6, deps: 0, marks: [] };
  const lowerRule = { tier: '하', when: [[{ kind: 'deps', op: 'lte', value: 0 }]] } satisfies TierSetup['rules'][number];
  assert.equal(tierFor({ ...setup, rules: [...setup.rules, lowerRule] }, facts), '상');
  assert.equal(tierFor({ ...setup, rules: [lowerRule, ...setup.rules] }, facts), '하');
  assert.equal(matches([], facts), false);
});

test('a mark condition matches a word written by the plan', () => {
  const facts = { files: null, deps: 0, marks: ['화면'] };
  assert.equal(matches([[{ kind: 'mark', word: '화면' }]], facts), true);
  assert.equal(matches([[{ kind: 'mark', word: '화면' }]], { ...facts, marks: ['보안'] }), false);
  assert.equal(matches([[{ kind: 'mark', word: '종류: 화면' }]], facts), true);
  assert.equal(matches([[{ kind: 'mark', word: 'API' }]], { ...facts, marks: ['종류：\u200Bapi\u2060'] }), true);
  assert.equal(markWord('종류: 세부：\u200B\u3000화면\u2060'), '화면');
});

test('a plan without 의존 lines counts the task before as one dependency', () => {
  const result = parsePlanTasks([
    '### T1: 첫 작업', '완료 조건: 끝',
    '### T2: 둘째 작업', '완료 조건: 끝',
    '### T3: 셋째 작업', '파일: src/a.ts, src/b.ts', '표시: 화면', '완료 조건: 끝',
    '### T4: 넷째 작업', '의존: T1, T2', '완료 조건: 끝',
    '### T5: 다섯째 작업', '의존: 없음', '파일: 없음', '완료 조건: 끝',
  ].join('\n'));
  assert.ok(result.ok);
  const { tasks } = result;
  assert.deepEqual(taskFacts(tasks, tasks[0]), { files: null, deps: 0, marks: [] });
  assert.deepEqual(taskFacts(tasks, tasks[2]), { files: 2, deps: 1, marks: ['화면'] });
  assert.equal(taskFacts(tasks, tasks[3]).deps, 2);
  assert.deepEqual(taskFacts(tasks, tasks[4]), { files: 0, deps: 0, marks: [] });
});

test('higherTier walks the order and stops at the top', () => {
  assert.equal(higherTier(setup, '하'), '중');
  assert.equal(higherTier(setup, '중'), '상');
  assert.equal(higherTier(setup, '상'), null);
});

test('markWords collects tier and helper words once', () => {
  const implement: ImplementSetup = {
    mode: 'sequential',
    tiers: {
      ...setup,
      rules: [
        { tier: '상', when: [[{ kind: 'mark', word: '종류: 화면' }, { kind: 'files', op: 'gte', value: 5 }], [{ kind: 'mark', word: '보안' }]] },
        { tier: '하', when: [[{ kind: 'mark', word: '화면' }]] },
      ],
    },
    helpers: [{ when: [[{ kind: 'mark', word: '분야： 보안' }, { kind: 'mark', word: '문서' }]], roles: [], task: '도움' }],
  };
  assert.deepEqual(markWords(implement), ['화면', '보안', '문서']);
  assert.deepEqual(markWords(undefined), []);
});

const HARD = '여러 부분의 동작이 얽히거나 상태 변화·동시 실행·데이터 손실을 다루는 작업은';
const SIMPLE = '문구나 설정처럼 정해진 대로 고치면 되는 작업은';

test('marks 어려움 and 단순 bring their rule into the plan brief', () => {
  const rule = (...words: string[]) => markFormatLine(words).split('이 줄을 넣지 않는다.')[1];
  assert.equal(rule('어려움', '단순'), ` ${HARD} 어려움, ${SIMPLE} 단순으로 적는다. 나머지 작업에는 이 낱말들을 적지 않는다.`);
  assert.equal(rule('화면', '단순', '어려움'), rule('어려움', '단순'));
  assert.equal(rule('Hard', 'simple'), ` ${HARD} Hard, ${SIMPLE} simple로 적는다. 나머지 작업에는 이 낱말들을 적지 않는다.`);
  assert.equal(rule('어려움'), ` ${HARD} 어려움으로 적는다. 나머지 작업에는 이 낱말을 적지 않는다.`, 'nothing about a word the rules do not use');
});

test('other words keep the line as it was', () => {
  assert.equal(
    markFormatLine(['화면', '보안']),
    '각 작업에 해당하면 `표시:` 줄을 넣는다. 다음 낱말 중 이 작업에 맞는 것을 쉼표로 적는다(`표시: 화면`): 화면, 보안. 맞는 낱말이 없으면 이 줄을 넣지 않는다.',
  );
});
