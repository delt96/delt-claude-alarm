# 세션 화면 2번 배포의 문구 표

[가: 엔진과 허브](2026-12-24-routine-session-base.md)와 [나: 화면](2026-12-24-routine-session-screen.md)의 부록이다. 새로 나오는 글만 적었다. 이미 있는 글(보내기, 닫기, 권한 요청 등)은 [1번 배포의 표](2026-12-23-session-screen-shell-strings.md)에 있다.

- **고치는 방법**: 이 표의 문구를 바꾸면 된다. 배포하기 전까지 언제든 바꿀 수 있고, 배포 직전에 표와 코드를 다시 맞춘다
- 정해진 이름은 "작업 루틴 / Routine"과 "오케스트레이션"이다. 나머지는 모두 바꿀 수 있다
- `{…}`는 화면에서 값으로 바뀌는 자리다. 두 언어에 같은 것이 있어야 한다. 영어의 `{n:finding/findings}`는 `{n}`이 1이면 앞, 아니면 뒤의 말이 된다. `{step}`은 사용자가 지은 단계 이름, `{model}`은 `Sol xhigh` 같은 모델 이름이다. 뒤에 붙는 조사가 이름에 따라 달라지지 않게 썼다
- 표에 없는 것: 허브가 보낸 이유와 오류 문장(한국어 그대로), 모델·루틴·단계·저장소의 이름, 명령어
- 먼저 볼 만한 묶음은 "기다리는 이유", "답하는 자리", "새로 만들기", "허브가 밖으로 보내는 글"이다. "예전 화면과 함께 쓰는 글"의 한국어는 지금 Flow 화면에 있는 글을 옮긴 것이다

`허브가 밖으로 보내는 글`은 `src/shared/hub-text.ts`, 나머지는 모두 `src/dashboard/js/strings.js`에 들어간다.

## 목록

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `list.waiting` | 묶음 이름 | 답을 기다림 {n} | Waiting for you {n} |
| `list.past` | 목록 아래 버튼, 창 제목 | 지난 실행 | Past runs |
| `run.working` | 도는 실행 | {step} 진행 중 | {step} in progress |
| `run.judging` | 지휘자가 판단하는 중 | {step}, 지휘자가 보는 중 | {step}: the conductor is deciding |
| `run.tasks` | 구현 단계에서 상태 뒤 | 작업 {done}/{total} | tasks {done}/{total} |
| `run.resumesAt` | 자동으로 잇는 한도 대기 | {time}에 자동으로 이음 | continues at {time} |
| `run.resetUnknown` | 초기화 시각을 모르는 한도 대기 | 초기화 시각 모름 | reset time unknown |
| `run.done` | 끝난 실행 | 완료 | Done |
| `run.cancelled` | 끝난 실행 | 취소 | Cancelled |
| `run.aborted` | 끝난 실행 | 중단 | Stopped |
| `run.close` | 끝난 줄의 × | 카드 닫기(지난 실행에는 남습니다) | Close (stays in Past runs) |
| `run.closeFailed` | 카드를 닫지 못했을 때, 그 줄과 답하는 자리 | 카드를 닫지 못했습니다: {reason} | The card could not be closed: {reason} |
| `run.stepAt` | 단계 순번(화면 낭독기) | {n}단계 가운데 {at}번째 | Step {at} of {n} |

## 기다리는 이유

목록의 노란 글과 알림의 제목에 함께 쓴다. 작업 하나만 멈췄으면 `{step}` 자리에 작업 번호(`T4`)가 들어간다

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `wait.chat` | 대화 | {step}, 답을 기다림 | {step}: your answer |
| `wait.approve` | 승인. 단계 이름이 "계획 승인"이면 "계획 승인 대기" | {step} 대기 | {step}: your approval |
| `wait.limit_wait` | 한도 대기 | {step}, 한도 대기 | {step}: usage limit |
| `wait.repo_changed` | 원본 저장소가 바뀜 | {step}, 원본 저장소가 바뀜 | {step}: source repository changed |
| `wait.review_exhausted` | 되돌릴 횟수를 다 씀 | {step}, 되돌릴 횟수를 다 씀 | {step}: out of reworks |
| `wait.conductor_ask` | 지휘자가 넘긴 지적 | {step}, 지적 판정 대기 | {step}: findings to rule on |
| `wait.loop_max` | 반복 횟수를 다 씀 | {step}, 반복 횟수를 다 씀 | {step}: out of rounds |
| `wait.failure` | 실패 | {step} 실패 | {step} failed |
| `wait.permission` | 권한 검사 실패 | {step}, 권한 확인 필요 | {step}: not allowed |
| `wait.recovery` | 허브 재시작으로 멈춤 | {step}, 허브 재시작으로 멈춤 | {step}: cut off by a restart |
| `wait.merge_conflict` | 합치기 충돌 | {step} 합치기 충돌 | {step}: merge conflict |
| `wait.auto_off` | 자동으로 잇기가 꺼졌을 때의 알림 | {step}, 자동으로 잇지 못함 | {step}: could not continue by itself |
| `wait.tasks` | 작업 둘 이상 | 작업 {n}개 확인 필요 | {n} tasks need you |
| `wait.done` | 완료 알림의 제목 | 작업 루틴 완료 | Routine finished |

## 기본 루틴의 이름

`src/dashboard/js/strings.js`와 `src/shared/hub-text.ts`에 같은 값으로 둔다. `SDD`는 두 언어에서 같다

| 열쇠 | 한국어 | English |
|---|---|---|
| `preset.flow` | 오케스트레이션 | Orchestration |
| `preset.design-then-implement` | 설계 후 바로 구현 | Design, then implement |

