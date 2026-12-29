# UEM Operations Runbook

ASCII only. Windows PowerShell decodes a BOM-less file as ANSI, so any non-Latin character in a `.ps1` here corrupts parsing.

## Severity and first response

| Level | Meaning | First response |
|---|---|---|
| SEV1 | Server down, or whole fleet reporting offline. | Page immediately. Start at "Server will not start" or "Fleet showing everything offline". |
| SEV2 | One module broken: no job claimed, inventory never completes, alerts all firing. | Within the hour. Isolate to one module before touching the server. |
| SEV3 | Partial fleet impact, a single machine, wrong thresholds. | Business hours. |
| SEV4 | Cosmetic, stale row, failed convenience command. | Next maintenance window. |

Always respond in this order: is the process alive and is `/health` answering, is the database reachable, is the console usable, is it one symptom or many. Do not restart before capturing the log lines below; a restart destroys the evidence for every intermittent fault in this document.

## Triage commands

```powershell
# is it up, and which driver is it actually running
Invoke-RestMethod -Uri 'http://127.0.0.1:8931/health'

# structured request log, one JSON object per response
Select-String -Path .\server.log -Pattern '"lvl":"error"' | Select-Object -Last 40
Select-String -Path .\server.log -Pattern '"path":"/api/agent/heartbeat"' | Select-Object -Last 20

# slow requests
Get-Content .\server.log | ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.ms -gt 2000 } | Select-Object -Last 30

# background tick failures
Select-String -Path .\server.log -Pattern 'background tick failed'
```

Log shapes exactly as emitted:

- request: `{"lvl","t","method","path","status","ms"}`, where `lvl` is `error` for 5xx, `warn` for 4xx, `info` otherwise.
- uncaught handler error: `{"lvl":"error","t","path","err","stack"}`.
- background tick: `{"lvl":"error","msg":"background tick failed","err"}`.
- account lockout: `{"lvl":"warn","msg":"account locked","username","until"}`.
- startup: `{"lvl":"info","msg":"uem api started","url","driver","tls","migrations"}`.

`server.js` writes to stdout only. There is no log file and no rotation; capturing stdout is the operator's job.

PostgreSQL server log, if the deployment uses it:

```powershell
Get-ChildItem 'C:\Program Files\PostgreSQL\16\data\log\*.log' |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1 |
  Get-Content -Tail 200
```

Windows PostgreSQL builds do not write there unless `logging_collector` is on. Verify with `SHOW logging_collector;` and `SHOW log_directory;` before relying on the command. If it is off, the source is the Windows Event Log under PostgreSQL/Service.

## Symptom runbooks

### Server will not start

Four distinct refusals, distinguishable by message.

`ADMIN_PASSWORD must be set to at least 12 characters before the first start, because the database has no users.` The `users` table is empty and no acceptable seed password was supplied. Deliberate: the server will not invent a default credential. Set a 12+ character `ADMIN_PASSWORD` and start again.

`applied migration files were edited after they ran: 0002_agent_cadence.` A migration file was modified after the database had already applied it. The runner refuses to boot rather than let the code run against a schema that no longer matches. Fix by restoring the file, or by rolling the schema forward to match. See "Migration drift" below.

`ECONNREFUSED` / `password authentication failed` / `database "uem" does not exist`. The database must exist before the app connects; `src/db.js` creates tables, not databases. Check `DATABASE_URL` including the password.

`routes with no role policy: <route>`. A route was added without a matching entry in `ROLE_RULES`. This is intentional: the assertion at boot makes a forgotten authorization decision visible at startup rather than in production. Add the rule, do not remove the assertion.

`relation "..." does not exist` partway through `[db] applied migration`. A migration failed. Each file runs in one transaction, so a failure leaves no partial state and the version is simply not recorded. Fix the cause and restart.

### Login returns 423, or 429 with no bad passwords of your own

Two separate protections, and the console message tells you which one you hit.

