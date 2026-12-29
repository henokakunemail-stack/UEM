// Windows agent. Single file, zero dependencies.
//   node agent/agent.mjs --enroll <token>
//   node agent/agent.mjs
//
// Identity: enrollment burns a one-use token into a per-machine credential that is
// stored next to this script. A shared secret across the fleet is unrecoverable —
// revoking one stolen machine means rotating a secret every other machine is using.
//
// Cadence: the server decides it. Every heartbeat response carries `cadence`, which
// says what to collect next and how soon to come back. The agent keeps no opinion of
// its own beyond that, so the console can retune one machine without a redeploy.
import { hostname } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync, createWriteStream, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const exec = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));

const SERVER = (process.env.UEM_SERVER || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const STATE_DIR = process.env.UEM_STATE_DIR || join(__dirname, '.state');
const STATE_FILE = join(STATE_DIR, 'agent.json');
const DOWNLOAD_DIR = join(STATE_DIR, 'downloads');
const AGENT_VERSION = '0.2.0';

// Fallbacks used only before the first heartbeat answers, and after a long outage.
// The server overrides these on every response.
const FALLBACK_CADENCE = { helloSeconds: 60, inventorySeconds: 1800, softwareSeconds: 3600 };

let state = { token: null, computerId: null, cadence: FALLBACK_CADENCE, groups: [] };

// ---- local state --------------------------------------------------------

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return { ...state, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) };
  } catch { /* corrupt state file: re-enroll rather than crash-loop */ }
  return state;
}

function saveState() {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

function log(msg, extra = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
}

// ---- windows collection -------------------------------------------------

async function psJson(script, timeout = 60_000) {
  const { stdout } = await exec('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
  ], { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return JSON.parse(stdout.trim() || 'null');
}

// Machine facts. Cheap enough to run on every inventory pass: a handful of CIM
// queries, no registry walk.
const COLLECT = `
$ErrorActionPreference='SilentlyContinue'
$os  = Get-CimInstance Win32_OperatingSystem
$cs  = Get-CimInstance Win32_ComputerSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$disk= Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object -First 1
[pscustomobject]@{
  fqdn        = $env:COMPUTERNAME
  os          = $os.Caption
  osVersion   = $os.Version
  osBuild     = $os.BuildNumber
  manufacturer= $cs.Manufacturer
  model       = $cs.Model
  serial      = $cs.UUID
  cpu         = $cpu.Name
  ramMb       = [int]($cs.TotalPhysicalMemory/1MB)
  diskGb      = [int]($disk.FreeSpace/1GB)
  lastUser    = (Get-CimInstance Win32_ComputerSystem).UserName
} | ConvertTo-Json -Compress
`;

// Installed software from the registry. Reads both 64-bit and 32-bit hives. This is
// the slow one — thousands of rows out of the registry — which is exactly why it has
// its own cadence rather than riding along with every heartbeat.
const SOFTWARE = `
$ErrorActionPreference='SilentlyContinue'
$paths = @(
  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
Get-ItemProperty $paths |
  Where-Object { $_.DisplayName } |
  Select-Object DisplayName, DisplayVersion, Publisher, InstallLocation |
  Sort-Object DisplayName -Unique |
  ConvertTo-Json -Compress
`;

// Physical components. Reported as the generic kind/model/serial shape the server
// reconciles hardware on, so adding a component type server-side needs no agent change.
const HARDWARE = `
$ErrorActionPreference='SilentlyContinue'
$out = @()
$out += Get-CimInstance Win32_PhysicalMemory | ForEach-Object {
  [pscustomobject]@{ kind='memory'; manufacturer=$_.Manufacturer
    model=[string]$_.PartNumber.Trim(); serial=$_.SerialNumber
    spec=@{ capacityMb=$_.Capacity; speedMhz=$_.Speed } } }
$out += Get-CimInstance Win32_DiskDrive | ForEach-Object {
  [pscustomobject]@{ kind='disk'; manufacturer=$_.Manufacturer
    model=$_.Model; serial=$_.SerialNumber
    spec=@{ sizeGb=[int]($_.Size/1GB); interface=$_.InterfaceType } } }
$out += Get-CimInstance Win32_VideoController | ForEach-Object {
  [pscustomobject]@{ kind='display'; manufacturer=$_.Manufacturer
    model=$_.Name; serial=$_.PNPDeviceID
    spec=@{ driverVersion=$_.DriverVersion } } }
$out += Get-CimInstance Win32_NetworkAdapter -Filter 'PhysicalAdapter=True' | ForEach-Object {
  [pscustomobject]@{ kind='network'; manufacturer=$_.Manufacturer
    model=$_.Name; serial=$_.MACAddress
    spec=@{ speedMbps=$_.Speed } } }
$out += Get-CimInstance Win32_BIOS | ForEach-Object {
  [pscustomobject]@{ kind='bios'; manufacturer=$_.Manufacturer
    model=$_.Name; serial=$_.SerialNumber
    spec=@{ version=$_.SMBIOSBIOSVersion; releasedAt=$_.ReleaseDate } } }
$out += Get-CimInstance Win32_BaseBoard | ForEach-Object {
  [pscustomobject]@{ kind='motherboard'; manufacturer=$_.Manufacturer
    model=$_.Product; serial=$_.SerialNumber; spec=$null } }
$out | ConvertTo-Json -Compress -Depth 4
`;

function asArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function cleanSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(spec)) {
    if (v === null || v === undefined || v === '') continue;
    out[k] = typeof v === 'string' ? v.slice(0, 120) : v;
  }
  return Object.keys(out).length ? out : null;
}

