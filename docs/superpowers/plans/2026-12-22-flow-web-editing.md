# 웹에서 흐름 자유롭게 고치기 (1단계) 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 설정 파일을 열지 않고 Flow 화면에서 모든 흐름을 바로 고친다. 단계를 큰 단계별 줄로 보고, 끌어서 순서를 바꾸고, 이 PC에서 쓸 수 있는 모델을 그 자리에서 고른다.

**Architecture:** 허브가 이 PC의 모델 목록을 뒤에서 읽어 파일로 보관하고(`ModelBook`), 저장·시작 검사가 `flow.combos`와 이 목록을 함께 본다. 큰 단계는 노드의 `phase` 글자 하나로 저장하고 엔진은 읽지 않는다. `flow.html`은 Drawflow 그래프를 줄 화면으로 바꾸고, "흐름 편집"과 "실행 기록" 두 화면으로 나눈다. 다음 선은 단계 순서에서 다시 만든다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx, `src/dashboard/flow.html` 인라인 스크립트.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-22-흐름을-웹에서-끝까지-돌리기-설계.md`(로컬 `C:/Users/USER/Documents/Obsidian-vault/` 아래). 이 계획은 설계의 "만드는 순서" 1단계만 다룬다.

**목업:** [단계 모양과 편집 화면](2026-12-22-flow-web-editing-mockup.html)(확정: 이어진 띠, 아이콘 없음. 밝은 테마 버튼 있음), [전체 화면 v2](2026-12-22-flow-whole-mockup.html)(배치 참고. 단계 모양은 앞 목업을 따른다)

## Global Constraints

- 기준 코드: `main` b63c867(1.18.0). 1.17.0·1.18.0에서 저장한 흐름과 실행 기록은 그대로 열리고 똑같이 돈다
- AI가 켜져 있다 = `disabledAis`에 없고 `flow.combos`에 그 AI의 조합이 하나 이상 있다. 이 뜻을 바꾸지 않는다
- 고른 모델을 다른 모델로 조용히 바꾸지 않는다
- 이미 도는 실행은 모델 목록으로 막지 않는다
- 화면에서 `config.json`을 고치지 않는다. 임의의 명령을 등록하는 길을 만들지 않는다
- Flow 화면 문구는 한국어다. 단계의 종류 이름은 대화, 작성, 구현, 검토, 사람 확인, 보고(지금의 "리뷰"를 "검토"로 바꾼다. 작업마다 하는 "작업 리뷰"는 그대로)
- 이번에 하지 않는 것: 검토를 구현 앞에 놓기, 검토자 여러 명, "AI가 먼저 시작"(2단계), 세션 화면(3단계), 명령·도구 작업(4단계). `review_without_implement`는 그대로 둔다
- 새 의존 패키지 없음. 주석은 영어로, 코드에서 역추론할 수 없는 것만
- 테스트에서 실제 `codex`·`claude`·`agy`를 실행하지 않고 실제 `~/.codex`를 읽지 않는다. 허브를 띄우는 확인은 HOME을 격리하고 7900 포트를 쓰지 않는다. 프로세스는 자기 PID만 종료한다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다. 이 계획과 목업 두 개는 브랜치의 첫 커밋에 넣는다

## Review Focus

- 노드 그래프에서 자유롭게 배치해 저장한 옛 흐름을 열기만 함: "저장 안 됨"이 뜨지 않고, 저장해도 담당·되돌림·지시문이 그대로다 (Task 5)
- 되돌릴 단계를 검토 뒤로 끌어 옮김: 설정이 말없이 지워지지 않고, 그 단계에 이유가 보이며 저장이 막힌다 (Task 5)
- `agy models`가 실패하거나 출력 형식이 바뀜: 마지막 목록으로 계속 고르고 실행할 수 있고, 읽지 못했다고 보인다 (Task 1, 6)
- 편집하는 동안 다른 탭이나 손으로 정의 파일이 바뀜: 고친 것이 없으면 새 내용으로 바뀌고, 고친 것이 있으면 남는다 (Task 7)
- 이름이 같은 다른 버전(`gpt-6.3-astra`와 `gpt-6.2-astra`)을 고름: 화면에서 둘을 구분할 수 있다 (Task 6)

## 설계에서 더 정한 것

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D1 | 큰 단계는 `StepNode.phase?: string`으로 저장한다. 순서대로 볼 때 `phase`가 같은 이웃 단계가 한 줄이다. 빈 큰 단계는 없다 | 옛 버전은 노드의 모르는 키를 읽고 저장할 때도 남긴다. 정의 맨 위에 두면 옛 버전에서 저장할 때 지워진다 |
| D2 | 저장할 때 `x`는 순번 × 240, `y`는 0으로 적는다. 편집 중의 값은 건드리지 않는다 | 옛 버전에서 한 줄로 보인다. 열기만 한 흐름이 고친 것으로 보이지 않는다 |
| D3 | 모델 목록은 Flow가 켜질 때, 그리고 화면이 정보를 읽을 때 1시간이 지났으면 뒤에서 읽는다. 실패하면 5분 뒤부터 다시 읽는다. "목록 다시 읽기" 버튼도 둔다 | `agy models`가 약 5초 걸린다(2026-12-22에 잰 값). 화면이 기다리게 하지 않는다 |
| D4 | effort는 `low`·`medium`·`high`·`xhigh`·`max`만 보인다. Codex의 `ultra`·`persistent`는 뺀다. 필요하면 `flow.combos`에 적는다 | `ultra`는 하위 작업을 스스로 나눠 맡기고 `persistent`는 오래 이어서 일하는 방식이라, 호출 하나를 단계 하나로 세는 흐름에서 돌려 본 적이 없다 |
| D5 | Claude 별칭 opus·sonnet·haiku·fable은 다섯 effort를 모두 보인다 | CLI 도움말의 목록이다. haiku medium·xhigh, sonnet xhigh, opus max, fable high는 실제 호출이 성공했다(2026-12-22) |
| D6 | 고른 모델의 이름은 짧게 보이되, 목록에 짧은 이름이 같은 다른 모델이 더 앞에 있거나, 자신은 목록에 없고 짧은 이름이 같은 모델이 목록에 있으면 버전을 붙인다(`Astra 6.2 high`). Gemini는 이름 끝의 effort를 뗀 것이 같으면 같은 모델로 본다(effort가 다른 것은 "다른 모델"이 아니다). 전체 이름은 툴팁에 둔다 | 지금은 버전이 달라도 모두 `Astra`로 보인다 |
| D7 | 같은 이름 거절은 허브가 한다. 새로 만들거나 이름을 바꿀 때만 본다(앞뒤 공백과 대소문자 무시, 기본 흐름 이름 포함) | 이미 이름이 겹친 파일도 이름을 그대로 두고 고칠 수 있다 |
| D8 | 되돌릴 단계가 뒤로 가면 설정을 남기고 그 단계와 오른쪽 칸에 빨간 글로 알린다. 저장은 허브의 `bad_reject`가 막는다 | 다시 끌어 놓으면 원래대로 돌아온다 |
| D9 | "실행 기록"으로 옮겨도 편집 내용은 남고 탭에 ●를 붙인다. 고치는 중인 흐름은 저장하기 전에는 실행할 수 없다 | 고친 내용으로 돈다고 오해하지 않게 한다 |
| D10 | 허용 목록 대신 목록 전체를 AI별로 보인다. 목업 v2의 "더 보기"는 두지 않고 칸 안에서 스크롤한다 | 지금 18줄이라 접을 만큼 길지 않다 |

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/flow/models.ts` (새) | 모델 목록 읽기·해석·보관(`ModelBook`) |
| `src/flow/policy.ts` | 조합과 모델 목록을 함께 본 판단과 막는 이유 |
| `src/flow/engine.ts` | 시작할 때와 도는 중의 검사 구분 |
| `src/flow/def-store.ts`, `definition.ts`, `catalog.ts`, `types.ts`, `text.ts` | `phase` 저장, 같은 이름 거절 |
| `src/hub/flows.ts`, `src/hub/server.ts` | 목록을 화면에 전달, 다시 읽기 경로, Drawflow 경로 제거 |
| `src/dashboard/flow.html` | 줄 화면, 모델 고르기, 두 화면과 흐름 목록 |