**`423 account locked until <timestamp>`.** Five consecutive failed logins for one account lock it for 15 minutes (`LOCK_THRESHOLD` / `LOCK_MINUTES` in `src/auth.js`). The lock is on the account, not the address, so it survives a correct password: you cannot log in to clear it from the console. This is deliberate — it stops a password-spray from being unbounded — but it means **a locked-out admin needs out-of-band recovery**:

```powershell
# SQLite (default driver)
node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('uem.db');
d.prepare('UPDATE users SET failed_logins=0, locked_until=NULL WHERE username=?').run('admin');d.close()"

# Postgres
psql "$env:DATABASE_URL" -c "UPDATE users SET failed_logins=0, locked_until=NULL WHERE username='admin'"
```

A successful login clears both fields on its own (`src/auth.js:44`), so this is only needed while the lock is active. On Postgres the same statement runs as one transaction with the rest of the login path, so a concurrent login cannot lose the update.

**`429 rate limit exceeded; retry in Ns`.** The IP-based limiter, not the account: 10 login attempts/min, 600 API/min, 1200 agent/min (`server.js:151-153`). A correct password is still refused while the bucket is full — by design, so the limiter cannot be probed with real credentials. Clear it by waiting for `retry-after`, or restart the process (buckets are per-process and in memory). On Postgres behind a shared NAT, all operators share one bucket; see "Rate limiting causing false 429s".

An unknown username is verified against a decoy hash (`src/auth.js:36-38`) so latency cannot enumerate accounts, but that means a login for a user that does not exist never increments `failed_logins` — a spray across many usernames trips the IP limiter and *not* the account lock. That is the intended division of labour.

### Agents not appearing in the console

1. `GET /api/computers`. If the machine is there but the agent is not polling, check `agents.last_seen`.
2. Server side: search the log for `"/api/agent/enroll"`. A `403` with `unknown enrollment token`, `enrollment token already used`, `revoked` or `expired` is a token problem. A `401 invalid or revoked agent credential` after a successful enrol is a revoked or re-enrolled machine.
3. Machine side: the agent logs `no credential on disk and no UEM_ENROLLMENT_TOKEN set; nothing to do` and exits 2. Re-enrol with `--enroll <token>`.
4. Network: the agent is pull-only and needs outbound HTTPS to the server.
5. Rate limit: `/api/agent/*` allows 1200 requests/minute/IP. A large fleet behind one NAT egress address can hit it. Symptom is `429` with `retry-after`.

### Fleet showing everything overdue or offline

The status ladder is computed server-side from `last_seen` in one background tick, by two ordered UPDATEs: `online` to `overdue` after `OVERDUE_AFTER_MINUTES` (default 5), then `overdue` or `online` to `offline` after `OFFLINE_AFTER_MINUTES` (default 30). A machine only ever moves down the ladder, never back up, and decommissioned machines are excluded.

`overdue` means missed a few heartbeats: a network blip or a sleeping laptop. `offline` is the hard deadline. A normal sleep population is not a fault.

If the whole fleet is stuck:

- The agent cadence floor is 30 seconds, default heartbeat 60. If `helloSeconds` is 30 everywhere, someone set `poll_interval_s` low deliberately.
- `BACKGROUND_INTERVAL_MS` defaults to 300000, so status can be up to five minutes stale after a machine stops.
- The offline alert rule has its own `offlineAfterMinutes` in `alert_rules.config`, defaulting to 30, independent of `OFFLINE_AFTER_MINUTES`. A rule left at the default fires before the status column says offline. Align the two.

### Agents enrolling but never completing inventory

The agent collects only what `cadence.collect` tells it to. A freshly enrolled machine has `agents.last_inventory_at` and `last_software_at` NULL, and `cadenceFor()` returns `collect.inventory=true, collect.software=true` for exactly that case, so a new machine should collect on its first heartbeat.

- Check the heartbeat response `cadence` block. `collect.inventory` false on a machine that has never collected means its interval columns hold something unexpected.
- The server accepts at most 500 hardware rows and 5000 software rows per heartbeat; a larger array is ignored and `last_inventory_at` is not advanced.
- Arrival is a reconcile, not a replace. Rows the agent stops reporting are retired, not deleted, so a partial run cannot erase history.
- Omitting a key means "I did not collect this". Sending an explicit `[]` for software means "nothing installed" and does clear the join table.
- `UEM_AGENT_TIMEOUT_MS` defaults to 300000. The software walk has its own 180-second PowerShell timeout. A machine with thousands of registry entries can exceed a short timeout, and the agent logs `tick failed`.

