# ministudyui

A quiet study app for decks, spaced repetition, quizzes, attempts, grading and stats —
now with **per-user encryption**, invite-only multi-user accounts, MCP over Streamable
HTTP, and a **shared quiz library**. One Bun process serves the web UI/API and `/mcp`;
all domain logic lives in shared "boxes". All state lives under `DATA_DIR` (default
`<repo>/data`).

## Quick start (owner)

```sh
git switch encrypted-multiuser
bun install
bun run seed                    # creates <DATA_DIR>/auth.db, no users
bun run migrate:legacy -- --user <your-name>   # prompts for a passphrase; prints recovery key ONCE
bun run start                   # http://127.0.0.1:3000
```

Open the URL. On first boot the Setup screen also offers to create the first account and
shows the recovery key once. The first user is the admin. If you have no legacy data, use
the Setup screen (or `bun run user create --user <name>`) instead of `migrate:legacy`.

**Save the recovery key offline.** It is the only way back if you lose your passphrase.
Losing both means your data cannot be recovered. The registration screen says this plainly.

### What is stored

```mermaid
erDiagram
    USERS ||--o{ KEY_WRAPS : owns
    USERS ||--o{ AGENT_TOKENS : owns
    USERS ||--o{ INVITES : creates
    USERS ||--|| USER_DB : has
    USERS {
      int id PK
      string username
      bool is_admin
      string recovery_id
      string disabled_at
    }
    KEY_WRAPS {
      string kind "passphrase|recovery"
      string wrap "enc1 AES-GCM of DEK"
      string salt
      int N
      int r
      int p
    }
    AGENT_TOKENS {
      string token_id PK
      string wrap "enc1 of enc+idx subkeys"
      string mode "read|write"
      string label
      string revoked_at
    }
    INVITES {
      string code_hash
      string expires_at
      string used_by
    }
    USER_DB {
      string file "users/<id>.db"
      int user_version "6"
    }
```

`auth.db` holds identities, wrapped keys, invite hashes and token wraps — never study
content or unwrapped keys. Each `users/<id>.db` holds that user's decks, cards, SRS state,
quizzes, questions, attempts and answers; its `user_version` is 6.

`shared.db` is the deliberate exception: it is **plaintext** and contains only quiz
snapshots their owners explicitly published. From a quiz page choose **Share** to copy
the quiz, its questions, answers and explanations there; other signed-in users can preview
and **Import** it into their own encrypted library. Later private edits leave the shared
copy unchanged until you republish (the quiz page shows an “update available” badge).
Only the publisher can unpublish; admins can remove any snapshot. Deleting an account also
removes its snapshots. The shared library lives at `#/shared` and is available through
MCP tools `shared_quiz_{list,get,publish,unpublish,import}`.

### Key hierarchy

```mermaid
flowchart TD
    P[Passphrase] -->|scrypt N=2^17 r=8 p=1 + salt| KEK1[passphrase KEK]
    R[Recovery key 256-bit] -->|HKDF + salt| KEK2[recovery KEK]
    T[Agent secret 256-bit] -->|HKDF + salt| KEK3[agent KEK]
    KEK1 --> W1[wrap DEK]
    KEK2 --> W2[wrap DEK]
    KEK3 --> W3[wrap subkeys]
    W1 --> DEK[DEK 32 random bytes]
    W2 --> DEK
    DEK -->|HKDF-SHA256 subkeys| ENC[enc: AES-256-GCM field key]
    DEK -->|HKDF-SHA256 subkeys| IDX[idx: HMAC blind-index key]
    ENC --> C[enc1: nonce+ct+tag, AAD table.column]
    IDX --> N[name_key hex for deck uniqueness]
```

Passphrase change and recovery reset only **rewrap the DEK**; no data is re-encrypted.
Ciphertext is versioned (`enc1:`). Subkeys are derived with HKDF-SHA256; there is no custom
cryptography — only `node:crypto` primitives.

## Run the web app

```sh
bun run start
# edit-time: bun run dev (server --watch + SCSS watch)
```

`web/css/` and `web/og-image.png` are generated and gitignored; SCSS in `web/scss/` is the
source. `bun run start` builds brand assets but not CSS — build it once with
`bunx sass web/scss:web/css --no-source-map` or use `bun run dev`. `web/messages.json` holds
user-facing copy. Content renders Markdown with raw HTML escaped, links restricted to
http(s)/mailto, and LaTeX via KaTeX.

