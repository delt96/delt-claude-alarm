---
title: 작업 루틴 5단계 마무리까지 구현 계획
project: claude_alarm
type: task
priority: high
status: in-progress
startDate: 2026-12-27
progress: 0%
---

# 작업 루틴 5단계 "AI 작업" 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 작업 루틴에 "AI 작업" 단계를 더해, 합치기·테스트·푸시·배포 등록·문서 정리까지 웹에서 끝낸다.

**Architecture:** 새 단계 종류 `job`은 `src/flow/job.ts`의 실행기가 맡는다. git 작업은 Claude가 하고, 허브는 호출이 끝날 때마다 git과 원격을 직접 읽어 확인한다. 원격 읽기와 비교 기준은 `remote.ts`, 루틴 안의 위치 규칙은 `job-rules.ts`에 두어 엔진·정의 검사·화면이 같은 규칙을 쓴다.

**Tech Stack:** TypeScript(Node, ESM), node:test, 빌드 없는 대시보드 JS, git 2.50, Claude Code 2.1.358.

**Spec:** [[2026-12-27-작업-루틴-5단계-마무리까지-설계]] (2026-12-27 승인). 아래에서 "설계 n절"은 이 문서다.

## Global Constraints

- 기준 코드는 여러 저장소 실행이 병합된 `main`이다. 새 worktree와 브랜치 `feat/ai-work-step`에서 작업한다
- `job`이 없는 루틴의 동작, 저장 형식, 화면은 바뀌지 않는다
- "AI 작업 허용"은 `config.json`의 `flow.allowAiWork`이고, 값이 없으면 꺼짐이다
- `job`의 담당은 Claude만 1~5개, 제한 시간 120분, `--permission-mode bypassPermissions`
- 원격 읽기는 한 번에 30초, 실패하면 두 번 더 시도한다. 원격에 쓰지 않고, 로컬 브랜치와 작업 파일을 바꾸지 않는다
- 충돌 검토의 재작업은 기본 두 번이다
- 새 문구는 `strings.js`와 `hub-text.ts`에 한국어와 영어를 모두 둔다. 한국어는 한국어로 먼저 쓴다
- 주석은 기본적으로 쓰지 않는다. 코드만 보고 알 수 없는 이유만 영어로 적는다
- 테스트는 임시 bare 저장소와 가짜 실행기를 쓴다. 허브를 띄울 때는 HOME과 USERPROFILE을 격리하고 7900이 아닌 포트를 쓴다
- 테스트 파일 하나는 단독으로 90초 안에 끝나게 나눈다. 파일 전체에 300초 제한이 걸려 있고, 전체 테스트와 함께 돌면 두 배쯤 걸린다
- 프로세스는 자기가 띄운 PID만 종료한다. 푸시, 배포, 상시 허브 재시작은 하지 않는다

## Review Focus

1. 원격이 로그인을 요구하거나 응답하지 않음: 묻는 창 없이 제한 시간 안에 "확인 못 함"이 된다 (T2)
2. upstream 브랜치 이름에 `/`가 있거나 로컬 이름과 다름(`release/1.0`): 이름을 자르지 않고 그 브랜치를 읽는다 (T2)
3. upstream이 원격이 아니라 로컬 브랜치임(`remote = .`): 시작을 거절하고 저장소 이름과 이유를 보인다 (T5)
4. 두 기기에서 반영 승인을 거의 동시에 누름: 하나만 받아들이고 다른 하나는 409, 결정 기록은 한 개다 (T9)
5. AI가 적은 문서 경로에 한글이나 공백이 있거나, 상대 경로이거나, 파일이 없음: 단계는 끝나고 열 수 있는 것만 사본을 만든다 (T8)

## 시작 조건

- 여러 저장소 실행은 `main`에 병합됐다(6cb225b, 테스트 제한 수정 1dffef3). 위치와 이름은 그 코드를 읽고 적었다
- 다른 세션의 [[2026-12-27-작업-루틴-사진-첨부-구현계획]]이 `engine.ts`(`start`, `startCall`, `decideNow`), `steps.ts`, `question-brief.ts`, `flows.ts`, `run-dock.js`, `run-timeline.js`를 함께 고친다. T1~T4는 겹치는 곳이 적어 먼저 할 수 있다. **T5부터는 사진 첨부가 `main`에 병합된 뒤, 그것을 이 브랜치에 합치고 시작한다**
- [[2026-12-27-목록-진행-표시-구현계획]]은 `strings.js`와 `css/run.css`만 겹친다
- 첫 커밋에 이 계획을 `docs/superpowers/plans/2026-12-27-ai-work-step.md`로 넣는다. 저장소가 공개되어 있어 목업은 커밋하지 않는다

## 파일 구조

| 파일 | 맡는 일 |
|---|---|
| `src/flow/job-rules.ts` (새) | 루틴에서 `job`의 위치 규칙. 상태 없음 |
| `src/flow/remote.ts` (새) | 반영 대상, 원격 읽기, 푸시 상태, 비교 기준, 충돌 해결 내용 |
| `src/flow/job-tools.ts` (새) | 폴더에 딸린 MCP와 `CLAUDE.md` 찾기, 임시 MCP 파일 |
| `src/flow/job.ts` (새) | 답 형식, 브리프, 호출 뒤 확인 순서, 충돌 검토, 결과 문서 |
| `src/flow/push-preview.ts` (새) | 반영 승인 화면이 읽는 내용 |
| `src/dashboard/js/run-job.js` (새) | 결과, 푸시 표, 반영 승인, 새 정지의 화면 |
| `src/dashboard/js/edit-job.js` (새) | 편집 화면의 AI 작업 칸과 기본 문구 |
| 기존 | `types.ts` `definition.ts` `catalog.ts` `def-store.ts` `roles.ts` `policy.ts` `agents.ts` `run-repos.ts` `worktree.ts` `steps.ts` `engine.ts` `question-brief.ts` `card.ts`, `hub/flows.ts` `hub/features.ts` `shared/hub-text.ts`, `channel/server.ts`, 대시보드 파일 |