### Job queue stuck, jobs never claimed

`GET /api/agent/jobs?state=pending` claims on read with a conditional `UPDATE ... WHERE id = $1 AND state = 'pending'`, so two polls cannot take the same job.

1. `SELECT state, COUNT(*) FROM job_queue GROUP BY state;`. Rows in `pending` with a future `run_after` are waiting out a retry backoff of `min(2^(attempts-1), 60)` minutes.
2. Install and patch jobs have `max_attempts` 2; script jobs have 1. A script job that fails once is terminal and moves `script_runs` to `failed`.
3. Rows in `running` that never move mean the agent claimed the job and died before reporting. Nothing reclaims them automatically; there is no lease timeout. Clear them by setting `state='pending'` and resetting `run_after`, after confirming no agent is working on that machine.
4. If `pending` is empty and a job was never created, the expansion is frozen at creation time: a deployment expands to concrete machine rows when it is created, and a group gaining a member later does not join that rollout.
5. `SELECT id, computer_id, kind, attempts, max_attempts, last_error FROM job_queue WHERE state='failed' ORDER BY id DESC LIMIT 50;`

### Remote control: stream opens but stays frozen

The stream carries `: ping` comments every `RELAY_HEARTBEAT_MS`. If they arrive but no frames, the agent is not posting. Check that the agent is running the relay client against the right session id.

If the stream closes with `event: end` and `data: {"reason":"agent-unreachable"}`, the agent stopped polling for longer than `RELAY_AGENT_STALE_MS`. This is the server telling you the far end is gone rather than leaving a frozen screen.

If the stream closes with `{"reason":"session-ended"}`, someone called `POST /api/remote-sessions/:id/end`. That is the re-authorization path: authorization is re-checked before every delivery, so an ended session stops streaming within one heartbeat.

A `503` on connect means a cap: `relay stream limit reached` is global, `per-session stream cap reached` is per session. Raise the relevant `RELAY_MAX_STREAMS*` variable, or find the leaked client. A repeated open/abort cycle that grows the process's timer count means a teardown path is missing.

Reconnect resumes from `Last-Event-ID` or `?cursor=`. If it resumes at zero, the buffer was lost: it is in-memory and per-process, and does not survive a restart or span nodes.

### Alerts firing incorrectly

Every rule carries a `dedupe_key` template; firing suppresses itself if an identical unacknowledged alert exists inside `repeat_hours` (default 24, capped at 720). Rule kinds: `offline`, `disk_low`, `agent_old`, `patch_missing`, `policy_fail`, `job_failed`.

- Duplicate alerts for one machine: the dedupe key is null or wrong, or the window is rearming.
- Alerts that never re-fire after an acknowledge: for `offline`, recovery deletes the open alert when `last_seen` passes the cutoff.
- `job_failed` counts only rows that reached `max_attempts`. A job that failed once and was requeued fires nothing, which is intended.
- `policy_fail` counts `missing`, `unexpected`, `non_compliant` and `error`, never `no_answer`. A large `no_answer` count means machines are silent, not non-compliant; chase inventory, not policy.
- Test the path without waiting: `POST /api/alerts/test` as admin.

### Metrics scrape looks wrong or empty

Scrape `/metrics` with a session cookie; it is `viewer`, not public. A stock Prometheus scraper cannot log in, which is a deliberate trade-off: the page reveals fleet size and alert volume, so it stays behind the auth wall.

`uem_metrics_collection_errors 1` and a `PARTIAL SCRAPE` comment mean at least one query failed or was skipped past `METRICS_DEADLINE_MS`. The affected family is omitted entirely rather than reported as a fabricated zero, so a family that has simply disappeared from the page is the query that broke. Read the `query failed:` comment lines directly under it.