## 실행의 대화

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `talk.startedAt` | 제목 아래 | {time} 시작 | started {time} |
| `talk.details` | 위쪽 버튼 | 실행 상세 | Run details |
| `talk.cancelConfirm` | 취소를 한 번 누른 뒤 | 취소할까요? | Cancel it? |
| `talk.reading` | 기록을 읽는 동안 | 실행을 읽는 중입니다… | Reading the run… |
| `talk.failed` | 읽지 못했을 때 | 실행을 읽지 못했습니다: {reason} | The run could not be read: {reason} |
| `talk.again` | 위 문구의 버튼 | 다시 읽기 | Read again |
| `talk.readAll` | 긴 요청의 끝 | 요청 전체 보기 | Show the whole request |
| `talk.open` | AI의 답 위 | 크게 보기 | Open |
| `talk.report` | 보고 | 보고 | Report |
| `talk.done` | 단계가 끝난 줄 | 끝남 | done |
| `talk.confirmed` | 대화 단계가 끝난 줄 | 내가 확정 | confirmed by you |
| `talk.written` | 작성 단계가 끝난 줄 | 작성 | written |
| `talk.rewritten` | 다시 작성 | 다시 작성 | written again |
| `talk.pass` | 검토 | {n}회 통과 | round {n} passed |
| `talk.reject` | 검토 | {n}회 반려 | round {n} rejected |
| `talk.partly` | 일부만 답하고 건너뛴 검토 | {n}회 건너뜀(일부만 검토) | round {n} skipped, partly reviewed |
| `talk.findings` | 검토 뒤 | 지적 {n}건 | {n} {n:finding/findings} |
| `talk.back` | 되돌린 단계 | 되돌림 → {step} | back to {step} |
| `talk.tasksDone` | 구현이 끝난 줄 | 작업 {n}개 끝남 | {n} {n:task/tasks} done |
| `talk.fellBack` | 한도로 넘긴 것 | {from} 한도 초과, 대신 {to} | {from} was over its limit, {to} took over |
| `talk.conductor` | 지휘자의 다음 수. {decision}은 `action.…` | 지휘자: {decision} | Conductor: {decision} |
| `talk.ruled` | 지휘자의 지적 판정 | 지휘자가 지적 판정: 고침 {fix}, 둠 {keep} | Conductor ruled: fix {fix}, keep {keep} |
| `talk.ruledAsk` | 일부를 사람에게 넘김 | 지휘자가 지적 판정: 고침 {fix}, 둠 {keep}, 나에게 넘김 {ask} | Conductor ruled: fix {fix}, keep {keep}, left to you {ask} |
| `talk.conductorFailed` | 판단하지 못함 | 지휘자가 판단하지 못함 | The conductor could not decide |
| `talk.why` | 지휘자 줄 | 이유 보기 | Why |
| `did.approve` | 내가 한 일 | 내가 승인 | You approved |
| `did.reject` | 위와 같음 | 내가 고칠 점을 적어 되돌림 → {step} | You sent it back to {step} |
| `did.proceed` | 위와 같음 | 내가 지적을 남긴 채 진행 | You went on with the findings left |
| `did.extra_rework` | 위와 같음 | 내가 한 번 더 고치게 함 | You allowed one more rework |
| `did.continue` | 위와 같음 | 내가 원본 저장소를 확인하고 계속 | You checked the source and went on |
| `did.rework_task` | 위와 같음 | 내가 AI에게 다시 맡김 | You had the AI redo it |
| `did.rule_findings` | 위와 같음 | 내가 지적 판정: 고침 {fix}, 둠 {keep} | You ruled: fix {fix}, keep {keep} |
| `did.loop_more` | 위와 같음 | 내가 더 돌리게 함 | You allowed more rounds |
| `did.loop_next_model` | 위와 같음 | 내가 다음 모델로 더 돌리게 함 | You went on with the next model |
| `did.use_model` | 위와 같음 | 내가 다른 모델로 진행: {detail} | You picked another model: {detail} |
| `did.ignore_limit` | 위와 같음 | 내가 한도를 무시하고 진행: {detail} | You went past the limit: {detail} |
| `did.skip` | 위와 같음 | 내가 건너뜀 | You skipped it |
| `did.retry` | 위와 같음 | 내가 다시 시도 | You tried again |
| `did.recheck` | 위와 같음 | 내가 다시 확인 | You checked again |
| `did.release` | 위와 같음 | 내가 종료를 확인하지 못한 호출을 해제 | You released the calls that were left |
| `did.abort` | 위와 같음 | 내가 중단 | You stopped the run |
| `did.cancel` | 위와 같음 | 내가 취소 | You cancelled the run |
| `table.task` | 작업 표 | 작업 | Task |
| `table.tier` | 작업 표 | 등급 | Tier |
| `table.who` | 작업 표 | 담당 | By |
| `table.status` | 작업 표 | 상태 | Status |
| `table.calls` | 작업 표 | 호출 | Calls |
| `table.round` | 바퀴 표 | 바퀴 | Round |
| `table.commit` | 바퀴 표 | 커밋 | Commit |
| `table.check` | 바퀴 표 | 확인 명령 | Check |
| `table.verdict` | 바퀴 표 | 판정 | Verdict |
| `table.left` | 바퀴 표 | 남은 것 | Left |
| `table.checkOk` | 확인 명령 | 통과 | passed |
| `table.checkFailed` | 확인 명령 | 실패(코드 {code}) | failed (code {code}) |
| `table.checkTimeout` | 확인 명령 | 시간 초과 | timed out |
| `table.achieved` | 판정 | 달성 | reached |
| `table.notYet` | 판정 | 남음 | not yet |

## 답하는 자리

