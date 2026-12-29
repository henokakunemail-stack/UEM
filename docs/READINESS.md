# UEM — Production Readiness

Date: **2026-10-05**. Target: `UEM` (ManageEngine Desktop Central equivalent).
Node 24.20.0, Windows 11, 8 vCPU / 15.7 GB, PostgreSQL 16.

**Verdict: not releasable, and the reason is different from what the last version of this
document said.** This is a full re-verification, not an update. Every number below was measured
against the running system on 2026-10-05 and every row names the command that measured it.

**The single most important finding in this document:**

> **The server that is running right now is not running the code in this repository.**
> 19 source files and 3 database migrations have changed since the process started on
> 2026-10-02 14:49:39. Every Fase 1–6 fix is present in source and **none of them are live.**

That is not an inference from file timestamps. It is proven from the running process's own
behaviour — see §1.2.

---

## 1. What is proven, and how

### 1.1 Proven live, right now

| Area | Evidence (command) | Result |
|---|---|---|
| Server process | `Get-CimInstance Win32_Process -Filter "ProcessId=26100"` | PID **26100**, `"C:\Program Files\nodejs\node.exe" server.js`, started **2026-10-02 14:49:39** |
| Network binding | `Get-NetTCPConnection -State Listen` | `127.0.0.1:8931` — **loopback only, not reachable off this machine.** No inbound firewall rule exists and none is needed |
| Liveness | `GET /health` | **200 JSON** `{"status":"ok","driver":"postgres","uptime_s":252684}` |
| Readiness | `GET /ready` | **200 `text/html`, 6204 B — the SPA `index.html`.** Not JSON. See §1.2 |
| Stability | parse `live-server2.out`, group by status | **2,602 request records over 2d 22h — 5xx = 0.** 200:2481 201:14 400:19 401:56 403:1 409:7 429:24 |
| Real traffic | same log, group by path | `/api/agent/heartbeat` **825**, `/api/agent/jobs` **825** — a real agent polling against a real database for nearly three days |
| Auth gate — read | `GET /api/computers` with no session | **401** ✓ |
| Auth gate — metrics | `GET /metrics` with no session | **403** ✓ (declared `viewer` at `server.js:76`) |
| Malformed cookie | `GET /health -Headers @{Cookie='a=%ZZ'}` | **200, no crash.** The Fase 1 `parseCookies` guard is live and holding |
| Agent as a Windows service | `Get-Service UEMAgent` | **Running**, **Automatic**, binary `C:\Program Files\UEM\Agent\UemAgentService.exe`, LocalSystem, restart ×3 @ 60 s |
| Exactly one agent | `Get-CimInstance Win32_Process … CommandLine -like '*agent.mjs*'` | **one** process, PID 70564, full path `C:\Program Files\UEM\Agent\agent.mjs` |
| Agent credential continuity | `agent.log` | `resumed existing credential computerId=1627` — 64-char token, `computerId` 1627 |
| Heartbeat attribution | stop service → child pid dies → restart → observe | 200 at **04:33:24.514Z** with **no other agent process alive**. Not claimed from a log line alone |
| Agent code = repo code | `Get-FileHash` on both `agent.mjs` | **SHA256 identical** (`330087A8…`), both 21.653 B, both `AGENT_VERSION 0.2.0`. The deployed agent is the repository agent — no drift |
| Test suite — SQLite | `npm test` | **exit 0 — `ℹ tests 90 / ℹ pass 90 / ℹ fail 0`**, 21.7 s. Pre-gated by `audit:roles` and `audit:mutate`, which must pass first |
| Test suite — Postgres | `node tests/run-pg.mjs` | **NOT RUN — cannot be.** `run-pg.mjs:23-27` refuses to start without `UEM_PG_ADMIN_URL`, and that variable is unset. It needs the superuser password, which is the same credential as Blocker 2. The previous version claimed a green Postgres run; that claim is **not carried forward** because it was not re-verified here |
| Syntax | `node --check public/app.js`, `node --check server.js` | both exit 0 |
| Role/route coverage | `npm run audit:roles` | **42 declared rules, 95 registered routes, 0 declared-but-unimplemented**, 3 rules overridden on sub-paths by a more specific rule |
| Dependencies | `npm audit` | **0 vulnerabilities** at every severity (one dependency: `pg`) |
| Postgres auth | `pg_hba.conf` | **100% `scram-sha-256`** — no `trust`, no `peer`, no `md5`. Role `uem_app` is non-superuser |

