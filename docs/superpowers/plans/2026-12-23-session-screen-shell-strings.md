# 세션 화면 1번 배포의 문구 표

[구현 계획](2026-12-23-session-screen-shell.md)의 부록이다. 화면과 알림에 나오는 글을 자리마다 한국어와 영어로 적었다.

- **고치는 방법**: 이 표의 문구를 바꾸면 된다. 배포하기 전까지 언제든 바꿀 수 있고, 배포 직전에 표와 코드를 다시 맞춘다
- 한국어는 영어를 옮긴 것이 아니라 따로 썼다. 두 문구의 길이나 구조는 다를 수 있다. 이름이 정해진 것은 "작업 루틴 / Routine"뿐이다
- `{…}`는 화면에서 값으로 바뀌는 자리다. 두 언어에 같은 것이 있어야 한다
- 왼쪽 열쇠는 코드에서 쓰는 이름이다. 구현할 때 열쇠와 문구를 이 표에서 그대로 옮긴다
- 표에 없는 것: Claude, Codex, Gemini, GPT, agy, Webhook, Telegram처럼 두 언어에서 같은 이름, 명령어, 허브가 만드는 이유·오류 문장(설계에서 이번에 번역하지 않기로 함)
- 옛 허브가 새 화면을 내줄 때의 안내는 언어를 알 수 없어 두 언어를 함께 보인다: "새 버전을 설치했습니다. 허브를 재시작하세요 / A new version is installed. Restart the hub"와 명령 `claude-alarm hub stop`, `claude-alarm hub start -d`

## 공통

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `app.connected` | 로고(화면 낭독기) | 허브에 연결됨 | Connected to the hub |
| `app.disconnected` | 로고 아래 글, 로고(화면 낭독기) | 연결 끊김 | Disconnected |
| `app.reconnecting` | 답하는 자리 위 | 연결이 끊겨 다시 연결하는 중입니다. 쓰던 글은 남아 있습니다 | Disconnected. Reconnecting… What you typed is kept |
| `common.close` | × 버튼 | 닫기 | Close |
| `common.back` | 휴대폰의 뒤로 버튼 | 목록으로 | Back to the list |
| `common.save` | 버튼 | 저장 | Save |
| `common.saved` | 저장한 뒤 | 저장했습니다 | Saved |
| `common.cancel` | 버튼 | 취소 | Cancel |
| `common.remove` | 버튼 | 빼기 | Remove |
| `common.add` | 버튼 | 추가 | Add |
| `common.offline` | 요청을 보내지 못했을 때 | 허브에 연결할 수 없습니다 | Could not reach the hub |
| `common.failed` | 허브가 이유 없이 거절했을 때 | 요청이 실패했습니다({status}) | Request failed ({status}) |

## 시각과 시간

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `time.now` | 알림 | 방금 | just now |
| `time.secondsAgo` | 알림 | {n}초 전 | {n}s ago |
| `time.minutesAgo` | 알림, 사용량 | {n}분 전 | {n}m ago |
| `time.hoursAgo` | 알림, 사용량 | {n}시간 전 | {n}h ago |
| `time.unknown` | 사용량을 읽은 시각을 모를 때 | 시각 모름 | unknown |
| `time.seconds` | 걸린 시간 | {n}초 | {n}s |
| `time.minutes` | 걸린 시간 | {n}분 | {n}m |
| `time.hours` | 걸린 시간 | {h}시간 {m}분 | {h}h {m}m |
| `time.waiting` | 기다린 시간. {time}은 위의 걸린 시간 | {time}째 | {time} |

