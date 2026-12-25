# 세션 화면 3번 배포의 문구 표

[구현 계획](2026-12-25-routine-editor.md)의 부록이다. 편집 화면에 새로 나오는 글만 적었다. 이미 있는 글(닫기, 저장, 취소, 단계 종류, 설정 열기 등)은 [1번](2026-12-23-session-screen-shell-strings.md)과 [2번](2026-12-24-routine-session-strings.md) 배포의 표에 있다.

- **고치는 방법**: 이 표의 문구를 바꾸면 된다. 배포하기 전까지 언제든 바꿀 수 있고, 배포 직전에 표와 코드를 다시 맞춘다
- 정해진 이름은 "작업 루틴 / Routine"과 "오케스트레이션"이다. 나머지는 모두 바꿀 수 있다
- `{…}`는 화면에서 값으로 바뀌는 자리다. 두 언어에 같은 것이 있어야 한다. 영어의 `{n:step/steps}`는 `{n}`이 1이면 앞, 아니면 뒤의 말이 된다
- 표에 없는 것: 루틴·단계·모델의 이름, 허브가 보낸 이유와 오류 문장(한국어 그대로)
- 예전 편집 화면의 한국어를 그대로 옮기지 않고, 뜻이 잘 통하지 않던 글은 새로 썼다. 먼저 볼 만한 묶음은 "단계 설정"과 "구현 설정"이다

모두 `src/dashboard/js/strings.js`에 들어간다.

## 루틴 고르기와 저장

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `edit.routines` | 위쪽 단추 줄(화면 낭독기) | 작업 루틴 고르기 | Pick a routine |
| `edit.builtIn` | 기본 루틴의 이름 옆 | 기본 | built-in |
| `edit.new` | 단추 줄의 끝 | 새 작업 루틴 | New routine |
| `edit.rename` | 이름 옆 | 이름 바꾸기 | Rename |
| `edit.copy` | 이름 옆 | 복제 | Duplicate |
| `edit.delete` | 이름 옆 | 삭제 | Delete |
| `edit.name` | 이름을 바꾸는 칸 | 작업 루틴 이름 | Name of the routine |
| `edit.unsaved` | 저장 단추 왼쪽 | 저장 안 됨 | Not saved |
| `edit.revert` | 저장 단추 옆 | 되돌리기 | Revert |
| `edit.reload` | 파일이 바뀌었을 때의 단추 | 다시 불러오기 | Reload |
| `edit.empty` | 고른 루틴이 없을 때 | 위에서 작업 루틴을 고르면 단계가 나옵니다 | Pick a routine above to see its steps |
| `edit.newName` | 새 루틴의 처음 이름 | 새 작업 루틴 | New routine |
| `edit.copyName` | 복제한 루틴의 처음 이름 | {name} 사본 | Copy of {name} |
| `edit.nameNeeded` | 이름이 비었을 때 | 이름을 적으세요 | Enter a name |
| `edit.nameTaken` | 이름이 겹칠 때 | 같은 이름의 작업 루틴이 있습니다 | There is already a routine with this name |

## 묻는 말

