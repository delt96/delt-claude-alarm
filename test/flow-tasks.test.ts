import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveDeps, filesOverlap, parsePlanTasks, PLAN_TASK_FORMAT, planTaskFormat, wholeAsOneTask } from '../src/flow/tasks.js';

const simplePlan = '### T1: 준비\n설정 파일을 작성한다.\n완료 조건: 설정을 읽을 수 있다.';

function parseErrors(markdown: string, repoIds?: string[]) {
  const result = parsePlanTasks(markdown, repoIds);
  if (result.ok) assert.fail('Expected the plan to be rejected');
  return result.errors;
}

test('parses three tasks in document order, with the same result for CRLF', () => {
  const markdown = [
    '계획 소개',
    '### T3: 준비',
    '',
    '- 설정을 작성한다.',
    '- 설정을 읽는다.',
    '완료 조건: 설정을 읽을 수 있다.',
    '',
    '### T1: 구현',
    '완료 조건: 기능이 동작한다.',
    '### T12: 검증',
    '  첫 줄의 들여쓰기를 유지한다.',
    '완료 조건: 테스트가 통과한다.',
  ].join('\n');
  const expected = {
    ok: true,
    tasks: [
      { id: 'T3', title: '준비', body: '- 설정을 작성한다.\n- 설정을 읽는다.', done: '설정을 읽을 수 있다.' },
      { id: 'T1', title: '구현', body: '', done: '기능이 동작한다.' },
      { id: 'T12', title: '검증', body: '  첫 줄의 들여쓰기를 유지한다.', done: '테스트가 통과한다.' },
    ],
  };
  assert.deepEqual(parsePlanTasks(markdown), expected);
  assert.deepEqual(parsePlanTasks(markdown.replaceAll('\n', '\r\n')), expected);
});

test('recognizes nonbreaking and ideographic spaces and fullwidth delimiters', () => {
  const markdown = '\u3000###\u00A0T1\u3000：\u00A0제목：세부\u3000\n'
    + '본문\u00A0내용\n\u00A0완료\u3000조건\u00A0：\u3000값：세부\u00A0';
  assert.deepEqual(parsePlanTasks(markdown), {
    ok: true,
    tasks: [{ id: 'T1', title: '제목：세부', body: '본문\u00A0내용', done: '값：세부' }],
  });
});

test('keeps non-task headings in the current body and ignores preamble headings', () => {
  const body = '## T1: 본문\n#### T2: 본문\n### 참고';
  assert.deepEqual(parsePlanTasks(`### 소개\n## T8: 소개\n### T1: 제목\n${body}\n완료 조건: 확인`), {
    ok: true,
    tasks: [{ id: 'T1', title: '제목', body, done: '확인' }],
  });
});

test('keeps fenced samples in the body and ignores their headings and completion conditions', () => {
  const samples = [
    '```md', '### T9: 예제', '완료 조건: 예제', '~~~', '```',
    '~~~md', '### t9: 예제', '완료 조건: 예제', '```', '~~~',
  ].join('\n');
  assert.deepEqual(parsePlanTasks(`### T1: 제목\n${samples}\n완료 조건: 실제 조건`), {
    ok: true,
    tasks: [{ id: 'T1', title: '제목', body: samples, done: '실제 조건' }],
  });
  assert.deepEqual(parseErrors(`### T1: 제목\n${samples}`).map(({ line }) => line), [1]);
});

test('rejects an empty task list', () => {
  for (const markdown of ['', ' \u200B\n', '# 계획\n### 개요\n소개']) {
    assert.ok(parseErrors(markdown).length > 0);
  }
});

test('rejects a duplicate ID and identifies its second heading', () => {
  const errors = parseErrors(`${simplePlan}\n### T1: 다시 구현\n완료 조건: 구현 완료`);
  assert.deepEqual(errors.map(({ line }) => line), [4]);
  assert.match(errors[0].message, /T1/);
});

test('rejects a task without a completion condition and locates its heading', () => {
  assert.deepEqual(parseErrors('소개\n### T1: 제목\n본문').map(({ line }) => line), [2]);
});

test('rejects empty, whitespace-only and zero-width completion conditions', () => {
  for (const value of ['', ' \t\u00A0\u3000', '\u200B']) {
    const errors = parseErrors(`### T1: 제목\n본문\n완료 조건:${value}`);
    assert.deepEqual(errors.map(({ line }) => line), [3]);
  }
});