## 공통 타입 (T1이 `types.ts`에 모두 넣는다)

```ts
export type StepKind = 'chat' | 'write' | 'implement' | 'review' | 'approve' | 'report' | 'job';
// StepNode
job?: { push: boolean };

export type RepoTarget = { remote: string; branch: string };
// RunRepo, 그리고 저장소가 하나인 실행을 위해 FlowRun.repoGit
export type RepoGit = { target?: RepoTarget; mergedUpstream?: string; pushed?: string };

export type PushStatus = 'none' | 'unread' | 'pushed' | 'not_pushed';
export type RepoPush = { repoId: string; status: PushStatus; head: string; remote: string | null; error?: string };

export type JobAnswer = {
  status: 'done' | 'stopped';
  summary: string;
  reason: string | null;
  tests: Array<{ repoId: string; name: string; result: 'pass' | 'fail' | 'not_run'; note: string }>;
  unchecked: Array<{ repoId: string; item: string; how: string }>;
  documents: Array<{ title: string; path: string }>;
};
export type MergeReview = { verdict: 'pass' | 'left' | 'none'; findings: number };
export type RepoMerge = { repoId: string; conflicts: number; merged: boolean };

// StepState.job. 단계를 새로 시작하면 지운다.
export type JobState = {
  startHeads: Record<string, string>;
  answer?: JobAnswer;              // 있으면 AI를 다시 부르지 않고 확인부터 한다
  attemptId?: string;
  push?: RepoPush[];
  merges?: RepoMerge[];
  sourceAccepted?: true;           // repo_changed에서 계속을 고름
  review?: MergeReview;
  fix?: ReviewFinding[];           // 다음 호출이 고칠 지적
  resume?: { reason: string; comment?: string };
  mcpProblems?: string[];
};
// ArtifactRecord
job?: { answer: JobAnswer; push: RepoPush[]; merges: RepoMerge[]; review: MergeReview };
copyOf?: string;                   // 볼트 문서의 사본일 때 원래 경로
// Pause
| { kind: 'job'; why: 'stopped' | 'not_pushed' | 'pushed_early'; reason?: string; push?: RepoPush[] }
// FlowRun.decisions[number]
seen?: Record<string, { head: string; remote: string | null }>;
```

---

### Task 1: 단계 종류, 위치 규칙, 저장 검사

**Files:** Create `src/flow/job-rules.ts`, `test/flow-job-rules.test.ts` / Modify `types.ts`, `definition.ts`(`DefErrorCode`, `WORK_KINDS`, `normalizeNode`, `validateDefinition`의 되돌림 검사), `catalog.ts:11`, `def-store.ts:98-157`, `roles.ts`(`roleLists`), `run-repos.ts`(`runRepos`)

**Interfaces — Produces:**
- 위의 공통 타입 전부
- `pushJobAfter(def, nodeId): string | null`: 이 사람 확인 뒤에 구현이나 다른 `job` 없이 이어지는 `push: true` `job`
- `retestJobBefore(def, nodeId): string | null`: 앞쪽에서 가장 가까운 `push: false` `job`. 마지막 구현보다 앞에 있으면 `null`
- `canReworkTo(def, from, target): boolean`: 사이에 `push: true` `job`이 있거나 대상이 그것이면 `false`
- `mergeReviewerBefore(def, jobId): StepNode | null`: `job` 앞에 있는, 변경을 보는 마지막 검토
- `roleLists`의 항목에 `job?: true`
- `setRepoGit(run, repoId, patch: Partial<RepoGit>): void`. `runRepos`는 단일 실행에서 `run.repoGit`을 펼쳐 돌려준다

- [ ] **Step 1: 실패하는 테스트.** 경로를 배열로 받아 정의를 만드는 `defOf`를 테스트 안에 두고 다음을 확인한다

```ts
const GOOD = ['implement', 'review', 'job:test', 'approve', 'job:push', 'report'];
assert.deepEqual(codesOf(GOOD), []);
assert.deepEqual(codesOf(['implement', 'approve', 'job:push']), []);                     // 합치기·테스트 없이도 됨
assert.deepEqual(codesOf(['implement', 'approve', 'review', 'job:push']), []);           // 검토는 사이에 있어도 됨
assert.deepEqual(codesOf(['chat', 'job:test']), ['job_without_implement']);
assert.deepEqual(codesOf(['implement', 'job:push']), ['push_without_approval']);
assert.deepEqual(codesOf(['implement', 'approve', 'job:test', 'job:push']), ['push_without_approval']);
assert.deepEqual(codesOf(['implement', 'approve', 'job:push', 'approve', 'job:push']).includes('push_twice'), true);
assert.equal(pushJobAfter(defOf(GOOD), 'approve'), 'job:push');
assert.equal(retestJobBefore(defOf(['implement', 'job:test', 'implement', 'approve', 'job:push']), 'approve'), null);
```

   추가로 이름을 정해 두는 테스트: `Codex or Gemini in a job is refused`(`job_not_claude`), `a blank instruction is refused`(`missing_field`), `a push job accepts only ask on failure`(`retry`와 `skip` 모두 `push_only_asks`, `push: false`는 셋 다 통과), `a review or approval can send back to a job that does not push`, `nothing after a push job sends back past it`(`bad_reject`), `an approval after a push job gets no default target`(`def-store`가 빈 값을 채우지 않아 저장이 거절됨)
