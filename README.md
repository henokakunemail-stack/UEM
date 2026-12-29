# UEM - Endpoint Management

Node.js endpoint-management (RMM) server in the ManageEngine Desktop Central mould: a single Node process that inventories Windows machines through a pull-based agent, groups them by live criteria, evaluates policy compliance, pushes software deployments, OS patches and scripts through an in-database job queue, alerts on fleet health, relays remote-control traffic, and serves a static operator console.

## Feature set

- Hardware and software inventory, three-level model (title -> version -> per-machine install), matching fleetdm/fleet.
- Dynamic groups whose membership the server reconciles rather than trusts.
- Policy and compliance evaluation with an explicit `no_answer` state for silent machines (Rudder/Foreman model).
- Package upload with SHA-256 content addressing, patch catalog with an approval gate.
- PowerShell/cmd/batch scripting through a job queue.
- Remote control: session lifecycle plus an SSE + POST relay transport.
- Prometheus metrics on `/metrics`.
- Directory (AD-shaped) user and group read API, plus an LDAP directory connector.
- Alerting with dedupe windows, and an audit log.

One runtime dependency (`pg`), used only in PostgreSQL mode.

## Prerequisites

- Node.js >= 22 (`engines.node`); developed and verified on v24.20.0.
- Windows 10/11 on every managed machine. The agent shells out to `powershell.exe` and reads CIM and the registry; there is no cross-platform agent.
- PostgreSQL 16 for production. Optional: the default driver is SQLite (`node:sqlite`, built in).
- A TLS certificate and key if you terminate TLS in-process.
- WiX Toolset v3 to build the agent MSI. Optional; the script-based install needs nothing.

## Quick start (Windows PowerShell)

### PostgreSQL (production)

```powershell
cd d:\Henok\Projects\UEM
npm.cmd install
$env:PORT = '8931'
$env:DB_DRIVER = 'postgres'
$env:DATABASE_URL = 'postgres://uem_app:<password>@127.0.0.1:5432/uem_app'
$env:PG_POOL_MAX = '10'
$env:ADMIN_PASSWORD = 'choose-a-12-plus-char-secret'
node server.js
```

This is the deployment target, so it is the default path here. The database and its role must
already exist; `src/db.js` creates tables, not databases. See `docs/RUNBOOK.md` for the
`createdb` and `CREATE ROLE` commands — that gap is the single most common first-run failure.
`UEM_RESET_SCHEMA=1` (PostgreSQL only) drops and recreates the `public` schema at boot. Never
set it against a database you care about.

### SQLite (development)

Zero setup, no database to provision, and one fewer dependency in play:

```powershell
cd d:\Henok\Projects\UEM
npm.cmd install
$env:PORT = '8931'
$env:ADMIN_PASSWORD = 'choose-a-12-plus-char-secret'
node server.js
```

Migrations run on boot either way. The `admin` account is seeded with `ADMIN_PASSWORD` only when the `users` table is empty; a password shorter than 12 characters is a boot refusal, not a warning.