## Accounts, invites and admin

- **First run:** Setup creates the first user (admin) and shows the recovery key once.
- **More users:** admin panel → *create invite* → copyable link. Registration is
  invite-only (`POST /api/auth/register`); there is no open-registration flag. Invites are
  single-use, expire, and are stored only as a hash.
- **Admin panel** (admins only): list users, disable/enable/delete. Admins manage accounts
  but **cannot read another user's content or keys**. Disabling invalidates sessions and
  agent tokens. Deleting a user removes their DB file and wraps.
- **CLI:** `bun run user list|create|passwd|recovery-reset|invite-create|invite-list|
  disable|enable|delete|token-create|token-list|token-revoke|export`. Secrets use hidden
  prompts; `MINISTUDY_PASSPHRASE` is accepted for non-interactive use.

Login is throttled per username and per IP with identical errors for unknown users and
wrong passphrases (a dummy KDF equalizes timing). Passwords must be at least 10 characters;
there are no composition rules. Sessions live in memory only (sliding
`SESSION_TTL_MINUTES`, default 720); a restart logs everyone out. `ms_session` is
`HttpOnly; SameSite=Strict; Path=/`, and adds `Secure` when `PUBLIC_ORIGIN` is https.

## Connect an MCP client

MCP is served from the same process at `/mcp` (stateless Streamable HTTP, JSON responses).
A web-session cookie does not authenticate it. Two bearer credentials work:
**OAuth 2.1** (for connector clients like Claude, ChatGPT and Gemini — see below) and
**agent tokens** (`msk_…`, unchanged header flow). Create an agent token
in the web UI (*Agent* tab) or via
`bun run user token-create --user <name> --label <label> [--read-only]`. Prefer **read-only**:
card text is untrusted input to an LLM. The token is shown once; only its wrap is stored.

```mermaid
sequenceDiagram
    participant C as MCP client
    participant S as /mcp (Hono)
    participant A as auth box
    participant V as vault
    participant B as box + user DB
    C->>S: POST /mcp + Authorization: Bearer msk_id.secret
    S->>S: Host/Origin checks, per-IP throttle
    S->>A: unlockWithAgentToken(token)
    A->>V: HKDF KEK, AES-GCM unwrap of subkeys
    V-->>A: enc/idx subkeys (zeroed in finally)
    A-->>S: {userId, mode, keys}
    S->>B: scope.run(ctx, transport.handleRequest)
    B-->>C: JSON-RPC result
```

OpenCode (v2 config, verified against installed v2.3.2 — uses `mcp.servers` and
`oauth: false` for header auth):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "ministudyui": {
        "type": "remote",
        "url": "http://127.0.0.1:3000/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer {env:MINISTUDY_AGENT_TOKEN}" }
      }
    }
  }
}
```

The repo's `opencode.json` is already set up for local dev this way. For another client,
Claude Code style (verify flags against current docs):

```sh
claude mcp add --transport http ministudyui https://study.example.com/mcp \
  --header "Authorization: Bearer $MINISTUDY_AGENT_TOKEN"
```

`/mcp` validates `Origin` when present (DNS-rebinding defense), never accepts tokens in
URLs, has a body-size cap and failed-auth throttling, and returns 401 with
`WWW-Authenticate: Bearer` on any auth failure (plus OAuth discovery parameters when
OAuth is enabled). `GET`/`DELETE` return 405. Read-only tokens
do not even register mutating tools.

### OAuth connectors (Claude, ChatGPT, Gemini)

OAuth 2.1 with opaque access tokens and PKCE (S256) is built in, so these clients can
connect without a pasted `msk_` token:

- **Claude** (claude.ai / Desktop / Cowork custom connector, or Claude Code): add a
  custom remote connector with URL `https://<host>/mcp` and choose OAuth. Claude
  discovers metadata, registers dynamically (DCR) and protects the flow with PKCE.
  For Claude Code on this machine, loopback redirects (`http://localhost/callback`)
  work against a local server too.
- **ChatGPT** (developer mode connector): enter the server URL, choose OAuth. DCR
  registers ChatGPT automatically; alternatively create a predefined client with
  `bun run user oauth-client-create --label chatgpt --redirect-uri <uri>` and paste
  its `client_id`/`client_secret`.
- **Gemini** (custom app / Developer Mode, or Gemini Enterprise): use DCR when
  offered, or paste a manual client from
  `bun run user oauth-client-create --label gemini --redirect-uri <uri>`.
  The Gemini Enterprise redirect URI is
  `https://vertexaisearch.cloud.google.com/oauth-redirect`.

