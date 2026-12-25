import { FORM_RANGES } from './edit-setup.js';
import { esc } from './text.js';

export const labeled = (text, control) => `<label class="f">${esc(text)}${control}</label>`;
export const checkHtml = (field, text, attribute = 'data-field', off = false) => `<label class="check"><input type="checkbox" ${attribute}="${field}"${off ? ' disabled' : ''}><span>${esc(text)}</span></label>`;
export const optionHtml = ({ value, text, disabled }) => `<option value="${esc(value)}"${disabled ? ' disabled' : ''}>${esc(text)}</option>`;
export const selectHtml = (field, text, options) => labeled(text, `<select data-field="${field}">${options.map(optionHtml).join('')}</select>`);

export function numberHtml(field, text, usual) {
  const [min, max] = FORM_RANGES[field];
  return labeled(text, `<input class="field num" type="number" data-field="${field}" min="${min}" max="${max}" step="1" placeholder="${esc(usual)}">`);
}