Health check:

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:8931/health'
```

> [!IMPORTANT]
> Windows reserves large blocks of the TCP port space. Bind a port outside every range listed by `netsh interface ipv4 show excludedportrange protocol=tcp`; 3111 is inside a reserved block on a default install and fails with EACCES. 8931 is used throughout this repository's tooling.

## Environment variables

### Server

| Variable | Default | Purpose | Required in production |
|---|---|---|---|
| `PORT` | `3000` | TCP listen port. | Yes |
| `HOST` | `127.0.0.1` | Listen address. Use `0.0.0.0` for remote agents and operators. | Yes |
| `DB_DRIVER` | `sqlite` | `sqlite` or `postgres`. Read once at module load. | Yes |
| `DATABASE_URL` | none | Connection string. **No default — the process refuses to boot without it on the postgres driver** (`src/db.js`). There used to be a fallback to `postgres://postgres:postgres@…`, which meant a deploy that forgot this variable connected with a well-known credential instead of complaining. | Yes (postgres) |
| `PG_POOL_MAX` | `10` | `pg` pool size. | Recommended |
| `SQLITE_PATH` | `<repo>/uem.db` | SQLite file. | No |
| `ADMIN_PASSWORD` | none | Seed password for user `admin` when `users` is empty. Must be >= 12 characters. | Yes on first start |
| `UEM_RESET_SCHEMA` | unset | `1` drops and recreates the `public` schema before migrating. PostgreSQL only. | Never |
| `BACKGROUND_INTERVAL_MS` | `300000` | Interval of the background tick. | Yes |
| `OVERDUE_AFTER_MINUTES` | `5` | Minutes since `last_seen` before a machine is `overdue`. | Yes |
| `OFFLINE_AFTER_MINUTES` | `30` | Minutes since `last_seen` before a machine is `offline`. | Yes |
| `RATE_LIMIT` | on | `0` disables the in-process limiter entirely. | Keep enabled |
| `TLS_KEY` / `TLS_CERT` | unset | TLS key and certificate paths. Both must exist or TLS is skipped and the log reports `"tls":false`. | Yes, one pair |
| `HSTS` | off | `1` sends `Strict-Transport-Security`. | Yes over TLS |
| `COOKIE_SECURE` | off | `1` adds `Secure` to the session cookie. | Yes over TLS |
| `UEM_STORAGE_DIR` | `<cwd>/storage/packages` | Where uploaded packages are written, named by digest. | Yes |

### Metrics

| Variable | Default | Purpose |
|---|---|---|
| `METRICS_CACHE_MS` | `15000` | Scrape cache window, clamped to 0..600000. |
| `METRICS_DEADLINE_MS` | `3000` | Per-scrape collection deadline, clamped to 100..60000. Past it the scrape is reported partial. |

### Relay

| Variable | Default | Purpose |
|---|---|---|
| `RELAY_FRAME_CAP` | `65536` | Max bytes in one relayed frame. Much tighter than the shared 8MB body cap. |
| `RELAY_MAX_STREAMS` | `200` | Global concurrent SSE streams. |
| `RELAY_MAX_STREAMS_PER_SESSION` | `4` | Concurrent streams on one session. |
| `RELAY_HEARTBEAT_MS` | `15000` | SSE comment heartbeat, doubling as the liveness re-check period. |
| `RELAY_AGENT_STALE_MS` | `120000` | Agent silence after which the operator stream is closed with `agent-unreachable`. |
| `RELAY_PENDING_CAP` | `256` | Frames queued for an agent that is not collecting. |
| `RELAY_BUFFER` | `512` | Frames retained per session for cursor replay. |

### Directory (LDAP)

| Variable | Default | Purpose |
|---|---|---|
| `DIRECTORY_KEY` | none | Required to store an LDAP bind password. Without it the API refuses to save one rather than falling back to plaintext. |

### Agent

| Variable | Default | Purpose |
|---|---|---|
| `UEM_SERVER` | `http://127.0.0.1:3000` | Base URL of the API server. |
| `UEM_STATE_DIR` | `<agent dir>/.state` | Holds `agent.json` (credential) and `downloads/`. |
| `UEM_ENROLLMENT_TOKEN` | none | One-use enrollment token, used when no credential is on disk. |
| `UEM_AGENT_TIMEOUT_MS` | `300000` | Per-request timeout. Inventory uploads are slow. |
| `UEM_RELAY_INTERVAL_MS` | `5000` | Relay poll gap while a session is active. |
| `UEM_RELAY_TIMEOUT_MS` | `30000` | Relay per-request timeout. |

### Test and tooling only