- [ ] **Step 2:** `node --import tsx --import ./test/isolate-home.ts --test test/flow-job-rules.test.ts` → 모듈이 없어 FAIL
- [ ] **Step 3: 구현.** `DefErrorCode`에 `job_without_implement`, `job_not_claude`, `push_without_approval`, `push_twice`, `push_only_asks`를 더한다. 순서 규칙은 모두 `job-rules.ts`에 두고 `definition.ts`가 부른다. `KINDS` 목록이 있는 곳은 `grep -rn "'report'" src`로 모두 확인한다
- [ ] **Step 4:** 같은 명령과 `test/flow-definition.test.ts test/flow-def-store*.test.ts test/flow-catalog.test.ts test/flow-run-repos.test.ts test/flow-roles.test.ts` → PASS. `npx tsc --noEmit` → 오류 0
- [ ] **Step 5:** `git commit -m "feat(flow): add the AI task step to routine definitions"`

### Task 2: 원격 읽기와 비교 기준

**Files:** Create `src/flow/remote.ts`, `test/flow-remote.test.ts` / Modify `worktree.ts`(`commitsSince`에 셋째 인자 `exclude: string[] = []`)

**Interfaces — Produces** (`export type RemoteOps`로 묶고 기본값은 `remoteOps`):
- `readTarget(repoPath): Promise<RepoTarget | null>`: 현재 브랜치의 `branch.<이름>.remote`와 `.merge` 설정을 읽는다. 없거나 원격이 `.`이면 `null`
- `readRemote(worktree, target, opts?: { timeoutMs?: number; tries?: number }): Promise<{ ok: true; commit: string } | { ok: false; error: string }>`: `ls-remote`로 해시를 읽고 객체가 없을 때만 fetch한다. 환경 변수 `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`
- `runCommits(worktree, repo: Pick<RunRepo, 'baseCommit' | 'mergedUpstream'>, head): Promise<CommitLine[]>`: 병합 커밋을 뺀 이 실행의 커밋
- `changeBase(worktree, repo): Promise<{ from: string; exclude: string[]; mixed?: true }>`: 설계 6.1. `from`은 커밋이나 트리
- `nextUpstream(worktree, repo, head, remote): Promise<string | undefined>`: 새 `mergedUpstream`. 바꾸지 않을 때는 지금 값
- `pushOf(worktree, repo, head, remote): Promise<RepoPush>`: 설계 7절의 표를 위에서부터 확인
- `mergeWork(worktree, from, head, upstream): Promise<{ conflicts: number; merged: boolean; edits: Array<{ hash: string; subject: string; merge: boolean; diff: string }> }>`: `edits`는 비어 있지 않은 `git show --remerge-diff`와, `upstream`에 없는 병합 아닌 새 커밋. `conflicts`는 `remerge CONFLICT`가 있는 파일 수
- `aheadOf(worktree, commit, than: string[]): Promise<CommitLine[]>`

- [ ] **Step 1: 실패하는 테스트.** 임시 bare 원격, 원래 폴더, 실행 worktree, 팀원 클론을 만드는 `setupRemote(t)`를 `test/helpers/flow-remote-fixture.ts`에 둔다(이후 작업도 쓴다)

```ts
// 충돌 없는 병합 뒤: 팀원 커밋은 이 실행의 변경에 섞이지 않는다
fx.teammate('team.txt'); fx.merge();
const repo = { baseCommit: fx.base, mergedUpstream: await nextUpstream(fx.wt, { baseCommit: fx.base }, fx.head(), fx.remote()) };
assert.equal(repo.mergedUpstream, fx.remote());
assert.deepEqual((await runCommits(fx.wt, repo, fx.head())).map((c) => c.subject), ['own work']);
const { from } = await changeBase(fx.wt, repo);
assert.deepEqual(fx.namesChanged(from), ['own.txt']);
// 푸시한 뒤에 다시 구해도 HEAD로 바뀌지 않는다
fx.push();
assert.equal(await nextUpstream(fx.wt, { ...repo, pushed: fx.head() }, fx.head(), fx.remote()), repo.mergedUpstream);
assert.equal((await pushOf(fx.wt, repo, fx.head(), { ok: true, commit: fx.remote() })).status, 'pushed');
```

   이름을 정해 두는 테스트: `a repository with only a merge commit has nothing to push`(`none`이 `unread`보다 먼저), `a clean merge after the push still counts as pushed`, `a conflict solved after the push does not`, `commits left unpushed before the run are kept out of its changes`(`from`이 트리), `commits that clash with the merged main fall back to it and say so`(`mixed`), `a solved conflict is found, a clean merge is not`, `an edit slipped into a clean merge is found`, `a remote that never answers ends as unread`(`timeoutMs: 200, tries: 2`, 2초 안에 끝남), `an upstream named release/1.0 is read whole`, `a local upstream is no target`, `reading leaves HEAD, index and files as they were`(`snapshotRepo` 전후 비교)