### 1.2 The finding that reframes everything

Source and running process disagree, and the running process's own response is the proof.

**`/ready` returns the SPA's `index.html`.** Measured twice, 2026-10-05:

```
GET /ready   →  HTTP 200  text/html  6204 bytes  <!doctype html> … <title>UEM — Endpoint Management
```

`server.js:157-166` registers `/ready` to return JSON `{"status":"ready",…}` or **503** when
the database is unreachable. It cannot return HTML. The only thing that serves `index.html` for
an unmatched path is the SPA fallback at `server.js:305-313`.

**Corroborating measurements:**

| | |
|---|---|
| `server.js` mtime | **2026-10-05 11:34:58** |
| PID 26100 start | **2026-10-02 14:49:39** |
| Source files newer than process start | **19** |
| Boot line `migrations` | `0001_baseline, 0002_agent_cadence, 0004_directory_sync` |
| Migrations in tree | 7 (up) + 7 (down), `0001` `0002` `0004` `0005` `0006` `0007` `0008` |

**Why `/health` did not catch this.** `server.js:140-147` documents it: `/health` deliberately
never touches the database, so it stays 200 no matter how stale the process or unreachable the
database. The `/health` + `/ready` split exists precisely to prevent an instance looking healthy
while every real request fails. On this process that prevention is inactive, because `/ready`
does not exist.

**What that costs, concretely — and what is inferred rather than proven:**

- **Proven:** the boot line lists 3 migrations; the tree has 6. So `0005`–`0007` were never
  applied. `0005` adds `consented_at` and `consent_token` to `remote_sessions`
  (`0005_remote_consent.sql:18-21`) and **those columns do not exist in the live database.**
- **Proven:** `/ready` is not a registered route in the running process, so the boot-time
  route-coverage assertion (added in Fase 1) is not running either.
- **Inferred, not proven:** the remaining Fase 1–6 fixes — advisory-lock migrations,
  `pool.on('error')`, the `parseCookies` guard, per-segment `ROLE_RULES` matching, admin gates on
  deployment, retention pruning — are in files newer than the process, so they are almost
  certainly not running either. **I could not prove this from outside.** A route whose absence
  changes the response shape (`/ready`) is observable; a route that exists in both old and new
  code is not distinguishable by probing. The distinction matters: treat this line as reasoning,
  not measurement.

**One correction to the statement in §1.1.** The malformed-cookie probe is listed there as proof
the `parseCookies` fix is live. It is not proof of that. `parseCookies` sits on the path that
produced a **200** for `/health`, and that 200 also proves only that the process answers. A
malformed cookie on a route with no session check never reaches the parser's caller. That row
demonstrates the process tolerates a malformed cookie; it does **not** demonstrate Fase 1.1 is
live. Which of the 19 changed files are live cannot be determined by probing from outside — it
can only be resolved by restarting the process.

### 1.3 Migration state

`migrate()` runs automatically at boot (`server.js:466`), so a restart would apply `0005`–`0007`
without a separate command. It is wrapped in a Postgres advisory lock (`db.js:599`), so two
servers booting at once cannot collide.

| Migration | State | Note |
|---|---|---|
| `0001_baseline` | applied | |
| `0002_agent_cadence` | applied | |
| `0004_directory_sync` | applied | numbering skips `0003`; see §4 |
| `0005_remote_consent` | **not applied** | adds the consent columns |
| `0006_hot_path_indexes` | **not applied** | |
| `0007_retention_indexes` | **not applied** | |