브라우저의 확인 창에 나온다.

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `edit.askLeave` | 저장하지 않고 나갈 때 | 저장하지 않은 변경이 있습니다. 버리고 나갈까요? | You have unsaved changes. Leave and discard them? |
| `edit.askBusy` | 저장하거나 읽는 중에 나갈 때 | 저장하거나 다시 읽는 중입니다. 끝난 뒤에 다시 시도하세요 | Still saving or reading. Try again when it is done |
| `edit.askCopy` | 고친 루틴을 복제할 때 | 저장하지 않은 변경은 사본으로 옮기고, 원래 작업 루틴은 저장된 내용 그대로 둡니다. 복제할까요? | Your unsaved changes move to the copy, and the original stays as it was saved. Duplicate it? |
| `edit.askDelete` | 삭제 | "{name}" 작업 루틴을 삭제할까요? 이미 도는 실행은 영향을 받지 않습니다 | Delete the routine "{name}"? Runs that have started are not affected |
| `edit.askDeleteChanged` | 다른 곳에서 바뀐 루틴을 삭제할 때 | "{name}" 작업 루틴을 삭제할까요? 다른 곳에서 바뀐 내용까지 함께 지웁니다 | Delete the routine "{name}", including what was changed elsewhere? |
| `edit.askRevert` | 되돌리기 | 고친 내용을 버리고 되돌릴까요? | Discard your changes? |
| `edit.askReload` | 다시 불러오기 | 고친 내용을 버리고 파일에서 다시 불러올까요? | Discard your changes and reload from the file? |
| `edit.askName` | 고친 기본 루틴을 저장할 때 | 기본 작업 루틴은 바꿀 수 없어 새 이름으로 저장합니다. 이름을 적으세요 | A built-in routine cannot be changed, so this is saved as a new one. Enter a name |

## 결과와 안내

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `edit.saving` | 저장하는 동안 | 저장하는 중… | Saving… |
| `edit.saved` | 저장한 뒤 | "{name}" 저장함 | Saved "{name}" |
| `edit.savedOlder` | 저장하는 동안 더 고쳤을 때 | "{name}" 저장함. 그 뒤에 고친 내용은 아직 저장하지 않았습니다 | Saved "{name}". What you changed since is not saved yet |
| `edit.saveFailed` | 저장 실패 | 저장하지 못했습니다: {reason} | Could not save: {reason} |
| `edit.saveBlocked` | 오류가 있어 저장하지 못할 때 | 고칠 것이 {n}개 있어 저장하지 못했습니다 | Not saved: {n} {n:problem/problems} to fix |
| `edit.changedElsewhere` | 파일이 다른 곳에서 바뀌었을 때 | 다른 곳에서 파일이 바뀌어 저장하지 못했습니다 | Not saved: the file was changed elsewhere |
| `edit.reading` | 다시 읽는 동안 | 다시 읽는 중… | Reading again… |
| `edit.readAgain` | 새 루틴에서 다시 읽은 뒤 | 파일을 다시 읽었습니다. 다시 저장하세요 | The file was read again. Save once more |
| `edit.readFailed` | 다시 읽기 실패 | 다시 읽지 못했습니다: {reason}. 편집 내용은 그대로입니다 | Could not read again: {reason}. Your changes are kept |
| `edit.keptChanges` | 읽는 동안 더 고쳤을 때 | 읽는 동안 고친 내용이 있어 바꾸지 않았습니다 | You changed something meanwhile, so nothing was replaced |
| `edit.isOff` | 꺼져 있어 읽지 못한 이유 | 작업 루틴이 꺼져 있음 | routines are off |
| `edit.gone` | 열어 둔 루틴이 파일에서 없어짐 | "{name}" 작업 루틴이 파일에서 없어졌습니다 | The routine "{name}" is no longer in the file |
| `edit.deleted` | 삭제한 뒤 | "{name}" 삭제함 | Deleted "{name}" |
| `edit.deletedBefore` | 이미 없는 것을 삭제할 때 | "{name}" 작업 루틴은 이미 삭제되었습니다 | The routine "{name}" was already deleted |
| `edit.deleteFailed` | 삭제 실패 | 삭제하지 못했습니다: {reason} | Could not delete: {reason} |
| `edit.deleteUnsure` | 삭제한 뒤 상태를 읽지 못함 | 삭제하지 못했습니다. 작업 루틴을 읽을 수 없습니다 | Could not delete: the routines cannot be read |
| `edit.deleteChanged` | 삭제하려는 것이 다른 곳에서 바뀜 | 다른 곳에서 바뀌었습니다. 확인한 뒤 다시 삭제하세요 | It was changed elsewhere. Have a look, then delete it again |
| `edit.deleteHeld` | 바뀐 내용을 아직 못 보임 | 고치던 칸에 커서가 있어 바뀐 내용을 아직 보이지 못했습니다. 칸 밖을 누른 뒤 다시 삭제하세요 | The cursor is still in a field, so the new content is not shown yet. Click outside it, then delete again |
| `edit.turnedOff` | 편집 중에 다른 곳에서 끔 | 작업 루틴이 꺼졌습니다. 설정의 작업 루틴 탭에서 다시 켤 수 있습니다. 저장하지 않은 변경은 이 화면에 남아 있습니다 | Routines were turned off. You can turn them on again in Settings under Routine. Your unsaved changes are still here |
| `edit.unread` | 루틴을 읽지 못함 | 작업 루틴을 읽지 못했습니다: {reason} | The routines could not be read: {reason} |
| `edit.warned` | 경고와 함께 저장함. 저장 문구 뒤 | 경고 {n}개를 확인하세요 | {n} {n:warning/warnings} to look at |
| `edit.errors` | 문제 목록의 제목 | 저장을 막은 문제 {n} | Problems that stop the save {n} |
| `edit.warnings` | 문제 목록의 제목 | 경고 {n} | Warnings {n} |
| `edit.issuesNote` | 문제 목록 아래 | 마지막으로 저장할 때 확인한 결과입니다 | As of the last save |
| `edit.wholeRoutine` | 단계가 없는 문제의 자리 | 작업 루틴 전체 | The whole routine |
| `edit.removedStep` | 지운 단계의 문제 | {id}(지운 단계) | {id} (removed step) |