- [ ] **Step 2:** 위 테스트 실행 → FAIL
- [ ] **Step 3: 구현.** `changeBase`는 `isAncestor(base, mergedUpstream)`이면 `mergedUpstream`, 아니면 `git merge-tree --write-tree base mergedUpstream`의 첫 줄, 충돌(exit 1)이면 `mergedUpstream`과 `mixed`
- [ ] **Step 4:** `test/flow-remote.test.ts test/flow-worktree*.test.ts` → PASS
- [ ] **Step 5:** `git commit -m "feat(flow): read the remote and what a run changed on top of it"`

### Task 3: "AI 작업 허용" 스위치

**Files:** Modify `policy.ts`, `shared/types.ts`(`FlowConfigInput`, 기능 설정 타입), `hub/features.ts`, `hub/flows.ts`(`meta`와 `definitions` 응답), `dashboard/js/settings.js`, `index.html`, `strings.js` / Test `flow-policy`, `hub-features-flow-settings`, `dashboard-settings`

**Interfaces — Produces:** `FlowPolicy.allowAiWork(): boolean`, `POST /api/settings/features/flow/ai-work` `{ enabled, confirmed? }`, 응답 필드 `aiWork`(기능 설정)와 `allowAiWork`(`meta`, `definitions`)

- [ ] **Step 1: 실패하는 테스트.** `new FlowPolicy({ enabled: true }).allowAiWork()`가 `false`, `allowAiWork: true`일 때만 `true`, 문자열이면 `false`이고 `problems()`에 `allowAiWork must be a boolean.`. `confirmed` 없이 켜면 400 `Confirm AI tasks first`, 끌 때는 확인이 필요 없음. "구현 허용"을 바꿔도 이 값은 그대로이고 반대도 같음
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** `setFullAccess`와 `SWITCHES.fullAccess`의 방식을 따른다. 문구는 `'routine.aiWork': ['AI 작업 허용', 'Allow AI tasks']`, `'routine.aiWorkNote': ['Claude가 사용자 설정과 연결된 도구를 모두 쓰며, 묻지 않고 병합과 푸시까지 할 수 있습니다', 'Claude uses your settings and connected tools, and can merge and push without asking']`, `'routine.aiWorkAsk': ['AI 작업을 허용할까요?', 'Allow AI tasks?']`
- [ ] **Step 4:** 세 테스트 파일 → PASS
- [ ] **Step 5:** `git commit -m "feat: add the switch that allows AI tasks"`

### Task 4: Claude를 사용자 설정 그대로 부르기

**Files:** Create `src/flow/job-tools.ts`, `test/flow-job-tools.test.ts` / Modify `agents.ts`, `channel/server.ts` / Test `flow-agents`, `channel-agy-flow`

**Interfaces — Produces:**
- `folderTools(repoPaths: string[], opts?: { home?: string }): { servers: Record<string, unknown>; guides: string[]; problems: string[] }`
- `writeMcpFile(dir, runId, servers): { file: string; remove(): void } | null`(서버가 없으면 `null`), `clearMcpFiles(dir): void`
- `AgentRequest.job?: { mcpConfig?: string }`

- [ ] **Step 1: 실패하는 테스트**

```ts
// home/.claude.json의 폴더 전용 서버 > 같은 폴더의 .mcp.json > 상위 폴더, 앞 저장소 > 뒤 저장소
assert.deepEqual(folderTools([be, fe], { home }).servers, { obsidian: nearOne, notes: fromHome });
assert.deepEqual(folderTools([be], { home }).guides, [path.join(parent, 'CLAUDE.local.md'), path.join(be, 'CLAUDE.md')]);
const args = claudeArgs({ ...base, writes: true, job: { mcpConfig: 'C:/x/mcp.json' } });
assert.equal(args.includes('--strict-mcp-config') || args.includes('--tools'), false);
assert.deepEqual(args.slice(args.indexOf('--mcp-config'), args.indexOf('--mcp-config') + 2), ['--mcp-config', 'C:/x/mcp.json']);
```

   이름을 정해 두는 테스트: `claude-alarm is left out wherever it is found`, `a server switched off for that folder is left out`(`disabledMcpjsonServers`), `a file that is not JSON is skipped and named`, `folder keys match whatever the slashes and case on Windows`, `a job runs with tools the hub does not know`(`init`에 다른 도구와 MCP가 있어도 완료), `an implementation still refuses them`, `the job env marks the child`(`CLAUDE_ALARM_FLOW_JOB=1`), `a channel server started by a job never connects to the hub`(가짜 허브의 연결 수 0, `tools/list`는 빈 목록), `leftover files of a dead hub are cleared`
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** `guides`는 바깥 폴더부터 안쪽 순서다. `writeMcpFile`은 `<FLOW_DIR>/job-mcp/<runId>-<임의값>.json`에 쓴다. `runClaudeAgent`는 `req.job`일 때 `beyondAllowed`를 부르지 않는다. `fullAccess` 검사는 그대로 두고 엔진이 `allowAiWork` 값을 넣는다(T5)
- [ ] **Step 4:** 세 테스트 파일 → PASS
- [ ] **Step 5:** `git commit -m "feat(flow): call Claude with the user's own setup for AI tasks"`

### Task 5: 시작 검사와 권한 검사