버튼의 이름은 아래 `act.…`이다

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `dock.chat` | 노란 줄 | {step}에 답해 주세요 | {step} needs your answer |
| `dock.approve` | 노란 줄. {name}은 문서를 만든 단계 | 승인할까요? {name} v{n} | Approve {name} v{n}? |
| `dock.limit_wait` | 노란 줄 | {step}, 사용량 한도에서 멈췄습니다 | {step} is paused at a usage limit |
| `dock.repo_changed` | 노란 줄 | 구현하는 동안 원본 저장소가 바뀌었습니다 | The source repository changed meanwhile |
| `dock.review_exhausted` | 노란 줄 | {step}, {n}번 되돌린 뒤에도 지적이 남았습니다 | {step} still has findings after {n} {n:rework/reworks} |
| `dock.conductor_ask` | 노란 줄 | {step}의 지적을 어떻게 할지 정해 주세요 | Decide on the findings of {step} |
| `dock.loop_max` | 노란 줄 | {step}, {n}바퀴를 돌고도 끝나지 않았습니다 | {step} is not finished after {n} {n:round/rounds} |
| `dock.failure` | 노란 줄 | {step}, 실패했습니다 | {step} failed |
| `dock.permission` | 노란 줄 | {step}, 허용되지 않아 시작하지 못했습니다 | {step} is not allowed to start |
| `dock.recovery` | 노란 줄 | {step}, 허브가 재시작되어 멈췄습니다 | {step} was cut off by a restart of the hub |
| `dock.merge_conflict` | 노란 줄 | {step}, 합치다 충돌했습니다 | {step} could not be merged |
| `dock.several` | 노란 줄, 둘 이상 | {n}가지가 답을 기다립니다 | {n} things wait for your answer |
| `dock.judging` | 노란 줄 대신 | 지휘자가 보는 중입니다. 먼저 답해도 됩니다 | The conductor is deciding. You can answer first |
| `dock.opinion` | 카드 안 | 지휘자 의견: {decision}. {reason} | The conductor suggests: {decision}. {reason} |
| `dock.busy` | 기다리는 것이 없을 때 | 작업 중 | Working |
| `dock.answering` | AI가 답하는 중 | {who}의 답을 기다리는 중입니다. 다음 글을 미리 쓸 수 있습니다 | Waiting for {who}. You can write ahead |
| `dock.placeholder` | 대화의 칸 | 답을 적으세요 (줄 바꿈은 Shift+Enter) | Write your answer (Shift+Enter for a new line) |
| `dock.confirmNext` | 대화 확정 옆 | 확정하면 {step} 단계로 넘어갑니다 | Confirming goes on to {step} |
| `dock.unsent` | 대화 확정 옆, 칸에 보내지 않은 글이 있을 때 | 보내지 않은 글이 있습니다. 보내거나 지운 뒤 확정하세요 | There is text you have not sent. Send it or delete it, then confirm |
| `dock.approveNext` | 승인 옆 | 승인하면 {step} 단계로 넘어갑니다 | Approving goes on to {step} |
| `dock.endNext` | 마지막 단계일 때 | 이 단계가 마지막입니다 | This is the last step |
| `dock.toApprove` | 카드 | 승인할 것 | To approve |
| `dock.tasks` | 카드 | 작업 {n}개 | {n} {n:task/tasks} |
| `dock.read` | 카드의 버튼 | 읽기 | Read |
| `dock.repoNote` | 원본이 바뀜 | 무엇이 바뀌었는지는 저장되지 않습니다. 직접 확인한 뒤 계속하거나 중단하세요 | What changed is not kept. Check it yourself, then go on or stop |
| `dock.repo` | 원본이 바뀜 | 저장소 | Repository |
| `dock.left` | 반복, 되돌림 | 남은 것 | Left |
| `dock.error` | 실패 | 오류 | Error |
| `dock.reason` | 재시작 | 이유 | Reason |
| `dock.files` | 합치기 충돌 | 충돌한 파일 | Files in conflict |
| `dock.filesUnknown` | 합치기 충돌 | 알 수 없음 | unknown |
| `dock.others` | 작업의 정지 | 다른 작업은 계속 돌고 있습니다 | The other tasks go on |
| `dock.abortNote` | 작업의 정지 | 중단하면 실행 전체가 멈춥니다 | Stopping ends the whole run |
| `dock.cannot` | 막힌 버튼 아래 | {action} 불가: {reason} | {action} is not possible: {reason} |
| `dock.sending` | 답을 보낸 뒤 | 보내는 중… | Sending… |
| `dock.unsure` | 답을 보내는 중에 끊겼을 때 | 답이 전달됐는지 확인하지 못했습니다. 지금 상태를 보고 필요하면 다시 답하세요 | It is not known whether your answer arrived. Look at the state now and answer again if needed |
| `dock.gone` | 읽는 동안 정지가 풀렸을 때 | 이미 처리되었습니다 | Already handled |
| `dock.ended.done` | 끝난 실행 | 끝났습니다 | Finished |
| `dock.ended.cancelled` | 끝난 실행 | 취소했습니다 | Cancelled |
| `dock.ended.aborted` | 끝난 실행 | 중단했습니다 | Stopped |
| `dock.readReport` | 끝난 실행의 버튼 | 보고 읽기 | Read the report |
| `dock.closeCard` | 끝난 실행의 버튼 | 카드 닫기 | Close the card |
| `dock.toCleanup` | 끝난 실행의 버튼 | 작업 폴더 정리 | Clean up the worktree |
| `dock.toRelease` | 종료를 확인하지 못한 호출이 있을 때 | 해제하러 가기 | Release the calls that are left |
| `fix.open` | 버튼 | 고칠 점 쓰기 | Request changes |
| `fix.placeholder` | 칸 | 무엇을 고칠지 적으세요 | Say what has to change |
| `fix.to` | 고르는 칸 | 되돌릴 단계 | Back to |
| `fix.again` | 고르는 칸 옆 | 다시 하는 단계: {steps} | Steps done again: {steps} |
| `fix.send` | 버튼 | 고치게 하기 | Send it back |
| `review.ruled` | 검토 이력, 지휘자 | 지휘자 판정: 고침 {fix}, 둠 {keep} | Conductor: fix {fix}, keep {keep} |
| `review.ruledByYou` | 검토 이력, 나 | 내 판정: 고침 {fix}, 둠 {keep} | You: fix {fix}, keep {keep} |
| `review.extra` | 검토 이력 | 한 번 더 고치게 함 | one more rework allowed |
| `review.proceed` | 검토 이력 | 지적을 남긴 채 진행 | went on with the findings left |
| `review.sentBack` | 회차 사이 | 내가 되돌림 → {step} | You sent it back to {step} |
| `review.skipped` | 건너뛴 검토. {detail}은 허브의 문장 | 검토하지 않음: {detail} | Not reviewed: {detail} |
| `sev.critical` | 지적의 심각도 | 심각 | Critical |
| `sev.important` | 지적의 심각도 | 중요 | Important |
| `sev.minor` | 지적의 심각도 | 사소 | Minor |
| `rule.fix` | 지적 판정 버튼 | 고침 | Fix |
| `rule.keep` | 지적 판정 버튼 | 둠 | Keep |
| `rule.same` | 겹치는 지적 | {id}와 같은 지적 | Same as {id} |
| `rule.why` | 지적 아래 | 지휘자: {reason} | Conductor: {reason} |