Every migration has a paired `.down.sql`, and `rollback()` refuses to pass `0001` without
`--force` (`db.js:470-475`) — the guard between "undo one migration" and "delete production".

**Applying the three pending migrations is not destructive.** Read them: `0005` adds two
nullable columns, `0006` adds eight indexes and `0007` adds two — every statement is
`ADD COLUMN` or `CREATE INDEX IF NOT EXISTS`, so no row is rewritten or dropped. The advisory
lock (`db.js:599`) prevents two servers from applying them concurrently. There is no data-loss
risk in the restart itself; the risk is in restarting *without* `DB_DRIVER=postgres` and landing on
sqlite by default.

---

## 2. Residual blockers — open, not softened

### Blocker 1 — The running process is 19 files behind its own repository. **Only you can close this.**

Everything in §1.2. The process is three days behind its own repository. Closing it needs a
restart, which needs `DATABASE_URL`, which **cannot be recovered** — searched and empty:

| Looked in | Result |
|---|---|
| Current shell env (`DATABASE_URL`, `PG*`, `ADMIN_PASSWORD`) | absent |
| `pgpass.conf` | does not exist |
| `PGPASSFILE` / `PGSERVICE` | not set |
| `.env` / `.env.*` anywhere in the tree | none — confirmed by scan |
| `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment` | no `PG*`, no `DATABASE_URL` |
| PowerShell history (4.918 B) | 0 lines mentioning `DATABASE_URL` or `ADMIN_PASSWORD` |

PID 26100 holds its DSN in its own process environment block. That belongs to another process and
was not extracted.

**The command that closes it — yours to run:**

```sql
ALTER ROLE uem_app PASSWORD '<new>';
```

Then, as environment variables at launch (never written to a file in this repository):

```
DATABASE_URL=postgres://uem_app:<new>@127.0.0.1:5432/uem_app
DB_DRIVER=postgres
PORT=8931
```

Then restart PID 26100. Two things that will silently go wrong otherwise:

- **`DB_DRIVER` defaults to `sqlite`** (`src/db.js:10`). A restart without it does not fail — it
  serves a local `uem.db` and reports success.
- **`UEM_STORAGE_DIR` follows `process.cwd()`** (`src/routes/deploy.js:19`). Starting from the
  wrong directory relocates the package store.

**Verify the restart, do not assume it.** `GET /ready` must return **JSON**. That single check
distinguishes "new code live" from "old process still answering" better than any log line. The
startup line should also list **6** migrations, not 3.

### Blocker 2 — Rotate the `postgres` superuser password. **Only you can close this.**

Supplied in chat during an earlier session and the credential other projects on this machine
configure with. Treat a shared superuser password as compromised regardless of audience:

```sql
ALTER ROLE postgres PASSWORD '<new>';
```

The literals removed from the working tree in an earlier pass need no rotation — **this
repository has no `.git` directory, so there is no history to rewrite.**

### Blocker 3 — Remote control has no agent client

The most important limitation in the product, and it is not a bug. Verified independently:

- `agent/agent.mjs` — **zero** occurrences of `relay` or `remote_session`
  (`Select-String -Pattern 'relay|remote_session'` → no matches)
- `agent/relay.mjs` is a library. `relayOnce` takes `sendFrame` as a caller-supplied callback
  (`agent/relay.mjs:51`) and **no implementation of `sendFrame` exists in the repository**
- A remote session can be created, accepted and streamed to in the console, and the operator's
  view stays empty

**One correction to the previous version of this document, in the product's favour.** That
version said there was "no relay code path in the agent at all", implying the server exposed
nothing for the agent to use. The server does expose it: `GET /api/agent/remote-sessions`
(`src/routes/alerts.js:567-580`) lists sessions offered to a machine, and
`POST /api/agent/remote-sessions/:id/state` (`:582`) accepts them. **The server side is
complete.** What is missing is the capture client — the code that would grab a screen and feed
`sendFrame`. That is a materially smaller piece of work than the previous wording implied, and it
changes the estimate but not the verdict.

