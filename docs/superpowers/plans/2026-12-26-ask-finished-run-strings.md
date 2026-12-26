# 세션 화면 4번 배포의 문구 표

[구현 계획](2026-12-26-ask-finished-run.md)의 부록이다. 끝난 실행에 물어보기에서 새로 나오는 글만 적었다. 이미 있는 글(크게 보기, 보고 읽기, 카드 닫기, 작업 폴더 정리 등)은 [1번](2026-12-23-session-screen-shell-strings.md), [2번](2026-12-24-routine-session-strings.md), [3번](2026-12-25-routine-editor-strings.md) 배포의 표에 있다.

- **고치는 방법**: 이 표의 문구를 바꾸면 된다. 배포하기 전까지 언제든 바꿀 수 있고, 배포 직전에 표와 코드를 다시 맞춘다
- `{…}`는 화면에서 값으로 바뀌는 자리다. 두 언어에 같은 것이 있어야 한다. 영어의 `{n:document/documents}`는 `{n}`이 1이면 앞, 아니면 뒤의 말이 된다
- 표에 없는 것: 질문과 답, 모델의 이름, 허브가 보낸 이유(한국어 그대로)

모두 `src/dashboard/js/strings.js`에 들어간다.

## 질문 칸

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `ask.field` | 입력칸(화면 낭독기) | 이 실행에 대한 질문 | Question about this run |
| `ask.placeholder` | 빈 입력칸 | 이 실행에 대해 물어보세요 (줄 바꿈은 Shift+Enter) | Ask about this run (Shift+Enter for a new line) |
| `ask.model` | 모델 고르는 칸(화면 낭독기) | 답할 모델 | Model that answers |
| `ask.submit` | 단추 | 물어보기 | Ask |
| `ask.stop` | 답하는 동안의 단추 | 멈추기 | Stop |
| `ask.again` | 답을 받지 못했을 때의 단추 | 다시 물어보기 | Ask again |
| `ask.note` | 모델 옆 안내 | 읽기만 하고 코드는 고치지 않습니다 | It only reads and changes no code |
| `ask.noteCodex` | Codex를 골랐을 때 | Codex는 코드를 읽지 못해, 허브가 준 기록만 보고 답합니다 | Codex cannot read the code. It answers from the record the hub gives it |
| `ask.over` | 고른 모델이 한도에 걸렸을 때 | {reason}. 다른 모델을 고르세요 | {reason}. Pick another model |
| `ask.noModel` | 고를 모델이 없을 때 | 답할 수 있는 모델이 없습니다 | There is no model that can answer |
| `ask.answering` | 답하는 동안. 뒤에 지난 시간이 붙는다 | {who} 모델이 답하는 중 | {who} is answering |

## 대화와 읽기 창

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `ask.answer` | 답 위의 이름, 읽기 창의 제목 | 질문의 답 | Answer |
| `ask.read.worktree` | 답 위의 한 줄 | 작업 폴더의 코드를 읽음 | read the code in the worktree |
| `ask.read.repo` | 〃 | 저장소의 지금 코드를 읽음 | read the present code of the repository |
| `ask.read.ai` | 〃 | 코드는 읽지 않고 기록만 봄 | saw only the record, not the code |
| `ask.read.gone` | 〃 | 저장소를 읽을 수 없어 기록만 봄 | saw only the record, as the repository could not be read |
| `ask.changes.lost` | 〃 뒤에 이어서 | 코드 변경은 되살리지 못함 | the changes could not be recovered |
| `ask.changes.cut` | 〃 | 코드 변경은 앞부분만 봄 | saw only the first part of the changes |
| `ask.docs` | 〃 | 문서 {n}개는 읽지 못함 | {n} {n:document/documents} could not be read |
| `ask.failed` | 답하지 못한 질문 아래 | 답하지 못했습니다: {reason} | No answer: {reason} |
| `ask.stopped` | 멈춘 질문 아래 | 내가 멈춤 | You stopped it |

## 알림과 실행 상세

| 열쇠 | 자리 | 한국어 | English |
|---|---|---|---|
| `note.answered` | 알림 제목 | 질문의 답 도착 | Your question was answered |
| `note.askFailed` | 알림 제목 | 질문에 답하지 못함 | Your question got no answer |
| `block.asking` | 정리할 수 없는 이유 | 질문에 답하는 중 | a question is being answered |
| `block.question` | 해제할 호출의 이름 | 끝난 뒤의 질문 {n} | question {n} after the end |
