import type { AskInput, StartInput } from './flow/engine.js';
import { containedRealPath } from './flow/paths.js';
import type { FlowPolicy } from './flow/policy.js';
import type { RunStore } from './flow/run-store.js';
import { isSafeId } from './shared/control-protocol.js';
import { repoLabel } from './shared/hub-text.js';
import type { AppConfig } from './shared/types.js';
import { isRecord } from './shared/usage-limits.js';
import { resolveWorkflowsHub } from './workflows-cli.js';

export const FLOW_USAGE = `  claude-alarm flow start --flow <id> --task <text|-> {--repo <id> | --group <id>} --docs <id> [--from chat|write|implement] [--prior <file|->]
                                (--repo: repeat it for a run over several repositories; --group: the repositories of a saved group, together with any --repo)
  claude-alarm flow status <runId>
  claude-alarm flow list
  claude-alarm flow ask --ticket <ticket> --helper <name> --brief <file|->`;

const START_FLAGS = ['--flow', '--task', '--repo', '--group', '--docs', '--from', '--prior'];
const RUNS_PATH = '/api/flows/runs';

type FlowCliDeps = {
  config: AppConfig;
  env: NodeJS.ProcessEnv;
  hubFetch: typeof fetch;
  store: RunStore;
  policy: FlowPolicy;
  readFile: (p: string) => string;
  readStdin: () => Promise<string>;
  out: (s: string) => void;
  err: (s: string) => void;
};

const errorMessage = (err: unknown) => err instanceof Error ? err.message : String(err);

function parseOptions(args: string[], flags: readonly string[]): Map<string, string> {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!flags.includes(flag)) throw new Error(`알 수 없는 옵션 ${flag}`);
    if (value === undefined) throw new Error(`${flag} 값이 필요함`);
    options.set(flag, value);
  }
  return options;
}

type RepoChoice = Pick<StartInput, 'repoId' | 'repoIds' | 'repoGroupName'>;

function chosenRepos(repos: string[], groupId: string | undefined, deps: FlowCliDeps): RepoChoice {
  const group = groupId === undefined ? undefined : deps.policy.repoGroups().find(({ id }) => id === groupId);
  if (groupId !== undefined && !group) throw new Error(`등록된 저장소 묶음이 없음 (${groupId})`);
  const repoIds = [...new Set([...(group?.repoIds ?? []), ...repos])];
  if (repoIds.length === 1) return { repoId: repoIds[0] };
  return { repoIds, ...(group?.repoIds.length === repoIds.length && { repoGroupName: group.name }) };
}

async function startInput(args: string[], deps: FlowCliDeps): Promise<StartInput> {
  const options = parseOptions(args, START_FLAGS);
  const defId = options.get('--flow');
  const task = options.get('--task');
  // parseOptions has checked that flags and values take turns.
  const repos = args.filter((_, at) => at % 2 === 1 && args[at - 1] === '--repo');
  const groupId = options.get('--group');
  const docDirId = options.get('--docs');
  const startKind = options.get('--from');
  const prior = options.get('--prior');
  const named = groupId === undefined ? repos : [groupId, ...repos];
  if (!defId || !task || !docDirId || named.length === 0 || named.includes('')) {
    throw new Error('--flow, --task, --docs 값과 --repo 또는 --group 값이 필요함');
  }
  if (startKind !== undefined && startKind !== 'chat' && startKind !== 'write' && startKind !== 'implement') {
    throw new Error('--from 값은 chat, write, implement 중 하나여야 함');
  }
  if (task === '-' && prior === '-') throw new Error('--task -와 --prior -를 함께 쓸 수 없음');
  const chosen = chosenRepos(repos, groupId, deps);

  let priorArtifact: string | undefined;
  if (prior === '-') {
    priorArtifact = await deps.readStdin();
  } else if (prior !== undefined) {
    const root = deps.policy.docDirPath(docDirId);
    if (!root) throw new Error(`등록된 문서 폴더가 없음 (${docDirId})`);
    const file = containedRealPath(root, prior, { mustExist: true });
    if (!file) throw new Error(`--prior는 문서 폴더 안에 있는 파일이어야 함 (${prior})`);
    priorArtifact = deps.readFile(file);
  }
  const instruction = task === '-' ? await deps.readStdin() : task;
  return { defId, instruction, ...chosen, docDirId, startKind, priorArtifact };
}

