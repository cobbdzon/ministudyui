# AGENTS.md — ministudyui

Read this before exploring. Multi-user, per-user-encrypted build on `main`. (The
`electrobun-port` branch carries its own divergent AGENTS.md for a different
single-file/desktop architecture — this file does not describe that branch.)

## What this is

A quiet study app: decks, flashcards, spaced repetition, quizzes, attempts, grading, stats.
One process serves two entry points over one shared core:

| Entry point | File | Role |
| --- | --- | --- |
| HTTP server (Bun) | `src/http/server.ts` | Web UI + JSON API, and `/mcp` |
| Shared core ("boxes") | `src/boxes/*/index.ts` | All business logic + SQLite access |

There is **no stdio MCP server** and no second process. `src/http/mcp.ts` mounts a stateless
Streamable HTTP MCP server at `/mcp` in the same process, so web live-updates fire when an
MCP tool mutates data. HTTP handlers and MCP registrations are thin adapters; domain logic
lives in boxes.

Storage: `<DATA_DIR>/auth.db` (users, invites, key wraps, agent tokens, OAuth clients/grants,
agent activity, the `meta` table — own schema, `user_version = 4`), one `<DATA_DIR>/users/<numeric-id>.db` per user (the study schema,
`user_version = 6`), and `<DATA_DIR>/shared.db` (shared quizzes — own schema,
`user_version = 1`, **plaintext by design**). File names are numeric ids, never usernames.
No `user_id` columns in user DBs: isolation comes from separate files. Username
uniqueness, one-quiz-per-deck, `ui_context` single row, `undo`, `restart` and the
changefeed cursor are all per-user automatically. Publishing is an explicit opt-in to
copy a quiz snapshot (including answers) out of a user DB into `shared.db`; importing
copies it back through `library.importBundle` under the reader's keys. Account lifecycle
events (disable/delete/rotate/revoke/invite-use/unpublish) are journaled ahead of commit to
`<DATA_DIR>/state/lifecycle.jsonl` — outside every backup — and replayed at boot past
`meta.journal_seq`, so `bun run restore` cannot resurrect a deleted or re-enabled-away account.

### Storage map

```mermaid
erDiagram
    USERS ||--o{ KEY_WRAPS : "wrapped DEK"
    USERS ||--o{ AGENT_TOKENS : "wrapped subkeys"
    USERS ||--o{ INVITES : creates
    USERS ||--|| USER_DB : "users/<id>.db"
    USERS ||--o{ SHARED_QUIZ : "published snapshot (plaintext)"
    USER_DB {
      int user_version "6"
    }
    SHARED_QUIZ {
      int owner_user_id "shared.db, user_version 1"
    }
```

### Web request to a box

```mermaid
sequenceDiagram
    participant B as Browser
    participant H as Hono /api
    participant S as session.ts
    participant P as scope (ALS)
    participant X as box + vault
    B->>H: request + ms_session cookie
    H->>S: resolve session, check disabled
    H->>P: scope.run({userId, db, keys}, next)
    P->>X: box function
    X->>X: vault.seal/open with request keys
    X-->>B: decrypted JSON
```

### MCP request

```mermaid
sequenceDiagram
    participant C as MCP client
    participant M as /mcp
    participant A as auth box
    participant P as scope (ALS)
    C->>M: POST + Authorization: Bearer
    M->>A: unlockWithAgentToken
    A-->>M: {userId, mode, keys}
    M->>P: scope.run(ctx, handleRequest)
    P-->>C: JSON-RPC result
```

## Commands (Bun only)

