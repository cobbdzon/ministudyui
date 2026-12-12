# Threat model: ministudyui
<!-- threat-model-format: 1 -->

## System
One Bun process (`src/http/server.ts`) serves the web UI/API and the MCP endpoint
from shared domain boxes (`src/boxes/*/index.ts`) over per-user SQLite files, an
`auth.db`, and a plaintext `shared.db`, all under `DATA_DIR`.
Intended scale is a small multi-user deployment (README: 5–20 trusted users) (assumed).
Public exposure is only behind a TLS terminator with `PUBLIC_ORIGIN` set to the
external https origin; the app itself binds localhost by default (assumed deployment).
`TRUST_PROXY=1` is set only when the proxy overwrites `X-Forwarded-For` (assumed).
Tests, docs, generated CSS/assets, `data/`, and local scripts do not ship as the
service; the served `node_modules/hono/dist` and `node_modules/marked/lib` trees do.

## Principals
- P1 anonymous remote client: controls Host, Origin, headers, and bodies sent to
  public auth, OAuth, static, and MCP endpoints. Trusted for: nothing.
- P2 malicious signed-in publisher: a signed-in user whose published shared
  snapshot, imported bundle, or card/quiz content is later read or imported by
  other users. Controls that content. Trusted for: their own data only.
- P3 signed-in non-admin user: controls their passphrase, session cookie, decks,
  cards, quizzes, attempts, imports, and publish choices. Trusted for: their own
  encrypted data only.
- P4 delegated read-only holder: MCP agent-token or OAuth client acting for a
  user with read scope/mode. Controls tool arguments within that mode. Trusted
  for: reading that user's data.
- P5 delegated write holder: MCP agent-token or OAuth client acting for a user
  with write scope/mode. Controls tool arguments within that mode. Trusted for:
  reading and modifying that user's data.
- P6 admin user: controls invites and account enable/disable/delete. Trusted for:
  account administration only, not other users' content or keys.
- P7 server operator / local CLI user: controls env, `DATA_DIR` files, backups,
  and `scripts/user.ts` commands on the host. Trusted for: host and deployment.

## Assets
- A1 other users' encrypted study content and its plaintext metadata.
- A2 unwrapped DEK/subkeys in server memory; wrapped keys in `auth.db`.
- A3 account identity, admin status, invite codes/hashes, recovery material.
- A4 web sessions, agent tokens, OAuth codes/access/refresh tokens and grants.
- A5 integrity of published shared snapshots and safety of readers who import them.
- A6 availability of the single shared process and its SQLite stores.
- A7 backup files under `DATA_DIR` (wrapped keys and token metadata).

## Wanted
- W1 a user reaches another user's content, keys, or metadata through web, MCP,
  OAuth, export/import, or shared-library paths. Where: S3, S4, S5, S7.
- W2 an ended state still works: disabled/deleted account, revoked/expired/
  rotated session, agent token, OAuth code/token/grant, or used invite is accepted. Where: S2, S4, S5.
- W3 stored script execution in another user's browser from card, deck, quiz,
  import, or shared content. Where: S3, S7, S8.
- W4 a snapshot is published, unpublished, replaced, or imported across an
  ownership boundary, or malformed plaintext shared JSON is trusted. Where: S7.
- W5 a local file outside the served roots (`auth.db`, a user DB, config) is read
  through static or path handling. Where: S8.
- W6 one unauthenticated or low-trust request stops or exhausts the shared
  process/DBs (body, DCR/OAuth floods, unbounded parse, DB-size caps). Where: S1, S2, S4, S5, S8. (assumed)
- W7 ciphertext tampering, wrong AAD/key, blind-index collision misuse, or
  unwrapped subkeys surviving their request/session. Where: S6.

## Not wanted
- N1 server operator or process inspector reading unlocked data. Reason: documented
  non-goal. Source: `README.md` "Security / threat model".
- N2 plaintext ids, positions, timestamps, SRS numerics, ratings, counts,
  statuses, and `decks.name_key`. Reason: documented plaintext metadata.
  Source: `README.md` "Security / threat model".
- N3 a valid agent/OAuth token acting within its mode/scope on its owner's data.
  Reason: that is the credential's intended authority; card text reaching an LLM
  is the owner's token decision. Source: `README.md` "Connect an MCP client".
