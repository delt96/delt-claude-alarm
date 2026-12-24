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
} as const satisfies Record<string, readonly [ko: string, en: string]>;

export type HubTextKey = keyof typeof HUB_TEXT;

export function hubText(language: Language, key: HubTextKey, params: Record<string, string | number> = {}): string {
  const text = HUB_TEXT[key][language === 'ko' ? 0 : 1];
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
}