A metric that stops moving without `collection_errors` rising means the scrape is being served from cache. `x-metrics-cache: hit` on the response header confirms it. Default window is 15s.

### Suspected deadlock or slow queries on PostgreSQL

`src/db.js` retries `40P01` and `40001` three times with jittered backoff, because a heartbeat burst used to surface these as 500s. Seeing them reach the log means the retries were exhausted.

```sql
SHOW log_lock_waits;
ALTER SYSTEM SET log_lock_waits = 'on';
SELECT pg_reload_conf();

SELECT datname, deadlocks, xact_commit, xact_rollback FROM pg_stat_database
  WHERE datname = current_database();

SELECT pid, state, wait_event_type, wait_event, left(query, 120) AS query, now() - query_start AS age
  FROM pg_stat_activity
 WHERE datname = current_database() AND state <> 'idle'
 ORDER BY query_start;
```

`pg_stat_database.deadlocks` is cumulative since server start, not a rate. Always take a before/after delta around a load run; a rising absolute number across restarts means nothing.

Known hot spots: group membership reconciliation and deployment target insertion both write in ascending id order and touch parent rows before child rows, specifically to avoid the deadlock pair that a naive `IN (...)` list produces. If deadlocks reappear there, the ordering guarantee has been broken by a change, not exposed by load.

### Rate limiting causing false 429s

Budgets: login 10/min, `/api/*` 600/min, `/api/agent/*` 1200/min, per client IP, in-process.

- A console behind one NAT egress address shares one bucket for every operator.
- `clientIp()` returns the leftmost `x-forwarded-for` entry when present. If the server is directly reachable, any client can forge the header and get a fresh bucket per request. Keep it behind the proxy or strip the header at the edge.
- Responses carry `x-ratelimit-remaining` and, on rejection, `retry-after`.
- `RATE_LIMIT=0` disables the limiter outright. Do not set it in production: that removes brute-force protection from `/api/login`, leaving only the five-failure account lock.

### Certificate expiry or TLS breakage

`TLS_KEY` and `TLS_CERT` must both be set and both files must exist. If either is missing the server starts plaintext and logs `"tls":false`. The startup line reports the protocol the socket actually negotiated, so check it rather than trusting the environment.

```powershell
openssl x509 -in C:\certs\uem.pem -noout -dates
```

`ERR_SSL_WRONG_VERSION_NUMBER` means the server is plaintext and the client is speaking TLS. A date error means expiry. Rotate both files and restart; they are read once at startup.

Set `HSTS=1` and `COOKIE_SECURE=1` only once TLS is genuinely in place. HSTS on a plaintext listener bricks the browser for that origin.

### Port already in use

`EADDRINUSE`, or `EACCES` with nothing listening, at startup. Windows reserves large blocks of the TCP port space for transient outbound allocations, and a port inside a reserved block cannot be bound on demand.

```powershell
netsh interface ipv4 show excludedportrange protocol=tcp
```

Pick a port outside every listed range; 8931 is the one this repository's tooling expects. To see what actually holds a port:

```powershell
Get-NetTCPConnection -LocalPort 8931 -State Listen |
  Select-Object LocalAddress, LocalPort, OwningProcess
```

## Migration drift

An applied migration that is later edited is skipped forever, because the runner decides on the version column alone. The database keeps the old shape while the code expects the new one, and nothing raises until an endpoint names a column that no longer exists. The runner now records an FNV-1a checksum and verifies it at boot, so this fails fast instead.

```powershell
npm.cmd run migrate:check    # non-zero exit on drift
npm.cmd run migrate          # per-version applied / reversible / checksum
```

If drift is reported, restore the original file from version control. If the edit was intentional, add a new `000N_*.sql` instead and roll the database forward to match.

## Database operations

Keep the password in an environment variable so it never lands in shell history or a process listing.

```powershell
# Read the password from a secure prompt rather than typing it here. A literal in a
# committed document is a published credential: the one this file used to carry is
# compromised and must be rotated before anything is deployed.
$env:PGPASSWORD = Read-Host -AsSecureString |
  ForEach-Object { [Net.NetworkCredential]::new('', $_).Password }
$env:PGHOST = '127.0.0.1'
$env:PGPORT = '5432'
$env:PGUSER = 'postgres'
$bin = 'C:\Program Files\PostgreSQL\16\bin'
```