- N4 published snapshots being plaintext in `shared.db`. Reason: deliberate,
  explicit opt-in exception. Source: `README.md` "What is stored".
- N5 loss of data after losing both passphrase and recovery key. Reason: documented
  unrecoverable design. Source: `README.md` "Security / threat model".
- N6 passkey/WebAuthn absence. Reason: stated out of scope. Source: `README.md`
  "Security / threat model".

## Validation
- V1 a finding names the principal, the input they control, the handler path to
  the sink/operation, the affected principal/resource, and the concrete result.
- V2 unit/diff review executes nothing: a finding is a source claim with file and
  line; owners check fixes with `bun run typecheck && bun test`.
- V3 a cross-user finding shows the line where the per-user DB or keys are chosen
  (`scope.current()`, `userdb.open`, session/MCP unlock), not only a missing check.
- V4 a lifecycle finding shows the create, use, and end/revoke/expire flows for
  that one state family (session, invite, agent token, OAuth code/token/grant).
- V5 deployment-dependent claims (proxy headers, TLS, `PUBLIC_ORIGIN`) are
  conditional: name the exact fact the owner must confirm; do not assume it.

## Surfaces
### S1 global HTTP middleware, config, boot
- paths: `src/http/app.ts`, `src/http/config.ts`, `src/http/server.ts`,
  `src/http/validate.ts`, `shared/schemas.ts`
- reached by: P1, P3, P4, P5, P7 (provides config)
- input: Host, Origin, content-type/length, forwarding headers, env values
  (`PUBLIC_ORIGIN`, `ALLOWED_HOSTS`, `TRUST_PROXY`, `OAUTH_*`)
- invariants:
  - I1 every request passes the Host allow-list. Enforced: `src/http/config.ts` `isAllowedHost`, `src/http/app.ts` `app.use('*')`.
  - I2 a present Origin outside the allow-list is rejected, except the named
    OAuth POST exemptions. Enforced: `src/http/config.ts` `isAllowedOrigin`, `src/http/app.ts` `OAUTH_ORIGIN_EXEMPT`.
  - I3 a mutating `/api` request with a body requires `application/json` and a
    `Content-Length` over 2 MiB is rejected. Enforced: `src/http/app.ts` `app.use('/api/*')`.
  - I4 invalid `PUBLIC_ORIGIN` fails OAuth closed. Enforced: `src/http/config.ts` `oauthEnabled`.
  - I5 security headers are set by the `*` middleware on context responses.
    Enforced: `src/http/app.ts` `CSP`.
- sinks: routing, throttling buckets, error envelope, session substitution

### S2 public auth, invites, sessions, admin, agent-token admin
- paths: `src/http/app.ts`, `src/http/session.ts`, `src/boxes/auth/index.ts`,
  `shared/schemas.ts`, `scripts/user.ts`
- reached by: P1 (setup/login/register/recover/logout), P3 (session routes),
  P6 (admin routes), P7 (CLI)
- input: username, passphrase, invite code, recovery key, `ms_session` cookie,
  admin target ids, token labels/mode
- invariants:
  - I1 setup creates the first admin only when no users exist. Enforced: `src/http/app.ts` `.post('/api/auth/setup')` (`auth.hasUsers`).
  - I2 non-public `/api` requires a live session; a disabled or deleted user is
    rejected and their session destroyed. Enforced: `src/http/app.ts` `app.use('/api/*')`, `src/http/session.ts` `get`.
  - I3 `/api/admin/*` requires an admin session user. Enforced: `src/http/app.ts` `app.use('/api/*')`.
  - I4 sessions are memory-only, expire after the sliding TTL, and zero their
    keys on destroy. Enforced: `src/http/session.ts` `create`, `get`, `destroy`.
  - I5 agent tokens are created, listed, and revoked only for the session user.
    Enforced: `src/http/app.ts` `.post('/api/agent-tokens')`, `src/boxes/auth/index.ts` `createAgentToken`.
- sinks: `auth.db` writes, KDF unwrap, session creation with unwrapped keys