Scopes are `ministudy.read`, `ministudy.write` and `offline_access`. The consent
screen shows the app's requested name and — importantly — the redirect host you will
be sent to; you can downgrade write to read-only there.

Public connector use needs a **public HTTPS origin**: set `PUBLIC_ORIGIN=https://<host>`
(behind your TLS terminator) so discovery metadata, `iss` values and redirect checks
all agree. On `http://localhost` everything also works for local testing. If
`PUBLIC_ORIGIN` is set but invalid, OAuth disables itself fail-closed and the boot
log says so. Set `OAUTH_ENABLED=0` to turn OAuth off entirely (`msk_` tokens keep
working), or `OAUTH_DCR_ENABLED=0` to require manually provisioned clients.

Revoke an app any time in the web UI under *Agent → Connected apps*; revoking
kills its access and refresh tokens immediately. Disabling or deleting an account
does the same. The *Agent* tab also has copy-paste setup steps for Claude,
ChatGPT, and Gemini web, and an activity log: every MCP tool call records only
the tool name, client, time, and result (never card text or prompts), keeping
the last 500 calls per account.

### Request/scope flow for the web UI

```mermaid
sequenceDiagram
    participant Browser
    participant App as Hono /api
    participant Session as session.ts
    participant Auth as auth box
    participant Scope as scope (ALS)
    participant Box as library/study/attempts
    Browser->>App: POST /api/auth/login (passphrase in JSON body only)
    App->>Auth: login(username, passphrase, ip)
    Auth-->>App: {userId, keys}
    App->>Session: create session (keys in memory only)
    App-->>Browser: Set-Cookie ms_session (HttpOnly, SameSite=Strict)
    Browser->>App: /api/... + cookie
    App->>Session: resolve session + check disabled
    App->>Scope: scope.run({userId, db, keys}, next)
    Scope->>Box: box function
    Box->>Box: vault.seal/open with request keys
    Box-->>Browser: JSON (decrypted content)
```

A 401 from any API call shows the auth gate, closes SSE and clears UI state.

## Hosting for others

Defaults are localhost-only and safe. To expose the app, terminate TLS at a reverse proxy
in front of it and set `PUBLIC_ORIGIN` to the external https URL (it must be a valid
https origin; an invalid one disables OAuth fail-closed). The Docker Compose setup
publishes the port on `${APP_BIND_IP:-127.0.0.1}` (loopback by default) — the container
still binds `0.0.0.0` internally. If your reverse proxy runs on another host, set
`APP_BIND_IP` to this host's LAN IP in `.env` so the proxy can reach the published port;
never publish it on a public interface.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATA_DIR` | `<repo>/data` | Root for `auth.db`, `shared.db` and `users/`. |
| `PORT` | `3000` | HTTP port. |
| `BIND_HOST` | `127.0.0.1` | App bind address (bare-metal; Docker uses `APP_BIND_IP`). |
| `APP_BIND_IP` | `127.0.0.1` | Docker only: host address the Compose port is published on. |
| `PUBLIC_ORIGIN` | unset | External https origin; enables `Secure` + HSTS. |
| `ALLOWED_HOSTS` | localhost/127.0.0.1 + `PUBLIC_ORIGIN` host | Host allow-list. |
| `TRUST_PROXY` | unset | `1` = use `X-Forwarded-For` for throttling. The proxy must *append* the address it observed; client-supplied entries are ignored. |
| `OAUTH_DCR_ENABLED` | on (code) / `0` in `.env.example` | `0` = no dynamic client registration; provision clients with `bun run user oauth-client-create`. |
| `SESSION_TTL_MINUTES` | `720` | Sliding session idle TTL. |
| `MAX_USER_DB_MB` | `512` | Per-user DB write cap. |
| `MAX_SHARED_DB_MB` | `64` | Shared library write cap. |
| `MAX_SHARED_QUIZZES_PER_USER` | `100` | Published snapshots per user. |
| `BACKUP_KEEP` | `14` | Backup directories retained. |
| `MAX_OPEN_USER_DBS` | `32` | LRU cap for open user DB handles. |

**Caddy** (example; set `PUBLIC_ORIGIN=https://study.example.com` and `TRUST_PROXY=1`):