## 버튼의 이름

`flow-rules.js`가 돌려주는 이름이다. 한국어는 지금 Flow 화면의 버튼과 같다

| 열쇠 | 한국어 | English |
|---|---|---|
| `act.confirm` | 대화 확정 | Confirm |
| `act.approve` | 승인 | Approve |
| `act.retry` | 다시 시도 | Try again |
| `act.skip` | 건너뛰기 | Skip |
| `act.abort` | 중단 | Stop |
| `act.recheck` | 다시 확인 | Check again |
| `act.recheckEnd` | 종료 다시 확인 | Check the calls again |
| `act.continue` | 계속 | Go on |
| `act.proceed` | 진행 | Go on |
| `act.extra_rework` | 한 번 더 | One more rework |
| `act.rework_task` | AI 재작업 | Have the AI redo it |
| `act.rule_findings` | 판정 보내기 | Send the rulings |
| `act.loop_more` | 더 돌림 | More rounds |
| `act.loop_next_model` | 다음 모델로 | Next model |
| `act.release` | 해제 | Release |
| `act.cancel` | 취소 | Cancel |
| `act.cleanup` | 정리 | Clean up |
| `act.abortConfirm` | 중단할까요? | Stop the run? |
| `act.cleanupConfirm` | 지울까요? | Delete them? |

## 한도 대기

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `limit.basis` | 이유 아래. {text}는 허브의 문장 | 기준: {text} | Threshold: {text} |
| `limit.resets` | 기준 뒤 | {time}에 초기화 | resets {time} |
| `limit.noReset` | 고르는 칸 대신 | 초기화 시각을 알 수 없어 자동으로 이을 수 없습니다 | The reset time is unknown, so it cannot continue by itself |
| `limit.auto` | 고르는 칸 | {time}에 초기화되면 자동으로 이어서 진행 | Continue by itself after the reset at {time} |
| `limit.autoOff` | 위 칸 아래 | 3번 다시 확인했지만 계속 막혀 자동으로 잇기를 껐습니다 | Turned off: it was still blocked after 3 checks |
| `limit.now` | 선택지 위 | 기다리지 않고 진행 | Go on without waiting |
| `limit.other` | 선택지 | 다른 모델로 | With another model |
| `limit.otherNote` | 선택지 | 막힌 담당만 이 실행이 끝날 때까지 바꿉니다 | Replaces only what is blocked, until this run ends |
| `limit.pick` | 고르는 칸 | 모델 고르기 | Pick a model |
| `limit.past` | 선택지 | 한도 무시하고 | Past the limit |
| `limit.skip` | 선택지 | 이번 검토 건너뛰기 | Without this review |
| `limit.old` | 옛 실행 | 이전 버전에서 멈춘 실행이라 막힌 담당을 알 수 없습니다. 다시 확인을 누르세요 | This run was stopped by an older version, so it is not known what is blocked. Press Check again |
| `limit.modelsFailed` | 모델 목록을 읽지 못함 | 모델 목록을 읽지 못했습니다: {reason} | The list of models could not be read: {reason} |
| `limit.nowAt` | 멈춘 뒤 기준이 바뀜 | 지금 기준: {rules} | Threshold now: {rules} |
| `limit.nowModel` | 이미 바꾼 담당 | 지금 {model} | now {model} |
| `limit.over` | 고르는 칸의 묶음 | {name} · 한도 걸림({used}) | {name} · over its limit ({used}) |
| `limit.left` | 한도 무시 | {name}에 {n}% 남음 | {n}% left on {name} |
| `limit.leftOfWeek` | 한도 무시 | {name}에 주간 {n}% 남음 | {n}% of the week left on {name} |
| `limit.leftUnknown` | 한도 무시 | 남은 양을 알 수 없음 | it is not known how much is left |
| `limit.ignore` | 한도 무시 | {models}. 바닥나면 다시 멈춤 | {models}. Stops again when it runs out |
| `limit.skipTo` | 건너뛰기 | 검토하지 않은 채 {step} 단계로 넘어감 | Goes on to {step} without the review |
| `limit.skipEnd` | 건너뛰기, 마지막 단계 | 검토하지 않은 채 끝남 | Ends without the review |
| `limit.skipKeeps` | 건너뛰기, 답한 검토자가 있음 | {text}. 답한 {n}명의 의견은 남음 | {text}. The {n} {n:answer/answers} so far {n:is/are} kept |
| `limit.noFullAccess` | 고를 수 없는 이유 | 구현 전체 권한이 꺼져 있음 | Full access for implementation is off |
| `limit.geminiWrite` | 고를 수 없는 이유 | Gemini 구현 쓰기를 실측으로 확인하지 못함 | Gemini has not been measured to write safely |
| `limit.used5h` | 사용량 | 5시간 {n}% 사용 | 5-hour {n}% used |
| `limit.usedWeek` | 사용량 | 주간 100% 사용 | week 100% used |
| `limit.leftWeek` | 사용량 | 주간 잔여 {n}% | {n}% of the week left |
| `limit.at5h` | 기준 | 5시간 사용 {n}% 이상 | 5-hour use of {n}% or more |
| `limit.atWeek` | 기준 | 주간 사용 100% | weekly use of 100% |
| `limit.chatWeek` | 기준 | 대화 단계는 주간 잔여 30% 미만 | under 30% of the week left, for chat steps |
| `limit.stops` | 기준 | {rules}이면 차단 | stops at {rules} |
| `limit.group` | Gemini | {text} (그룹 한도) | {text} (limit of the group) |
| `limit.groupShort` | 예전 화면 | {name}(그룹) | {name} (group) |
| `limit.unknown` | 값을 모를 때 | {name} 확인 불가 | {name} unknown |
| `limit.fiveHour` | 창의 이름 | 5시간 | 5-hour |
| `limit.week` | 창의 이름 | 주간 | week |
| `limit.readAgo` | 예전 화면 | {text} · 갱신 {ago} | {text} · read {ago} |

