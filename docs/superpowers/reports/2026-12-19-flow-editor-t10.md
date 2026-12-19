---
title: 흐름 탭 흐름 편집기 — T10 빌드와 격리 허브 API 확인 보고
project: claude-alarm
type: task
priority: medium
status: in-progress
startDate: 2026-12-19
progress: 90%
---

# T10 빌드와 격리 허브 API 확인 보고

> **T10 상태: 미완료.** 완료 조건 (a)의 `npm test` 전체 통과를 아직 확인하지 못했다. 원본 `npm test`는 포트 7985 충돌로 14건이 실패한다. 7985가 빈 환경에서 exit 0이 나와야 T10을 완료로 본다. 나머지 조건 (a)의 `tsc --noEmit`·빌드, (b)의 7개 항목, (c)의 PID 정리는 채웠다.

- 대상: 흐름 편집기 T1~T9 구현(브랜치 `flow/mxtzk4yv-951fabe2`). 1·2차 확인의 기준 커밋은 `c88be3a`이다. 3차 확인은 `b809252` 위에 리뷰 3차 수정을, 4차 확인은 그 위에 리뷰 4차 수정을 올린 상태로 했다
- 확인 날짜: 2026-12-19
- 1·2차 확인 때는 코드를 바꾸지 않았다. 리뷰 3차·4차(반려)에서 받은 지적은 고쳤다(아래 「리뷰 3차 수정」「리뷰 4차 수정」 절)

## 요약

| 항목 | 결과 |
|---|---|
| `tsc --noEmit` | 통과 (exit 0, 리뷰 4차 수정 뒤 다시 확인) |
| `npm run build` | 통과 (exit 0, 리뷰 4차 수정 뒤 다시 확인) |
| `npm test` | **미충족: exit 1.** 리뷰 4차 수정 뒤에는 1534개 중 통과 1518, 실패 14, 건너뜀 2였다. 다섯 번 돌렸고, 실패 14개는 매번 포트 7985 충돌이었다(아래 설명). 7985가 빈 환경에서 다시 돌려야 한다 |
| 격리 허브 API 항목 1~7 | 모두 기대한 대로. 6은 2차 확인부터 배열 항목 전체 원문을 비교했다. 리뷰 3차·4차 수정 뒤 새 빌드로 다시 확인했다(3차·4차) |
| 허브 정리 | 띄운 허브 네 개(1차 PID 4996, 2차 PID 30784, 3차 PID 20584, 4차 PID 7028)를 종료했고, 포트 7986이 빈 것을 확인했다 |

## 리뷰 4차 수정 (반려 의견 반영)

| 지적 | 고친 내용 | 확인 |
|---|---|---|
| 오래된 잠금을 회수하다가 다른 허브의 새 잠금을 지울 수 있음 | 회수 과정(잠금이 죽었는지 판단 → 지우기 → 내 잠금 만들기)을 두 번째 잠금 `definitions.json.reclaim.lock` 아래에서만 한다(`reclaimStaleLock`, `src/flow/def-store.ts`). 그래서 회수는 한 번에 한 프로세스만 하고, 판단과 삭제 사이에 다른 프로세스가 끼어들지 못한다. 평소 잠금 얻기는 지금처럼 원자적인 `wx` 생성 한 번이라, 잠금 파일이 없을 때만 성공한다. 회수용 잠금을 남긴 프로세스가 죽었으면 자동으로 지우지 않는다. 자동으로 지우면 같은 경합이 다시 생기기 때문이다. 대신 그 파일 경로를 적은 409로 거부한다 | 단위 테스트 2개를 더했다. 첫째, 회수용 잠금을 살아 있는 프로세스가 쥐고 있으면 죽은 잠금도 지우지 않고 busy 409를 낸다. 회수용 잠금을 치우면 저장되고, 잠금 파일은 둘 다 남지 않는다. 둘째, 죽은 프로세스의 회수용 잠금은 그대로 두고, 그 경로를 메시지에 담아 거부한다. 따로 여러 프로세스 동시 확인도 했다(아래) |
| 예전 정의를 보여 주면서 최신 정의를 지울 수 있음 | 삭제할 때 정의 GET → meta GET → 정의 GET 순으로 읽는다. 앞뒤 해시가 같을 때만 그 meta와 해시를 한 짝으로 쓴다(`pairMetaWithHash`). 새로 읽은 meta의 그 흐름이 화면에 보이던 흐름과 이름이나 정의가 하나라도 다르면 지우지 않는다. 사라졌을 때도 마찬가지다(`sameShownFlow`). 이때는 화면을 새로 읽고 "다른 곳에서 바뀌었거나 사라졌습니다 — 확인 뒤 다시 지우세요"를 보인다. 확인 창에는 새로 읽은 이름을 보이고, 요청에는 짝을 이룬 해시를 보낸다. 그래서 확인 창이 떠 있는 동안 파일이 바뀌면 409가 난다(`src/dashboard/flow.html` `deleteFlow`) | 도우미 테스트 2개를 더했다: 해시 짝 맞추기, 이름·label·모델 변경과 사라짐 판정 |
| 선을 골라도 Delete 키가 캔버스에 가지 않음 | Drawflow의 `connectionSelected` 이벤트에서 캔버스로 포커스를 옮긴다(`focusCanvasForKeys`, 편집 중일 때만). 편집 중 노드를 클릭했을 때도 옮긴다. 노드를 누르면 폼이 다시 그려지면서 입력란에 있던 포커스가 사라지기 때문이다 | 브라우저가 필요해 화면 확인 목록 16번으로 넘겼다. 폼 입력란이 블러될 때의 처리도 봤다. 텍스트는 `input` 이벤트로만 반영되고, 숫자는 그 입력란만 맞춘다. 그래서 캔버스를 다시 그리거나 선 선택을 지우지 않는다 |
| T10 전체 테스트 조건 미충족 | 이 문서 맨 위와 요약에 미완료를 적었다. 7985는 지금도 PID 34332(이 실행의 허브)가 쓰고 있다 | – |