## 작업 순서

Task 1과 3은 서로 독립이다. 2는 1 뒤, 4는 1·2·3 뒤, 5~8은 차례로 한다(5~7이 모두 `flow.html`을 고친다).

---

### Task 1: 모델 목록 읽기와 보관

의존: 없음

**Files:**
- Create: `src/flow/models.ts`, `test/flow-models.test.ts`
- Modify: `src/agy/usage.ts`(`execFileText`를 export), `src/hub/codex-limits.ts`(이미 export된 `codexHome`을 가져다 쓴다. 바꿀 것이 없으면 건드리지 않는다)

**Interfaces:**
- Produces:
  - `type ModelOption = { model: string; effort: string }`
  - `type ModelEntry = { name: string; options: ModelOption[] }`
  - `type AiModels = { list: ModelEntry[]; readAt: number | null; error?: string }`
  - `type ModelSources = { codex: () => Promise<ModelEntry[]>; gemini: () => Promise<ModelEntry[]> }`
  - `CLAUDE_MODELS: ModelEntry[]`: `Claude Opus`·`Claude Sonnet`·`Claude Haiku`·`Claude Fable`, 모델은 별칭 `opus`·`sonnet`·`haiku`·`fable`, effort는 D4의 다섯 개
  - `parseCodexModels(value: unknown): ModelEntry[]`, `parseAgyModels(text: string): ModelEntry[]`, `defaultModelSources: ModelSources`
  - `class ModelBook`: `constructor(opts: { file: string; sources?: ModelSources; wanted: (ai: SwitchableAi) => boolean; onChange: () => void; now?: () => number })`, `view(ai: Ai): AiModels`, `has(ai: Ai, model: string, effort: string): boolean`, `refreshIfStale(): void`, `refresh(): Promise<void>`, `stop(): void`

규칙: `sources`가 없으면 Claude까지 모든 목록이 비어 있다(대역을 쓰는 기존 테스트가 그대로 돈다). 읽은 결과가 0개면 실패로 본다. 같은 AI를 읽는 중이면 그 읽기를 함께 기다린다. 목록이나 오류가 바뀌었을 때만 `onChange`를 부른다. `sources`가 있으면 Claude 목록은 읽은 것으로 본다(`readAt`은 만든 시각). 보관 파일은 AI마다 따로 확인해 `version`이 1이고 `readAt`이 유한한 수, `list`의 모든 항목과 `options`가 글자로 맞을 때만 쓴다. 한 AI가 깨져 있어도 다른 AI의 목록은 쓴다. 저장은 끝난 AI의 결과를 그때의 최신 전체 상태에 더해 쓴다. 저장이 실패하면 로그만 남기고 메모리의 목록은 그대로 쓰며, `refresh()`는 거절되지 않는다.

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
const CODEX = { models: [
  { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list',
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }, { effort: 'persistent' }] },
  { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide', supported_reasoning_levels: [{ effort: 'low' }] },
] };
const AGY = 'Fetching available models...\r\ngemini-4-neon-high\tGemini Neon (High)\r\ngemini-4-neon-low\tGemini Neon (Low)\r\n'
  + 'gemini-pro-orchestrator\tOrchestrator (Carbon)\r\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\r\n';