## 읽기 창

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `reader.request` | 제목 | 요청 | Request |
| `reader.answer` | 제목 | {step}의 답 | Answer in {step} |
| `reader.version` | 고르는 칸(화면 낭독기) | 버전 | Version |
| `reader.now` | 고르는 칸 | v{n} (지금) | v{n} (current) |
| `reader.raw` | 누르는 버튼 | 원문 | Source |
| `reader.copyPath` | 버튼 | 경로 복사 | Copy path |
| `reader.copyFailed` | 버튼, 복사하지 못했을 때 | 복사하지 못했습니다 | Could not copy |
| `reader.toc` | 목차(화면 낭독기) | 목차 | Contents |
| `reader.loading` | 읽는 동안 | 불러오는 중… | Loading… |
| `reader.failed` | 읽지 못했을 때 | 문서를 읽지 못했습니다: {reason} | The document could not be read: {reason} |
| `reader.path` | 위쪽 경로(화면 낭독기) | 지금 보는 곳 | Where you are |

## 지난 실행과 실행 상세

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `past.request` | 표 | 요청 | Request |
| `past.routine` | 표 | 작업 루틴 | Routine |
| `past.repo` | 표, 고르는 칸(화면 낭독기) | 저장소 | Repository |
| `past.result` | 표 | 결과 | Result |
| `past.started` | 표 | 시작 | Started |
| `past.took` | 표 | 걸린 시간 | Took |
| `past.allRepos` | 고르는 칸 | 모든 저장소 | All repositories |
| `past.empty` | 실행이 없을 때 | 아직 실행이 없습니다 | No runs yet |
| `past.unread` | 위쪽 | 읽지 못한 실행 파일이 있습니다: {files} | Some run files could not be read: {files} |
| `detail.calls` | 구역 이름 | AI 호출 | AI calls |
| `detail.noCalls` | 호출이 없을 때 | AI를 부르지 않았습니다 | No AI was called |
| `detail.call` | 표 | 호출 | Call |
| `detail.role` | 표 | 역할 | Role |
| `detail.model` | 표 | 모델 | Model |
| `detail.outcome` | 표 | 결과 | Outcome |
| `detail.blocked` | 구역 이름 | 다시 시도가 막힌 이유 | Why it cannot be tried again |
| `detail.left` | 구역 이름 | 종료를 확인하지 못한 호출 | Calls not confirmed to have ended |
| `detail.released` | 구역 이름, 남은 호출을 모두 해제했을 때 | 해제한 호출 | Released calls |
| `detail.leftover` | 호출 옆 | 이전 실행에서 남음 | left from before a restart |
| `detail.noHandle` | 호출 옆 | 확인할 방법 없음 | no way to check |
| `detail.conductor` | 구역 이름 | 지휘자 판단 | Decisions of the conductor |
| `detail.run` | 구역 이름 | 실행 | Run |
| `detail.id` | 줄 이름 | 실행 번호 | Run ID |
| `detail.branch` | 줄 이름 | 브랜치 | Branch |
| `detail.base` | 줄 이름 | 기준 커밋 | Base commit |
| `detail.folder` | 구역 이름 | 작업 폴더 | Worktree |
| `detail.folderNote` | 정리 옆 | 작업 폴더와 브랜치를 지웁니다. 병합하지 않은 커밋도 함께 사라집니다 | Deletes the worktree and its branch, with any commits that were not merged |
| `detail.cleaned` | 정리한 뒤 | 정리했습니다 | Cleaned up |
| `detail.history` | 구역 이름 | 기록 | History |
| `detail.toTalk` | 버튼 | 대화 보기 | Open the conversation |

## 오른쪽 칸

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `rail.steps` | 구역 이름 | 단계 | Steps |
| `rail.now` | 기다리는 단계의 시간 자리 | 지금 | now |
| `rail.waiting` | 기다리는 단계의 상태(화면 낭독기) | 답을 기다림 | Waiting for you |
| `rail.modelTasks` | 구현의 모델 | {model} {n}개 | {model} {n} |
| `rail.swapped` | 메모 | 한도 때문에 {from} 대신 일함 | in place of {from}, over its limit |
| `rail.ignored` | 메모 | 한도 기준을 무시함 | went past the limit |
| `rail.skipped` | 메모 | 건너뜀 | skipped |
| `rail.back` | 메모 | {n}번 되돌아옴 | came back {n} {n:time/times} |
| `usage.pauseAt` | 5시간 값에 마우스를 올렸을 때 | 작업 루틴은 {n}%에서 멈춥니다 | Routines pause at {n}% |