여러 프로세스 동시 확인은 저장소 밖 `w/race.mjs`·`w/race-child.mts`로 했다.
- 각 라운드에서 죽은 PID의 잠금 파일을 둔다. 그 상태에서 프로세스 6개가 같은 시각에 같은 기준 해시로 `saveDefinition`을 부른다.
- 5라운드 모두 결과가 같았다. 성공 1, 나머지는 `conflict`, 파일 항목 1개, 남은 잠금·임시 파일 없음이었다.
```
round 0: 성공 1, 파일 항목 1, 남은 파일 [], 실패 사유 ["conflict"] OK
… (round 1~4 같음)
RESULT: 모든 라운드에서 한 프로세스만 저장
```
- 이 결과에는 rename 직전 해시 재확인(리뷰 3차)도 함께 작용한다. 그래서 회수용 잠금만의 효과를 이것만으로 따로 보이지는 못한다. 회수용 잠금이 판단과 삭제를 막는다는 점은 위 단위 테스트로 확인했다.

리뷰 4차 수정 뒤 실행한 명령과 결과
```
node --import tsx --import ./test/isolate-home.ts --test test/flow-def-store-write.test.ts test/hub-flow.test.ts  → tests 57 / pass 56 / fail 0 (건너뜀 1은 원래 있던 것)
node --import tsx --import ./test/isolate-home.ts --test test/dashboard-flow.test.ts                           → tests 60 / pass 60 / fail 0
npx tsc --noEmit → exit 0
npm run build    → exit 0
npm test         → exit 1, tests 1534 / pass 1518 / fail 14 / cancelled 0 / skipped 2
                   오류 14개 모두 EADDRINUSE 127.0.0.1:7985 (PID 34332가 계속 사용 중)
bash w/round3.sh <t10-home>  (새 빌드, 허브 PID 7028) → 3차와 같은 결과: 1 201, 2 200, 5 409, 4 403·403·403, 7a·7b 400, 7c 201·200 + combo_not_allowed,
                               3 200, 6a·6b·6c 깨진 항목 원문 그대로, D 유효한 같은 id 삭제 409·파일 그대로
```

## 리뷰 3차 수정 (반려 의견 반영)

| 지적 | 고친 내용 | 확인한 테스트 |
|---|---|---|
| 동시 저장이 다른 변경을 덮어씀 | `writeAtomic`이 임시 파일을 쓴 뒤 rename 직전에 원본 해시를 다시 읽는다. 기준 해시와 다르면 임시 파일을 지우고 409를 낸다(`src/flow/def-store.ts`) | `a change written to the file while the temp file is written is kept and the save or delete is a conflict`: 저장, 삭제, 파일이 없던 첫 저장 세 경우 |
| 30초 넘은 잠금을 주인이 살아 있어도 회수함 | 주인 PID가 살아 있으면 잠금을 회수하지 않는다. 기다릴 시간이 지나면 잠금 파일 경로와 PID를 적은 409로 거부한다. 나이로 회수하는 건 PID가 적혀 있지 않은 잠금뿐이다 | 기존 `an old lock is treated as stale even when its pid looks alive`를 `an old lock whose pid is alive is not taken over…`로 뒤집었다. `an old lock without a readable pid is cleared…`를 더했다 |
| 삭제한 흐름이 같은 id의 다른 정의로 다시 나타남 | 지우려는 항목 뒤에 같은 id의 유효한 정의가 있으면 삭제를 409(`DUPLICATE_ID_MESSAGE`)로 거부한다. 파일은 그대로 둔다 | `deleting an id that a later valid entry also uses is a conflict…` |
| 저장·삭제 뒤 오른쪽 패널에 이전 설정이 남음 | `loadMeta()`가 캔버스를 다시 그린 뒤 오른쪽 패널도 다시 그린다. 단 실행이나 편집이 아니라 흐름을 보여 줄 때만이다(`sideFollowsMeta`). 실행 패널에서 쓰던 답이 지워지지 않게 하려는 것이다. 선택해 둔 노드가 새 흐름에 없으면 기본 노드를 보인다(`src/dashboard/flow.html`) | `a meta reload redraws the side panel only when it shows a flow…` |
| 보고 노드에서 next 선을 그을 수 없음 | `outputsFor('report')`를 0에서 1로 바꿨다. `보고 → 대화` next 선을 그릴 수 있고, 허브도 이 선을 받아들인다(`prepareEntry` ok) | 단자 테스트 두 개의 기대값을 새 동작으로 고쳤고, 보고에서 그은 선이 `prepareEntry`를 통과하는지도 본다 |
| T10을 완료로 표시함 | 이 문서 맨 위에 "T10 상태: 미완료"를 적었다 | – |