## 목록

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `list.new` | 위쪽 버튼 | 새로 만들기 | New |
| `list.sessions` | 묶음 이름 | 세션 | Sessions |
| `list.empty` | 세션이 없을 때 | 연결된 세션이 없습니다. 새로 만들기에서 연결 방법을 볼 수 있습니다 | No sessions connected. Press New to see how to connect one |
| `list.routines` | 맨 아래 줄 | 작업 루틴 | Routines |
| `list.settings` | 맨 아래 줄 | 설정 | Settings |
| `list.notifications` | 맨 아래 줄(오른쪽 칸이 접힌 폭) | 알림 | Notifications |
| `list.toLight` | 테마 버튼 | 밝은 테마로 바꾸기 | Switch to the light theme |
| `list.toDark` | 테마 버튼 | 어두운 테마로 바꾸기 | Switch to the dark theme |
| `row.idle` | 세션 상태 | 쉬는 중 | Idle |
| `row.working` | 세션 상태 | 작업 중 | Working |
| `row.waitPermission` | 기다리는 세션 | 권한 요청: {tool} | Permission: {tool} |
| `row.waitQuestion` | 기다리는 세션 | 질문: {text} | Question: {text} |
| `row.waitInput` | 기다리는 세션 | 입력을 기다림 | Waiting for input |
| `row.workflows` | 도는 워크플로 수 | 워크플로 {n}개 | Workflows {n} |
| `row.unread` | 안 읽은 답의 수(화면 낭독기) | 읽지 않은 답 {n}개 | Unread: {n} |
| `row.advice` | Advisor가 권할 때 | /{command} 권장 | /{command} suggested |
| `row.left` | 자동 압축이 가까울 때 | {n}% 남음 | {n}% left |
| `row.rename` | 이름에 마우스를 올렸을 때 | 두 번 눌러 이름 바꾸기 | Double-click to rename |
| `row.renameField` | 이름 입력칸(화면 낭독기) | 세션 이름 | Session name |
| `row.badName` | 이름을 바꿀 수 없을 때 | 이름에는 [ ] @를 쓸 수 없습니다 | A name can't contain [ ] or @ |
| `row.takenName` | 이름을 바꿀 수 없을 때 | 다른 세션이 쓰는 이름입니다 | Another session already uses this name |
| `row.drag` | 줄 앞의 손잡이 | 끌어서 순서 바꾸기 | Drag to reorder |
| `row.close` | Codex 세션 닫기 | 닫기(Codex 기록에는 남습니다) | Close (stays in the Codex history) |
| `row.closeConfirm` | 한 번 누른 뒤 | 닫을까요? | Close? |

## 대화와 입력칸

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `chat.pick` | 고른 세션이 없을 때 | 목록에서 세션을 고르세요 | Pick a session from the list |
| `chat.empty` | 메시지가 없을 때 | 아직 주고받은 메시지가 없습니다 | No messages yet |
| `chat.you` | 내가 쓴 글(화면 낭독기) | 나 | You |
| `chat.connectedAt` | 대화 위쪽 | {time} 연결 | connected {time} |
| `chat.toBottom` | 맨 아래로 버튼 | 맨 아래로 | Go to the latest |
| `chat.replying` | 답을 기다리는 표시(화면 낭독기) | 답을 기다리는 중 | Waiting for a reply |
| `chat.details` | 오른쪽 칸을 여는 버튼 | 정보와 알림 | Details and notifications |
| `chat.image` | 저장된 대화에서 그림 대신 | [그림] {name} | [image] {name} |
| `box.placeholder` | 입력칸 | {name}에 보낼 메시지 (줄 바꿈은 Shift+Enter) | Message {name} (Shift+Enter for a new line) |
| `box.none` | 고른 세션이 없을 때의 입력칸 | 세션을 고르면 메시지를 보낼 수 있습니다 | Pick a session to send a message |
| `box.agy` | agy 세션의 입력칸 | agy 세션에는 아직 여기서 메시지를 보낼 수 없습니다. agy 터미널에서 답하세요 | agy sessions can't take messages from here yet. Answer in the agy terminal |
| `box.send` | 버튼 | 보내기 | Send |
| `box.attach` | 이미지 버튼 | 이미지 붙이기 | Attach an image |
| `box.removeImage` | 미리보기의 × | 이미지 빼기 | Remove the image |
| `box.drop` | 이미지를 끌어 왔을 때 | 여기에 놓으면 이미지를 붙입니다 | Drop the image here |
| `box.tooBig` | 입력칸 아래 | 이미지는 10MB보다 작아야 합니다 | Images must be under 10 MB |
| `box.unknownMention` | 입력칸 아래 | 없는 세션입니다: {names}. @ 목록에서 고르거나 이름 바로 뒤를 한 칸 띄우세요 | Unknown session: {names}. Pick one from the @ list, or put a space right after the name |
| `fail.message` | 입력칸 아래, 알림 | 메시지를 전달하지 못했습니다 | Message not delivered |
| `fail.image` | 입력칸 아래, 알림 | 이미지를 전달하지 못했습니다 | Image not delivered |
| `fail.both` | 입력칸 아래, 알림 | 이미지와 메시지를 전달하지 못했습니다 | Image and message not delivered |
| `fail.answer` | 입력칸 아래, 알림 | 답을 전달하지 못했습니다 | Answer not delivered |
| `fail.command` | 입력칸 아래, 알림 | /{command}를 실행하지 못했습니다 | /{command} not run |
| `fail.noHub` | 위 문구의 이유 | 허브에 연결되어 있지 않습니다 | the hub is not connected |
| `fail.noAnswer` | 위 문구의 이유 | 허브가 답하지 않습니다 | no answer from the hub |
| `fail.unknown` | 위 문구의 이유 | 이유를 알 수 없습니다 | unknown reason |
| `command.run` | /compact·/clear에 마우스를 올렸을 때 | 이 세션에서 /{command}를 실행합니다 | Run /{command} in this session |
| `command.busy` | 위와 같음, 세션이 답하는 중 | 세션이 답하는 중에는 실행할 수 없습니다 | The session is responding |
| `command.advised` | 위와 같음, Advisor가 권할 때 | Advisor가 /{command}를 권합니다 | Advisor suggests /{command} |
| `command.running` | 누른 뒤 | 실행 중… | Running… |
| `command.confirm` | /clear를 한 번 누른 뒤 | /clear 할까요? | Clear? |
| `command.done` | 알림 제목 | /{command} 완료 | /{command} done |
| `command.doneText` | 알림 내용 | 세션에서 /{command}를 실행했습니다 | /{command} ran in the session |