// A run carries repos and a card repoIds. The card of an older hub has only repoId.
function repoName({ repoId, repos, repoIds, repoGroupName }: Record<string, unknown>): string | undefined {
  if (typeof repoId !== 'string') return undefined;
  const ids: unknown = Array.isArray(repos) ? repos.map((repo) => isRecord(repo) && repo.repoId) : repoIds;
  return repoLabel('ko', {
    repoId,
    ...(Array.isArray(ids) && ids.every((id) => typeof id === 'string') && { repoIds: ids }),
    ...(typeof repoGroupName === 'string' && { repoGroupName }),
  });
}

function runLine(run: unknown): string | undefined {
  if (!isRecord(run) || !isSafeId(run.id) || typeof run.status !== 'string') return undefined;
  return [run.id, run.status, run.defName, repoName(run), run.current]
    .filter((part) => typeof part === 'string' && part !== '').join('  ');
}

export async function runFlowCli(argv: string[], deps: FlowCliDeps): Promise<number> {
  const [command, ...args] = argv;
  const fail = (message: string) => {
    deps.err(message);
    return 1;
  };
  const print = (message: string) => {
    deps.out(message);
    return 0;
  };
  const usage = `Usage:\n${FLOW_USAGE}`;
  if (args.length === 0 && (command === 'help' || command === '--help' || command === '-h')) return print(usage);

  let payload: StartInput | AskInput | undefined;
  let runId: string | undefined;
  if (command === 'start') {
    try {
      payload = await startInput(args, deps);
    } catch (error) {
      return fail(`${errorMessage(error)}\n${usage}`);
    }
  } else if (command === 'ask') {
    let options: Map<string, string>;
    try {
      options = parseOptions(args, ['--ticket', '--helper', '--brief']);
    } catch (error) {
      return fail(`${errorMessage(error)}\n${usage}`);
    }
    const ticket = options.get('--ticket');
    const helper = options.get('--helper');
    const file = options.get('--brief');
    if (!ticket || !helper || !file) return fail(usage);

    try {
      const brief = file === '-' ? await deps.readStdin() : deps.readFile(file);
      payload = { ticket, helper, brief: brief.replace(/^\uFEFF/, '') };
    } catch (error) {
      return fail(`질문 파일을 읽지 못함: ${errorMessage(error)}`);
    }
  } else if (command === 'status') {
    if (args.length !== 1 || !isSafeId(args[0])) return fail(usage);
    runId = args[0];
  } else if (command === 'list') {
    if (args.length !== 0) return fail(usage);
  } else {
    return fail(command === undefined ? usage : `알 수 없는 flow 명령 ${command}\n${usage}`);
  }

  const { baseUrl, token } = resolveWorkflowsHub(deps.config.hub, deps.env);
  const url = baseUrl + (command === 'ask' ? '/api/flows/ask' : `${RUNS_PATH}${runId ? `/${runId}` : ''}`);
  const headers = new Headers(token ? { Authorization: `Bearer ${token}` } : undefined);
  if (payload) headers.set('Content-Type', 'application/json');
  const request: RequestInit = payload ? { method: 'POST', headers, body: JSON.stringify(payload) } : { headers };
  let response: Response;
  try {
    response = await deps.hubFetch(url, request);
  } catch {
    if (command === 'start' || command === 'ask') return fail('허브가 꺼져 있다');
    if (runId) {
      const line = runLine(deps.store.get(runId));
      return line ? print(line) : fail(`저장된 실행 기록을 찾을 수 없음 (${runId})`);
    }
    return print(deps.store.list().map(runLine).filter(Boolean).join('\n') || '실행 기록 없음');
  }

  const invalidBody = `허브 응답 ${response.status}의 본문 형식이 올바르지 않음`;
  if (command === 'ask') {
    const result = await response.text().then((body): unknown => {
      const lastLine = body.split('\n').reverse().find((line) => line.trim() !== '');
      return lastLine === undefined ? undefined : JSON.parse(lastLine);
    }).catch(() => undefined);
    if (isRecord(result)) {
      if (typeof result.answer === 'string') return print(result.answer);
      if (typeof result.error === 'string') return fail(result.error);
    }
    return fail(invalidBody);
  }

  const result: unknown = await response.json().catch(() => undefined);
  const body = isRecord(result) ? result : undefined;
  if (!response.ok) return fail(typeof body?.error === 'string' ? body.error : `허브 응답 ${response.status}`);
  if (command === 'start' && isRecord(body?.run) && isSafeId(body.run.id)) return print(body.run.id);
  if (command === 'status') {
    const line = runLine(body?.run);
    if (line) return print(line);
  }
  if (command === 'list' && Array.isArray(body?.runs)) {
    const lines = body.runs.map(runLine);
    if (lines.every(Boolean)) return print(lines.join('\n') || '실행 기록 없음');
  }
  return fail(invalidBody);
}