- 남는 틈: rename 직전에 다시 확인해도, 확인한 뒤 rename까지의 아주 짧은 사이에 외부 편집기가 저장하면 그 변경은 여전히 덮일 수 있다. 외부 편집기는 잠금을 지키지 않으므로 이 틈을 완전히 없앨 수는 없다.
- 남는 틈: PID가 재사용되면, 죽은 허브의 잠금이 살아 있는 것처럼 보일 수 있다. 이때는 자동으로 풀지 않고, 잠금 파일 경로와 PID를 메시지로 알려 사람이 지우게 했다.
- 리뷰 3차 수정 뒤 실행한 명령과 결과
  ```
  node --import tsx --import ./test/isolate-home.ts --test test/flow-def-store-write.test.ts test/flow-def-store.test.ts \
       test/flow-def-store-prepare.test.ts test/hub-flow.test.ts       → tests 90 / pass 89 / fail 0 (건너뜀 1은 원래 있던 것)
  node --import tsx --import ./test/isolate-home.ts --test test/dashboard-flow.test.ts   → tests 58 / pass 58 / fail 0
  npx tsc --noEmit → exit 0
  npm run build    → exit 0
  npm test         → exit 1, tests 1530 / pass 1514 / fail 14 / cancelled 0 / skipped 2
                     실패 14개 모두 codex-questions.test.ts, 오류 14개 모두 EADDRINUSE 127.0.0.1:7985 (PID 34332가 계속 사용 중)
  ```

## (a) 빌드와 테스트

```
npx tsc --noEmit      → exit 0
npm run build         → exit 0 (dist/dashboard/flow.html, vendor 복사됨)
npm test              → exit 1
  # tests 1526
  # pass 1510
  # fail 14
  # skipped 2
```

### `npm test` 실패 14개
- 14개 모두 `test/codex-questions.test.ts`에서 났다. 오류는 모두 `listen EADDRINUSE: address already in use 127.0.0.1:7985`이다.
- 이 테스트는 포트를 `const PORT = 7985`(`test/codex-questions.test.ts:12`)로 고정해 쓴다. 그런데 확인하는 동안 이 흐름 실행을 돌리던 시험 허브가 7985를 쓰고 있었다. 그 허브의 PID는 34332, 명령줄은 `node …/scratchpad/hub-build/dist/cli.js hub start`이다. 이 작업에서 띄운 프로세스가 아니라서 건드리지 않았다.
- 코드 문제인지 가리려고 포트만 바꾼 임시 사본으로 같은 테스트를 돌렸다. 사본은 돌린 뒤 바로 지웠다.
  ```
  sed 's/^const PORT = 7985;/const PORT = 7988;/' test/codex-questions.test.ts > test/zz-t10-port.test.ts
  node --import tsx --import ./test/isolate-home.ts --test --test-timeout=60000 test/zz-t10-port.test.ts
    # tests 14
    # pass 14
    # fail 0
  rm test/zz-t10-port.test.ts
  ```
- 따라서 실패는 흐름 편집기 변경과 상관없는 환경 문제로 본다.

### 7985가 빈 환경에서 다시 돌리기: 아직 못 함
리뷰 2차에서 7985가 빈 환경에서 원본 `npm test`를 다시 돌리라는 지적을 받았다. 그 전에 포트 상태부터 다시 확인했다.
```
netstat -ano | grep LISTENING | grep ":7985 "
  TCP    127.0.0.1:7985   0.0.0.0:0   LISTENING   34332
Get-CimInstance Win32_Process -Filter 'ProcessId=34332'
  CommandLine: node.exe …/scratchpad/hub-build/dist/cli.js hub start
```
- PID 34332는 이 흐름 실행 자체를 돌리는 허브다. 이 허브를 내리면 지금 실행이 멈춘다. 그리고 이 작업에서 띄운 프로세스가 아니므로 종료하지 않았다.
- 그 상태에서 원본 `npm test`를 세 번째로 돌린 결과도 앞의 두 번과 같았다.
  - exit 1, tests 1526 / pass 1510 / fail 14 / cancelled 0 / skipped 2
  - 실패 14개는 모두 `codex-questions.test.ts`였고, 오류도 모두 `EADDRINUSE 127.0.0.1:7985`였다.
- 7985를 쓰는 다른 테스트 파일은 없다. 이 저장소의 허브 테스트는 79xx 포트를 하나씩 고정해 쓴다(7965, 7976~7999, 그중 7980·7981·7982·7983·7984·7985·7987·7989 등).
- 이번 작업에서 테스트 코드는 고치지 않았다.
- **남은 일**: 이 실행이 끝나 7985가 비면 worktree나 main에서 `npm test`를 한 번 돌리고, exit 0인지 확인한다. 이 실행 허브의 포트를 테스트가 쓰지 않는 번호로 옮기면 같은 충돌이 다시 나지 않는다.

