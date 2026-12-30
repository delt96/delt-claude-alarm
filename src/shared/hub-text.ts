import type { Language } from './language.js';

export const HUB_TEXT = {
  reply: ['답변 도착', 'Reply'],
  question: ['질문', 'Question'],
  questions: ['질문 {n}개', 'Questions ({n})'],
  more: ['(외 {n}개)', '(+{n} more)'],
  agyError: ['agy가 오류로 멈췄습니다', 'agy turn ended with an error'],
  workflowDone: ['워크플로 완료: {name}', 'Workflow done: {name}'],
  workflowFailed: ['워크플로 실패: {name}', 'Workflow failed: {name}'],
  workflowKilled: ['워크플로 강제 종료: {name}', 'Workflow killed: {name}'],
  workflowStopped: ['워크플로 중단: {name}', 'Workflow stopped: {name}'],
  workflowAgents: ['에이전트 {n}개', '{n} agents'],
  workflowOut: ['출력 {n}', '{n} out'],
  workflowCut: ['실행 중에 {session} 연결이 끊겼습니다', '{session} disconnected while it ran'],
  seconds: ['{n}초', '{n}s'],
  minutes: ['{n}분', '{n}m'],
  hours: ['{h}시간 {m}분', '{h}h {m}m'],
  permission: ['권한 요청', 'Permission Request'],
  allow: ['허용', 'Allow'],
  deny: ['거절', 'Deny'],
  allowed: ['허용함', 'Allowed'],
  denied: ['거절함', 'Denied'],
  resolved: ['처리됨', 'Resolved'],
  expired: ['만료됨', 'Expired'],
  sentChoice: ['보냄: {choice}', 'Sent: {choice}'],
  cut: ['…(줄임)', '…(truncated)'],
  orReply: ['이 메시지에 답장으로 직접 써도 됩니다.', 'Or reply to this message with your own answer.'],
  replyHere: ['이 메시지에 답장으로 답을 써 주세요.', 'Reply to this message with your answer.'],
  selected: ['고름', 'Selected'],
  sending: ['보내는 중…', 'Sending…'],
  closed: ['답 대신 메시지를 보내 닫혔습니다', 'Closed: a message was sent instead'],
  dismissed: ['이미 답한 것으로 표시했습니다', 'Marked as already answered'],
  'source.dashboard': ['대시보드', 'Dashboard'],
  'source.api': ['API', 'API'],
  notDelivered: ['전달하지 못했습니다: {reason}', 'Not delivered: {reason}'],
  notDeliveredShort: ['전달하지 못했습니다', 'Not delivered'],
  photoNotDelivered: ['사진을 전달하지 못했습니다: {reason}', 'Photo not delivered: {reason}'],
  photoNotDeliveredShort: ['사진을 전달하지 못했습니다', 'Photo not delivered'],
  gone: ['세션 연결이 끊겼습니다', 'the session is no longer connected'],
  agyNoMessages: ['agy 세션에는 아직 메시지를 보낼 수 없습니다. agy 터미널에서 답하세요', 'agy sessions can\'t take messages yet. Answer in the agy terminal'],
  tooLarge: ['10MB보다 큽니다', 'it is larger than 10 MB'],
  noFile: ['텔레그램이 파일을 주지 않았습니다', 'Telegram did not return the file'],
  downloadFailed: ['내려받지 못했습니다', 'the download failed'],
  noSessions: ['연결된 세션이 없습니다.', 'No active sessions connected.'],
  pickSession: ['세션이 여러 개입니다. 하나를 고르세요:', 'Multiple sessions active. Select one:'],
  badNumber: ['없는 번호입니다.', 'Invalid session number.'],
  noSession: ['세션을 찾지 못했습니다', 'Session not found'],
  sentTo: ['{session}에 보냈습니다', 'Sent to {session}'],
  test: ['Claude Alarm 테스트 알림입니다. 잘 연결되었습니다.', 'Claude Alarm test message! Connection successful.'],
  'routine.approve': ['승인을 기다립니다', 'Waiting for your approval'],
  'routine.conductor_ask': ['지적 판정을 기다립니다', 'Waiting for your ruling'],
  'routine.limit_wait': ['사용량 한도에서 멈췄습니다', 'Paused at a usage limit'],
  'routine.auto_off': ['자동으로 잇지 못해 멈춰 있습니다', 'Could not continue by itself'],
  'routine.recovery': ['허브가 재시작되어 멈췄습니다', 'Cut off by a restart of the hub'],
  'routine.repo_changed': ['원본 저장소가 바뀌어 멈췄습니다', 'Paused: the source repository changed'],
  'routine.failure': ['실패해서 멈췄습니다', 'Stopped after a failure'],
  'routine.review_exhausted': ['되돌릴 횟수를 다 써서 멈췄습니다', 'Paused: out of reworks'],
  'routine.merge_conflict': ['작업을 합치다 충돌했습니다', 'A task could not be merged'],
  'routine.stray_changes': ['작업 대상이 아닌 곳에 변경이 있어 멈췄습니다', 'Paused: changes outside the tasks'],
  'routine.job.stopped': ['AI 작업이 멈추고 답을 기다립니다', 'Paused: the AI task needs your answer'],
  'routine.job.not_pushed': ['푸시가 확인되지 않았습니다', 'Paused: the push is not confirmed'],
  'routine.job.pushed_early': ['승인하지 않은 커밋이 반영 대상에 있습니다', 'Paused: commits that nobody approved are on the target branch'],
  'routine.job.rewritten': ['원격에서 사라진 커밋이 있습니다', 'Paused: commits are gone from the remote'],
  'routine.needs_person': ['진행하려면 준비가 필요합니다', 'Needs something from you to go on'],
  'routine.loop_max': ['반복 횟수를 다 써서 멈췄습니다', 'Paused: out of rounds'],
  'routine.done': ['끝났습니다', 'Finished'],
  'routine.chat': ['대화 답을 기다립니다', 'Waiting for your reply in the conversation'],
  'routine.groupApprove': ['그룹 채팅에서는 텔레그램으로 승인할 수 없습니다. 대시보드에서 처리하세요.', 'A group chat cannot approve on Telegram. Use the dashboard.'],
  'routine.groupChat': ['그룹 채팅에서는 텔레그램으로 대화할 수 없습니다. 대시보드에서 처리하세요.', 'A group chat cannot hold the conversation on Telegram. Use the dashboard.'],
  'routine.answerThere': ['작업 루틴에는 대시보드에서 답하세요.', 'Answer routines in the dashboard.'],
  'routine.repos': ['{repo} 외 {n}개', '{repo} and {n} more'],
  'routine.round': ['{n}회차', 'round {n}'],
  'routine.task': ['작업 {id}', 'task {id}'],
  'routine.newFindings': ['새 지적 {n}건', 'new findings: {n}'],
  'routine.findings': ['지적 {n}건', 'findings: {n}'],
  'routine.keptFindings': ['이미 두기로 한 지적 {n}건', 'already kept: {n}'],
  'finish.all': ['원격 push까지 완료', 'Pushed to the remote'],
  'finish.some': ['저장소 {total}개 중 {pushed}개만 push됨', 'Only {pushed} of {total} repositories pushed'],
  'finish.skipped': ['push 안 함', 'Not pushed'],
  'finish.unread': ['push 확인 못 함', 'Push not confirmed'],
  'finish.nothing': ['push할 변경 없음', 'Nothing to push'],
  'finish.unapproved': ['승인하지 않은 커밋이 올라가 있음', 'with commits nobody approved'],
  'finish.left': ['남음: {what}', 'Left to do: {what}'],
  'finish.deploy': ['배포', 'deployment'],
  'finish.restart': ['재시작', 'restart'],
  'finish.other': ['내용 없음', 'no details'],
  'preset.flow': ['오케스트레이션', 'Orchestration'],
  'preset.design-then-implement': ['설계 후 바로 구현', 'Design, then implement'],
} as const satisfies Record<string, readonly [ko: string, en: string]>;

export interface RepoNames {
  repoId: string;
  repoIds?: string[];
  repoGroupName?: string;
}

export type HubTextKey = keyof typeof HUB_TEXT;

export function hubText(language: Language, key: HubTextKey, params: Record<string, string | number> = {}): string {
  const text = HUB_TEXT[key][language === 'ko' ? 0 : 1];
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
}

export function repoLabel(language: Language, { repoId, repoIds = [repoId], repoGroupName }: RepoNames): string {
  if (repoIds.length < 2) return repoId;
  return repoGroupName ?? hubText(language, 'routine.repos', { repo: repoIds[0], n: repoIds.length - 1 });
}