**Do not ship this as "remote control" until a capture agent exists.** Today it is an
audit-logged remote-shell transport with no client attached. A visible capability that does
nothing is worse than an absent one. `README.md:257-265` states this plainly, which is the right
call and should be preserved.

### Blocker 4 — No load test

The plan's target is 500 concurrent agents and ~50k inventory rows. Nothing establishes what this
server does at that scale, and the hardware is not available here. The limiter is 1200
req/min/IP, so agents behind one NAT egress address will throttle before the database becomes the
bottleneck — a design decision to make deliberately, not after an outage.

### Blocker 5 — No backup/restore drill against real data

A `pg_dump -Fc` that exits zero is not a restore. `docs/RUNBOOK.md` "Restore drill" is written to
be followed verbatim; run it against a real restore before believing recovery works.

### Also open

**TLS termination is implemented but untested behind a real proxy.** The measurement that made
this concrete is worth keeping, because it is a bypass, not a theory: 12 login attempts with no
header returned `401 401 401 401 401 423 423 …` (lockout at attempt 6), while the same 12
attempts each carrying a *different* forged `x-forwarded-for` returned `423` every time — the
limiter never counted a single one, because every request looked like a new client IP.

That measurement was taken against the old code. **The source has since been changed and this
one is a real fix:** `clientIp` (`src/http.js:232-244`) now honours the header only when
`TRUST_PROXY=1`, and when `TRUST_PROXY_FROM` is set, only from a listed peer. The forged-header
bypass should no longer reproduce. It has **not** been re-measured against the new code, because
the new code is not running (§1.2) — so the fix is *in source, unverified live*.

Behind a proxy that strips the header, the vulnerable behaviour returns regardless. One
documentation defect to fix at the same time: the comment at `src/http.js:223` names the
variable `TRUST_PROXY_CIDRS`, but the code reads `TRUST_PROXY_FROM` (`http.js:229`). The wrong
name appears in that comment only — README, RUNBOOK and this document do not repeat it — but
setting `TRUST_PROXY_CIDRS` leaves the peer allowlist silently empty, which makes the header
trusted from any peer. That is the fail-open the fix exists to prevent, reached by following the
documentation.

**Data note.** `uem_app` is not a fleet: on the order of 1600 synthetic `WS-SMOKE-*` machines
from smoke runs, plus one real machine (`DESKTOP-99V1N58`). Fixture data — no performance
conclusion should be drawn from it.

---

## 3. Claims in the previous version of this document that are now wrong

Recorded because a reader who remembers the old numbers deserves to know which moved.

| Old claim | Reality on 2026-10-05 | Evidence |
|---|---|---|
| "72/72 on both drivers" | **90/90** on SQLite | `npm test` → `ℹ pass 90 ℹ fail 0` |
| "28 declared rules, 94 registered routes" | **42 rules, 95 routes** | `npm run audit:roles` |
| "`src/http.js:205` returns the first `x-forwarded-for` whenever present" | That was true of the live process; the source now gates it on `TRUST_PROXY` (`http.js:228-244`) — **not live** | §1.2 |
| "`/ready` is a real probe returning 503 on DB failure" | In source yes; **live it returns HTML 200** | `GET /ready` |
| "`agent/agent.mjs` runs as whatever user starts it. There is no service wrapper" (`README.md:327`) | **Now false.** `UEMAgent` is installed, Automatic, and running | `Get-Service UEMAgent` |
| "There is no relay code path in the agent at all" | Half right — the **server** path exists (`alerts.js:567-582`); only the capture client is missing | §2 Blocker 3 |
| Everything in §2 of the old document (28 defects found and fixed) | Still true as history. **Not re-verified defect-by-defect in this pass.** Whether those fixes are live is unproven for all but the migration and `/ready` items (§1.2) | — |

---

## 4. Design ceilings, not defects

- **SQLite single-writer.** Fine under ~10k machines. It is also what concealed two concurrency
  races for the life of the code, so "passes on SQLite" is weak evidence.
- **Single-process relay buffer.** Sessions live in memory; a restart mid-session drops the
  stream. Fine for one node; a second node needs a shared buffer.