**Files:** Modify `engine.ts`(`TIMEOUT_MS`, `start`, `readSources`, `nodeCallProblems`, `assigneeProblems`, `callProblems`, `execute`의 `repoProblems` 호출, `startCall`, `runAttempt`, `pickedModels`, 생성자), `limits.ts` / Create `test/flow-job-start.test.ts`

**Interfaces — Consumes:** T1 `roleLists().job`, T2 `readTarget`, T3 `allowAiWork`, T4 `clearMcpFiles`. **Produces:** `AgentCall.job?: { mcpConfig?: string }`, `FlowEngineDeps.remote?: RemoteOps`, `StepContext.remote: RemoteOps`, `StepContext.mcpDir: string`

- [ ] **Step 1: 실패하는 테스트.** `a routine with an AI task does not start while the switch is off`(메시지에 `설정 > 작업 루틴의 "AI 작업 허용"에서 켬`), `it starts with implementation switched off when only AI tasks are left`, `a repository without a remote upstream is refused by name`(여러 저장소면 문제인 저장소를 모두 나열, worktree를 만들기 전), `the target is saved for one repository and for several`(`runRepos(run)[i].target`이 `{ remote: 'origin', branch: 'main' }`), `a routine without an AI task starts with no upstream`, `switching it off pauses before the next step and leaves the running call`(`failure` + `permission: true`), `another model for a waiting AI task must be Claude`, `the merge review inside it takes any AI`
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** `callProblems`의 `writes: boolean`을 `access: 'read' | 'implement' | 'job'`으로 바꾼다. 읽기 호출(충돌 검토, 지휘자)은 `job` 단계 안에서도 `read`다. `TIMEOUT_MS.job = 120 * 60_000`. `push: true` 단계의 일반 실패는 `applyOutcome`에서 `person: true`를 붙인다. `clearMcpFiles`는 `recover()` 처음에 한 번 부른다
- [ ] **Step 4:** 새 테스트와 `test/flow-engine.test.ts test/flow-multi-start.test.ts test/flow-limit-wait.test.ts` → PASS
- [ ] **Step 5:** `git commit -m "feat(flow): check AI tasks before a run starts and before each call"`

### Task 6: 단계 실행과 호출 뒤 확인

**Files:** Create `src/flow/job.ts`, `test/flow-job.test.ts`, `test/helpers/flow-job-fixture.ts` / Modify `steps.ts`(`EXECUTORS`, `workBefore`, `BRIEF_HEAD`, `readSources`와 `sourceChange` export), `engine.ts`(`reworkInPlace`에서 범위 안 `s.job` 삭제, `writeArtifact`에 `job`과 `copyOf`)

**Interfaces — Consumes:** T2 전부, T4 `folderTools` `writeMcpFile`, T5 `AgentCall.job`. **Produces:** `jobStep(ctx): Promise<StepOutcome>`, `JOB_SCHEMA`, `parseJob(value): JobAnswer | null`, `jobBrief(ctx, opts): string`, `BRIEF_HEAD.job`

`jobStep`의 순서는 설계 6.3과 같다. 다시 들어왔을 때는 `s.job`만 보고 정한다.

| `s.job`의 상태 | 하는 일 |
|---|---|
| 없음 | 원래 폴더 지문과 `startHeads`를 저장하고 호출 |
| `answer` 있음, `fix`와 `resume` 없음 | 호출하지 않고 확인 1부터 |
| `fix`나 `resume` 있음 | 같은 `threadRef`로 호출하고, 새 답이 오면 `answer`를 바꾸고 둘을 지움 |
| `answer` 없음, 이전 시도 있음(호출 실패·재시작) | 확인 1과 2를 먼저 하고, 통과하면 확인한 푸시 상태를 브리프에 넣어 호출 |

- [ ] **Step 1: 실패하는 테스트.** 픽스처의 가짜 Claude는 브리프가 `BRIEF_HEAD.job`으로 시작하면 테스트가 준 함수로 실제 git을 실행하고 답한다

```ts
const run = await fx.runTo('push', { job: () => fx.pushAll() });
assert.equal(run.status, 'done');
assert.deepEqual(run.steps.push.job!.push!.map(({ repoId, status }) => [repoId, status]), [['be', 'pushed'], ['fe', 'none']]);
assert.equal(findRepo(run, 'be')!.pushed, fx.head('be'));

const told = await fx.runTo('push', { job: () => fx.push('be') });        // done이라고 답하지만 fe는 안 올라감
assert.deepEqual([told.steps.push.pause!.kind, (told.steps.push.pause as JobPause).why], ['job', 'not_pushed']);

const early = await fx.runTo('test', { job: () => fx.pushAll() });         // push: false
assert.equal((early.steps.test.pause as JobPause).why, 'pushed_early');
```

   이름을 정해 두는 테스트: `a source folder that changed is told before anything else`, `stopped with a merge half done shows the question, not the merge`, `done with uncommitted files, a half merge, another branch or a lost start commit fails and says which`(네 경우), `the merged main is recorded once the step ends`, `confirmedHead follows, so a later implementation finds no stray changes`, `an unread remote does not stop a step that does not push`, `a call that failed is followed by the checks before the next one`, `the MCP file is gone after done, failed and aborted calls`, `an answer of another shape fails the call`, `the approval after it still shows the implementation`(`workBefore`가 `job` 문서와 사본을 건너뜀), `sent back to the implementation, the step starts over`
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** 브리프는 설계 5절의 1~6번 순서다. 저장소 표의 열은 `저장소 | 작업 폴더 | 원래 폴더 | 실행 브랜치 | 기준 커밋 | HEAD | 반영 대상 | 승인 때 본 원격 | 푸시할 것`. `push: false`이면 끝에 `이 단계에서는 푸시하지 않는다.`를 붙인다. `commitMessage`는 주지 않는다. AI가 만든 커밋은 단일 실행이면 `checkpoint.commits`, 여러 저장소면 `repoWork`에 적는다. 원격 읽기는 저장소마다 동시에 한다
- [ ] **Step 4:** 새 테스트와 `test/flow-steps.test.ts test/flow-multi-steps.test.ts` → PASS
- [ ] **Step 5:** `git commit -m "feat(flow): run an AI task and check what it did"`