async function collectSystem() {
  return (await psJson(COLLECT)) || {};
}

async function collectSoftware() {
  const sw = asArray(await psJson(SOFTWARE, 180_000));
  return sw
    .filter((s) => s && s.DisplayName)
    .map((s) => ({
      name: String(s.DisplayName).slice(0, 200),
      version: s.DisplayVersion ? String(s.DisplayVersion).slice(0, 100) : null,
      publisher: s.Publisher ? String(s.Publisher).slice(0, 200) : null,
      installPath: s.InstallLocation ? String(s.InstallLocation).slice(0, 400) : null,
    }));
}

async function collectHardware() {
  const hw = asArray(await psJson(HARDWARE, 120_000));
  return hw
    .filter((h) => h && h.kind)
    .map((h) => ({
      kind: String(h.kind).slice(0, 40),
      manufacturer: h.manufacturer ? String(h.manufacturer).slice(0, 200) : null,
      model: h.model ? String(h.model).slice(0, 200) : null,
      serial: h.serial ? String(h.serial).slice(0, 200) : null,
      spec: cleanSpec(h.spec),
    }));
}

// ---- server transport ---------------------------------------------------

// The timeout has to exceed the slowest realistic request, and requests are not
// uniform: a bare heartbeat is milliseconds, but an inventory upload carries every
// installed program, so a machine with a few thousand registry entries takes far
// longer. Under a 300-agent burst the fixed 60s was aborting real work — the agent
// logged "operation aborted due to timeout" and lost the heartbeat entirely.
const API_TIMEOUT_MS = Number(process.env.UEM_AGENT_TIMEOUT_MS || 5 * 60_000);

