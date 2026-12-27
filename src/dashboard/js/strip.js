import { esc } from './text.js';

export function phasesOf(path) {
  const groups = [];
  for (const step of path) {
    const last = groups.at(-1);
    if (last && last.phase === step.phase) last.steps.push(step);
    else groups.push({ phase: step.phase, steps: [step] });
  }
  return groups;
}

export const isCurrent = ({ fill }) => fill === 'run' || fill === 'wait';

const widthOf = ({ kind }) => (kind === 'implement' ? 5 : 1);

// tasks: { done, total } of the present implementation, or nothing when there is no count to show
export function miniStripHtml(path, tasks) {
  const cellHtml = (step) => {
    const width = widthOf(step);
    if (width === 1) return `<b class="${step.fill}"></b>`;
    const share = tasks && isCurrent(step) ? Math.round((tasks.done / tasks.total) * 100) : null;
    return `<b class="${step.fill}${share === null ? '' : ' counted'}" style="--w:${width}${share === null ? '' : `;--p:${share}%`}"></b>`;
  };
  const groups = phasesOf(path).map(({ steps }) =>
    `<i style="--n:${steps.reduce((sum, step) => sum + widthOf(step), 0)}">${steps.map(cellHtml).join('')}</i>`);
  return `<span class="mini" aria-hidden="true">${groups.join('')}</span>`;
}

export function stripHtml(path) {
  const stepHtml = (step) => `<button class="seg ${step.fill}" type="button" data-node="${esc(step.id)}" title="${esc(step.label)}"${isCurrent(step) ? ' aria-current="step"' : ''}>${esc(step.label)}</button>`;
  const groups = phasesOf(path).map(({ phase, steps }) => `<li class="phase" style="--n:${steps.length}">${phase ? `<span>${esc(phase)}</span>` : ''}<div class="segs">${steps.map(stepHtml).join('')}</div></li>`);
  return `<ol class="strip">${groups.join('')}</ol>`;
}