```sh
bun install
bun run seed              # create DATA_DIR + auth.db and shared.db schemas, NO users (server boot ensures these too)
bun run seed:demo         # create 'demo' user (requires DEMO_PASSPHRASE) + sample data (seed:demo makes NO shared.db; server boot creates it)
bun run start             # build brand assets (og-image.png + theme-engine.js — NOT CSS; build SCSS first on a fresh clone) + start HTTP server (default 127.0.0.1:3000)
bun run dev               # build assets, watch server + watch-rebuild SCSS
bun run user <cmd>        # local admin CLI (see below)
bun run backup            # VACUUM INTO backup of auth.db + shared.db + every user DB + manifest.json (sha256s, schema versions, journal range; 0700/0600), pruned to BACKUP_KEEP
bun run restore --from <backupDir> [--force]   # offline restore: verify manifest, drop files absent from it, copy snapshot, replay lifecycle journal
bun run migrate:legacy -- --user <name> [--legacy <path>] [--dry-run]   # --legacy defaults to <DATA_DIR>/ministudy.db; --user required
bun test
bun run typecheck
bunx sass web/scss:web/css --no-source-map   # one-shot CSS build (required once on a fresh clone, before `bun run start`)
bun run sass              # sass --watch web/scss:web/css (used by `bun run dev`)
bun run assets            # render web/og-image.svg -> web/og-image.png (@resvg/resvg-js); bundle web/theme-engine.js (lazy MCU palette engine, gitignored)
bun run tokens            # regenerate the color blocks in web/scss/tokens.scss from DEFAULT_SEED (scripts/generate-tokens.ts)
```