## 새로 만들기

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `new.routine` | 탭(`Claude`, `Codex`는 두 언어 모두 그대로) | 작업 루틴 | Routine |
| `start.request` | 칸 이름 | 요청 | Request |
| `start.requestHint` | 칸 | 무엇을 만들거나 고칠지 적으세요. 이미 쓴 설계가 있으면 그대로 붙여 넣어도 됩니다 | Say what to build or fix. You can paste a design you already have |
| `start.firstLine` | 칸 아래 | 첫 줄이 목록의 제목이 됩니다 | The first line becomes the title in the list |
| `start.routine` | 칸 이름 | 작업 루틴 | Routine |
| `start.steps` | 루틴의 줄 | {n}단계 | {n} {n:step/steps} |
| `start.blocked` | 시작할 수 없는 루틴 | 시작할 수 없음: {reason} | Cannot start: {reason} |
| `start.openSettings` | 위 문구 뒤, 문제 안내 뒤 | 설정 열기 | Open Settings |
| `start.repo` | 칸 이름 | 저장소 | Repository |
| `start.docs` | 칸 이름(둘 이상일 때) | 문서 폴더 | Document folder |
| `start.addRepo` | 버튼 | 저장소 추가 | Add a repository |
| `start.repoHint` | 경로 칸 아래 | 저장소 폴더를 적으세요. 저장소가 모여 있는 위쪽 폴더를 적으면 안에서 찾아 보여 줍니다 | Enter the folder of a repository, or a folder above several to pick from what is inside |
| `start.go` | 버튼 | 시작 | Start |
| `start.going` | 누른 뒤 | 시작하는 중… | Starting… |
| `start.failed` | 실패했을 때. {reason}은 허브의 문장 | 시작하지 못했습니다: {reason} | Could not start: {reason} |
| `start.held` | 같은 저장소에서 도는 실행이 있을 때. 뒤에 그 실행의 제목이 버튼으로 나옴 | 이 저장소에서 아직 끝나지 않은 실행이 있습니다 | A run in this repository has not ended yet |
| `start.problems` | 위쪽 안내 | 설정에 문제가 있습니다 | There is a problem with the settings |
| `start.unread` | 위쪽 안내 | 작업 루틴 정보를 읽지 못했습니다: {reason} | The routines could not be read: {reason} |
| `start.nothingAllowed` | 위쪽 안내 | 시작하려면 쓸 수 있는 모델, 저장소, 문서 폴더가 하나씩 있어야 합니다 | To start, there must be a model, a repository and a document folder to use |
| `start.pickRoutine` | 예전 화면 | 작업 루틴을 고르세요 | Pick a routine |

## 예전 화면과 함께 쓰는 글

나의 Task 2에서 `flow.html`의 글을 옮긴다. 한국어는 지금 글과 글자까지 같다. 하나만 바꾼다: `없음 — 허브가 정해진 틀로 작성`은 `없음(허브가 정해진 틀로 작성)`으로 적는다

### 이름표

| 열쇠 | 한국어 | English |
|---|---|---|
| `kind.chat` | 대화 | Chat |
| `kind.write` | 작성 | Write |
| `kind.implement` | 구현 | Implement |
| `kind.review` | 검토 | Review |
| `kind.approve` | 사람 확인 | Approval |
| `kind.report` | 보고 | Report |
| `role.implement` | 구현 | Implement |
| `role.review` | 리뷰 | Review |
| `role.fix` | 수정 | Fix |
| `role.conductor` | 지휘 | Conduct |
| `role.helper` | 도움 | Help |
| `role.judge` | 판정 | Judge |
| `outcome.completed` | 완료 | Done |
| `outcome.failed` | 실패 | Failed |
| `outcome.interrupted` | 중단됨 | Interrupted |
| `outcome.timedOut` | 시간 초과 | Timed out |
| `outcome.stale` | 무효 | Not used |
| `step.pending` | 대기 | Not started |
| `step.running` | 진행 | Running |
| `step.awaiting` | 답을 기다림 | Waiting |
| `step.done` | 완료 | Done |
| `step.failed` | 실패 | Failed |
| `step.skipped` | 건너뜀 | Skipped |
| `step.cancelled` | 취소됨 | Cancelled |
| `step.aborted` | 중단됨 | Stopped |
| `step.limit_wait` | 한도 대기 | Usage limit |
| `pause.chat` | 대화 대기 | Waiting for an answer |
| `pause.approve` | 승인 대기 | Waiting for approval |
| `pause.limit_wait` | 한도 대기 | Usage limit |
| `pause.repo_changed` | 원본 변경 확인 | Source changed |
| `pause.review_exhausted` | 되돌림 소진 | Out of reworks |
| `pause.failure` | 실패 | Failed |
| `pause.recovery` | 중단됨 | Cut off |
| `pause.merge_conflict` | 합치기 충돌 | Merge conflict |
| `pause.conductor_ask` | 지휘자 질문 | Question of the conductor |
| `pause.loop_max` | 바퀴 소진 | Out of rounds |
| `task.queued` | 대기 | Queued |
| `task.running` | 진행 | Running |
| `task.reviewing` | 리뷰 | In review |
| `task.merge_wait` | 합치기 대기 | To be merged |
| `task.merged` | 합침 | Merged |
| `task.mergedEmpty` | 합침(변경 없음) | Merged (no changes) |
| `task.awaiting` | 확인 대기 | Needs you |
| `task.failed` | 실패 | Failed |
| `task.limit_wait` | 한도 대기 | Usage limit |
| `action.approve` | 승인 | Approved |
| `action.reject` | 반려 | Sent back |
| `action.proceed` | 진행 | Go on |
| `action.extra_rework` | 한 번 더 | One more rework |
| `action.continue` | 계속 | Go on |
| `action.release` | 해제 | Released |
| `action.confirm` | 대화 확정 | Confirmed |
| `action.abort` | 중단 | Stopped |
| `action.review_reject` | 검토 반려 | Rejected by the review |
| `action.rework_task` | AI 재작업 | Redo by the AI |
| `action.rule_findings` | 지적 판정 | Findings ruled on |
| `action.loop_more` | 더 돌림 | More rounds |
| `action.loop_next_model` | 다음 모델로 | Next model |
| `action.retry` | 다시 시도 | Try again |
| `action.tier_up` | 등급 올려 다시({tier}) | Again, one tier up ({tier}) |
| `action.tier_upAny` | 등급 올려 다시 | Again, one tier up |
| `action.ask` | 사람에게 | Left to a person |
| `action.use_model` | 다른 모델로 진행 | Another model |
| `action.ignore_limit` | 한도 무시하고 진행 | Past the limit |
| `action.auto_resume` | 초기화되어 자동으로 이음 | Continued by itself after the reset |
| `action.skip` | 건너뜀 | Skipped |
| `action.recheck` | 다시 확인 | Checked again |
| `action.cancel` | 취소 | Cancelled |