test('codex models leave out hidden ones and efforts a step cannot use', () => {
  assert.deepEqual(parseCodexModels(CODEX), [{ name: 'GPT-6.3-Astra', options: [
    { model: 'gpt-6.3-astra', effort: 'low' }, { model: 'gpt-6.3-astra', effort: 'high' }] }]);
  for (const bad of [null, [], {}, { models: 'x' }, { models: [null, { slug: 1 }] }]) assert.deepEqual(parseCodexModels(bad), []);
});
test('agy models are grouped by name with efforts from low to max', () => {
  assert.deepEqual(parseAgyModels(AGY), [{ name: 'Gemini Neon', options: [
    { model: 'gemini-4-neon-low', effort: 'low' }, { model: 'gemini-4-neon-high', effort: 'high' }] }]);
});
```

  이어서 가짜 `sources`와 `now`로 `ModelBook`을 확인한다.
  - `'a failed or empty read keeps the last list and says so'`: 한 번 성공한 뒤 `gemini`가 던지면 `view('gemini').list`와 `readAt`은 그대로이고 `error`가 생긴다. `[]`를 돌려줘도 같다. 다시 성공하면 `error`가 없어진다
  - `'the saved list is used after a restart'`: 같은 파일로 새 `ModelBook`을 만들면 읽기 전에 `has('codex', 'gpt-6.3-astra', 'high')`가 true
  - `'a broken models file is ignored'`: 파일이 `{` 또는 `[]`여도 던지지 않고 목록이 비어 있다
  - `'only wanted AIs are read, one read at a time'`: `wanted`가 `codex`에만 true면 `gemini`를 부르지 않는다. `refresh()`를 동시에 두 번 불러도 `codex`는 1회
  - `'a list is read again after an hour, a failure after five minutes'`: 성공 뒤 59분에는 부르지 않고 60분에는 부른다. 실패 뒤 4분에는 부르지 않고 5분에는 부른다
  - `'an answer after stop changes nothing'`: `stop()` 뒤 늦게 끝난 읽기는 파일도 쓰지 않고 `onChange`도 부르지 않는다
  - `'without sources every list is empty'`
  - `'one broken AI in the file does not lose the other'`: `codex.list`가 `[{ name: 'x', options: 'y' }]`나 `[null]`이고 `gemini`는 정상 → `has`가 던지지 않고 Gemini 목록은 있다. `version: 2`면 둘 다 비어 있다
  - `'two reads that end in either order are both kept'`: Codex 먼저, Gemini 먼저 두 순서 모두에서 새 `ModelBook`이 두 목록을 읽는다
  - `'a list that cannot be saved is still used'`: `file`의 상위 경로가 파일이라 쓰기가 실패 → `refresh()`와 `refreshIfStale()` 모두 처리되지 않은 거절이 없고 `has`가 true
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-models.test.ts` Expected: 모듈이 없어 FAIL
- [ ] **Step 3: 구현** — Codex는 Codex 폴더(`CODEX_HOME` 반영)의 `models_cache.json`을 읽고, 파일이 없으면 `Codex 모델 목록 파일이 없음`으로 던진다. Gemini는 `execFileText(agyCommand(), ['models'], 30_000)`. agy는 `gemini-`로 시작하고 D4의 effort로 끝나는 줄만 쓰고, 이름은 라벨에서 끝의 괄호를 뗀 것이다. 묶는 기준은 라벨이 아니라 모델 이름에서 끝의 effort를 뗀 것이고, 라벨이 같은 묶음이 둘이면 이름에 버전을 더한다(`Gemini Neon 3.5`). 보관은 `writeJsonAtomic(file, { version: 1, codex: { readAt, list }, gemini: { readAt, list } })`
- [ ] **Step 4: 실행해 통과 확인** — 위 파일과 `test/agy-usage.test.ts`, `test/codex-limits.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): read and keep the models this PC can use"`

### Task 2: 저장·시작 검사가 모델 목록을 본다

의존: Task 1

**Files:**
- Modify: `src/flow/policy.ts`, `src/flow/loop.ts`(`loopCommandProblem`), `src/flow/catalog.ts`(`checkRunnable`), `src/flow/definition.ts`(`DefinitionError`), `src/flow/engine.ts`(`startProblems`·`checkFrom`·`nodeCallProblems`·`callProblems`, 1919행의 호출 직전 검사)
- Test: `test/flow-policy.test.ts`, `test/flow-engine.test.ts`, `test/flow-catalog.test.ts`, `test/flow-loop.test.ts`, `test/hub-features-flow.test.ts`

**Interfaces:**
- Consumes: `ModelBook.has`, `ModelBook.view`
- Produces:
  - `new FlowPolicy(cfg, { platform?, env?, models?: Pick<ModelBook, 'has' | 'view'> })`
  - `FlowPolicy.aiOn(ai: Ai): boolean`: `combosFor(ai).length > 0`
  - `FlowPolicy.comboAllowed(ai, model, effort)`: `aiOn(ai)`이고, 조합 또는 모델 목록에 있으면 true
  - `FlowPolicy.comboProblem(ai, model, effort): string | null`: 허용이면 null. 목록을 한 번도 읽지 못했으면 `모델 목록을 아직 읽지 못해 <model> <effort>를 확인할 수 없음`, 그 밖에는 `이 PC의 모델 목록에 없는 모델: <model> <effort>`. 가장 먼저 `!aiOn(ai)`를 보고, 그렇다면 `aiOffReason(ai)`(Claude는 아래 규칙의 문구)를 돌려준다. `models` 없이 만든 정책은 아직 읽지 못한 것으로 본다
- 규칙: `combosFor`·`defaultsFor`는 지금처럼 `flow.combos`만 본다. `callProblems`에 시작 검사인지(`starting`) 넘긴다. 시작 검사만 `comboProblem`을 쓰고, 도는 중(`nodeProblems`·`problemsFrom`·호출 직전)에는 `aiOn`만 본다. 설치되지 않은 CLI는 지금처럼 호출이 실패해 멈추므로 따로 보지 않는다. 꺼져 있으면 `aiOffReason`을, Claude는 `Claude 조합이 없음(config.json의 flow.combos)`을 쓴다. 이유의 앞머리 `노드 "<id>"`는 `단계 "<이름>"`으로 바꾼다(이름은 `label`, 없으면 id). `src/flow/loop.ts`의 `loopCommandProblem` 머리말도 같이 바꾼다
- `FlowEngine.start`는 엔진 검사보다 먼저 `catalog.resolve`에서 거절된다. 그래서 `checkRunnable`도 조합이 허용되지 않은 담당마다 `단계 "<이름>"(<ai>): <comboProblem의 문구>`(지휘자는 `지휘자(<ai>): …`)를 쓴다. 이 오류에는 `DefinitionError.combo?: { ai: Ai; model: string; effort: string; reason: string }`를 함께 담아 저장 경고까지 전달한다(Task 6이 읽는다). `reasons`는 지금처럼 글자 배열이다. 한 단계에서 같은 문구는 한 번만 적는다. 꺼짐은 `aiDisabled`가 아니라 `!policy.aiOn(ai)`로 가리고 Claude도 같은 방식으로 묶는다(모델이나 effort가 빈 것도 이 이유 하나로 묶인다). 꺼진 AI의 문구, 기본값 채우기, 등급·작업 리뷰·지휘자까지 보는 범위는 그대로다. 경고 코드는 계속 `combo_not_allowed`다
- 도는 실행에서 설치 여부는 따로 보지 않는다(지금 동작 유지)

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'a listed model is allowed only while its AI is on'`: 조합 `codex gpt-6.2-sol high` 하나와 `gpt-6.3-astra high`가 든 목록 → `comboAllowed('codex', 'gpt-6.3-astra', 'high')` true. `disabledAis: ['codex']`이거나 Codex 조합이 없으면 false. `combosFor('codex')`는 조합 1개 그대로
  - `'the reason tells an unread list from a missing model'`: 위 두 문구를 그대로 비교
  - `'a start names the step and the model that left the list'`: 이름이 `계획 쓰기`인 단계의 `gpt-6.1-astra high` → 시작이 거절되고 이유에 `단계 "계획 쓰기"`와 `이 PC의 모델 목록에 없는 모델: gpt-6.1-astra high`가 있다. `FlowEngine.start`를 그대로 부르고, 이름과 id가 다른 단계를 쓴다. 거절 정보의 `combo`는 `checkRunnable` 테스트에서 비교한다
  - `'a run already going is not stopped by the model list'`: 그 모델은 `flow.combos`에 없고 목록에만 있다. 시작한 뒤 AI는 켜 둔 채 목록에서 뺌 → 다음 단계와 다시 시도가 같은 모델·effort로 호출된다
  - `'an AI without a combination is reported as off'`: `disabledAis`에는 없고 조합이 하나도 없는 Gemini와 Claude → `checkRunnable`과 `FlowEngine.start`의 이유가 각각 `aiOffReason('gemini')`와 Claude 문구이고, 모델이 빈 담당도 같은 이유 하나다
  - `'a run already going stops when its AI is turned off'`: 도는 중 `disabledAis: ['codex']` → 권한 실패로 멈추고 이유가 `aiOffReason('codex')`
- [ ] **Step 2: 실행해 실패 확인** — 위 세 테스트 파일. Expected: `aiOn`이 없어 FAIL
- [ ] **Step 3: 구현** — 위 규칙대로. 기존 테스트 중 문구만 바뀌는 것은 새 문구로 고친다: `flow-engine.test.ts`의 1252행(조합을 뺀 AI가 꺼짐으로 읽힘), 1493행, 3045행. 1493행이 든 테스트는 뜻도 바뀐다: 새 시작은 계속 거절되고, 도는 실행의 "다시 확인"은 그 조합으로 이어서 돈다. 이 셋과 `checkRunnable`의 조합 문구를 비교하는 테스트 말고도 머리말만 바뀌는 `flow-engine.test.ts` 440행·1494행·1584행, `flow-loop.test.ts` 20행, `hub-features-flow.test.ts` 443행을 고친다. 그 밖에 깨지는 테스트가 있으면 구현을 먼저 의심한다
- [ ] **Step 4: 실행해 통과 확인** — `flow-policy`·`flow-engine`·`flow-catalog`·`flow-parallel`·`flow-loop`·`flow-e2e`·`hub-features-flow` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): allow every model this PC lists and stop blocking runs already going"`

### Task 3: 큰 단계 저장과 같은 이름 거절

의존: 없음

**Files:**
- Modify: `src/flow/types.ts`, `src/flow/text.ts`, `src/flow/catalog.ts`(`isStoredNode`), `src/flow/definition.ts`(`DefErrorCode`), `src/flow/def-store.ts`(`prepareEntry`·`saveLocked`), `src/dashboard/flow.html`(`DEF_ERROR_TEXT` 한 줄)
- Test: `test/flow-def-store-prepare.test.ts`, `test/flow-def-store-write.test.ts`, `test/flow-catalog.test.ts`, `test/flow-text.test.ts`, `test/hub-flow.test.ts`(id `SDD`의 403 확인은 파일에 그 흐름이 없으므로 404가 된다)

**Interfaces:**
- Produces: `StepNode.phase?: string`, `DefErrorCode`에 `'duplicate_name'`, `DEF_ERROR_TEXT.duplicate_name = '같은 이름의 흐름이 있습니다'`
- 규칙: `phase`가 글자가 아니면 정의를 거절한다. 공백뿐이면 저장할 때 뺀다. 이름이 겹치면 `InvalidDefinitionError([{ code: 'duplicate_name', message: 'Another flow has this name.' }])`. 비교 대상은 `acceptEntries`가 받아들이는 다른 항목과 기본 흐름이다(D7)
- 비교 글자: 앞뒤의 공백(`\s`와 U+200B, U+2060. `text.ts`의 `isBlank`와 같은 범위)을 떼고 `toLowerCase()`. `text.ts`에 `trimBlank(s)`와 `nameKey(s)`로 두고, `flow.html`에도 같은 규칙의 도우미를 둔다(Task 5·7). "이름을 바꿈"은 비교 글자가 달라진 것이다. `phase`도 `isBlank`면 빼고, 아니면 `trimBlank`해서 저장한다. `trimBlank`는 양 끝에서 한 글자씩 안쪽으로 본다. `/[\s…]+$/` 같은 정규식은 글자 사이에 공백이 길게 이어지면 제곱 시간이 걸려(20만 자에 17초) 허브가 멈춘다. 가운데에 긴 공백이 든 글자로 테스트한다
- 고치기와 지우기는 기본 흐름의 id와 정확히 같을 때만 막는다(`refusePreset`). 손으로 적은 id `SDD`인 내 흐름은 목록에 나오므로 고치고 지울 수 있어야 한다. `newFlowId`는 그대로다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'a step keeps its phase through a save and a reload'`: `phase: '설계'`가 파일과 `loadDefinitions` 결과에 그대로 있다. `'  '`는 키가 없어진다. `phase: 1`은 `bad_value`
  - `'a flow without phases is written without them'`: 저장한 글자에 `"phase"`가 없다
  - `'a new flow cannot take a used name'`: 파일에 `Mine`이 있을 때 `' mine '`과 `SDD`는 `duplicate_name`이고 파일 바이트가 같다
  - `'a flow keeps a name that was already doubled, but cannot move to one'`: `Mine`이 둘인 파일에서 이름을 그대로 두고 저장하면 성공, 다른 흐름을 `Mine`으로 바꾸면 `duplicate_name`
  - 위 테스트에 NBSP·U+3000·U+200B로 둘러싼 이름과 `École`/`école`을 더하고, 이 공백만으로 된 `phase`가 없어지는지 본다
  - `'a user flow whose id differs from a preset only in case can be changed and deleted'`: `SDD`는 되고 `sdd`는 `forbidden`. 지금 `SDD`를 거절하는 테스트를 대신한다
- [ ] **Step 2: 실행해 실패 확인** — 위 세 파일. Expected: `phase: 1`이 통과해 FAIL
- [ ] **Step 3: 구현** — 겹친 이름으로 새 흐름을 저장하던 기존 테스트는 이름만 다르게 고친다
- [ ] **Step 4: 실행해 통과 확인** — 위 파일과 `flow-def-store`·`flow-definition`·`hub-flow`·`dashboard-flow` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): store the phase of a step and refuse a used flow name"`

### Task 4: 허브가 모델 목록을 화면에 전달

의존: Task 1, 2, 3

**Files:**
- Modify: `src/hub/flows.ts`, `src/hub/server.ts`(만들 때 알림 연결), `test/isolate-home.ts`(`CODEX_HOME`을 지운다)
- Test: `test/hub-flow.test.ts`, `test/hub-flow-gate.test.ts`, `test/hub-features-flow.test.ts`(가짜 `models`), `test/flow-models.test.ts`

**Interfaces:**
- Consumes: `ModelBook`, `FlowPolicy`의 `models` 옵션
- Produces:
  - `FlowManagerOptions.models?: ModelSources`, `FlowManagerOptions.onChange?: () => void`(목록이나 오류가 바뀐 AI마다 한 번, 정의를 저장·삭제한 뒤 한 번)
  - `GET /api/flows/meta`에 `models: Record<Ai, AiModels>`. 꺼진 AI는 `{ list: [], readAt: null }`
  - `POST /api/flows/models/refresh`(본문 `{}`) → 읽기가 끝난 뒤 200 `{ models }`. 일부가 실패해도 200이고 그 AI에 `error`가 있다
- 규칙: 보관 파일은 `path.join(dir, 'models.json')`. `wanted`는 `aiOn(ai)`이고 설치된 AI. 실제 읽기(`defaultModelSources`)는 `models`·`agent`·`aiInstalled` 가운데 하나도 주어지지 않았을 때만 쓴다. 만들 때와 meta를 읽을 때 `refreshIfStale()`, 정책이 바뀌어 AI가 새로 켜졌을 때도 부른다. `stop()`에서 `ModelBook.stop()`. 서버는 `onChange`에서 `{ type: 'flow_config' }`를 로컬 대시보드에 보낸다(화면이 이미 이 메시지로 다시 읽는다)
- `FlowPolicy`를 만드는 두 곳(생성자, `readPolicy`)에 같은 `ModelBook`을 넘긴다
- 다시 읽기 경로는 다른 Flow 경로와 같은 인증·로컬 접속·Flow 켜짐 검사 뒤에 있고, `readFlowBody(req, [])`를 통과한 뒤에만 읽기를 시작한다. 정의 저장처럼 복구 중에도 된다
- 실제 읽기를 쓰게 되는 기존 테스트의 허브(대역 agent도 `aiInstalled`도 없는 것)에는 가짜 `models`를 준다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'meta lists the models of the AIs that are on'`: 가짜 목록을 주고 Gemini를 끔 → `models.codex.list`가 있고 `models.gemini`는 `{ list: [], readAt: null }`
  - `'a finished read tells local dashboards to load again'`: 읽기가 끝나면 로컬 대시보드 소켓이 `flow_config`를 한 번 받는다(AI 하나의 목록만 바뀌게 한다). 같은 목록을 다시 읽으면 받지 않는다
  - `'refresh answers with the lists and the failure'`: `gemini`가 던지는 상태로 POST → 200, `models.gemini.error`가 글자
  - `'a flow saved with a listed model starts without editing the config'`: 조합에 없고 목록에 있는 모델로 저장 → `warnings`가 비어 있고 시작이 201
  - `'a config change keeps the model list'`: 목록에만 있는 모델을 읽은 뒤 AI를 켜 둔 채 설정을 다시 읽게 함 → meta·저장 경고·시작이 모두 같은 목록을 쓴다
  - `'a refused refresh reads nothing'`: 모르는 필드·배열·`null`·깨진 JSON·1MB 넘는 본문은 400, 토큰 없음·원격 접속·Flow 꺼짐은 지금 다른 Flow 경로와 같은 코드. 모두 읽기 0회
  - `'saving or deleting a flow tells the other local dashboards'`: 한쪽에서 POST하면 다른 로컬 대시보드 소켓이 `flow_config`를 받고, 거절된 저장에서는 받지 않는다
  - `'the default sources read the Codex cache and the agy command'`: 임시 `CODEX_HOME`의 파일과 넣어 줄 수 있는 `exec`(`readAgyLimits`와 같은 방식. 명령과 인자 `['models']`를 비교)로 기본 읽기를 확인. Windows에서는 `execFile`이 `.cmd` 대역을 실행하지 못한다(Task 1에서 만든 읽기 함수가 `exec`를 받게 한다. `flow-models.test.ts`에 둔다)
- [ ] **Step 2: 실행해 실패 확인** — `test/hub-flow.test.ts`. Expected: `models`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인** — `hub-flow`·`hub-flow-gate`·`hub-features-flow`·`hub-features-flow-settings`·`flow-models` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(hub): send the model lists to the flow page"`

### Task 5: 줄 화면으로 바꾸고 Drawflow 없애기

의존: Task 3, 4

**Files:**
- Modify: `src/dashboard/flow.html`, `src/hub/server.ts`(`FLOW_VENDOR_PREFIX` 경로), `src/flow/paths.ts`(`resolveVendorPath`), `package.json`(build의 vendor 복사)
- Delete: `src/dashboard/vendor/`
- Test: `test/dashboard-flow.test.ts`, `test/hub-flow.test.ts`, `test/hub-flow-gate.test.ts`, `test/flow-paths.test.ts`

**Interfaces:**
- Produces(`flow.html`의 helpers 구역, 모두 원본을 바꾸지 않는다):
  - `orderedNodes(def)`: 순서대로 놓은 노드 배열
  - `lanesOf(def): Array<{ name: string, ids: string[] }>`: 이름은 Task 3의 `trimBlank`와 같은 규칙으로 다듬어 비교한다. 공백뿐인 `phase`는 없는 것과 같다. `renameLane`의 비교와 저장도 같다
  - `chainEdges(nodes, edges)`: 노드 순서로 `next`를 다시 만들고, 양 끝이 남아 있는 `reject`만 잇는다
  - `insertStep(edit, node, afterId | null)`: 앞 단계의 `phase`를 물려받는다. null이면 맨 끝에 새 큰 단계로 넣는다
  - `moveStep(edit, id, { before: id } | { endOf: laneIndex })`: 놓은 줄의 `phase`를 받는다. `laneIndex`는 옮기기 전의 줄 번호다(줄에 하나뿐인 단계를 옮기면 그 줄이 없어진다)
  - `shiftStep(edit, id, -1 | 1)`: 이웃이 같은 줄이면 자리를 바꾸고, 다른 줄이면 순서는 두고 `phase`만 그 줄로 바꾼다. 끝에서는 그대로다
  - `removeStep(edit, id)`, `splitLane(edit, id)`(그 단계부터 줄 끝까지 새 큰 단계), `newPhaseName(nodes)`(`큰 단계 N`, 안 쓰는 가장 작은 N)
  - `renameLane(edit, laneIndex, name): { nodes } | { error }`: 바로 옆 줄과 같은 이름이면 `바로 옆 큰 단계와 이름이 같습니다`
  - `reworkTargets(def, node): Array<{ id, label }>`: 앞 단계 중 검토는 구현, 사람 확인은 대화·작성·구현
  - `reworkProblem(def, node): string`: 정상이면 ''. `되돌릴 단계가 이 단계보다 뒤에 있습니다` 또는 `되돌릴 단계를 고르세요`(검토만)
  - `reworkNote(def, node): string`: `구현으로, 최대 2회`, `Write plan으로` 등. 되돌릴 단계가 없으면 ''
  - `stepHtml(def, node, step, opts: { edit, selected, issue })`, `lanesHtml(def, run, opts)`
  - 위에서 노드·선을 바꾸는 함수는 `{ nodes, edges }`를 돌려준다
- 화면 규칙:
  - 종류 이름 "리뷰"를 "검토"로 바꾼다(`KIND_NAMES`와 오류 문구). `ROLE_NAMES`의 작업 리뷰는 그대로 둔다. 이 글자를 비교하던 기존 테스트도 고친다
  - 모양과 색 값은 목업의 CSS를 그대로 쓴다. 두 테마의 변수(`--step`, `--step-review`, `--step-review-2`, `--gate`, `--gate-text`, `--gate-dim`, `--st-done`, `--st-running`, `--st-wait`, `--st-fail`, `--st-todo`)를 지금 테마 변수 옆에 둔다. 보고는 기본 채움을 쓴다. `--step-tool`은 4단계에서 넣는다
  - 단계는 이름, `종류 · 담당`, 구현이면 `implementText`, 되돌림 글, 실행 기록이면 상태 글 순서다. 등급이 있는 구현의 담당은 `상 Opus · 중 Sonnet · 하 Haiku`처럼 등급마다 맨 앞 모델이다
  - 상태 채움은 `graphStatus`로 정한다: done / running / awaiting·limit_wait → wait / failed·aborted·cancelled → fail / skipped → skip / pending → todo. 상태 글은 지금의 `stepStatusText`
  - 실행 기록에서는 실제로 되돌린 적이 있을 때만 되돌림 글을 보인다: `구현으로 1회 되돌림`(`decisions`의 `reworkTo`를 센다). 목업의 `.run .back{display:none}`은 가져오지 않는다. 이 글은 보여야 한다
  - 편집할 때 각 줄 끝에 `+ 단계`, 맨 아래에 `+ 큰 단계`. 누르면 종류 6개를 고른다. 새 검토는 바로 앞 구현을 되돌릴 단계로 잡는다. 줄 이름을 누르면 그 자리에서 고친다. 이름이 없는 줄은 `이름 붙이기`로 보인다
  - 단계는 끌거나, 포커스를 두고 Alt+←/→로 옮긴다. Delete로 지운다(누르고 있어도 하나만). 하나 남은 단계는 지울 수 없다
  - 끄는 중이거나 줄 이름을 쓰는 중에는 다시 그리지 않고, 끝난 뒤 한 번 그린다. 만든 HTML이 직전과 같으면 다시 넣지 않는다
  - 오류·경고가 있는 단계는 아래 테두리 색과 `오류`·`경고` 글로 표시한다
- `editSaveBody`는 D2의 `x`·`y`를 적는다. `startEdit`는 노드를 순서대로 놓고 선도 `chainEdges`로 정리한 뒤 기준값을 잡는다

- [ ] **Step 1: 실패하는 테스트 작성** — `chain(...[id, phase])`는 대화 노드를 적은 순서대로 이은 `{ id, name, preset, nodes, edges }`를 만드는 새 테스트 도우미다

```ts
test('steps next to each other with the same phase share a row', () => {
  const { lanesOf } = loadHelpers(FLOW_HTML);
  const def = chain(['a', '설계'], ['b', '설계'], ['c', '구현'], ['d', '설계']);
  assert.deepEqual(plain(lanesOf(def)), [
    { name: '설계', ids: ['a', 'b'] }, { name: '구현', ids: ['c'] }, { name: '설계', ids: ['d'] }]);
  assert.deepEqual(plain(lanesOf(PRESETS[0])), [{ name: '', ids: ['chat', 'implement', 'review', 'report'] }]);
});
test('moving a step rebuilds the next lines and takes the row it lands in', () => {
  const { moveStep } = loadHelpers(FLOW_HTML);
  const edit = chain(['a', '설계'], ['b', '설계'], ['c', '구현']);
  const moved = plain(moveStep(edit, 'a', { endOf: 1 }));
  assert.deepEqual(moved.nodes.map((n: any) => [n.id, n.phase]), [['b', '설계'], ['c', '구현'], ['a', '구현']]);
  assert.deepEqual(moved.edges, [{ from: 'b', to: 'c', kind: 'next' }, { from: 'c', to: 'a', kind: 'next' }]);
  assert.deepEqual(plain(edit.nodes.map((n: any) => n.id)), ['a', 'b', 'c']);
});
```

  - `'an old flow opens clean and keeps its meaning when saved'`: `x`·`y`가 뒤섞이고 노드 배열 순서가 흐름 순서와 다른 정의 → `isDirty` false. `editSaveBody`의 `x`는 `[0, 240, 480, …]`, `y`는 모두 0이고, `prepareEntry`를 거친 뒤 담당·지시문·`reject` 선이 원래와 같다. 단계를 옮겼다가 되돌려 놓으면 다시 `isDirty` false다
  - `[a: 설계] [b: 구현]`에서 `a`를 `{ endOf: 1 }`로 옮기면 `b`, `a` 순서의 구현 한 줄이 된다
  - `'a rework target moved behind its review stays and is explained'`: 구현을 검토 뒤로 옮김 → `reject` 선이 남고 `reworkProblem`이 `되돌릴 단계가 이 단계보다 뒤에 있습니다`, `prepareEntry`가 거절한다. 다시 앞으로 옮기면 ''
  - `'removing the target of a review asks for a new one'`, `'shifting past the end of a row changes only the row'`, `'a row cannot take the name of the row next to it'`, `'splitting a row names the rest with the first free number'`
  - `'a new review goes back to the implementation before it'`
  - `'steps escape names and phases'`: 이름·`phase`에 `<img onerror>` → 글자로 나온다
  - `'step rows show state, tiers and rework'`: 위 상태 6가지의 클래스, 등급 글, `구현으로, 최대 2회`, 실행에서 되돌림이 없으면 글이 없음
  - `'a run update does not redraw rows while a step is dragged'`: 끄는 동안 줄 HTML이 달라지는 갱신을 넣고, 놓기 전에는 쓰기가 없고 놓은 뒤 한 번 쓰는지 본다
  - 공백뿐인 `phase`(NBSP, U+200B)가 옆 줄과 나뉘지 않는지, 바로 옆 이름과 공백만 다른 이름을 거절하는지 본다
  - `loadFlowPage`를 넓힌다: `prompt`·`confirm`의 답을 정하고 부른 기록을 남기고, 보낸 요청의 URL과 해석한 본문을 기록하고, 요소와 `window`의 이벤트를 실제로 일으키고, `innerHTML` 쓰기를 셀 수 있게 한다. Task 6·7도 쓴다
  - 지울 것: Drawflow에만 쓰이던 함수의 테스트(`edgeStates`, `nodeHtml`, `connectEdge`, `outputsFor`, `edgeFromConnection`, `connectionOf`, `drawOutputs`, `portAllowed`, `canvasSpot`, `isCanvasClick`, `nodePosition`, `deleteKeyAction`, `shouldRedraw`)와 vendor 경로 테스트. `hub-flow-gate.test.ts`에는 `/flow/vendor/drawflow/drawflow.min.js`가 404라는 확인을 남긴다(인증하고 Flow를 켠 허브에서). `hub-flow.test.ts`와 `hub-flow-gate.test.ts`에서 옛 파일이 200이거나 화면에 들어 있다고 보던 확인은 지우고, 인증·로컬 접속 확인은 남은 `/flow` 화면과 API 경로로 바꿔 유지한다
- [ ] **Step 2: 실행해 실패 확인** — `test/dashboard-flow.test.ts`. Expected: `lanesOf`가 없어 FAIL
- [ ] **Step 3: 구현** — 지금의 편집·복제 버튼은 이 작업에서 그대로 둔다(Task 7에서 바꾼다). 끝나면 `rg -ni drawflow src test package.json`에 위 404 확인만 남는다
- [ ] **Step 4: 실행해 통과 확인** — 위 테스트 네 파일 PASS, `npm run build` 0, `dist/dashboard/vendor`가 없음
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): show a flow as rows of steps instead of a node graph"`