## 문제의 이유

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `issue.duplicate_id` | 허브의 오류 이름 | 단계 id가 겹칩니다 | Two steps have the same id |
| `issue.duplicate_name` | 〃 | 같은 이름의 작업 루틴이 있습니다 | There is already a routine with this name |
| `issue.unknown_endpoint` | 〃 | 되돌릴 단계가 지워졌습니다. 다시 고르세요 | The step to go back to was removed. Pick another one |
| `issue.no_start` | 〃 | 첫 단계가 없습니다 | There is no first step |
| `issue.multiple_start` | 〃 | 첫 단계가 여러 개입니다 | There are several first steps |
| `issue.no_end` | 〃 | 마지막 단계가 없습니다 | There is no last step |
| `issue.multiple_end` | 〃 | 마지막 단계가 여러 개입니다 | There are several last steps |
| `issue.orphan` | 〃 | 다른 단계와 이어지지 않은 단계입니다 | This step is not connected to the others |
| `issue.cycle` | 〃 | 단계가 돌고 돌아 끝나지 않습니다 | The steps go round in a circle |
| `issue.branch` | 〃 | 다음 단계가 둘 이상입니다 | More than one step follows |
| `issue.merge` | 〃 | 앞 단계가 둘 이상입니다 | More than one step comes before |
| `issue.reject_not_allowed` | 〃 | 검토와 사람 확인에서만 되돌릴 수 있습니다 | Only a review or an approval can send work back |
| `issue.bad_reject` | 〃 | 앞에 있는 대화, 작성, 구현 단계로만 되돌릴 수 있습니다 | Work can only go back to an earlier chat, write or implement step |
| `issue.reject_mismatch` | 〃 | 되돌릴 단계 설정이 맞지 않습니다 | The settings of the step to go back to do not match |
| `issue.review_without_implement` | 〃 | 코드 변경을 검토하려면 앞에 구현 단계가 있어야 합니다 | Reviewing code changes needs an implement step before it |
| `issue.review_without_work` | 〃 | 검토 앞에 대화, 작성, 구현 단계가 있어야 합니다 | A review needs a chat, write or implement step before it |
| `issue.plan_without_implement` | 〃 | 계획 뒤에 구현 단계가 있어야 합니다 | A plan needs an implement step after it |
| `issue.combo_not_allowed` | 〃 | 쓸 수 있는 모델 목록에 없습니다 | Not in the list of models that may be used |
| `issue.missing_field` | 〃 | 꼭 있어야 하는 값이 비었습니다 | A value that is needed is empty |
| `issue.bad_value` | 〃 | 쓸 수 없는 값입니다 | This value cannot be used |
| `issue.skip_not_allowed` | 〃 | 실패했을 때 건너뛸 수 없는 단계입니다 | This step cannot be skipped when it fails |
| `issue.unknown` | 이름도 설명도 없을 때 | 알 수 없는 문제 | Unknown problem |