### S3 authenticated web API and domain boxes
- paths: `src/http/app.ts`, `src/boxes/library/**`, `src/boxes/study/**`,
  `src/boxes/attempts/**`, `src/boxes/grader/**`, `src/boxes/srs/**`,
  `src/boxes/latex/**`, `src/boxes/context/**`, `src/boxes/changefeed/**`,
  `src/boxes/export/**`, `src/boxes/store/**`, `src/boxes/userdb/**`
- reached by: P3, P6 (only their own data), P2-handled imported content
- input: validated JSON/query per `shared/schemas.ts`, numeric/string ids,
  deck/card/quiz/attempt bodies, import bundles, SSE subscriptions
- invariants:
  - I1 box calls run inside the caller's scope: DB and keys come from
    `scope.current()`, and unscoped access throws. Enforced: `src/boxes/scope/index.ts` `current`, `src/http/app.ts` `scope.run`.
  - I2 the per-user DB is chosen by numeric user id, never by a client-supplied
    path or username. Enforced: `src/http/session.ts` `openSessionFor` (`userdb.open`), `src/boxes/paths.ts` `authDbPath`.
  - I3 export responses carry `Cache-Control: no-store`. Enforced: `src/http/app.ts` `.get('/api/export')`.
- sinks: SQLite writes via `store`, `vault.seal`/`vault.open`, SSE re-entry for
  long-lived streams, plaintext bundle export to the caller

### S4 MCP endpoint and tools
- paths: `src/http/mcp.ts`, `src/mcp/tools.ts`, `src/boxes/auth/index.ts`
- reached by: P4, P5 (bearer `msk_`/`mso_` only), P1 (failed attempts)
- input: `Authorization` header, Origin, JSON-RPC tool arguments (snake_case)
- invariants:
  - I1 only a header bearer matching `msk_`/`mso_` authenticates; a web cookie
    or query token does not. Enforced: `src/http/mcp.ts` `TOKEN_RE`, `handleMcp`.
  - I2 GET/DELETE are 405 and a present disallowed Origin is 403. Enforced: `src/http/mcp.ts` `handleMcp`.
  - I3 read-only mode does not register mutating tools. Enforced: `src/mcp/tools.ts` `registerTools` (`MUTATING`), `src/http/mcp.ts` `registerTools`.
  - I4 unwrapped MCP subkeys are zeroed after the request. Enforced: `src/http/mcp.ts` `handleMcp` (`vault.zero`).
  - I5 the transport caps request bodies at 2 MiB. Enforced: `src/http/mcp.ts` `maxRequestBodySize`.
- sinks: the same domain boxes as S3 under the token owner's scope, tool output
  to the MCP client/LLM

### S5 OAuth protocol, discovery, consent, grants
- paths: `src/http/oauth.ts`, `src/http/app.ts`, `src/boxes/auth/oauth.ts`,
  `src/boxes/auth/index.ts`
- reached by: P1 (discovery, DCR, authorize, token, revoke), P3 (consent/grants
  over a web session), P4, P5 (access tokens at S4)
- input: `redirect_uri`, scope, resource, PKCE challenge/verifier, client id/
  secret or Basic auth, codes and refresh tokens, form bodies
- invariants:
  - I1 PKCE S256 is verified at code exchange. Enforced: `src/boxes/auth/oauth.ts` `verifyPkceS256`.
  - I2 a presented redirect URI must match a registered one. Enforced: `src/boxes/auth/oauth.ts` `redirectMatches`.
  - I3 the resource presented must match the canonical resource. Enforced: `src/boxes/auth/oauth.ts` `resourceMatches`.
  - I4 loopback http issuers are accepted only for loopback hosts. Enforced: `src/boxes/auth/oauth.ts` `isLoopbackHttp`.
  - I5 consent and grant listing/revocation act only on the session user's grants.
    Enforced: `src/http/oauth.ts` `consent`, `src/boxes/auth/index.ts` `listOAuthGrants`.
- sinks: `auth.db` client/grant/token writes, wrapped subkeys for token exchange

### S6 vault and key lifecycle
- paths: `src/boxes/vault/index.ts`, `src/boxes/auth/index.ts`,
  `src/boxes/store/**`, `src/boxes/userdb/**`
- reached by: P3/P4/P5 indirectly through S2–S5; P7 through CLI passphrase flows
- input: passphrases, recovery keys, agent secrets, plaintext field values,
  stored `enc1:` ciphertext and wraps read back from SQLite