### Task 7: 충돌 검토

**Files:** Modify `job.ts`, `steps.ts`(`reviewRound`, `judgeFindings` export) / Create `test/flow-job-review.test.ts`

**Interfaces — Consumes:** T1 `mergeReviewerBefore`, T2 `mergeWork`. **Produces:** `reviewMerges(ctx): Promise<StepOutcome | null>`, 저장 값 `s.job.merges`와 `s.job.review`

- [ ] **Step 1: 실패하는 테스트.** `a clean merge calls no reviewer`(`review: { verdict: 'none', findings: 0 }`, 검토 호출 0), `a solved conflict is reviewed by the last review of the changes`(그 단계의 담당과 모든 검토자), `a commit of its own is reviewed too`, `findings go back to the same session, with the tests asked for again`(`threadRef.id` 같음, 브리프에 지적과 `테스트를 다시 돌린다`, 답 전체가 바뀜), `after two rounds it stops`(`review_exhausted`, `reworkCount: 2`), `without a review before it, it goes on and says so`, `the conductor rules on the findings`, `a step that pushes calls no reviewer`
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** 확인 5와 7 사이에 넣는다. 브리프에는 저장소마다 `edits`의 diff와 양쪽 부모 해시를 주고, 길면 `writeReviewFiles`와 같은 방식으로 파일로 넘긴다. 답 형식은 `REVIEW_SCHEMA`다
- [ ] **Step 4:** 새 테스트와 `test/flow-job.test.ts` → PASS
- [ ] **Step 5:** `git commit -m "feat(flow): have solved conflicts reviewed"`

### Task 8: 결과 문서, 비교 기준, 보고

**Files:** Modify `job.ts`, `steps.ts`(`changesInput`, `reposChangesInput`, `implementStep`의 `rangeLines`, `reportStep`, `buildReport`, `inputText`), `question-brief.ts`, `run-questions.ts` / Create `test/flow-job-result.test.ts`

**Interfaces — Consumes:** T2 `changeBase` `runCommits`. **Produces:** `jobDocument(run, node): string`, `copyDocuments(ctx, answer): ArtifactRecord[]`

- [ ] **Step 1: 실패하는 테스트.** `sent back after a merge, the final review sees only the changes of the run`(팀원 파일과 시작 전 커밋의 파일이 브리프에 없음), `the report and questions of a pushed run still show its changes`, `a mix that cannot be told apart is said`(`시작 전 커밋이 섞여 있음`), `the report lists what was pushed where`, `a failed test does not fail the step and is first in the document`, `only changed Markdown up to 1 MB is copied`(`.md` 아님, 단계 시작 전 수정, 1MB 초과, 없는 파일, 상대 경로는 제목과 경로만), `a path with Korean and spaces is copied`, `a run without an AI task gives the same brief and report as before`(`test/fixtures/runs-1.25.0.json`)
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** `baseCommit`을 비교에 직접 쓰는 곳을 `grep -n baseCommit src/flow/steps.ts src/flow/question-brief.ts src/flow/run-questions.ts`로 모두 찾아 `changeBase`를 거치게 한다. 정리가 끝난 실행은 `pushed`나 `lastCommit`까지 읽는다
- [ ] **Step 4:** 새 테스트와 `test/flow-steps.test.ts test/flow-question-brief.test.ts test/flow-multi-review.test.ts test/flow-multi-questions.test.ts` → PASS
- [ ] **Step 5:** `git commit -m "feat(flow): keep the changes of a run apart from the main it merged"`

### Task 9: 반영 승인과 사용자의 선택

**Files:** Create `src/flow/push-preview.ts`, `test/flow-job-decisions.test.ts` / Modify `engine.ts`(`DecisionInput`, `decide`, `decideNow`, `resolveNow`, `skipRefusal`, `reworkTargetProblem`, `judgePause`, 재시작 복구), `hub/flows.ts` / Test `hub-flow`

**Interfaces — Produces:**

```ts
export type PushPreview = {
  pushStep: string; retest: string | null;
  result: ArtifactRecord['job'] | null;                       // 합치기·테스트 결과, 없으면 null
  repos: Array<{
    repoId: string; target: RepoTarget; head: string; remote: string | null; error?: string; status: PushStatus;
    commits: CommitLine[]; before: CommitLine[]; newUpstream: CommitLine[];
  }>;
};
```

- `GET /api/flows/runs/<id>/push-preview?node=<nodeId>` → `{ preview }`
- 결정 `approve`에 `seen`, 새 결정 `job_answer`(`comment` 필수), `job_retest`
- `resolve`의 `retry`, `skip`, `abort`, `recheck`를 `job` 정지에 허용한다. 허용표는 설계 8.1이다