## 권한 요청

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `perm.title` | 답하는 자리 위쪽 | {tool} 실행을 허용할까요? | {tool} needs your permission |
| `perm.count` | 여러 개일 때 | 권한 요청 {n}개가 기다리고 있습니다 | {n} permission requests are waiting |
| `perm.allow` | 버튼 | 허용 | Allow |
| `perm.deny` | 버튼 | 거절 | Deny |
| `perm.answered` | 버튼 | 이미 답함 | Already answered |
| `perm.answeredTip` | 위 버튼에 마우스를 올렸을 때 | 터미널에서 이미 답한 요청을 여기서 치웁니다. 세션에는 아무것도 보내지 않습니다 | Clears a request you already answered in the terminal. Nothing is sent to the session |
| `perm.sent` | Codex 선택지를 누른 뒤 | 보냄: {choice} | Sent: {choice} |
| `perm.notice` | 알림 제목, 창 제목 | 권한 요청 | Permission request |
| `perm.allowed` | 알림 | 허용함 | Allowed |
| `perm.denied` | 알림 | 거절함 | Denied |
| `perm.resolved` | 알림 | 처리됨 | Resolved |
| `perm.expired` | 알림 | 만료됨 | Expired |
| `perm.sentShort` | 알림 | 보냄 | Sent |
| `perm.restored` | 다시 연결했을 때의 알림 | 권한 요청 {n}개가 기다리고 있습니다 | {n} permission request(s) waiting |
| `perm.more` | 위 알림의 내용 끝 | 외 {n}개 | and {n} more |

