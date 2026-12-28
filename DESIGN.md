---
version: 1.1
name: claude-alarm
description: 여러 AI 세션을 한 화면에서 지켜보고 답하는 대시보드의 디자인. 선과 여백으로 나눈 촘촘한 관제 화면이고, 색은 상태를 알릴 때만 쓴다. 노란색은 나를 기다리는 것과 연결된 로고에만 쓴다.

# 밝은 테마의 값이다. 어두운 테마는 colors-dark에 있고, 처음에는 어두운 테마로 열린다.
colors:
  ground: "#eceded"
  surface: "#f8f8f8"
  raised: "#e2e3e3"
  active: "#dcdede"
  border: "#c9cbcc"
  rule: "#d9dadb"
  control: "#a9adaf"
  text: "#111213"
  muted: "#565a5e"
  primary: "#111213"
  primary-ink: "#fff"
  focus: "#1f66b8"
  link: "#1b5ca8"
  wait: "#f1b63a"
  wait-ink: "#1d1400"
  wait-sub: "#4a3500"
  run: "#1f66b8"
  run-ink: "#fff"
  done: "#a7adb2"
  done-ink: "#14171a"
  todo: "#dfe0e1"
  todo-ink: "#565a5e"
  fail: "#c62828"
  fail-ink: "#fff"
  bad-text: "#b3211f"
  note: "#7a4b00"
  me: "#e2e6ea"
  code: "#e4e5e6"
  scrim: "rgb(15 18 19 / .45)"

colors-dark:
  ground: "#232327"
  surface: "#1c1c1f"
  raised: "#2b2b30"
  active: "#33333a"
  border: "#3f3f46"
  rule: "#323237"
  control: "#62626b"
  text: "#f4f4f5"
  muted: "#a9abb2"
  primary: "#f4f4f5"
  primary-ink: "#111"
  focus: "#6aa5e8"
  link: "#7fb3ee"
  wait: "#e3ab35"
  wait-ink: "#1a1200"
  wait-sub: "#3d2c00"
  run: "#5a97df"
  run-ink: "#04111f"
  done: "#595a62"
  done-ink: "#eeeef0"
  todo: "#2f2f34"
  todo-ink: "#a9abb2"
  fail: "#e5484d"
  fail-ink: "#1a0000"
  bad-text: "#ff8f8f"
  note: "#e9bd63"
  me: "#2a333d"
  code: "#2f2f35"
  scrim: "rgb(0 0 0 / .62)"

typography:
  page-title:
    fontFamily: Public Sans, Pretendard
    fontSize: 20px
    fontWeight: 680
    lineHeight: 1.5
    letterSpacing: -0.015em
  title:
    fontFamily: Public Sans, Pretendard
    fontSize: 16px
    fontWeight: 650
    lineHeight: 1.35
    letterSpacing: -0.012em
  body:
    fontFamily: Public Sans, Pretendard
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
  reading:
    description: AI의 답처럼 길게 읽는 글
    fontFamily: Public Sans, Pretendard
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.66
  small:
    description: 묶음 이름, 줄의 둘째 줄, 상태
    fontFamily: Public Sans, Pretendard
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
  section:
    description: 오른쪽 칸의 구역 이름
    fontFamily: Public Sans, Pretendard
    fontSize: 14px
    fontWeight: 650
    lineHeight: 1.5
  number:
    description: 숫자와 시각
    fontFamily: JetBrains Mono
    fontSize: 12px
    letterSpacing: -0.02em

rounded:
  card: 0px
  control: 3px
  segment: 0px

spacing:
  gutter: 20px
  gutter-phone: 16px
  row: 7px 16px
  side: 272px
  rail: 304px
  line: 854px

