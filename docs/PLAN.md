# UEM — ManageEngine Desktop Central Equivalent

## 1. Brainstorm

### 1.1 Problem statement

Perusahaan perlu評判kanXi desktop/malik dari banyak mesin Windows tanpa stink di setiap PC. Pertanyaan yang harus dijawab sistem dalam <5 menit:

- PC ini sudah **compliant** (patch, software, policy) atau belum?
- Kalau belum, **apa** yang salah, dan **bagaimana** memperbaikinya — otomatis atau butuh approval manusia?
- Siapa **bosnya** (scope/role), dan apa yang boleh dia lakukan?

ManageEngine Desktop Central (DC) produk reference. Kita bangun **core loop**-nya, bukan 1:1 clone.

### 1.2 Non-goals (v1)

Tidak dibangun: domain join/unjoin, remote registry editing, IIS/APM, browser plugin, mobile agent, multi-currency cost center, ITSM ticketing, mobile app. Semua itu iterasi berikutnya.

### 1.3 Persona

| Persona | Butuh utama |
|---|---|
| **Admin IT** |computersampun report, bulk action, approval queue |
| **End user** | tidak perlu tahu sistem ada; nacho annoyances: agent ringan, tidak pop-up, reboot terjadwal |
| **Manager** | patch compliance %, software spend, endpoint health |
| **Owner** | uptime, total cost, risk |

### 1.4 Core loop yang dibangun

```
Agent poll → inventory snapshot → diff vs policy → compliant/non-compliant
   → admin pilih scope (machine/grupo) → approve → job queue
   → agent eksekusi → report balik → dashboard update
```

Sistem tanpa loop ini cuma reporting read-only. Yang membedakan DC adalah **loop tertutup dengan approval gate**.

### 1.5 Feature scope v1 (semua 7 modul)

| # | Modul | Entity inti | Endpoints REST |
|---|---|---|---|
| 1 | Inventory & Asset | `computers`, `hardware`, `software` | `/api/computers`, `/api/hardware`, `/api/software` |
| 2 | Software Deployment | `packages`, `deployments` | `/api/packages`, `/api/deployments` |
| 3 | Patch Management | `patches`, `patch_deployments` | `/api/patches` |
| 4 | Remote Control | `remote_sessions` | `/api/remote-sessions` |
| 5 | Scripting | `scripts`, `script_runs` | `/api/scripts` |
| 6 | User & Group Mgmt | `users`, `groups`, `logon_scripts` | `/api/users`, `/api/groups` |
| 7 | Reports & Alerts | `alerts`, report jobs | `/api/alerts`, `/api/reports` |

### 1.6 Arsitektur decision (dari probing env)

Tiga temuan yang membentuk pilihan:

1. **npm registry lambat (26s/metadata request)** → tidak bisa staging dependency besar. Jangan Next.js (400+ transitive deps).
2. **Docker daemon mati** → tidak ada Postgres containerized. Tapi Postgres 16 native jalan.
3. **`node:sqlite` built-in jalan** → fallback DB tanpa dependency.

**Keputusan:**

| Layer | Pilihan | Alasan |
|---|---|---|
| Backend | **Node 24 + `node:http` + `node:sqlite`** |nol dependency. Naive tapi tidak bisa gagal install. DB switchable. |
| Agent | **Node 24 single file → compile/distribute** | satu runtime dengan server. |
| Frontend | **Vanilla HTML + CSS + satu `app.js`** |nol build step, nol bundle. 7 modul cukup untuk 8 halaman statis. |
| Auth | **`node:crypto` scrypt + session cookie** |nol dependency. |
| DB production | **Postgres 16 native** |sudah ada, tinggal butuh kredensial. |
| DB dev | **`node:sqlite`** |nol setup. |

> [!IMPORTANT]
> `ponytail:` agent/backend sekarang sengaja **zero-dependency**. Kalau butuh Postgres driver, tambahkan `pg` — tapi cek apakah latency registry masih 一致 dulu. Upgrade path: Postgres driver → ORM kalau query jadi複複杂.

### 1.7 Arsitektur

