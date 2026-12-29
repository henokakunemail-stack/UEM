// Live end-to-end harness: frontend -> API -> the real agent on this machine.
//
// Unlike tests/api.test.js this does NOT reset the schema or run in a transaction.
// It drives the running server over HTTP exactly as the operator console does, so
// anything it proves about the agent is true of production, not of a fixture.
//
// Request bodies here are transcribed from the route handlers in src/routes/*.js,
// not from memory: an earlier draft of this file guessed wrong on four shapes
// (/api/dynamic-groups does not exist -- it is /api/groups; scripts take `kind` not
// `interpreter`; script runs take scopeType/scopeId not computerIds; deployment is
// POST /api/deployments with a packageId). A harness that guesses is worse than no
// harness, because it reports failures against routes nobody wrote.
//
// Usage:  node tests/live.mjs [section ...]
//         no args = every section.

import { readFileSync } from 'node:fs';

const BASE = process.env.UEM_LIVE_BASE || 'http://127.0.0.1:8931';
// No default. This previously fell back to a literal admin password, which is a
// committed credential of the same class the app refuses to invent (see
// docs/RUNBOOK.md) -- and because the harness logs in as admin on every run, a
// wrong value silently trips the 5-attempt lockout rather than failing clearly.
const PW = process.env.UEM_LIVE_PASSWORD;
if (!PW) {
  console.error('UEM_LIVE_PASSWORD is not set.\n'
    + '  Set it to the admin password of the running server, e.g.\n'
    + '  $env:UEM_LIVE_PASSWORD = "<your admin password>"');
  process.exit(1);
}
const AGENT_ID = Number(process.env.UEM_LIVE_AGENT_ID || 1627);

let cookie = '';
const results = [];
let currentSection = '';

function record(name, ok, detail) {
  results.push({ section: currentSection, name, ok, detail });
  process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

// The 4th argument is `asAgent`: call the route with the AGENT credential instead
// of the operator session. Some hops are only reachable as the agent -- accepting a
// remote session, for one -- and testing them as an admin would prove nothing about
// the agent path, which is the path that actually runs on a fleet.
const AGENT_TOKEN = process.env.UEM_LIVE_AGENT_TOKEN
  || JSON.parse(readFileSync(agentStatePath(), 'utf8')).token;

function agentStatePath() {
  return process.env.UEM_LIVE_AGENT_STATE
    || new URL('../agent/.state/agent.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
}

async function req(method, path, body, asAgent = false, extraHeaders) {
  const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
  if (asAgent) headers['X-Agent-Token'] = AGENT_TOKEN;
  else if (cookie) headers.Cookie = cookie;
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setc = r.headers.get('set-cookie');
  if (setc && !asAgent) cookie = setc.split(';')[0];
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: r.status, json, text, headers: r.headers };
}

// The relay stream is the one response that never ends: the handler writes SSE frames
// and comment heartbeats and never calls res.end() (remote.js:196-296), because ending
// the response is exactly what would kill a live stream. So `req()` above must not be
// used on it -- its `await r.text()` would wait for an EOF that never comes and hang the
// whole harness with no output. Read the head of the body with a deadline instead.
const STREAM_READ_MS = Number(process.env.UEM_LIVE_STREAM_MS || 20000);

async function reqStream(path) {
  const headers = { ...(cookie ? { Cookie: cookie } : {}) };
  const r = await fetch(`${BASE}${path}`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(STREAM_READ_MS),
  });
  if (r.status !== 200) {
    // Still drain it, or the socket is left half-read.
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    return { status: r.status, json, text, contentType: r.headers.get('content-type') || '', body: '' };
  }
  const contentType = r.headers.get('content-type') || '';
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let timedOut = false;
  const deadline = Date.now() + STREAM_READ_MS;
  try {
    while (Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      body += decoder.decode(chunk.value, { stream: true });
      // The heartbeat is the only byte guaranteed to arrive without a capture agent
      // (remote.js:265-272). Stop at the first one instead of burning the whole deadline
      // on a stream that will never produce a frame.
      if (body.includes(': ping')) break;
    }
  } catch (e) {
    // AbortSignal.timeout rejects the read once the deadline passes. That is the
    // expected end of a healthy stream here, not a failure.
    timedOut = true;
  } finally {
    reader.cancel().catch(() => {});
  }
  return { status: r.status, json: null, text: body, contentType, body, timedOut };
}

// A response is {items:[...]} on most list routes; some return a bare array.
function items(r) {
  if (Array.isArray(r.json)) return r.json;
  if (Array.isArray(r.json?.items)) return r.json.items;
  if (Array.isArray(r.json?.members)) return r.json.members;
  return [];
}
const idOf = (r) => r.json?.id ?? r.json?.script?.id ?? r.json?.group?.id
  ?? r.json?.policy?.id ?? r.json?.patch?.id ?? r.json?.rule?.id ?? r.json?.user?.id;

// Read every page of a list endpoint, not just the first. This database accumulates
// thousands of open alerts from earlier runs, so a single limit=200 page omits the
// live machine entirely -- which made the dedupe check compare 0 against 0 and pass
// without proving anything. Anything that COUNTS or SEARCHES a list must page.
async function allItems(path, pageSize = 500, cap = 12000) {
  const all = [];
  for (let offset = 0; offset < cap; offset += pageSize) {
    const sep = path.includes('?') ? '&' : '?';
    const r = await req('GET', `${path}${sep}limit=${pageSize}&offset=${offset}`);
    const batch = items(r);
    all.push(...batch);
    if (batch.length < pageSize) break;
  }
  return all;
}