## 단계 줄

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `lane.newName` | 새 큰 단계의 처음 이름 | 큰 단계 {n} | Phase {n} |
| `lane.unnamed` | 이름 없는 큰 단계 | + 큰 단계 이름 | + Phase name |
| `lane.noName` | 이름 없는 큰 단계와 그 끝의 +(화면 낭독기). 여럿이면 뒤에 순서가 붙음 | 이름 없는 큰 단계 | Unnamed phase |
| `lane.rename` | 큰 단계 이름의 설명 | 큰 단계 이름 바꾸기 | Rename this phase |
| `lane.name` | 큰 단계 이름 칸 | 큰 단계 이름 | Name of the phase |
| `lane.apply` | 큰 단계 이름 칸 옆 | 적용 | Apply |
| `lane.sameName` | 옆 큰 단계와 이름이 같을 때 | 바로 옆 큰 단계와 이름이 같습니다 | The phase next to it has the same name |
| `lane.addStep` | 큰 단계 끝의 + | {phase}에 단계 추가 | Add a step to {phase} |
| `lane.addPhase` | 단계 목록 아래 | 큰 단계 추가 | Add a phase |
| `lane.pickKind` | +를 누르면 나오는 목록 | 단계 종류 고르기 | Pick the kind of step |
| `lane.backTo` | 되돌리는 단계 | 되돌릴 곳: {step} | back to {step} |
| `lane.backToMax` | 되돌리는 검토 | 되돌릴 곳: {step} · 최대 {n}회 | back to {step} · up to {n} {n:time/times} |
| `lane.handsOn` | 되돌리지 않는 검토 | 결과를 다음 단계로 | hands its findings on |
| `lane.pickBack` | 되돌릴 단계를 골라야 함 | 되돌릴 단계를 고르세요 | Pick a step to go back to |
| `lane.backIsLater` | 되돌릴 단계가 뒤에 있음 | 되돌릴 단계가 이 단계보다 뒤에 있습니다 | The step to go back to comes after this one |
| `lane.error` | 오류가 있는 단계 | 오류 | Error |
| `lane.warning` | 경고가 있는 단계 | 경고 | Warning |