async function api(path, opts = {}) {
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers['x-agent-token'] = state.token;
  const r = await fetch(`${SERVER}${path}`, {
    ...opts, headers, signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok) {
    const err = new Error(`${path} -> ${r.status} ${body?.error || ''}`);
    err.status = r.status;
    throw err;
  }
  return body;
}

async function enroll(token) {
  const sys = await collectSystem();
  const body = await api('/api/agent/enroll', {
    method: 'POST',
    body: JSON.stringify({
      hostname: hostname().toUpperCase(),
      // The route reads `enrollmentToken`. Without this field the server got
      // undefined, answered 403 'unknown enrollment token', and no machine could
      // ever enroll — a contract break invisible until an agent actually ran.
      enrollmentToken: token,
      agentVersion: AGENT_VERSION,
      ...sys,
    }),
  });
  state.token = body.agentToken;
  state.computerId = body.computerId;
  if (body.cadence) state.cadence = { ...FALLBACK_CADENCE, ...body.cadence };
  saveState();
  log('enrolled', { computerId: body.computerId });
  return body;
}

async function heartbeat() {
  const sys = await collectSystem();
  // `collect` is the server's instruction, not the agent's guess. Sending `software:
  // []` when it is not due would be read as "this machine has no software installed"
  // and wipe the join table, so the key is omitted entirely when nothing was collected.
  const body = {
    hostname: hostname().toUpperCase(),
    agentVersion: AGENT_VERSION,
    groups: state.groups,
    ...sys,
  };

  const want = state.cadence?.collect ?? {};
  if (want.inventory) body.hardware = await collectHardware();
  if (want.software) body.software = await collectSoftware();

  const reply = await api('/api/agent/heartbeat', { method: 'POST', body: JSON.stringify(body) });

  if (reply.cadence) {
    const { collect, ...intervals } = reply.cadence;
    state.cadence = { ...state.cadence, ...intervals, collect };
  }
  // Adopt the server's group verdict rather than keeping the local guess: this is what
  // lets a criteria change on the server actually reach the machine.
  if (Array.isArray(reply.membership)) state.groups = reply.membership;
  return reply;
}

async function pollJobs() {
  const jobs = await api('/api/agent/jobs?state=pending');
  for (const job of jobs.items || []) {
    await runJob(job);
  }
}

// ---- job execution ------------------------------------------------------

async function report(jobId, stateName, result) {
  await api(`/api/agent/jobs/${jobId}/state`, {
    method: 'POST',
    body: JSON.stringify({ state: stateName, result }),
  });
}

function parsePayload(job) {
  if (!job.payload) return {};
  if (typeof job.payload === 'object') return job.payload;
  try { return JSON.parse(job.payload); } catch { return {}; }
}

// Downloads to a temp name and renames on success, so an interrupted transfer never
// leaves a truncated file that the next run would treat as complete.
async function download(url, dest, sha256) {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  const r = await fetch(`${SERVER}${url}`, {
    headers: state.token ? { 'x-agent-token': state.token } : {},
    signal: AbortSignal.timeout(30 * 60_000),
  });
  if (!r.ok) throw new Error(`download ${url} -> ${r.status}`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(tmp));
  const digest = createHash('sha256').update(readFileSync(tmp)).digest('hex');
  if (sha256 && digest !== sha256) {
    rmSync(tmp, { force: true });
    throw new Error(`sha256 mismatch: expected ${sha256}, got ${digest}`);
  }
  renameSync(tmp, dest);
  return dest;
}

async function runScript(job, payload) {
  const ext = payload.kind === 'cmd' || payload.kind === 'batch' ? '.cmd' : '.ps1';
  const tmp = join(STATE_DIR, `job-${job.id}${ext}`);
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(tmp, payload.content || '', 'utf8');
  try {
    const { stdout, stderr } = await exec(
      payload.kind === 'cmd' || payload.kind === 'batch' ? 'cmd.exe' : 'powershell.exe',
      payload.kind === 'cmd' || payload.kind === 'batch'
        ? ['/c', tmp]
        : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp],
      {
        // The server writes `timeoutSeconds` (from scripts.timeout_s). Reading
        // `timeoutMs` here — which is what this used to do — silently discarded every
        // per-script timeout and fell back to the default.
        timeout: Math.max(10, Number(payload.timeoutSeconds) || 300) * 1000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }
    );
    return { stdout: String(stdout).slice(0, 100_000), stderr: String(stderr).slice(0, 100_000), exitCode: 0 };
  } finally {
    rmSync(tmp, { force: true });
  }
}