### 막힌 이유와 해제

| 열쇠 | 한국어 | English |
|---|---|---|
| `block.calls` | 이전 AI 호출의 종료를 확인하지 못함({calls}) | Earlier AI calls are not confirmed to have ended ({calls}) |
| `block.call` | {node} 호출 {n} | {node} call {n} |
| `block.taskCalls` | 작업 {task}의 이전 AI 호출 종료를 확인하지 못함({calls}) | Earlier AI calls of task {task} are not confirmed to have ended ({calls}) |
| `block.taskCall` | 호출 {n} | call {n} |
| `block.approve` | 사람 확인 단계는 건너뛸 수 없음 | An approval cannot be skipped |
| `block.parallel` | 동시에 구현 단계는 건너뛸 수 없음 | A parallel implementation cannot be skipped |
| `block.commit` | 완료된 AI 작업의 커밋이 남아 있음 | Finished work has not been committed yet |
| `block.permission` | 권한 검사 실패는 건너뛸 수 없음 | A step that is not allowed cannot be skipped |
| `block.limit` | 한도 대기는 건너뛸 수 없음 | A usage limit cannot be skipped |
| `block.noFolder` | worktree가 없어 건너뛸 수 없음(중단·정리만 가능) | There is no worktree to skip in (only stop or clean up) |
| `block.nothingToApprove` | 건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐 | The next approval would have nothing to show |
| `block.nothingToReview` | 건너뛰면 다음 검토 단계가 볼 산출물이 없어짐 | The next review would have nothing to read |
| `block.nothingBuilt` | 건너뛰면 다음 검토 단계 앞에 완료된 구현이 없어짐 | The next review would have no finished implementation before it |
| `block.lastModel` | 다음 모델이 없음 | There is no next model |
| `block.cleanLater` | 중단한 뒤에 정리할 수 있음 | Can be cleaned up once the run is stopped |
| `block.openCalls` | 종료를 확인하지 못한 AI 호출이 있어 정리할 수 없음 | Cannot be cleaned up while AI calls are not confirmed to have ended |
| `release.text` | 종료를 확인하지 못한 AI 호출 {n}개를 해제합니다. 남은 핸들: {handles}. 해제하면 저장소 예약이 풀리고 이 실행은 다시 시도할 수 없습니다. 그 호출이 아직 돌고 있다면 직접 끝내야 합니다. | Releases {n} AI {n:call/calls} that {n:is/are} not confirmed to have ended. What is left: {handles}. This frees the repository, and the run cannot be tried again. If such a call still runs, you have to end it yourself. |
| `release.noHandles` | 핸들 없음(끝났는지 확인할 방법이 없음) | nothing to check them by |
| `handle.process` | 프로세스 {pid} | process {pid} |
| `handle.codex` | Codex 턴 {id} | Codex turn {id} |

### 단계 설정, 담당, 작업