test('rejects a mixed plan and reports each malformed task heading', () => {
  const errors = parseErrors(`${simplePlan}\n### T2 제목\n완료 조건: 확인\n### t1: x\n완료 조건: 확인`);
  assert.deepEqual(errors.map(({ line }) => line), [4, 6]);
  assert.ok(errors.every(({ message }) => message.length > 0));
});

test('rejects a task heading without a title', () => {
  assert.deepEqual(parseErrors('### T1: \u200B\n완료 조건: 확인').map(({ line }) => line), [1]);
});

test('unwraps a single response fence and preserves original line numbers', () => {
  const expected = {
    ok: true,
    tasks: [{ id: 'T1', title: '준비', body: '설정 파일을 작성한다.', done: '설정을 읽을 수 있다.' }],
  };
  for (const language of ['markdown', 'md', '', 'Markdown', 'MD']) {
    assert.deepEqual(parsePlanTasks(`\n\u3000\n\`\`\`${language}\n${simplePlan}\n\`\`\`\n`), expected);
  }
  const errors = parseErrors(`\n\`\`\`markdown\n${simplePlan}\n### T2 제목\n\`\`\`\n`);
  assert.deepEqual(errors.map(({ line }) => line), [6]);
});

test('unwraps only the outer fence, keeping nested examples literal', () => {
  const sample = '```md\n### T9: 예제\n완료 조건: 예제\n```';
  assert.deepEqual(parsePlanTasks(`\`\`\`\`markdown\n${simplePlan}\n${sample}\n\`\`\`\``), {
    ok: true,
    tasks: [{ id: 'T1', title: '준비', body: `설정 파일을 작성한다.\n${sample}`, done: '설정을 읽을 수 있다.' }],
  });
});

test('keeps both tasks when the first task contains a code block inside the response fence', () => {
  const sample = '```bash\nnpm test\n```';
  const markdown = ['```markdown', '### T1: a', sample, '완료 조건: x', '### T2: b', '완료 조건: y', '```'].join('\n');
  assert.deepEqual(parsePlanTasks(markdown), {
    ok: true,
    tasks: [
      { id: 'T1', title: 'a', body: sample, done: 'x' },
      { id: 'T2', title: 'b', body: '', done: 'y' },
    ],
  });
});

test('keeps all three tasks when the middle task contains a code block inside the response fence', () => {
  const sample = '```bash\nnpm test\n```';
  const markdown = [
    '```markdown', '### T1: a', '완료 조건: x', '### T2: b', sample, '완료 조건: y',
    '### T3: c', '완료 조건: z', '```',
  ].join('\n');
  assert.deepEqual(parsePlanTasks(markdown), {
    ok: true,
    tasks: [
      { id: 'T1', title: 'a', body: '', done: 'x' },
      { id: 'T2', title: 'b', body: sample, done: 'y' },
      { id: 'T3', title: 'c', body: '', done: 'z' },
    ],
  });
});

test('reports the original line of a duplicate ID after stripping the response fence', () => {
  const markdown = `\`\`\`md\n${simplePlan}\n\`\`\`\n### T2: 실제 작업\n완료 조건: 확인\n\`\`\`\n${simplePlan}\n\`\`\``;
  const errors = parseErrors(markdown);
  assert.deepEqual(errors.map(({ line }) => line), [9]);
  assert.match(errors[0].message, /T1/);
});

test('describes the task heading and completion condition in the writing instruction', () => {
  assert.match(PLAN_TASK_FORMAT, /### T<번호>: 제목/);
  assert.match(PLAN_TASK_FORMAT, /완료 조건:/);
});

test('uses the entire input as a single fallback task', () => {
  const text = `\n${simplePlan.replaceAll('\n', '\r\n')}\n  `;
  const tasks = wholeAsOneTask(text);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, 'T1');
  assert.equal(tasks[0].body, text);
  assert.equal(tasks[0].done, '');
});

test('an unclosed fence reports its opening line before it can hide later tasks', () => {
  const plan = ['### T1: First', '완료 조건: done', '~~~ts', '### T2: Second', '완료 조건: done'].join('\n');
  const parsed = parsePlanTasks(plan);
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.deepEqual(parsed.errors.map((e) => e.line), [3]);
});