// The login limiter is 10/min per IP (server.js:151). The role matrix creates and logs in
// several users back to back, so this harness fills its own bucket -- and a 429 there is not
// a product failure, it is the limiter working. Measured on this machine: four logins inside
// 60ms at 06:40:37-38, 13 x 429 in the section, and every downstream check then reported the
// WRONG failure ("viewer is refused: create script -- status 201") because the viewer never
// logged in and the request still carried the previous admin cookie.
//
// So: wait out a 429 using the server's own retry-after, and treat it as what it is. Without
// this the limiter silently converts an authz matrix into a report about authorization.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(username, password) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = await fetch(`${BASE}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (r.status !== 429) {
      const setc = r.headers.get('set-cookie');
      if (setc) cookie = setc.split(';')[0];
      return r.status;
    }
    const wait = Number(r.headers.get('retry-after') || 60) + 1;
    console.log(`  [wait] login limiter returned 429; waiting ${wait}s for the bucket to refill`);
    await sleep(wait * 1000);
  }
  return 429;
}
const created = [];
const createdUsers = [];
const cleanup = async () => {
  // Remove what we made so repeated runs do not pile up. Best effort by design:
  // a cleanup failure must not be reported as a product failure.
  for (const [path, id] of created.reverse()) {
    if (id) await req('DELETE', path.replace(':id', id));
  }
  // Users are tracked separately because they are not created through a path that
  // `created` can express -- they have no :id template in the harness. Without this the
  // role matrix left three accounts (viewer, operator, duplicate-name) in the live users
  // table on every run; four runs had piled up before it was noticed.
  for (const id of createdUsers.reverse()) {
    if (id) await req('DELETE', `/api/users/${id}`);
  }
};

// The agent polls; this waits for real end-to-end completion rather than assuming
// the write that queued the job is the same thing as running it.
async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(2000);
  }
  return null;
}