## (b) 격리 허브 API 확인

### 준비
- 격리 HOME: `%TEMP%/claude/s/463220734259/scratchpad/t10-home`. 허브 프로세스에만 `HOME`·`USERPROFILE`로 주었다.
- 포트를 정하는 방법은 먼저 도움말로 확인했다. 확인한 CLI는 worktree 빌드다(`node dist/cli.js` = `claude-alarm`).
  ```
  $ HOME=<t10-home> USERPROFILE=<t10-home> node dist/cli.js hub --help
  Unknown hub command: --help            ← exit 1, 아래 전체 사용법이 나옴
  …
    claude-alarm hub start [-d]   Start the hub server (-d for daemon)
    claude-alarm hub stop         Stop the hub daemon
    claude-alarm hub status       Show hub status
  …
  ```
  - 사용법 어디에도 포트 옵션이 없다.
  - 코드에서도 `hubStart`는 `const port = config.hub.port ?? DEFAULT_HUB_PORT`(`src/cli.ts:118`)로 포트를 읽는다. config 형식은 `hub: { host, port, token? }`이다(`src/shared/types.ts` `AppConfig`, 기본값 7900은 `src/shared/constants.ts`).
  - 그래서 포트는 격리 config의 `hub.port`로 정했다.
- 포트: 7986. 띄울 때마다(1차·2차) `netstat -ano`로 7986~7988이 모두 비어 있음을 확인했다.
- `.claude-alarm/config.json`. 텔레그램은 넣지 않았고, 데스크톱 알림과 소리는 껐다.
  ```json
  {
    "hub": { "host": "127.0.0.1", "port": 7986, "token": "t10-…(임시)" },
    "notifications": { "desktop": false, "sound": false },
    "webhooks": [],
    "flow": {
      "enabled": true,
      "combos": [ { "ai": "claude", "model": "claude-opus-5-5", "effort": "high" } ],
      "repos": [ { "id": "repo", "path": "<t10-home>/repo" } ],
      "docDirs": [ { "id": "docs", "path": "<t10-home>/docs" } ]
    }
  }
  ```
- 허브 실행: `HOME=<t10-home> USERPROFILE=<t10-home> node dist/cli.js hub start`
  - 7986에서 듣는 PID는 `netstat -ano`로 확인했다. 1차(항목 0~7)는 4996, 2차(항목 6 다시 확인)는 30784이고, 명령줄은 둘 다 `node.exe dist/cli.js hub start`였다.
  - 2차 전에 1차 정의 파일을 `w/definitions-round1.json`으로 옮겨, 파일이 없는 상태(`hash:"none"`)에서 다시 시작했다.
- 요청 형식. 본문 파일은 GET으로 받은 프리셋을 node로 고쳐 만들었다.
  ```
  curl -s -w "status %{http_code}" -H "Authorization: Bearer <임시 토큰>" \
       -H "Content-Type: application/json" --data-binary @<본문.json> http://127.0.0.1:7986<경로>
  ```
- 실제 7900 허브, 실제 `~/.claude-alarm`, 텔레그램은 쓰지 않았다.

### 0. 첫 GET (파일 없음)
`GET /api/flows/definitions` → **200**
```json
{"hash":"none","presets":["design-then-implement","sdd"],"defs":[],"problems":[],"allowFullAccess":true}
```

### 1. 프리셋 복제 저장 → 201, 정책 기본값 없음 ✅
- 요청: `POST /api/flows/definitions`, 본문은 `{ name:"내 SDD", nodes/edges: sdd 프리셋 그대로, baseHash:"none" }`
  - 보낸 노드에 model·effort는 없다. `[["chat","claude"],["plan","claude"],["approve"],["implement","codex"],["final-review","codex"],["report"]]`
- 응답: **201** `{"id":"flow-azlwwzkj","hash":"cfb6860d…","warnings":{…}}`
  - warnings에는 codex 노드의 `missing_field`(model/effort)가 나왔다. 시험 config에 codex 조합이 없어서이고, 저장은 됐다.
- 응답 해시와 파일 sha256이 같았다. 둘 다 `cfb6860dcc9642b2…`
- 파일 안에서 `claude-opus-5-5`·`"high"`·`"model"`·`"effort"`·`"preset"`이 나오는 줄 수는 **0**이다. 정책이 claude 노드에 채워 넣는 `claude-opus-5-5/high`가 저장되지 않았다.
- 파일 발췌
  ```json
  [
    {
      "id": "flow-azlwwzkj",
      "name": "내 SDD",
      "nodes": [
        { "id": "chat", "kind": "chat", "label": "Design", "x": 0, "y": 0, "ai": "claude" },
        { "id": "plan", "kind": "write", "label": "Write plan", "x": 240, "y": 0, "ai": "claude", "write": { "plan": true } },
        { "id": "approve", "kind": "approve", "label": "Approve plan", "x": 480, "y": 0, "approve": { "reworkTo": "plan" } },
        …
  ```
  실제 파일은 한 줄에 키 하나씩 2칸 들여쓰기로 저장되어 있다. 위 발췌는 줄을 줄여 옮긴 것이다.