test('parses 의존 and 파일 lines and leaves them out of the body', () => {
  const r = parsePlanTasks('### T1: 가\n본문\n파일: `./src/a.ts`, src\\b.ts\n의존: 없음\n완료 조건: 끝\n### T2: 나\n의존: T1\n파일: 없음\n완료 조건: 끝');
  assert.ok(r.ok);
  assert.deepEqual(r.tasks.map((t) => [t.deps, t.files, t.body]), [[[], ['src/a.ts', 'src/b.ts'], '본문'], [['T1'], [], '']]);
});

test('parses a 표시 line into marks and leaves it out of the body', () => {
  for (const line of ['표시: 화면, 보안', '표시:\u3000화면，\u00A0보안', '표시 ： 종류: 화면, 분야：\u2060보안, \u200B']) {
    const r = parsePlanTasks(`${simplePlan}\n${line}`);
    assert.ok(r.ok);
    assert.deepEqual(r.tasks[0].marks, ['화면', '보안']);
    assert.equal(r.tasks[0].body, '설정 파일을 작성한다.');
  }

  const sample = '```md\n표시: 예제\n```';
  const r = parsePlanTasks(`${simplePlan}\n${sample}\n표시: 화면\n표시: 보안`);
  assert.ok(r.ok);
  assert.deepEqual(r.tasks[0].marks, ['화면']);
  assert.equal(r.tasks[0].body, `설정 파일을 작성한다.\n${sample}\n표시: 보안`);
});

test('an empty 표시 line is not an error', () => {
  for (const line of ['표시:', '표시: \u200B']) {
    const r = parsePlanTasks(`${simplePlan}\n${line}`);
    assert.ok(r.ok);
    assert.equal('marks' in r.tasks[0], false);
    assert.equal(r.tasks[0].body, '설정 파일을 작성한다.');
  }
});

test('a task without 의존 or 파일 lines has no deps or files key', () => {
  const r = parsePlanTasks('### T1: 가\n완료 조건: 끝');
  assert.ok(r.ok);
  assert.equal('deps' in r.tasks[0], false);
  assert.equal('files' in r.tasks[0], false);
});
test('rejects an empty value, an unknown, self or later dependency', () => {
  assert.deepEqual(parseErrors('### T1: 가\n의존:\n완료 조건: 끝').map((e) => e.message), ['T1 작업의 의존이 비어 있습니다.']);
  assert.deepEqual(parseErrors('### T1: 가\n파일: ,\n완료 조건: 끝').map((e) => e.message), ['T1 작업의 파일이 비어 있습니다.']);
  const msg = ['T2 작업의 의존 T9는 앞에 나온 작업이 아닙니다.'];
  assert.deepEqual(parseErrors('### T1: 가\n완료 조건: 끝\n### T2: 나\n의존: T9\n완료 조건: 끝').map((e) => e.message), msg);
  assert.deepEqual(parseErrors('### T1: 가\n완료 조건: 끝\n### T2: 나\n의존: T2\n완료 조건: 끝').map((e) => e.message), ['T2 작업의 의존 T2는 앞에 나온 작업이 아닙니다.']);
  assert.deepEqual(parseErrors('### T1: 가\n의존: T2\n완료 조건: 끝\n### T2: 나\n완료 조건: 끝').map((e) => e.message), ['T1 작업의 의존 T2는 앞에 나온 작업이 아닙니다.']);
});
test('a 파일 line holding only empty code spans is an empty list', () => {
  assert.deepEqual(parseErrors('### T1: 가\n파일: ``\n완료 조건: 끝').map((e) => e.message), ['T1 작업의 파일이 비어 있습니다.']);
  assert.deepEqual(parseErrors('### T1: 가\n파일: ``, ` `\n완료 조건: 끝').map((e) => e.message), ['T1 작업의 파일이 비어 있습니다.']);
});