| Variable | Default | Purpose |
|---|---|---|
| `UEM_PG_ADMIN_URL` | *(none — required)* | Maintenance connection used to create per-file test databases. No default: the password this used to hardcode is compromised and must be rotated. |
| `UEM_PSQL` | `C:\Program Files\PostgreSQL\16\bin\psql.exe` | Path to `psql.exe`, used by `tests/run-pg.mjs` to create and drop test databases. Set this if Postgres is installed elsewhere. |
| `UEM_TEST_DB_BASE` | `uem_test` | Prefix for per-test-file databases. |
| `TEST_TMPDIR` | temp dir | Scratch directory allocated by `tests/setup.mjs`. |

`AGENT_SHARED_SECRET` is set by `tests/setup.mjs` only. No server code reads it; enrollment is token-based. It is not a production setting.

### Running the tests

```powershell
# SQLite — fast, zero setup. This is what `npm test` runs.
$env:ADMIN_PASSWORD = 'choose-a-12-pluschar'
npm.cmd test

# PostgreSQL — the full cross-driver gate. One database per test file, run sequentially.
$env:UEM_PG_ADMIN_URL = 'postgres://postgres:<password>@127.0.0.1:5432/postgres'
node tests/run-pg.mjs
```

They are not interchangeable: `npm test` exercises only the `node:sqlite` path, and the
Postgres dialect (placeholder rewriting, `INT8` parsing, `FOR UPDATE`, transaction retry) is
covered by **neither** until `tests/run-pg.mjs` runs. The suite is `72 tests` on either driver.

Two further suites exist and are **not** part of `npm test`, because both need a running
server and — for the browser pass — a real Chrome. **Both require `UEM_LIVE_PASSWORD`**
(the admin password of that running server) and exit 1 without it. There is no default,
for the same reason the server will not invent a seed credential: a password literal in a
test harness is a committed credential, and because these log in as `admin` on every run,
a wrong one trips the 5-attempt lockout instead of failing clearly.

```powershell
$env:UEM_LIVE_PASSWORD = "<admin password of the running server>"
```

- `tests/live.mjs` drives the running server over HTTP exactly as the console does, against
  a real enrolled agent on this machine. It does **not** reset the schema or run in a
  transaction, so it proves what production does rather than what a fixture does. Takes
  ~20 minutes: the agent polls every 300s, so queued work legitimately waits a full cycle.
  Pass section names to run a subset, e.g. `node tests/live.mjs scripts alerts`.
- `tests/live-browser.mjs` drives the console in headless Chrome over the DevTools Protocol
  and asserts the things an API test is structurally blind to: that pages render, that
  click handlers work, and that no uncaught exception occurs.

`scripts/smoke.ps1` talks HTTP to an already-running server and does not choose a driver, so
a smoke run only covers Postgres if the server it is pointed at was *started* with
`DB_DRIVER=postgres`. Set `UEM_SMOKE_BASE` to point it at a non-default port:

```powershell
$env:UEM_SMOKE_BASE = 'http://127.0.0.1:8931'
powershell -File scripts\smoke.ps1
```

Rate limit budgets when enabled: `POST /api/login` 10/60s, `/api/*` 600/60s, `/api/agent/*` 1200/60s, keyed by client IP. `clientIp()` trusts the leftmost `x-forwarded-for` entry, so the app must not be directly reachable when a proxy sets that header.

## Roles

`ROLES = { admin: 3, operator: 2, viewer: 1 }`. The gate is a central table in `server.js` keyed on (method, longest matching prefix). Anything under `/api` with no matching rule defaults to **admin**, and `buildRouter()` throws at boot if any route ends up with no policy at all, so a new route cannot silently ship unguarded.

| Role | Can do |
|---|---|
| viewer | Every `GET` under `/api`, plus `GET /metrics`. |
| operator | Everything a viewer can, plus create and edit: groups, computers, deployments, scripts, packages, patches, policies, and the remote relay stream. |
| admin | Everything operator can, plus every `DELETE`, running scripts, policy edits, alert-rule management, directory group edits, session purge, and user administration. |