### 2. 사용자 흐름 덮어쓰기 → 200, 파일 반영 ✅
- 요청: `POST /api/flows/definitions/flow-azlwwzkj`. 1의 본문에서 name을 "내 SDD 고침", chat의 label을 "설계 대화", instruction을 "짧게 묻기", x를 33으로 바꾸고, baseHash는 1의 응답 해시로 보냈다.
- 응답: **200** `{"id":"flow-azlwwzkj","hash":"8cd8bb10…"}`
- 파일 발췌: 항목 수 1, `flow-azlwwzkj 내 SDD 고침`
  ```json
  {"id":"chat","kind":"chat","label":"설계 대화","x":33,"y":0,"ai":"claude","instruction":"짧게 묻기"}
  ```

### 3. 사용자 흐름 삭제 → 200, 파일에서 빠짐 ✅
- 요청: `POST /api/flows/definitions/flow-azlwwzkj/delete`, 본문 `{"baseHash":"<현재 sha256>"}`
- 응답: **200** `{"hash":"7580ad91…"}`. 이 값은 파일 sha256과 같다.
- 파일에 `flow-azlwwzkj`가 없다(`includes` → false). GET의 `defs`와 `GET /api/flows/meta`의 `flows`에서도 빠졌다.
- 같은 요청을 옛 해시로 다시 보내면 **409**, 새 해시로 다시 지우려 하면 **404** `{"error":"흐름이 없음: flow-azlwwzkj"}`

### 4. 프리셋 id로 덮어쓰기·삭제 → 403 ✅
| 요청 | 상태 | 응답 |
|---|---|---|
| `POST /api/flows/definitions/sdd` | **403** | `{"error":"프리셋은 고치거나 지울 수 없음"}` |
| `POST /api/flows/definitions/SDD` (대소문자 다름) | **403** | 같음 |
| `POST /api/flows/definitions/design-then-implement/delete` | **403** | 같음 |
| 참고: `POST /api/flows/definitions/flow-nothere` | 404 | `{"error":"흐름이 없음: flow-nothere"}` |

세 요청 뒤에도 파일 sha256은 그대로였다.

### 5. 옛 해시로 저장 → 409 ✅
| 요청 | 상태 | 응답 |
|---|---|---|
| 2를 저장한 뒤 1의 해시로 `POST /api/flows/definitions/flow-azlwwzkj` | **409** | `{"error":"다른 곳에서 정의 파일이 바뀜 — 다시 불러온 뒤 시도"}` |
| 같은 옛 해시로 `POST /api/flows/definitions`(새로 만들기) | **409** | 같음 |

두 요청 뒤에도 파일 항목 수는 1, 이름은 "내 SDD 고침"으로 그대로였다.

### 6. 손으로 넣은 깨진 항목 보존 ✅

#### 6-2차: 배열 항목 전체 원문 비교 (리뷰 2차 지적 반영)
1차는 부분 문자열로만 찾았다. 그래서 `42`가 `420`으로 바뀌어도 `  42`가 들어 있으면 통과할 수 있었다. 2차에서는 배열의 최상위 항목을 하나씩 잘라 내고, 그 원문이 저장 전과 **통째로 같은지**(`===`) 비교했다.

**도구 (저장소 밖 `t10-home/w`)**
- `elements.mjs <file>`: 최상위 배열 항목마다, 첫 글자부터 끝 글자까지의 원문을 잘라 낸다. 앞뒤 공백과 쉼표는 뺀다. 문자열 안의 `,`·`]`는 구분자로 보지 않는다.
  - 자체 시험: `[{"a":[1,"x,]"]} , 42 , "s"]`를 넣으면 `["{\"a\":[1,\"x,]\"]}","42","\"s\""]`가 나온다.
- `compare.mjs <저장 전 깨진 항목 목록> <저장 뒤 파일>`: 깨진 항목마다, 저장 뒤 배열에 원문이 완전히 같은 항목이 있는지 찾는다. 앞 항목을 찾은 자리 뒤에서만 찾으므로 순서도 확인된다. 각 항목의 바이트 수와 sha256 앞 16자도 찍는다.

**대조 시험**
- 저장 전 파일끼리 비교하면 `RESULT: … 그대로`가 나온다.
- `42`를 `420`으로 바꾼 파일과 비교하면 `다름 … "42"`, `RESULT: 불일치`가 나온다. 1차의 부분 문자열 검사가 놓치던 경우를 이제 잡는다.

**절차**
1. sdd를 복제해 정상 항목 `flow-pq7ie3df`를 만들었다(201).
2. 파일을 손으로 고쳤다. 앞에 깨진 항목 1개, 뒤에 2개를 넣었다. 마지막 항목은 정상 항목과 id가 같은 깨진 사본이다.
   ```
   [
     { "id" : "BROKEN head",   "nodes": "not-a-list" , "memo":"손으로 넣음, ]" },
     { "id": "flow-pq7ie3df", … 정상 항목 … },
     42   ,
     {"id":"flow-pq7ie3df","name":"중복 id 항목","nodes":[],"edges":[]}
   ]
   ```