test('filesOverlap treats unknown as overlapping, none as free and folders and globs as prefixes', () => {
  assert.equal(filesOverlap(undefined, []), true);
  assert.equal(filesOverlap([], ['a.ts']), false);
  assert.equal(filesOverlap(['src/flow/'], ['src/flow/engine.ts']), true);
  assert.equal(filesOverlap(['test/flow-*.ts'], ['test/flow-engine.test.ts']), true);
  assert.equal(filesOverlap(['src/A.ts'], ['src/a.ts']), true);
  assert.equal(filesOverlap(['src/a.ts'], ['src/ab.ts']), false);
});
test('effectiveDeps makes a task without 의존 depend on the one before it', () => {
  const task = (id: string, deps?: string[]) => ({ id, title: id, body: '', done: 'x', ...(deps ? { deps } : {}) });
  const m = effectiveDeps([task('T1'), task('T2', []), task('T3')]);
  assert.deepEqual([...m], [['T1', []], ['T2', []], ['T3', ['T2']]]);
});

const repos = ['uzbek-backend', 'uzbek-frontend'];

test('the format instruction is unchanged without repositories and adds the 저장소 rules with them', () => {
  assert.equal(planTaskFormat(), PLAN_TASK_FORMAT);
  assert.equal(planTaskFormat([]), PLAN_TASK_FORMAT);
  const format = planTaskFormat(repos);
  assert.match(format, /`저장소: uzbek-backend`/);
  assert.match(format, /uzbek-backend, uzbek-frontend/);
  assert.match(format, /`파일:`[^\n]*상대 경로/);
});

test('parses a 저장소 line into repoId and leaves it out of the body', () => {
  for (const line of ['저장소: uzbek-frontend', '\u3000저장소 ：\u3000uzbek-frontend\u00A0', '저장소: `uzbek-frontend`']) {
    const r = parsePlanTasks(`### T1: 가\n${line}\n본문\n파일: src/a.ts\n완료 조건: 끝`, repos);
    assert.deepEqual(r, { ok: true, tasks: [{ id: 'T1', title: '가', body: '본문', done: '끝', files: ['src/a.ts'], repoId: 'uzbek-frontend' }] });
  }
});

test('rejects a task without a 저장소 line at its heading, also when the completion condition is missing', () => {
  const missing = parseErrors('### T1: 가\n저장소: uzbek-backend\n완료 조건: 끝\n### T2: 나\n완료 조건: 끝', repos);
  assert.deepEqual(missing.map((e) => e.line), [4]);
  assert.match(missing[0].message, /T2 .*저장소.*uzbek-backend, uzbek-frontend/);

  const both = parseErrors('### T1: 가\n본문', repos);
  assert.deepEqual(both.map((e) => e.line), [1, 1]);
  assert.ok(both.some((e) => e.message.includes('완료 조건')) && both.some((e) => e.message.includes('저장소')));

  const fenced = parseErrors('### T1: 가\n```\n저장소: uzbek-backend\n```\n완료 조건: 끝', repos);
  assert.deepEqual(fenced.map((e) => e.line), [1]);
});

test('rejects an empty, unknown, differently cased or repeated 저장소 value at its own line', () => {
  const errorsOf = (lines: string) => parseErrors(`### T1: 가\n${lines}\n완료 조건: 끝`, repos);
  for (const value of ['', ' \u200B', '``', ',']) {
    const errors = errorsOf(`저장소:${value}`);
    assert.deepEqual(errors.map((e) => e.line), [2]);
    assert.match(errors[0].message, /비어 있습니다.*uzbek-backend, uzbek-frontend/);
  }
  for (const value of ['other', 'Uzbek-Backend', '없음']) {
    const errors = errorsOf(`저장소: ${value}`);
    assert.deepEqual(errors.map((e) => e.line), [2]);
    assert.ok(errors[0].message.includes(value) && errors[0].message.includes('uzbek-backend, uzbek-frontend'));
  }
  for (const value of ['uzbek-backend, uzbek-frontend', '`uzbek-backend`，`uzbek-frontend`']) {
    const errors = errorsOf(`저장소: ${value}`);
    assert.deepEqual(errors.map((e) => e.line), [2]);
    assert.match(errors[0].message, /하나만/);
  }
  assert.deepEqual(errorsOf('저장소: uzbek-backend\n저장소: uzbek-frontend').map((e) => e.line), [3]);
});

test('keeps a 저장소 line in the body when no repositories are given', () => {
  const r = parsePlanTasks('### T1: 가\n저장소: 아무거나\n완료 조건: 끝');
  assert.deepEqual(r, { ok: true, tasks: [{ id: 'T1', title: '가', body: '저장소: 아무거나', done: '끝' }] });
});
