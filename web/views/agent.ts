import { errorMessage } from '../api.js';
import type { AgentActivity, AgentToken, OAuthGrant } from '../api.js';
import type { AppContext } from '../context.js';
import { icon } from '../icons.js';
import { escapeHtml as esc } from '../math.js';
import { busy, confirmDanger, copyButton, relTime, toast } from '../ui.js';

type ClientId = 'claude' | 'chatgpt' | 'gemini';
type ActivityFilter = 'all' | 'failed';

const CLIENTS: Array<{ id: ClientId; label: string }> = [
  { id: 'claude', label: 'Claude' },
  { id: 'chatgpt', label: 'ChatGPT' },
  { id: 'gemini', label: 'Gemini' },
];

const REDIRECT_NOTE =
  'After you authorize, the connection appears under <strong>Connected apps</strong> below, and each tool call shows up in <strong>Agent activity</strong>.';

function clientPanel(id: ClientId): string {
  const steps =
    id === 'claude'
      ? [
          'Open <strong>Plugins</strong>, then select <strong>Add</strong>.',
          'Choose <strong>Add custom connector</strong>.',
          'Paste the MCP URL above into <strong>Server URL</strong>, then select <strong>Continue</strong>.',
          'Keep everything default, then select <strong>Add</strong>.',
          'Sign in to ministudyui and authorize Claude. You’ll be redirected back — the MCP server is added.',
        ]
      : id === 'chatgpt'
        ? [
            'Open <strong>Plugins</strong>, then select <strong>Add</strong>.',
            'Choose <strong>Add custom MCP server</strong>.',
            'Name it <strong>ministudyui</strong>, paste the MCP URL above into <strong>Connection</strong>, and keep <strong>Authentication</strong> as <strong>OAuth</strong>.',
            'Select <strong>Create as a plugin</strong>.',
            'Sign in to ministudyui and authorize ChatGPT. You’ll be redirected back — the MCP server is added.',
          ]
        : [
            'Open <strong>More → Customize</strong>.',
            'Open the <strong>Connectors</strong> tab, then select <strong>+ Custom</strong>.',
            'Paste the MCP URL above into <strong>MCP server URL</strong>, then select <strong>Next</strong>.',
            'Sign in to ministudyui and authorize Gemini. You’ll be redirected back — the MCP server is added.',
          ];
  return `
    <ol class="agent-steps">
      ${steps.map((s) => `<li>${s}</li>`).join('')}
    </ol>
    <p class="auth-note">${REDIRECT_NOTE}</p>`;
}

function tokenRow(token: AgentToken): string {
  const revoked = !!token.revoked_at;
  return `<div class="auth-row${revoked ? ' auth-row--muted' : ''}">
    <div class="auth-row__main">
      <div class="auth-row__title">${esc(token.label)}
        <span class="chip chip--${token.mode === 'read' ? 'tonal' : 'primary'}">${token.mode === 'read' ? 'Read-only' : 'Write'}</span>
        ${revoked ? '<span class="chip chip--error">Revoked</span>' : ''}
      </div>
      <div class="auth-row__meta">Created ${esc(relTime(token.created_at))}${
        token.last_used_at ? ` · Last used ${esc(relTime(token.last_used_at))}` : ' · Never used'
      }</div>
    </div>
    ${revoked ? '' : `<button class="btn btn--text btn--sm" type="button" data-revoke="${esc(token.token_id)}">Revoke</button>`}
  </div>`;
}

function grantRow(grant: OAuthGrant): string {
  return `<div class="auth-row">
    <div class="auth-row__main">
      <div class="auth-row__title">${esc(grant.client_name)}
        <span class="chip chip--${grant.mode === 'read' ? 'tonal' : 'primary'}">${grant.mode === 'read' ? 'Read-only' : 'Write'}</span>
      </div>
      <div class="auth-row__meta">Created ${esc(relTime(grant.created_at))}${
        grant.last_used_at ? ` · Last used ${esc(relTime(grant.last_used_at))}` : ' · Never used'
      }</div>
    </div>
    <button class="btn btn--text btn--sm" type="button" data-revoke-grant="${grant.id}">Revoke</button>
  </div>`;
}

function activityRow(a: AgentActivity): string {
  const actor = `${a.label} · ${a.credential_kind === 'oauth' ? 'OAuth app' : 'Agent token'}`;
  return `<li class="agent-log__row${a.ok ? '' : ' agent-log__row--fail'}">
    <span class="agent-log__status${a.ok ? '' : ' agent-log__status--fail'}"
      role="img" aria-label="${a.ok ? 'Succeeded' : 'Failed'}">${icon(a.ok ? 'check' : 'cancel')}</span>
    <div class="agent-log__main">
      <span class="agent-log__tool">${esc(a.tool)}</span>
      <span class="agent-log__actor">${esc(actor)}</span>
    </div>
    <span class="agent-log__meta">${esc(relTime(a.ts))} · ${a.duration_ms}ms</span>
  </li>`;
}