### Task 6: 단계 설정 칸과 모델 고르기

의존: Task 5

**Files:**
- Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`

**Interfaces:**
- Consumes: `meta.models`, `meta.combos`, `reworkTargets`, `reworkProblem`, `shiftStep`, `splitLane`, `removeStep`
- Produces:
  - `modelRows(meta, opts): Array<{ ai, name, error?, options: Array<{ model, effort, disabled, why }> }>`: Claude, Codex, Gemini 순서. 모델과 effort가 모두 같은 것은 한 번만 보인다. 목록에 있는 모델인데 조합에만 있는 effort(예: `ultra`)는 그 모델 줄의 끝에 더한다. 목록에 없는 모델은 그 AI의 마지막에 모델 이름 그대로 한 줄로 붙인다. `comboChoices`를 대신하고 `why` 규칙은 그대로다
  - `setKnownModels(models)`와 `roleText(a)`: D6의 버전 표시. 목록을 모르면 지금과 같다
  - `setRework(edges, nodeId, targetId | null)`
- 화면 규칙:
  - `+ 모델`을 누르면 AI별 제목 아래 모델 한 줄에 effort 버튼이 나온다. 이미 고른 것은 눌린 모양이다. 높이는 최대 320px에서 스크롤한다
  - 목록 아래에 `목록 다시 읽기` 버튼과 읽은 시각. 읽지 못한 AI에는 `목록을 읽지 못해 마지막 목록을 보여 줍니다: <이유>`
  - 저장된 모델이 목록에도 조합에도 없으면 칩을 경고색으로 하고 툴팁에 `이 PC의 모델 목록에 없는 모델`. 목록을 아직 읽지 못했으면 표시하지 않는다
  - `combo_not_allowed` 경고는 `이 PC의 모델 목록에 없는 모델: gpt-6.1-astra high`로 보인다. 아직 읽지 못했다는 문구와 Claude 조합이 없다는 문구도 허브의 것을 그대로 보인다(허브가 준 `combo`의 `reason`을 그대로 쓰고 문구를 해석하지 않는다. `combo`가 없는 꺼진 AI 문구는 지금대로)
  - "반려 대상" 읽기 칸을 `고칠 것이 있으면` 선택 칸으로 바꾼다. 값은 `<단계> 단계로 되돌리기`. 사람 확인에는 `바로 앞 작성·구현 단계로 되돌리기`(선 없음, 지금 기본값)가 맨 위다. 문제가 있으면 아래에 빨간 글
  - 칸 맨 아래에 `← 앞으로`, `뒤로 →`, `여기부터 새 큰 단계`, `단계 삭제`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'the picker lists every model of the AIs that are on, then the extra combinations'`: 목록에 `GPT-6.3-Astra`, 조합에 목록에 없는 `my-model high` → Codex 줄이 두 개이고 뒤가 `my-model`. 꺼진 Gemini 줄은 없다. 조합의 `gpt-6.3-astra high`는 겹쳐 보이지 않고 `gpt-6.3-astra ultra`는 그 모델 줄에 보인다
  - `'an older model with the same short name shows its version'`: 목록 순서가 6.3-astra, 6.2-astra → `Astra high`와 `Astra 6.2 high`. `setKnownModels(null)`이면 둘 다 `Astra high`. Neon low~xhigh는 모두 `Neon <effort>`, 옛 Neon이 뒤에 있으면 그것만 버전이 붙는다. 목록에 없는 `gpt-6.1-astra`는 `Astra 6.1 high`
  - `'a failed list still offers the last one and says why'`: `error`와 `list`가 함께 있으면 버튼과 이유가 모두 나온다
  - `'a model that left the list is marked, an unread list marks nothing'`
  - `'the rework choice writes and clears the reject line'`: 검토의 선택지는 앞쪽 구현뿐, 사람 확인에서 기본값을 고르면 `reject` 선이 없어진다
  - `'a combination warning names the model'`
  - `comboChoices`를 쓰던 기존 테스트(Gemini 쓰기 제한 등)는 `modelRows`로 옮기고 확인하는 내용은 유지한다