// How each allowed package type is actually invoked on Windows.
//
// This used to `execFile(dest, args)` -- i.e. launch the downloaded package itself.
// That only ever worked for .exe. CreateProcess will NOT launch a document-type file,
// so every other extension the server accepts died before running anything:
//   .ps1/.js -> EFTYPE (bad executable format), .cmd/.bat -> EINVAL.
// Measured, not assumed: execFile on a bare .ps1/.cmd/.bat each fails this way.
// The upload allowlist admits .msi .msix .exe .zip .ps1 .cmd, so before this fix the
// only one of six that could install was the one needing no installer at all.
const INSTALLERS = {
  '.msi':  { cmd: 'msiexec.exe',    args: (d, s) => ['/i', d, '/qn', '/norestart', s].filter(Boolean) },
  '.msix': { cmd: 'powershell.exe', args: (d, s) => ['-NoProfile', '-NonInteractive', '-Command',
    'Add-AppxPackage', '-Path', JSON.stringify(d), ...(s ? ['-ErrorAction', 'Stop'] : [])] },
  '.exe':  null,  // launchable directly, no installer needed
  '.ps1':  { cmd: 'powershell.exe', args: (d, s) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', d, s].filter(Boolean) },
  '.cmd':  { cmd: 'cmd.exe',       args: (d, s) => ['/c', d, s].filter(Boolean) },
  '.bat':  { cmd: 'cmd.exe',       args: (d, s) => ['/c', d, s].filter(Boolean) },
  '.zip':  { cmd: 'powershell.exe', args: (d, s) => ['-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive', '-Path', JSON.stringify(d), '-DestinationPath',
    JSON.stringify(join(DOWNLOAD_DIR, 'expanded')), '-Force'] },
};

async function runInstall(job, payload) {
  const dest = join(DOWNLOAD_DIR, payload.remotePath || `pkg-${payload.packageId}`);
  if (!existsSync(dest) || createHash('sha256').update(readFileSync(dest)).digest('hex') !== payload.sha256) {
    await download(payload.url, dest, payload.sha256);
  }
  const filename = String(payload.filename || dest);
  const ext = (filename.match(/\.[A-Za-z0-9]+$/) || ['.exe'])[0].toLowerCase();
  const silent = String(payload.silentArgs || '').trim();
  const runner = INSTALLERS[ext];

  // A package type with no runner is refused explicitly. Guessing a default here
  // would run an unknown file with the wrong interpreter, which is worse than
  // stopping -- the whole point of the allowlist is that only known types execute.
  if (runner === undefined) {
    throw new Error(`no installer is defined for package type "${ext}"; allowed: ${Object.keys(INSTALLERS).join(' ')}`);
  }

  const file = runner === null ? dest : runner.cmd;
  const args = runner === null ? [silent].filter(Boolean) : runner.args(dest, silent);
  const { stdout, stderr } = await exec(file, args, {
    timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  return {
    stdout: String(stdout).slice(0, 100_000),
    stderr: String(stderr).slice(0, 100_000),
    exitCode: 0,
    installed: filename,
  };
}

async function runPatch(job, payload) {
  // Windows Update is reachable from a non-privileged agent only through COM; the
  // search itself needs no rights, the install does. If the agent cannot install, the
  // result says so plainly rather than reporting a fake success.
  const result = await psJson(`
$ErrorActionPreference='Stop'
$s = New-Object -ComObject Microsoft.Update.Session
$r = New-Object -ComObject Microsoft.Update.UpdateSearcher
$c = $r.Search("IsInstalled=0 and Type='Software' and (KB='${String(payload.kb).replace(/[^0-9]/g, '')}')")
if ($c.Updates.Count -eq 0) { [pscustomobject]@{ found=$false; installed=$false } | ConvertTo-Json -Compress; exit 0 }
$i = New-Object -ComObject Microsoft.Update.UpdateInstaller
$null = $i.Updates = $c.Updates
$res = $i.Install()
[pscustomobject]@{ found=$true; resultCode=$res.ResultCode } | ConvertTo-Json -Compress
`, 30 * 60_000);
  if (!result?.found) {
    throw new Error(`KB${payload.kb} is not offered by Windows Update on this machine`);
  }
  // 2 = succeeded. Anything else is a real failure and must surface as one.
  if (Number(result.resultCode) !== 2) {
    throw new Error(`KB${payload.kb} install returned ResultCode ${result.resultCode}`);
  }
  return { installed: `KB${payload.kb}`, rebootRequired: !!payload.reboot };
}

async function runReboot() {
  await exec('shutdown.exe', ['/r', '/t', '60', '/c', 'Scheduled by UEM'], {
    timeout: 30_000, windowsHide: true,
  });
  return { scheduledSeconds: 60 };
}

const HANDLERS = {
  script: runScript,
  install: runInstall,
  patch: runPatch,
  reboot: runReboot,
};

async function runJob(job) {
  const payload = parsePayload(job);
  const handler = HANDLERS[job.kind];
  log('job start', { id: job.id, kind: job.kind, attempt: job.attempts });
  await report(job.id, 'running', null);
  try {
    if (!handler) throw new Error(`no handler for job kind "${job.kind}"`);
    const result = await handler(job, payload);
    await report(job.id, 'done', result);
    log('job done', { id: job.id, kind: job.kind });
  } catch (e) {
    const detail = String(e.stdout || e.stderr || e.message).slice(0, 100_000);
    try {
      await report(job.id, 'failed', { error: detail });
    } catch (reportErr) {
      // The job result could not be delivered. Retrying the report is the only thing
      // that can save it — the machine's own state is already gone from this process.
      log('job report failed', { id: job.id, err: reportErr.message });
    }
    log('job failed', { id: job.id, kind: job.kind, err: detail.slice(0, 500) });
  }
}

// Self-check, run once at startup. Every extension the server's upload allowlist
// accepts must have an installer here, or a package can be uploaded successfully and
// then fail at the machine with EFTYPE -- a deployment that fails only on the endpoint
// is the worst kind: it looks fine in the console and never installs anything.
// Cheap (a map lookup per extension) and it turns a fleet-time surprise into a boot log.
{
  const SERVER_ALLOWED = ['.msi', '.msix', '.exe', '.zip', '.ps1', '.cmd'];
  const missing = SERVER_ALLOWED.filter((e) => !(e in INSTALLERS));
  if (missing.length) {
    console.error(JSON.stringify({
      msg: 'agent is missing installers for allowed package types; these will upload '
        + 'successfully and fail on every machine', types: missing,
    }));
    process.exit(1);
  }
}

// ---- loop ---------------------------------------------------------------

async function tick() {
  try {
    await heartbeat();
    await pollJobs();
  } catch (e) {
    // 401 means the credential was revoked or the machine was re-enrolled. Keep
    // running — the operator will issue a new token — but stop pretending to work.
    if (e.status === 401) log('agent credential rejected; awaiting re-enrollment', { err: e.message });
    else log('tick failed', { err: e.message });
  }
}

// Startup jitter. Every machine installed by the same GPO reboot together, and without
// this they all check in in the same second for the rest of their lives.
function jittered(baseSeconds) {
  return Math.round(baseSeconds * (0.75 + Math.random() * 0.5));
}

async function loop() {
  state = loadState();
  if (!state.token) {
    const token = process.env.UEM_ENROLLMENT_TOKEN;
    if (!token) {
      log('no credential on disk and no UEM_ENROLLMENT_TOKEN set; nothing to do');
      process.exit(2);
    }
    await enroll(token);
  } else {
    log('resumed existing credential', { computerId: state.computerId });
  }

  await tick();
  while (true) {
    // The interval comes from the server's last answer, jittered per cycle. Spreading
    // cycles (not just the first) keeps the fleet from re-converging on a shared
    // boundary as machines share the same configured interval.
    const seconds = jittered(Number(state.cadence?.helloSeconds) || FALLBACK_CADENCE.helloSeconds);
    await new Promise((r) => setTimeout(r, seconds * 1000));
    await tick();
  }
}

if (process.argv.includes('--once')) {
  state = loadState();
  await tick();
} else {
  const args = process.argv.slice(2);
  const enrollIdx = args.indexOf('--enroll');
  if (enrollIdx >= 0) {
    const token = args[enrollIdx + 1] || process.env.UEM_ENROLLMENT_TOKEN;
    if (!token) {
      log('--enroll requires a token argument or UEM_ENROLLMENT_TOKEN');
      process.exit(2);
    }
    state = loadState();
    await enroll(token);
    // Falling through into loop() is the point of the flag. Enrolling and exiting
    // left the machine with a credential and no heartbeat: it appeared online for
    // one status window, then went overdue with nothing to bring it back. loop()
    // resumes from the credential enroll just wrote, so it does not spend a second
    // one-use token.
  }
  log('agent starting', { server: SERVER, version: AGENT_VERSION });
  await loop();
}