Deliberate separations: authoring a script is operator, executing it is admin; a viewer may list remote sessions but not open a relay stream into one.

`/api/agent/*` is excluded from the role table. Those routes authenticate with the per-agent credential, and a logged-in operator's session is never accepted there.

## API surface

| Resource | Routes |
|---|---|
| health | `GET /health` (public) |
| metrics | `GET /metrics` |
| auth | `POST /api/login`, `POST /api/logout` (public); `GET /api/me`; `GET|POST /api/users`; `POST /api/users/:id/password`; `PATCH|DELETE /api/users/:id`; `POST /api/me/password`; `POST /api/sessions/purge` |
| enrollment | `GET|POST /api/enrollment-tokens`; `DELETE /api/enrollment-tokens/:token` |
| inventory | `GET /api/computers`; `GET|PATCH /api/computers/:id`; `POST /api/computers/:id/decommission`; `POST /api/computers/:id/agent/revoke`; `GET /api/software`; `GET /api/software/:id`; `GET /api/groups`; `GET|PATCH|DELETE /api/groups/:id`; `POST /api/groups` |
| agent | `POST /api/agent/enroll`; `POST /api/agent/heartbeat`; `GET /api/agent/jobs`; `POST /api/agent/jobs/:id/state`; `GET /api/agent/remote-sessions`; `POST /api/agent/remote-sessions/:id/state`; `GET /api/agent/remote-sessions/:id/relay`; `POST /api/agent/remote-sessions/:id/relay` |
| deploy | `GET /api/packages`; `GET /api/packages/:id`; `GET /api/packages/:id/file`; `POST|DELETE /api/packages`; `GET /api/deployments`; `GET /api/deployments/:id`; `POST /api/deployments`; `GET|POST /api/patches`; `GET /api/patches/:id`; `POST /api/patches/:id/deploy` |
| scripting | `GET|POST /api/scripts`; `GET /api/scripts/:id`; `POST /api/scripts/:id/run`; `GET /api/script-runs`; `GET /api/script-runs/:id` |
| policies | `GET /api/policies`; `GET /api/policies/compliance`; `GET /api/policies/:id`; `POST /api/policies`; `PATCH|DELETE /api/policies/:id`; `POST /api/policies/:id/evaluate`; `POST /api/policy-rules`; `DELETE /api/policy-rules/:id`; `GET /api/policy-rules/:id/report` |
| alerts | `GET|POST /api/alert-rules`; `PATCH|DELETE /api/alert-rules/:id`; `GET /api/alerts`; `POST /api/alerts/:id/ack`; `POST /api/alerts/test` |
| reports | `GET /api/reports/dashboard`; `GET /api/reports/audit` |
| directory | `GET /api/directory/users`; `GET|POST /api/directory/groups`; `GET|DELETE /api/directory/groups/:id`; `GET|POST /api/directory-sync/sources`; `GET /api/directory-sync/sources/:id`; `POST /api/directory-sync/preview`; `POST /api/directory-sync/sources/:id/sync` |
| remote control | `GET|POST /api/remote-sessions`; `POST /api/remote-sessions/:id/end`; `GET /api/remote-sessions/:id/stream` (SSE); `POST /api/remote-sessions/:id/input` |

## Agent deployment

Enrollment is token-based, one machine per token, because a fleet-wide shared secret cannot be revoked for a single stolen machine.

1. As admin, `POST /api/enrollment-tokens` with `{ "label": "...", "maxUses": 1, "expiresInHours": 24 }`. The token is returned exactly once.
2. On the target machine:

```powershell
$env:UEM_SERVER = 'https://uem.example.internal:8931'
node agent\agent.mjs --enroll <token>
node agent\agent.mjs          # long-running loop
node agent\agent.mjs --once   # single cycle, for validation
```