```mermaid
flowchart LR
    A["Windows Agent<br/>(service, node.exe)"] -->|"POST /api/agent/heartbeat<br/>inventory + checkin"| B["API Server<br/>node:http"]
    B --> C[("PostgreSQL 16")]
    B --> D["Static Frontend<br/>vanilla JS"]
    E["Admin Browser"] --> D
    D -->|"REST + cookie session"| B
    F["Job Queue<br/>in-DB, polled by agent"] --> A
    B --> F
```

Agent **pull-based** (heartbeat + poll job), bukan push. Ini penting: agent di belakang firewall/NAT tidak perlu inbound port. Konsekuensi: latency job = satu heartbeat interval.

### 1.8 Data model

```
users          (id, username, pw_hash, pw_salt, role, display_name, active)
sessions       (token, user_id, expires_at)
computers      (id, hostname, fqdn, os, os_version, agent_version, last_seen, status)
hardware       (id, computer_id, kind, manufacturer, model, serial, spec_json)
software       (id, name, version, publisher, install_date)
computer_software (computer_id, software_id, install_path, license_key)
packages       (id, name, filename, size, sha256, uploaded_by)
deployments    (id, package_id, scope_type, scope_id, status, created_by, created_at)
deployment_targets (deployment_id, computer_id, status, started_at, finished_at, exit_code, log)
patches        (id, kb, title, severity, approved, released_at)
patch_deployments (id, patch_id, computer_id, status, result)
scripts        (id, name, kind, content, created_by)
script_runs    (id, script_id, computer_id, status, stdout, stderr, exit_code)
remote_sessions (id, computer_id, admin_id, mode, status, started_at, ended_at)
ad_users       (id, dn, sam, display_name, mail, synced_at)
ad_groups      (id, dn, name, synced_at)
ad_group_members (group_id, ad_user_id)
logon_scripts  (id, name, script_id, target_type, target_id)
alerts         (id, severity, kind, message, computer_id, created_at, acked)
job_queue      (id, computer_id, kind, payload_json, state, attempts, created_at, run_after)
audit_log      (id, user_id, action, target, detail_json, ip, created_at)
```

### 1.9 Security design

| Concern | Mitigasi |
|---|---|
| Password | scrypt (N=16384) via `node:crypto`, timing-safe compare |
| Session | 256-bit random token, HttpOnly + SameSite=Strict, TTL 8h |
| CSRF | SameSite=Strict + Origin check on mutating verbs |
| Agent auth | shared secret header + per-computer token |
| SQL injection | **harus parameterized** — tidak ada string concat query |
| Privilege escalation | role check per route; agent role tidak bisa akses `/api/*` admin |
| File upload | extension allowlist `.msi/.msix/.exe/.zip/.ps1`, size cap 500MB, sha256 verify |
| Remote control | **fitur ini adalah remote shell.** Butuh audit log + explicit admin consent |
| Script execution | **arbitrary code execution as SYSTEM.** Wajib RBAC + audit + allowlist |
| Secret storage | env var / Windows Credential Manager untuk agent |

> [!CAUTION]
> Modul Remote Control + Scripting = aplikasi ini bisa mengambil alih mesin mana pun yang ter-agent. Ini **by design** untuk DC-equivalent, tapi berarti: agent harus hanya bisa di-deploy ke domain yang dikontrol, dan server harus punya auth yang kuat sebelum module ini di-enable.

### 1.10 Production readiness — indikator

Tidak ada "production ready" tanpa angka. Target:

| Kategori | Indikator | Target | Cara ukur |
|---|---|---|---|
| **Correctness** | Test suite pass | 100% | `node --test` |
| | Critical path covered | ≥80% | coverage report |
| **Security** | SQL injection | 0 parameterized violations | grep audit + tests |
| | Auth bypass | 0 | authz tests |
| | Secret di repo | 0 | `gitleaks`/grep |
| | Dependency CVE | 0 high/critical | `npm audit` |
| **Reliability** | Agent heartbeat success | ≥99% | metrics |
| | API p95 latency | <300ms | load test |
| | Error rate 5xx | <0.1% | logs |
| **Data** | Migration reversible | 100% | up+down test |
| | Backup restore verified | 1 | drill |
| **Ops** | Structured logging | 100% endpoints | log review |
| | Health endpoint | `/health` | curl |
| | Graceful shutdown | yes | SIGTERM test |
| **Scale** | Concurrent agents | 500 | load test |
| | Inventory rows @500 machines | ~50k | load test |