- [ ] **Step 1: 실패하는 테스트**

```ts
await assert.rejects(fx.approve({}), /본 내용/);                                  // seen 없음 → 400
fx.teammate('be');
await assert.rejects(fx.approve(await fx.seenBefore()), { code: 'conflict' });   // 그 사이 원격이 바뀜 → 409, 정지는 그대로
const [a, b] = await Promise.allSettled([fx.approve(seen), fx.approve(seen)]);
assert.deepEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
assert.equal(fx.run().decisions.filter((d) => d.action === 'approve').length, 1);
```

   이름을 정해 두는 테스트: `an unread remote can be approved as unread`(`remote: null`), `an approval with no push after it needs nothing seen`, `the preview opens when the merge step was skipped or is not there`, `commits from before the run are counted apart`, `retest goes back to the merge step, also with one repository pushed`(`pushed_early` 없이 끝까지), `an answer goes on in the same session`, `only the remote is read again`(AI 호출 수 그대로), `going on from a changed source still checks the push`, `letting findings be still checks the push`, `ruling on them still checks the push`, `one more round fixes inside the step`, `going on after an early push records it`(`pushed`), `the conductor is never asked about these stops`, `a hub that died in the call reads the remote before the next one`, `skipping a push shows what is left out`
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** `seen` 확인은 `decide()`가 실행 잠금(`acquire`)을 잡은 채 `decideNow` 전에 한다. `job` 단계의 `repo_changed` 계속, `review_exhausted` 진행과 추가 수정, `conductor_ask` 판정은 `s.status = 'done'`이나 `reworkInPlace`로 가지 않고 `s.job`의 `sourceAccepted`, `review`, `fix`를 쓰고 `running`으로 둔다. `sourceAccepted`이면 지문을 지금 값으로 바꾼다
- [ ] **Step 4:** 새 테스트와 `test/flow-engine.test.ts test/flow-conductor.test.ts test/hub-flow.test.ts` → PASS
- [ ] **Step 5:** `git commit -m "feat(flow): approve a push by what was seen and go on from its stops"`

### Task 10: 카드와 알림

**Files:** Modify `card.ts`, `hub/flow-notices.ts`, `shared/hub-text.ts`, `dashboard/js/flow-rules.js`, `strings.js` / Test `flow-card`, `hub-flow-notices`, `flow-rules`

- [ ] **Step 1: 실패하는 테스트.** 정지 이유마다 한국어와 영어 문구가 나온다: `stopped` → `AI 작업이 멈추고 답을 기다립니다` / `Paused: the AI task needs your answer`, `not_pushed` → `아직 올라가지 않은 저장소가 있습니다` / `Paused: not every repository was pushed`, `pushed_early` → `승인 전에 푸시된 저장소가 있습니다` / `Paused: a repository was pushed before you approved`. 화면의 정지 문구 목록과 허브 문구 목록이 같은 종류를 다루는지 보는 기존 테스트가 있으면 새 종류도 넣는다
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4:** 세 테스트 파일 → PASS
- [ ] **Step 5:** `git commit -m "feat: tell why an AI task stopped"`

### Task 11: 편집 화면과 등급 기본값

**Files:** Create `dashboard/js/edit-job.js`, `test/dashboard-edit-job.test.ts` / Modify `edit-model.js:7`, `edit-setup.js`(필드 목록, `defaultTiers`), `edit-form.js`, `edit-roles.js`, `edit-steps.js`, `flow-text.js`, `strings.js`, `css/pages.css`, `src/flow/tiers.ts`(`markFormatLine`) / Test `edit-model`, `edit-setup`, `flow-tiers`

**Interfaces — Consumes:** T1의 오류 코드, T3 `allowAiWork`. **Produces:** `JOB_TEXTS: { test: [ko, en], push: [ko, en] }`, `fillJob(node, which)`

- [ ] **Step 1: 실패하는 테스트**

```ts
assert.deepEqual(defaultTiers().rules, [
  { tier: '상', when: [[{ kind: 'mark', word: '어려움' }]] },
  { tier: '하', when: [[{ kind: 'mark', word: '단순' }]] },
]);                                                                // 영어 화면은 hard와 simple, 나머지는 rest: 중
assert.equal(fillJob(node, 'push').job.push, true);
assert.equal(fillJob(node, 'push').onFail.mode, 'ask');
```

   이름을 정해 두는 테스트: `the add menu has the AI task`, `only Claude models are offered`, `filling over a written text asks first`, `turning the push on leaves only ask on failure`, `steps that cannot be sent back to are not offered`, `the switch state in Settings is shown`, `each new definition error has words in both languages`, `marks 어려움 and 단순 bring their rule into the plan brief`, `other words keep the line as it was`
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** 기본 문구의 한국어는 설계 9절의 두 목록을 그대로 쓰고 영어는 같은 뜻으로 쓴다. `markFormatLine`에 붙일 기준은 `여러 부분의 동작이 얽히거나 상태 변화·동시 실행·데이터 손실을 다루는 작업은 어려움, 문구나 설정처럼 정해진 대로 고치면 되는 작업은 단순으로 적는다. 나머지는 적지 않는다.`이다. 배치는 목업 `ai-work-v2.html`의 편집 화면을 따르고 "이 단계에서 푸시함"은 지시문 아래에 둔다
- [ ] **Step 4:** 새 테스트와 `test/dashboard-edit*.test.ts test/edit-*.test.ts test/flow-tiers.test.ts` → PASS
- [ ] **Step 5:** `git commit -m "feat(dashboard): edit AI tasks, and sort tasks by mark by default"`