`POST /api/agent/enroll` accepts `{ enrollmentToken, hostname }`, consumes one use of the token, and returns `201 { computerId, agentToken, cadence }`. The agent stores `agentToken` in `agent\.state\agent.json` and presents it as `x-agent-token` on every later request. Revoke one machine with `POST /api/computers/:id/agent/revoke`.

Automated deployment is in [`packaging/`](file:///d:/Henok/Projects/UEM/packaging/README.md): a WiX MSI, an idempotent PowerShell installer, a GPO procedure, and an in-box C# service host. See the packaging README for the exact silent-install command lines.

> [!NOTE]
> `sc create` pointing at `node.exe` produces a service that fails with error 1053. The Windows Service Control Manager only starts a process that calls `StartServiceCtrlDispatcher`, which `node.exe` never does. The packaging therefore ships a small C# host that launches the agent, compiled with the in-box `csc.exe` from .NET Framework, so no new build dependency is introduced.

What the agent collects: hostname, FQDN, OS, version, build, manufacturer, model, serial, CPU, RAM, disk and last user from CIM on every pass; physical components (memory, disk, display, network, BIOS, motherboard) when hardware inventory is due; installed software from both 64-bit and 32-bit uninstall registry hives when software inventory is due. Cadence is server-pushed on every heartbeat, with a 30-second floor, so one machine can be retuned without redeploying its agent.

## Remote control relay

Session lifecycle is owned by `/api/remote-sessions`. The relay moves bytes:

- `GET /api/remote-sessions/:id/stream` (SSE) to the operator's browser. Operator role, plus ownership: the session initiator or any admin.
- `POST /api/remote-sessions/:id/input` for operator keystrokes and frames, capped at `RELAY_FRAME_CAP` bytes.
- `GET /api/agent/remote-sessions/:id/relay` for the agent long-poll, authenticated by that machine's own agent credential.
- `POST /api/agent/remote-sessions/:id/relay` for agent screen frames.

Every frame carries a monotonic per-session sequence number, and `Last-Event-ID` or `?cursor=` replays from a bounded buffer. Authorization is re-checked before every delivery, so ending a session stops the stream within one heartbeat. Keystroke and screen contents are never logged or audited; only lengths and metadata are recorded.

> [!WARNING]
> The replay buffer is in-memory and per-process. It does not survive a server restart and is not shared between nodes. A reconnect after a restart starts from whatever the process still holds. Durable relay state belongs in postgres once a second node or a hard restart guarantee is required.

> [!IMPORTANT]
> **The stock agent does not drive the relay.** `agent/relay.mjs` is a library, not part of
> the agent loop: `agent/agent.mjs` never imports it, and the heartbeat response carries no
> active-session id, so a machine has no way to learn a session was opened for it. As shipped,
> a remote session can be created, accepted and streamed to in the console, and the operator's
> view stays empty — the agent is simply not there to answer. The only end-to-end path that
> works today is the transport itself, exercised by tests and by posting frames as the agent.
> Either wire `relayOnce` into the agent loop and have the heartbeat return the active session,
> or accept that remote control is a transport with no client.

## Testing

```powershell
npm.cmd test              # sqlite
npm.cmd run test:pg       # postgres, one database per test file
npm.cmd run migrate:check # fail if an applied migration was edited
```

`tests/setup.mjs` points `SQLITE_PATH` at a fresh temp file and sets `RATE_LIMIT=0`. The PostgreSQL runner shells out to `C:\Program Files\PostgreSQL\16\bin\psql.exe`; override its maintenance URL with `UEM_PG_ADMIN_URL` if yours differs.

## Migrations

```powershell
npm.cmd run migrate         # status: versions, applied, reversible, checksum
npm.cmd run migrate:up      # apply pending (idempotent)
npm.cmd run migrate:down 1  # roll back the newest reversible migration
node scripts/migrate.mjs down 2 --force   # roll back past 0001, dropping every table
```

Every `NNNN_name.sql` has a paired `NNNN_name.down.sql`. Rolling back 0001 drops every table and refuses to run without `--force`. The runner verifies each applied migration's checksum against its file at boot and refuses to start on drift: an applied migration that was later edited is silently skipped by version number alone, so the database keeps the old shape while the code expects the new one.

## Database schema overview

33 domain tables plus `schema_migrations` — 34 in total, verified against both drivers
(`SELECT count(*) FROM pg_tables WHERE schemaname='public'` and `sqlite_master` both
return 34; the two schemas are kept identical):

`users`, `sessions`, `audit_log`, `enrollment_tokens`, `computers`, `agents`, `hardware`, `software_titles`, `software`, `computer_software`, `software_title_counts`, `dynamic_groups`, `dynamic_group_members`, `job_queue`, `packages`, `deployments`, `deployment_targets`, `patches`, `patch_targets`, `scripts`, `script_runs`, `policies`, `policy_rules`, `policy_evaluations`, `ad_users`, `ad_groups`, `ad_group_members`, `logon_scripts`, `remote_sessions`, `alert_rules`, `alerts`.

Conventions: timestamps are TEXT holding ISO8601 UTC; booleans are INTEGER 0/1; soft delete uses `deleted_at`, hard delete uses `ON DELETE CASCADE`; join tables use a composite primary key.

Migration 0002 adds `computers.inventory_interval_s`, `computers.software_interval_s`, `agents.last_inventory_at`, `agents.last_software_at`.

## Security notes

- Passwords hashed with scrypt, random per-user salt, compared with `timingSafeEqual`. Unknown usernames are verified against a decoy so a missing account and a wrong password take the same time.
- Five failed logins lock the account for 15 minutes; the lock is audited.
- Sessions are 256-bit random tokens in a database table, 8-hour TTL, cookie `HttpOnly; SameSite=Strict; Path=/`, `Secure` when `COOKIE_SECURE=1`. Password change, reset and deactivation all delete that user's sessions.
- The role gate is central, not per-handler, with a boot-time assertion that every route has a policy.
- Rate limiting runs before any credential work, so a brute-force attempt costs a map lookup rather than a scrypt hash.
- Path traversal is rejected on the raw URL before `new URL()` parses it; the static handler independently verifies the resolved path stays inside `public/`.
- Security headers applied centrally to every response, including a strict CSP with no inline script.
- TLS terminates in-process, with HSTS and the Secure cookie available behind it.
- Every mutation is written to `audit_log`.
- Package uploads are capped, hashed while streaming, stored under their digest, and re-verified by the agent before execution.
- The relay caps per-frame size, caps concurrent streams, bounds replay memory, and never records input contents.

## Known limitations

- Single node by design. Rate-limit counters and the relay buffer are per-process; a second node multiplies the effective limit and splits relay state.
- SQLite mode is a single-writer store, not intended for large fleets.
- No multi-tenancy. One console, one `users` table, no per-organisation scoping.
- `POST /api/me/password` has no rule in the role table and falls through to the admin default, so only admins can change their own password.
- Down-migrations drop objects; they do not restore data. Take a `pg_dump` before any rollback.
- The metrics duration histogram is computed in JS over the most recent 500 runs, not by a SQL percentile.
- The metrics scrape deadline stops waiting on a query; it does not cancel it.
- `logon_scripts` has no routes.
- The `service` policy check always reports `no_answer`; the agent collects no service state.
- Script execution is arbitrary code as the agent's user, with no allowlist. Deploy agents only to machines you control.
- **Remote control has no agent client.** See the note under [Remote control relay](#remote-control-relay): `agent/relay.mjs` is never imported by `agent/agent.mjs`, and the heartbeat does not tell a machine it has an active session, so a live session shows an empty screen. `sendFrame` is a caller-supplied callback with no implementation in the repo.
- `agent/agent.mjs` runs as whatever user starts it. There is no service wrapper, so it does not survive a reboot without external supervision.