---

## 2. Plan

### Fase 0 — Blocker resolution (SEKARANG)
- [x] Tentukan kredensial Postgres — diberikan owner (password superuser `postgres`; **nilai tidak ditulis di repo ini**)
- [x] Docker daemon start atauvz表的 abandon (kalau Postgres jalan, tidak perlu)
- [x] Konfirmasi: `npm.cmd` (bukan `npm`)

### Fase 1 — Skeleton + auth (foundation)
- [ ] `server.js` — http server, router, static serving
- [ ] `src/db.js` — dual-driver (sqlite | postgres), migrations
- [ ] `src/schema.sql` — DDL
- [ ] `src/auth.js` — scrypt hash, session, RBAC
- [ ] `tests/auth.test.js`

### Fase 2 — Core CRUD + agent protocol
- [ ] `src/computers.js` — CRUD + heartbeat endpoint
- [ ] `src/scheduler.js` — job queue poll/dispatch
- [ ] Agent prototype — inventory collector (WMI via PowerShell)
- [ ] `tests/computers.test.js`, `tests/queue.test.js`

### Fase 3 — 7 modul
- [ ] Inventory: hardware/software CRUD
- [ ] Software Deployment: upload + deploy
- [ ] Patch Management: KB catalog + approve
- [ ] Scripting: script CRUD + run
- [ ] User & Group: AD sync (LDAP)
- [ ] Remote Control: session mgmt
- [ ] Reports & Alerts

### Fase 4 — Frontend
- [ ] `public/index.html` + login
- [ ] 8 halaman: dashboard, computers, software, deploy, patch, scripts, users, reports
- [ ] Vanilla JS, no build

### Fase 5 — Verify + audit
- [ ] Full test suite
- [ ] Security audit
- [ ] Production readiness report

### Fase 6 — Docs
- [ ] `README.md`, `docs/AGENT.md`, `docs/DEPLOY.md`

---

## 3. Execution

### Fase 0 — Blocker resolution ✅

| Temuan awal | Keputusan |
|---|---|
| npm registry 26 detik/metadata | Nol dependency runtime |
| Docker daemon mati | Dual-driver SQLite (dev) / Postgres (prod) |
| `npm.ps1` diblokir | Nol dependency → tidak perlu npm sama sekali |
| Postgres password tidak diketahui | Default SQLite; Postgres jalur aktivasi didokumentasikan — **sudah selesai 2026-10-02**, Postgres kini DB production (lihat §5.5) |

### Fase 1 — Skeleton + auth ✅

