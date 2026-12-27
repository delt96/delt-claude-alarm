import { isBlank } from './text.js';
import type { PlanTask } from './types.js';

function stripTicks(raw: string): string {
  return raw.trim().replace(/^`+|`+$/g, '').trim();
}

export function normalizePlanPath(raw: string): string {
  return stripTicks(raw).replace(/\\/g, '/').replace(/^\.\//, '');
}

export function markWord(s: string): string {
  const colon = Math.max(s.lastIndexOf(':'), s.lastIndexOf('：'));
  return s.slice(colon + 1).replace(/^[\s\u200B\u2060]+|[\s\u200B\u2060]+$/gu, '');
}

function pathPrefix(entry: string): string | undefined {
  const star = entry.indexOf('*');
  if (star >= 0) return entry.slice(0, star);
  if (entry.endsWith('/')) return entry;
  return undefined;
}

function entriesOverlap(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return true;
  const px = pathPrefix(x);
  const py = pathPrefix(y);
  if (px !== undefined && y.startsWith(px)) return true;
  if (py !== undefined && x.startsWith(py)) return true;
  return false;
}

export function filesOverlap(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!a || !b) return true;
  return a.some(x => b.some(y => entriesOverlap(x, y)));
}

export function effectiveDeps(tasks: PlanTask[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  tasks.forEach((task, index) => {
    result.set(task.id, task.deps ?? (index > 0 ? [tasks[index - 1].id] : []));
  });
  return result;
}

export const PLAN_TASK_FORMAT = [
  '작업을 구현 순서대로 나열하고 각 작업을 `### T<번호>: 제목` 형식의 제목으로 시작한다.',
  '작업마다 고유한 ID를 붙이고 제목 아래에 작업 본문을 작성한다.',
  '각 작업에는 `완료 조건:` 뒤에 완료 기준을 적은 줄을 한 줄 넣는다.',
  '각 작업에는 `의존:` 줄을 넣는다. 이 작업 전에 끝나 있어야 하는 앞 작업의 ID를 쉼표로 적고(`의존: T1, T3`), 없으면 `의존: 없음`이라고 적는다.',
  '각 작업에는 `파일:` 줄을 넣는다. 이 작업이 만들거나 고칠 파일을 저장소 기준 경로로 쉼표로 적는다(`파일: src/a.ts, test/a.test.ts`). 폴더 전체면 `/`로 끝내고, 고칠 파일이 없으면 `파일: 없음`이라고 적는다.',
].join('\n');

export function planTaskFormat(repoIds: string[] = []): string {
  if (repoIds.length === 0) return PLAN_TASK_FORMAT;
  return [
    PLAN_TASK_FORMAT,
    `각 작업에는 \`저장소:\` 줄을 넣는다. 이 작업이 고칠 저장소의 ID를 하나만 적는다(\`저장소: ${repoIds[0]}\`). 쓸 수 있는 ID: ${repoIds.join(', ')}`,
    '작업 하나는 저장소 하나만 고친다. 여러 저장소를 고쳐야 하면 저장소마다 작업을 나누고 `의존:`으로 순서를 정한다.',
    '`파일:`에는 그 작업의 저장소를 기준으로 한 상대 경로를 적는다. 경로 앞에 저장소 ID를 붙이지 않는다.',
  ].join('\n');
}

type Fence = { marker: string; info: string };
type PendingTask = {
  id: string;
  title: string;
  line: number;
  body: string[];
  bodyEnd: number;
  completion?: { line: number; value: string };
  deps?: string[];
  files?: string[];
  marks?: string[];
  repoId?: string;
  repoSeen?: boolean;
  depsSeen?: boolean;
  filesSeen?: boolean;
  marksSeen?: boolean;
};

function splitList(value: string): string[] {
  return value.split(/[,，]/).map(item => item.trim()).filter(item => item !== '');
}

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

export function parsePlanTasks(markdown: string, repoIds: string[] = []):
  { ok: true; tasks: PlanTask[] } | { ok: false; errors: Array<{ line: number; message: string }> } {
  const lines = markdown.split(/\r?\n/);
  let first = lines.findIndex(line => !isBlank(line));
  if (first === -1) return { ok: false, errors: [{ line: 1, message: '계획에 작업이 없습니다.' }] };
  let last = lines.length - 1;
  while (last > first && isBlank(lines[last])) last--;

  const opening = readFence(lines[first].trim());
  const closing = readFence(lines[last].trim());
  if (first < last && opening?.marker.startsWith('`') && closing
    && ['', 'markdown', 'md'].includes(opening.info.toLowerCase()) && closesFence(opening, closing)) {
    // Wrapped responses can contain code blocks with fences of the same length.
    first++;
    last--;
  }

  const tasks: PlanTask[] = [];
  const errors: Array<{ line: number; message: string }> = [];
  const ids = new Set<string>();
  let current: PendingTask | undefined;
  let codeFence: (Fence & { line: number }) | undefined;
  const allowedRepos = `쓸 수 있는 저장소: ${repoIds.join(', ')}`;

  function finishTask(task: PendingTask): void {
    if (repoIds.length > 0 && !task.repoSeen) {
      errors.push({ line: task.line, message: `${task.id} 작업에 저장소 줄이 없습니다. ${allowedRepos}` });
    }
    if (!task.completion) {
      errors.push({ line: task.line, message: `${task.id} 작업에 완료 조건이 없습니다.` });
    } else if (isBlank(task.completion.value)) {
      errors.push({ line: task.completion.line, message: `${task.id} 작업의 완료 조건이 비어 있습니다.` });
    } else {
      const planTask: PlanTask = { id: task.id, title: task.title, body: task.body.slice(0, task.bodyEnd).join('\n'), done: task.completion.value };
      if (task.deps) planTask.deps = task.deps;
      if (task.files) planTask.files = task.files;
      if (task.marks) planTask.marks = task.marks;
      if (task.repoId) planTask.repoId = task.repoId;
      tasks.push(planTask);
    }
  }

  for (let index = first; index <= last; index++) {
    const raw = lines[index];
    const line = index + 1;
    const content = raw.trim();
    const fence = readFence(content);

    if (codeFence) {
      if (fence && closesFence(codeFence, fence)) codeFence = undefined;
    } else if (fence) {
      codeFence = { ...fence, line };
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

      if (current && repoIds.length > 0 && /^저장소\s*[:：]/.test(content)) {
        const items = splitList(content.replace(/^저장소\s*[:：]/, '')).map(stripTicks).filter(item => !isBlank(item));
        if (current.repoSeen) {
          errors.push({ line, message: `${current.id} 작업에 저장소 줄이 두 번 이상 있습니다. 한 줄만 적어야 합니다.` });
        } else if (items.length === 0) {
          errors.push({ line, message: `${current.id} 작업의 저장소가 비어 있습니다. ${allowedRepos}` });
        } else if (items.length > 1) {
          errors.push({ line, message: `${current.id} 작업의 저장소는 하나만 적어야 합니다. 여러 저장소를 고치면 작업을 나눕니다. ${allowedRepos}` });
        } else if (!repoIds.includes(items[0])) {
          errors.push({ line, message: `${current.id} 작업의 저장소 ${items[0]}는 이 실행에 참여하는 저장소가 아닙니다. ${allowedRepos}` });
        } else {
          current.repoId = items[0];
        }
        current.repoSeen = true;
        continue;
      }

      if (current && !current.depsSeen && /^의존\s*[:：]/.test(content)) {
        current.depsSeen = true;
        const items = splitList(content.replace(/^의존\s*[:：]/, ''));
        if (items.length === 0) {
          errors.push({ line, message: `${current.id} 작업의 의존이 비어 있습니다.` });
        } else if (items.length === 1 && items[0] === '없음') {
          current.deps = [];
        } else {
          const bad = items.find(item => !/^T[0-9]+$/.test(item) || !ids.has(item) || item === current!.id);
          if (bad !== undefined) errors.push({ line, message: `${current.id} 작업의 의존 ${bad}는 앞에 나온 작업이 아닙니다.` });
          else current.deps = items;
        }
        continue;
      }

      if (current && !current.filesSeen && /^파일\s*[:：]/.test(content)) {
        current.filesSeen = true;
        const items = splitList(content.replace(/^파일\s*[:：]/, ''));
        if (items.length === 0) errors.push({ line, message: `${current.id} 작업의 파일이 비어 있습니다.` });
        else if (items.length === 1 && items[0] === '없음') current.files = [];
        else {
          const files = items.map(normalizePlanPath).filter(item => item !== '');
          if (files.length === 0) errors.push({ line, message: `${current.id} 작업의 파일이 비어 있습니다.` });
          else current.files = files;
        }
        continue;
      }

      if (current && !current.marksSeen) {
        const label = /^표시\s*[:：]/.exec(content);
        if (label) {
          current.marksSeen = true;
          const marks = content.slice(label[0].length).split(/[,，]/).map(markWord).filter(word => !isBlank(word));
          if (marks.length > 0) current.marks = marks;
          continue;
        }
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

  if (codeFence) errors.push({ line: codeFence.line, message: '코드 블록이 닫히지 않았습니다.' });
  if (current) finishTask(current);
  if (errors.length > 0) return { ok: false, errors };
  if (tasks.length === 0) return { ok: false, errors: [{ line: 1, message: '계획에 작업이 없습니다.' }] };
  return { ok: true, tasks };
}

export function wholeAsOneTask(text: string): PlanTask[] {
  return [{ id: 'T1', title: '전체 작업', body: text, done: '' }];
}