## 질문

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `ask.title` | 답하는 자리 위쪽 | 질문에 답해 주세요 | A question for you |
| `ask.notice` | 알림 제목, 창 제목 | 질문 | Question |
| `ask.or` | 직접 쓰는 칸(선택지가 있을 때) | 또는 직접 쓰기 | Or type your own answer |
| `ask.type` | 직접 쓰는 칸(선택지가 없을 때) | 답 쓰기 | Type your answer |
| `ask.enter` | 질문이 하나일 때 위 문구 뒤에 붙음 | (Enter로 보내기) | (Enter to send) |
| `ask.send` | 질문이 여러 개일 때의 버튼 | 답 보내기 | Send answers |
| `ask.sending` | 보낸 뒤 | 보내는 중… | Sending… |
| `ask.done` | 대화의 기록. {source}는 아래 세 줄 | 답함 · {source} | Answered · {source} |
| `ask.closed` | 대화의 기록 | 답 대신 메시지를 보내 닫혔습니다 | Closed: a message was sent instead |
| `ask.expired` | 대화의 기록 | 세션이 끝나 만료되었습니다 | Expired: the session ended |
| `ask.dismissed` | 대화의 기록 | 이미 답한 것으로 표시했습니다 | Marked as already answered |
| `ask.gone` | 대화의 기록 | 더 이상 열려 있지 않습니다 | No longer open |
| `ask.restored` | 다시 연결했을 때의 알림 | 답을 기다리는 질문이 {n}개 있습니다 | {n} question(s) waiting |
| `ask.more` | 첫 질문 뒤 | (외 {n}개) | (+{n} more) |
| `source.dashboard` | 답한 곳 | 대시보드 | Dashboard |
| `source.telegram` | 답한 곳 | 텔레그램 | Telegram |
| `source.api` | 답한 곳 | API | API |

## 오른쪽 칸

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `context.title` | 구역 이름 | 컨텍스트 | Context |
| `context.tokens` | 토큰 수에 마우스를 올렸을 때 | {n} 토큰 | {n} tokens |
| `context.delta` | 늘거나 준 양. {n}에 부호가 붙음 | 지난번보다 {n} | {n} since the last update |
| `context.compactAt` | 자동 압축 기준을 알 때 | {at}에서 자동 압축, {n}% 남음 | Auto-compact at {at}, {n}% left |
| `workflow.title` | 구역 이름 | 워크플로 | Workflows |
| `workflow.phase` | 진행 중인 단계 | {i}/{n}단계 | phase {i}/{n} |
| `workflow.guess` | 대상 저장소 뒤 | (추정) | (guess) |
| `workflow.out` | 출력 토큰 | 출력 {n} | {n} out |
| `workflow.cache` | 출력 토큰에 마우스를 올렸을 때 | 캐시 읽기 {read}, 캐시 쓰기 {write} | cache read {read}, cache write {write} |
| `workflow.killed` | 끝난 워크플로 | 강제 종료됨 | killed |
| `workflow.stopped` | 끝난 워크플로 | 중단됨 | stopped |
| `note.title` | 구역 이름 | 알림 | Notifications |
| `note.clearAll` | 버튼 | 모두 지우기 | Clear all |
| `note.empty` | 알림이 없을 때 | 알림이 없습니다 | No notifications |
| `note.dismiss` | 알림의 × | 이 알림 지우기 | Dismiss |
| `note.reply` | 알림 제목 | 답 | Reply |
| `usage.title` | 구역 이름 | 사용량 | Usage |
| `usage.fiveHour` | 표의 칸 이름 | 5시간 | 5h |
| `usage.resets` | 표의 칸 이름 | 초기화 | Resets |
| `usage.week` | 표의 칸 이름 | 주간 | Week |
| `usage.reset` | 초기화 시각이 지났을 때 | 초기화됨 | reset |
| `usage.resetsAt` | 값에 마우스를 올렸을 때 | {time}에 초기화 | Resets {time} |
| `usage.readAt` | 읽은 지 10분이 넘은 값이 있을 때. {list}는 `Claude 12분 전` | 마지막으로 읽음: {list} | Last read: {list} |