- invariants:
  - I1 content is sealed as versioned AES-256-GCM with AAD `table.column`.
    Enforced: `src/boxes/vault/index.ts` `seal`, `sealRaw`.
  - I2 opening verifies the tag under the same AAD and key. Enforced: `src/boxes/vault/index.ts` `open`, `openRaw`.
  - I3 deck-name lookup uses the HMAC blind index, not stored plaintext.
    Enforced: `src/boxes/vault/index.ts` `indexValue`, `blindIndex`.
  - I4 only `node:crypto` primitives are used (HKDF/HMAC/scrypt/AES-GCM).
    Enforced: `src/boxes/vault/index.ts` `hkdfSha256`, `hmacSha256`.
- sinks: wrapped-key writes in `auth.db`, ciphertext writes in user DBs,
  key-buffer zeroing (`vault.zero`)

### S7 shared library (plaintext, cross-user)
- paths: `src/boxes/shared/index.ts`, `src/http/app.ts`, `src/mcp/tools.ts`,
  `web/views/**`
- reached by: P3 and P4/P5 (any signed-in reader/importer), P2 (publisher),
  P6 over HTTP (removal of any snapshot)
- input: publisher's scoped quiz snapshot, shared id, stored plaintext JSON in
  `shared.db` (choices/answers/explanations), search text
- invariants:
  - I1 publish copies only the caller's scoped quiz and records the caller as
    owner. Enforced: `src/boxes/shared/index.ts` `publish` (`scope.current`).
  - I2 unpublish requires the owner unless the HTTP admin path allows any.
    Enforced: `src/boxes/shared/index.ts` `unpublish`.
  - I3 import re-seals the snapshot under the reader's keys through the normal
    import validation. Enforced: `src/boxes/shared/index.ts` `importInto` (`library.importBundle`).
  - I4 per-user snapshot count and shared DB size caps are checked inside the
    publish transaction. Enforced: `src/boxes/shared/index.ts` `publish` (`countForUser`, `assertSize`).
- sinks: plaintext `shared.db` writes, cross-user content entering a reader's
  encrypted DB and browser, deletion of snapshots

### S8 browser rendering and static files
- paths: `web/math.ts`, `web/*.ts`, `web/views/**`, `web/index.html`,
  `src/http/static.ts`
- reached by: P1 (static requests), P3 (own rendered content), P2 via S7 content
- input: URL path, Markdown/LaTeX/HTML in cards/decks/quizzes/shared snapshots,
  link/image URLs in that content
- invariants:
  - I1 static resolution rejects any path escaping its base, re-checked after
    the `.js`→`.ts` and SPA fallbacks. Enforced: `src/http/static.ts` `send`.
  - I2 raw HTML in Markdown is escaped; only http/https/mailto and local links
    survive, protocol-relative URLs are dropped. Enforced: `web/math.ts` `escapeHtml`, `safeUrl`, renderer `html`.
  - I3 KaTeX renders with `trust: false`. Enforced: `web/math.ts` `renderMath`.
- sinks: DOM insertion, navigation, transpilation-on-request of `.ts` files
  under `web/`, vendor files served from `node_modules`

## Global invariants
- G1 isolation is by separate files: one `users/<numeric-id>.db` per user, no
  `user_id` columns in user DBs; every study-domain call uses the scoped DB/keys.
  Enforced: `src/boxes/scope/index.ts` `current`, `src/boxes/userdb/index.ts` `open`.
- G2 `auth.db` stores only wrapped keys, hashes, and metadata — never study
  content or unwrapped keys. Enforced: `src/boxes/auth/index.ts` `createUser`, `src/boxes/vault/index.ts` `wrapDek`.
- G3 disabling a user destroys their sessions and revokes their agent tokens;
  deleting a user removes their DB and shared snapshots. Enforced: `src/http/app.ts` `.patch('/api/admin/users/:id')`, `src/boxes/auth/index.ts` `disableUser`, `deleteUser`.
- G4 the only plaintext cross-user copy is an explicitly published snapshot;
  importing it re-seals under the reader's keys. Enforced: `src/boxes/shared/index.ts` `publish`, `importInto`.