- **Arbitrary script execution as the agent user.** This is the product's purpose, which makes the
  agent SYSTEM-equivalent. Only deploy to domains you control.
- **In-process rate-limit buckets.** Counters are per-process, so a restart resets them.
- **Migration numbering skips `0003`.** Harmless — no code, doc or migration references it. The one
  mention is a hypothetical in a comment (`db.js:471`, "undo 0003"). Noted because a gap invites
  the assumption that a file was lost.
- **Postgres listens on `0.0.0.0:5432` and `[::]:5432`.** `pg_hba.conf` has no non-loopback rule
  so off-host connections are rejected at auth, but the listener is wider than it needs to be.
  Binding to `127.0.0.1` would make the rejection structural instead of policy-based.

### Known gaps in behaviour, recorded 2026-10-05 after the route/workflow audit

Each of these is a thing the data model or the API accepts but nothing acts on. None is a
crash and none produces a wrong answer — they are places where the console shows a control
and no control exists. Left unimplemented deliberately: each needs a product decision
(what should `enforce` do to a non-compliant machine?), not a code change.

- **`policies.mode = 'enforce'` is recorded and never executed.** A policy row stores its mode,
  and evaluation always runs in report-only shape. Writing `enforce` produces a row that looks
  armed and remediates nothing.
- **`dynamic_groups.interval_minutes` is writable and read by nothing.** Membership is recomputed
  only when a directory sync or a group-membership report touches it, never on a timer.
- **`POST /api/policies/:id/evaluate` ignores `:id` and evaluates the whole fleet.** The route
  name and the console both promise one policy; the handler runs `evaluateAllPolicies()`.
- **`DELETE /api/packages/:id` leaves the uploaded file on disk.** The row goes; the artefact
  stays, and nothing prunes it.
- **`agent/relay.mjs` is orphaned.** It is in the repo and referenced by nothing — not by
  `packaging/uem-agent.wxs`, not by `svc-host/UemAgentService.cs`, not by `agent.mjs`. It is not
  the shipped relay.
- **Screen capture has no implementation.** `INPUT_KINDS` in `remote.js` accepts `frame`, and
  the operator console can request one, but no code anywhere produces frame data — the capture
  agent is the missing half of remote control (Blocker 3).
- **Job kinds `uninstall`, `service` and `reboot` have no producer.** The agent has handlers for
  some of them and nothing in the console or the API enqueues them.
- **There is no alert notification channel.** `evaluateAlerts()` writes rows and the console
  shows them; nothing emails, chats or pages. Also worth knowing: `job_failed` is a supported
  rule kind with no rule configured in this database, so a permanently failed job currently
  alerts nobody.

---

## 5. Shortest ordered list to raise this to releasable

1. **Rotate the `postgres` superuser password.** Minutes of work, and the only item that is
   already a breach.
2. **Set `DATABASE_URL` and restart the server.** Everything in §1.2 is downstream of this. Confirm
   with `GET /ready` returning JSON and the startup line listing 6 migrations.
3. **Ship or hide remote control.** Either build the capture agent or remove the button.
4. **Revoke and re-enroll the agent credential.** The 64-char token in
   `C:\ProgramData\UEM\state\agent.json` was exposed in the working tree at some point. It is a
   bearer credential: whoever holds it can report as that machine.
5. **Deploy behind TLS** with `x-forwarded-for` stripped at the edge. Fix the
   `TRUST_PROXY_CIDRS` comment while you are there.
6. **Restore drill on real data.**
7. **Load test**, and decide the NAT rate-limit question with the number in hand.

### Two operational notes, both real

**The service cannot re-enroll itself.** `EnrollmentToken` in `HKLM\SOFTWARE\UEM\Agent` is
**empty (length 0)**. The agent runs only because the on-disk token survives. Delete
`C:\ProgramData\UEM\state` and it cannot re-enroll — there is nothing to re-enroll with. Issue a
fresh one-use token and re-run `install-agent.ps1 -EnrollToken …` before that state directory is
touched by anything. (The same token currently exists in two places —
`agent\.state\agent.json` and `%ProgramData%\UEM\state\agent.json`, byte-identical — so the
working-tree copy is the redundant one and is safe to remove.)