## 새로 만들기와 작업 루틴

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `new.title` | 화면 제목 | 새로 만들기 | New session |
| `new.connect` | Claude 명령 위 | 터미널에서 실행하면 세션이 목록에 나옵니다 | Run this in a terminal and the session shows up in the list |
| `new.noAsk` | 두 번째 명령 위 | 권한을 묻지 않게 하려면 | To skip permission prompts |
| `new.copy` | 버튼 | 복사 | Copy |
| `new.copied` | 누른 뒤 | 복사됨 | Copied |
| `new.pc` | PC가 둘 이상일 때의 고르는 칸(화면 낭독기) | PC | PC |
| `new.folder` | 폴더 칸(화면 낭독기) | 폴더 | Folder |
| `new.folderHint` | 폴더 칸 | 그 PC의 폴더. 예: C:\work\project | A folder on that PC, e.g. C:\work\project |
| `new.fullAccess` | 폴더 칸 아래 | 전체 권한으로 실행되고 승인을 묻지 않습니다 | Runs with full access: no approval prompts |
| `new.create` | 버튼 | 만들기 | Create |
| `new.creating` | 누른 뒤 | 만드는 중… | Creating… |
| `routines.title` | 화면 제목 | 작업 루틴 | Routines |

## 설정: 일반과 작업 루틴

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `set.title` | 화면 제목 | 설정 | Settings |
| `set.general` | 탭 | 일반 | General |
| `set.routine` | 탭 | 작업 루틴 | Routine |
| `set.language` | 일반 | 언어 | Language |
| `set.languageNote` | 위 줄의 설명 | 메뉴, 버튼, 안내, 알림에 씁니다. 자동이면 화면은 브라우저, 밖으로 보내는 알림은 허브 PC의 언어를 따릅니다 | Used for menus, buttons, messages and notifications. With Auto, the screen follows your browser and outgoing notifications follow the hub PC |
| `set.auto` | 고르는 칸(`한국어`, `English`는 두 언어 모두 그대로) | 자동 | Auto |
| `set.broken` | config.json을 읽지 못할 때. {problem}은 허브의 문장 | {problem}. 파일을 고칠 때까지 아무것도 저장하지 않습니다 | {problem}. Nothing is saved until the file is fixed |
| `set.codexNote` | Codex (GPT) 설명 | Codex 대화를 대시보드에 보입니다 | Shows Codex chats on the dashboard |
| `set.agyNote` | Gemini (agy) 설명 | agy 창을 대시보드에 보입니다 | Shows agy windows on the dashboard |
| `codex.off` | Codex 상태 | 꺼짐 | Off |
| `codex.running` | Codex 상태 | 실행 중 | Running |
| `codex.waiting` | Codex 상태 | Codex를 기다리는 중 | Waiting for Codex |
| `codex.stopping` | Codex 상태 | 멈추는 중… | Stopping… |
| `codex.stopped` | Codex 상태 | 멈췄습니다. 껐다 켜면 다시 시작합니다 | Stopped. Turn it off and on to start it again |
| `codex.external` | Codex 상태 | 허브 밖에서 실행 중(claude-alarm codex start) | Running outside the hub (claude-alarm codex start) |
| `codex.not_found` | Codex 상태 | 이 PC에서 Codex를 찾지 못했습니다 | Codex was not found on this PC |
| `agy.unreadable` | agy 상태 | {file}이 올바른 JSON이 아니라 읽을 수 없습니다. 파일을 먼저 고치세요 | {file} can't be read as JSON. Fix the file first |
| `agy.missing` | agy 상태 | 이 PC에 agy가 설치되어 있지 않습니다 | agy is not installed on this PC |
| `agy.leftover` | 위 문구 뒤 | 남은 설정은 claude-alarm agy uninstall로 지웁니다 | Run claude-alarm agy uninstall to remove what is left |
| `agy.partial` | agy 상태 | 설정이 일부만 되어 있습니다. 켜면 다시 맞춥니다 | Partly set up. Turn it on to repair |
| `agy.restart` | agy 상태 | 바꾼 뒤에는 열려 있는 agy 창을 다시 시작하세요 | Restart open agy windows after changing this |
| `login.in` | 로그인 상태 | 로그인됨 | Signed in |
| `login.out` | 로그인 상태 | 로그인되지 않음. {command}를 실행하세요 | Not signed in. Run {command} |
| `login.unknown` | 로그인 상태 | 로그인 상태를 알 수 없음 | Sign-in status unavailable |
| `routine.use` | 작업 루틴 켜고 끄기 | 작업 루틴 사용 | Use Routine |
| `routine.useNote` | 위 줄의 설명 | 여러 단계로 나눈 일을 Claude, Codex, Gemini에게 맡깁니다 | Hands multi-step work to Claude, Codex and Gemini |
| `routine.ais` | 줄 이름 | 일을 맡길 AI | AIs to use |
| `routine.aisNote` | 위 줄의 설명 | Claude는 늘 쓸 수 있습니다 | Claude is always available |
| `routine.claude.in` | 위 설명 뒤 | Claude 로그인됨 | Claude is signed in |
| `routine.claude.out` | 위 설명 뒤 | Claude에 로그인되지 않음. claude auth login을 실행하세요 | Claude is not signed in. Run claude auth login |
| `routine.claude.missing` | 위 설명 뒤 | 이 PC에서 Claude Code를 찾지 못했습니다 | Claude Code was not found on this PC |
| `routine.claude.unknown` | 위 설명 뒤 | Claude 로그인 상태를 알 수 없음 | Claude sign-in status unavailable |
| `routine.notInstalled` | 위 설명 뒤. {ai}는 GPT, Gemini | {ai}가 설치되어 있지 않습니다 | {ai} is not installed |
| `routine.pause` | 줄 이름(3단계) | 한도 전에 멈추기 | Pause before the limit |
| `routine.pauseNote` | 위 줄의 설명 | 5시간 사용률이 이 값에 이르면 그 AI를 더 부르지 않고 멈춥니다 | A routine stops calling an AI when its 5-hour usage reaches this |
| `routine.repos` | 줄 이름 | 저장소 | Repositories |
| `routine.noRepos` | 저장소가 없을 때 | 저장소가 없습니다. 하나를 추가해야 작업 루틴을 시작할 수 있습니다 | No repositories yet. Add one to start a routine |
| `routine.repoPath` | 경로 칸(화면 낭독기) | 저장소 경로 | Repository path |
| `routine.removeRepo` | 빼기 버튼(화면 낭독기) | {path} 빼기 | Remove {path} |
| `routine.found` | 위쪽 폴더를 적었을 때 | 이 폴더는 저장소가 아니지만 안에 저장소가 {n}개 있습니다 | This folder is not a repository, but it has {n} inside |
| `routine.foundAtLeast` | 위와 같음, 다 찾지 못했을 때 | 이 폴더는 저장소가 아니지만 안에 저장소가 {n}개 넘게 있습니다 | This folder is not a repository, but it has at least {n} inside |
| `routine.added` | 이미 있는 저장소 | 이미 있음 | Added |
| `routine.pickAll` | 고르는 칸 | 모두 고르기 | Select all |
| `routine.addPicked` | 버튼 | 고른 저장소 추가 | Add selected |
| `routine.fullAccess` | 줄 이름 | 구현 허용(전체 권한) | Allow implementation (full access) |
| `routine.fullAccessNote` | 위 줄의 설명 | AI가 묻지 않고 명령을 실행하며, 작업 폴더 밖의 파일도 고칠 수 있습니다 | AIs run commands without asking and can change files outside the worktree |
| `routine.fullAccessAsk` | 켤 때 묻는 창 | 전체 권한으로 구현하도록 허용할까요? | Allow implementation with full access? |