### Task 12: 실행 화면

**Files:** Create `dashboard/js/run-job.js`, `test/dashboard-run-job.test.ts` / Modify `run-dock.js`, `run-timeline.js`, `run-steps.js`, `run-view.js`, `run-answers.js`, `reader.js`, `flow-rules.js`, `flow-text.js`, `strings.js`, `css/run.css`, `css/reader.css`

**Interfaces — Consumes:** T9 `PushPreview`와 결정, T6 결과 문서의 `job`

- [ ] **Step 1: 실패하는 테스트.** `an approval before a push asks 반영할까요?`(뒤에 푸시가 없으면 지금 화면 그대로), `the rest is drawn while the remote is read`, `a failed test comes first and unchecked is never shown as passed`, `solved conflicts say passed, left with N findings or not reviewed`, `commits from before the run and new ones on main have their own lines`, `approve sends what was shown`(`seen`), `a refusal because main moved draws the new contents`, `retest is offered only when the hub names a step`, `each stop has the buttons of the design`(설계 8.1 표 그대로), `an unsent answer stays in the box`, `leaving a push out lists what is not up yet`, `documents open from their copies, the others show the path`, `a finished run says which source folders need git pull`, `text from the AI is escaped`
- [ ] **Step 2:** 실행 → FAIL
- [ ] **Step 3: 구현.** 배치와 문구는 목업을 따른다. 승인 화면은 열 때와 409를 받았을 때 미리보기를 다시 읽는다. 이어하기 글은 기존 초안 방식(`run-drafts.js`)을 쓴다
- [ ] **Step 4:** 새 테스트와 `test/dashboard-run*.test.ts test/dashboard-reader.test.ts test/dashboard-dock.test.ts` → PASS
- [ ] **Step 5:** `git commit -m "feat(dashboard): show AI tasks, their stops and the push approval"`

### Task 13: 전체 흐름과 사용 설명

**Files:** Create `test/flow-job-e2e.test.ts` / Modify `README.md`

- [ ] **Step 1: 테스트.** 허브 HTTP로 저장소 둘을 끝까지 돌린다: 구현 → 검토 → 합치기·테스트(하나는 충돌을 풀어 검토를 받음) → 승인 → 푸시(하나만 올라감) → `not_pushed` → 다시 시도 → 끝. 원격 두 곳의 `main`에 실행의 커밋이 있고, 원래 폴더의 `snapshotRepo` 값이 시작 때와 같고, 보고에 두 저장소가 있다. 같은 흐름을 저장소 하나로도 돌린다. `job` 없는 `runs-1.25.0.json`을 읽어 카드와 문서가 그대로인지 확인한다
- [ ] **Step 2:** `npm test` → 실패 0, 취소 0. `npx tsc --noEmit`, `npm run build` → 오류 0
- [ ] **Step 3:** README의 작업 루틴 설명에 단계, 스위치, 푸시 확인, 허브가 미리 막지는 못한다는 점을 한국어와 영어 중 지금 README가 쓰는 언어로 적는다
- [ ] **Step 4:** `git commit -m "docs: describe AI tasks, and test them end to end"`

### Task 14: 실제 Claude와 화면 확인

코드 작업이 아니라 확인 작업이다. HOME을 격리한 허브와 시험용 저장소, bare 원격만 쓴다.

- [ ] 실제 `claude -p`로 `job`을 불러 사용자 MCP와 상위 폴더의 `obsidian`이 `init` 목록에 있고, 상시 허브의 대시보드에 세션이 늘지 않는지 확인한다. 볼트에는 쓰지 않고 읽기만 시킨다
- [ ] 저장소 둘로 웹에서 처음부터 끝까지 돌린다
- [ ] 밝은 테마, 어두운 테마, 휴대폰 너비(390px)에서 편집 화면, 승인 화면, 정지 세 가지를 화면으로 확인하고 목업과 비교한다
- [ ] 확인하지 못한 것은 테스트 문서로 넘긴다. 결과를 이 문서에 적는다

## 순서

T1 → (T2, T3, T4) → T5 → T6 → (T7, T8) → T9 → (T10, T11) → T12 → T13 → T14. 괄호 안은 서로 기다리지 않아도 되지만 `steps.ts`나 `strings.js`를 함께 고치는 것은 합칠 때 충돌할 수 있다.

## 설계와 맞춰 본 것

| 설계 | 작업 |
|---|---|
| 4.1, 4.2 | T1, T11 |
| 4.3 | T5 |
| 5 | T4, T6, T8 |
| 6.1 | T2, T6, T8 |
| 6.2 | T7 |
| 6.3 | T6, T9 |
| 7 | T2, T6 |
| 8.1, 8.2 | T9, T10, T12 |
| 9 | T11 |
| 10 | T3, T10, T11, T12 |
| 11 | T1, T8, T13 |
| 12 | T1~T13의 테스트, T14 |

구현 중 정한 것: 이미 올라간 것을 "그대로 진행"하면 그 HEAD를 `pushed`로 적는다. 그러지 않으면 다시 확인할 때마다 같은 이유로 멈춘다 (내).