3. GET을 보냈다.
   - `defs: ['flow-pq7ie3df']`
   - `problems: ["Definition at index 0 has invalid fields.","Definition at index 2 has invalid fields.","Definition \"flow-pq7ie3df\" is invalid. …"]`
   - GET의 hash와 파일 sha256이 같았다.
4. 아래 세 요청을 차례로 보내고, 매번 저장된 파일을 `compare.mjs`로 비교했다.

| 요청 | 상태 | 비교 결과 |
|---|---|---|
| 6a `POST /api/flows/definitions/flow-pq7ie3df` (이름 "보존 시험 고침") | **200** | 3개 모두 `같음` (after[0], after[2], after[3]) |
| 6b `POST /api/flows/definitions` (새 항목 `flow-x044fmrm`, 배열 끝에 붙음) | **201** | 3개 모두 `같음` (after[0], after[2], after[3]) |
| 6c `POST /api/flows/definitions/flow-pq7ie3df/delete` | **200** | 3개 모두 `같음` (after[0], after[1], after[2]) |

세 번 모두 같은 줄이 나왔다.
```
같음  bytes=80 sha256=28f9d8c3d2a59bb9  "{ \"id\" : \"BROKEN head\",   \"nodes\": \"not-a-list\" , \"memo\":\"손으로 넣음, ]\" }"
같음  bytes=2  sha256=73475cb40a568e8d  "42"
같음  bytes=70 sha256=e2edf641195610dc  "{\"id\":\"flow-pq7ie3df\",\"name\":\"중복 id 항목\",\"nodes\":[],\"edges\":[]}"
RESULT: 깨진 항목 3개가 저장 뒤에도 배열 항목 전체 원문 그대로, 순서도 그대로
```
- 6a 뒤 파일에서 `"보존 시험 고침"`은 1번 나온다. 덮어쓰기가 반영됐다.
- 6c 뒤 배열 항목은 `[BROKEN head, 42, 중복 id 깨진 사본, flow-x044fmrm]`이다. 정상 `flow-pq7ie3df`만 빠지고, 같은 id의 깨진 사본은 남았다. 이 사본은 처음부터 받아들여진 적이 없는 항목이다.
- 끝난 뒤 flows 폴더에는 `definitions.json`만 남았다.

#### 6-1차 (부분 문자열 확인, 참고로 남김)
- 파일을 손으로 고쳐 깨진 항목 세 개를 넣었다. 하나는 정상 항목 앞, 둘은 뒤에 두었고, 서식도 일부러 제각각으로 썼다.
  ```
  [
    { "id" : "BROKEN head",   "nodes": "not-a-list" , "memo":"손으로 넣음" },
    { "id": "flow-azlwwzkj", … },
    { "id": "flow-4401ktyr", … },
    42   ,
    {"id":"flow-4401ktyr","name":"중복 id 항목","nodes":[],"edges":[]}
  ]
  ```
- 이 상태에서 GET을 보냈다. 깨진 항목은 `problems`로만 나왔다.
  - `defs: ['flow-azlwwzkj','flow-4401ktyr']`
  - `problems: ["Definition at index 0 has invalid fields.","Definition at index 3 has invalid fields.","Definition \"flow-4401ktyr\" is invalid. …"]`
  - GET의 hash와 파일 sha256이 같았다.
- `flow-azlwwzkj` 덮어쓰기 → **200**. 이어서 `flow-4401ktyr` 덮어쓰기 → **200**, 그다음 `flow-azlwwzkj` 삭제 → **200**
- 요청을 하나 보낼 때마다, 처음 넣은 문자열 세 개가 파일에 그대로 들어 있는지 확인했다. 세 번 모두 결과는 `보존`이었다.
  ```
  보존 "{ \"id\" : \"BROKEN head\",   \"nodes\": \"not-a-list\" , \"memo\":\"손으로 넣음\" }"
  보존 "  42"
  보존 "{\"id\":\"flow-4401ktyr\",\"name\":\"중복 id 항목\",\"nodes\":[],\"edges\":[]}"
  ```
- 같은 id의 깨진 사본이 있을 때 덮어쓰면, 받아들여진 첫 항목만 바뀌었다. 덮어쓴 뒤 파일 순서는 이렇다.
  `BROKEN head / flow-azlwwzkj / flow-4401ktyr(허용 안 된 조합 고침) / 42 / flow-4401ktyr(중복 id 항목)`

### 7. 400 구조화 오류와 조합 경고 ✅
design-then-implement 프리셋을 바탕으로 본문을 만들었다.

**7a. 반려 선이 없는 리뷰.** reject 선을 뺐다. → **400**
```json
{"error":"정의가 올바르지 않음","errors":[
  {"code":"missing_field","message":"review.reworkTo is required.","nodeId":"review"},
  {"code":"reject_mismatch","message":"reworkTo must match the reject edge.","nodeId":"review"}]}
```

**7b. 고리.** `implement→chat` next 선을 더했다. → **400**
```json
{"error":"정의가 올바르지 않음","errors":[
  {"code":"no_start","message":"Flow has no start node."},
  {"code":"branch","message":"A node cannot have multiple outgoing next edges.","nodeId":"implement"},
  {"code":"cycle","message":"Next edges form a cycle."}]}
```
7a·7b를 보낸 뒤에도 파일 sha256은 그대로였다.

