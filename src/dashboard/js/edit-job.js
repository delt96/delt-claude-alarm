import { labeled } from './edit-fields.js';
import { applyFormValue } from './edit-setup.js';
import { t } from './i18n.js';
import { state } from './state.js';
import { esc } from './text.js';

// What a step can begin with, in Korean and in English
export const JOB_TEXTS = {
  test: [
    `1. 이 실행에서 고친 저장소마다 원격의 최신 \`main\`을 받아 실행 브랜치에 합친다
2. 충돌하면 양쪽의 뜻을 모두 살려 푼다. 어느 쪽이 맞는지 확신이 없으면 멈추고 묻는다
3. 저장소의 문서에 적힌 방법으로 빌드와 단위 테스트를 돌린다. 원래 폴더의 \`.env\`를 가져오거나 공유 DB에 연결하지 않는다
4. 테스트가 실패해도 제품 코드를 고치지 않는다. 결과에 적는다
5. 돌리지 못한 확인은 통과로 적지 않는다. 확인할 항목과 방법은 작업 문서에 적는다
6. 직접 띄운 프로세스만 종료한다
7. 프로젝트 규칙이 정한 곳에 작업 문서를 하나 쓴다. 이 실행의 문서가 이미 있으면 고친다. 지금 상태, 정할 것, 남은 일, 확인 방법, 기록 순으로 적고, 검토 원문은 옮겨 적지 않고 링크한다`,
    `1. In each repository changed by this run, fetch the latest \`main\` of the remote and merge it into the run branch
2. If there are conflicts, solve them so that both sides keep their meaning. If you are not sure which side is right, stop and ask
3. Build and run the unit tests the way the documents of the repository say. Do not take the \`.env\` of the source folder and do not connect to a shared database
4. If a test fails, do not change the product code. Write it in the result
5. Never write a check you could not run as passed. Write what to check and how in the work document
6. End only processes you started yourself
7. Write one work document where the rules of the project put it. If this run already has one, change that one. Give the present state, what is to be decided, what is left to do, how to check it and the records, in this order. Link the reviews instead of copying them`,
  ],
  push: [
    `1. 푸시 전에 원격을 다시 받는다. 승인 때 보지 못한 커밋이 있으면 푸시하지 않고 멈춘다
2. 푸시할 모든 저장소가 충돌 없이 합쳐지는지 먼저 확인한다. 하나라도 안 되면 아무것도 푸시하지 않고 멈춘다
3. 새로 합친 것이 있으면 빌드와 단위 테스트를 다시 돌린다. 실패하면 푸시하지 않고 멈춘다
4. 작업 폴더에서 실행 브랜치의 HEAD를 원격 \`main\`으로 푸시한다. "푸시 안 함"인 저장소는 건드리지 않는다. 강제 푸시는 하지 않는다. 일부만 올라갔으면 남은 저장소만 다시 시도한다
5. 배포 허브 서비스가 있으면 등록만 한다. 배포는 하지 않는다
6. 같은 작업 문서를 고친다. 남은 지적이나 테스트 문서를 새로 만들지 않는다. '정할 것'은 사용자가 고른 결과로 바꾼다. 배포할 것이 남았으면 '배포 대기'로 두고, 확인만 남았으면 프로젝트 규칙대로 마무리한다`,
    `1. Fetch the remote again before you push. If it has commits that were not seen at the approval, stop without pushing
2. First check that every repository to push merges without conflicts. If one does not, stop without pushing anything
3. If you merged anything new, build and run the unit tests again. If they fail, stop without pushing
4. From the working folder, push the HEAD of the run branch to \`main\` of the remote. Leave alone the repositories marked "푸시 안 함" (nothing to push). Never force a push. If only some went up, try again with the rest only
5. If there is a deploy hub service, only register there. Do not deploy
6. Change the same work document. Do not make a new document for the findings that are left or for tests. Put what the user chose in place of what was to be decided. If something is still to be deployed, leave the document marked as waiting for the deployment. If only checks are left, finish it the way the rules of the project say`,
  ],
};

const TEXT_NAMES = { test: 'job.textTest', push: 'job.textPush' };

export function fillJob(node, which) {
  const filled = applyFormValue(node, 'instruction', JOB_TEXTS[which][state.language === 'ko' ? 0 : 1]);
  return applyFormValue(filled, 'job.push', which === 'push');
}

export const jobInstructionHtml = () => `<div>${labeled(t('form.instruction'),
  `<textarea class="field" rows="3" data-field="instruction" placeholder="${esc(t('job.instructionHint'))}"></textarea>`)}<div class="f fill" role="group" aria-label="${esc(t('job.fill'))}"><span>${esc(t('job.fill'))}</span><div class="adding">${
  Object.entries(TEXT_NAMES).map(([which, name]) => `<button class="txt" type="button" data-job-text="${which}">${esc(t(name))}</button>`).join('')}</div></div></div>`;

export const jobPushHtml = () => `<div><label class="line push"><span>${esc(t('job.push'))}</span><input class="switch" type="checkbox" role="switch" data-field="job.push" aria-describedby="pushNote"></label><p class="muted" id="pushNote">${esc(t('job.pushNote'))}</p></div>`;