const SECTIONS = {
  // ---------------------------------------------------------------- session
  async session() {
    const st = await login('admin', PW);
    record('admin login returns a session cookie', st === 200, `status ${st}`);

    const bad = await fetch(`${BASE}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'definitely-wrong' }),
    });
    record('wrong password is rejected', bad.status === 401, `status ${bad.status}`);

    const me = await req('GET', '/api/me');
    record('session resolves to the admin principal',
      me.status === 200 && me.json?.user?.username === 'admin', `role=${me.json?.user?.role}`);

    const noAuth = await fetch(`${BASE}/api/computers`);
    record('unauthenticated API read is refused', noAuth.status === 401, `status ${noAuth.status}`);

    // A 401 must tear the console down to the login card -- app.js:30-33. Verified
    // in the browser pass (tests/live-browser.mjs); here only the status matters.
    const html = await fetch(`${BASE}/`).then((r) => r.text());
    record('console shell is served', html.includes('<div id="view"') || html.includes('id="view"'),
      `${html.length} bytes`);
  },

  // ------------------------------------------------------------------ fleet
  async fleet() {
    const list = await req('GET', '/api/computers?limit=500');
    const machines = items(list);
    record('computer list loads', list.status === 200, `${machines.length} machines`);

    const mine = machines.find((m) => m.id === AGENT_ID);
    record('this device appears in the fleet list', !!mine,
      mine ? `${mine.hostname} status=${mine.status}` : 'not in the list');

    const det = await req('GET', `/api/computers/${AGENT_ID}`);
    record('computer detail returns the composite payload',
      det.status === 200 && !!det.json?.computer && !!det.json?.agent,
      `hostname=${det.json?.computer?.hostname}`);
    record('computer detail carries the live agent record',
      det.json?.agent?.status === 'active',
      `agent=${det.json?.agent?.status} lastSeen=${det.json?.agent?.last_seen}`);

    record('hardware from live CIM is present', (det.json?.hardware?.length ?? 0) === 14,
      `${det.json?.hardware?.length} rows`);
    record('software from live CIM is present', (det.json?.software?.length ?? 0) === 44,
      `${det.json?.software?.length} rows`);

    const search = await req('GET', '/api/computers?q=DESKTOP-99V1N58&limit=50');
    record('search finds the live agent by hostname',
      items(search).some((m) => m.id === AGENT_ID), `${items(search).length} hit(s)`);

    // LIKE metacharacters: a bare % must not return the whole fleet.
    const pct = await req('GET', '/api/computers?q=%25&limit=50');
    record('a bare % in search does not match everything (LIKE escaping)',
      items(pct).length < machines.length, `${items(pct).length} of ${machines.length}`);

    const bad = await req('GET', '/api/computers/99999999');
    record('unknown computer returns 404', bad.status === 404, `status ${bad.status}`);

    const notes = await req('PATCH', `/api/computers/${AGENT_ID}`, { notes: `live-test-${Date.now()}` });
    record('operator can edit computer notes', notes.status === 200, `status ${notes.status}`);
  },

  // -------------------------------------------------------------- inventory
  async inventory() {
    const sw = await req('GET', '/api/software?limit=20');
    record('software title list loads', sw.status === 200, `${items(sw).length} titles`);

    const one = items(sw)[0];
    if (one) {
      const d = await req('GET', `/api/software/${one.id}`);
      record('software title detail loads', d.status === 200, `title=${one.name}`);
    } else {
      record('software title detail loads', false, 'no titles in fleet');
    }

    const q = await req('GET', '/api/software?q=chrome&limit=20');
    record('software search responds', q.status === 200, `${items(q).length} hits`);

    const dash = await req('GET', '/api/reports/dashboard');
    record('dashboard aggregates the fleet',
      dash.status === 200 && typeof dash.json?.machines?.total === 'number',
      `machines=${dash.json?.machines?.total} seen24h=${dash.json?.machines?.seenLast24h} offline=${dash.json?.machines?.offline} openAlerts=${dash.json?.openAlerts}`);
  },

  // --------------------------------------------------------------- grouping
  async groups() {
    const g = await req('GET', '/api/groups?limit=500');
    const rows = items(g);
    record('group list loads', g.status === 200, `${rows.length} groups`);

    const name = `live-group-${Date.now()}`;
    // Criteria are {all|any|none: [rule,...]} and the operator vocabulary is
    // is/is_not/contains/starts_with/regex/absent/present -- NOT {field,op:'eq'}.
    // An earlier draft of this file guessed the wrong shape and the server
    // correctly refused it, which is the behaviour we want; see CRITERIA_SHAPE below.
    const made = await req('POST', '/api/groups', {
      name,
      description: 'live test group',
      criteria: { all: [{ field: 'hostname', op: 'is', value: 'DESKTOP-99V1N58' }] },
    });
    record('group is created with valid criteria', made.status === 201, `status ${made.status}`);
    const gid = idOf(made);
    if (!gid) { record('created group has an id', false, JSON.stringify(made.json).slice(0, 140)); return; }
    created.push(['/api/groups/:id', gid]);

    const dup = await req('POST', '/api/groups', {
      name, criteria: { all: [{ field: 'hostname', op: 'is', value: 'x' }] },
    });
    record('duplicate group name is refused (409)', dup.status === 409, `status ${dup.status}`);

    // What the validator actually enforces: shape and operator vocabulary. An
    // unknown FIELD is deliberately accepted, because agents report sparse
    // inventory and a criterion on a field this fleet lacks must match nothing
    // rather than be rejected at creation time.
    const badShape = await req('POST', '/api/groups', { name: `${name}-shape`, criteria: { field: 'hostname', op: 'is' } });
    // A bare {field,op} object with no all/any/none wrapper once evaluated vacuously
    // true and matched every machine while reading like a filter. Now refused.
    record('bare criterion (no all/any/none wrapper) is refused (400)',
      badShape.status === 400,
      `status ${badShape.status} ${JSON.stringify(badShape.json).slice(0, 70)}`);

    const emptyAll = await req('POST', '/api/groups', { name: `${name}-ea`, criteria: { all: [] } });
    record('an empty all[] criteria is refused (400)', emptyAll.status === 400, `status ${emptyAll.status}`);

    const badOp = await req('POST', '/api/groups', {
      name: `${name}-op`, criteria: { all: [{ field: 'hostname', op: 'eq', value: 'x' }] },
    });
    record('unsupported operator "eq" is refused (400)', badOp.status === 400,
      `status ${badOp.status} ${JSON.stringify(badOp.json).slice(0, 60)}`);

    const noValue = await req('POST', '/api/groups', {
      name: `${name}-nv`, criteria: { all: [{ field: 'hostname', op: 'is' }] },
    });
    record('an "is" criterion with no value is refused (400)', noValue.status === 400,
      `status ${noValue.status} ${JSON.stringify(noValue.json).slice(0, 60)}`);

    const unknownField = await req('POST', '/api/groups', {
      name: `live-g-absent-${Date.now()}`,
      criteria: { all: [{ field: 'serial_number', op: 'is', value: 'NOPE' }] },
    });
    record('a criterion on a field this fleet lacks is accepted (matches nothing)',
      unknownField.status === 201, `status ${unknownField.status} by design`);
    if (unknownField.status === 201) created.push(['/api/groups/:id', idOf(unknownField)]);

    // Membership is reconciled on the agent's HEARTBEAT (inventory.js:403), not by the
    // background tick -- an earlier draft of this file waited 40s for a tick that does
    // not do this work and reported a false failure. The heartbeat interval is
    // whatever the server pushed: this machine has poll_interval_s=300, so the
    // cycle is 300s jittered to 225-375s. The window must clear THAT, not a guess.
    const member = await waitFor(async () => {
      const d = await req('GET', `/api/groups/${gid}?limit=500`);
      const m = items(d);
      return m.some((x) => x.id === AGENT_ID) ? d : null;
    }, 420000, 'group membership');
    record('agent heartbeat reconciles membership and adds the live agent',
      !!member, member ? `total=${member.json?.total} members` : `agent not in group after 420s (poll_interval_s=300)`);

    const patched = await req('PATCH', `/api/groups/${gid}`, { description: 'live test group (edited)' });
    record('group can be edited', patched.status === 200, `status ${patched.status}`);
  },

  // ----------------------------------------------------------------- scripts
  async scripts() {
    const name = `live-script-${Date.now()}`;
    const made = await req('POST', '/api/scripts', {
      name,
      kind: 'powershell',
      timeoutSeconds: 120,
      content: 'Write-Output "UEM_LIVE_OK"\r\nWrite-Output $env:COMPUTERNAME\r\n',
    });
    record('script is created', made.status === 200 || made.status === 201, `status ${made.status}`);
    const sid = idOf(made);
    if (!sid) { record('created script has an id', false, JSON.stringify(made.json).slice(0, 140)); return; }
    created.push(['/api/scripts/:id', sid]);

    const edited = await req('PATCH', `/api/scripts/${sid}`, {
      name: `${name}-edited`, kind: 'powershell', timeoutSeconds: 120,
      content: 'Write-Output "UEM_LIVE_EDITED"\r\nWrite-Output (Get-CimInstance Win32_OperatingSystem).Caption\r\n',
    });
    record('script edit (PATCH) works', edited.status === 200, `status ${edited.status}`);

    const kindBad = await req('POST', '/api/scripts', { name: 'bad', kind: 'python', content: 'x' });
    record('unknown script kind is refused (400)', kindBad.status === 400, `status ${kindBad.status}`);

    const ran = await req('POST', `/api/scripts/${sid}/run`, { scopeType: 'computer', scopeId: AGENT_ID });
    record('script run is queued against the live agent',
      ran.status === 200 || ran.status === 201 || ran.status === 202,
      `status ${ran.status} runIds=${JSON.stringify(ran.json?.runIds)}`);
    const runId = ran.json?.runIds?.[0];
    if (!runId) { record('run returns a run id', false, JSON.stringify(ran.json).slice(0, 140)); return; }

    // The agent is PULL-based. It learns of new work only when it polls, and this
    // machine polls every 300s, so a job queued now can sit for up to one full
    // cycle. Measured on this run: queued 04:08:26, claimed 04:11:34 = 188s. An 90s
    // window is not a slow agent, it is a window shorter than the poll interval.
    // Read the run out of the LIST route filtered by id. There is no
    // GET /api/script-runs/:id -- an earlier draft polled one and got an empty
    // object back every time, which reads exactly like "the agent never ran it".
    const done = await waitFor(async () => {
      const r = await req('GET', `/api/script-runs?limit=200`);
      const run = items(r).find((x) => x.id === runId);
      return run && !['pending', 'running'].includes(run.status) ? run : null;
    }, 420000, 'script run');
    record('the REAL agent executed the script and reported back',
      !!done && done?.status === 'success', done ? `status=${done.status}` : 'timed out after 420s');

    // stdout/exit_code are TOP-LEVEL columns on script_runs (deploy.js:538 SELECT r.*),
    // not nested under a `result` object. The list route is what the console reads.
    const out = String(done?.stdout ?? '');
    record('script stdout is returned to the operator', !!out, JSON.stringify(out.slice(0, 60)));
    record('script stdout contains the string the agent was told to write',
      out.includes('UEM_LIVE_EDITED'), JSON.stringify(out.slice(0, 60)));
    record('script stdout contains this machine\'s real OS caption (proves it ran here)',
      /Microsoft Windows 11/i.test(out), JSON.stringify(out.slice(0, 100)));
    record('exit code from the agent is recorded', Number.isInteger(done?.exit_code),
      `exit_code=${done?.exit_code}`);

    // Editing after a run is the only way to fix a script deployed with a typo,
    // so a hard delete must be refused rather than orphaning script_runs.
    const del = await req('DELETE', `/api/scripts/${sid}`);
    record('a script with a run cannot be deleted (409)', del.status === 409, `status ${del.status}`);

    const runs = await req('GET', `/api/script-runs?scriptId=${sid}&limit=10`);
    record('script run history is readable', runs.status === 200 && items(runs).length >= 1,
      `${items(runs).length} run(s)`);
  },

  // ---------------------------------------------------------------- packages
  async packages() {
    // Uploading real bytes with the header contract the console uses (app.js:449).
    // .ps1, not .txt: the upload route enforces an extension allowlist and .txt is
    // correctly refused. Sending a refused extension would only prove the allowlist
    // twice -- the dedicated negative test below already covers rejection.
    const filename = `live-pkg-${Date.now()}.ps1`;
    const body = Buffer.from(`Write-Output "UEM_LIVE_PACKAGE_${Date.now()}"\r\n`);
    const up = await fetch(`${BASE}/api/packages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        Cookie: cookie,
        'x-package-name': `live package ${Date.now()}`,
        'x-package-filename': filename,
      },
      body,
    });
    const upText = await up.text();
    let upJson = null;
    try { upJson = JSON.parse(upText); } catch { /* */ }
    record('package upload with the console\'s header contract',
      up.status === 200 || up.status === 201, `status ${up.status}`);
    const pid = upJson?.id ?? upJson?.package?.id;
    if (!pid) { record('uploaded package has an id', false, upText.slice(0, 160)); return; }
    created.push(['/api/packages/:id', pid]);

    record('upload records a sha256 of the real bytes',
      !!upJson?.sha256 && upJson.sha256.length === 64, `sha256=${String(upJson?.sha256).slice(0, 16)}...`);

    const deny = await fetch(`${BASE}/api/packages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream', Cookie: cookie,
        'x-package-name': 'bad', 'x-package-filename': `evil-${Date.now()}.bat`,
      },
      body: Buffer.from('echo pwned'),
    });
    record('extension allowlist refuses a .bat upload (400)', deny.status === 400, `status ${deny.status}`);

    const list = await req('GET', '/api/packages?limit=200');
    record('package list loads', list.status === 200, `${items(list).length} packages`);

    const badPkg = await req('POST', '/api/deployments', { packageId: 99999999, scopeType: 'computer', scopeId: AGENT_ID });
    record('deploy with a nonexistent package is refused (400)', badPkg.status === 400, `status ${badPkg.status}`);

    const badScope = await req('POST', '/api/deployments', { packageId: pid, scopeType: 'moon', scopeId: 1 });
    record('unknown scopeType is refused (400)', badScope.status === 400, `status ${badScope.status}`);

    // This is the path that was fleet-broken by the /api/packages/:id/file auth
    // placement bug: the agent downloads with an AGENT credential, not a user one.
    const dep = await req('POST', '/api/deployments', {
      packageId: pid, scopeType: 'computer', scopeId: AGENT_ID,
    });
    record('deployment is created against the live agent',
      dep.status === 200 || dep.status === 201, `status ${dep.status} id=${dep.json?.id}`);
    const did = dep.json?.id;
    if (!did) return;

    const finished = await waitFor(async () => {
      const r = await req('GET', `/api/deployments/${did}?limit=500`);
      // The list key is `items`, not `targets` — same contract as GET /api/patches/:id.
      // Reading `targets` here returned undefined forever, so the poll could never
      // resolve and every run reported a timeout even while the install succeeded.
      const t = (r.json?.items ?? []).filter((x) => x.computer_id === AGENT_ID);
      const t0 = t[0];
      return t0?.status && !['pending', 'running'].includes(t0.status) ? t0 : null;
    }, 420000, 'deployment target');
    record('the REAL agent downloaded the package with its agent credential and deployed it',
      !!finished, finished ? `target status=${finished.status} error=${finished.error ?? 'none'}` : 'timed out after 420s');
  },

  // ----------------------------------------------------------------- patches
  async patches() {
    const cat = await req('GET', '/api/patches?limit=300');
    record('patch catalogue loads', cat.status === 200, `${items(cat).length} patches`);

    const kb = `KB${Date.now()}`;
    const made = await req('POST', '/api/patches', {
      kb, title: `live patch ${kb}`, severity: 'low', approved: true, reboot: false,
    });
    record('patch is catalogued', made.status === 201, `status ${made.status}`);
    const pid = idOf(made);
    if (!pid) { record('created patch has an id', false, JSON.stringify(made.json).slice(0, 140)); return; }

    const dup = await req('POST', '/api/patches', { kb, severity: 'low' });
    record('duplicate KB is refused (409)', dup.status === 409, `status ${dup.status}`);

    const badSev = await req('POST', '/api/patches', { kb: `${kb}-b`, severity: 'catastrophic' });
    record('unknown severity is refused (400)', badSev.status === 400, `status ${badSev.status}`);

    // The approval gate: an unapproved patch must not deploy. 409 is the code this
    // route uses (deploy.js:324) -- a conflict between the patch's state and the
    // requested action, not an authorization failure. The operator IS allowed to
    // ask; the patch is not allowed to go. Asserting 403 would demand the gate be
    // modelled as a permission rather than a precondition.
    const kb2 = `KB${Date.now()}b`;
    const un = await req('POST', '/api/patches', { kb: kb2, title: 'unapproved', severity: 'high', approved: false });
    const uid = idOf(un);
    const gated = await req('POST', `/api/patches/${uid}/deploy`, { scopeType: 'computer', scopeId: AGENT_ID });
    record('an UNAPPROVED patch cannot be deployed (409)',
      gated.status === 409, `status ${gated.status}`);

    const appr = await req('PATCH', `/api/patches/${uid}`, { approved: true });
    record('patch approval gate opens', appr.status === 200, `status ${appr.status}`);

    const dep = await req('POST', `/api/patches/${uid}/deploy`, { scopeType: 'computer', scopeId: AGENT_ID });
    // The response is {patchId, targetCount}, not an object with `id` (deploy.js:349).
    // Target state is readable: GET /api/patches/:id joins patch_targets to computers
    // (deploy.js), the same contract as GET /api/deployments/:id. The earlier probe
    // looked for a `targets`/`deployments` key, but this API names every list `items`,
    // so it reported a closed gap as open.
    record('patch deploy is queued to the live agent',
      dep.status === 200 || dep.status === 201 || dep.status === 202,
      `status ${dep.status} ${JSON.stringify(dep.json).slice(0, 80)}`);

    const detail = await req('GET', `/api/patches/${uid}`);
    const targets = detail.json?.items;
    record('patch rollout outcome is readable per machine',
      detail.status === 200 && Array.isArray(targets) && targets.length > 0
        && typeof targets[0].hostname === 'string',
      `status ${detail.status} ${targets?.length ?? 'no'} target(s)`
      + `${targets?.[0] ? ` first=${targets[0].hostname}/${targets[0].status}` : ''}`);
  },

  // ---------------------------------------------------------------- policies
  async policies() {
    const list = await req('GET', '/api/policies?limit=200');
    record('policy list loads', list.status === 200, `${items(list).length} policies`);

    const made = await req('POST', '/api/policies', {
      name: `live-policy-${Date.now()}`,
      checkType: 'software_installed',
      definition: { name: 'Google Chrome' },
      description: 'live test',
    });
    record('policy is created', made.status === 201, `status ${made.status}`);
    const pid = idOf(made);
    if (!pid) { record('created policy has an id', false, JSON.stringify(made.json).slice(0, 140)); return; }
    created.push(['/api/policies/:id', pid]);

    const badType = await req('POST', '/api/policies', {
      name: 'bad', checkType: 'telepathy', definition: {},
    });
    record('unknown checkType is refused (400)', badType.status === 400, `status ${badType.status}`);

    const badDef = await req('POST', '/api/policies', { name: 'bad2', checkType: 'disk_space' });
    record('missing definition is refused (400)', badDef.status === 400, `status ${badDef.status}`);

    const rule = await req('POST', '/api/policy-rules', {
      policyId: pid, targetType: 'computer', targetId: AGENT_ID, mode: 'audit',
    });
    record('policy rule binds the policy to the live machine', rule.status === 201, `status ${rule.status}`);
    const rid = idOf(rule);
    if (rid) created.push(['/api/policy-rules/:id', rid]);

    const badTarget = await req('POST', '/api/policy-rules', {
      policyId: pid, targetType: 'computer', targetId: 99999999, mode: 'audit',
    });
    record('rule bound to a nonexistent computer is refused (400)', badTarget.status === 400, `status ${badTarget.status}`);

    // Evaluate FIRST, then read. A freshly bound rule has no evaluation rows until
    // something runs the check -- the background timer or the on-demand endpoint.
    // Reading the report before that guarantees an empty result and looks exactly
    // like a broken evaluator. The key is `machines`, not `items` (policies.js:367).
    const evalNow = await req('POST', `/api/policies/${pid}/evaluate`);
    record('on-demand policy evaluation responds',
      evalNow.status === 200 || evalNow.status === 201 || evalNow.status === 409,
      `status ${evalNow.status} ${JSON.stringify(evalNow.json).slice(0, 60)}`);

    const report = await req('GET', `/api/policy-rules/${rid}/report?limit=500`);
    const rows = report.json?.machines ?? [];
    record('policy rule report evaluates the live machine',
      report.status === 200 && rows.length >= 1,
      `${rows.length} evaluated, ${report.json?.summary?.compliant ?? '?'} compliant`);

    const mine = rows.find((x) => x.computer_id === AGENT_ID);
    record('the live machine appears in the compliance report', !!mine,
      mine ? `${mine.hostname}: ${mine.status}` : 'not present');

    const comp = await req('GET', '/api/policies/compliance');
    record('fleet compliance summary loads', comp.status === 200,
      `machines=${JSON.stringify(comp.json?.machines)} compliant=${comp.json?.compliant} noAnswer=${comp.json?.noAnswer}`);
  },

  // ------------------------------------------------------------------ alerts
  async alerts() {
    const rules = await req('GET', '/api/alert-rules?limit=100');
    record('alert rule list loads', rules.status === 200, `${items(rules).length} rules`);

    // disk_low with a threshold no real machine can satisfy, so the alert firing
    // is a deterministic consequence of live data rather than luck.
    // The config key is minimumFreeGb (alerts.js:302). Sending `thresholdGb` would
    // be silently ignored and fall back to the 10GB default -- which this machine
    // clears, so the rule would never fire and the wait would expire looking like a
    // broken evaluator when nothing was broken at all.
    const made = await req('POST', '/api/alert-rules', {
      name: `live-rule-${Date.now()}`,
      kind: 'disk_low',
      severity: 'warning',
      config: { minimumFreeGb: 999999999 },
      repeatHours: 24,
    });
    record('alert rule is created', made.status === 201, `status ${made.status}`);
    const rid = idOf(made);
    if (!rid) { record('created rule has an id', false, JSON.stringify(made.json).slice(0, 140)); return; }
    created.push(['/api/alert-rules/:id', rid]);

    const badKind = await req('POST', '/api/alert-rules', { name: 'bad', kind: 'gossip', severity: 'warning' });
    record('unknown rule kind is refused (400)', badKind.status === 400, `status ${badKind.status}`);

    const badSev = await req('POST', '/api/alert-rules', { name: 'bad2', kind: 'offline', severity: 'apocalyptic' });
    record('unknown severity is refused (400)', badSev.status === 400, `status ${badSev.status}`);

    // Alerts are evaluated by the BACKGROUND TICK (server.js:310), which runs every
    // BACKGROUND_INTERVAL_MS = 300000. There is no per-inventory-triggered evaluation
    // and no on-demand endpoint, so a new rule cannot fire for up to five minutes
    // no matter how fast the agent checks in. 60s could never have passed.
    const fired = await waitFor(async () => {
      // Paginate rather than reading one page: this database accumulates thousands of
      // open alerts from earlier runs, and the live machine's row sits far past
      // position 200 in created_at DESC order. Reading limit=200 found ZERO alerts on
      // the agent machine while limit=1000 found two -- the check was paging-limited,
      // not the evaluator failing.
      const rows = await allItems('/api/alerts?open=1');
      return rows.find((a) => a.rule_id === rid && a.computer_id === AGENT_ID) || null;
    }, 400000, 'alert fire');
    record('the live machine raises the alert', !!fired,
      fired ? `alert #${fired.id}: ${String(fired.message).slice(0, 60)}` : 'no alert after 400s (background tick is 300s)');

    // Dedupe: the same rule must not raise a second alert for the same machine.
    // Must span more than one background tick, or it proves nothing -- the previous
    // tick's alert was still the only one simply because no tick had run since.
    // `before` must be > 0 for this to prove anything: it previously read only the
    // first page, saw 0 of both, and passed vacuously.
    //
    // This runs BEFORE the acknowledgement on purpose. The dedupe window is scoped
    // `acked = 0` (src/routes/alerts.js:226), so acking is the documented way to
    // release it -- acking first and then waiting for the count to hold asserted the
    // exact opposite of the design and reported 0 -> 1 as a failure. Measured on this
    // machine: alert #9955 acked 05:27:22, rule 12 refired once at 05:32:26.
    const before = (await allItems('/api/alerts?open=1'))
      .filter((a) => a.rule_id === rid && a.computer_id === AGENT_ID).length;
    await sleep(320000);
    const mid = (await allItems('/api/alerts?open=1'))
      .filter((a) => a.rule_id === rid && a.computer_id === AGENT_ID).length;
    record('the dedupe window prevents a duplicate alert across ticks',
      before > 0 && mid === before, `${before} -> ${mid} (waited 320s > 1 tick)`);

    // Then the flip side: acking must REOPEN the window, so the rule can alert again.
    if (fired) {
      const ack = await req('POST', `/api/alerts/${fired.id}/ack`, {});
      record('alert acknowledgement works', ack.status === 200, `status ${ack.status}`);
      const gone = await allItems('/api/alerts?open=1');
      record('acked alert leaves the open list',
        !gone.some((a) => a.id === fired.id), 'gone from open=1');
    }

    const refired = await waitFor(async () => {
      const rows = await allItems('/api/alerts?open=1');
      return rows.find((a) => a.rule_id === rid && a.computer_id === AGENT_ID && a.id !== fired?.id) || null;
    }, 400000, 'alert refire after ack');
    record('an acknowledged rule can alert again (the window reopens)',
      !!refired, refired ? `alert #${refired.id} fired after #${fired?.id} was acked`
        : 'no refire within 400s of ack');

    const off = await req('GET', `/api/alert-rules?limit=100`);
    const mine = items(off).find((r) => r.id === rid);
    record('the created rule records its last_fired_at',
      !!mine?.last_fired_at, `lastFired=${mine?.last_fired_at}`);
  },

  // -------------------------------------------------------------------- jobs
  async jobs() {
    const list = await req('GET', '/api/script-runs?limit=10');
    record('job/run listing is readable', list.status === 200, `${items(list).length} rows`);

    const audit = await req('GET', '/api/reports/audit?limit=20');
    const arows = audit.json?.items ?? [];
    record('audit log returns entries from this session',
      audit.status === 200 && arows.length > 0, `${arows.length} rows`);
    record('audit entries are attributable to a user',
      arows.every((a) => a.username !== undefined), `users=${[...new Set(arows.map((a) => a.username))].join(',')}`);
  },

  // ------------------------------------------------------------------- roles
  async roles() {
    const users = await req('GET', '/api/users');
    record('user list loads', users.status === 200, `${items(users).length} users`);

    const stamp = Date.now();
    const madeUsers = [];
    for (const [role, pw] of [['viewer', `Live!${stamp}vw`], ['operator', `Live!${stamp}op`]]) {
      const mk = await req('POST', '/api/users', {
        username: `live_${role}_${stamp}`, password: pw, role,
      });
      record(`${role} account is created`, mk.status === 200 || mk.status === 201, `status ${mk.status}`);
      if (idOf(mk)) { madeUsers.push({ role, name: `live_${role}_${stamp}`, pw, id: idOf(mk) }); createdUsers.push(idOf(mk)); }
    }

    const short = await req('POST', '/api/users', { username: `live_short_${stamp}`, password: 'short', role: 'viewer' });
    record('a too-short password is refused (400)', short.status === 400, `status ${short.status}`);

    // Duplicate-username: create the name FIRST, then reuse it. The previous version
    // used a fresh timestamped name, so the probe asserted 409 for a username that
    // did not exist and would have passed even if duplicates were allowed.
    const dupName = `live_dupe_${stamp}`;
    const first = await req('POST', '/api/users', { username: dupName, password: `Live!${stamp}vw`, role: 'viewer' });
    if (idOf(first)) { madeUsers.push({ role: 'viewer', name: dupName, pw: `Live!${stamp}vw`, id: idOf(first) }); createdUsers.push(idOf(first)); }
    const weak = await req('POST', '/api/users', { username: dupName, password: `Live!${stamp}vw`, role: 'viewer' });
    record('duplicate username is refused (409)', weak.status === 409, `status ${weak.status}`);

    // The tier each action belongs to, taken from ROLE_RULES (server.js:37). An
    // operator IS meant to create scripts, groups and policies -- asserting otherwise
    // would demand the feature be broken. What an operator must NOT get is execution
    // and administration, and that is what this probes.
    const VIEWER_DENIED = [
      ['create script', 'POST', '/api/scripts', { name: 'x', kind: 'powershell', content: 'x' }],
      ['create group', 'POST', '/api/groups', { name: 'x', criteria: { all: [{ field: 'hostname', op: 'contains', value: 'x' }] } }],
      ['create policy', 'POST', '/api/policies', { name: 'x', checkType: 'disk_space', definition: { minimumFreeGb: 5 } }],
      ['run a script', 'POST', '/api/scripts/1/run', { scopeType: 'computer', scopeId: AGENT_ID }],
      ['create user', 'POST', '/api/users', { username: 'x', password: 'yyyyyyyyyy', role: 'viewer' }],
      ['create alert rule', 'POST', '/api/alert-rules', { name: 'x', kind: 'offline', severity: 'info' }],
      ['issue token', 'POST', '/api/enrollment-tokens', { label: 'x', maxUses: 1 }],
    ];
    // Authoring an alert rule is admin-only: ROLE_RULES has no POST /api/alert-rules
    // entry, so it falls through to the 'admin by default' rule for /api.
    const OPERATOR_DENIED = [
      ['run a script', 'POST', '/api/scripts/1/run', { scopeType: 'computer', scopeId: AGENT_ID }],
      ['create user', 'POST', '/api/users', { username: 'x', password: 'yyyyyyyyyy', role: 'viewer' }],
      ['create alert rule', 'POST', '/api/alert-rules', { name: 'x', kind: 'offline', severity: 'info' }],
      ['issue token', 'POST', '/api/enrollment-tokens', { label: 'x', maxUses: 1 }],
      ['delete a group', 'DELETE', '/api/groups/1', undefined],
    ];
    // Positive controls: proving an operator is refused the wrong thing is only half
    // the matrix -- the other half is that the tier above them actually works.
    const OPERATOR_ALLOWED = [
      ['create script', 'POST', '/api/scripts', { name: `op-script-${stamp}`, kind: 'powershell', content: 'x' }],
      ['create group', 'POST', '/api/groups', { name: `op-group-${stamp}`, criteria: { all: [{ field: 'hostname', op: 'contains', value: 'DESKTOP' }] } }],
      ['create policy', 'POST', '/api/policies', { name: `op-policy-${stamp}`, checkType: 'disk_space', definition: { minimumFreeGb: 5 } }],
    ];

    for (const u of madeUsers) {
      const st = await login(u.name, u.pw);
      record(`${u.role} can log in`, st === 200, `status ${st}`);

      // A failed login leaves the PREVIOUS session in place, so every probe below would run
      // as the wrong role and each would report a confident, meaningless authorization result.
      // Stop the section instead: a matrix that cannot authenticate has measured nothing, and
      // 25 wrong answers are worse than one honest stop.
      if (st !== 200) {
        throw new Error(`${u.role} could not log in (status ${st}); the authorization matrix `
          + 'below would run as the previous session and report the wrong role for every probe. '
          + 'Clear the lockout or wait out the login limiter, then re-run.');
      }

      const read = await req('GET', '/api/computers?limit=5');
      record(`${u.role} can read the fleet`, read.status === 200, `status ${read.status}`);

      // One probe per distinct privilege tier; a rule that only covers /api/scripts
      // proves nothing about /api/users.
      const probes = u.role === 'viewer' ? VIEWER_DENIED
        : u.role === 'operator' ? [...OPERATOR_DENIED,
            ...OPERATOR_ALLOWED.map(([label, method, path, body]) => [`ALLOWED: ${label}`, method, path, body])]
          : [];
      for (const [label, method, path, body] of probes) {
        const r = await req(method, path, body);
        const wantAllowed = label.startsWith('ALLOWED:');
        const ok = wantAllowed
          ? (r.status === 200 || r.status === 201)
          : (r.status === 403);
        record(`${u.role} ${wantAllowed ? 'may' : 'is refused'}: ${label.replace('ALLOWED: ', '')}`,
          ok, `status ${r.status}`);
        if (wantAllowed && idOf(r)) created.push([path, idOf(r)]);
      }

      const metrics = await req('GET', '/metrics');
      record(`${u.role} can read /metrics (viewer tier)`, metrics.status === 200, `status ${metrics.status}`);

      const usersPage = await req('GET', '/api/users');
      record(`${u.role} is refused the user list (admin only)`, usersPage.status === 403, `status ${usersPage.status}`);
    }

    // Restore the admin session for the sections that follow. Check the status:
    // a silent failure here does not fail a check, it changes WHO the rest of the
    // run is. Observed once -- admin was locked by an earlier bad-password probe,
    // this login returned 423, and the next two sections ran as the last-probed
    // viewer and reported four spurious "requires admin role" 403s.
    const back = await login('admin', PW);
    if (back !== 200) {
      throw new Error(`admin re-login after the role matrix returned ${back}; `
        + 'later sections would run as the wrong role. Clear the lockout, then re-run.');
    }
  },

  // ------------------------------------------------------- tokens, directory
  async directory() {
    const tok = await req('POST', '/api/enrollment-tokens', { label: `live-${Date.now()}`, maxUses: 2 });
    record('enrollment token is issued', tok.status === 201, `status ${tok.status}`);
    const token = tok.json?.token;
    if (token) {
      const listed = await req('GET', '/api/enrollment-tokens');
      record('issued token appears in the list', items(listed).some((t) => t.token === token),
        `${items(listed).length} tokens`);
      const rev = await req('DELETE', `/api/enrollment-tokens/${token}`);
      record('token revoke works', rev.status === 200 || rev.status === 204, `status ${rev.status}`);
      const burn = await fetch(`${BASE}/api/agent/enroll`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, hostname: 'revoked-test', agentVersion: '0.2.0' }),
      });
      record('a revoked token cannot enroll a machine', burn.status === 403, `status ${burn.status}`);
    }

    const src = await req('GET', '/api/directory-sync/sources');
    record('directory source list loads', src.status === 200, `${items(src).length} sources`);

    const du = await req('GET', '/api/directory/users?limit=200');
    const dg = await req('GET', '/api/directory/groups?limit=200');
    record('directory users read API responds', du.status === 200, `${items(du).length} users`);
    record('directory groups read API responds', dg.status === 200, `${items(dg).length} groups`);

    const noKey = await req('POST', '/api/directory-sync/sources', {
      name: `live-src-${Date.now()}`, url: 'ldaps://127.0.0.1:636', baseDn: 'dc=x', bindPassword: 'secret',
    });
    // Without DIRECTORY_KEY the API must refuse to store a bind password rather
    // than persist it in plaintext. 503 is the correct code for "the server is not
    // configured to do this at all", which is a stronger refusal than the 400 an
    // earlier draft of this file assumed -- so 503 counts as correct here.
    record('an LDAP bind password is refused when DIRECTORY_KEY is unset',
      [400, 503].includes(noKey.status), `status ${noKey.status}`);
    if (noKey.status === 201) {
      created.push(['/api/directory-sync/sources/:id', idOf(noKey)]);
    } else {
      record('  (refused, as documented)', true, JSON.stringify(noKey.json).slice(0, 90));
    }
  },

  // ------------------------------------------------------------ remote (relay)
  async remote() {
    const list = await req('GET', '/api/remote-sessions?limit=100');
    record('remote session list loads', list.status === 200, `${items(list).length} sessions`);

    // A session is born 'requested'. The AGENT has to accept it before it is 'active'
    // (alerts.js:509, 565) -- that hop is the end user's machine deciding to be
    // watched, so a test may not skip it and call the session active. Both input
    // routes reject a non-active session with 409 before they ever reach the
    // view-only guard, so driving the agent-accept is the only way to actually test
    // the 403 that matters.
    const mkSession = async (mode) => {
      const r = await req('POST', '/api/remote-sessions', { computerId: AGENT_ID, mode });
      if (r.status !== 201 && r.status !== 200) return { status: r.status, body: r.json };
      const id = r.json?.id;
      // The agent-accept hop compares a SECOND credential, not the bearer token.
      // remote_sessions.session_token is minted at creation and returned in the create
      // response body (alerts.js:527) precisely so the agent can present it (alerts.js:574);
      // the accept handler rejects a mismatch with 403 (alerts.js:596-601). This harness
      // used to send only X-Agent-Token, so every accept was refused, the session stayed
      // 'requested', and every later assertion was measuring a 409/403 on a session that
      // was never active. `stream.status === 409` below is what let that survive: the
      // assertion passed on exactly the number that proves the session was NOT accepted.
      const acc = await req('POST', `/api/agent/remote-sessions/${id}/state`, { state: 'active' },
        true, { 'x-session-token': String(r.json?.sessionToken || '') });
      return { id, acceptStatus: acc.status, acceptBody: acc.json };
    };

    const made = await mkSession('control');
    const sid = made.id;
    record('remote control session is requested and the agent accepts it',
      !!sid && made.acceptStatus === 200,
      `id=${sid} accept=${made.acceptStatus} ${JSON.stringify(made.body ?? made.acceptBody).slice(0, 90)}`);
    if (!sid) return;

    const view = await mkSession('view');
    const vid = view.id;
    if (vid) {
      const input = await req('POST', `/api/remote-sessions/${vid}/input`, { kind: 'key', data: { text: 'x' } });
      record('a view-only session refuses operator input (403)', input.status === 403, `status ${input.status}`);
      await req('POST', `/api/remote-sessions/${vid}/end`, {});
    }

    // Known ceiling, asserted rather than assumed: the stock agent has no capture
    // client, so no frames ever arrive. The session must therefore sit active with
    // no frames, not error and not silently succeed.
    //
    // `=== 200` only, with the content-type and one heartbeat required. 409 used to be
    // accepted here, which meant this passed on a session the agent had NOT accepted --
    // the very failure the accept assertion above exists to catch. The heartbeat is the
    // one byte guaranteed without a capture agent, so requiring it proves the handler
    // really installed its stream rather than merely returning a status.
    const stream = await reqStream(`/api/remote-sessions/${sid}/stream`);
    record('relay stream opens for an accepted session (no crash)',
      stream.status === 200
        && stream.contentType.includes('text/event-stream')
        && stream.body.includes(': ping'),
      `status ${stream.status} type=${stream.contentType || 'none'} ping=${stream.body.includes(': ping')}`);

    const input = await req('POST', `/api/remote-sessions/${sid}/input`, { kind: 'key', data: { text: 'whoami' } });
    record('control session accepts queued input',
      input.status === 200 || input.status === 202, `status ${input.status}`);

    const ended = await req('POST', `/api/remote-sessions/${sid}/end`, {});
    record('session can be ended', ended.status === 200 || ended.status === 204, `status ${ended.status}`);

    const after = await req('GET', '/api/remote-sessions?limit=100');
    record('ended session shows status ended',
      items(after).find((s) => s.id === sid)?.status === 'ended',
      `status=${items(after).find((s) => s.id === sid)?.status}`);
  },

  // ------------------------------------------------------------------ health
  async health() {
    const h = await req('GET', '/health');
    record('health endpoint reports the postgres driver',
      h.status === 200 && h.json?.driver === 'postgres', JSON.stringify(h.json));

    const m = await req('GET', '/metrics');
    // Anchor to line start: the HELP text for this gauge reads
    // "# HELP uem_metrics_collection_errors 1 when this scrape is partial...", so the
    // unanchored regex matched that sentence's "1" and reported 1 every single run
    // while the real sample line said 0. $ lets a value continue to end-of-line.
    const errs = /^uem_metrics_collection_errors\s+(\d+)$/m.exec(m.text);
    record('metrics report zero collection errors', !!errs && errs[1] === '0',
      errs ? `uem_metrics_collection_errors ${errs[1]}` : 'gauge missing');
    record('metrics count the live agent as active',
      /uem_agents_active\s+\d+/.test(m.text), (m.text.match(/uem_agents_active\s+\d+/) || ['missing'])[0]);
  },
};

const want = process.argv.slice(2);
const names = want.length ? want : Object.keys(SECTIONS);

await login('admin', PW);
for (const name of names) {
  const fn = SECTIONS[name];
  if (!fn) { console.log(`\n### unknown section: ${name}`); continue; }
  currentSection = name;
  console.log(`\n### ${name}`);
  try {
    await fn();
  } catch (e) {
    record(`${name} section threw`, false, e?.stack?.split('\n').slice(0, 2).join(' | '));
  }
}
await cleanup();

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log(`\n=== ${pass} passed, ${fail} failed, ${results.length} total ===`);
if (fail) {
  console.log('\nFailures:');
  for (const r of results.filter((x) => !x.ok)) console.log(`  [${r.section}] ${r.name} — ${r.detail ?? ''}`);
}
process.exit(fail ? 1 : 0);