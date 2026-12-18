import { isBlank } from './text.js';
import type { PlanTask } from './types.js';

export const PLAN_TASK_FORMAT = [
  '작업을 구현 순서대로 나열하고 각 작업을 `### T<번호>: 제목` 형식의 제목으로 시작한다.',
  '작업마다 고유한 ID를 붙이고 제목 아래에 작업 본문을 작성한다.',
  '각 작업에는 `완료 조건:` 뒤에 완료 기준을 적은 줄을 한 줄 넣는다.',
].join('\n');

type Fence = { marker: string; info: string };
type PendingTask = {
  id: string;
  title: string;
  line: number;
  body: string[];
  bodyEnd: number;
  completion?: { line: number; value: string };
};

function readFence(line: string): Fence | undefined {
  const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
  if (!marker) return undefined;
  const info = line.slice(marker.length).trim();
  if (marker[0] === '`' && info.includes('`')) return undefined;
  return { marker, info };
}

function closesFence(opener: Fence, fence: Fence): boolean {
  return fence.marker.startsWith(opener.marker) && isBlank(fence.info);
}

export function parsePlanTasks(markdown: string):
  { ok: true; tasks: PlanTask[] } | { ok: false; errors: Array<{ line: number; message: string }> } {
  const lines = markdown.split(/\r?\n/);
  const first = lines.findIndex(line => !isBlank(line));
  if (first === -1) return { ok: false, errors: [{ line: 1, message: '계획에 작업이 없습니다.' }] };
  let last = lines.length - 1;
  while (last > first && isBlank(lines[last])) last--;

  const opening = readFence(lines[first].trim());
  const closing = readFence(lines[last].trim());
  let wrapper = first < last && opening?.marker.startsWith('`') && closing
    && ['', 'markdown', 'md'].includes(opening.info) && closesFence(opening, closing) ? opening : undefined;

  const tasks: PlanTask[] = [];
  const errors: Array<{ line: number; message: string }> = [];
  const ids = new Set<string>();
  let current: PendingTask | undefined;
  let codeFence: Fence | undefined;

  function finishTask(task: PendingTask): void {
    if (!task.completion) {
      errors.push({ line: task.line, message: `${task.id} 작업에 완료 조건이 없습니다.` });
    } else if (isBlank(task.completion.value)) {
      errors.push({ line: task.completion.line, message: `${task.id} 작업의 완료 조건이 비어 있습니다.` });
    } else {
      tasks.push({ id: task.id, title: task.title, body: task.body.slice(0, task.bodyEnd).join('\n'), done: task.completion.value });
    }
  }

  for (let index = wrapper ? first + 1 : first; index <= last; index++) {
    const raw = lines[index];
    const line = index + 1;
    const content = raw.trim();
    const fence = readFence(content);

    if (wrapper && fence && closesFence(wrapper, fence)) {
      if (index === last) break;
      // An earlier close makes everything read so far part of an ordinary code block.
      wrapper = undefined;
      codeFence = undefined;
      current = undefined;
      tasks.length = 0;
      errors.length = 0;
      ids.clear();
      continue;
    }

    if (codeFence) {
      if (fence && closesFence(codeFence, fence)) codeFence = undefined;
    } else if (fence) {
      codeFence = fence;
    } else {
      const heading = /^###\s+/.exec(content);
      const headingText = heading ? content.slice(heading[0].length) : '';
      const id = /^[Tt][0-9]+/.exec(headingText)?.[0];
      if (id) {
        if (current) finishTask(current);
        current = undefined;
        const suffix = headingText.slice(id.length).trimStart();
        const title = suffix.slice(1).trim();
        if (!id.startsWith('T') || (suffix[0] !== ':' && suffix[0] !== '：') || isBlank(title)) {
          errors.push({ line, message: '작업 제목은 ### T<번호>: 제목 형식이어야 합니다.' });
        } else if (ids.has(id)) {
          errors.push({ line, message: `작업 ID ${id}가 중복되었습니다.` });
        } else {
          ids.add(id);
          current = { id, title, line, body: [], bodyEnd: 0 };
        }
        continue;
      }

      if (current && !current.completion) {
        const label = /^완료\s+조건\s*[:：]/.exec(content);
        if (label) {
          current.completion = { line, value: content.slice(label[0].length).trim() };
          continue;
        }
      }
    }

    if (current) {
      if (!isBlank(raw)) {
        current.body.push(raw);
        current.bodyEnd = current.body.length;
      } else if (current.body.length > 0) {
        current.body.push(raw);
      }
    }
  }

  if (current) finishTask(current);
  if (errors.length > 0) return { ok: false, errors };
  if (tasks.length === 0) return { ok: false, errors: [{ line: 1, message: '계획에 작업이 없습니다.' }] };
  return { ok: true, tasks };
}

export function wholeAsOneTask(text: string): PlanTask[] {
  return [{ id: 'T1', title: '전체 작업', body: text, done: '' }];
}