## 설정: Webhook과 Telegram

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `hook.about` | Webhook | 알림을 Slack, Discord 같은 곳의 Webhook 주소로 보냅니다 | Sends notifications to Slack, Discord or any webhook address |
| `hook.empty` | Webhook이 없을 때 | 등록한 Webhook이 없습니다 | No webhooks yet |
| `hook.add` | 버튼 | Webhook 추가 | Add webhook |
| `hook.url` | 주소 칸(화면 낭독기) | Webhook 주소 | Webhook address |
| `hook.unreadable` | 읽지 못할 때 | 저장된 Webhook을 읽지 못했습니다 | The saved webhooks could not be read |
| `tg.step1` | 1단계 제목 | 1. 봇을 만들고 토큰 붙여 넣기 | 1. Create a bot and paste the token |
| `tg.step1Note` | 1단계 설명 | 텔레그램에서 @BotFather를 열고 /newbot을 보내면 토큰을 줍니다 | Open @BotFather on Telegram and send /newbot to get a token |
| `tg.token` | 토큰 칸(화면 낭독기) | 봇 토큰 | Bot token |
| `tg.next` | 버튼 | 다음 | Next |
| `tg.back` | 버튼 | 이전 | Back |
| `tg.step2` | 2단계 제목 | 2. 채팅 ID 찾기 | 2. Find your chat ID |
| `tg.step2Note` | 2단계 설명 | 텔레그램에서 봇에게 아무 말이나 보낸 뒤 찾기를 누르세요 | Send any message to your bot on Telegram, then press Detect |
| `tg.detect` | 버튼 | 찾기 | Detect |
| `tg.detecting` | 누른 뒤 | 찾는 중… | Detecting… |
| `tg.needToken` | 토큰이 없거나 가려져 있을 때 | 전체 봇 토큰을 먼저 넣으세요 | Enter the full bot token first |
| `tg.noMessages` | 받은 메시지가 없을 때 | 받은 메시지가 없습니다. 봇에게 먼저 말을 걸어 주세요 | No messages found. Send your bot a message first |
| `tg.found` | 찾았을 때 | 채팅 {n}개를 찾았습니다. 하나를 고르세요 | Found {n} chat(s). Pick one |
| `tg.manual` | 채팅 ID 칸 | 또는 직접 넣기 | Or enter it yourself |
| `tg.chatId` | 채팅 ID 칸(화면 낭독기), 요약 | 채팅 ID | Chat ID |
| `tg.step3` | 3단계 제목 | 3. 테스트 알림을 보내고 켜기 | 3. Send a test and turn it on |
| `tg.enable` | 고르는 칸 | 텔레그램 알림 켜기 | Turn on Telegram notifications |
| `tg.test` | 버튼 | 테스트 알림 보내기 | Send a test |
| `tg.testSent` | 보낸 뒤 | 테스트 알림을 보냈습니다. 텔레그램에서 확인하세요 | Test sent. Check your Telegram |
| `tg.testFailed` | 허브가 이유 없이 실패했을 때 | 테스트 알림을 보내지 못했습니다 | The test failed |
| `tg.needBoth` | 빈칸이 있을 때 | 봇 토큰과 채팅 ID를 모두 넣으세요 | Enter both the bot token and the chat ID |

