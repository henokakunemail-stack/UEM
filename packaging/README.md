# UEM Agent Packaging

Windows deployment for the UEM endpoint agent. Everything in this folder is
packaging; none of it is on the agent's runtime path.

## Contents

| File | What it is |
|---|---|
| `uem-agent.wxs` | WiX Toolset v3 MSI source. Installs the agent and registers the `UEMAgent` service. |
| `svc-host\UemAgentService.cs` | The Windows service host. 130 lines of C# whose only job is to run `node agent.mjs` correctly. See "Why a service host is needed". |
| `install-agent.ps1` | The parameterised installer. Idempotent, GPO-friendly, no MSI required. |
| `install-agent.cmd` | One-line shim so a GPO startup item can invoke the `.ps1` without quoting pain. |
| `build-msi.md` | How to compile the `.wxs`, and the honest status of that on this machine. |
| `gpo\README-GPO.md` | The GPO deployment procedure. Read this one for a rollout. |

## Prerequisites

| Requirement | Why | Source |
|---|---|---|
| Node.js **x64, version 22 or newer** | `agent.mjs` is an ES module run by the `node` binary. There is no bundled executable. | `package.json` line 8: `"engines": { "node": ">=22" }` |
| Administrator | Creates a service and writes `HKLM`. | Inherent |
| WiX Toolset v3.11 or later | Only to build the MSI. Script mode needs nothing. | `build-msi.md` |
| A `.NET Framework` C# compiler | Only to build the service host. Present on Windows in-box at `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`. | `build-msi.md` |
| One enrollment token | Single-use by default. See "Tokens". | `src/agents.js` line 26 |

The agent itself has **no dependencies** beyond Node. It imports only `node:*`
built-ins. It has no `node_modules`, reads no config file, and installs nothing -
that is this folder's job.

## What the agent actually reads

Verified against `agent/agent.mjs`. This is the whole configuration surface:

| Input | Where | Notes |
|---|---|---|
| `UEM_SERVER` | line 25 | Server base URL. Default `http://127.0.0.1:3000`. |
| `UEM_ENROLLMENT_TOKEN` | line 425 | One-use token. **Only read when no credential is on disk.** |
| `UEM_STATE_DIR` | line 26 | State dir. Default `<script dir>\.state`. |
| `UEM_AGENT_TIMEOUT_MS` | line 185 | Per-request timeout. Default `300000`. |
| `--once` | line 446 | Single tick, then exit. For testing. |
| `--enroll <token>` | line 450 | Enroll and exit. |

Three consequences that shape the whole design:

1. **There is no config file and no `--server` flag.** The server URL can only
   reach the agent through `UEM_SERVER`, so whatever registers the service has to
   supply it.
2. **The agent writes no log file.** `log()` at line 52 writes JSON to stdout,
   which the SCM discards. The service host tees stdout to
   `%ProgramData%\UEM\logs\agent.log`.
3. **`--enroll` must never be passed to the service.** `loop()` reads
   `UEM_ENROLLMENT_TOKEN` itself and only enrolls when `state.token` is empty, so
   an already-enrolled machine resumes its burned-in credential. Passing `--enroll`
   on every start would burn a second single-use token per reboot and then fail.

## Why a service host is needed

The SCM will only start a process that calls `StartServiceCtrlDispatcher`.
`node.exe` is a console application and never calls it. So this, which is the
obvious approach, installs a service that fails with **error 1053** and never
runs:

```
sc create UEMAgent binPath= "C:\Program Files\nodejs\node.exe C:\...\agent.mjs" start= auto
```

`svc-host\UemAgentService.cs` is the standard fix and nothing more. It resolves
`node.exe`, enforces the version floor at start, launches `node agent.mjs` with
`UEM_SERVER` / `UEM_ENROLLMENT_TOKEN` / `UEM_STATE_DIR` set, tees the child's
stdout to a log file, and exits the service when the child exits so the
restart-on-failure actions actually fire. It is 130 lines and contains no agent
logic.

## Which account runs the service

**LocalSystem**, and this is a deliberate choice rather than a default.

The agent executes work the server pushes to it: `install` jobs run `msiexec`,
`script` jobs run `powershell.exe`, `patch` jobs drive the Windows Update COM
API, `reboot` jobs call `shutdown.exe /r`. All of that needs machine-level
rights, and a non-admin service account would make most of it fail at runtime
with a permission error that looks like a server bug.

LocalSystem is the account Windows itself uses for this, it needs no LSA secret
and no password rotation, and it removes the failure mode where a domain service
account's password expires and the service stops authenticating mid-rollout.

The cost is real and worth stating: a LocalSystem service is full control of the
machine, so **anything that can modify `agent.mjs` or the service host can run
code as SYSTEM**. That is why the files live under `%ProgramFiles%` with default
inherited ACLs, the state directory is `SYSTEM`/`Administrators` only, and the
GPO ACL table in `gpo\README-GPO.md` grants `Everyone` read but never write.

If your AD hardening policy forbids LocalSystem, the change is one `sc.exe config`
line and a `Log on as a service` grant. See the note at the end of
`gpo\README-GPO.md` section 5.

## Tokens

An enrollment token is **single-use by default** (`maxUses = 1`,
`src/agents.js` line 26). One token will enrol exactly one machine, and
`POST /api/agent/enroll` returns 403 with the reason on the second attempt
(`unknown enrollment token` / `enrollment token already used` / `expired` /
`revoked`).