**7c. 허용되지 않은 조합.** chat 노드를 `claude-bogus/high`로 바꿨다.
- 새로 만들기 → **201** `flow-4401ktyr`
- 같은 내용으로 덮어쓰기 → **200**
- 두 경우 모두 `warnings.chat`이 아래와 같았다.
```json
[{"code":"combo_not_allowed","message":"Node \"chat\" (claude). combination is not allowed (claude, claude-bogus, high).","nodeId":"chat"}]
```

### 덧붙여 확인한 것
- 파일이 JSON 배열이 아니면(`{"not":"an array"}`) 저장은 **409** `{"error":"정의 파일이 올바른 JSON 배열이 아님 — 손으로 고친 뒤 다시 시도"}`이고, 파일은 그대로다.
- 토큰 없이 보낸 GET과 POST는 둘 다 **401**이다.
- 모든 확인이 끝난 뒤 flows 폴더에는 `definitions.json`만 남았다. `.tmp`나 잠금 파일은 없었다.

### 3차: 리뷰 3차 수정 뒤 새 빌드로 다시 확인
- 준비
  - `npm run build`로 새로 빌드했다.
  - 2차 정의 파일은 `w/definitions-round2.json`으로 옮겼다. 그래서 파일이 없는 상태(`hash:"none"`)에서 시작했다.
  - 같은 격리 HOME과 config를 썼고, 포트는 7986이다. 7986~7988이 비어 있음을 확인했다.
  - 허브는 PID 20584였다.
- 실행: `bash w/round3.sh <t10-home>`. 이 스크립트는 저장소 밖에 있고, 위 1~7을 같은 curl 형식으로 차례로 보낸다. 6은 2차와 같은 `elements.mjs`·`compare.mjs`로 비교한다.
- 출력은 아래와 같다(긴 줄은 줄였다).
```
0 GET 200   hash none presets design-then-implement,sdd defs 0 allowFullAccess true
1 복제 저장 201   id=flow-oz0217i5  정책 기본값 줄 수: 0
2 덮어쓰기 200   파일: 내 SDD 고침 {"id":"chat","kind":"chat","label":"설계 대화","x":33,"y":0,"ai":"claude","instruction":"짧게 묻기"}
5 옛 해시 덮어쓰기 409 {"error":"다른 곳에서 정의 파일이 바뀜 — 다시 불러온 뒤 시도"}
4 sdd 덮어쓰기 403 / SDD 403 / dti 삭제 403
7a 400 {"errors":[{"code":"missing_field",…,"nodeId":"review"},{"code":"reject_mismatch",…,"nodeId":"review"}]}
7b 400 {"errors":[{"code":"no_start"…},{"code":"branch",…,"nodeId":"implement"},{"code":"cycle","message":"Next edges form a cycle."}]}
7c 새로 만들기 201 warnings.chat=[{"code":"combo_not_allowed",…,"nodeId":"chat"}]
7c 덮어쓰기 200 warnings.chat=[{"code":"combo_not_allowed",…,"nodeId":"chat"}]
3 삭제 flow-ml27qofv 200; 파일에 남음? 0
6a 덮어쓰기 200      RESULT: 깨진 항목 3개가 저장 뒤에도 배열 항목 전체 원문 그대로, 순서도 그대로
6b 새로 만들기 201   RESULT: 같음
6c 삭제 200          RESULT: 같음
D 유효한 같은 id(flow-817do74u) 두 개일 때 삭제 409 {"error":"같은 id의 정의가 파일에 여러 개 있음 — …"}; 파일 그대로? yes
```
- D는 리뷰 3차 지적을 확인한 것이다. 같은 id의 유효한 정의를 파일 끝에 하나 더 넣은 뒤 그 id를 지우려 하면 409가 나고, 파일 sha256은 바뀌지 않았다.
- 끝난 뒤 flows 폴더에는 `definitions.json`만 남았다.

## (c) 정리
1차·2차·3차·4차 허브에 같은 순서로 했다.
```
Get-CimInstance Win32_Process -Filter 'ParentProcessId=4996'    → 자식 프로세스 없음
taskkill /PID 4996 /F                                            → 성공
Get-Process -Id 4996                                             → 없음 ("PID 4996 gone")
netstat -ano | grep LISTENING | grep ":7986 "                    → 없음 ("7986 free")

Get-CimInstance Win32_Process -Filter 'ParentProcessId=30784'   → 자식 프로세스 없음
taskkill /PID 30784 /F                                           → 성공
Get-Process -Id 30784                                            → 없음 ("PID 30784 gone")
netstat -ano | grep LISTENING | grep ":7986 "                    → 없음 ("7986 free")

Get-CimInstance Win32_Process -Filter 'ParentProcessId=20584'   → 자식 프로세스 없음
taskkill /PID 20584 /F                                           → 성공
Get-Process -Id 20584                                            → 없음 ("PID 20584 gone")
netstat -ano | grep LISTENING | grep ":7986 "                    → 없음 ("7986 free")

Get-CimInstance Win32_Process -Filter 'ParentProcessId=7028'    → 자식 프로세스 없음
taskkill /PID 7028 /F                                            → 성공
Get-Process -Id 7028                                             → 없음 ("PID 7028 gone")
netstat -ano | grep LISTENING | grep ":7986 "                    → 없음 ("7986 free")
```
- 프로세스는 이미지 이름으로 일괄 종료하지 않았다.
- 7900(실제 허브)과 7985(실행 허브, PID 34332)는 건드리지 않았다.

