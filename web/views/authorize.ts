// OAuth consent screen. Rendered only after the session unlocks; the server
// re-validates every parameter at GET authorize-info and again at POST consent.
import type { OAuthAuthorizeInfo } from '../api.js';
import { escapeHtml } from '../math.js';
import { icon } from '../icons.js';

function frame(card: string): string {
  return `<div class="consent">${card}</div>`;
}

export function consentCard(info: OAuthAuthorizeInfo): string {
  const scopes = (info.effective_scope || '').split(/\s+/).filter(Boolean);
  const readChecked = info.mode === 'read' ? ' checked' : '';
  const writeChecked = info.mode === 'write' ? ' checked' : '';
  const allowLabel = info.mode === 'write' ? 'Allow write access' : 'Allow read-only access';
  const initial = escapeHtml(info.username.trim().charAt(0).toUpperCase() || '?');
  return frame(`<section class="consent__card" aria-labelledby="consent-title">
    <div class="consent__icon">${icon('shield')}</div>
    <h1 class="consent__title" id="consent-title">Connect ${escapeHtml(info.client_name)}</h1>
    <p class="consent__lead">This app asked for access to your ministudyui account.${scopes.includes('offline_access') ? ' It can stay connected without asking again.' : ''}</p>
    <p class="consent__sent">You'll be sent to <strong>${escapeHtml(info.redirect_host)}</strong></p>
    ${info.loopback_only ? '<p class="consent__warn">This app will return to a program on this device (loopback address).</p>' : ''}
    <p class="consent__account">
      <span class="consent__avatar" aria-hidden="true">${initial}</span>
      <span>Signed in as <strong>${escapeHtml(info.username)}</strong></span>
    </p>
    <fieldset class="consent__scopes">
      <legend>Access level</legend>
      <label class="check-row consent__option">
        <input type="radio" name="consent-mode" value="read"${readChecked}${info.can_read ? '' : ' disabled'}>
        <span class="consent__option-text">
          <strong>Read-only</strong>
          <span>Can look at decks, cards and quizzes, but not change them</span>
        </span>
      </label>
      <label class="check-row consent__option">
        <input type="radio" name="consent-mode" value="write"${writeChecked}${info.can_write ? '' : ' disabled'}>
        <span class="consent__option-text">
          <strong>Write</strong>
          <span>Can also create, edit and delete decks, cards and quizzes as you</span>
        </span>
      </label>
    </fieldset>
    <p class="gate__error" role="alert" id="consent-error"></p>
    <div class="consent__actions">
      <button class="btn btn--tonal" type="button" id="consent-deny">Deny</button>
      <button class="btn btn--filled" type="button" id="consent-allow">${escapeHtml(allowLabel)}</button>
    </div>
  </section>`);
}

export async function mountAuthorize(main: HTMLElement, params: URLSearchParams): Promise<void> {
  const { api, errorMessage } = await import('../api.js');
  main.innerHTML = frame(`<section class="consent__card" aria-busy="true">
    <div class="consent__loading"><span class="spinner" aria-hidden="true"></span><p>Loading authorization…</p></div>
  </section>`);
  let info: OAuthAuthorizeInfo;
  try {
    info = await api.oauth.authorizeInfo(Object.fromEntries(params));
  } catch (err) {
    main.innerHTML = frame(`<section class="consent__card">
      <div class="consent__icon consent__icon--error">${icon('cancel')}</div>
      <h1 class="consent__title">Invalid authorization request</h1>
      <p class="gate__error" role="alert">${escapeHtml(errorMessage(err, 'Something went wrong'))}</p>
    </section>`);
    return;
  }
  main.innerHTML = consentCard(info);
  const allowBtn = main.querySelector<HTMLButtonElement>('#consent-allow');
  const denyBtn = main.querySelector<HTMLButtonElement>('#consent-deny');
  const errorEl = main.querySelector<HTMLElement>('#consent-error');
  const radios = [...main.querySelectorAll<HTMLInputElement>('input[name="consent-mode"]:not([disabled])')];
  const selectedMode = (): 'read' | 'write' => {
    const checked = radios.find((r) => r.checked);
    return checked?.value === 'write' ? 'write' : 'read';
  };
  const syncAllowLabel = () => {
    if (allowBtn) allowBtn.textContent = selectedMode() === 'write' ? 'Allow write access' : 'Allow read-only access';
  };
  for (const r of radios) r.addEventListener('change', syncAllowLabel);
  syncAllowLabel();
  const submit = async (decision: 'allow' | 'deny') => {
    if (allowBtn) allowBtn.disabled = true;
    if (denyBtn) denyBtn.disabled = true;
    if (errorEl) errorEl.textContent = '';
    try {
      const result = await api.oauth.consent({
        client_id: info.client_id,
        redirect_uri: info.redirect_uri,
        response_type: info.response_type,
        code_challenge: info.code_challenge,
        code_challenge_method: info.code_challenge_method,
        scope: info.effective_scope,
        resource: info.resource,
        state: info.state,
        decision,
        mode: selectedMode(),
      });
      location.assign(result.redirect);
    } catch (err) {
      if (errorEl) errorEl.textContent = errorMessage(err, 'Something went wrong');
      if (allowBtn) allowBtn.disabled = false;
      if (denyBtn) denyBtn.disabled = false;
    }
  };
  allowBtn?.addEventListener('click', () => { void submit('allow'); });
  denyBtn?.addEventListener('click', () => { void submit('deny'); });
  allowBtn?.focus({ preventScroll: true });
}