**The service runs as LocalSystem**, which is more privilege than an endpoint agent needs; it only
requires its own state and log directories. Running it as a dedicated local account would limit
blast radius without changing function.

---

## 6. Honest summary

**What is genuinely solid, and I will not hedge:** the test suite is green at **90/90** with two
audits pre-gating it; a real agent has polled a real Postgres database **825 times** each for
heartbeat and job queue over nearly three days with **zero 5xx across 2,602 requests**; the
authorization gates answer 401 and 403 to unauthenticated callers as designed; the malformed-cookie
path does not crash it; a Windows service now keeps the agent alive across reboots; the deployed
agent binary is byte-identical to the repository's; and `npm audit` reports zero vulnerabilities
against a single dependency.

**What is not solid, and I want to be exact about the shape of it.** The problem is not a pile of
unknown defects — it is that **the thing serving traffic is three days older than the thing being
reviewed.** That is proven for `/ready` and for three unapplied migrations; for the rest of the
Fase 1–6 work it is a strong inference from file timestamps, stated as such in §1.2. Either way
the effect is the same: makes `/ready` a false green, leaves the live database missing the columns
the consent gate depends on, and means a readiness report written against the source tree would
have called this releasable. It is not.

**Three things in this document are corrections to the previous one, not additions:** the test
count (72 → 90), the role/route counts (28/94 → 42/95), and the framing of the remote-control
blocker — the server side is complete; only the capture client is missing. Two claims carried by
the previous version are explicitly *not* re-verified here: the defect list in its §2, and the
`x-forwarded-for` measurement, because the code that measurement describes is no longer running.

**Two findings in this pass were wrong and were caught by checking the citation instead of the
conclusion** — the pattern the previous document identified in itself, recurring. A static audit
reported that the job-claim re-SELECT lacks a `state='running'` filter, that `recordFailedLogin`
lacks a compare-and-swap, that migration `0003` is missing, and that `tests/theme.test.mjs` is
gone. Reading the source: the re-SELECT reads only ids this writer just transitioned out of
`pending` via `RETURNING` (`inventory.js:465-471`) — double-dispatch is structurally impossible;
the lockout reset is a compare-and-swap on the timestamp it just wrote (`auth.js:68-70`), which
is equivalent or tighter; `0003` exists only as a hypothetical in a comment; and `theme.test.mjs`
was deliberately moved into `live-browser.mjs:331` and replaced with real DOM evaluation. **None of
those four is a defect, and none appears as one in this document.** A report is only as good as the
step where someone re-runs its citations.

**What cannot be fixed from inside this repository**, in order: the superuser password, the
missing `DATABASE_URL` (and therefore the restart), the remote capture agent, the restore drill,
the load test, and TLS termination.

**The honest risk statement:** this is ready to deploy behind TLS on a network you control, **with
remote control hidden or finished, and after the server has actually been restarted onto current
source.** It is not ready for the public internet, and the reason is not the defect count — it is
that you would be deploying code that has never been executed.

---

## 7. One line item that belongs to the reviewer, not the product

`tests/live.mjs` and `tests/live-browser.mjs` refuse to run without `UEM_LIVE_PASSWORD` and both
log in as `admin` on every run. If that value is wrong the server does not report "bad password" —
it locks the account after five attempts, and the run continues as whatever role logged in last.
That happened during an earlier pass and it cost four unrelated checks that reported themselves as
confident authorization failures. **Clear the lockout using the `docs/RUNBOOK.md` procedure before
re-running, and confirm the admin re-login returns 200 in the output.** The full harness also takes
roughly 40 minutes rather than 20, because the role matrix waits out the 10/min login limiter four
times using the server's own `retry-after`. That is the cost of the run reporting what it measured.
`node tests/live.mjs <section>` runs one section; `roles` is the slow one.
