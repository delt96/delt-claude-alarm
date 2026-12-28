import { effectiveDeps, markWord } from './tasks.js';
import type { Condition, ImplementSetup, PlanTask, TierSetup, When } from './types.js';

export { markWord };

export type TaskFacts = { files: number | null; deps: number; marks: string[] };

export function taskFacts(tasks: PlanTask[], task: PlanTask): TaskFacts {
  return {
    files: task.files?.length ?? null,
    deps: effectiveDeps(tasks).get(task.id)?.length ?? 0,
    marks: task.marks ?? [],
  };
}

function matchesCondition(condition: Condition, facts: TaskFacts): boolean {
  if (condition.kind === 'mark') {
    const word = markWord(condition.word).toLowerCase();
    return facts.marks.some(mark => markWord(mark).toLowerCase() === word);
  }

  const count = facts[condition.kind];
  if (count === null) return false;
  switch (condition.op) {
    case 'gte': return count >= condition.value;
    case 'lte': return count <= condition.value;
    case 'eq': return count === condition.value;
  }
}

export function matches(when: When, facts: TaskFacts): boolean {
  return when.some(group => group.every(condition => matchesCondition(condition, facts)));
}

export function tierFor(setup: TierSetup, facts: TaskFacts): string {
  return setup.rules.find(rule => matches(rule.when, facts))?.tier ?? setup.rest;
}

export function higherTier(setup: TierSetup, tier: string): string | null {
  const index = setup.order.indexOf(tier);
  return index < 0 ? null : setup.order[index + 1] ?? null;
}

export function markWords(implement: ImplementSetup | undefined): string[] {
  const words = new Set<string>();
  const rules = [...(implement?.tiers?.rules ?? []), ...(implement?.helpers ?? [])];
  for (const { when } of rules) {
    for (const condition of when.flat()) {
      if (condition.kind === 'mark') words.add(markWord(condition.word));
    }
  }
  return [...words];
}

const HARD_TASKS = '여러 부분의 동작이 얽히거나 상태 변화·동시 실행·데이터 손실을 다루는 작업';
const SIMPLE_TASKS = '문구나 설정처럼 정해진 대로 고치면 되는 작업';
// The words that defaultTiers in src/dashboard/js/edit-setup.js gives new tiers, in both languages
const KNOWN_MARKS = [
  { word: '어려움', particle: '으로', tasks: HARD_TASKS }, { word: 'hard', particle: '로', tasks: HARD_TASKS },
  { word: '단순', particle: '으로', tasks: SIMPLE_TASKS }, { word: 'simple', particle: '로', tasks: SIMPLE_TASKS },
];

function markRule(words: string[]): string {
  const known = KNOWN_MARKS.flatMap(({ word, particle, tasks }) => {
    const written = words.find((one) => one.toLowerCase() === word);
    return written === undefined ? [] : [{ written, particle, tasks }];
  });
  if (known.length === 0) return '';
  return ` ${known.map(({ written, tasks }) => `${tasks}은 ${written}`).join(', ')}${known.at(-1)!.particle} 적는다. 나머지 작업에는 ${known.length > 1 ? '이 낱말들을' : '이 낱말을'} 적지 않는다.`;
}

export function markFormatLine(words: string[]): string {
  return `각 작업에 해당하면 \`표시:\` 줄을 넣는다. 다음 낱말 중 이 작업에 맞는 것을 쉼표로 적는다(\`표시: ${words[0]}\`): ${words.join(', ')}. 맞는 낱말이 없으면 이 줄을 넣지 않는다.${markRule(words)}`;
}
