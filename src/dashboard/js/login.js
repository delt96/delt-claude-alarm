import { $, setText } from './dom.js';
import { applyLanguage, setLanguageSetting, t } from './i18n.js';

export async function checkAuth() {
  try {
    return (await fetch('/api/status')).status !== 401;
  } catch {
    return true;
  }
}

// The hub's language setting is not readable without a login, so this screen follows the browser.
export function showLogin() {
  setLanguageSetting('auto');
  applyLanguage(document);
  $('#loginError').hidden = true;
  toggleLogin(true);
  $('#tokenInput').focus();
}

function toggleLogin(shown) {
  $('#loginView').hidden = !shown;
  $('#app').hidden = shown;
}

export function initLogin(connect) {
  $('#loginForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('#tokenInput');
    const token = input.value.trim();
    if (!token) return;
    const button = $('#loginButton');
    button.disabled = true;
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    }).catch(() => null);
    button.disabled = false;
    if (!res?.ok) {
      setText($('#loginError'), t(res ? 'auth.wrong' : 'common.offline'));
      $('#loginError').hidden = false;
      input.focus();
      return;
    }
    input.value = '';
    toggleLogin(false);
    connect();
  });
}