## 로그인

`src/dashboard/js/strings.js`

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `auth.title` | 제목 | 허브 토큰을 넣으세요 | Enter the hub token |
| `auth.note` | 설명 | claude-alarm token을 실행하면 토큰을 볼 수 있습니다. claude-alarm hub start가 보여 주는 로그인 링크로 열어도 됩니다 | Run claude-alarm token to see it, or open the login link that claude-alarm hub start prints |
| `auth.token` | 토큰 칸 | 토큰 | Token |
| `auth.submit` | 버튼 | 연결 | Connect |
| `auth.wrong` | 실패했을 때 | 연결하지 못했습니다. 토큰을 확인하세요 | Could not connect. Check the token |

## 허브가 밖으로 보내는 글

`src/shared/hub-text.ts`. 열쇠는 이 표의 이름 그대로 쓴다. 텔레그램의 굵은 글씨와 이모지는 지금 자리에 둔다

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `reply` | 데스크톱·Webhook·텔레그램 제목 `[세션] …` | 답 | Reply |
| `question` | 위와 같음, 텔레그램 질문 제목 | 질문 | Question |
| `questions` | 텔레그램 질문 제목(여러 개) | 질문 {n}개 | Questions ({n}) |
| `more` | 질문이 여러 개일 때 알림 내용의 끝 | (외 {n}개) | (+{n} more) |
| `agyError` | agy 턴이 오류로 끝났을 때의 제목 | agy가 오류로 멈췄습니다 | agy turn ended with an error |
| `workflowDone` | 워크플로 알림 제목 | 워크플로 완료: {name} | Workflow done: {name} |
| `workflowFailed` | 워크플로 알림 제목 | 워크플로 실패: {name} | Workflow failed: {name} |
| `workflowKilled` | 대시보드 알림 제목 | 워크플로 강제 종료: {name} | Workflow killed: {name} |
| `workflowStopped` | 대시보드 알림 제목 | 워크플로 중단: {name} | Workflow stopped: {name} |
| `workflowAgents` | 워크플로 알림 내용 | 에이전트 {n}개 | {n} agents |
| `workflowOut` | 워크플로 알림 내용 | 출력 {n} | {n} out |
| `workflowCut` | 중단된 이유 | 실행 중에 {session} 연결이 끊겼습니다 | {session} disconnected while it ran |
| `seconds` | 걸린 시간 | {n}초 | {n}s |
| `minutes` | 걸린 시간 | {n}분 | {n}m |
| `hours` | 걸린 시간 | {h}시간 {m}분 | {h}h {m}m |
| `permission` | 텔레그램 권한 요청 제목 | 권한 요청 | Permission Request |
| `allow` | 텔레그램 버튼 | 허용 | Allow |
| `deny` | 텔레그램 버튼 | 거절 | Deny |
| `allowed` | 누른 뒤 | 허용함 | Allowed |
| `denied` | 누른 뒤 | 거절함 | Denied |
| `resolved` | 다른 곳에서 답했을 때 | 처리됨 | Resolved |
| `expired` | 만료됐을 때 | 만료됨 | Expired |
| `sentChoice` | Codex 선택지를 누른 뒤 | 보냄: {choice} | Sent: {choice} |
| `cut` | 긴 글의 끝 | …(줄임) | …(truncated) |
| `orReply` | 질문 아래 | 이 메시지에 답장으로 직접 써도 됩니다. | Or reply to this message with your own answer. |
| `replyHere` | 질문 아래 | 이 메시지에 답장으로 답을 써 주세요. | Reply to this message with your answer. |
| `selected` | 고른 뒤 | 고름 | Selected |
| `sending` | 고른 뒤 | 보내는 중… | Sending… |
| `closed` | 질문이 닫혔을 때 | 답 대신 메시지를 보내 닫혔습니다 | Closed: a message was sent instead |
| `dismissed` | 대시보드에서 치웠을 때 | 이미 답한 것으로 표시했습니다 | Marked as already answered |
| `source.dashboard` | 다른 곳에서 답했을 때 | 대시보드 | Dashboard |
| `source.api` | 다른 곳에서 답했을 때 | API | API |
| `notDelivered` | 전달하지 못했을 때 | 전달하지 못했습니다: {reason} | Not delivered: {reason} |
| `notDeliveredShort` | 버튼를 누른 뒤의 짧은 안내 | 전달하지 못했습니다 | Not delivered |
| `photoNotDelivered` | 사진 | 사진을 전달하지 못했습니다: {reason} | Photo not delivered: {reason} |
| `photoNotDeliveredShort` | 버튼를 누른 뒤의 짧은 안내 | 사진을 전달하지 못했습니다 | Photo not delivered |
| `gone` | 이유 | 세션 연결이 끊겼습니다 | the session is no longer connected |
| `agyNoMessages` | 이유 | agy 세션에는 아직 메시지를 보낼 수 없습니다. agy 터미널에서 답하세요 | agy sessions can't take messages yet. Answer in the agy terminal |
| `tooLarge` | 이유 | 10MB보다 큽니다 | it is larger than 10 MB |
| `noFile` | 이유 | 텔레그램이 파일을 주지 않았습니다 | Telegram did not return the file |
| `downloadFailed` | 이유 | 내려받지 못했습니다 | the download failed |
| `noSessions` | 세션이 없을 때 | 연결된 세션이 없습니다. | No active sessions connected. |
| `pickSession` | 세션이 여럿일 때 | 세션이 여러 개입니다. 하나를 고르세요: | Multiple sessions active. Select one: |
| `badNumber` | 없는 번호를 골랐을 때 | 없는 번호입니다. | Invalid session number. |
| `noSession` | 고른 세션이 사라졌을 때 | 세션을 찾지 못했습니다 | Session not found |
| `sentTo` | 보낸 뒤 | {session}에 보냈습니다 | Sent to {session} |
| `test` | 설정의 테스트 알림 | Claude Alarm 테스트 알림입니다. 잘 연결되었습니다. | Claude Alarm test message! Connection successful. |