### Create the database and its role

This is the step the app cannot do for you: `src/db.js` creates tables, it does not create
databases or roles. `database "uem_app" does not exist` means exactly this section was
skipped.

Run as the `postgres` superuser, once, on a fresh machine:

```powershell
# 1. The database.
& "$bin\createdb.exe" -h $env:PGHOST -p $env:PGPORT -U $env:PGUSER uem_app

# 2. A dedicated non-superuser role to own it. Do NOT run the app as `postgres`:
#    that role can read every other database on this server and drop the cluster.
#    Generate the password rather than typing one -- it is shown once and never stored.
$pw = & "$bin\psql.exe" -h $env:PGHOST -p $env:PGPORT -U $env:PGUSER -d postgres -tAc `
      "SELECT encode(gen_random_bytes(24), 'hex')"
& "$bin\psql.exe" -h $env:PGHOST -p $env:PGPORT -U $env:PGUSER -d postgres -c `
      "CREATE ROLE uem_app LOGIN PASSWORD '$pw' NOSUPERUSER NOCREATEDB NOCREATEROLE"

# 3. Hand the role its rights. This is a separate file because it needs `DO $$ ... $$`
#    blocks, which PowerShell mangles if you paste them inline.
& "$bin\psql.exe" -h $env:PGHOST -p $env:PGPORT -U $env:PGUSER -d uem_app -f .\grant-uem-app.sql

# 4. The app itself, from the dedicated role.
$env:DATABASE_URL = "postgres://uem_app:$pw@127.0.0.1:5432/uem_app"
node scripts\migrate.mjs check
```

`grant-uem-app.sql` is not optional and not a formality. `ALTER DATABASE ... OWNER TO` alone
is **not** sufficient: `CREATE` on a schema does not imply `USAGE` on it, so the app connects
successfully and then fails on its very first query with `relation "computers" does not exist`
— the failure looks like a missing migration, but the migration has not run yet.

Password handling: the value of `$pw` exists only in that shell session and is never written
to a file in this repository. Store it in your secret manager. If you need to rotate it later,
`ALTER ROLE uem_app PASSWORD '<new>';` is enough — no schema changes are involved.