- [ ] **Step 2: 실행해 실패 확인** — Expected: `modelRows`가 없어 FAIL
- [ ] **Step 3: 구현** — `wireRoleChips`는 다시 그릴 함수를 인자로 받게 한다(Task 7에서 왼쪽 지휘자 칸도 쓴다). "반려 선을 그으세요"처럼 선 긋기를 말하는 문구는 모두 고친다
- [ ] **Step 4: 실행해 통과 확인** — `test/dashboard-flow.test.ts`, `test/dashboard-flow-markdown.test.ts` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): pick any model of this PC and the step to go back to in the step panel"`

### Task 7: 흐름 편집과 실행 기록 나누기, 바로 편집

의존: Task 6

**Files:**
- Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`

**Interfaces:**
- Produces:
  - `state.view: 'edit' | 'runs'`. 처음은 `edit`, 바꾸면 `localStorage`의 `claude-alarm-flow-view`에 남긴다
  - `flowListRows(defs, edit): Array<{ id, name, preset, steps, selected, dirty }>`: 내 흐름 다음에 기본 흐름. 저장 전인 새 흐름은 맨 위에 보인다
  - 편집 상태에 `origin: 'own' | 'preset' | 'new'`를 둔다. 기본 흐름을 바로 고치는 것은 `preset`, 저장 전인 새 흐름과 복제는 `new`. 저장에 성공하면 `own`이 된다. 목록·이름 묻기·되돌리기·`reopenPlan`은 이 값으로 가른다
  - `newFlowSource(names, combos)`(켜져 있는 AI로 첫 담당을 채운다): 이름 `새 흐름`(겹치면 `새 흐름 2`), 대화 → 구현 → 보고
  - `nameProblem(name, edit, defs): string`: `이름을 적으세요`, `같은 이름의 흐름이 있습니다`, ''. D7과 같은 기준
  - `reopenPlan(edit, defs): 'keep' | 'reopen' | 'gone'`: 고친 것이 있거나 해시가 같으면 keep, 고친 것이 없고 해시가 다르면 reopen, 고친 것이 없고 그 흐름이 없으면 gone. `preset`은 `defs.presets`에서 찾아 새 해시만 받고 gone이 되지 않는다. `new`는 언제나 keep
- 다시 읽기와 저장의 순서:
  - 저장이나 삭제가 성공하면 그 전에 보낸 정의 읽기의 응답은 버리고 새로 읽는다. 저장이나 삭제를 보내는 동안에는 `reopenPlan`을 적용하지 않고 끝난 뒤 다시 읽어 적용한다
  - 정의는 `flow_config`를 받을 때, 그리고 창이 다시 보이거나 포커스를 받을 때 `loadMeta()`로 다시 읽는다(손으로 고친 파일을 알아내는 때. 실행 화면의 흐름 목록과 막는 이유도 함께 바뀐다). 허브는 파일을 감시하지 않는다
- 화면 규칙:
  - 위쪽에 `흐름 편집`·`실행 기록`. 편집 화면은 왼쪽(흐름 목록, 지휘자), 가운데(줄), 오른쪽(선택한 단계). 실행 기록 화면은 지금의 요청·대화·도식·단계·실행 목록·기록 그대로이고 도식만 줄 화면이다. 정의 오류와 알림은 두 화면 모두에 보인다
  - 흐름을 누르면 바로 편집 상태다. 고른 단계가 없으면 첫 단계를 고른다. 고친 채로 다른 흐름을 누르면 지금 확인 문구를 묻는다
  - 고른 내 흐름 아래에 `이름 바꾸기`·`복제`·`삭제`, 기본 흐름에는 `복제`만. 이름 바꾸기는 그 자리에서 고치고 `저장`할 때 반영한다. 복제와 새 흐름은 저장 전 상태로 열리고 처음부터 "저장 안 됨"이다
  - 기본 흐름을 고쳐 `저장`하면 이름을 묻는다. 처음 값은 `<원래 이름> 사본`. 겹치면 이유를 보이고 다시 묻는다. 취소하면 편집이 그대로 남는다. 저장하면 내 흐름을 이어서 편집하고 원본은 그대로다
  - 저장한 뒤에도 편집 화면에 머문다: `id`·해시·기준값·경고만 바꾸고 고른 단계와 스크롤은 둔다
  - `취소`는 `되돌리기`로 바꾸고 고친 것이 있을 때만 켠다. 누르면 확인하고 파일 내용으로 되돌린다. 저장 전인 새 흐름이면 없앤다
  - 삭제는 확인 뒤 편집을 열 때의 해시로 보낸다. 409면 다시 읽고 `다른 곳에서 바뀌었습니다. 확인 뒤 다시 지우세요`. 다음 삭제는 방금 읽은 해시로 보내고, 확인 창에 새로 읽은 흐름의 이름과 `다른 곳에서 바뀐 내용까지 지웁니다`를 적는다. 고치던 내용과 저장용 해시는 그대로 둔다. 다시 읽었더니 그 흐름이 없으면 이미 지워졌다고 알리고 목록에서 뺀다
  - 지휘자 칸은 왼쪽 목록 아래에 담당 칩과 `결정하고 바로 진행` 체크로 둔다. 오른쪽의 "흐름 설정"은 없앤다
  - 실행 버튼: 고른 흐름이 고치는 중이면 끄고 툴팁 `고친 내용을 저장한 뒤 실행하세요`. 다른 흐름은 실행할 수 있다
  - 900px 아래에서는 왼쪽, 가운데, 오른쪽을 세로로 쌓는다

- [ ] **Step 1: 실패하는 테스트 작성**(`loadFlowPage`로 화면 전체를 돌린다. 기존 도우미 `editFlowPage`는 버튼 대신 이름 바꾸기로 고친 상태를 만들게 바꾼다)
  - `'choosing any flow opens it for editing'`: 내 흐름과 기본 흐름 모두 `#editSave`가 보이고 "저장 안 됨"은 없다
  - `'saving a built-in flow asks for a name and leaves the original'`: 저장 → `SDD 사본`으로 묻고, POST가 `/api/flows/definitions`에 `id` 없이 간다. `SDD`를 적으면 요청 없이 다시 묻는다. 취소하면 요청이 없고 편집이 남는다
  - `'after a save the same step stays selected'`, `'a change made while saving stays unsaved'`
  - `'a file changed elsewhere replaces a clean edit and keeps a changed one'`: `reopenPlan`의 세 결과(기본 흐름과 저장 전 흐름 포함)와, `flow_config`를 받은 화면의 동작
  - `'switching to the runs and back keeps the edit'`: 확인 창이 뜨지 않고 탭 글에 `●`
  - `'the flow being changed cannot be run until it is saved'`: 고친 흐름은 꺼짐, 다른 흐름은 켜짐
  - `'a new flow starts with chat, implement and report'`: 저장 전에 떠나려 하면 확인한다
  - `'a delete refused as changed reloads and says so'`: 두 번째로 확인하고 지우면 새 해시로 보내 성공한다. 취소하면 고치던 내용이 남고, 그 뒤 저장은 여전히 409다. 이미 없어진 흐름도 확인한다
  - `'an old read that ends after a save changes nothing'`: 저장 전에 보낸 GET을 저장 뒤에 끝냄. 고친 흐름과 새로 만든 흐름 모두 id·내용·해시·고른 단계가 그대로이고, 저장하는 동안 고친 것은 "저장 안 됨"으로 남는다
  - `'coming back to the window reads the flows again'`
  - 기본 흐름과 대소문자만 다른 id(`SDD`)의 내 흐름에 `이름 바꾸기`·`삭제`가 있고 요청이 그 id로 간다
  - `'the conductor is set next to the flow list'`
  - 지울 것: 보기·편집 전환에만 쓰이던 함수의 테스트(`flowTools`, `canOpenEdit`, `viewWarnings`, `sideFollowsMeta`, `pairMetaWithHash`, `sameShownFlow`, `sameStoredDef`, `'saved warnings offer to open the edit…'`). Flow 꺼짐·탭 떠나기·저장 409·늦은 응답 테스트는 새 화면에서 같은 내용을 확인하게 고친다