For a 300-machine rollout, create one token with `maxUses = 300` via
`POST /api/enrollment-tokens`, or one token per batch. See `gpo\README-GPO.md`.

Re-running the installer with an already-spent token is harmless: the machine
already holds a burned-in credential in `agent.json`, so the installer exits 0
without contacting the server.

## Silent install: MSI mode

```
msiexec /i uem-agent.msi SERVERURL="https://uem.example.com" ENROLLMENTTOKEN="<token>" /qn /norestart
```

With a log:

```
msiexec /i uem-agent.msi SERVERURL="https://uem.example.com" ENROLLMENTTOKEN="<token>" /qn /norestart /l*v "%ProgramData%\UEM\logs\msiexec.log"
```

Properties are PUBLIC (uppercase), so they must be set on the command line, not
in a transform. `SERVERURL` and `ENROLLMENTTOKEN` have no defaults and are both
required: the package refuses to install without them rather than producing an
agent that quietly never enrols.

The MSI also refuses to install if no `node.exe` is found, or if the installed
Node major is below 22.

MSI installation goes to `%ProgramFiles%\UEM\Agent\bin` and writes its settings
to `HKLM\SOFTWARE\UEM\Agent`. MSI cannot write a service's environment block and
a service cannot inherit one from `msiexec`, so the settings travel through the
registry and the host reads them from there.

## Silent install: script mode

No MSI, no Windows Installer. This is the mode to use from GPO and on builds
where MSI is policy-restricted.

```
install-agent.cmd -ServerUrl "https://uem.example.com" -EnrollToken "<token>" -Mode script
```

Or directly:

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File install-agent.ps1 -ServerUrl "https://uem.example.com" -EnrollToken "<token>" -Mode script
```

`-SharedSecret` is accepted as an alias for `-EnrollToken`.

To pull the payload from the server instead of staging it locally:

```
install-agent.cmd -ServerUrl "https://..." -EnrollToken "<token>" -Mode script -FromUrl
```

`-FromUrl` needs an absolute URL. The server does **not** serve the agent
payload at a fixed path: its only file endpoint is
`GET /api/packages/:id/file`, which serves operator-uploaded deployment
packages. Serve the payload yourself, or use `-PayloadUrl` to point at wherever
you staged it.

### All parameters

| Parameter | Default | Notes |
|---|---|---|
| `-ServerUrl` | required | `http://` or `https://`. Trailing `/` is stripped. |
| `-EnrollToken` / `-SharedSecret` | required | From the console. |
| `-InstallDir` | `%ProgramFiles%\UEM\Agent` | |
| `-ServiceName` | `UEMAgent` | Must match the MSI. |
| `-Mode` | `script` | `msi` or `script`. |
| `-Force` | off | Re-run and re-enroll an existing service. |
| `-FromUrl` | off | Fetch payload rather than use local files. |
| `-PayloadUrl` | derived | Explicit URL; overrides `-FromUrl`. |
| `-LogPath` | `%ProgramData%\UEM\logs\install-agent.log` | |
| `-RequiredNodeMajor` | `22` | Mirrors `package.json`. |
| `-SmokeTimeoutSeconds` | `90` | How long to wait for enrollment. |

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Installed, or already installed and enrolled. |
| 2 | Bad parameters. |
| 3 | Node.js missing or below the required major. |
| 4 | Payload could not be staged. |
| 5 | Install step failed. |
| 6 | Service registration failed. |
| 7 | Smoke check failed: installed but not enrolled. |

Idempotency: the script exits 0 when the service exists and
`%ProgramData%\UEM\state\agent.json` holds a credential. That makes it safe to
put in a GPO that runs every boot; it costs one service query and one JSON read.

## Uninstall

### MSI mode

```
msiexec /x uem-agent.msi /qn /norestart
```

or `Programs and Features` > `UEM Windows Agent`. The `ServiceControl` row has
`Remove="uninstall"`, so the service is deleted, stopped and removed by Windows
Installer. Program files and registry values are removed; the state directory is
left behind on purpose, see below.

### Script mode

```
sc stop UEMAgent
sc delete UEMAgent
```

Then, to match an MSI uninstall exactly:

```
reg delete "HKLM\SOFTWARE\UEM\Agent" /f
del /f /q "%ProgramFiles%\UEM\Agent\agent.mjs"
del /f /q "%ProgramFiles%\UEM\Agent\UemAgentService.exe"
rd /s /q "%ProgramFiles%\UEM\Agent"
```

### Do this either way

`%ProgramData%\UEM\state\agent.json` holds the burned-in per-machine credential
**in plaintext** (`STATE_FILE`, `agent.mjs` line 27). Deleting the service does
not delete it. Remove it on any decommission:

```
del /f /q "%ProgramData%\UEM\state\agent.json"
```

And revoke the credential on the server, or the machine stays `active` in the
console and keeps trying to check in:

```
POST /api/computers/:id/agent/revoke
```

Requires an admin session. After that the agent logs
`agent credential rejected` on every tick, which is the intended behaviour: it
keeps running and waiting for a new token rather than disappearing.

## Uninstall is not clean if you deploy both ways

Running script mode after MSI mode installs the same files into the same
directory with no Windows Installer involvement. Windows Installer will then
refuse to repair or uninstall cleanly, because it no longer owns everything in
its directory. Pick one mode per machine. `install-agent.ps1 -Mode msi` is
detected and delegates to `msiexec`, so switching to MSI mode later is safe;
switching the other direction is not.