## 화면 확인 목록 (사람이 나중에 확인)
1. 보기 모드에서 ①편집·②복제·③삭제가 흐름 종류(프리셋/사용자)와 실행 선택에 따라 보이고 숨는지
2. 복제한 뒤 이름 입력 창("<원래 이름> 복사본")이 뜨고 편집 모드로 들어가는지
3. 노드 추가·삭제, 선 연결·해제, 드래그한 위치가 저장되는지
4. reject 선을 다시 그으면 같은 노드의 기존 reject 선이 바뀌는지
5. Delete 키가 폼 입력란의 글자 지우기를 가로채지 않는지
6. 폼 필드가 종류별로 보이고 숨는지(approve·report의 AI 칸, approve의 skip), 숫자 범위(retry 1~5, 되돌림 0~5)가 막히는지
7. 오류(빨강)·경고(노랑)로 노드가 강조되는지, 목록 항목을 누르면 그 노드가 선택되고 폼이 열리는지
8. 409 안내("다른 곳에서 파일이 바뀌었습니다 — 다시 불러오기")가 뜨는지
9. 저장하지 않은 내용이 있을 때 취소·흐름 변경·실행 선택·탭 이동에서 확인 창이 뜨는지
10. 실행 하나가 도는 중에 다른 흐름을 편집해도 캔버스가 덮이지 않는지
11. 탭을 숨겼다 다시 열어도 편집 내용으로 다시 그려지는지
12. 원격 주소로 접속하면 새 API가 막히는지. 격리 허브가 127.0.0.1에만 열려 있어 curl로는 확인하지 못했고, 지금은 `test/hub-flow-gate.test.ts`로만 확인된 상태다
13. (리뷰 3차) 보고 노드에 출력 단자가 하나 보이고, `보고 → 대화` next 선을 그어 저장할 수 있는지. 보기 모드에서 보고 노드에 빈 단자가 하나 더 보이는 것이 어색하지 않은지
14. (리뷰 3차) 복제본에서 첫 노드의 모델을 바꿔 저장했을 때 오른쪽 패널이 새 모델을 보이는지. 고른 흐름을 지운 직후 오른쪽 패널이 새로 고른 흐름의 설정을 보이는지
15. (리뷰 3차) 실행 패널에서 답을 쓰는 중에 재연결이나 "다시 읽기"가 일어나도 쓰던 글이 지워지지 않는지
16. (리뷰 4차) 이름 입력란이나 노드 폼에 커서를 둔 채 캔버스의 선을 누르고 Delete를 누르면, 입력란의 글자가 아니라 그 선이 지워지는지. 노드를 누른 뒤 Delete를 누르면 노드가 지워지는지
17. (리뷰 4차) 다른 창에서 같은 흐름의 이름이나 노드를 바꾼 뒤 이 창에서 그 흐름을 지우려 하면, 지우지 않고 "다른 곳에서 바뀌었거나 사라졌습니다" 안내와 새로 읽은 화면이 나오는지. 확인 창이 떠 있는 동안 다른 창에서 고치고 확인을 누르면 409 안내가 나오는지

## 확인 못 한 것
- 7985가 빈 환경에서 `npm test` 전체 실행. 이 항목 때문에 완료 조건 (a)는 아직 채우지 못했다. 이 흐름 실행의 허브(PID 34332)가 7985를 쓰는 동안은 이 worktree에서 확인할 수 없다
- 복구 중에도 저장되는지는 격리 허브로 재현하지 않았다. T4 단위 테스트(`test/hub-flow.test.ts`)로만 확인했다
- 위 화면 확인 목록 전부
- 리뷰 3차의 "두 허브가 같은 기준 해시로 쓰기를 마치는" 경우는 프로세스 두 개를 실제로 멈췄다 재개하는 방식으로 재현하지 않았다. 살아 있는 PID의 잠금을 회수하지 않는다는 단위 테스트와, rename 직전에 다시 확인한다는 단위 테스트로만 확인했다
- 리뷰 4차의 회수 경합(두 프로세스가 같은 죽은 잠금을 동시에 회수)은 정확한 순간에 맞춰 일으키지 못했다. 회수용 잠금 단위 테스트 2개와, 결과로만 보는 6프로세스×5라운드 동시 확인으로 확인했다
- 리뷰 4차의 삭제 전 다시 읽기와 Delete 키 포커스는 브라우저 동작이라 도우미 테스트로만 확인했다(화면 확인 목록 16·17번)
- 죽은 프로세스가 회수용 잠금을 남기면 사람이 그 파일을 지울 때까지 회수가 멈춘다. 회수 구간은 파일 읽기 한 번과 삭제·생성뿐이라, 그 사이에 프로세스가 죽을 때만 생기는 경우다. 이때는 메시지에 파일 경로를 보인다
