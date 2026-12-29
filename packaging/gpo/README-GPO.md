# UEM Agent Deployment via Group Policy

How to push `install-agent.cmd` to machines with a GPO computer-startup scheduled
task. Everything here was written against a real install; the two things that
break most deployments (the SYSTEM identity and the 32-bit redirection of
`C:\Windows\System32`) are called out where they matter.

## Contents

1. [What gets deployed](#1-what-gets-deployed)
2. [Stage the payload](#2-stage-the-payload)
3. [Create the GPO](#3-create-the-gpo)
4. [The scheduled task, field by field](#4-the-scheduled-task-field-by-field)
5. [Security filtering](#5-security-filtering)
6. [Computer startup vs user logon](#6-computer-startup-vs-user-logon)
7. [Verify](#7-verify)
8. [Failure modes](#8-failure-modes)
9. [Rollback](#9-rollback)

---

## 1. What gets deployed

| Path on the target machine | Purpose |
|---|---|
| `\\domain\sysvol\domain\scripts\uem\install-agent.cmd` | Entry point GPO calls |
| `\\domain\sysvol\domain\scripts\uem\install-agent.ps1` | The real installer |
| `\\domain\sysvol\domain\scripts\uem\agent.mjs` | Payload, copied from `agent\agent.mjs` |
| `\\domain\sysvol\domain\scripts\uem\UemAgentService.exe` | Service host, see `build-msi.md` |

`agent.mjs` is a copy, not a live link. The installer copies it to
`%ProgramFiles%\UEM\Agent`; SYSVOL stays read-only.

The GPO target is `\\domain\sysvol\domain\scripts\uem\install-agent.cmd`. Do not
point it at the MSI. MSI-from-GPO is supported but it is a second code path with
its own failure handling, and `Mode script` has no Windows Installer dependency at
all, which matters on locked-down builds.

## 2. Stage the payload

On the machine that will build the MSI (or any admin workstation), produce
`UemAgentService.exe` per `build-msi.md`:

```
csc /nologo /target:exe /platform:x64 /out:UemAgentService.exe UemAgentService.cs
```

Then copy four files into the SYSVOL scripts folder:

```
robocopy . \\domain\sysvol\domain\scripts\uem install-agent.cmd install-agent.ps1 agent.mjs UemAgentService.exe /COPY:DAT
```

Verify the service host is 64-bit. It must be, because the MSI and the script
both register the agent as a 64-bit service:

```
dumpbin /headers UemAgentService.exe | findstr machine
```

**ACLs on the SYSVOL folder.** The startup task runs as SYSTEM and needs read.
Nothing needs write.

| Principal | Rights | Applies to | Inherited |
|---|---|---|---|
| `DOMAIN\Domain Computers` | Read & execute | This folder + subfolders | Yes |
| `DOMAIN\Domain Admins` | Full control | This folder only | No |
| `Authenticated Users` | Read & execute | This folder only | Yes |
| `Everyone` | **Read & execute** | **This folder only** | No |

The last row matters: GPO applies the task by reading the SYSVOL path under the
*domain computer's* token in some configurations, and the Computer Users group is
not always in Domain Computers on a hardened domain. Denying write to `Everyone`
is not sufficient by itself - remove inherited write from any other ACE first:

```
icacls \\domain\sysvol\domain\scripts\uem /inheritance:r
icacls \\domain\sysvol\domain\scripts\uem /grant "DOMAIN\Domain Computers":(RX)
icacls \\domain\sysvol\domain\scripts\uem /grant "DOMAIN\Domain Admins":(F)
icacls \\domain\sysvol\domain\scripts\uem /grant "Authenticated Users":(RX)
icacls \\domain\sysvol\domain\scripts\uem /remove:g "DOMAIN\Users" "BUILTIN\Users"
```

Test it as the computer account before deploying to 300 machines:

```
psexec \\target-01 -s cmd /c "\\domain\sysvol\domain\scripts\uem\install-agent.cmd" -ServerUrl https://uem.example.com -EnrollToken <token> -Mode script
```

## 3. Create the GPO

1. Open `gpedit.msc` / Group Policy Management on a **Domain Controller**.
2. Create a GPO named `UEM Agent - Computer Startup Install`.
   Link it to an OU, not the domain root. Linking at the root ships to machines
   that have no business being managed, including build agents.
3. Edit the GPO. `Computer Configuration` > `Policies` >
   `Windows Settings` > `Scripts (Startup/Shutdown)`.
4. Right-click `Startup` > `Add` > `PowerShell Scripts`. (The GPO snap-in calls
   PowerShell scripts "Startup" and .cmd/.bat "Scripts" - two separate nodes.)
   To call the `.cmd` shim, use **Scripts (Windows)** > `Startup` > `Add` instead.
5. Name: `UEM Agent Install`.
6. Script source: **Script from a network location**, or **Script from a URL**.
   Local Script does not work here; there is no per-machine file share in use.

    - Network location:
      `\\domain\sysvol\domain\scripts\uem\install-agent.cmd`
    - The URL form is better if you have one: it fails fast on a machine with no
      route to SYSVOL instead of hanging the startup timeout.

## 4. The scheduled task, field by field

| Field | Value | Why |
|---|---|---|
| **General tab: Run whether user logged on or not** | **Selected** | Required. Unselected runs it in the logged-on user's interactive session. |
| **General tab: Run with highest privileges** | **Selected** | Required. `sc.exe create`, `New-Service` and `HKLM` writes all need elevation. |
| **Trigger tab** | `At startup`, delay `30 seconds` | See section 6. |
| **Actions tab: Program/script** | `\\domain\sysvol\domain\scripts\uem\install-agent.cmd` | UNC path. A mapped drive does not exist for SYSTEM. |
| **Actions tab: Add arguments** | `-ServerUrl https://uem.example.com -EnrollToken abc123 -Mode script` | Quoted values need no embedded quotes; PowerShell receives them as separate argv entries because the shim passes `%*` through `-File`. |
| **Actions tab: Start in** | `\\domain\sysvol\domain\scripts\uem` | Only used for relative paths. Leave it set anyway; some shims resolve relative paths against it. |

### Per-machine vs per-user parameters

`-ServerUrl` and `-EnrollToken` are **per-machine** values and belong in the
Add arguments box, once, on the task. They are not per-user settings: the agent is
a machine identity, `src/agents.js` issues the burned credential per computer, and
the agent sends `hostname()` uppercased on every call.

**Do not store the enrollment token as a preference.** A GPO preference file is
readable by any domain user on a machine where they have write access, and the
enrollment token is a credential: one use, and burning it registers a machine. If
you use a preference item, restrict the file to `DOMAIN\Domain Admins` and
`SYSTEM`, full control, no inheritance.

The token is **single-use by default** (`maxUses = 1`, `src/agents.js` line 26).
One token cannot enrol 300 machines. The two ways to handle that:

- Create one token per machine through `POST /api/enrollment-tokens` with
  `maxUses` set to the batch size. One call, `maxUses: 300`, burns down over the
  rollout. This is the pragmatic choice.
- Or roll out in batches and issue a token per batch.

Once a machine has enrolled, the token is never needed again: `agent.mjs` line 425
reads `UEM_ENROLLMENT_TOKEN` only when no credential exists on disk, and the
installer is idempotent, so a re-run with the same (already spent) token exits 0
without touching the server.

### The GPO object names, exactly

| Object | Name |
|---|---|
| GPO | `UEM Agent - Computer Startup Install` |
| Startup item | `UEM Agent Install` |
| Task path it produces | `\Microsoft\Windows\Startup\UEM Agent Install` |
| Installed service | `UEMAgent` (`UEM Endpoint Agent`) |
| Install directory | `%ProgramFiles%\UEM\Agent` |
| State file | `%ProgramData%\UEM\state\agent.json` |
| Agent log | `%ProgramData%\UEM\logs\agent.log` |
| Installer log | `%ProgramData%\UEM\logs\install-agent.log` |

## 5. Security filtering

Under `Security Filtering` on the GPO itself, add the computer groups you intend
to deploy to, e.g. `UEM-Managed-Workstations`. Do not use `Authenticated Users`.

Then **set `Run whether user logged on or not` + `Run with highest privileges`**,
which means the task runs as the **SYSTEM** account on the target machine
(`NT AUTHORITY\SYSTEM`, not a domain account).

Consequences that are not optional to think about:

- SYSTEM has effectively full control of the machine. The payload it runs is
  trusted code. Whatever ACL you put on the SYSVOL folder is therefore your
  entire supply-chain control: anyone who can write there can run code as SYSTEM
  on every machine in scope. Write access must be Domain Admins only, and audit
  it:

  ```
  Get-ChildItem \\domain\sysvol\domain\scripts\uem -Recurse |
    Get-Acl | Where-Object { $_.Access | Where-Object {
      $_.IdentityReference -match 'Everyone|Users|Authenticated' -and $_.FileSystemRights -match 'Write|Modify|FullControl' } }
  ```

- There is no per-machine secret in this design, so no secret has to be
  distributed to end users. The token is in the GPO, readable by administrators
  and by anyone who can edit the GPO. Scope it to a group of admins only.
- SYSTEM's network access is a machine credential. If your server authenticates
  agents by source IP or by a firewall rule keyed to a domain user, it will not
  match. The agent has no machine-certificate support; the only credential is the
  `x-agent-token` header.

If your AD hardening policy requires domain service accounts rather than SYSTEM,
that is a different deployment shape: create a `uem-agent-svc` user, grant it
`Log on as a service`, and change `ServiceName`'s `ObjectName` in
`install-agent.ps1`. The agent runs no admin work itself, so a non-admin service
account is viable; it is only the `patch` job handler that would then need
elevation, and the agent already reports that limitation honestly.

## 6. Computer startup vs user logon

**Use computer startup.** Three reasons, all of them load-bearing:

1. The agent is machine-wide. It has to run when nobody is logged on: a server
   with no interactive session is exactly the machine you most want reporting in.
2. A user-logon script runs under the user, needs the elevation the Startup tab
   cannot grant reliably, and does not run on machines nobody logs into.
3. `agent.mjs` reads `hostname()` and collects machine-wide CIM data. Running it
   per user would produce duplicate machines per login.

**Delay the trigger.** Do not run at `At startup` with zero delay. The task fires
before the network stack, the DNS client and the anti-malware service are up, so:

- `Agent.mjs` cannot reach the server, so enrollment fails.
- The installer retries for up to `-SmokeTimeoutSeconds` (default 90) and exits
  non-zero, which is a red status bar for something that is only a race.

Set the delay to **30 seconds**, or to **random delay up to 2 minutes** on a large
scope. The second is better past ~50 machines: 300 machines booting from one
reboot window all hitting the same server at the same second is self-inflicted
load, and the server's agent rate limit is 1200 requests/minute per IP
(`server.js` line 144). The agent also jitters its own cadence (`agent.mjs`
line 440) but it cannot jitter its own first run.

Two further startup-specific traps:

- **32-bit redirection.** `C:\Windows\System32` on a 64-bit machine is
  `System32` from a 32-bit process. A 32-bit scheduled task silently runs
  `System32` as `SysWOW64` and then 32-bit `node.exe` if one is on PATH. Build
  the service host `/platform:x64` and keep the task on the native task
  scheduler, which is 64-bit by default.
- **SCCM coexistence.** If SCCM also installs via a computer-startup task, set the
  UEM trigger to a random delay so neither task contends for the MSI mutex during
  boot.

## 7. Verify

On a test machine, before rolling out:

```
gpupdate /force
gpresult /r /scope computer /v | findstr /i "UEM Agent"
sc query UEMAgent
type "%ProgramData%\UEM\logs\agent.log"
type "%ProgramData%\UEM\logs\install-agent.log"
```

Then confirm the machine appears in the console at `http(s)://<server>/` and that
`GET /api/computers?search=<hostname>` returns it. The agent must show `online`;
the server marks a machine `overdue` after 5 minutes without a heartbeat and
`offline` after 30 (`server.js` lines 311-313).

`agent.log` is the one that matters. The agent writes no log of its own, so
`%ProgramData%\UEM\logs\agent.log` is written by the service host and contains the
agent's own JSON lines, for example:

```
2026-10-01T05:41:08.221Z [svc] node version ok: 24.20.0
2026-10-01T05:41:08.400Z [svc] agent started pid=3140 server=https://uem.example.com
2026-10-01T05:41:10.115Z [agent] {"t":"2026-10-01T05:41:10.114Z","msg":"enrolled","computerId":412}
```

A machine stuck at `agent starting` with no `enrolled` line means the enrollment
token was wrong, already spent, or expired.

## 8. Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Task never runs | `Run with highest privileges` unchecked | Enable it. `sc.exe create` returns access denied without elevation. |
| `exit 9009` | Shim cannot find `install-agent.ps1` | All files must be in the same SYSVOL folder; `%~dp0` is the only path the shim relies on. |
| Exit 3 | Node.js missing or older than 22 | `package.json` requires `>= 22`. Install the MSI first, or add it as a GPO package prerequisite. |
| Exit 4 | Payload missing | `agent.mjs` and `UemAgentService.exe` must be next to the `.ps1`. |
| Exit 6 | `sc.exe create` failed | Another service named `UEMAgent` exists, or the service is marked for deletion and still needs a reboot. |
| Exit 7, `/health` reachable | Token wrong or already spent | Issue a new token. One token, one machine, unless `maxUses` was raised. |
| Exit 7, `/health` not reachable | Server URL or binding | `server.js` binds `HOST` or `127.0.0.1` by default. A client cannot reach a server bound to loopback; set `HOST=0.0.0.0` on the server. |
| Agent enrolled, then nothing | Server restarted | The server is stateless per agent; check the `x-agent-token` header still resolves, i.e. the agent row is `active` and not `revoked`. |
| Machine shows `offline` after install | Clock skew | Token comparison is time-sensitive: `consumeEnrollmentToken` rejects an expired token by `expires_at`. Sync time. |

## 9. Rollback

Remove the GPO link from the OU. That stops future installs but leaves installed
agents running, which is usually what you want during an incident.

To actually remove the agent from a machine:

```
sc stop UEMAgent
sc delete UEMAgent
del /f /q "%ProgramFiles%\UEM\Agent\agent.mjs"
del /f /q "%ProgramFiles%\UEM\Agent\UemAgentService.exe"
reg delete "HKLM\SOFTWARE\UEM\Agent" /f
```

Revoke the machine's credential on the server as well, or the row stays `active`
in the console. `POST /api/computers/:id/agent/revoke` sets it to `revoked` and the
agent then logs `agent credential rejected` on every tick, which is the correct
and visible outcome.

`%ProgramData%\UEM\state\agent.json` holds the burned-in credential in plaintext.
Delete it as part of any decommission.