components:
  row:
    padding: "{spacing.row}"
    divider: "1px solid {colors.rule}"
    hover: "{colors.raised}"
    selected-background: "{colors.active}"
    selected-line: "오른쪽 끝 2px {colors.focus}"
    note: "{colors.note}, 600"
    unread: "1px solid {colors.control}, {rounded.control}, 0 4px, 숫자 600"
    drop-line: "놓을 자리에 2px {colors.focus}"
  row-waiting:
    description: "기다리는 이유에만 노란 바탕을 깐다. 줄 전체는 칠하지 않는다."
    backgroundColor: "{colors.wait}"
    textColor: "{colors.wait-ink}"
    fontWeight: 650
    padding: "0 6px"
  button:
    backgroundColor: transparent
    border: "1px solid {colors.control}"
    textColor: "{colors.text}"
    fontWeight: 500
    rounded: "{rounded.control}"
    height: 30px
    padding: "0 12px"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-ink}"
    fontWeight: 600
  button-icon:
    size: 32px
  tabs:
    divider: "1px solid {colors.border}"
    gap: 20px
    padding: "6px 0 8px"
    textColor: "{colors.muted}"
    selected: "{colors.text}, 600, 밑줄 2px {colors.text}"
  switch:
    size: "40px 22px"
    off: "{colors.todo}, 손잡이 {colors.muted}"
    on: "{colors.primary}, 손잡이 {colors.primary-ink}"
  setting:
    description: "설정의 한 줄. 왼쪽에 이름과 설명, 오른쪽에 스위치나 입력칸"
    divider: "1px solid {colors.rule}"
    padding: "14px 0"
    gap: "2px 20px"
    name: "600"
    note: "{colors.muted}"
    error: "{colors.bad-text}, 줄 아래 전체 폭"
    sub-row: "왼쪽 20px 들여 씀, 720px 이하에서는 들이지 않음"
  field:
    backgroundColor: "{colors.surface}"
    border: "1px solid {colors.control}"
    rounded: "{rounded.control}"
    padding: "9px 12px"
  message:
    columns: "시각 46px, 내용. 720px 이하에서는 시각이 위로 올라간다"
    gap: 18px
    mine: "{colors.me}, {rounded.card}, 9px 13px, 오른쪽 정렬, 최대 82%이고 700px을 넘지 않는다"
    reply: "바탕 없음, 이름 600과 종류 {colors.muted}, 6px 아래 {typography.reading}"
  floating:
    description: "언급 목록과 맨 아래로 버튼처럼 다른 내용 위에 뜬 것"
    backgroundColor: "{colors.surface}"
    border: "1px solid {colors.control}"
    shadow: "0 6px 20px rgb(0 0 0 / .22), 작은 버튼은 0 2px 8px rgb(0 0 0 / .18)"
  dock:
    divider: "1px solid {colors.border}"
    padding: "14px {spacing.gutter} 16px"
    maxHeight: "화면 높이의 절반"
  dock-waiting:
    backgroundColor: "{colors.wait}"
    textColor: "{colors.wait-ink}"
    fontWeight: 650
    padding: "6px {spacing.gutter}"
  ask-card:
    description: "답하는 자리에 쌓이는 권한 요청과 질문. 상자를 두르지 않고 선으로 나눈다"
    divider: "1px solid {colors.rule}"
    padding: "14px {spacing.gutter} 0"
    code: "{colors.code}, {rounded.control}, 10px 12px, 13px JetBrains Mono, 합자 없음"
    buttons: "허용과 거절은 최소 폭 116px, 이미 답함은 테두리 없이 오른쪽 끝"
  command:
    description: "새로 만들기의 연결 명령. 긴 명령은 줄을 바꿔 모두 보이고 복사 버튼은 오른쪽 끝에 둔다"
    backgroundColor: "{colors.code}"
    border: "1px solid {colors.border}"
    padding: 9px 12px
    typography: "13px JetBrains Mono, 버튼은 글자 버튼"
  choice:
    description: "질문의 선택지. 한 테두리 안에 이어진 줄"
    border: "1px solid {colors.control}"
    rounded: "{rounded.control}"
    divider: "1px solid {colors.rule}"
    padding: 8px 12px
    hover: "{colors.raised}"
    selected-background: "{colors.active}"
    selected-line: "오른쪽 끝 2px {colors.focus}"
  rail:
    description: "컨텍스트, 워크플로, 알림을 26px씩 띄워 쌓고 이 셋만 스크롤한다. 사용량은 맨 위에 고정한다"
    padding: "14px 20px"
    item: "8px 0, 1px solid {colors.rule}로 나눔"
  bar:
    description: "컨텍스트와 워크플로의 진행 막대"
    height: 6px
    backgroundColor: "{colors.todo}"
    fill: "{colors.run}, 자동 압축이 가까우면 {colors.note}"
  usage:
    head: "{typography.small}, {colors.muted}"
    row: "2px 0, 숫자는 오른쪽 정렬"
    hot: "90% 이상이면 {colors.bad-text}, 650. 작업 루틴이 보이는 대시보드의 5시간 값은 그 AI의 멈춤 기준부터"
  strip:
    description: "단계 띠. 큰 단계 안은 1px, 큰 단계 사이는 10px 띄운다"
    height: "26px, 목록에서는 5px"
    implement: "목록에서 구현 칸은 다른 칸의 5배 폭. 지금 단계이고 작업이 둘 이상이면 끝난 작업만큼 {colors.run}이나 {colors.wait}으로 채우고 나머지는 같은 색의 28%"
    rounded: "{rounded.segment}"
    label: "큰 단계 이름은 위에 {typography.small}, {colors.muted}"
    done: "{colors.done}, {colors.done-ink}"
    running: "{colors.run}, {colors.run-ink}, 600"
    waiting: "{colors.wait}, {colors.wait-ink}, 650"
    failed: "{colors.fail}, {colors.fail-ink}"
    todo: "{colors.todo}, {colors.todo-ink}"
    skipped: "{colors.todo} 바탕에 {colors.note}"
  edit-step:
    description: "작업 루틴 화면의 단계. 단계 사이는 1px, 큰 단계마다 한 줄이고 줄 사이는 14px"
    size: "최소 폭 128px, 안쪽 여백 9px 12px 10px"
    rounded: "{rounded.segment}"
    default: "{colors.done}, {colors.done-ink}"
    review: "{colors.todo}와 {colors.done}의 빗금, {colors.text}"
    approve: "{colors.text}, {colors.surface}"
    selected: "2px {colors.focus} 테두리, 2px 띄움"
    drop-line: "놓을 자리의 앞에 4px {colors.focus}"
  tag:
    description: "작업 표와 지난 실행의 상태. 색은 단계 띠와 같다"
    rounded: "{rounded.control}"
    padding: "0 7px, 줄 높이 20px"
  reader:
    description: "화면 위에 뜨는 읽기 창. 720px 이하에서는 화면 전체"
    size: "최대 1240px, 화면 가장자리에서 28px"
    backgroundColor: "{colors.surface}"
    border: "1px solid {colors.control}"
    shadow: "0 18px 48px rgb(0 0 0 / .24)"
    backdrop: "{colors.scrim}"
    toc: 236px
    text: "16px, 최대 폭 760px"
---

# claude-alarm 디자인

대시보드의 색, 글꼴, 간격, 부품의 모양을 정한 문서다. 값은 `src/dashboard/css/tokens.css`에 있고 여기 적은 이름 앞에 `--`를 붙이면 변수 이름이다. 값을 바꿀 때는 두 곳을 함께 고친다.

여러 세션 가운데 지금 나를 기다리는 것이 무엇인지 한눈에 찾는 화면이다. 그래서 평소에는 색이 거의 없고, 답해야 할 것이 생기면 노란색이 나타난다.

## 색