export async function mount(el: HTMLElement, ctx: AppContext): Promise<void | (() => void)> {
  let disposed = false;
  let client: ClientId = 'claude';
  let filter: ActivityFilter = 'all';
  let tokens: AgentToken[] = [];
  let grants: OAuthGrant[] = [];
  let activity: AgentActivity[] = [];
  let freshToken: { token: string; label: string } | null = null;

  const endpoint = `${location.origin}/mcp`;
  const oauthOn = ctx.authStatus?.oauth_enabled !== false;
  const dcrOn = ctx.authStatus?.oauth_dcr_enabled !== false;
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);

  function visibleActivity(): AgentActivity[] {
    return filter === 'failed' ? activity.filter((a) => !a.ok) : activity;
  }

  function logHtml(): string {
    const rows = visibleActivity();
    if (!rows.length) {
      return `<li class="agent-log__empty">${
        activity.length
          ? 'No failed calls in the current log.'
          : 'No agent calls yet. Connect a client above, then ask it something in chat — for example, “What decks do I have?”'
      }</li>`;
    }
    return rows.map(activityRow).join('');
  }

  function renderActivity(): void {
    const list = el.querySelector<HTMLElement>('#agent-log');
    if (list) list.innerHTML = logHtml();
    const clear = el.querySelector<HTMLButtonElement>('#agent-clear');
    if (clear) clear.disabled = !activity.length;
    el.querySelectorAll<HTMLButtonElement>('[data-activity-filter]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.activityFilter === filter));
    });
  }

  function renderTokens(): void {
    const list = el.querySelector<HTMLElement>('#agent-list');
    if (list) {
      list.innerHTML = tokens.length
        ? tokens.map(tokenRow).join('')
        : '<p class="auth-note">No tokens yet.</p>';
    }
    const fresh = el.querySelector<HTMLElement>('#agent-new');
    if (fresh) {
      fresh.innerHTML = freshToken
        ? `<div class="auth-secret auth-secret--token">
            <p class="auth-note">Copy this token now — it will not be shown again.</p>
            <code class="auth-secret__value" id="agent-token-value">${esc(freshToken.token)}</code>
            ${copyButton('Copy token', 'agent-token-value', true)}
          </div>`
        : '';
    }
  }

  function renderGrants(): void {
    const list = el.querySelector<HTMLElement>('#grant-list');
    if (!list) return;
    list.innerHTML = grants.length
      ? grants.map(grantRow).join('')
      : '<p class="auth-note">No connected apps yet. Connect Claude, ChatGPT, or Gemini above and it will appear here.</p>';
  }

  function render(): void {
    const warnings: string[] = [];
    if (!oauthOn) {
      warnings.push(
        '<div class="auth-note--warning" role="alert">' +
          `${icon('fact_check')}<span>OAuth is off on this server, so web connectors cannot sign in. An admin needs to enable it and set a public origin. Agent tokens below still work.</span></div>`,
      );
    } else if (!dcrOn) {
      warnings.push(
        '<p class="auth-note">Automatic OAuth registration is off on this server. If a client asks for a client ID, it must be registered by an admin first.</p>',
      );
    }
    if (location.protocol !== 'https:') {
      warnings.push(
        loopback
          ? '<p class="auth-note">Claude, ChatGPT, and Gemini web connect from their own clouds, so they need this server at a public HTTPS address. This page works on localhost for setup only.</p>'
          : `<div class="auth-note--warning" role="alert">${icon('fact_check')}<span>Web connectors need a public HTTPS address — this page is at ${esc(location.origin)}. Put the server behind HTTPS and try again.</span></div>`,
      );
    }

    el.innerHTML = `
      <header class="page-head">
        <div class="page-head__text">
          <h1 class="page-title">Agent access</h1>
          <p class="page-sub">Connect Claude, ChatGPT, or Gemini to this account over MCP. They see only what you allow, and every tool call is logged below.</p>
        </div>
        <div class="page-actions">
          <span class="chip chip--${oauthOn ? 'success' : 'warning'}">${icon(oauthOn ? 'check_circle' : 'cancel')}${oauthOn ? 'OAuth ready' : 'OAuth off'}</span>
        </div>
      </header>

      ${warnings.join('')}

      <section class="agent-endpoint" aria-labelledby="agent-endpoint-title">
        <div class="agent-endpoint__main">
          <h2 class="agent-endpoint__title" id="agent-endpoint-title">MCP server URL</h2>
          <code class="agent-endpoint__url" id="agent-endpoint-url">${esc(endpoint)}</code>
          <p class="auth-note">Paste this into your client. OAuth signs you in — your passphrase is never shared with the client.</p>
        </div>
        <div class="agent-endpoint__action">
          ${copyButton('Copy URL', 'agent-endpoint-url', true)}
        </div>
      </section>

      <section aria-labelledby="agent-setup-title">
        <h2 class="sr-only" id="agent-setup-title">Connect a client</h2>
        <div class="tabs agent-client-tabs" role="tablist" aria-label="Client setup">
          ${CLIENTS.map((c) => `<button class="tab" type="button" role="tab" id="agent-tab-${c.id}"
            aria-selected="${c.id === client}" aria-controls="agent-client-panel"
            data-agent-client="${c.id}">${c.label}</button>`).join('')}
        </div>
        <div class="agent-client-panel" id="agent-client-panel" role="tabpanel" tabindex="0"
          aria-labelledby="agent-tab-${client}">
          ${clientPanel(client)}
        </div>
        <details class="agent-oauth-details">
          <summary>If your client asks for OAuth details</summary>
          <p class="auth-note">Most web clients discover these automatically. Only fill them in if the app asks.</p>
          <pre class="auth-code">Resource metadata:    ${esc(location.origin)}/.well-known/oauth-protected-resource
Authorization server: ${esc(location.origin)}/.well-known/oauth-authorization-server
Scopes:               ministudy.read ministudy.write offline_access</pre>
        </details>
      </section>

      <section class="agent-access" aria-labelledby="agent-access-title">
        <h2 class="sr-only" id="agent-access-title">Access</h2>
        <div class="agent-access__col">
          <div class="auth-section__head">
            <h3 class="auth-section__title">Agent tokens</h3>
            <button class="btn btn--text btn--sm" type="button" data-action="refresh-tokens">Refresh</button>
          </div>
          <p class="auth-note">For clients that sign in with a header instead of OAuth. The token is shown only once.</p>
          <form class="auth-form agent-token-form" id="agent-token-form">
            <label class="field">
              <span class="field__label">Label</span>
              <input class="input" id="agent-token-label" name="label" type="text" placeholder="e.g. My coding agent" maxlength="120" required>
            </label>
            <label class="check-row" for="agent-token-readonly">
              <input type="checkbox" id="agent-token-readonly">
              <span>Read-only (can look, not change data)</span>
            </label>
            <div class="auth-form__actions">
              <button class="btn btn--tonal" type="submit">${icon('add')} Create token</button>
            </div>
          </form>
          <div id="agent-new"></div>
          <div class="auth-list" id="agent-list" aria-live="polite" style="margin-top: var(--space-4)"></div>
        </div>
        <div class="agent-access__col">
          <div class="auth-section__head">
            <h3 class="auth-section__title">Connected apps</h3>
            <button class="btn btn--text btn--sm" type="button" data-action="refresh-grants">Refresh</button>
          </div>
          <p class="auth-note">Web chats you signed in with OAuth. Revoking an app ends its access right away.</p>
          <div class="auth-list" id="grant-list" aria-live="polite"></div>
        </div>
      </section>

      <section aria-labelledby="agent-activity-title">
        <div class="agent-activity-head">
          <h2 class="section-title" id="agent-activity-title">Agent activity</h2>
          <div class="agent-activity-head__actions">
            <div class="agent-filter" role="group" aria-label="Filter activity">
              <button class="agent-filter__btn" type="button" data-activity-filter="all" aria-pressed="${filter === 'all'}">All</button>
              <button class="agent-filter__btn" type="button" data-activity-filter="failed" aria-pressed="${filter === 'failed'}">Failed</button>
            </div>
            <button class="btn btn--text btn--sm" type="button" id="agent-clear" data-action="clear-activity">${icon('delete')} Clear log</button>
          </div>
        </div>
        <p class="auth-note">Only the tool name, client, time, and result are saved. Card text, prompts, and answers are never logged. The log keeps the last 500 calls.</p>
        <ul class="agent-log" id="agent-log" aria-live="polite"></ul>
      </section>`;

    renderTokens();
    renderGrants();
    renderActivity();
  }

  async function refreshTokens(): Promise<void> {
    try {
      tokens = (await ctx.api.agentTokens()).tokens;
    } catch {
      /* keep the last list */
    }
    if (!disposed) renderTokens();
  }

  async function refreshGrants(): Promise<void> {
    try {
      grants = (await ctx.api.oauth.grants()).grants;
    } catch {
      /* keep the last list */
    }
    if (!disposed) renderGrants();
  }

  async function refreshActivity(): Promise<void> {
    try {
      activity = (await ctx.api.agentActivity(50)).activity;
    } catch {
      return;
    }
    if (!disposed) renderActivity();
  }

  function onClick(e: Event): void {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    const tab = target.closest<HTMLElement>('[data-agent-client]');
    if (tab?.dataset.agentClient) {
      client = tab.dataset.agentClient as ClientId;
      el.querySelectorAll<HTMLElement>('[data-agent-client]').forEach((b) => {
        b.setAttribute('aria-selected', String(b === tab));
      });
      const panel = el.querySelector<HTMLElement>('#agent-client-panel');
      if (panel) {
        panel.innerHTML = clientPanel(client);
        panel.setAttribute('aria-labelledby', `agent-tab-${client}`);
      }
      return;
    }

    const filterBtn = target.closest<HTMLElement>('[data-activity-filter]');
    if (filterBtn?.dataset.activityFilter) {
      filter = filterBtn.dataset.activityFilter as ActivityFilter;
      renderActivity();
      return;
    }

    const action = target.closest<HTMLElement>('[data-action]')?.dataset.action;
    if (action === 'refresh-tokens') { void refreshTokens(); return; }
    if (action === 'refresh-grants') { void refreshGrants(); return; }
    if (action === 'clear-activity') {
      void (async () => {
        if (!activity.length) return;
        const ok = await confirmDanger({
          title: 'Clear activity log?',
          body: 'This removes the saved history of agent calls on this account.',
          confirmLabel: 'Clear log',
        });
        if (!ok || disposed) return;
        try {
          await ctx.api.clearAgentActivity();
          activity = [];
          if (!disposed) renderActivity();
          toast('Activity log cleared', { icon: 'check_circle' });
        } catch (err) {
          toast(errorMessage(err, 'Could not clear the log'), { type: 'error' });
        }
      })();
      return;
    }

    const revoke = target.closest<HTMLElement>('[data-revoke]');
    if (revoke?.dataset.revoke) {
      const id = revoke.dataset.revoke;
      void (async () => {
        const ok = await confirmDanger({
          title: 'Revoke this token?',
          body: 'An agent using it will lose access immediately.',
          confirmLabel: 'Revoke token',
        });
        if (!ok || disposed) return;
        try {
          await ctx.api.revokeAgentToken(id);
          toast('Token revoked', { icon: 'check_circle' });
          await refreshTokens();
        } catch (err) {
          toast(errorMessage(err, 'Could not revoke the token'), { type: 'error' });
        }
      })();
      return;
    }

    const revokeGrant = target.closest<HTMLElement>('[data-revoke-grant]');
    if (revokeGrant?.dataset.revokeGrant) {
      const id = Number(revokeGrant.dataset.revokeGrant);
      void (async () => {
        const ok = await confirmDanger({
          title: 'Revoke access?',
          body: 'The app will lose access immediately.',
          confirmLabel: 'Revoke access',
        });
        if (!ok || disposed) return;
        try {
          await ctx.api.oauth.revokeGrant(id);
          toast('Access revoked', { icon: 'check_circle' });
          await refreshGrants();
        } catch (err) {
          toast(errorMessage(err, 'Could not revoke access'), { type: 'error' });
        }
      })();
    }
  }

  function onSubmit(e: Event): void {
    const form = e.target as HTMLFormElement;
    if (form.id !== 'agent-token-form') return;
    e.preventDefault();
    void (async () => {
      const labelInput = form.querySelector<HTMLInputElement>('#agent-token-label')!;
      const readOnly = form.querySelector<HTMLInputElement>('#agent-token-readonly')!.checked;
      const label = labelInput.value.trim();
      if (!label) {
        labelInput.setAttribute('aria-invalid', 'true');
        labelInput.focus();
        toast('Give the token a label', { type: 'error' });
        return;
      }
      const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      busy(button, true);
      try {
        const created = await ctx.api.createAgentToken(label, readOnly);
        freshToken = { token: created.token, label: created.label };
        labelInput.value = '';
        toast('Token created', { icon: 'check_circle' });
        await refreshTokens();
      } catch (err) {
        toast(errorMessage(err, 'Could not create the token'), { type: 'error' });
      } finally {
        busy(button, false);
      }
    })();
  }

  const [t, g, a] = await Promise.all([
    ctx.api.agentTokens().catch(() => ({ tokens: [] as AgentToken[] })),
    ctx.api.oauth.grants().catch(() => ({ grants: [] as OAuthGrant[] })),
    ctx.api.agentActivity(50).catch(() => ({ activity: [] as AgentActivity[] })),
  ]);
  if (disposed) return () => {};
  tokens = t.tokens;
  grants = g.grants;
  activity = a.activity;

  render();

  el.addEventListener('click', onClick);
  el.addEventListener('submit', onSubmit);

  const timer = window.setInterval(() => {
    if (!disposed && document.visibilityState === 'visible') void refreshActivity();
  }, 5000);

  return () => {
    disposed = true;
    window.clearInterval(timer);
    el.removeEventListener('click', onClick);
    el.removeEventListener('submit', onSubmit);
  };
}