### Backup

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
& "$bin\pg_dump.exe" -Fc -d uem -f "D:\backups\uem-$stamp.dump"
if ($LASTEXITCODE -ne 0) { throw "pg_dump failed with $LASTEXITCODE" }
if (-not (Test-Path "D:\backups\uem-$stamp.dump")) { throw 'no dump file' }
```

`-Fc` is the custom format: compressed, restorable with `pg_restore`. An exit code alone is not proof, since a failed dump can leave a partial file. Check the file exists and is non-trivial.

### Verify the Postgres build

```powershell
$env:UEM_PG_ADMIN_URL = "postgres://postgres:<password>@127.0.0.1:5432/postgres"
node tests/run-pg.mjs          # expects: all files passed
```

`tests/run-pg.mjs` shells out to `psql.exe` to create one database per test file, and defaults
to `C:\Program Files\PostgreSQL\16\bin\psql.exe`. On an installation elsewhere:

```powershell
$env:UEM_PSQL = 'D:\PostgreSQL\16\bin\psql.exe'
```

It creates databases named `uem_test_*` and leaves them behind for inspection afterwards;
drop them when you are done. This is a suite-level tool that needs superuser rights to create
databases — the application itself never does.

### Restore drill

```powershell
& "$bin\createdb.exe" -T template0 uem_restore_test
& "$bin\pg_restore.exe" -d uem_restore_test --no-owner --no-privileges "D:\backups\uem-<stamp>.dump"
& "$bin\psql.exe" -d uem_restore_test -tAc "SELECT version, applied_at FROM schema_migrations ORDER BY version;"
& "$bin\psql.exe" -d uem_restore_test -tAc "SELECT COUNT(*) FROM computers;"
& "$bin\psql.exe" -d uem_restore_test -tAc "SELECT COUNT(*) FROM users;"
& "$bin\dropdb.exe" uem_restore_test
```

A restore is verified when the migration list matches production and row counts are plausible, not when `pg_restore` exits zero.

### SQLite equivalent

Stop the server first; SQLite in WAL mode will not produce a consistent copy while running. If the server stopped uncleanly, the `-wal` and `-shm` files carry committed data not yet checkpointed; copy them alongside the `.db`.

```powershell
node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);console.log(d.prepare('PRAGMA integrity_check').get())" .\uem.db
```

## Routine maintenance

All of it happens in the background tick, every `BACKGROUND_INTERVAL_MS` (default 300000), in this order:

1. `purgeExpiredSessions()` deletes sessions past `expires_at`.
2. `markOfflineAgents()` runs the two status UPDATEs described above.
3. `evaluateAlerts()` evaluates every enabled rule, subject to the dedupe window.
4. `evaluateAllPolicies()` re-evaluates every enabled rule against every in-scope machine and upserts `policy_evaluations` on (rule, machine).
5. `reapStaleRelays()` closes operator relay streams whose agent stopped polling, emitting a terminal `agent-unreachable` event first.

The tick is a coarse nudge, not a scheduler. If it throws, the failure is logged as `background tick failed` and the remaining steps for that cycle are skipped; the next cycle runs normally.

Manual equivalents: `POST /api/sessions/purge` for step 1, `POST /api/policies/:id/evaluate` for step 4.

Unattended growth to watch: `job_queue` and `script_runs` are never pruned by the tick. `policy_evaluations` is bounded by fleet size times rules.

## Upgrade procedure

1. Take and verify a backup. Do not proceed without a restore-tested dump.
2. Deploy the new code and run `npm.cmd run migrate:check`. An applied migration that changed upstream is refused at boot; resolve it before starting.
3. Stop the service. Migrations run inside `start()`, so the new process migrates first.
4. Start the new version and read the startup line: `migrations` lists what is on disk, `driver` confirms the database, `tls` confirms the protocol.
5. `GET /health`, then `scripts\smoke.ps1` against a real instance.
6. Watch for `[db] applied migration <version>` and `background tick failed`.

### Rollback

```powershell
node scripts/migrate.mjs down 1          # newest reversible migration
node scripts/migrate.mjs down 2 --force  # past 0001: DROPS EVERY TABLE
```

Rolling back 0001 is refused without `--force` because it drops every table in the database. Take a `pg_dump` first regardless: down-migrations drop objects, they do not restore data.

Code rollback is separate: stop the process, redeploy the previous code, restart. A previous code version may not understand the newer schema, so pair it with a schema rollback or verify it first.

## Backup verification schedule

- Daily: automated dump, alert on a missing or undersized file.
- Weekly: automated restore into a scratch database, then the migration-list and row-count checks above.
- Quarterly: full drill with a human, including starting a restored server and running the smoke script against it.
- Annually, and after any change to the backup tooling: prove recovery from total loss of the host, not merely from a bad dump.

Restore-drill checklist: dump exists and is non-trivial; `pg_restore` exits 0; `schema_migrations` matches production; `computers`, `users`, `job_queue`, `audit_log` counts plausible; the server starts against the restored database and answers `/health`; one agent heartbeat lands and the machine shows online; scratch database dropped.

## Escalation and handoff

Hand over: the symptom, when it started, the last known good time, whether it affects all machines or some, the relevant log lines verbatim, the values of `DB_DRIVER`, `BACKGROUND_INTERVAL_MS`, `OVERDUE_AFTER_MINUTES`, `OFFLINE_AFTER_MINUTES`, `RATE_LIMIT` and `METRICS_CACHE_MS` at the time, and any change made while diagnosing.

Do not, without a decision recorded in the audit log: run `UEM_RESET_SCHEMA=1`, edit a migration file that has already been applied, roll back past 0001, delete rows from `audit_log`, disable TLS or HSTS, or reset an admin password on a production database.

Credentials never go in a ticket. Reference the env var name and where the value is stored.