| 이름 | 밝은 테마 | 어두운 테마 | 뜻 |
|---|---|---|---|
| `ground` | `#eceded` | `#232327` | 목록 칸과 로그인 화면의 바탕 |
| `surface` | `#f8f8f8` | `#1c1c1f` | 대화, 화면, 오른쪽 칸, 입력칸의 바탕 |
| `raised` | `#e2e3e3` | `#2b2b30` | 마우스를 올린 줄과 버튼 |
| `active` | `#dcdede` | `#33333a` | 고른 줄, 지금 열려 있는 화면의 버튼 |
| `border` | `#c9cbcc` | `#3f3f46` | 구역 사이의 선 |
| `rule` | `#d9dadb` | `#323237` | 줄 사이의 옅은 선 |
| `control` | `#a9adaf` | `#62626b` | 버튼과 입력칸의 테두리 |
| `text` | `#111213` | `#f4f4f5` | 본문 |
| `muted` | `#565a5e` | `#a9abb2` | 설명, 시각, 묶음 이름, 입력칸의 안내 글 |
| `primary` | `#111213` | `#f4f4f5` | 화면의 주 버튼, 켜진 스위치 |
| `primary-ink` | `#fff` | `#111` | 주 버튼의 글 |
| `focus` | `#1f66b8` | `#6aa5e8` | 초점 테두리, 고른 줄의 선, 열려 있는 화면의 밑줄 |
| `link` | `#1b5ca8` | `#7fb3ee` | 글 안의 링크 |
| `wait` | `#f1b63a` | `#e3ab35` | 나를 기다리는 것, 연결된 로고 |
| `wait-ink` | `#1d1400` | `#1a1200` | 노란 바탕의 글 |
| `wait-sub` | `#4a3500` | `#3d2c00` | 노란 바탕의 덜 중요한 글 |
| `run` | `#1f66b8` | `#5a97df` | 진행 중 |
| `run-ink` | `#fff` | `#04111f` | 진행 중 바탕의 글 |
| `done` | `#a7adb2` | `#595a62` | 끝난 단계와 작업, 지난 실행의 결과 |
| `done-ink` | `#14171a` | `#eeeef0` | 끝난 단계의 글 |
| `todo` | `#dfe0e1` | `#2f2f34` | 아직 시작하지 않았거나 건너뛴 단계와 작업, 꺼진 스위치, 진행 막대의 빈 자리 |
| `todo-ink` | `#565a5e` | `#a9abb2` | 시작하지 않은 단계의 글 |
| `fail` | `#c62828` | `#e5484d` | 실패로 끝난 단계와 작업의 바탕. 나를 기다리는 실패는 `wait` |
| `fail-ink` | `#fff` | `#1a0000` | 실패한 단계의 글 |
| `bad-text` | `#b3211f` | `#ff8f8f` | 오류, 거절, 연결 끊김, 한도를 넘은 값 |
| `note` | `#7a4b00` | `#e9bd63` | 경고와 권장(한도가 가까움, /compact 권장), 저장 안 됨, 건너뛴 검토, 되돌아온 단계, 시작할 수 없는 이유 |
| `me` | `#e2e6ea` | `#2a333d` | 내가 쓴 메시지의 바탕 |
| `code` | `#e4e5e6` | `#2f2f35` | 코드의 바탕 |
| `scrim` | `rgb(15 18 19 / .45)` | `rgb(0 0 0 / .62)` | 읽기 창 뒤를 덮는 색. 다른 곳에는 쓰지 않는다 |

상태마다 쓰는 색은 하나다.

| 상태 | 색 |
|---|---|
| 나를 기다림(권한 요청, 질문, 승인) | `wait` |
| 허브에 연결됨 | 로고만 `wait` |
| 진행 중, 지휘자가 보는 중 | `run` |
| 실패, 거절, 연결 끊김 | `fail`, `bad-text` |
| 경고와 권장, 건너뜀, 저장 안 됨 | `note` |
| 끝난 실행 | 색 없이 흐린 글 |
| 읽지 않은 답 | 색 없이 숫자 |

## 글꼴과 크기

영문과 숫자는 Public Sans, 한글은 Pretendard, 숫자·시각·코드는 JetBrains Mono로 쓴다. 글꼴 파일은 패키지에 들어 있고 외부에서 받지 않는다. Pretendard는 보통과 굵게 두 파일뿐이라 한글은 굵기 600부터 굵게 나온다.

| 쓰는 곳 | 변수 | 크기 | 굵기 | 줄 높이 |
|---|---|---|---|---|
| 새로 만들기·작업 루틴·설정의 제목 | | 20px | 680 | 1.5 |
| 고치는 루틴의 이름 | | 16px | 650 | 1.5 |
| 대화의 제목 | `fs-title` | 16px | 650 | 1.35 |
| 오른쪽 칸의 구역 이름 | | 14px | 650 | 1.5 |
| 본문, 버튼, 줄의 이름 | `fs` | 13px | 400, 버튼 500, 이름 550 | 1.5 |
| AI의 답 | `fs-read`, `lh-read` | 14px, 읽기 창에서 16px | 400 | 1.66 |
| 묶음 이름, 줄의 둘째 줄 | `fs-s` | 12px | 400 | 1.5 |
| 숫자와 시각 | `mono` | 12px | 400 | 1.5 |

## 배치와 간격

| 폭 | 배치 |
|---|---|
| 1180px 초과 | 목록 272px, 가운데, 오른쪽 칸 304px |
| 721~1180px | 목록 264px과 가운데. 오른쪽 칸은 버튼을 누르면 320px 폭으로 위에 열리고 ×로 닫는다. 사용량은 목록 아래로 옮긴다 |
| 720px 이하 | 목록과 가운데가 번갈아 나온다. 오른쪽 칸은 화면 전체를 덮는다. 누르는 것은 높이 44px 이상이다 |

| 간격 | 변수 | 값 |
|---|---|---|
| 가운데와 답하는 자리의 좌우 여백 | `gut` | 20px, 720px 이하에서 16px |
| 목록 줄의 안쪽 여백 | `row-pad` | 7px 16px |
| AI의 답에서 글줄의 최대 폭 | `line` | 854px. 표와 코드는 가운데의 폭을 모두 쓴다 |
| 가운데 내용의 최대 폭 | | 대화는 제한 없음(오른쪽 끝을 입력칸과 맞춘다), 작업 루틴은 제한 없음, 새로 만들기 940px, 설정 760px |
| 모서리 | `r-card`, `r-ctl`, `r-seg` | 상자 0px, 버튼과 입력칸 3px, 단계 띠 0px |

구역은 1px 선과 여백으로 나눈다. 그림자는 화면 위에 뜬 것(읽기 창, 고르는 목록, 맨 아래로 버튼)에만 쓴다.

## 부품