| 열쇠 | 한국어 | English |
|---|---|---|
| `show.needYou` | {status} · 확인 필요 {n} | {status} · {n} {n:needs/need} you |
| `show.tasks` | 작업 {run}개 진행 · {wait}개 확인 필요 · {merged}/{total} 합침 | {run} {run:task/tasks} running · {wait} {wait:needs/need} you · {merged}/{total} merged |
| `show.wholeTask` | 전체 작업 | The whole work |
| `show.afterEarlier` | 앞 작업 | the ones before |
| `how.loop` | 반복 · 최대 {n}바퀴 | Loop · up to {n} {n:round/rounds} |
| `how.parallel` | 동시에 · 최대 {n} | In parallel · up to {n} |
| `how.sequential` | 순서대로 | One by one |
| `how.tiers` | {text} · 등급 {n} | {text} · {n} {n:tier/tiers} |
| `how.reviewers` | {text} · 리뷰 {n}명 | {text} · {n} {n:reviewer/reviewers} |
| `how.review` | {text} · 작업마다 리뷰 | {text} · a review for each task |
| `onfail.ask` | 멈추고 묻기 | Stop and ask |
| `onfail.retry` | {n}회 다시 시도 뒤 묻기 | Try again {n} {n:time/times}, then ask |
| `onfail.skip` | 건너뛰기 | Skip |
| `info.kind` | 종류 | Kind |
| `info.reviewer` | 검토자 | Reviewer |
| `info.reviewerN` | 검토자 {n} | Reviewer {n} |
| `info.none` | 없음 | None |
| `info.reads` | 검토할 것 | Reads |
| `info.who` | 담당 | By |
| `info.byHub` | 없음(허브가 정해진 틀로 작성) | None (the hub fills in a form) |
| `info.result` | 산출물 | Result |
| `info.plan` | 구현계획(작업 목록) | Plan (a list of tasks) |
| `info.mode` | 방식 | How |
| `info.oneByOne` | 작업 하나씩 순서대로 | One task after another |
| `info.loop` | 반복 | Loop |
| `info.loopText` | 최대 {n}바퀴 | up to {n} {n:round/rounds} |
| `info.taskReview` | 작업마다 리뷰 | Review of each task |
| `info.taskReviewText` | 검토자 {n}명 · 되돌림 {m}회 | {n} {n:reviewer/reviewers} · {m} {m:rework/reworks} |
| `info.tiers` | 등급 | Tiers |
| `info.tiersText` | {n}개 | {n} |
| `info.conductor` | 지휘자 | Conductor |
| `info.back` | 반려 시 되돌림 | Goes back to |
| `info.noBack` | 없음(결과를 다음 단계로) | Nowhere (handed on) |
| `info.maxBack` | 최대 되돌림 | Reworks at most |
| `info.times` | {n}회 | {n} |
| `info.approveBack` | 반려 시 기본 되돌림 | Usually goes back to |
| `info.aiStarts` | AI가 먼저 시작 | The AI starts |
| `info.startsWithWork` | 앞 단계의 결과가 있으면 | when there is an earlier result |
| `info.on` | 켜짐 | On |
| `info.off` | 꺼짐 | Off |
| `info.onFail` | 실패 시 | On failure |
| `info.swapped` | 한도 때문에 바꿈 | Replaced for a limit |
| `info.swappedText` | {from} 대신 {to}(사용자) | {to} in place of {from} (by you) |
| `info.ignored` | 한도 무시 | Past the limit |
| `info.byUser` | {text}(사용자) | {text} (by you) |
| `info.instruction` | 지시문 | Instruction |
| `info.defaultInstruction` | 기본 지시문 | The usual one |
| `who.none` | AI 없음 | No AI |
| `who.hub` | 허브가 작성 | By the hub |
| `who.more` | {model} 외 {n} | {model} and {n} more |
| `who.together` | {models} 동시 | {models} together |
| `who.fellBack` | {model} 한도 초과로 넘김 | {model} was over its limit |
| `who.instead` | {model} 대신(사용자) | in place of {model} (by you) |
| `who.ignored` | 한도 무시(사용자) | past the limit (by you) |
| `who.fix` | 수정 {n}회차 | fix round {n} |
| `who.asks` | 묻기 {n}회(B) | asked {n} {n:time/times} (B) |
| `reads.changes` | 이 실행의 코드 변경 전체 | all code changes of this run |
| `reads.result` | 앞 단계 결과 | the result before it |
| `reads.resultOf` | 앞 단계 결과 ({name}) | the result before it ({name}) |
| `reads.prior` | 이전 산출물 | Earlier result |

### 기록

| 열쇠 | 한국어 | English |
|---|---|---|
| `log.findings` | 리뷰 지적 {n}건: {decision} | {n} {n:finding/findings}: {decision} |
| `log.brief` | 브리프 보강: {decision} | Note for the task: {decision} |
| `log.ask` | 구현 AI 질문 → 지휘자가 답함 | The worker asked, the conductor answered |
| `log.opinion` | {text} (의견만) | {text} (opinion only) |
| `log.failed` | {text} (실패) | {text} (failed) |
| `log.person` | {text} (사람) | {text} (by you) |
| `log.conductor` | 지휘자: {text} | Conductor: {text} |
| `log.running` | 진행 중 | running |
| `log.unconfirmed` | 종료 미확인 | end not confirmed |
| `log.released` | 해제함 | released |
| `log.ending` | 종료 확인 중 | checking its end |
| `log.withCall` | {text} (호출 {n}) | {text} (call {n}) |
| `log.ofCall` | 호출 {n}: {text} | Call {n}: {text} |
| `log.overLimit` | {model} 한도 초과 | {model} over its limit |
| `log.instead` | 한도 때문에 {from} 대신 {to}(사용자) | {to} in place of {from} for a limit (by you) |
| `log.pastLimit` | 한도 기준을 무시하고 부름(사용자) | called past the limit (by you) |
| `log.merged` | 합침 | merged |
| `log.conflict` | 합치기 충돌 | merge conflict |
| `log.ofTask` | {step} 작업 {task} | {step} task {task} |
| `log.result` | {step} 산출물 | {step} result |
| `log.inactive` | {text} (비활성) | {text} (no longer used) |

## 허브가 밖으로 보내는 글

데스크톱, Webhook, 텔레그램에 나간다. 제목은 `[<루틴 이름>] <상황>`, 내용은 `<저장소> · <단계>`다. 예: `[내 작업 방식] 승인을 기다립니다` / `document-mcp · 계획 승인`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `routine.approve` | 상황 | 승인을 기다립니다 | Waiting for your approval |
| `routine.conductor_ask` | 상황 | 지적 판정을 기다립니다 | Waiting for your ruling |
| `routine.limit_wait` | 상황 | 사용량 한도에서 멈췄습니다 | Paused at a usage limit |
| `routine.auto_off` | 상황 | 자동으로 잇지 못해 멈춰 있습니다 | Could not continue by itself |
| `routine.recovery` | 상황 | 허브가 재시작되어 멈췄습니다 | Cut off by a restart of the hub |
| `routine.repo_changed` | 상황 | 원본 저장소가 바뀌어 멈췄습니다 | Paused: the source repository changed |
| `routine.failure` | 상황 | 실패해서 멈췄습니다 | Stopped after a failure |
| `routine.review_exhausted` | 상황 | 되돌릴 횟수를 다 써서 멈췄습니다 | Paused: out of reworks |
| `routine.merge_conflict` | 상황 | 작업을 합치다 충돌했습니다 | A task could not be merged |
| `routine.loop_max` | 상황 | 반복 횟수를 다 써서 멈췄습니다 | Paused: out of rounds |
| `routine.done` | 상황 | 끝났습니다 | Finished |
| `routine.answerThere` | 알림에 텔레그램으로 답장했을 때 | 작업 루틴에는 대시보드에서 답하세요. | Answer routines in the dashboard. |
| `preset.flow` | 루틴 이름 | 오케스트레이션 | Orchestration |
| `preset.design-then-implement` | 루틴 이름 | 설계 후 바로 구현 | Design, then implement |