## 단계 설정

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `form.name` | 이름 칸 | 이름 | Name |
| `form.who` | 담당 | 담당 | Models |
| `form.instruction` | 지시문 | 지시문 | Instruction |
| `form.instructionHint` | 빈 지시문 칸 | 비워 두면 기본 지시문을 씁니다 | Leave empty for the usual one |
| `form.onFail` | 실패 | 실패하면 | If it fails |
| `form.retry` | 실패 선택지 | 다시 시도한 뒤 묻기 | Try again, then ask |
| `form.retryTimes` | 다시 시도 횟수 | 다시 시도 횟수(1~5) | Tries (1 to 5) |
| `form.aiStarts` | 대화 | AI가 먼저 시작 | The AI starts |
| `form.aiStartsUnset` | 정하지 않은 대화 | 정하지 않으면 앞 단계의 결과가 있을 때 AI가 먼저 시작합니다 | If not set, the AI starts when there is an earlier result |
| `form.plan` | 작성 | 구현 계획(작업 목록)으로 쓰기 | Write it as a plan (a list of tasks) |
| `form.reads` | 검토 | 검토할 것 | What it reviews |
| `form.back` | 검토, 사람 확인 | 고칠 것이 있으면 | If something needs fixing |
| `form.backTo` | 선택지 | {step} 단계로 되돌리기 | Go back to {step} |
| `form.backRemoved` | 지운 단계를 가리킬 때 | 지운 단계 | Removed step |
| `form.backNone` | 검토의 선택지 | 되돌리지 않고 결과를 다음 단계로 넘기기 | Hand the findings to the next step |
| `form.backClosest` | 사람 확인의 선택지 | 바로 앞 작성·구현 단계로 되돌리기 | Go back to the closest write or implement step |
| `form.maxBack` | 되돌림 횟수 | 최대 되돌림 횟수(0~5) | Reworks at most (0 to 5) |
| `form.usual` | 빈 숫자 칸 | 기본 {n} | usually {n} |
| `form.reviewer` | 검토자 묶음 | 검토자 {n} | Reviewer {n} |
| `form.addReviewer` | 검토자 묶음 아래 | 검토자 추가 | Add a reviewer |
| `form.removeReviewer` | 검토자 옆의 × | 검토자 {n} 빼기 | Remove reviewer {n} |
| `form.conductorRules` | 검토자가 둘 이상, 지휘자 있음 | 검토자들의 지적은 지휘자가 모아서 판정합니다 | The conductor collects the findings and decides |
| `form.anyRejects` | 검토자가 둘 이상, 지휘자 없음 | 한 명이라도 반려하면 되돌립니다 | One rejection is enough to send it back |
| `form.moveEarlier` | 단계 옮기기 | 앞으로 옮기기 | Move earlier |
| `form.moveLater` | 단계 옮기기 | 뒤로 옮기기 | Move later |
| `form.split` | 큰 단계 나누기 | 여기부터 새 큰 단계 | Start a new phase here |
| `form.deleteStep` | 단계 지우기 | 단계 삭제 | Delete this step |
| `form.fullAccess` | 구현의 권한 | 작업 폴더 전체 권한 | Full access to the working folder |
| `form.fullAccessNote` | 권한 아래 | 설정의 작업 루틴 탭에 있는 "구현 허용" 하나가 모든 구현 단계에 적용됩니다 | One switch in Settings, under Routine, covers every implement step |
| `form.unknown` | 권한을 읽지 못함 | 알 수 없음 | Unknown |

## 모델 고르기와 지휘자

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `pick.add` | 담당 옆 | 모델 추가 | Add a model |
| `pick.remove` | 모델 옆의 × | {model} 빼기 | Remove {model} |
| `pick.order` | 담당이 둘 이상일 때 | 앞의 모델이 한도에 걸리면 다음 모델이 합니다 | When one is over its limit the next one takes over |
| `pick.drag` | 그 뒤, 마우스가 있을 때만 | 끌어서 순서를 바꿀 수 있습니다 | Drag to change the order |
| `pick.full` | 다섯 개를 골랐을 때 | 모델은 5개까지 고를 수 있습니다 | You can pick up to 5 models |
| `pick.none` | 고를 모델이 없을 때 | 고를 수 있는 모델이 없습니다 | There are no models to pick |
| `pick.unlisted` | 목록에 없는 모델 | 이 PC의 모델 목록에 없는 모델 | Not in the list of models on this PC |
| `pick.readFailed` | 목록을 읽지 못함 | 모델 목록을 읽지 못했습니다: {reason} | The list of models could not be read: {reason} |
| `pick.lastList` | 전에 읽은 목록을 보임 | 모델 목록을 읽지 못해 마지막으로 읽은 목록을 보입니다: {reason} | This is the last list, because it could not be read again: {reason} |
| `pick.refresh` | 목록 아래 단추 | 목록 다시 읽기 | Read the list again |
| `pick.refreshing` | 읽는 동안 | 목록을 읽는 중… | Reading the list… |
| `pick.refreshFailed` | 다시 읽기 실패 | 목록을 다시 읽지 못했습니다: {reason} | The list could not be read again: {reason} |
| `pick.readAt` | 읽은 시각 | 읽은 시각: {times} | Read at: {times} |
| `pick.neverRead` | 읽은 적이 없음 | 아직 읽지 않음 | not read yet |
| `conductor.title` | 단계 아래 | 지휘자 | Conductor |
| `conductor.none` | 지휘자가 없을 때 | 없음. 결정이 필요하면 모두 나에게 묻습니다 | None. Every decision comes to you |
| `conductor.proceeds` | 고른 모델 뒤 | {models} · 정하고 바로 진행 | {models} · decides and goes on |
| `conductor.advises` | 고른 모델 뒤 | {models} · 의견만 내고 나에게 물음 | {models} · gives an opinion and asks you |
| `conductor.change` | 오른쪽 단추 | 바꾸기 | Change |
| `conductor.auto` | 펼친 칸 | 정하고 바로 진행(확신이 없을 때만 나에게 묻기) | Decide and go on (ask me only when unsure) |