| File | Isi |
|---|---|
| [server.js](file:///d:/Henok/Projects/UEM/server.js) | HTTP server, auth guard, agent guard, structured log, graceful shutdown |
| [src/db.js](file:///d:/Henok/Projects/UEM/src/db.js) | Dual-driver, normalizer placeholder, migrasi |
| [src/schema.sql](file:///d:/Henok/Projects/UEM/src/schema.sql) | 34 tabel, portabel SQLite/Postgres |
| [src/auth.js](file:///d:/Henok/Projects/UEM/src/auth.js) | scrypt, session DB, RBAC, audit |
| [src/http.js](file:///d:/Henok/Projects/UEM/src/http.js) | Router, static serving, body limit |

### Fase 2 — Core CRUD + agent protocol ✅

| Endpoint | Fungsi |
|---|---|
| `POST /api/agent/heartbeat` | Registrasi/update mesin + inventaris software |
| `GET /api/agent/jobs` | Poll kerja dengan claim-on-read |
| `POST /api/agent/jobs/:id/state` | Laporan hasil (`running`/`done`/`failed`) |
| [agent/agent.mjs](file:///d:/Henok/Projects/UEM/agent/agent.mjs) | Kolektor CIM Windows, eksekusi job |

Terverifikasi live: agent menginventarisasi **44 software** dari mesin ini.

### Fase 3 — 7 modul ✅

| Modul | Backend | Console | Catatan |
|---|---|---|---|
| Inventory & Asset | ✅ | ✅ | computers, hardware, software, dynamic groups |
| Software Deployment | ✅ | ✅ | upload + deploy ke scope; target expansion saat create |
| Patch Management | ✅ | ✅ | katalog KB + approve/deploy |
| Scripting | ✅ | ✅ | CRUD + run via job queue, stdout/stderr tersimpan |
| User & Group | ✅ | ✅ | LDAP directory sync: source CRUD, preview, apply |
| Remote Control | ✅ | ✅ | SSE stream + agent relay, consent gate |
| Reports & Alerts | ✅ | ✅ | dashboard report, audit log, 6 rule kind |

### Fase 4 — Frontend ✅

[public/index.html](file:///d:/Henok/Projects/UEM/public/index.html) + [public/app.js](file:///d:/Henok/Projects/UEM/public/app.js):
13 halaman — dashboard, computers (+detail), groups, software, deploy, patches,
	scripts, policies, alerts, reports, remote, directory, users. Tanpa build step.

Batas yang diketahui: relay mengirim apa pun yang agent post. `agent/relay.mjs`
menerima `sendFrame` sebagai callback dan agent bawaan tidak memasoknya, jadi
koneksi live akan duduk kosong sampai ada capture layar yang dikonfigurasi.

### Fase 5 — Verify + audit ✅

58/58 test hijau. 12 bug ditemukan & diperbaiki pada pass pertama; 7 lagi pada pass kedua.
Bug terakhir pass pertama: `POST /api/remote-sessions/:id/input` tidak mengecek `mode`, sehingga
sesi `view` — yang persis yangsaid ke end user saat minta persetujuan — menerima
ketikan. Satu-satunya pembatas adalah tombol disabled di browser. Regression test:
`tests/api.test.js` "a view session accepts no input; only a control session does".

#### Pass kedua — audit per-menu, semua diuji langsung ke agent nyata

Tiap menu/fitur diuji langsung ke `DESKTOP-99V1N58` (computer id 2, agent sungguhan di
mesin ini), bukan ke mock. Yang ditemukan:

| # | Temuan | Dampak | Perbaikan | Test |
|---|---|---|---|---|
| 1 | `GET /api/packages/:id/file` ada di `/api/`, bukan `/api/agent/` | **Setiap** instalasi software gagal 401 di seluruh fleet — tidak ada satu pun yang bisa jalan | Dipindah ke `/api/agent/`, SELECT dipersempit ke `id, filename, sha256` | Test lama lulus karena memakai cookie admin; sekarang fetch sebagai agent |
| 2 | Tidak ada allowlist ekstensi paket, padahal `PLAN.md:123` mengklaim ada | `.bat` `.vbs` `.js` `.hta` diterima lalu dieksekusi agent | Allowlist `.msi/.msix/.exe/.zip/.ps1/.cmd` di upload | "package upload refuses an executable extension outside the allowlist" |
| 3 | Tidak ada `PATCH /api/patches/:id` | Patch yang sudah masuk katalog tidak bisa di-approve — alur inti modul | Route + tombol approve/withdraw + audit | "a patch can be approved and withdrawn after it is added" |
| 4 | Tidak ada `PATCH`/`DELETE /api/scripts/:id`, keduanya ada di `ROLE_RULES` | Tombol delete di console selalu 405 | Kedua route; delete ditolak (409) kalau sudah pernah ada run, supaya `script_runs` tetap terbaca | "a script can be edited and deleted..." |
| 5 | Job report `state:'done'` tanpa `result` dicatat sukses | Run tersimpan sukses dengan stdout/exit_code null, alert tidak pernah menyala | 400 dengan pesan jelas | "a done report with no result is refused..." |
| 6 | 44 atribut `style="width:NNNpx"` | CSP `style-src 'self'` tanpa `unsafe-inline` → browser membuang semuanya, baris render kosong | Dihapus; diganti kelas `.w110 .w120 …` + `input { max-width: 340px }` | — |
| 7 | 4 kredensial asli di file yang di-commit | Literal sudah dihapus dari working tree | Dibaca dari env / `Read-Host -AsSecureString` | — |

> Koreksi untuk #7: laporan sebelumnya menyebut "di git history". `UEM` **tidak punya `.git`** —
> tidak ada history untuk ditulis ulang. Yang ada hanya file di disk, dan working tree sudah bersih.
> Yang masih perlu dirotasi hanya password superuser `postgres` (§4.2).

Dua di antaranya (#1, #3) adalah bug yang tidak akan pernah ketahuan dari membaca kode:
#1 lolos karena test-nya sendiri keliru, #3 karena tidak ada tombol di UI untuk
menyingkirkan bahwa alurnya buntu.

Ditambahkan juga: form edit di halaman script detail (`public/app.js`), dan runbook
lockout akun di `docs/RUNBOOK.md` — sebelumnya tidak ada prosedur tertulis untuk
memulihkan admin yang terkunci 15 menit oleh `LOCK_THRESHOLD`.

Yang **tidak** bisa ditutup dari dalam repo: load test 500 agent, drill backup/restore,
TLS di belakang proxy sungguhan. (Rotasi kredensial dan run Postgres nyata sudah selesai —
lihat §5.5.)

### Fase 6 — Docs ✅

[README.md](file:///d:/Henok/Projects/UEM/README.md) — setup, konfigurasi, arsitektur, batasan.
[docs/RUNBOOK.md](file:///d:/Henok/Projects/UEM/docs/RUNBOOK.md) — triage, backup, upgrade.
[docs/READINESS.md](file:///d:/Henok/Projects/UEM/docs/READINESS.md) — laporan readiness
production: apa yang terbukti, apa yang masih terbuka, dengan perintah yang menutupnya.

---

## 4. Verify build

```
tests 62 · pass 62 · fail 0     (SQLite:  npm test)
tests 62 · pass 62 · fail 0     (Postgres: node tests/run-pg.mjs)
node --check public/app.js && node --check server.js  → both OK
node scripts/migrate.mjs check → ok: every applied migration matches its file
scripts/smoke.ps1 → SMOKE TEST PASSED
```

| Cek live | Hasil |
|---|---|
| `/health` | `{"status":"ok","driver":"postgres"}` |
| `/api/login` | session cookie, role admin |
| `/api/agent/heartbeat` | `{"computerId":1,"ok":true}` |
| Inventory | 44 software dari CIM nyata |
| Frontend | 200, 13 halaman |
| Latency health | 12.4 ms/call |
| `/api/reports/dashboard` | machines, alerts, jobs, deployments, patches, top software |
| `/api/reports/audit` | 4 baris, `total` konsisten dengan `limit` |
| `/api/directory-sync/sources` | create + list; `keyConfigured:false` bila `DIRECTORY_KEY` kosong |
| `/api/remote-sessions` | create → agent accept → `active` |
| Relay agent → operator | POST frame `{"delivered":1}` → SSE `event: frame` + `id:` untuk replay |
| Rate limit (default, `RATE_LIMIT` unset) | 429 pada attempt ke-11 dari 10/min; `x-ratelimit-remaining` 9→0; password yang benar juga ditolak selama bucket penuh |
| Account lockout | 423 pada 5 kegagalan berturut-turut, lock 15 menit, `failed_logins` ter-reset |
| Migration up/down/up | `down 1` menghapus `directory_sources`; `up` mengembalikannya; computers 5, audit 401, scripts 11 utuh |
| Migration baseline guard | `down 2` melewati 0001 dengan `skipped`, tidak pernah drop semua tabel tanpa `--force` |
| Role rules vs route | 28 rules, 0 declared-but-unimplemented |
| Relay operator → agent | POST input → `202 {"queued":1}` → agent poll melihat `pending` |
| `view` session + input | **403 `this is a view-only session`** (regression) |

### 4.2 Pass kedua — switch ke Postgres sebagai DB production

Menjalankan seluruh suite di atas **di driver Postgres** (bukan hanya SQLite) menemukan tiga
hal yang tidak akan pernah ketahuan dari membaca kode, karena SQLite menutup semuanya di balik
satu global write lock:

| # | Temuan | Dampak nyata | Perbaikan | Bukti |
|---|---|---|---|---|
| 8 | `src/db.js` fallback diam ke `postgres://postgres:postgres@127.0.0.1:5432/uem` | Deploy yang lupa `DATABASE_URL` **tidak gagal** — ia connect dengan password yang dikenal publik, sebagai user yang salah, dengan hak yang salah | `process.exit(1)` dengan pesan yang menyebut bentuk yang diharapkan | `DB_DRIVER=postgres` tanpa `DATABASE_URL` → boot ditolak |
| 9 | `consumeEnrollmentToken`: SELECT lalu UPDATE (`src/agents.js`) | Run provisioning yang menempelkan satu token `maxUses:1` ke banyak mesin akan **mendaftarkan semuanya** — semua baca `uses=0`, semua increment | Satu `UPDATE` kondisional; `WHERE` jadi arbiter, yang kalah Told "already used" | 12 enroll konkuren → tepat 1 sukses. Dibuktikan non-vakus: dengan fix dikembalikan, suite melaporkan `12 !== 3` |
| 10 | `fireAlert`: cek `dedupe_key` lalu insert (`src/routes/alerts.js`) | 8 evaluasi alert konkuren semua menemukan "tidak ada alert terbuka" dan **semua insert 8 alert** | `db.tx()` + `SELECT … FOR UPDATE`. `INSERT … SELECT … WHERE NOT EXISTS` dicoba lebih dulu dan **tidak berhasil** — pada READ COMMITTED tiap statement ambil snapshot saat mulai, jadi 8 insert yang mulai sebelum ada yang commit semuanya melihat tabel kosong. Kegagalan itu dicatat di kode karena terlihat benar | 8 `evaluateAlerts()` konkuren → tepat 1 alert |
| 11 | `tx()` SQLite = satu transaksi global | `BEGIN` kedua = `cannot start a transaction within a transaction` — caller konkuren (deploy, inventory, directory-sync, alert) crash | `tx()` jadi reentrant (gabung transaksi yang terbuka) **dan** serialize caller konkuren | Suite SQLite tetap hijau 62/62 setelah #10 |

### 4.3 Pass ketiga — pengetesan live frontend → agent (2026-10-02)

Untuk pertama kalinya frontend, API, dan **agent sungguhan di perangkat ini** diuji
bersamaan. Yang penting: **lima dari temuan di sini tidak mungkin ditemukan oleh suite API
yang ada**, karena kegagalannya ada di proses agent atau di renderer browser, bukan di
respons HTTP.

| # | Temuan | Dampak nyata | Perbaikan | Bukti |
|---|---|---|---|---|
| 12 | `public/app.js:910` memanggil `remoteSession(id)` padahal tanda tangannya `(id, s)` dan baris pertama membaca `s.mode` | **Seluruh halaman Remote tidak bisa dibuka.** Setiap klik sesi melempar `TypeError: Cannot read properties of undefined (reading 'mode')`. Test API tetap hijau karena tidak pernah merender tombol lalu mengkliknya | Parse `data-s` dan teruskan objek sesinya | `tests/live-browser.mjs` → 32/32, `no uncaught exceptions: clean` |
| 13 | `runInstall` menjalankan paket dengan `execFile(dest, args)` — yaitu menganggap `CreateProcess` bisa mengeksekusi berkas itu sendiri | `CreateProcess` Windows **tidak bisa** menjalankan berkas document-type. Diukur di perangkat ini: `.ps1`/`.js` → `EFTYPE`, `.cmd`/`.bat` → `EINVAL`, hanya `.exe` (PE) yang jalan. Allowlist menerima 6 tipe, jadi **5 dari 6 tidak bisa terpasang** — dan `.exe` justru satu-satunya yang tidak butuh installer | Tiap tipe dijalankan lewat tool yang bisa menjalankannya (`msiexec`, `Add-AppxPackage`, `Expand-Archive`, `powershell -File`, `cmd /c`); agent menolak boot kalau ada tipe di allowlist server yang tak punya runner | Target deployment live: `status=installing, error=spawn EFTYPE` → test sync allowlist↔runner (dibuktikan non-vakus: hapus `.cmd` → test gagal menyebut `.cmd`) |
| 14 | `fireAlert` dedupe hanya pada `dedupe_key`, tanpa `rule_id` | `defaultDedupeKey('disk_low')` = `disk_low:{computer_id}` untuk **semua** rule disk. Dua rule dengan ambang berbeda saling menindas; selama alert rule pertama belum di-ack, rule kedua tidak akan pernah berbunyi. Terlihat live: rule 1 berbunyi 03:40, setelahnya rule yang lebih ketat tidak bisa berbunyi sama sekali — **rule yang paling konservatif justru jadi yang tak terjangkau** | Dedupe di-scope per `rule_id` | `two rules of the same kind can both alert on one machine` gagal dengan pesan produksi bila fix dikembalikan; `one rule still raises only one alert` membuktikan dedupe per-rule tidak melemah |
| 15 | `src/routes/auth.js:192` memanggil `clientIp(req)` di handler yang hanya destructure `{ res, user, params }` | `ReferenceError: req is not defined` **setelah** `revokeEnrollmentToken()` sempat commit. Operator diberi tahu revoke gagal padahal berhasil, dan `uem_metrics_collection_errors` naik tiap percobaan | `req` ditambahkan ke destructuring | Live: `token revoke works — status 200` (sebelumnya 500) |
| 16 | `validateCriteria` menerima `{field, op, value}` tanpa wrapper `all`/`any`/`none` | Tiga array kosong → `evaluateCriteria` `true` secara vakum. Group yang **terbaca seperti filter** diam-diam cocok untuk **seluruh fleet** | Refuse dengan 400 | Live: 4 bentuk vakus ditolak; `bare criterion — status 400` |

Tiga kegagalan lain yang awalnya terlihat seperti bug produk ternyata **salah harness**, dan
semuanya dijelaskan dari sumber, bukan ditebak: jendela tunggu 90–120 detik untuk agent yang
memakai siklus poll 300 detik; `disk_low` yang dikiranya baca `thresholdGb` padahal
`minimumFreeGb`; dan `script-runs/:id` yang dikira ada padahal route-nya tidak pernah ada.

Pelajaran yang lebih penting dari closes-nya: **suite SQLite yang hijau tidak pernah jadi bukti
path Postgres benar.** Itu alasannya blocker "Postgres belum pernah disentuh" layak ditutup
daripada ditutupi dokumentasi.

Postgres sekarang DB production: role non-superuser khusus `uem_app` pada database `uem_app`,
loopback saja (`pg_hba_file_rules` → `127.0.0.1`/`::1`, `scram-sha-256`, tanpa rule
`0.0.0.0/0`). `listen_addresses` sengaja **tidak** diubah: tidak menambah keamanan dan
restart berisiko lima aplikasi lain yang berbagi instance Postgres ini.

Perbaikan sekunder di pass yang sama: `UEM_PSQL` untuk override path `psql.exe` yang tadinya
hardcode di 3 tempat, `runbook` yang akhirnya memuat perintah `createdb`/`CREATE ROLE` yang
tadinya hilang (itulah gap yang membuat task ini butuh kerja manual), dan Quick start README
yang sekarang Postgres duluan karena itu target deploy.

---

## 5. Audit

**Verdict: jangan release ke produksi.** Blocker yang tersisa tidak lagi termasuk "uji
Postgres" — sudah tertutup di §4.2. Yang tersisa: rotasi password superuser, load test, backup/restore
drill, dan TLS di belakang proxy sungguhan. Laporan lengkap dengan perintah yang menutup
setiap item ada di `docs/READINESS.md`.

---

## 6. Production readiness

Indikator lengkap ada di
[uem-production-readiness.md](file:///C:/Users/henok/.gemini/antigravity/brain/d7c18e55-7e9d-4f66-a929-3b076c06b224/uem-production-readiness.md).

Ringkas: **26 indikator terpenuhi, 12 parsial/belum, 7 belum diuji.**