| 부품 | 모양 |
|---|---|
| 로고 | 전등 모양. 연결되면 `wait`로 채우고, 끊기면 테두리만 남긴 채 이름 아래에 "연결 끊김"을 적는다. 깜빡이지 않는다 |
| 목록 줄 | 위에 1px `rule` 선. 이름 550, 오른쪽에 상태나 시각, 둘째 줄은 `muted` 12px. 마우스를 올리면 `raised`, 고르면 `active` 바탕과 오른쪽 끝 2px `focus` 선. 새로 만들기·작업 루틴·설정이 열려 있으면 그 버튼에만 고른 표시를 한다 |
| 줄의 둘째 줄 | 종류, 폴더, 토큰 수, 워크플로 수, 안내를 ` · `로 잇는다. 안내만 `note` 600이다. 자리가 모자라면 폴더부터 줄이고 안내는 줄이지 않는다 |
| 기다리는 줄 | 이유 글에만 `wait` 바탕, 좌우 6px. 줄의 바탕은 그대로. 오른쪽 위에는 상태 대신 기다린 시간을 적는다 |
| 읽지 않은 수 | 상태 앞에 1px `control` 테두리를 두른 숫자. 바탕색은 없다 |
| 기다림 묶음 | 작업 루틴을 켠 대시보드의 목록 맨 위. 묶음 이름과 수를 적고 오래 기다린 것부터 놓는다. 줄의 모양은 같고 손잡이만 없다. 기다리는 것이 없으면 묶음도 없다. 끄면 기다리는 세션은 제자리에 있다 |
| 실행의 줄 | 요청의 첫 줄 550, 오른쪽에 기다린 시간, 또는 구현 중이면 끝난 작업 수, 그 밖에는 몇 번째 단계인지(기다리는 줄은 이 값을 이유와 같은 줄의 오른쪽에 적는다). 작업이 하나이거나 수를 모르는 구현은 단계 순서를 적는다. 그 아래에 기다리는 이유나 하는 일(작업 수를 적었으면 뒤에 몇 번째 단계인지를 붙이고, 자리가 모자라면 하는 일부터 줄인다), 높이 5px의 단계 띠(구현 칸은 5배 폭이며 끝난 작업만큼 채우고 나머지는 같은 색의 28%), `muted` 12px로 루틴과 저장소. 끝난 실행은 이름을 `muted` 450으로 적고 띠 없이 결과와 걸린 시간만 남긴다. 읽지 않은 질문의 답이 있으면 결과 앞에 그 수를 적는다. 닫지 못하면 이유를 줄 아래에 `bad-text`로 적는다 |
| 지난 실행 버튼 | 목록 아래에 1px `rule` 선을 긋고 이름과 수를 양쪽 끝에 놓는다 |
| 줄의 손잡이와 닫기 | 손잡이는 왼쪽 여백 16px 안의 점 여섯 개, 닫기는 둘째 줄 오른쪽 끝의 ×. 마우스를 올리면 나오고 닫기는 초점이 가도 나온다. 터치 화면과 720px 이하에서는 늘 보인다. 닫기를 한 번 누르면 `bad-text` 600으로 되묻는다 |
| 줄의 이름 고치기 | 이름 자리에 1px `control` 테두리의 입력칸. 쓸 수 없는 이름이면 테두리와 바로 아래 이유가 `bad-text` |
| 줄 옮기기 | 끄는 줄은 흐리게(40%), 놓을 자리는 줄 사이의 2px `focus` 선 |
| 대화 위쪽 | 이름, 그 아래 `muted`로 종류, 전체 경로, 연결한 시각. 이름을 두 번 누르면 그 자리에서 고치고, 쓸 수 없는 이름은 줄의 이름과 같은 방법으로 알린다 |
| 대화 | 왼쪽에 시각, 오른쪽에 내용. 내 글은 `me` 바탕에 적은 그대로, AI의 답은 바탕 없이 마크다운으로 보인다. 넓은 표와 코드는 그 안에서만 옆으로 스크롤한다 |
| 단계 띠 | 단계를 틈 없이 이은 줄. 큰 단계의 이름은 위에 `muted` 12px, 큰 단계 사이는 10px 띄운다. 끝난 단계 `done`, 지금 단계 `run`이나 `wait`, 남은 단계 `todo`, 건너뛴 단계는 `todo` 바탕에 `note` 글. 누르면 그 단계의 상세가 열리고, 상세에서는 고른 단계의 아래에 3px `text` 선을 긋는다. 720px 이하에서는 지금 단계만 이름을 적고 나머지는 얇은 띠로 줄인다 |
| 실행의 대화 | 요청과 내가 쓴 글은 `me` 바탕, AI의 답은 단계 이름 600과 실제로 답한 모델 아래에 마크다운으로 보인다. 끝난 단계와 내린 결정은 한 줄씩 6px 간격으로 잇는다. 반려는 `bad-text`, 건너뜀은 `note`. 지난 답은 260px까지만 보이고 끝을 흐린다. 끝난 뒤의 질문도 `me` 바탕이고, 그 답은 "질문의 답" 600과 모델, 읽은 것을 적은 `muted` 한 줄, 마크다운 순이다. 마지막 답만 다 펴고, 답하지 못한 이유는 `bad-text`, 내가 멈춘 것은 `muted` 한 줄로 적는다. 날이 바뀐 줄에는 시각 위에 날짜를 적는다 |
| AI 작업의 결과 | 실행의 대화에 단계 이름, 모델, AI의 요약을 답처럼 적고, 그 아래에 최신 main, 테스트, 문서를 카드와 같은 줄로 맞춘다. 푸시하는 단계에는 "허브가 확인한 푸시 결과" 600과 저장소, 반영 대상, 커밋의 표를 붙인다. 올라감은 `done`, 올라가지 않음은 `fail`, 나머지는 `todo` 이름표이고, AI의 보고와 다르면 표 아래에 `bad-text`로 적는다. 열 수 있는 문서는 글자 버튼, 나머지는 제목과 경로 |
| 작업 표와 바퀴 표 | 1px `rule` 선으로 나눈 표. 상태는 모서리 3px의 이름표이고 색은 단계 띠와 같다. 720px 이하에서는 작업과 상태만 남긴다 |
| 답을 기다리는 표시 | 답이 나올 자리에 `muted` 점 세 개. 차례로 진해지고, 움직임을 줄이도록 설정한 기기에서는 멈춰 있다 |
| 명령 버튼 | 대화 위쪽의 보통 버튼. Advisor가 권하면 테두리와 글이 `note` 600, 한 번 누르고 확인을 기다리면 `bad-text` 600 |
| 맨 아래로 버튼 | 맨 아래에서 100px 넘게 올라가 있을 때 대화의 오른쪽 아래에 뜨는 아이콘 버튼 |
| 언급 목록 | 입력칸 위에 뜬 목록. 이름과 `muted` 폴더를 양쪽 끝에 놓고, 고른 줄은 `active` 바탕 |
| 붙인 이미지 | 입력칸 위에 높이 60px까지의 작은 그림, 이름, × |
| 이미지를 놓을 자리 | 가운데 칸 전체를 옅게 덮고 2px `focus` 점선을 두른다 |
| 입력칸의 오류 | 입력칸 바로 아래 `bad-text` |
| 버튼 | 높이 30px, 1px `control` 테두리, 바탕 없음. 마우스를 올리면 `raised` |
| 주 버튼 | `primary` 바탕에 `primary-ink` 글, 굵기 600. 한 화면이나 한 자리에 하나 |
| 거절·삭제 버튼 | 보통 버튼에 글만 `bad-text` |
| 글자 버튼 | 550, 옅은 밑줄. 마우스를 올리면 밑줄이 진해진다 |
| 아이콘 버튼 | 32px, 테두리 없음, 선 아이콘 16px. 이름을 `title`과 `aria-label`로 붙인다. 쓸 수 없는 버튼은 모두 45%로 흐리게 한다 |
| 탭 | 아래 1px `border` 선 위에 글자만. 고른 탭은 굵기 600과 2px `text` 밑줄 |
| 스위치 | 40×22px. 꺼지면 `todo` 바탕에 `muted` 손잡이, 켜지면 `primary` 바탕에 `primary-ink` 손잡이. 720px 이하에서는 모양은 그대로 두고 누르는 자리만 높이 44px로 늘린다 |
| 설정의 탭 | 제목 아래에 일반, 작업 루틴, Webhook, Telegram. 처음에는 일반이 열리고 그 뒤에는 마지막에 본 탭이 열린다. 방향키로 옮긴다. `config.json`을 읽지 못한다는 안내는 앞 두 탭의 맨 위에 `bad-text`로 적는다 |
| 설정의 줄 | 이름 600과 `muted` 설명이 왼쪽, 스위치·고르는 칸·입력칸이 오른쪽. 줄 사이는 1px `rule` 선. 허브의 상태는 설명 뒤에 ` · `로 잇는다. 오류는 그 줄 아래에 `bad-text`로 적는다. 작업 루틴에 딸린 줄은 20px 들여 쓰고, 꺼져 있으면 보이지 않는다. 입력칸이 설명 옆에 들어가지 않으면 설명 아래로 내려간다 |
| 요청 중인 설정 | 누른 줄만 45%로 흐리게 잠그고 누른 값을 그대로 보인다. 끝나면 초점을 돌려준다. 그사이 다른 곳으로 간 초점은 옮기지 않는다 |
| 저장소 고르기 | 경로 칸 아래에 1px `rule` 선으로 나눈 고르는 칸의 목록. 이미 있는 저장소는 잠그고 오른쪽 끝에 `muted`로 적는다. 아래 줄의 왼쪽은 모두 고르기, 오른쪽은 취소와 주 버튼 |
| 설정의 버튼 줄 | 이전이나 추가는 왼쪽 끝, 취소와 주 버튼(저장, 다음)은 오른쪽 끝. 결과는 그 아래에 적고 실패하면 `bad-text` |
| Telegram 단계 | 한 번에 한 단계만 보인다. 찾은 채팅은 질문의 선택지와 같은 모양이다. 토큰은 앞 8글자까지만 요약에 적는다 |
| 경로와 주소의 입력칸 | 13px 고정폭, 합자 없음, 위아래 여백 5px. 비워 둔 채 넘어가려 하면 테두리가 `bad-text` |
| 입력칸 | 1px `control` 테두리, `surface` 바탕, 안쪽 여백 9px 12px |
| 답하는 자리 | 가운데 아래에 고정하고 위에 1px `border` 선을 긋는다. 상자로 띄우지 않는다. 기다리는 것이 있으면 맨 위에 `wait` 띠를 깔고 왼쪽에 무엇을 묻는지, 오른쪽에 기다린 시간을 적는다. 버튼과 입력칸은 그 아래 놓는다. 화면 높이의 절반을 넘지 않고, 넘치면 띠와 입력칸 사이만 스크롤한다 |
| 실행의 답하는 자리 | 세션의 답하는 자리와 같은 자리, 같은 띠. 카드는 이름(`muted` 12px)과 내용, 오른쪽 끝의 읽기 버튼을 줄로 맞춘다. 주 버튼은 카드마다 하나이고 중단은 `bad-text`. 쓸 수 없는 버튼은 흐리게 하고 이유를 그 위에 적는다. 멈춘 작업이 여럿이면 계획의 순서로 쌓는다. 기다리는 것이 없으면 `run` 점과 하는 일만 남긴다. 끝나면 결과와 글자 버튼을 한 줄로 적고 1px `rule` 선 아래에 질문 칸을 둔다. 질문 칸은 입력칸, 그 아래 한 줄에 답할 모델, `muted` 안내, 주 버튼(물어보기)이다. 답하는 동안에는 결과 위에 `run` 점과 답하는 모델, 지난 시간을 적고 주 버튼을 보통 버튼(멈추기)으로 바꾼다. 답을 받지 못했으면 그 앞에 다시 물어보기를 보통 버튼으로 둔다. 720px 이하에서는 안내가 모델과 버튼 아래로 간다. 질문은 나를 기다리는 것이 아니므로 `wait`를 쓰지 않는다. 키 하나로 답하는 단축키는 없다. 취소·중단·정리는 누른 자리에서 한 번 더 묻고, 답을 보내면 허브의 답이 올 때까지 모두 잠근다. 거절된 이유는 띠 위에 `bad-text`로 적고 쓰던 글은 남긴다 |
| 반영 승인 | 뒤에 푸시가 이어지는 승인 카드. 띠에는 "반영할까요?"라고 적는다. 검토 이력 아래에 최신 main, 테스트, 푸시할 커밋, 그 뒤 바뀐 main을 줄로 잇는다. 원격을 읽는 동안에도 나머지 줄은 먼저 보이고 승인만 잠근다. 테스트는 실패(`bad-text`), 통과, 확인 못 함(`note`) 순이고, 실행하지 못한 테스트는 확인 못 함에 넣는다. 충돌을 푼 저장소, 시작 전 커밋, 새로 올라온 커밋은 `note`. 커밋 목록은 줄 오른쪽 끝의 보기를 누르면 그 자리에 펴진다. 작업 폴더에 커밋하지 않은 것이 남았으면 승인을 잠그고, 푸시할 커밋 위에 폴더와 파일, 빠져나갈 방법(`note`)을 적는다. 허브가 거둔 승인이면 이유를 최신 main 위에 `note`로 적는다. 읽기 창에서는 승인하지 않고 고칠 점만 쓴다 |
| AI 작업의 정지 | AI가 멈추고 물으면 이유를 카드에 적고, 답은 대화의 입력칸에 쓴다(주 버튼은 답 보내고 이어하기). 푸시가 확인되지 않으면 저장소를 상태별로 한 줄씩 적는다. 푸시하는 단계의 건너뛰기는 올라가지 않고 남을 커밋을 먼저 보이고 한 번 더 묻는다 |
| 고칠 점 쓰기 | 승인 카드 아래에 입력칸, 되돌릴 단계, 다시 하는 단계를 편다. 읽기 창을 열면 같은 칸이 그 창의 아래로 옮겨 간다 |
| 검토 이력 | 승인 카드에서 검토 단계 이름 옆에 회차마다 한 줄. 반려는 `bad-text`, 건너뛴 검토는 이유와 함께 `note`, 지적 수와 판정은 ` · `로 잇고 오른쪽 끝에 읽기. 사람이 되돌린 것은 회차 사이에 적는다 |
| 한도 대기 | 이유와 기준, 자동으로 잇기, 그 아래 1px `rule` 선으로 나눈 선택지. 선택지마다 이름 600과 `muted` 설명이 왼쪽, 버튼이 오른쪽 |
| 지적 판정 | 지적마다 심각도, 제목, 설명과 오른쪽에 붙은 버튼 둘(고침, 둠). 고르면 `active` 바탕과 `text` 테두리. 모두 골라야 보내기가 켜진다 |
| 권한 요청과 질문 | 띠 아래에 권한 요청, 질문 순으로 쌓고 1px `rule` 선으로 나눈다. 둘 이상이면 저마다 600 제목을 단다. MCP 도구는 그 아래에 전체 도구 이름을 `muted` 12px 고정폭으로 적는다. 명령은 줄이지 않고 `code` 바탕의 칸 안에서 스크롤하며, 고칠 글은 없어지는 줄에 `-`, 새 줄에 `+`를 붙이고 나머지 인자는 그 뒤에 `이름: 값`으로 적는다. 버튼은 카드의 아래쪽에 붙어 늘 보인다. 명령의 글자는 합자로 바꾸지 않고, 보이지 않는 글자와 글 방향을 바꾸는 글자는 이모지를 이루는 것만 빼고 `\u202e`처럼 적는다 |
| 답하는 버튼 | 맨 위 카드의 허용(또는 답 보내기)만 주 버튼이다. `(Enter)`와 `(Esc)`는 지금 그 키가 듣는 요청에만 적고, 적거나 지워도 버튼 폭이 바뀌지 않는다. 연결이 끊기면 모두 45%로 흐리게 한다 |
| 질문의 선택지 | 1px `control` 테두리 안에 이어진 줄. 이름 550, 설명은 `muted`로 아래 줄. 고르면 목록 줄처럼 `active` 바탕과 오른쪽 끝 2px `focus` 선 |
| 오른쪽 칸 | 사용량을 맨 위에 고정하고 그 아래에 1px `border` 선을 긋는다. 선 아래에 컨텍스트(실행을 보고 있으면 단계, 작업 루틴 화면이면 고른 단계의 설정), 워크플로, 알림 순으로 26px씩 띄워 쌓고, 넘치면 이 셋만 스크롤한다. 1180px 이하에서는 사용량이 목록 아래로 간다 |
| 컨텍스트 | 구역 이름 오른쪽에 토큰 수, 아래에 6px 막대, 그 아래 `muted`로 자동 압축까지 남은 양과 지난번과의 차이. 자동 압축이 가까우면 막대와 남은 양이, Advisor가 권하면 그 줄이 `note` 600이다. 새로 만들기·작업 루틴·설정을 연 동안에는 없다 |
| 단계 구역 | 단계마다 한 줄. 왼쪽에 8px 네모(색은 단계 띠와 같고 남은 단계는 1px `control` 테두리), 이름, 오른쪽에 걸린 시간. 아래에 `muted`로 실제로 일한 모델과 문서, `note`로 한도 때문에 바뀜·건너뜀·되돌아온 횟수. 아직 일하지 않은 단계는 맡을 모델을 더 흐리게 적는다. 누르면 그 단계의 상세가 열린다 |
| 워크플로 | 진행 중인 것은 이름, `muted`로 세션과 대상, 단계와 진행 수, 6px 막대, `run`으로 일하는 에이전트. 끝난 것은 한 줄이고 오른쪽에 끝난 시각과 걸린 시간을 적는다. 실패한 것은 앞의 ✗만 `bad-text` |
| 알림 | 1px `rule` 선으로 나눈 줄. 제목 550과 오른쪽에 지난 시간, 아래에 `muted`로 세션 이름과 내용. 제목은 경고면 `note`, 오류면 `bad-text`. 권한 요청은 아래에 허용·거절을 보통 버튼으로 두고, 답하면 알림이 사라진다. 보내기만 했거나 만료됐으면 `muted` 12px로 적는다. 도구 이름과 설명은 적힌 그대로 보이고 MCP 도구는 전체 이름을 적는다. 실행할 명령은 답하는 자리에만 나온다. 작업 루틴의 알림은 상황, 요청의 첫 줄, 루틴과 저장소를 세 줄로 적고 답하는 버튼을 두지 않는다. 닫기(×)는 오른쪽 여백 20px 안에 있고 마우스를 올리거나 초점이 가면 나온다. 터치 화면과 720px 이하에서는 시각 옆에 늘 보인다 |
| 사용량 | AI마다 한 줄에 5시간, 초기화 시각, 주간. 90% 이상이면 `bad-text` 650. 작업 루틴이 보이는 대시보드에서 5시간 값은 그 AI의 멈춤 기준부터 `bad-text`이고, 마우스를 올리면 기준이 나온다. 읽은 지 10분이 넘은 값이 있을 때만 아래에 `muted` 12px로 언제 읽었는지 적는다 |
| 알림이 사라지는 때 | 답하지 않은 권한 요청과 질문, 나를 기다리는 실행의 알림은 답할 때까지 남는다. 그 대화를 보는 동안에만 숨고, 답하지 않은 채 다른 곳으로 가면 원래 자리에 다시 나온다. 숨은 동안은 본 것으로 치므로 새 알림 수는 올라가지 않는다. 만료된 요청은 다른 곳을 보고 있었을 때만 "만료됨"으로 남고, 그 세션을 열면 사라진다. 그 밖의 알림은 세션을 열거나 알림을 누르면 사라지고, 보고 있는 대화의 답은 알림으로 만들지 않는다. 끝난 실행에 한 질문의 답과 답하지 못했다는 알림도 이와 같아서 그 실행의 대화를 열면 사라진다. 내가 멈춘 질문은 알리지 않는다. 대화에 나오지 않는 알림(세션이 보낸 알림, 명령의 결과)은 화면에 한 번 나온 뒤에만 사라진다. 모두 지우기는 지금 보이는 알림만 지운다 |
| 새 알림 수 | 1180px 이하에서 목록 맨 아래의 알림 버튼 옆에 읽지 않은 수와 같은 모양으로 적는다. 한 줄에 다 들어가지 않으면 알림과 테마 버튼이 함께 다음 줄로 내려간다 |
| 움직인 직후의 버튼 | 답하는 자리의 버튼, 알림의 허용·거절, 알림을 눌러 세션을 여는 것은 내용이 바뀐 뒤 400ms 동안, 그리고 그 전에 누르기 시작한 클릭을 듣지 않는다. 알림의 닫기(×)와 모두 지우기는 바로 듣는다. 모양은 바뀌지 않는다 |
| 새로 만들기 | 작업 루틴을 켰으면 작업 루틴, Claude, Codex 탭으로 나눈다. 껐으면 탭 없이 Claude와 Codex를 위아래로 놓는다. 이름은 15px 650. 명령은 `code` 바탕과 1px `border` 테두리의 칸에 줄이지 않고 적고, 오른쪽 끝의 복사는 누르면 2초 동안 "복사됨"으로 바뀐다. 클립보드를 쓸 수 없는 주소에서는 명령이 선택된다 |
| 루틴 고르기 | 1px `border`로 이어진 줄마다 동그라미, 이름 600, 오른쪽에 단계 수. 고르면 테두리가 `text`가 되고 이름 아래에 그 루틴의 띠가 펼쳐진다. 띠에서 검토 단계는 `todo`와 `done`의 빗금, 승인 단계는 `text` 바탕이다. 시작할 수 없는 루틴은 흐린 이름 아래에 이유를 `note`로 적고 설정 열기를 붙인다 |
| 저장소 추가 | 저장소 옆의 글자 버튼을 누르면 그 자리에 `ground` 바탕의 칸이 펼쳐진다. 폴더 안에서 찾은 저장소를 고르는 모양은 설정의 저장소 고르기와 같다 |
| Codex 새 대화 | 한 줄에 PC(둘 이상일 때만), 폴더, 만들기(최소 폭 120px). 720px 이하에서는 위아래로 놓는다. 아래에 `note`로 전체 권한 안내, 그 아래에 `bad-text`로 오류. 만드는 동안 버튼은 "만드는 중…"이고 45%로 흐리다 |
| 읽기 창 | 화면 위에 뜨는 창. 뒤는 `scrim`으로 덮는다. 위에 경로와 제목, 모델과 시각, 버전, 원문, 경로 복사, ×. 왼쪽에 목차 236px, 본문은 16px에 최대 폭 760px. 승인을 기다리는 문서면 아래에 승인과 고칠 점 쓰기가 붙는다. 720px 이하에서는 화면을 채우고 목차를 뺀다 |
| 지난 실행 | 읽기 창 안의 표. 줄을 누르면 실행 상세로 가고 위의 경로로 돌아온다. 720px 이하에서는 실행마다 두 줄이다 |
| 실행 상세 | 읽기 창 안에 단계 띠, 왼쪽에 고른 단계의 설정·작업·AI 호출·작업 폴더, 오른쪽에 실행 번호와 기록. 정리와 해제는 작업 폴더 구역에만 있다 |
| 작업 루틴 화면 | 제목과 × 아래에 루틴 단추 줄, 이름 줄, 문제 목록, 단계, 지휘자를 차례로 놓는다. 고른 단계의 설정은 오른쪽 칸에 나온다. 이 화면에는 노란색을 쓰지 않는다 |
| 루틴 단추 줄 | 보통 버튼을 6px씩 띄워 잇고 넘치면 다음 줄로 내린다. 고른 루틴은 `active` 바탕과 `text` 테두리, 기본 루틴은 이름 옆에 `muted` 12px로 "기본". 맨 끝에 테두리 없는 새 작업 루틴 버튼 |
| 이름 줄 | 왼쪽에 루틴의 이름과 글자 버튼(이름 바꾸기, 복제, 삭제), 오른쪽에 결과, `note`로 "저장 안 됨", 되돌리기, 주 버튼인 저장. 아래에 1px `rule` 선. 단계가 많아 스크롤해도 맨 위에 남는다. 이름을 바꿀 때는 그 자리가 입력칸이 되고 이유는 아래에 `bad-text`. 720px 이하에서는 이름이 한 줄을 다 쓰고 결과는 버튼 아래로 간다 |
| 저장할 때의 문제 목록 | 이름 줄 아래에 저장을 막은 문제(`bad-text` 650)와 경고(`note` 650)를 나누어 적는다. 줄마다 단계 이름과 이유이고 누르면 그 단계로 간다 |
| 편집하는 단계 | 큰 단계마다 한 줄. 왼쪽 64px에 `muted`로 큰 단계 이름, 가운데에 1px씩 띄운 단계, 오른쪽 끝에 32px 점선 테두리의 +. 단계에는 이름 600, 12px로 종류와 하는 일, 맡은 모델을 적고 아이콘은 쓰지 않는다. 바탕은 `done`이고 검토는 `todo`와 `done`의 빗금, 사람 확인은 `text`, AI 작업은 `done`에 `run`을 24% 섞은 색. 고른 단계는 2px `focus` 테두리. 문제가 있으면 아래에 `surface` 바탕을 깔고 `bad-text`나 `note`로 적는다. 끄는 단계는 흐리게(50%), 놓을 자리는 그 앞의 4px `focus` 선이고 줄의 끝이면 +의 테두리다. +를 누르면 옆에 단계 종류를 고르는 칸이 뜬다. 720px 이하에서는 큰 단계의 이름을 위에 적고 단계를 위아래로 쌓는다 |
| 단계 설정 | 오른쪽 칸의 맨 위. 구역 이름은 단계의 이름, 오른쪽에 `muted`로 종류. 칸마다 `muted` 이름을 위에 적고 12px씩 띄운다. 묶음은 1px `rule` 선으로 나누고, 구현의 설정은 탭 셋(담당, 리뷰와 수정, 도움)으로 나눈다. AI 작업은 지시문 아래에 기본 문구를 채우는 글자 버튼 둘을 놓고, 그 아래에 푸시 여부를 스위치로 둔다. 맨 아래에 옮기기, 나누기, 삭제 버튼. 1180px 이하에서는 단계를 직접 고르거나 더했을 때만 열리고, 닫으면 초점이 그 단계로 돌아간다 |
| 모델 고르기 | 고른 모델은 1px `control` 테두리의 이름표와 ×이고 맡는 순서대로 놓는다. 끌어서 순서를 바꾸면 놓을 자리에 3px `focus` 선이 나온다. 이 PC의 목록에 없는 모델은 테두리와 글이 `note`. 모델 추가를 누르면 아래에 AI와 모델마다 세기 버튼을 펴고, 고른 것은 `active` 바탕과 `text` 테두리. 맨 아래에 목록 다시 읽기와 읽은 시각 |
| 지휘자 줄 | 단계 아래, 위아래로 1px `rule` 선. 이름 600과 `muted`로 모델과 하는 일이 왼쪽, 바꾸기 버튼이 오른쪽. 누르면 그 자리에서 모델 고르기와 확인란이 펴진다 |
| 화면을 닫은 뒤의 초점 | ×를 누르면 그 화면을 연 버튼으로 돌아간다. 그 버튼이 없어졌으면 답하는 자리로 간다. 두 곳 모두 `Enter`와 `Esc`가 권한 요청에 답하지 않는다 |
| 대화에 남은 질문 | 질문 아래에 내 답을 `me` 바탕으로, 맨 아래에 어떻게 끝났는지를 `muted`로 적는다 |
| 작은 사진 | 112×70을 잘라 채운 그림, 1px `border` 테두리와 `raised` 바탕. 아래에 `muted` 12px로 "사진 1". 번호는 메시지마다 1부터 매긴다. 누르면 크게 보기. 그림을 읽지 못하면 그 자리에 "사진을 찾지 못함". 보내기 전에는 오른쪽 위 모서리에 20px 동그란 ×(720px 이하에서 누르는 자리 44px), 올리는 중이면 흐리게(60%) 하고 "올리는 중…", 올리지 못했으면 테두리와 이유를 `bad-text`로 적고 다시 올리기를 붙인다 |
| 사진 붙이기 | 클립 아이콘과 글을 가진 보통 버튼. 시작 화면은 작은 사진 줄의 끝, 대화와 고칠 점은 버튼 줄의 맨 왼쪽에 놓는다. 한 장이라도 있으면 옆에 `muted`로 "2 / 10장". 붙여넣기와 끌어다 놓기도 받는다. 빠진 파일의 이유는 `bad-text`. 허브가 사진을 받지 않으면 버튼이 없다 |
| 실행 기록의 사진 | 보낸 글 아래에 작은 사진. 내 글의 것은 글처럼 오른쪽에 맞추고, 글 없이 보낸 것은 글 상자 없이 사진만 둔다. 고칠 점의 것은 그 글 아래 왼쪽에 맞춘다 |
| 크게 보기 | 화면 위에 뜨는 창. 뒤는 `scrim`으로 덮고 1px `control` 테두리. 위에 "사진 1"(650)과 ×, 아래에 화면에 맞게 줄인 그림. `Esc`, ×, 바깥을 눌러 닫으면 누른 작은 사진으로 초점이 돌아간다. 읽기 창 위에서도 뜨며 `Esc`는 이 창만 닫는다. 떠 있는 동안에는 붙여넣기와 끌어다 놓기를 받지 않는다 |
| 초점 | 2px `focus` 테두리, 2px 띄움 |

## 하지 않는 것

| 하지 않는 것 | 대신 |
|---|---|
| 왼쪽에 색 띠를 두른 카드 | 1px 선으로 나눈 줄 |
| 같은 모양의 상자를 격자로 늘어놓기 | 이어진 목록이나 표 |
| 아이콘으로 단계나 상태 나타내기 | 단계 이름과 채운 색 |
| 장식이나 강조로 노란색 쓰기 | 기다리는 것과 연결된 로고에만 쓰고, 경고는 `note` |
| 읽지 않은 답을 색으로 알리기 | 숫자 |
| 그라데이션, 놓여 있는 것의 그림자 | 단색 바탕과 1px 선. 예외는 긴 답의 끝을 흐리는 것과 루틴 고르기·작업 루틴 화면에서 검토 단계의 빗금 둘뿐이다 |
| 연결 상태를 깜빡임으로 알리기 | 로고를 채우거나 비우고 글로도 적기 |
| 외부 주소의 글꼴, 그림, 스크립트 | 패키지에 든 파일 |