## 구현 설정

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `impl.mode` | 방식 | 방식 | How |
| `impl.parallel` | 선택지 | 동시에 (오케스트레이션) | In parallel (orchestration) |
| `impl.sequential` | 선택지 | 하나씩 (SDD) | One by one (SDD) |
| `impl.loop` | 선택지 | 목표를 이룰 때까지 반복 | Loop until the goal is met |
| `impl.maxParallel` | 동시에 | 동시에 할 작업 수(2~5) | Tasks at once (2 to 5) |
| `impl.parallelNote` | 동시에 | 계획에 적힌 의존 관계와 파일을 보고 함께 할 작업을 고릅니다. 파일이 적히지 않은 작업은 혼자 합니다 | Tasks run together based on the dependencies and files in the plan. A task without files runs alone |
| `impl.settings` | 탭 묶음(화면 낭독기) | 구현 설정 | Implementation settings |
| `impl.tabTiers` | 탭 | 담당 | Models |
| `impl.tabReview` | 탭 | 리뷰와 수정 | Review and fixes |
| `impl.tabHelp` | 탭 | 도움 | Help |
| `impl.useTiers` | 등급 켜기 | 작업의 난이도에 따라 담당 나누기 | Pick models by how hard a task is |
| `impl.tierNames` | 등급 이름 칸 | 등급 이름(쉬운 것부터, 쉼표로 구분) | Tiers (easiest first, with commas) |
| `impl.low` | 등급의 처음 이름 | 하 | Low |
| `impl.middle` | 등급의 처음 이름 | 중 | Middle |
| `impl.high` | 등급의 처음 이름 | 상 | High |
| `impl.tierEmpty` | 등급 이름 오류 | 빈 등급 이름을 지우세요 | Remove the empty tier |
| `impl.tierMany` | 등급 이름 오류 | 등급은 5개까지 쓸 수 있습니다 | You can use up to 5 tiers |
| `impl.tierTwice` | 등급 이름 오류 | 등급 이름이 겹칩니다 | Two tiers have the same name |
| `impl.tierUsed` | 등급 이름 오류 | 아래 규칙에서 쓰는 등급입니다: {tier} | A rule below uses this tier: {tier} |
| `impl.rules` | 등급 규칙 | 등급을 정하는 규칙 | How a tier is picked |
| `impl.rulesNote` | 규칙 위 | 위에서부터 확인해 조건을 처음 만족하는 규칙의 등급으로 정합니다 | The first rule from the top that fits decides |
| `impl.rulesFrom` | 규칙 아래 | 계획에 적힌 파일 수, 의존하는 작업 수, 표시를 봅니다 | Rules look at the files, dependencies and marks in the plan |
| `impl.ruleTier` | 규칙의 등급 | {n}번째 규칙의 등급 | Tier of rule {n} |
| `impl.ruleUp` | 규칙 옆 | {n}번째 규칙을 위로 | Move rule {n} up |
| `impl.ruleDown` | 규칙 옆 | {n}번째 규칙을 아래로 | Move rule {n} down |
| `impl.ruleRemove` | 규칙 옆 | {n}번째 규칙 빼기 | Remove rule {n} |
| `impl.ruleAdd` | 규칙 아래 | 규칙 추가 | Add a rule |
| `impl.rest` | 마지막 줄 | 나머지 작업 | All other tasks |
| `impl.condFiles` | 조건 종류 | 파일 수 | Files |
| `impl.condDeps` | 조건 종류 | 의존하는 작업 수 | Dependencies |
| `impl.condMark` | 조건 종류 | 표시 | Mark |
| `impl.condKind` | 조건 종류 칸(화면 낭독기) | 조건의 종류 | Kind of condition |
| `impl.condOp` | 비교 칸(화면 낭독기) | 비교 방법 | How to compare |
| `impl.condValue` | 숫자 칸(화면 낭독기) | 비교할 수 | Number to compare with |
| `impl.condWord` | 표시 칸 | 표시할 낱말 | Word of the mark |
| `impl.condRemove` | 조건 옆 | 이 조건 빼기 | Remove this condition |
| `impl.and` | 조건 사이 | 그리고 | and |
| `impl.or` | 조건 묶음 사이 | 또는 | or |
| `impl.addAnd` | 조건 아래 | 함께 만족할 조건 추가 | Add an "and" condition |
| `impl.addOr` | 조건 아래 | 다른 조건 추가 | Add an "or" condition |
| `impl.whoByTier` | 등급별 담당 | 등급별 담당 | Models for each tier |
| `impl.whoDefault` | 기본 담당 | 기본 담당 | Usual models |
| `impl.whoDefaultNote` | 등급을 쓸 때 | 담당을 고르지 않은 등급은 기본 담당이 합니다 | They take the tiers without models of their own |
| `impl.review` | 리뷰 | 작업마다 리뷰 | Review of each task |
| `impl.reviewNone` | 검토자가 없을 때 | 검토자가 없으면 작업마다 리뷰하지 않습니다 | Without a reviewer, tasks are not reviewed one by one |
| `impl.fixes` | 수정 | 지적을 고치는 담당 | Who fixes the findings |
| `impl.maxFixes` | 수정 | 최대 수정 횟수(0~10) | Fixes at most (0 to 10) |
| `impl.fixRange` | 회차 범위. `{to}` 자리에 마지막 회차 칸이 온다 | {from}회부터 {to}회까지 | Rounds {from} to {to} |
| `impl.fixTo` | 회차 범위의 끝 칸(화면 낭독기) | 마지막 회차 | Last round |
| `impl.fixBy` | 담당 칸(화면 낭독기) | 고치는 담당 | Who fixes |
| `impl.fixSame` | 선택지 | 구현한 담당이 같은 대화에서 | The same model, in the same chat |
| `impl.fixTierUp` | 선택지 | 한 등급 위의 담당이 새 대화로 | One tier up, in a new chat |
| `impl.fixDirect` | 선택지 | 고른 모델이 새 대화로 | Models I pick, in a new chat |
| `impl.fixAdd` | 회차 아래 | 회차 나누기 | Split the rounds |
| `impl.fixRemove` | 회차 옆 | 이 회차 범위 빼기 | Remove these rounds |
| `impl.recheck` | 재검토 | 고친 뒤 다시 볼 검토자 | Who checks the fixes |
| `impl.recheckNote` | 비었을 때 | 비워 두면 처음 검토자들이 다시 봅니다 | Leave empty for the first reviewers |
| `impl.fixAll` | 뒤 단계에서 되돌아왔을 때 | 뒤 단계에서 되돌아온 지적을 고칠 담당 | Who fixes what later steps send back |
| `impl.fixAllNote` | 비었을 때 | 비워 두면 가장 높은 등급의 담당이 고칩니다 | Leave empty for the highest tier |
| `impl.leftConductor` | 수정 아래 | {n}회 고친 뒤에도 지적이 남으면 지휘자가 판정합니다 | If findings are left after {n} {n:fix/fixes}, the conductor decides |
| `impl.leftPerson` | 수정 아래 | {n}회 고친 뒤에도 지적이 남으면 나에게 묻습니다 | If findings are left after {n} {n:fix/fixes}, you are asked |
| `impl.helpers` | 도움 | 구현하기 전에 미리 받을 도움 | Help before the implementation |
| `impl.helperWhen` | 조건 위 | 이런 작업이면 | For tasks like this |
| `impl.helperWho` | 모델 위 | 이 모델이 | this model |
| `impl.helperTask` | 할 일 칸 | 먼저 할 일 | What it does first |
| `impl.helperAdd` | 도움 아래 | 미리 받을 도움 추가 | Add help |
| `impl.helperRemove` | 도움 옆 | 이 도움 빼기 | Remove this help |
| `impl.askable` | 도움 | 구현하는 AI가 물어볼 수 있는 모델 | Models the implementing AI can ask |
| `impl.askableNote` | 제목 아래 | 구현하는 AI가 claude-alarm flow ask 명령으로 묻습니다 | It asks with the command claude-alarm flow ask |
| `impl.askName` | 이름 칸 | 부를 이름 | Name to call it by |
| `impl.askAbout` | 설명 칸 | 언제 물어보면 좋은지 | When to ask it |
| `impl.askAdd` | 모델 아래 | 물어볼 모델 추가 | Add a model to ask |
| `impl.askRemove` | 모델 옆 | 이 모델 빼기 | Remove this model |
| `impl.askLimitTask` | 횟수 칸 | 작업마다 물어볼 수 있는 횟수(1~10) | Questions for each task (1 to 10) |
| `impl.askLimitRound` | 횟수 칸, 반복 | 바퀴마다 물어볼 수 있는 횟수(1~10) | Questions for each round (1 to 10) |
| `impl.goal` | 반복 | 이룰 목표 | Goal |
| `impl.goalFrom` | 목표의 출처(화면 낭독기) | 목표를 가져올 곳 | Where the goal comes from |
| `impl.goalBefore` | 선택지 | 앞 단계 결과의 '성공 목표' 부분 | The '성공 목표' section of the result before it |
| `impl.goalWritten` | 선택지 | 직접 쓰기 | Write it here |
| `impl.loopWho` | 반복의 담당 아래 | 바퀴마다 새 대화로 시작합니다 | Each round starts a new chat |
| `impl.check` | 반복 | 이뤘는지 확인하는 방법 | How the goal is checked |
| `impl.command` | 확인 | 명령을 실행해서 확인 | Run a command |
| `impl.commandPick` | 명령 칸 | 실행할 명령 | Command to run |
| `impl.commandUnlisted` | 목록에 없는 명령 | 허용 목록에 없는 명령 | A command that is not allowed |
| `impl.commandNone` | 고를 명령이 없을 때 | 승인 없이 실행할 수 있는 명령이 없습니다 | No command may run without approval |
| `impl.judge` | 확인 | AI가 판정 | Let an AI judge |
| `impl.maxRounds` | 반복 | 최대 바퀴 수 | Rounds at most |
| `impl.maxRoundsNote` | 최대 바퀴 아래 | 다 돌아도 이루지 못하면 지휘자나 내가 다음을 정합니다 | If the goal is not met by then, the conductor or you decide what comes next |

## 전에 있던 글 가운데 고친 것

2026-12-26에 사용자가 확인했다.

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `how.sequential` | 단계와 실행 상세의 구현 방식 | 하나씩 | One by one |
| `reads.changes` | 검토할 것 | 이 실행의 코드 변경 전체 | All code changes of this run |
| `reads.result` | 검토할 것 | 앞 단계 결과 | The result before it |
| `reads.resultOf` | 검토할 것 | 앞 단계 결과 ({name}) | The result before it ({name}) |