- [ ] **Step 2: 실행해 실패 확인** — Expected: `flowListRows`가 없어 FAIL
- [ ] **Step 3: 구현** — `window.flowCanLeave`·`flowHasUnsaved`·`beforeunload`의 약속은 바꾸지 않는다(`index.html`이 쓴다). 버리고 떠난 뒤 다시 열면 저장된 내용이 보인다
- [ ] **Step 4: 실행해 통과 확인** — `dashboard-flow`·`dashboard-settings` PASS, `npm test` 전체 PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): edit every flow in place and keep runs on their own view"`

### Task 8: 안내 문서와 실제 화면 확인

의존: Task 7

**Files:**
- Modify: `README.md`(78~87행 Flow 설명)
- 확인용 허브와 저장소는 스크래치패드에 둔다(커밋하지 않는다)

- [ ] **Step 1: README 수정** — 모델 조합을 `config.json`에 적는다는 문장을 "편집 화면에서 이 PC의 모델을 고른다. 목록에 없는 이름만 `flow.combos`에 더한다"는 뜻의 영어로 바꾼다. 문서 폴더 설명은 그대로 둔다
- [ ] **Step 2: 격리한 허브 띄우기** — 빌드한 허브를 `HOME`과 `USERPROFILE`을 스크래치패드의 새 폴더로 바꾸고 7980~7988 가운데 빈 포트에서 토큰을 걸어 띄운다. 설정은 기본 조합 4개, 첫 커밋이 있고 그 저장소 자신의 설정에 `user.name`·`user.email`이 있는 임시 git 저장소 하나(홈을 바꾸면 전역 git 설정이 보이지 않아 커밋이 실패한다), 쓸 수 있는 문서 폴더 하나, 구현 전체 권한 켜기, 텔레그램·Webhook·데스크톱 알림 없음. CLI 로그인은 허브의 자식 프로세스에만 필요하다. 실제 `~/.claude`·`~/.codex`·`~/.gemini`를 복사하지 않고 `CLAUDE_CONFIG_DIR`과 `CODEX_HOME`으로 실제 폴더를 가리킨다. agy가 격리한 홈에서 로그인을 찾지 못하면 Gemini 단계만 빼고 그 사실을 적는다. 정의 파일에는 1.18.0에서 만든 모양의 흐름(`reviewEach`, 흩어진 `x`·`y`)을 하나 넣는다
- [ ] **Step 3: 화면으로 확인**(ego-browser, 어두운 테마와 밝은 테마, 폭 1440과 800)
  - 옛 흐름을 열면 "저장 안 됨"이 없다
  - `+ 새 흐름`에서 큰 단계 3개(설계: 대화 / 계획: 작성·사람 확인 / 구현: 구현·검토·보고)를 만들고, 설정 파일을 열지 않고 조합에 없는 모델(Fable, Astra, Helium)을 고르고, 끌어서 순서를 바꾸고, 저장한다
  - 되돌릴 단계를 검토 뒤로 끌면 이유가 보이고 저장이 막힌다
  - 기본 흐름을 고쳐 다른 이름으로 저장하고 원본이 그대로인지 본다
  - 설계의 목표 표와 같은 15단계·큰 단계 6개 흐름(지금 있는 종류로 대신)이 폭 1440에서 한 화면에 들어오는지 본다
  - 화면을 목업과 나란히 놓고 채움, 간격, 글자 크기를 맞춘다
- [ ] **Step 4: 실제 AI로 한 번 실행** — 위 흐름의 모델을 가장 가벼운 것(haiku low, `gpt-6.1-terra` low, Helium low)으로 바꾸고 임시 저장소에 "README에 한 줄 더하기"를 요청한다. 대화 단계에서 한 번 답하고 "설계 확정"을 누르고, 사람 확인에서 승인해 보고까지 돌린다. 실행 기록에서 고른 모델과 실제로 일한 모델이 같은지 확인한다. 사용량을 쓰는 단계는 이것뿐이다
- [ ] **Step 5: 정리와 커밋** — 띄운 허브만 자기 PID로 끄고, 임시 worktree와 폴더를 지운다. `git commit -m "docs: choosing flow models on the page"`

배포는 이 계획에 넣지 않는다. 병합한 뒤 사용자에게 묻고, 배포하면 상시 허브에서 볼 것을 테스트 문서로 남긴다.