```caddyfile
study.example.com {
  reverse_proxy 127.0.0.1:3000 {
    flush_interval -1
    transport http {
      read_timeout  300s
      write_timeout 300s
    }
  }
}
```

`flush_interval -1` is important for the SSE event stream. Alternatively, **Tailscale**
(put the app on a private tailnet and use the tailnet hostname in `PUBLIC_ORIGIN` and
`ALLOWED_HOSTS`) or **Cloudflare Tunnel** (`cloudflared tunnel --url http://127.0.0.1:3000`,
with the public hostname in `PUBLIC_ORIGIN`) avoid exposing a public port. Never expose the
app directly without TLS.

### Backups and restore

```sh
bun run backup     # VACUUM INTO <DATA_DIR>/backups/<timestamp>/{auth.db,shared.db,users/*.db,manifest.json}
bun run restore --from <DATA_DIR>/backups/<timestamp>   # offline; server must be stopped
```

Schedule `bun run backup` with cron. `BACKUP_KEEP` (default 14) prunes old directories.
Each backup directory (mode `0700`, files `0600`) carries a `manifest.json` with the
sha256 of every file, the schema versions, and the lifecycle-journal range it covers;
if account activity moved during the snapshot the manifest is marked `mixed` and the
restore refuses it without `--force`.

Account lifecycle events (disables, deletions, passphrase rotations, token and grant
revocations, invite use, shared unpublishes) are journaled append-only to
`<DATA_DIR>/state/lifecycle.jsonl` *before* they commit. That file is deliberately
**not** part of a backup: restoring replaces the databases, then replays the journal
on top, so accounts deleted or disabled after the snapshot stay deleted or disabled,
and databases created after the snapshot are removed. Deleted accounts stay deleted —
that is the point of the journal. To restore: stop the server, run
`bun run restore --from <backup-dir>`, then start the server again (it replays any
remaining journal events at boot) and verify with `bun run user list`. Backups contain
ciphertext for content, but `auth.db` contains wrapped keys and invite/token metadata
— protect the backup files too.

### Upgrading

Pull the branch, run `bun install`, `bun run seed` (idempotent) and `bun run start`.
User DB schema migrations are guarded and run when a user DB is opened; an old v1–v5 DB is
**not** auto-upgraded. If you are still on the pre-multiuser single DB, run the one-time
`bun run migrate:legacy -- --user <name> [--legacy <path>] [--dry-run]` on a copy first. It
backs up the legacy file, creates the user, imports all rows preserving ids/timestamps,
encrypts content, verifies counts/decryption/checksums and prints the recovery key once.
It never modifies or deletes the legacy file; after verifying, delete the legacy `.db`,
its `-wal`/`-shm`, and the pre-migration backup yourself. `--dry-run` touches only temp
files and is safe to try first.

## Security / threat model

**Protects:** study content at rest against disk or backup theft, other OS users, and
other app users. Every content column is AES-256-GCM encrypted with a per-user key that
exists unwrapped only in server memory while that user is logged in or an agent token is
being used. `auth.db` stores only wrapped keys, a recovery-id hash, invite hashes and
wrapped agent subkeys.

**Does not protect:** the server operator can technically access your data while you are
unlocked (the server decrypts on your behalf); anyone inspecting the running process can
too. Plaintext metadata is not encrypted: ids, positions, timestamps, SRS state and
`due_at`, ratings, counts, statuses and `decks.name_key` (a blind index, not the name).
An agent token lets its holder read and, in write mode, modify that user's data; the server
decrypts on its behalf, so treat tokens like passwords and prefer read-only — card text is
untrusted input to an LLM. Losing both your passphrase and recovery key means unrecoverable
data.

**Scale-out:** one synchronous SQLite file per user is sufficient well beyond this app's
scale (5–20 trusted users, hundreds would still be fine). All SQL stays behind the `store`
box, so a future port (e.g. Postgres) is contained. No custom crypto; primitives are
`node:crypto` only. Passkeys/WebAuthn are out of scope — passphrase-derived keys are the
design and a possible future addition.

## Tests

```sh
bun run typecheck && bun test
```

The suite includes RFC 5869 HKDF known-answer vectors, AES-GCM tamper/nonce tests,
constant-time comparisons, a canary scan of raw DB bytes (DB + WAL + `auth.db`), a TEXT
column coverage check, scope-leak and throttling tests, HTTP/MCP auth matrices, an
export/import round trip, and the legacy migration test. No linter is configured; strict
TypeScript and tests are the gate.