`bun run user` commands (`--user <username>` — a username, not a numeric id — is required on
every command except `create` and `recovery-reset`): `create [--user <name>]`, `list`,
`passwd --user <n>`, `recovery-reset`, `invite-create --user <admin> [--ttl <seconds>]`
(default TTL 7 days), `invite-list`, `disable --user <n>`, `enable --user <n>`,
`delete --user <n>` (also removes the user's shared snapshots), `token-create --user <n>
--label <l> [--read-only]`, `token-list --user <n>`, `token-revoke --user <n> --id <id>`,
`oauth-client-create --label <l> --redirect-uri <uri>[,<uri>...] [--scope <scopes>]`,
`oauth-client-list`, `oauth-client-delete --id <client_id>`,
`export --user <n> [--out <file>]` (default `ministudy-export-<username>.json` in cwd).
Only the first created user is admin — `create` will not mint another one; use invites.
Hidden prompts are used for secrets; `MINISTUDY_PASSPHRASE` allows non-interactive use.

## Docker

Tracked deployment files: `Dockerfile`, `docker-compose.yml`, `.env.example`, `.dockerignore`.

```sh
cp .env.example .env        # REQUIRED first step (see below)
docker compose up -d --build
docker compose exec ministudy bun run backup   # scripts/ + package.json ship in the image; DATA_DIR=/data is baked in
```

- **Mandatory first step:** `docker compose up` fails without `.env`. That one file does
  double duty: Compose reads it for interpolation (`${PORT}`, `${PUID}`/`${PGID}`) *and*
  injects it into the container via `env_file`. Set `PORT` in the file, not only in the
  shell — otherwise the published port mapping and the container's listen port can diverge.
- **Image shape:** two-stage `oven/bun`. The build stage installs all deps and runs
  `bunx sass` + `bun run assets` (CSS and `og-image.png` are generated there and are
  gitignored in the repo); the runtime stage (`oven/bun:1-slim`) installs production deps
  only and copies `src/`, `shared/`, `web/`, `scripts/`. Runtime runs as the unprivileged
  `bun` user with a `HEALTHCHECK` against `GET /api/auth/status`.
- **CMD bypasses `bun run start`:** the image runs `bun src/http/server.ts` directly —
  do not expect `start`'s asset-building behavior inside the container (it's already done).
- **Localhost-only defaults do NOT apply in the image:** it bakes in `DATA_DIR=/data`,
  `BIND_HOST=0.0.0.0`, `NODE_ENV=production`. Terminate TLS in front and set
  `PUBLIC_ORIGIN` as you would a bare-metal deployment. Compose service: `ministudy`
  (build `.`, image `ministudyui:local`), ports `${APP_BIND_IP:-127.0.0.1}:${PORT:-3000}:${PORT:-3000}` (loopback publish by default; set `APP_BIND_IP` to the host's LAN IP when the reverse proxy lives on another host — Compose then forces the in-container `BIND_HOST=0.0.0.0` via `environment:`, overriding the `env_file` injection, because the app cannot bind the host's LAN address from its own namespace; `BIND_HOST` stays the app's own bind and is never the publish address), volume
  `./data:/data`, `user: "${PUID:-1000}:${PGID:-1000}"`.
- **Bind-mount ownership gotcha:** `./data:/data` shadows the image's `chown bun:bun /data`,
  so the host directory must be writable by `PUID:PGID`.
- `.env`/`.env.*` are excluded from the build context via `.dockerignore` (except
  `.env.example`) — secrets are never baked into image layers. On first boot the server
  creates `auth.db`/`shared.db` under `/data` and the Setup screen creates the first admin.
  The runtime image also excludes `scripts/seed-demo.ts` (see `.dockerignore`), so
  `bun run seed:demo` fails there by design.

## Environment (real env vars)

The application code never parses dotenv files itself — it only reads `process.env`.
Two supported run modes nevertheless supply them, and both land in `process.env`:
**Bun auto-loads `.env`/`.env.*` from the project directory** for local `bun run`
invocations (verified empirically: with a scrubbed environment, vars present in the repo
`.env` are visible to a Bun process run from the repo root), and **Compose injects `.env`
via `env_file`** (see Docker above). So "real env vars" means: check the actual process
environment, not the mere presence or absence of a `.env` file. `.env.example` (tracked)
documents the production-shaped subset intended for Docker; it omits `DATA_DIR` (baked to
`/data` in the image), `MAX_SHARED_DB_MB`, `MAX_SHARED_QUIZZES_PER_USER`,
`MINISTUDY_PASSPHRASE` and `AUTH_THROTTLE_BASE_MS`.

| Variable | Default | Notes |
| --- | --- | --- |
| `DATA_DIR` | `<repo>/data` | Root for `auth.db`, `shared.db` and `users/`. The default resolves from the source tree (`src/boxes/paths.ts`), independent of cwd; a relative value resolves against the process cwd. `/data` in the Docker image. |
| `PORT` | `3000` | HTTP port. |
| `BIND_HOST` | `127.0.0.1` | App bind address (bare-metal; Docker forces `0.0.0.0` in-container — see Docker). Defaults stay localhost-only. |
| `APP_BIND_IP` | `127.0.0.1` | Docker only: host address the Compose port is published on. |
| `PUBLIC_ORIGIN` | unset | e.g. `https://study.example.com`; adds its host to `ALLOWED_HOSTS`, enables `Secure` cookie + HSTS when https. |
| `ALLOWED_HOSTS` | `127.0.0.1:<PORT>,localhost:<PORT>` + `PUBLIC_ORIGIN` host | Comma-separated Host header allow-list. |
| `TRUST_PROXY` | unset | Set to `1` to use `X-Forwarded-For` for throttling; the proxy must *append* the address it observed (the last hop is used, client-supplied entries are ignored). |
| `SESSION_TTL_MINUTES` | `720` | Sliding idle TTL; sessions are memory-only. |
| `MAX_USER_DB_MB` | `512` | Write-time size cap per user DB. |
| `MAX_SHARED_DB_MB` | `64` | Write-time size cap for the plaintext `shared.db`. |
| `MAX_SHARED_QUIZZES_PER_USER` | `100` | Published snapshots per user. |
| `BACKUP_KEEP` | `14` | Number of timestamped backup directories to retain. |
| `MAX_OPEN_USER_DBS` | `32` | LRU cap for open per-user DB handles. |
| `DEMO_PASSPHRASE` | unset | **Required** by `seed:demo`; never defaulted. |
| `MINISTUDY_PASSPHRASE` | unset | Non-interactive CLI helper (`user`, `migrate-legacy` passphrase prompts). |
| `MINISTUDY_AGENT_TOKEN` | unset | **Client-side only** — referenced by the repo's `opencode.json` MCP header (`{env:...}`). The server never reads it; MCP clients prove possession with the bearer token itself. |
| `OAUTH_ENABLED` | unset (on) | Set to `0` to disable OAuth discovery/registration/authorize/token/revoke (handler-level 404) and return plain `Bearer` from `/mcp`; `msk_` agent tokens keep working. An invalid `PUBLIC_ORIGIN` (must be a valid https origin) also fails OAuth closed with a boot warning. |
| `OAUTH_DCR_ENABLED` | unset (on in code; `0` in `.env.example`) | Set to `0` to disable dynamic client registration (the `registration_endpoint` is then omitted from AS metadata); use `oauth-client-create` CLI clients instead. |
| `MOCK_UI` | unset | Set to `1` to serve the `?mock=1` demo adapter (`web/api.mock.ts`); production origins refuse it by default. |
| `AUTH_THROTTLE_BASE_MS` | `1000` | Login-throttle base delay. Tests set this (`1`/`60000`); the auth box honors it whenever set, production included. |
| `PUID` / `PGID` | `1000` (compose default) | **Docker Compose only** — never read by the server. Sets the container's `user:` and determines who must be able to write the `./data` bind mount. |
| `NODE_ENV` | unset (`production` in the Docker image) | Image metadata only — no server code reads it. |

## Layout

```
shared/            types.ts (type-only), schemas.ts (Zod v4 HTTP/import schemas)
src/boxes/
  paths.ts         all DATA_DIR-derived paths (auth.db, users/<numeric-id>.db, shared.db) + REPO_ROOT
  store/           SQLite helpers, schema.sql (v6), migrations 1..6
  auth/            auth/index.ts identity, wraps, invites, revocation orchestration,
                   throttling; auth/conn.ts the auth.db handle + lifecycle; auth/journal.ts the lifecycle journal + boot replay;
                   auth/agents.ts agent tokens + activity log;
                   auth/oauth.ts pure OAuth helpers + OAuth storage
  vault/           HKDF/HMAC/AES-GCM primitives, field seal/open, DEK wraps, base32
  scope/           AsyncLocalStorage<UserContext>, current()/run(), test fallback
  userdb/          per-user DB registry: lazy open, pragmas, LRU + leases
  library/         decks, cards, quizzes, questions (incl. quizOutline/questionUpdate/questionDelete), importBundle  ← field mappers
  study/           queue, review, undo, cardSchedule, stats, deckSummaries
  attempts/        start, get, restart, answer, submit, gradeAnswer, pending, list
  grader/ srs/ latex/   grading, scheduling, LaTeX validation
  context/         ui_context read/write/current (ids only; no encrypted text)
  changefeed/      change log + subscribe (SSE backing; re-enters scope on ticks)
  export/          plaintext bundle export
  shared/          shared.db schema + publish/list/get/status/unpublish/import (plaintext)
  errors.ts        AppError + codes -> HTTP status
src/http/
  app.ts           Hono app: all routes, middleware, security headers, config
  server.ts        ensures DATA_DIR/users/, opens+migrates auth.db + shared.db, Bun.serve
  config.ts        env-driven network/session config
  session.ts       in-memory sessions (keys live here only) and the one
                   session-validity resolver (`fromRequest`/`fromId`)
  request.ts       shared client-ip and id helpers
  mcp.ts           /mcp bearer-token auth + stateless Streamable HTTP transport
  body.ts          streamed byte-capped body reads (shared by /api, /mcp, OAuth)
  headers.ts       the one security-headers definition (middleware + static)
  static.ts        web/ + shared/ + vendor JS, path-traversal guard
  validate.ts      Zod validator wrapper
src/mcp/tools.ts   tool registration (shared by /mcp; read-only mode)
web/               browser app, no bundler; see below (`messages.json` = user-facing copy, fetched by `messages.ts`; `pending.ts` = stall-feedback chip)
scripts/           seed, seed-demo, user, backup, restore, migrate-legacy, smoke (local-only Playwright screenshots: hard-coded Chromium path, expects a server already on :3000; no npm script), build-assets
test/              bun:test + node:test suites, mechanical security tests, fixtures
Dockerfile / docker-compose.yml / .env.example / .dockerignore   container deployment (see Docker)
opencode.json      repo-local OpenCode MCP client config (127.0.0.1:3000/mcp, bearer via {env:MINISTUDY_AGENT_TOKEN})
README.md          user-facing docs: quick start, hosting, backups/upgrading, threat model
```

## Conventions and gotchas

- **Imports use `.js` extensions** for local TS. `shared/types.ts` must stay type-only (web uses `import type`). Boxes import it as `../../../shared/types.js`, HTTP/MCP as `../../shared/types.js`.
- **Naming boundary:** boxes take camelCase; HTTP JSON and MCP args use snake_case; adapters map. Exception: the context box speaks the snake_case `UiContext` DTO in both directions (`context.write` takes the validated JSON unwrapped, `context.read`/`current` return snake_case, and the `current_context` MCP tool returns it verbatim).
- **Shell menus:** new account or utility actions go in the shared `web/shell-menu.ts` definition so the desktop popover and mobile sheet stay in sync.
- **Scope:** study-domain box functions (library/study/attempts/context/changefeed/export) resolve their DB via `store.run/get/all/count/tx` → `scope.current()`, and vault seal/open use its keys. The auth box is deliberately scope-free and the shared box is hybrid: both use explicit `store.*On(db)` helpers on their own handles (shared still reads `scope.current().userId` and re-enters the caller's scope through library calls). A missing scope throws `UNAUTHENTICATED` — never require scope on pre-auth paths (login, the session middleware's user lookup). Tests use in-memory DBs: `store.open(':memory:')` installs a fixed-key test fallback (`scope.devContext`), and some suites construct `Database(':memory:')` and run `scope.run` explicitly; production entry points never open in-memory DBs. Long-lived async work (SSE timers) captures the context at subscribe time and re-enters `scope.run` on every tick.
- **Vault:** `vault.seal(table,column,value)` / `vault.open(...)` use `scope.current().keys.enc`, AAD `table.column`, format `enc1:` + base64url(nonce‖ct‖tag). `vault.indexValue(lowercase)` derives the blind index for `decks.name_key`. Only `node:crypto` primitives. No custom crypto.
- **Adding a content column checklist:** (1) add `vault.seal` on every INSERT/UPDATE and `vault.open` on every SELECT in the owning box, including import/export, update and search paths; (2) remove any DB `CHECK (length(...))` / `json_valid(...)` on the encrypted column (ciphertext is larger); (3) add the column to `ENCRYPTED` in `test/encryption.test.ts` and add a canary to `writeAllCanaries`; (4) if it needs lookup/sort, add a blind index or JS-side sort; (5) re-run typecheck + tests + crypto review.
- **Plaintext metadata (documented):** ids, positions, timestamps, SRS numerics/`due_at`, `ignored`, ratings, `prev_state_json`, `question_order_json`, question kind, status, scores, `graded_by`, `source`, counts, `decks.name_key`. `auth.db`'s `agent_activity` (credential kind/id, label, tool name, ok, duration, ts) is likewise plaintext metadata — never tool arguments or study content. The maintained, test-enforced allowlist is `PLAINTEXT` in `test/encryption.test.ts` (26 plaintext TEXT columns vs 13 encrypted; non-TEXT numerics such as `quizzes.shuffle` and `questions.points` are likewise plaintext) — treat that set as the source of truth when classifying a column.
- **Shared library exception:** `shared.db` is entirely plaintext on purpose — only quiz snapshots an owner explicitly published. Publishing is confirmed in the UI, never automatic; answers are visible to any signed-in reader. `unpublish` is owner-only (HTTP admins may remove any via `allowAny`; the MCP `shared_quiz_unpublish` tool passes no such flag, so it stays owner-only there), account deletion removes that user's snapshots (the HTTP admin route and the CLI call `shared.deleteAllForUser` after `auth.deleteUser` — the auth box itself never touches `shared.db`), and import re-seals the copy under the reader's keys via `library.importBundle`. Deleting a source quiz (or its deck with quizzes) removes its snapshot: the HTTP/MCP adapters call `shared.deleteForSource(userId, sourceQuizId)` after the library commit. Treat every shared field as **untrusted cross-user input**: render only through `web/math.ts` (`esc`/`mdi`/`md`, KaTeX `trust: false`) and never inject raw HTML; malformed plaintext JSON is parsed defensively in the `shared` box.
- **Schema/migrations:** `schema.sql` is the v6 base; migrations in `store.migrate()` are guarded and never renumber. Opening a v1–v5 user DB as a normal user DB is an error; only `migrate:legacy` may read it. DB columns are snake_case; JS writes ISO timestamps.
- **Constraints:** deck names unique via blind index `name_key` (NOCASE semantics replicated in JS); one quiz per deck; questions unique per `(quiz_id, position)`; answers unique per `(attempt_id, question_id)`. Hard caps: 200 questions per quiz, 2000 decks per user, 4 SSE streams per user.
- **Errors:** `AppError(code, ...)`. Codes include `UNAUTHENTICATED` → 401. `FORBIDDEN` → 403 — except the per-user HTTP rate limit (600 requests/min in the session middleware), which returns 429 with code `FORBIDDEN`. HTTP envelope `{code,message,field?,hint?}`.
- **Auth:** invite-only registration. `setup` only while never initialized (first user is admin; the `meta.initialized` row is written by the first account's transaction and survives deleting every user, after which status reports `locked` + `empty: true`). Admins manage accounts but never see other users' content or keys. Sessions are memory-only; logout, TTL expiry, disable and deletion destroy them (disabling also revokes all of the user's agent tokens and bumps `users.session_epoch`, so a pre-disable cookie does not revive on re-enable — including when the CLI disables the account in another process). **Passphrase change and recovery reset additionally revoke agent tokens, OAuth grants and pending OAuth codes.** Sessions are also **bound to the passphrase-wrap salt**, so a rotation — including `bun run user passwd` or `recovery-reset`, which run in another process — evicts them on the next request (the client gets `401`, and the web app's existing `401 → auth:locked` handler shows the gate). Login throttling is keyed by IP+username pair (plus a separate address-wide bucket that success does not clear), reserved before the KDF via `beginLogin`, with identical unknown-user/wrong-passphrase responses; `changePassphrase` throttles the same way. Sessions are capped at 20 per user (5000 global, expired swept on create) and agent tokens at 20 per user. Passphrase rotation is a compare-and-swap on the verified wrap salt, and login/recovery re-read the account after their KDFs.
- **MCP:** `/mcp` uses `Authorization: Bearer msk_<tokenId>.<secret>` (agent token) or `Bearer mso_<tokenId>.<secret>` (OAuth access token) only (never query strings), validates Origin when present, has per-IP failed-auth throttling and a per-request 2 MiB cap counted on streamed bytes (`src/http/body.ts`); the body is fully buffered before the credential unlock, followed by a KDF-free revalidation (`revalidateAgentToken`/`revalidateOAuthAccess`) immediately before execution — there is no rate limit on successful MCP requests — and is stateless (`enableJsonResponse`, no session id). GET/DELETE → 405. A read-only token does not register mutating tools (30 tools for a write token, 13 for read-only, verified via `tools/list`). A web-session cookie does not authenticate `/mcp`. Tool names/descriptions/input schemas are pinned by `test/fixtures/mcp-tools.snapshot.json`. Every `tools/call` is recorded in `auth.db` (`agent_activity`: tool name, credential kind/id, label, outcome, duration — never arguments or content; capped at 500 rows per credential and 5000 per user, one row per message in JSON-RPC batches, best-effort so logging can never fail a call) and shown in the Agent tab (`#/agent`).
- **OAuth (connectors):** opaque OAuth 2.1 (PKCE S256, DCR + manual clients, no CIMD/JWT) in the auth box + `src/http/oauth.ts`. Discovery at `/.well-known/oauth-protected-resource[/mcp]` and `/.well-known/oauth-authorization-server` + `/.well-known/openid-configuration`; issuer is `PUBLIC_ORIGIN` (valid https only, fail-closed) else per-request loopback `http://<host>`. Scopes `ministudy.read|ministudy.write|offline_access`; access 1 h, code 10 min single-use, refresh 90 d rotating with reuse revoking the grant family (consumed refresh rows are pruned by their own expiry + 30 d, never by age; access-token revocation requires the presented secret to open the row's wrap). DCR clients get a 7 d grantless TTL and at most 80% of the 500 client slots, leaving room for manual clients. Protocol errors are RFC `{error,error_description}`; consent/grants live at `/api/oauth/authorize-info|consent|grants` (session, normal envelope). Tokens wrap the user's subkeys exactly like agent tokens; disabling/deleting a user kills OAuth grants too.
- **Web:** no bundler. `index.html` import map + hashed CSP from the middleware — `src/http/headers.ts` is the one definition, applied by both the Hono middleware and `static.ts` to every static response including 403/404 and transpiled `.ts`); module scripts are `.js` URLs transpiled from `.ts` on request. `?mock=1` and `?mock=1&auth=locked` keep working only with `MOCK_UI=1` (the static server 404s `api.mock.ts` otherwise and the UI toasts that mock mode is unavailable); edit SCSS, never generated CSS (`web/scss/app.scss` is orphaned — it compiles to the unlinked `web/css/app.css`; `index.html` links only tokens/base/components/views/micro-interactions CSS). Reusable MD3 search widget lives in `web/search-bar.ts` (`searchBar`, `searchFilterChip`, `wireSearchBar`); shared library UI is `web/views/shared.ts` at `#/shared`; agent access (connector setup for Claude/ChatGPT/Gemini web, tokens, connected apps, activity log) is `web/views/agent.ts` at `#/agent` — a primary nav destination, not a shell-menu dialog. Device-local accent theming: the `tokens.scss` color blocks are generated (`bun run tokens`; MCU 0.4.0 `SchemeTonalSpot`, spec 2021, from `DEFAULT_SEED` in MCU-free `web/theme-shared.ts`, the single role table shared with `web/theme-palette.ts`) — never hand-edit inside the markers; runtime seed state lives in `web/theme.ts`, persisted device-locally under `ministudy.palette.v1` and painted pre-CSS by `web/theme-init.js`; `web/theme-engine.js` is a generated, gitignored lazy bundle built by `bun run assets` and dynamically imported only when the user picks a seed.
- **Security:** Host/Origin allow-list on every request. The `*` middleware sets CSP (`script-src 'self' 'sha256-<importmap>'`, no unsafe-inline), `nosniff`, `no-referrer`, `X-Frame-Options: DENY`, HSTS when https — `src/http/headers.ts` is the one definition of those headers, and `static.ts` applies them to every static response too (files, SPA fallback, transpiled `.ts`, and its 403/404s) — defence in depth only: the render-path discipline above (`web/math.ts`, escaped raw HTML, capped blockquote nesting) remains the primary control for hostile content. Mutating `/api` routes with JSON bodies require an `application/json` content-type (middleware + the stricter check in `validate.ts`; bodyless POSTs such as attempt submit and shared import are exempt) and sit behind a **2 MiB cap counted on streamed bytes** before the session gate (plus `Bun.serve` `maxRequestBodySize` 4 MiB as a socket backstop); body-bearing routes recheck the session after parsing via `session.requireLive` in the `v('json', …)` hook. Non-`AppError` failures return a generic `Internal error` — internal messages are logged, never echoed. Never log secrets; redact `Authorization`/`Cookie`.

## HTTP routes (`src/http/app.ts`)

Public: `GET /api/auth/status`, `POST /api/auth/{setup,login,logout,recover,register}`.
Admin (session + admin): `/api/admin/users` GET, `/api/admin/invites` GET/POST,
`PATCH /api/admin/users/:id`, `DELETE /api/admin/users/:id`.
Session-only: `POST /api/auth/change-passphrase` (session-gated despite the `/auth` prefix — it is not in the public set), `/api/agent-tokens` GET/POST, `DELETE /api/agent-tokens/:id`, `/api/agent/activity` GET (`?limit=`), `DELETE` (clear own log), `GET /api/export`,
`/api/events` (SSE), decks/cards/review/quizzes/import/attempts/grading/stats/latex/ui-context
as before. Shared library: `GET /api/shared/quizzes`, `GET /api/shared/quizzes/:id`,
`GET /api/shared/status?quiz_id=`, `POST /api/shared/quizzes` (publish/republish),
`DELETE /api/shared/quizzes/:id`, `POST /api/shared/quizzes/:id/import`. `POST /mcp` is the
MCP endpoint (bearer auth, not a cookie route).

## Tests

`bun test`: scope/userdb, vault primitives (RFC 5869 KATs), auth, HTTP auth/security,
hardening regressions from the adversarial review (`test/hardening.test.ts` — MCP subkey
zeroing, SSE session recheck, invite validation before scrypt, constant-time hash lookups),
MCP parity/auth + tool snapshot, encryption canary + column coverage, export round trip,
migration, shared-library plaintext/import boundary (`test/shared.test.ts`) and its XSS pin
(`test/share-xss.test.ts`), pending-chip state machine (`test/pending.test.ts`), shell-menu
sync (`test/shell-menu.test.ts`), plus the run-3 audit suites (`test/journal.test.ts`, `test/backup.test.ts`, `test/restore.test.ts`) and the original smoke/http/context/schedule/markdown suites.
(The tracked `test/fixtures/mcp-tools.phase0.json` is no longer referenced by any test; the
snapshot above is the pinned one.)
Gate: `bun run typecheck && bun test && bun audit` (verified green: 226 tests / 22 files). No linter configured.
