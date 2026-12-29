// One runnable check per module, end to end: enroll -> heartbeat -> group -> policy ->
// deploy -> script -> alert. Status codes alone would pass while the workflow is broken,
// so most of these assert on resulting database state too.
// NOTE: env vars must be set before any module reads them at import time, so they
// live in tests/setup.mjs and are loaded via `node --import`.
import { readFileSync } from 'node:fs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';
import { Router } from '../src/http.js';
import { db, migrate, nowIso, insertReturning } from '../src/db.js';
import { hashPassword } from '../src/auth.js';
import { createEnrollmentToken } from '../src/agents.js';
import { evaluateAllPolicies, worseStatus, compareVersions, STATUS_LEVELS } from '../src/routes/policies.js';
import { evaluateAlerts, fireAlert } from '../src/routes/alerts.js';

let base, srv;

before(async () => {
  await migrate();
  for (const [u, p, role] of [
    ['operator1', 'operatorpass1x', 'operator'],
    ['viewer1', 'viewerpass11xx', 'viewer'],
  ]) {
    const h = hashPassword(p);
    await db.run(
      `INSERT INTO users (username, pw_hash, pw_salt, role, display_name, active, created_at)
       VALUES ($1,$2,$3,$4,$5,1,$6)`,
      [u, h.hash, h.salt, role, u, nowIso()]
    );
  }
  srv = createApp();
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${srv.address().port}`;
});

after(async () => {
  if (srv) await new Promise((ok) => srv.close(ok));
  if (db) await db.close();
});

const ADMIN_PW = process.env.ADMIN_PASSWORD;

async function login(u, p) {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: u, password: p }),
  });
  assert.equal(r.status, 200, `login ${u} failed: ${r.status} ${await r.text()}`);
  return r.headers.get('set-cookie').split(';')[0];
}

function api(cookie, path, opts = {}) {
  return fetch(`${base}${path}`, {
    ...opts,
    headers: { cookie, 'content-type': 'application/json', ...(opts.headers || {}) },
  });
}

function agentFetch(token, path, opts = {}) {
  return fetch(`${base}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-agent-token': token, ...(opts.headers || {}) },
  });
}

// ---- routing ------------------------------------------------------------

// A literal path segment must win over a :param regardless of registration order.
// This is not hypothetical: /api/policies/compliance was registered after
// /api/policies/:id and matched with id='compliance', which postgres rejects with
// `invalid input syntax for type integer` — a 500 that reads as corrupt data rather
// than an unreachable route.
test('a literal route is matched ahead of a param route', () => {
  const r = new Router();
  r.get('/api/policies/:id', () => 'by-id');
  r.get('/api/policies/compliance', () => 'compliance');
  assert.equal(r.match('GET', '/api/policies/compliance').route.handler(), 'compliance');
  assert.equal(r.match('GET', '/api/policies/7').route.handler(), 'by-id');
});

test('registration order does not change which route wins', () => {
  const forward = new Router();
  forward.get('/api/policies/compliance', () => 'compliance');
  forward.get('/api/policies/:id', () => 'by-id');
  const backward = new Router();
  backward.get('/api/policies/:id', () => 'by-id');
  backward.get('/api/policies/compliance', () => 'compliance');
  for (const r of [forward, backward]) {
    assert.equal(r.match('GET', '/api/policies/compliance').route.handler(), 'compliance');
    assert.equal(r.match('GET', '/api/policies/42').route.handler(), 'by-id');
  }
});

// Total param count is NOT a specificity ranking: both patterns have one param, so a
// count-based comparator would call this a tie and fall back to registration order.
test('specificity is decided per segment, not by param count', () => {
  const r = new Router();
  r.get('/api/a/:x/c', () => 'param-first');
  r.get('/api/a/b/:y', () => 'literal-first');
  assert.equal(r.match('GET', '/api/a/b/c').route.handler(), 'literal-first');
});

// The real regression, against the real route table.
test('/api/policies/compliance does not resolve as a policy id', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const r = await api(cookie, '/api/policies/compliance');
  assert.equal(r.status, 200, await r.clone().text());
  const b = await r.json();
  assert.ok(Array.isArray(b.perMachine), 'expected a perMachine roll-up');
  for (const k of ['total', 'compliant', 'noncompliant', 'no_answer', 'errors', 'percent'])
    assert.equal(typeof b[k], 'number', `${k} must be a number`);
});

test('the policy list reports scope and a worst status', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const created = await api(cookie, '/api/policies', {
    method: 'POST',
    body: JSON.stringify({
      name: `router-scope-${Date.now()}`,
      checkType: 'disk_space',
      definition: { minimumFreeGb: 1 },
    }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const { id } = await created.json();
  const b = await (await api(cookie, '/api/policies?limit=200')).json();
  const row = b.items.find((x) => Number(x.id) === Number(id));
  assert.ok(row, 'the created policy must appear in the list');
  assert.equal(row.rule_count, 0);
  assert.equal(typeof row.evaluation_count, 'number');
  assert.equal(row.scope_type, 'no rules');
});

// ---- auth & RBAC --------------------------------------------------------

test('health endpoint is public and reports driver', async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.status, 'ok');
  assert.ok(b.driver);
});

test('security headers are present on every response', async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
});

test('rejects bad credentials with 401', async () => {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'wrong' }),
  });
  assert.equal(r.status, 401);
});

test('unauthenticated API access is blocked', async () => {
  assert.equal((await fetch(`${base}/api/computers`)).status, 401);
});

test('viewer cannot create users, operator cannot either', async () => {
  for (const [u, p] of [['viewer1', 'viewerpass11xx'], ['operator1', 'operatorpass1x']]) {
    const cookie = await login(u, p);
    const r = await api(cookie, '/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'nope1', password: 'longenough12', role: 'admin' }),
    });
    assert.equal(r.status, 403, `${u} should not be able to create users`);
  }
});

test('viewer cannot create groups (RBAC via route policy)', async () => {
  const cookie = await login('viewer1', 'viewerpass11xx');
  const r = await api(cookie, '/api/groups', {
    method: 'POST',
    body: JSON.stringify({ name: 'viewer-group', criteria: { any: [{ field: 'os', op: 'contains', value: 'win' }] } }),
  });
  assert.equal(r.status, 403);
});

test('the last active admin cannot be demoted or deleted', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const me = await (await api(cookie, '/api/me')).json();
  const demote = await api(cookie, `/api/users/${me.user.id}`, {
    method: 'PATCH', body: JSON.stringify({ role: 'viewer' }),
  });
  assert.equal(demote.status, 409, 'demoting the only admin must be refused');

  const del = await api(cookie, `/api/users/${me.user.id}`, { method: 'DELETE' });
  assert.equal(del.status, 400, 'deleting your own account must be refused');
});

test('admin can create a user, and password reset revokes sessions', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const created = await api(cookie, '/api/users', {
    method: 'POST',
    body: JSON.stringify({ username: 'newviewer', password: 'newviewerpass1', role: 'viewer' }),
  });
  assert.equal(created.status, 201);

  const target = (await created.json()).id;
  const victimCookie = await login('newviewer', 'newviewerpass1');
  assert.equal((await api(victimCookie, '/api/me')).status, 200);

  const reset = await api(cookie, `/api/users/${target}/password`, {
    method: 'POST', body: JSON.stringify({ password: 'brandnewpassword9' }),
  });
  assert.equal(reset.status, 200);
  assert.equal((await api(victimCookie, '/api/me')).status, 401,
    'an old session must stop working after a password reset');
});

// The reported defect was a create that "silently" did nothing. The boundary matters in
// both directions: one character under the floor must be refused with a 400 the console
// can show, and the character at the floor must be accepted — otherwise the operator is
// told 12 is the minimum and 12 does not work.
test('user creation refuses a password under the floor and accepts one exactly on it', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const tooShort = await api(cookie, '/api/users', {
    method: 'POST',
    body: JSON.stringify({ username: 'floortest', password: 'x'.repeat(11), role: 'viewer' }),
  });
  assert.equal(tooShort.status, 400);
  assert.match((await tooShort.json()).error, /at least 12/);

  const list = await (await api(cookie, '/api/users')).json();
  assert.ok(!list.some((u) => u.username === 'floortest'),
    'a refused create must leave no row behind');

  const exact = await api(cookie, '/api/users', {
    method: 'POST',
    body: JSON.stringify({ username: 'floortest', password: 'x'.repeat(12), role: 'viewer' }),
  });
  assert.equal(exact.status, 201, 'the advertised minimum must actually work');
});

// The role dropdown and ROLES must not drift: a role the console offers but the
// endpoint rejects is a create that fails after the operator committed to it.
test('an admin user with an explicit display name is created and returned in the list', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const created = await api(cookie, '/api/users', {
    method: 'POST',
    body: JSON.stringify({
      username: 'admins', password: 'adminsAdmin123!', role: 'admin', displayName: 'Admins',
    }),
  });
  assert.equal(created.status, 201);

  const list = await (await api(cookie, '/api/users')).json();
  const row = list.find((u) => u.username === 'admins');
  assert.ok(row, 'the created admin must appear in GET /api/users');
  assert.equal(row.role, 'admin');
  assert.equal(row.display_name, 'Admins', 'displayName must be stored, not silently dropped');
  assert.equal(row.active, 1);
});

// ---- agent identity -----------------------------------------------------

test('heartbeat without an agent credential is rejected', async () => {
  const r = await fetch(`${base}/api/agent/heartbeat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'HACKED' }),
  });
  assert.equal(r.status, 401);
});

test('enrollment token is single-use', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const t = await (await api(cookie, '/api/enrollment-tokens', {
    method: 'POST', body: JSON.stringify({ label: 'lab', maxUses: 1 }),
  })).json();
  assert.ok(t.token);

  const first = await fetch(`${base}/api/agent/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'WS-ENROLL-1', enrollmentToken: t.token }),
  });
  assert.equal(first.status, 201);

  const second = await fetch(`${base}/api/agent/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'WS-ENROLL-2', enrollmentToken: t.token }),
  });
  assert.equal(second.status, 403, 'a single-use token must not enroll a second machine');
});

// The sequential test above cannot see the bug it looks like it covers. It sends one
// request, waits for the answer, sends the next. SQLite serializes those two statements
// with its global write lock, and so does any single-threaded test client, so both the
// old check-then-act code and the fixed one pass. Under Postgres they genuinely overlap:
// a provisioning run that hands the same token to 50 machines would read uses=0 fifty
// times and enroll all fifty from a maxUses:1 token.
//
// Firing every request before reading any answer is what makes the window real.
test('a single-use token enrolls exactly one machine when requests race', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const t = await (await api(cookie, '/api/enrollment-tokens', {
    method: 'POST', body: JSON.stringify({ label: 'race', maxUses: 1 }),
  })).json();

  const ATTEMPTS = 12;
  const attempt = (n) => fetch(`${base}/api/agent/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: `WS-RACE-${n}`, enrollmentToken: t.token }),
  });
  const results = await Promise.all(Array.from({ length: ATTEMPTS }, (_, i) => attempt(i)));

  const created = results.filter((r) => r.status === 201).length;
  const refused = results.filter((r) => r.status === 403).length;
  assert.equal(created, 1, `${created} of ${ATTEMPTS} concurrent requests enrolled from one single-use token`);
  assert.equal(refused, ATTEMPTS - 1, `${refused} of ${ATTEMPTS} were refused; every loser must get 403`);
  for (const r of results.filter((x) => x.status !== 201 && x.status !== 403)) {
    assert.fail(`unexpected status ${r.status}: ${await r.text()}`);
  }

  // The counter must match reality: one use consumed, not twelve.
  const row = await db.get('SELECT uses, max_uses FROM enrollment_tokens WHERE token = $1', [t.token]);
  assert.equal(Number(row.uses), 1, `token recorded ${row.uses} uses for a single enrollment`);
});

test('an enrollment token respects maxUses under concurrent load', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const maxUses = 3;
  const t = await (await api(cookie, '/api/enrollment-tokens', {
    method: 'POST', body: JSON.stringify({ label: 'race-multi', maxUses }),
  })).json();

  const ATTEMPTS = 12;
  const results = await Promise.all(Array.from({ length: ATTEMPTS }, (_, i) =>
    fetch(`${base}/api/agent/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostname: `WS-RACEM-${i}`, enrollmentToken: t.token }),
    })));

  const created = results.filter((r) => r.status === 201).length;
  assert.equal(created, maxUses, `maxUses ${maxUses} admitted ${created} machines under a ${ATTEMPTS}-way race`);
  const row = await db.get('SELECT uses FROM enrollment_tokens WHERE token = $1', [t.token]);
  assert.equal(Number(row.uses), maxUses, `token counter is ${row.uses}, expected exactly ${maxUses}`);
});

test('revoking an agent credential stops that machine only', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const tokenA = (await enroll('WS-REVOKE-A')).agentToken;
  const tokenB = (await enroll('WS-REVOKE-B')).agentToken;

  const computer = await db.get('SELECT id FROM computers WHERE hostname = $1', ['WS-REVOKE-A']);
  const revoked = await api(cookie, `/api/computers/${computer.id}/agent/revoke`, { method: 'POST' });
  assert.equal(revoked.status, 200);

  assert.equal((await agentFetch(tokenA, '/api/agent/heartbeat', { method: 'POST', body: '{"hostname":"WS-REVOKE-A"}' })).status, 401);
  assert.equal((await agentFetch(tokenB, '/api/agent/heartbeat', { method: 'POST', body: '{"hostname":"WS-REVOKE-B"}' })).status, 200,
    'revoking one machine must not affect any other machine');
});

async function enroll(hostname, extra = {}) {
  const cookie = await login('admin', ADMIN_PW);
  const t = (await (await api(cookie, '/api/enrollment-tokens', {
    method: 'POST', body: JSON.stringify({ label: hostname }),
  })).json()).token;
  const r = await fetch(`${base}/api/agent/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostname, enrollmentToken: t, ...extra }),
  });
  assert.equal(r.status, 201, `enroll ${hostname} failed`);
  return r.json();
}

// ---- inventory ----------------------------------------------------------

test('heartbeat stores inventory in the three-level software model', async () => {
  const { agentToken, computerId } = await enroll('WS-001', { ramMb: 16384, os: 'Windows 11 Pro' });
  const r = await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({
      hostname: 'WS-001', os: 'Windows 11 Pro', osVersion: '23H2', ramMb: 16384, diskGb: 500,
      hardware: [{ kind: 'memory', manufacturer: 'Samsung', model: 'M378A1K43', spec: { capacityGb: 16 } }],
      software: [
        { name: 'Google Chrome', version: '120.0', publisher: 'Google LLC' },
        { name: '7-Zip', version: '23.01', publisher: 'Igor Pavlov' },
      ],
    }),
  });
  assert.equal(r.status, 200);

  const cookie = await login('admin', ADMIN_PW);
  const detail = await (await api(cookie, `/api/computers/${computerId}`)).json();
  assert.equal(detail.computer.hostname, 'WS-001');
  assert.equal(detail.software.length, 2);
  assert.equal(detail.hardware.length, 1);

  // title_counts is an incremental aggregate; it must reflect reality, not be stale.
  const counts = await db.all(
    `SELECT t.name, c.hosts_count FROM software_title_counts c JOIN software_titles t ON t.id = c.title_id ORDER BY t.name`
  );
  assert.ok(counts.some((c) => c.name === 'Google Chrome' && c.hosts_count === 1),
    `title counts not updated: ${JSON.stringify(counts)}`);
});

test('heartbeat is idempotent for the same agent credential', async () => {
  const { agentToken, computerId } = await enroll('WS-IDEMPOTENT');
  const body = JSON.stringify({ hostname: 'WS-IDEMPOTENT', os: 'Windows 11' });
  await agentFetch(agentToken, '/api/agent/heartbeat', { method: 'POST', body });
  await agentFetch(agentToken, '/api/agent/heartbeat', { method: 'POST', body });
  const rows = await db.all('SELECT id FROM computers WHERE hostname = $1', ['WS-IDEMPOTENT']);
  assert.equal(rows.length, 1, 'repeated heartbeats must not create a second machine');
  assert.equal(rows[0].id, computerId);
});

test('SQL injection in search is parameterized, not executed', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const payload = "'; DROP TABLE computers; --";
  const r = await api(cookie, `/api/computers?q=${encodeURIComponent(payload)}`);
  assert.equal(r.status, 200);
  assert.equal((await api(cookie, '/api/computers')).status, 200, 'table must still exist');
});

// The search clause is built as `col LIKE $1 OR col LIKE $1 ...`. Written without the
// column it becomes `($1 OR $1)`, which postgres rejects as a boolean cast and sqlite
// silently accepts as always-true — every search returned the whole fleet on sqlite
// while erroring on postgres. Assert the result set narrows, which is the property
// that actually distinguishes the two behaviours.
test('free-text search filters rather than matching everything', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const before = (await (await api(cookie, '/api/computers?limit=1000')).json()).total;
  assert.ok(before > 1, 'need more than one machine for this test to mean anything');

  const hit = (await (await api(cookie, '/api/computers?q=WS-001')).json());
  assert.ok(hit.total >= 1, 'search for a known hostname must find it');
  assert.ok(hit.total < before, `search matched everything (${hit.total} of ${before}) — the LIKE clause is not filtering`);

  const none = (await (await api(cookie, `/api/computers?q=${encodeURIComponent('NOSUCHHOSTNAMEZZ')}`)).json());
  assert.equal(none.total, 0, 'a search for nothing must return nothing');
});

// `%` and `_` are LIKE metacharacters. Unescaped, a search for "a_b" matches "axb",
// and the two drivers disagree about it because sqlite has no default escape character
// while postgres treats backslash as one.
test('LIKE metacharacters in a search needle are literal', async () => {
  const cookie = await login('admin', ADMIN_PW);
  for (const needle of ['%', '_', 'a_b', '50%']) {
    const r = await api(cookie, `/api/computers?q=${encodeURIComponent(needle)}`);
    // Read the body once, then judge it. Consuming the response in the assertion
    // message and again below is a body-already-read error, not a test result.
    const body = await r.json();
    assert.equal(r.status, 200, `search for ${JSON.stringify(needle)} failed: ${JSON.stringify(body)}`);
    assert.ok(body.total >= 0);
  }
  // A bare `%` is the strongest possible wildcard. If it is not escaped, this matches
  // every machine; escaped, it matches only hostnames that literally contain "%".
  const wildcard = (await (await api(cookie, '/api/computers?q=%25')).json());
  const everything = (await (await api(cookie, '/api/computers')).json());
  assert.ok(wildcard.total < everything.total,
    'a bare % must not act as "match every machine"');
});

// The agent does not decide its own cadence — the server does, per machine. This is
// the contract that lets one host be retuned without redeploying its agent.
test('heartbeat returns server-pushed cadence and a group verdict', async () => {
  const { agentToken } = await enroll('WS-CADENCE');
  const first = await (await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ hostname: 'WS-CADENCE' }),
  })).json();

  assert.equal(typeof first.cadence.helloSeconds, 'number');
  assert.equal(typeof first.cadence.inventorySeconds, 'number');
  assert.equal(typeof first.cadence.softwareSeconds, 'number');
  // The expensive classes must never be due more often than the cheap heartbeat,
  // otherwise "per-class cadence" is one cadence with extra fields.
  assert.ok(first.cadence.inventorySeconds >= first.cadence.helloSeconds,
    `inventory (${first.cadence.inventorySeconds}s) must not outrun heartbeat (${first.cadence.helloSeconds}s)`);
  // A machine that has never collected anything must be told to collect everything.
  assert.equal(first.cadence.collect.inventory, true);
  assert.equal(first.cadence.collect.software, true);
  assert.ok(Array.isArray(first.membership), 'server must return its group verdict');

  // Once a class has been collected it stops being due until its interval elapses.
  const second = await (await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ hostname: 'WS-CADENCE', software: [], hardware: [] }),
  })).json();
  assert.equal(second.cadence.collect.software, false, 'software collection must not be due immediately after it ran');
  assert.equal(second.cadence.collect.inventory, false, 'inventory collection must not be due immediately after it ran');

  // An operator retunes one machine; the agent learns it on the next heartbeat.
  await db.run('UPDATE computers SET poll_interval_s = 300, software_interval_s = 120 WHERE hostname = $1', ['WS-CADENCE']);
  const third = await (await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ hostname: 'WS-CADENCE' }),
  })).json();
  assert.equal(third.cadence.helloSeconds, 300, 'per-machine interval override must reach the agent');
  assert.equal(third.cadence.softwareSeconds, 120);
  // Back to the defaults. The columns are NOT NULL, so "no override" is expressed by
  // the default value rather than by NULL.
  await db.run('UPDATE computers SET poll_interval_s = 60, software_interval_s = 3600 WHERE hostname = $1', ['WS-CADENCE']);
});

// An agent that omits `software` (cadence says not due) must leave the install table
// untouched. Sending `software: []` instead would be read as "nothing is installed"
// and wipe the join table — the single most destructive thing an agent can send.
test('omitting software does not wipe the install table, but sending [] does', async () => {
  const { agentToken } = await enroll('WS-OMIT');
  const withSw = JSON.stringify({
    hostname: 'WS-OMIT', software: [{ name: 'KeepMe', version: '1.0', publisher: 'P' }],
  });
  await agentFetch(agentToken, '/api/agent/heartbeat', { method: 'POST', body: withSw });

  await db.run('UPDATE agents SET last_software_at = $1 WHERE computer_id = (SELECT id FROM computers WHERE hostname = $2)',
    [nowIso(), 'WS-OMIT']);
  // Omitted: the reconciler is not called at all.
  await agentFetch(agentToken, '/api/agent/heartbeat', { method: 'POST', body: JSON.stringify({ hostname: 'WS-OMIT' }) });
  let kept = await db.get(
    `SELECT COUNT(*) AS n FROM computer_software cs JOIN computers c ON c.id = cs.computer_id WHERE c.hostname = $1`,
    ['WS-OMIT']
  );
  assert.equal(Number(kept.n), 1, 'an omitted software key must not delete known installs');

  // Explicit empty: a genuine report that the machine has nothing installed.
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-OMIT', software: [] }),
  });
  kept = await db.get(
    `SELECT COUNT(*) AS n FROM computer_software cs JOIN computers c ON c.id = cs.computer_id WHERE c.hostname = $1`,
    ['WS-OMIT']
  );
  assert.equal(Number(kept.n), 0, 'an explicit empty software array means nothing is installed');
});

// A bare heartbeat is the normal case now that the server decides cadence — the agent
// is told not to re-report. Writing `b.os ?? null` unconditionally therefore blanked the
// entire machine record on every ordinary poll. Absence of a key means "not collected",
// which must not be written as "now null".
test('a bare heartbeat does not erase the machine record', async () => {
  const { agentToken, computerId } = await enroll('WS-KEEP', {
    os: 'Windows 11 Pro', osVersion: '23H2', manufacturer: 'Dell Inc.',
    model: 'OptiPlex 7010', serial: 'CN7475160076', cpu: 'Intel i5-13500', ramMb: 32768, diskGb: 480,
  });
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({
      hostname: 'WS-KEEP', os: 'Windows 11 Pro', osVersion: '23H2', lastUser: 'CORP\\jsmith',
      manufacturer: 'Dell Inc.', model: 'OptiPlex 7010', serial: 'CN7475160076',
      cpu: 'Intel i5-13500', ramMb: 32768, diskGb: 480,
    }),
  });

  // Three bare heartbeats in a row, exactly as a well-behaved agent sends between
  // collection cycles.
  for (let i = 0; i < 3; i++) {
    await agentFetch(agentToken, '/api/agent/heartbeat', {
      method: 'POST', body: JSON.stringify({ hostname: 'WS-KEEP' }),
    });
  }

  const c = await db.get('SELECT * FROM computers WHERE id = $1', [computerId]);
  assert.equal(c.os, 'Windows 11 Pro', 'os must survive a bare heartbeat');
  assert.equal(c.os_version, '23H2');
  assert.equal(c.manufacturer, 'Dell Inc.');
  assert.equal(c.model, 'OptiPlex 7010');
  assert.equal(c.serial, 'CN7475160076');
  assert.equal(c.cpu, 'Intel i5-13500');
  assert.equal(c.ram_mb, 32768);
  assert.equal(c.disk_gb, 480);
  assert.equal(c.last_user, 'CORP\\jsmith');
  assert.equal(c.status, 'online');
  assert.ok(c.last_seen, 'last_seen must advance');
});

// The same field set, but sent explicitly as null. "The agent says this is unknown" must
// be writable — otherwise a machine that genuinely lost its serial can never clear it.
test('an explicitly null field clears the stored value', async () => {
  const { agentToken, computerId } = await enroll('WS-CLEAR');
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-CLEAR', model: 'OptiPlex' }),
  });
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-CLEAR', model: null }),
  });
  const c = await db.get('SELECT model FROM computers WHERE id = $1', [computerId]);
  assert.equal(c.model, null, 'an explicit null must clear, an absent key must not');
});

// ---- software catalog ----------------------------------------------------

test('software catalog lists titles with host counts and expands to machines', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const list = await (await api(cookie, '/api/software?limit=500')).json();
  assert.ok(list.total > 0, 'inventory in earlier tests must have created titles');

  const chrome = list.items.find((t) => t.name === 'Google Chrome');
  assert.ok(chrome, `Google Chrome missing from catalog: ${JSON.stringify(list.items.map((i) => i.name))}`);
  assert.equal(chrome.hosts_count, 1, 'title count aggregate must match the one machine that reported it');
  assert.ok(chrome.version_count >= 1);

  const detail = await (await api(cookie, `/api/software/${chrome.id}`)).json();
  assert.equal(detail.title.name, 'Google Chrome');
  assert.equal(detail.computers.length, 1);
  assert.equal(detail.computers[0].hostname, 'WS-001');

  // A machine uninstalling must decrement the aggregate, not leave a stale count.
  const { agentToken } = await enroll('WS-UNINSTALL');
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ hostname: 'WS-UNINSTALL', software: [{ name: 'Google Chrome', version: '121.0', publisher: 'Google LLC' }] }),
  });
  const after = await (await api(cookie, '/api/software?q=Google Chrome')).json();
  assert.equal(after.items[0].hosts_count, 2, 'two machines now report Chrome');

  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-UNINSTALL', software: [] }),
  });
  const gone = await (await api(cookie, '/api/software?q=Google Chrome')).json();
  assert.equal(gone.items[0].hosts_count, 1, 'uninstalling must decrement the aggregate');
});

test('software catalog search escapes metacharacters', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const wildcard = await (await api(cookie, '/api/software?q=%25')).json();
  assert.equal(wildcard.total, 0, 'a bare % must not match every title');
  const miss = await (await api(cookie, '/api/software?q=NoSuchProductZZ')).json();
  assert.equal(miss.total, 0);
  const hit = await (await api(cookie, '/api/software?q=Chrome')).json();
  assert.equal(hit.total, 1);
});

// ---- dynamic groups -----------------------------------------------------

test('an empty criteria object is refused rather than matching every machine', async () => {
  // Regression: validateCriteria read only all/any/none, so a bare {field,op}
  // object -- what a caller writes when they forget the wrapper -- had three empty
  // arrays, evaluated vacuously true, and would silently match the whole fleet
  // while reading like a filter. Found by the live pass, not by reading the code.
  const cookie = await login('admin', ADMIN_PW);
  for (const [label, criteria] of [
    ['bare rule with no wrapper', { field: 'hostname', op: 'is' }],
    ['empty all array', { all: [] }],
    ['three empty arrays', { all: [], any: [], none: [] }],
    ['no rule keys at all', {}],
  ]) {
    const r = await api(cookie, '/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: `empty-crit-${label.replace(/\W+/g, '-')}-${Date.now()}`, criteria }),
    });
    assert.equal(r.status, 400, `${label} should be a 400, got ${r.status}`);
  }
});

test('a criterion naming a field this fleet lacks is accepted and matches nothing', async () => {
  // The opposite edge, and deliberately allowed: agents report sparse inventory, so
  // a group built on a field this fleet has not collected must match nothing rather
  // than be rejected at creation. Rejecting it would make the feature unusable on
  // exactly the machines it is written for.
  const cookie = await login('admin', ADMIN_PW);
  const created = await api(cookie, '/api/groups', {
    method: 'POST',
    body: JSON.stringify({
      name: `absent-field-${Date.now()}`,
      criteria: { all: [{ field: 'serial_number', op: 'is', value: 'NOPE' }] },
    }),
  });
  assert.equal(created.status, 201);
  const id = (await created.json()).id;

  const { agentToken } = await enroll('WS-ABSENT-FIELD', { os: 'Windows 11 Pro' });
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-ABSENT-FIELD', os: 'Windows 11 Pro' }),
  });

  const detail = await (await api(cookie, `/api/groups/${id}`)).json();
  assert.equal(detail.total, 0, 'a criterion on a missing field must match nothing');
});

test('dynamic group membership is derived from criteria, not assigned', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const created = await api(cookie, '/api/groups', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Windows fleet',
      criteria: { all: [{ field: 'os', op: 'contains', value: 'Windows 11' }] },
    }),
  });
  assert.equal(created.status, 201);
  const groupId = (await created.json()).id;

  const { agentToken } = await enroll('WS-GROUP-MEMBER', { os: 'Windows 11 Pro' });
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-GROUP-MEMBER', os: 'Windows 11 Pro' }),
  });

  const detail = await (await api(cookie, `/api/groups/${groupId}`)).json();
  assert.ok(detail.members.some((m) => m.hostname === 'WS-GROUP-MEMBER'),
    'machine matching the criteria should be in the group');
});

test('a machine leaving the criteria is evicted from the group', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const group = (await (await api(cookie, '/api/groups', {
    method: 'POST',
    body: JSON.stringify({ name: 'Linux fleet', criteria: { all: [{ field: 'os', op: 'contains', value: 'Ubuntu' }] } }),
  })).json());

  const { agentToken } = await enroll('WS-SWITCH', { os: 'Ubuntu 24.04' });
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-SWITCH', os: 'Ubuntu 24.04' }),
  });
  let members = (await (await api(cookie, `/api/groups/${group.id}`)).json()).members;
  assert.ok(members.some((m) => m.hostname === 'WS-SWITCH'));

  // now it reports a different OS; membership must be reconciled, not sticky
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-SWITCH', os: 'Windows 11 Pro' }),
  });
  members = (await (await api(cookie, `/api/groups/${group.id}`)).json()).members;
  assert.ok(!members.some((m) => m.hostname === 'WS-SWITCH'),
    'a machine that stopped matching must leave the group');
});

test('invalid criteria are rejected at creation', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const bad = await api(cookie, '/api/groups', {
    method: 'POST',
    body: JSON.stringify({ name: 'bad-group', criteria: { any: [{ field: 'os', op: 'sql_injection', value: 'x' }] } }),
  });
  assert.equal(bad.status, 400);
});

test('an agent cannot forge membership in a group it does not match', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const group = (await (await api(cookie, '/api/groups', {
    method: 'POST',
    body: JSON.stringify({ name: 'Servers only', criteria: { all: [{ field: 'hostname', op: 'contains', value: 'SRV' }] } }),
  })).json());

  const { agentToken } = await enroll('WS-DESKTOP-1', { os: 'Windows 11' });
  // The agent claims it belongs to the server group. The server re-evaluates and
  // must refuse, because an agent's self-report is untrusted input.
  const r = await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ hostname: 'WS-DESKTOP-1', os: 'Windows 11', groups: [group.id] }),
  });
  assert.equal(r.status, 200);

  const members = (await (await api(cookie, `/api/groups/${group.id}`)).json()).members;
  assert.ok(!members.some((m) => m.hostname === 'WS-DESKTOP-1'),
    'a forged group claim must not add the machine');
});

// ---- policies -----------------------------------------------------------

test('worseStatus picks the most severe status, no_answer included', () => {
  assert.equal(worseStatus(['compliant', 'success', 'compliant']), 'success');
  assert.equal(worseStatus(['compliant', 'missing']), 'missing');
  // A silent machine is worse than a failing one: it is the one you must chase.
  assert.equal(worseStatus(['compliant', 'no_answer']), 'no_answer');
  assert.equal(worseStatus([]), 'no_answer');
});

test('compareVersions is numeric, not lexicographic', () => {
  assert.equal(compareVersions('10.0', '9.2', 'X').status, 'compliant');
  assert.equal(compareVersions('9.2', '10.0', 'X').status, 'non_compliant');
  assert.equal(compareVersions('23.01', '23.01', 'X').status, 'compliant');
});

test('every policy status has a distinct severity level', () => {
  const levels = Object.values(STATUS_LEVELS);
  assert.equal(new Set(levels).size, levels.length, 'duplicate severity levels make roll-ups ambiguous');
});

test('policy evaluation distinguishes compliant, missing and unanswered', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const policy = (await (await api(cookie, '/api/policies', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Must have 7-Zip', checkType: 'software_installed',
      definition: { name: '7-Zip' },
    }),
  })).json());

  const { agentToken, computerId } = await enroll('WS-POLICY-1', { os: 'Windows 11' });
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({
      hostname: 'WS-POLICY-1', os: 'Windows 11',
      software: [{ name: '7-Zip', version: '23.01' }, { name: 'Notepad', version: '1' }],
    }),
  });

  const rule = (await (await api(cookie, '/api/policy-rules', {
    method: 'POST',
    body: JSON.stringify({ policyId: policy.id, targetType: 'computer', targetId: computerId, mode: 'audit' }),
  })).json());

  const result = await evaluateAllPolicies();
  assert.ok(result.evaluated > 0);

  const row = await db.get('SELECT * FROM policy_evaluations WHERE rule_id = $1 AND computer_id = $2', [rule.id, computerId]);
  assert.equal(row.status, 'compliant');
  assert.equal(row.status_level, STATUS_LEVELS.compliant);
  assert.match(row.reason, /Found 7-Zip/, 'reason should say what was found, not just pass');

  // now uninstall it and re-evaluate: compliant -> missing, with a reason
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ hostname: 'WS-POLICY-1', os: 'Windows 11', software: [{ name: 'Notepad', version: '1' }] }),
  });
  await evaluateAllPolicies();
  const after = await db.get('SELECT * FROM policy_evaluations WHERE rule_id = $1 AND computer_id = $2', [rule.id, computerId]);
  assert.equal(after.status, 'missing');
  assert.match(after.reason, /not installed/);
});

test('a machine with no inventory does not read as compliant', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const policy = (await (await api(cookie, '/api/policies', {
    method: 'POST',
    body: JSON.stringify({ name: 'Needs service check', checkType: 'service', definition: { name: 'Spooler' } }),
  })).json());
  const { computerId } = await enroll('WS-NOANSWER');
  const rule = (await (await api(cookie, '/api/policy-rules', {
    method: 'POST',
    body: JSON.stringify({ policyId: policy.id, targetType: 'computer', targetId: computerId, mode: 'audit' }),
  })).json());

  await evaluateAllPolicies();
  const row = await db.get('SELECT * FROM policy_evaluations WHERE rule_id = $1 AND computer_id = $2', [rule.id, computerId]);
  assert.equal(row.status, 'no_answer', 'an unmeasurable machine must never count as compliant');
});

test('policy report aggregates from counts and reports 0% for an empty rule', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const policy = (await (await api(cookie, '/api/policies', {
    method: 'POST',
    body: JSON.stringify({ name: 'Empty rule policy', checkType: 'software_installed', definition: { name: 'Nothing' } }),
  })).json());
  // A real group that happens to match no machine. Targeting a group id that does
  // not exist is rejected with 400, which is a different (also correct) behaviour.
  const emptyGroup = (await (await api(cookie, '/api/groups', {
    method: 'POST',
    body: JSON.stringify({
      name: 'No members group',
      criteria: { all: [{ field: 'hostname', op: 'contains', value: 'ZZZ-NOBODY' }] },
    }),
  })).json());
  const rule = (await (await api(cookie, '/api/policy-rules', {
    method: 'POST',
    body: JSON.stringify({ policyId: policy.id, targetType: 'dynamic_group', targetId: emptyGroup.id, mode: 'audit' }),
  })).json());
  await evaluateAllPolicies();

  const report = await (await api(cookie, `/api/policy-rules/${rule.id}/report`)).json();
  assert.equal(report.summary.total, 0);
  assert.equal(report.summary.percent, 0, 'an empty rule must not report as 100% compliant');
});

test('editing a policy bumps its version', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const p = (await (await api(cookie, '/api/policies', {
    method: 'POST',
    body: JSON.stringify({ name: 'Versioned policy', checkType: 'software_installed', definition: { name: 'A' } }),
  })).json());
  const patched = await api(cookie, `/api/policies/${p.id}`, {
    method: 'PATCH', body: JSON.stringify({ definition: { name: 'B' } }),
  });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).version, p.version + 1);
});

// ---- deployment ---------------------------------------------------------

// The upload route validated the filename's characters but never its extension, so any
// name matching /[\w.\- ]/ was accepted -- including .bat, .vbs, .js and .hta -- and the
// agent then executes whatever it downloaded. docs/PLAN.md listed an allowlist that
// did not exist in the code. The extension is now checked at upload, before the bytes
// reach disk.
test('package upload refuses an executable extension outside the allowlist', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const put = (filename) =>
    fetch(`${base}/api/packages`, {
      method: 'POST',
      headers: { cookie, 'x-package-name': 'probe', 'x-package-filename': filename },
      body: Buffer.from('MZ-payload'),
    });

  // .cmd and .bat are here on purpose. agent/agent.mjs runs them through
  // `cmd.exe /c <file> <args>`, which re-parses the argument string as a command
  // line, so an x-package-silent-args value like "& calc" became command injection
  // on every machine the deployment reached.
  for (const bad of [
    'evil.bat', 'evil.cmd', 'evil.vbs', 'evil.js', 'evil.hta', 'evil.jar', 'evil', 'evil.exe.',
  ]) {
    const r = await put(bad);
    assert.equal(r.status, 400, `${bad} was accepted; the allowlist does not hold`);
    assert.match((await r.json()).error, /unsupported package type|invalid package filename/);
  }

  for (const good of ['ok.msi', 'ok.MSI', 'ok.exe', 'ok.zip', 'ok.ps1']) {
    // Distinct bytes per name: the upload is content-addressed, so two identical bodies
    // dedup to 200 and the case check would be measuring the wrong thing.
    const r = await fetch(`${base}/api/packages`, {
      method: 'POST',
      headers: { cookie, 'x-package-name': 'probe', 'x-package-filename': good },
      body: Buffer.from(`MZ-payload-${good}`),
    });
    // 201 new, 200 deduplicated. Both mean the allowlist let it through; 400 did not.
    assert.ok(r.status === 201 || r.status === 200, `${good} is allowlisted but got ${r.status}`);
  }
});

test('a script can be edited and deleted, and delete is refused once it has run', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const post = (b) => fetch(`${base}/api/scripts`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(b),
  });

  const made = await post({ name: 'editable', kind: 'powershell', content: 'Write-Output "before"', timeoutSeconds: 60 });
  assert.equal(made.status, 201);
  const id = (await made.json()).id;

  // PATCH updates only what it is given. Content is the one that matters here: a script
  // with a typo can be corrected in place instead of deleted and recreated, which is the
  // only path available once it has run.
  const up = await fetch(`${base}/api/scripts/${id}`, {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'edited', content: 'Write-Output "after"', timeoutSeconds: 120 }),
  });
  assert.equal(up.status, 200);
  const after = await up.json();
  assert.equal(after.name, 'edited');
  assert.equal(after.content, 'Write-Output "after"');
  assert.equal(after.timeout_s, 120);
  assert.equal(after.kind, 'powershell', 'a field left out of the patch must not be cleared');

  // Blank content and a bad kind are refused rather than silently emptying the script.
  const blank = await fetch(`${base}/api/scripts/${id}`, {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ content: '   ' }),
  });
  assert.equal(blank.status, 400);
  const badKind = await fetch(`${base}/api/scripts/${id}`, {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'python' }),
  });
  assert.equal(badKind.status, 400);
  // An empty patch is a no-op, not a silent success on nothing.
  const empty = await fetch(`${base}/api/scripts/${id}`, {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(empty.status, 400);
  const unchanged = await (await api(cookie, `/api/scripts/${id}`)).json();
  assert.equal(unchanged.script.content, 'Write-Output "after"', 'a refused patch must not have changed anything');
  assert.equal(unchanged.script.name, 'edited');

  // Before it has ever run, delete works -- this is the case the console's delete button
  // (public/app.js) covers.
  const gone = await fetch(`${base}/api/scripts/${id}`, { method: 'DELETE', headers: { cookie } });
  assert.equal(gone.status, 200);
  assert.equal((await api(cookie, `/api/scripts/${id}`)).status, 404);

  // Once it has run, script_runs is the record of what executed on the fleet. Deleting
  // the script would leave those rows pointing at something nobody can read.
  const { computerId } = await enroll('WS-SCRIPT-DEL');
  const two = await post({ name: 'has-runs', kind: 'cmd', content: 'echo hi' });
  const twoId = (await two.json()).id;
  const run = await fetch(`${base}/api/scripts/${twoId}/run`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(run.status < 400, true, `run -> ${run.status}`);

  const refused = await fetch(`${base}/api/scripts/${twoId}`, { method: 'DELETE', headers: { cookie } });
  assert.equal(refused.status, 409, 'a script with runs must refuse delete');
  assert.match((await refused.json()).error, /delete is refused/);
  assert.equal((await api(cookie, `/api/scripts/${twoId}`)).status, 200, 'the refused delete must have left it in place');
});

test('package upload is content-addressed and deduplicated', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const bytes = Buffer.from('MSI-CONTENT-'.repeat(100));
  const upload = async () =>
    fetch(`${base}/api/packages`, {
      method: 'POST',
      headers: { cookie, 'x-package-name': 'Test App', 'x-package-filename': 'testapp.msi' },
      body: bytes,
    });

  const first = await upload();
  assert.equal(first.status, 201);
  const pkg = await first.json();
  assert.match(pkg.sha256, /^[a-f0-9]{64}$/);

  const second = await upload();
  assert.equal(second.status, 200);
  assert.equal((await second.json()).deduplicated, true, 'an identical upload must dedup, not duplicate');

  // The stored file must be reachable at the digest-derived path, and reachable by the
  // credential the agent actually holds. This test used to fetch it with the admin
  // cookie, which is why the real client never worked: the route sat under /api/, where
  // server.js rejects any request with no *user* session, so every agent download
  // returned 401 and every install died before it ran. Fetching as the agent now.
  const { agentToken, computerId } = await enroll('WS-PKG-DL');
  const stranger = await agentFetch(agentToken, `/api/agent/packages/${pkg.id}/file`);
  assert.equal(
    stranger.status,
    403,
    'an enrolled agent with no deployment for this package must be refused; it used to return 200, '
      + 'which let any machine in the fleet download any package by guessing an id'
  );

  // The same agent succeeds once a deployment actually targets it — the scope check
  // tests authorization, not that the route is switched off.
  const dep = await api(cookie, '/api/deployments', {
    method: 'POST',
    body: JSON.stringify({ packageId: pkg.id, scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(dep.status, 201, `deploy -> ${dep.status} ${await dep.clone().text()}`);

  const dl = await agentFetch(agentToken, `/api/agent/packages/${pkg.id}/file`);
  assert.equal(dl.status, 200, `agent download -> ${dl.status} ${await dl.clone().text()}`);
  assert.equal(dl.headers.get('x-content-sha256'), pkg.sha256);
  assert.equal(Buffer.from(await dl.arrayBuffer()).length, bytes.length);

  // An operator session must not be able to use this path to pull arbitrary packages by
  // guessing an id -- the agent gate rejects a user cookie outright.
  const asUser = await api(cookie, `/api/agent/packages/${pkg.id}/file`);
  assert.equal(asUser.status, 401, 'a user session must not satisfy the agent download gate');
});

test('deployment expands scope, creates targets and enqueues jobs', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const pkg = (await (await api(cookie, '/api/packages', {
    method: 'POST',
    headers: { cookie, 'x-package-name': 'Agent', 'x-package-filename': 'agent.msi' },
    body: Buffer.from('different-bytes-entirely'),
  })).json());

  const { agentToken, computerId } = await enroll('WS-DEPLOY-1', { os: 'Windows 11' });
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-DEPLOY-1', os: 'Windows 11' }),
  });

  const dep = await api(cookie, '/api/deployments', {
    method: 'POST',
    body: JSON.stringify({ packageId: pkg.id, scopeType: 'computer', scopeId: computerId, silent: true }),
  });
  assert.equal(dep.status, 201);
  const { targetCount } = await dep.json();
  assert.equal(targetCount, 1);

  const targets = await db.all(
    'SELECT * FROM deployment_targets WHERE deployment_id = (SELECT id FROM deployments ORDER BY id DESC LIMIT 1)'
  );
  assert.equal(targets[0].status, 'pending');

  const jobs = await db.all('SELECT * FROM job_queue WHERE computer_id = $1 AND kind = $2', [computerId, 'install']);
  assert.equal(jobs.length, 1, 'a job must be queued for the target machine');
  const payload = JSON.parse(jobs[0].payload);
  assert.equal(payload.sha256, pkg.sha256, 'the job must carry the digest the agent verifies');
});

test('deploying to an empty scope is refused rather than silently no-op', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const pkg = (await (await api(cookie, '/api/packages', {
    method: 'POST',
    headers: { cookie, 'x-package-name': 'Nothing', 'x-package-filename': 'nothing.msi' },
    body: Buffer.from('nothing-to-see'),
  })).json());
  const r = await api(cookie, '/api/deployments', {
    method: 'POST',
    body: JSON.stringify({ packageId: pkg.id, scopeType: 'dynamic_group', scopeId: 999999 }),
  });
  assert.equal(r.status, 400);
});

// ---- patching -----------------------------------------------------------

// Approval used to be settable only on create, so a patch added to the catalog for
// review could never be approved afterwards. The deploy gate reads `approved`, and the
// only other way past it was overrideApproved -- a per-deploy escape hatch, not approval.
// "Add to catalog, review, then approve" is the entire workflow of a patch module.
test('a patch can be approved and withdrawn after it is added', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const kb = `KB7${Date.now() % 1000000}`;
  const created = await api(cookie, '/api/patches', {
    method: 'POST', body: JSON.stringify({ kb, severity: 'medium', approved: false }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const row = await created.json();
  const id = row.id;
  assert.equal(row.approved, 0, 'created unapproved');

  const approve = await api(cookie, `/api/patches/${id}`, {
    method: 'PATCH', body: JSON.stringify({ approved: true }),
  });
  assert.equal(approve.status, 200, await approve.clone().text());
  const afterApprove = await db.get('SELECT approved FROM patches WHERE id = $1', [id]);
  assert.equal(Number(afterApprove.approved), 1, 'the row must actually flip');

  // And it is now deployable without the override escape hatch.
  const { computerId } = await enroll('WS-APPROVE-1');
  const dep = await api(cookie, `/api/patches/${id}/deploy`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(dep.status, 201, await dep.clone().text());

  const withdraw = await api(cookie, `/api/patches/${id}`, {
    method: 'PATCH', body: JSON.stringify({ approved: false }),
  });
  assert.equal(withdraw.status, 200);
  const blocked = await api(cookie, `/api/patches/${id}/deploy`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(blocked.status, 409, 'withdrawing approval must re-gate the deploy');

  // A missing field is a client bug, not a silent no-op.
  const noop = await api(cookie, `/api/patches/${id}`, { method: 'PATCH', body: JSON.stringify({}) });
  assert.equal(noop.status, 400);

  // Admin-only.
  const opCookie = await login('operator1', 'operatorpass1x');
  const denied = await api(opCookie, `/api/patches/${id}`, {
    method: 'PATCH', body: JSON.stringify({ approved: true }),
  });
  assert.equal(denied.status, 403, 'an operator must not approve patches');
});

// DELETE /api/patches was declared admin-only in ROLE_RULES from the first pass and
// never implemented -- the same defect as the missing script routes, but with no
// console button behind it so nothing ever reached for it. Both 409 guards exist to
// keep a delete from destroying the record of what the fleet actually received:
// patch_targets cascades on delete, and an approval already in the audit trail must
// not be retractable by deleting the row.
test('a catalogued patch can be deleted, but not once approved or installed', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const kb = `KB8${Date.now() % 1000000}`;
  const created = await api(cookie, '/api/patches', {
    method: 'POST', body: JSON.stringify({ kb, severity: 'low', approved: false }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const { id } = await created.json();

  // Approved: refused, because deleting the row would silently retract an approval
  // that is already in the audit trail.
  await api(cookie, `/api/patches/${id}`, { method: 'PATCH', body: JSON.stringify({ approved: true }) });
  const blockedApproved = await api(cookie, `/api/patches/${id}`, { method: 'DELETE' });
  assert.equal(blockedApproved.status, 409, 'an approved patch must not be deletable');
  assert.ok(await db.get('SELECT id FROM patches WHERE id = $1', [id]), 'the refused delete must not have removed the row');

  // Withdrawn but previously deployed and installed on a machine: still refused,
  // because the patch_targets rows are the only record of what that machine received.
  const { computerId } = await enroll('WS-PATCHDEL-1');
  await api(cookie, `/api/patches/${id}/deploy`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  await db.run(`UPDATE patch_targets SET status = 'installed' WHERE patch_id = $1 AND computer_id = $2`,
    [id, computerId]);
  await api(cookie, `/api/patches/${id}`, { method: 'PATCH', body: JSON.stringify({ approved: false }) });

  const blockedInstalled = await api(cookie, `/api/patches/${id}`, { method: 'DELETE' });
  assert.equal(blockedInstalled.status, 409, 'an installed patch must not be deletable');
  assert.ok(await db.get('SELECT id FROM patches WHERE id = $1', [id]), 'the refused delete must not have removed the row');

  // Neither guard fires for a fresh unapproved entry with no installs: this is the
  // case the route exists for, so it has to actually delete rather than 409 forever.
  const spare = await (await api(cookie, '/api/patches', {
    method: 'POST', body: JSON.stringify({ kb: `${kb}X`, severity: 'low', approved: false }),
  })).json();
  const deleted = await api(cookie, `/api/patches/${spare.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.equal(await db.get('SELECT id FROM patches WHERE id = $1', [spare.id]), null,
    'the row must actually be gone');

  // Missing patch is 404, not 409 -- a wrong id must not read as "blocked".
  const gone = await api(cookie, `/api/patches/${spare.id}`, { method: 'DELETE' });
  assert.equal(gone.status, 404);

  // Admin-only, matching the declared rule.
  const opCookie = await login('operator1', 'operatorpass1x');
  const fresh = await (await api(cookie, '/api/patches', {
    method: 'POST', body: JSON.stringify({ kb: `${kb}Y`, severity: 'low', approved: false }),
  })).json();
  const denied = await api(opCookie, `/api/patches/${fresh.id}`, { method: 'DELETE' });
  assert.equal(denied.status, 403, 'an operator must not delete patches');
});

test('unapproved patch cannot be deployed, approved can', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const patch = (await (await api(cookie, '/api/patches', {
    method: 'POST',
    body: JSON.stringify({ kb: 'KB5031352', title: 'Test patch', severity: 'high', approved: 0 }),
  })).json());

  const { agentToken, computerId } = await enroll('WS-PATCH-1', { os: 'Windows 11' });
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-PATCH-1', os: 'Windows 11' }),
  });

  const blocked = await api(cookie, `/api/patches/${patch.id}/deploy`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(blocked.status, 409, 'unapproved patches must be gated');

  const override = await api(cookie, `/api/patches/${patch.id}/deploy`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId, overrideApproved: true }),
  });
  assert.equal(override.status, 201);

  const jobs = await db.all('SELECT * FROM job_queue WHERE computer_id = $1 AND kind = $2', [computerId, 'patch']);
  assert.equal(jobs.length, 1);
});

// ---- scripting ----------------------------------------------------------

test('operator cannot run a script even though they can create one', async () => {
  const opCookie = await login('operator1', 'operatorpass1x');
  const script = await api(opCookie, '/api/scripts', {
    method: 'POST',
    body: JSON.stringify({ name: 'Harmless', kind: 'powershell', content: 'Write-Output 1' }),
  });
  assert.equal(script.status, 201, 'operators may author scripts');
  const scriptId = (await script.json()).id;

  const { computerId } = await enroll('WS-SCRIPT-1');
  const run = await api(opCookie, `/api/scripts/${scriptId}/run`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(run.status, 403, 'execution must require admin');
});

test('admin script run creates a run row and a job, and results flow back', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const script = (await (await api(cookie, '/api/scripts', {
    method: 'POST',
    body: JSON.stringify({ name: 'Inventory check', kind: 'powershell', content: 'Get-ComputerInfo' }),
  })).json());
  const { agentToken, computerId } = await enroll('WS-SCRIPT-2');
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-SCRIPT-2', os: 'Windows 11' }),
  });

  const run = await api(cookie, `/api/scripts/${script.id}/run`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(run.status, 201);
  const { runIds } = await run.json();

  // the agent polls, claims, and reports success
  const polled = await (await agentFetch(agentToken, '/api/agent/jobs?state=pending')).json();
  const job = polled.items.find((j) => j.kind === 'script');
  assert.ok(job, 'script job should be delivered to the machine');
  const payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
  assert.equal(payload.runId, runIds[0], 'the job must reference the operator-visible run id');

  await agentFetch(agentToken, `/api/agent/jobs/${job.id}/state`, {
    method: 'POST',
    body: JSON.stringify({ state: 'done', result: { stdout: 'ComputerInfo OK', exitCode: 0 } }),
  });

  const settled = await db.get('SELECT * FROM script_runs WHERE id = $1', [runIds[0]]);
  assert.equal(settled.status, 'success');
  assert.equal(settled.stdout, 'ComputerInfo OK');
  assert.equal(settled.exit_code, 0);
});

// max_attempts was written on every INSERT and never read, so a job that failed
// because the machine was asleep was never offered again. The rollout target then sat
// at 'pending' forever and no job_failed alert fired, because that rule only counts
// rows that reached the retry limit.
test('a failed job is requeued until attempts are exhausted', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const { agentToken } = await enroll('WS-RETRY-1');
  // insertReturning: a bare INSERT...SELECT has no RETURNING clause for postgres to
  // resolve, so db.run cannot know which row is new — sqlite's lastInsertRowid did.
  const inserted = await db.run(
    insertReturning(
      `INSERT INTO job_queue (computer_id, kind, payload, state, attempts, max_attempts, created_at, run_after)
       SELECT id, 'reboot', '{}', 'running', 1, 3, $1, $1 FROM computers WHERE hostname = $2 RETURNING id`
    ),
    [nowIso(), 'WS-RETRY-1']
  );
  const jobId = inserted.lastID;
  assert.ok(jobId, 'the retry fixture job must be inserted');

  // attempts=1 of 3 -> must go back to pending, not straight to failed
  const first = await (await agentFetch(agentToken, `/api/agent/jobs/${jobId}/state`, {
    method: 'POST', body: JSON.stringify({ state: 'failed', result: { error: 'machine asleep' } }),
  })).json();
  assert.equal(first.requeued, true, 'attempt 1 of 3 must be retried');
  let row = await db.get('SELECT * FROM job_queue WHERE id = $1', [jobId]);
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'machine asleep', 'the reason must survive the retry');
  const backoff = (new Date(row.run_after).getTime() - Date.now()) / 60000;
  assert.ok(backoff > 0, 'a retried job must not be immediately due again');

  // Burn the remaining attempts. 2 -> requeued, 3 -> terminal.
  await db.run('UPDATE job_queue SET attempts = 2, state = $1 WHERE id = $2', ['running', jobId]);
  const second = await (await agentFetch(agentToken, `/api/agent/jobs/${jobId}/state`, {
    method: 'POST', body: JSON.stringify({ state: 'failed', result: { error: 'still asleep' } }),
  })).json();
  assert.equal(second.requeued, true, 'attempt 2 of 3 must be retried');

  await db.run('UPDATE job_queue SET attempts = 3, state = $1 WHERE id = $2', ['running', jobId]);
  const third = await (await agentFetch(agentToken, `/api/agent/jobs/${jobId}/state`, {
    method: 'POST', body: JSON.stringify({ state: 'failed', result: { error: 'gone for good' } }),
  })).json();
  assert.equal(third.requeued, false, 'the final attempt must be terminal');
  row = await db.get('SELECT * FROM job_queue WHERE id = $1', [jobId]);
  assert.equal(row.state, 'failed');
  assert.ok(row.finished_at, 'a terminal job must record when it finished');

  // and now the job_failed alert rule has something to count
  const counts = await db.get(
    "SELECT COUNT(*) AS n FROM job_queue WHERE state = 'failed' AND attempts >= max_attempts"
  );
  assert.ok(Number(counts.n) >= 1, 'an exhausted job must be visible to the job_failed alert rule');
});

// Nothing in the codebase wrote deployment_targets or patch_targets outside the INSERT
// that created them, so a finished install left its row at 'pending' forever and every
// rollout looked incomplete in the console no matter what the agent reported.
test('a completed install settles its deployment target row', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const { agentToken, computerId } = await enroll('WS-DEPLOY-SETTLE-1');
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-DEPLOY-SETTLE-1' }),
  });

  const upload = await fetch(`${base}/api/packages`, {
    method: 'POST',
    headers: {
      cookie, 'content-type': 'application/octet-stream',
      'x-package-name': 'notepad-test', 'x-package-filename': 'setup.exe',
    },
    body: Buffer.from('MZ pretend this is an installer'),
  });
  assert.equal(upload.status, 201, await upload.clone().text());
  const pkg = await upload.json();

  const dep = await api(cookie, '/api/deployments', {
    method: 'POST',
    body: JSON.stringify({ packageId: pkg.id, scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(dep.status, 201, await dep.clone().text());
  const { id: deploymentId } = await dep.json();

  const targetBefore = await db.get(
    'SELECT * FROM deployment_targets WHERE deployment_id = $1 AND computer_id = $2',
    [deploymentId, computerId]
  );
  assert.equal(targetBefore.status, 'pending', 'a new target starts pending');

  const polled = await (await agentFetch(agentToken, '/api/agent/jobs?state=pending')).json();
  const job = polled.items.find((j) => j.kind === 'install');
  assert.ok(job, 'the install job must reach the agent');

  await agentFetch(agentToken, `/api/agent/jobs/${job.id}/state`, {
    method: 'POST',
    body: JSON.stringify({ state: 'done', result: { exitCode: 0, stdout: 'installed' } }),
  });

  const target = await db.get(
    'SELECT * FROM deployment_targets WHERE deployment_id = $1 AND computer_id = $2',
    [deploymentId, computerId]
  );
  assert.equal(target.status, 'success', 'a completed install must settle its target row');
  assert.equal(target.exit_code, 0);
  assert.ok(target.finished_at, 'a settled target must record when it finished');

  // and the deployment list must now agree
  const list = await (await api(cookie, '/api/deployments')).json();
  const row = list.items.find((d) => Number(d.id) === Number(deploymentId));
  assert.equal(row.success_count, 1, 'the rollout summary must reflect the settled target');
  assert.equal(row.pending_count, 0);
});

test('a completed patch settles its patch target row', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const { agentToken, computerId } = await enroll('WS-PATCH-SETTLE-1');
  await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-PATCH-SETTLE-1' }),
  });
  const patch = (await (await api(cookie, '/api/patches', {
    method: 'POST',
    body: JSON.stringify({ kb: 'KB5099999', severity: 'high', approved: true }),
  })).json());

  const dep = await api(cookie, `/api/patches/${patch.id}/deploy`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(dep.status, 201, await dep.clone().text());

  const polled = await (await agentFetch(agentToken, '/api/agent/jobs?state=pending')).json();
  const job = polled.items.find((j) => j.kind === 'patch');
  assert.ok(job, 'the patch job must reach the agent');

  await agentFetch(agentToken, `/api/agent/jobs/${job.id}/state`, {
    method: 'POST', body: JSON.stringify({ state: 'done', result: { exitCode: 0 } }),
  });

  const target = await db.get(
    'SELECT * FROM patch_targets WHERE patch_id = $1 AND computer_id = $2',
    [patch.id, computerId]
  );
  assert.equal(target.status, 'installed', 'a completed patch must settle its target row');
  assert.ok(target.applied_at, 'an installed patch must record when it was applied');

  const list = await (await api(cookie, '/api/patches')).json();
  const row = list.items.find((p) => Number(p.id) === Number(patch.id));
  assert.equal(row.installed_count, 1, 'the patch catalog must reflect the settled target');
});

// Regression: a 'done' report with no result object was accepted and answered 200
// {"ok":true}. settleScriptRun and settleTargetRow both derive `success` from the
// state alone and take stdout/stderr/exit_code from result, so the run was recorded
// as succeeded with null output, a null exit code, and no alert -- a green row that
// an operator had no reason to distrust. A missing result is a broken agent, and the
// only honest answer is to refuse it and leave the job visibly unfinished.
test('a done report with no result is refused, not recorded as a success', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const { agentToken, computerId } = await enroll('WS-NORESULT-1');
  const script = await (await api(cookie, '/api/scripts', {
    method: 'POST',
    body: JSON.stringify({ name: 'noresult-probe', kind: 'powershell', content: 'Write-Output ok' }),
  })).json();
  // Scoped to this machine, not 'all': the shared test database holds computers from
  // other tests, and 'all' would create a run per machine, so runIds[0] would belong to
  // a machine that never reports and the assertions would pass or fail for the wrong
  // reason.
  const run = await api(cookie, `/api/scripts/${script.id}/run`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computerId }),
  });
  assert.equal(run.status, 201, await run.clone().text());
  const { runIds } = await run.json();

  const polled = await (await agentFetch(agentToken, '/api/agent/jobs?state=pending')).json();
  const job = polled.items.find((j) => j.kind === 'script');
  assert.ok(job, 'the script job must reach the agent');

  // The three shapes a buggy agent can plausibly send. All must be refused.
  for (const body of [{}, { result: null }, { result: 'done' }]) {
    const r = await agentFetch(agentToken, `/api/agent/jobs/${job.id}/state`, {
      method: 'POST', body: JSON.stringify({ state: 'done', ...body }),
    });
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${await r.clone().text()}`);
    assert.match((await r.json()).error, /result/);
  }

  const settled = await db.get('SELECT * FROM script_runs WHERE id = $1', [runIds[0]]);
  assert.notEqual(settled.status, 'success', 'a refused report must not be recorded as a success');
  assert.equal(settled.exit_code, null);

  // And the correct shape still works, so the guard is not simply rejecting everything.
  const ok = await agentFetch(agentToken, `/api/agent/jobs/${job.id}/state`, {
    method: 'POST',
    body: JSON.stringify({ state: 'done', result: { stdout: 'ok', stderr: '', exitCode: 0 } }),
  });
  assert.equal(ok.status, 200, await ok.clone().text());
  const good = await db.get('SELECT * FROM script_runs WHERE id = $1', [runIds[0]]);
  assert.equal(good.status, 'success');
  assert.equal(good.stdout, 'ok');
  assert.equal(good.exit_code, 0);
});

test('policy evaluation is available on demand, not only on the timer', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const created = await api(cookie, '/api/policies', {
    method: 'POST',
    body: JSON.stringify({ name: `ondemand-${Date.now()}`, checkType: 'disk_space', definition: { minimumFreeGb: 1 } }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const policy = await created.json();

  const bound = await api(cookie, '/api/policy-rules', {
    method: 'POST',
    body: JSON.stringify({ policyId: policy.id, targetType: 'all', mode: 'audit' }),
  });
  assert.equal(bound.status, 201, await bound.clone().text());
  const rule = await bound.json();

  const run = await api(cookie, `/api/policies/${policy.id}/evaluate`, {
    method: 'POST', body: JSON.stringify({}),
  });
  assert.equal(run.status, 200, await run.clone().text());
  const out = await run.json();
  assert.equal(typeof out.evaluated, 'number');

  const report = await (await api(cookie, `/api/policy-rules/${rule.id}/report?limit=500`)).json();
  assert.ok(report.total >= 1, 'an on-demand evaluate must produce evaluation rows immediately');
});

// Every other test in this file hand-builds its own enroll body, which means the
// agent's real request shape is never exercised. The agent shipped without the
// enrollmentToken field for its entire life and every test still passed. This one
// mirrors the agent's body field-for-field, so that contract break cannot return.
test("the agent's enroll request shape matches what the route reads", async () => {
  const cookie = await login('admin', ADMIN_PW);
  const token = (await (await api(cookie, '/api/enrollment-tokens', {
    method: 'POST', body: JSON.stringify({ label: 'agent-shape' }),
  })).json()).token;

  // Read the real agent source rather than trusting a hand-copy: if the agent's
  // payload drifts, this assertion follows it instead of going stale.
  const src = readFileSync(new URL('../agent/agent.mjs', import.meta.url), 'utf8');
  const enrollFn = src.slice(src.indexOf('async function enroll('), src.indexOf('async function heartbeat('));
  assert.ok(enrollFn.length > 0, 'the agent must define an enroll function');

  // Extract the keys the agent actually sends on enroll.
  const keys = [...enrollFn.matchAll(/^\s{6}(\w+):/gm)].map((m) => m[1]);
  assert.ok(keys.includes('hostname'), 'the agent must send hostname');
  assert.ok(keys.includes('enrollmentToken'),
    `the agent must send enrollmentToken; it sends: ${keys.join(', ')}`);

  const r = await fetch(`${base}/api/agent/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    // The exact spread the agent builds: sys is a flat object of system facts.
    body: JSON.stringify({
      hostname: 'WS-AGENT-SHAPE', enrollmentToken: token, agentVersion: '0.2.0',
      fqdn: 'WS-AGENT-SHAPE', os: 'Windows 11 Pro', osVersion: '10.0.22631',
      ramMb: 16384, diskGb: 200, cpu: 'Test CPU',
    }),
  });
  assert.equal(r.status, 201, `the agent's enroll body was rejected: ${await r.clone().text()}`);
  const body = await r.json();
  assert.ok(body.agentToken, 'enroll must return a per-machine credential');

  // The agent decides what to gather from `cadence.collect`. Returning DEFAULT_CADENCE
  // (which has no `collect` key) made a freshly enrolled machine's first heartbeat
  // carry no hardware and no software, leaving it empty until the next cycle. The
  // response looked perfectly well-formed, so nothing noticed.
  assert.ok(body.cadence?.collect,
    `enroll must tell the agent what to collect; cadence=${JSON.stringify(body.cadence)}`);
  assert.equal(body.cadence.collect.inventory, true, 'a new machine has no inventory yet');
  assert.equal(body.cadence.collect.software, true, 'a new machine has no software yet');
});

// ---- alerts -------------------------------------------------------------

test('offline alert fires once, then deduplicates', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const rule = (await (await api(cookie, '/api/alert-rules', {
    method: 'POST',
    body: JSON.stringify({ name: 'Machines offline', kind: 'offline', severity: 'critical', config: { offlineAfterMinutes: 30 }, repeatHours: 24 }),
  })).json());

  const { computerId } = await enroll('WS-OFFLINE-1');
  // backdate the last check-in so the machine looks stale
  const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  await db.run('UPDATE computers SET last_seen = $1 WHERE id = $2', [stale, computerId]);

  const first = await evaluateAlerts();
  assert.ok(first.fired >= 1, 'a stale machine should raise an alert');

  const second = await evaluateAlerts();
  assert.equal(second.fired, 0, 'the same condition must not re-alert inside the repeat window');

  const rows = await db.all('SELECT * FROM alerts WHERE dedupe_key LIKE $1', [`%${computerId}`]);
  assert.equal(rows.length, 1, `expected exactly one alert, got ${rows.length}`);

  // acknowledging re-arms the rule: the condition is still active, so the next
  // evaluation must be free to raise it again
  await api(cookie, `/api/alerts/${rows[0].id}/ack`, { method: 'POST' });
  const third = await evaluateAlerts();
  assert.ok(third.fired >= 1, 'acknowledging should allow the alert to fire again');

  // and recovery must clear it, so a later outage is not silenced forever
  await db.run('UPDATE computers SET last_seen = $1 WHERE id = $2', [nowIso(), computerId]);
  const afterRecovery = await evaluateAlerts();
  assert.ok(afterRecovery.resolved >= 1, 'recovery should resolve the open alert');
  const open = await db.get('SELECT COUNT(*) AS n FROM alerts WHERE computer_id = $1 AND acked = 0', [computerId]);
  assert.equal(Number(open.n), 0, 'no alert should stay open for a recovered machine');
  void rule;
});

// Same shape of bug as the enrollment token, and the same reason a sequential test
// cannot see it: check-the-duplicate and insert-the-alert were separate statements.
// SQLite's global write lock made them atomic by accident. On Postgres an evaluation
// pass over a fleet can reach the same machine's dedupe key twice concurrently, and
// alerts.dedupe_key is a plain index, not a unique constraint, so nothing stops it.
test('concurrent alert evaluation raises one alert, not two', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const rule = await api(cookie, '/api/alert-rules', {
    method: 'POST',
    body: JSON.stringify({ name: 'Race offline', kind: 'offline', severity: 'critical', config: { offlineAfterMinutes: 30 }, repeatHours: 24 }),
  }).then((r) => r.json());

  const { computerId } = await enroll('WS-ALERT-RACE');
  const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  await db.run('UPDATE computers SET last_seen = $1 WHERE id = $2', [stale, computerId]);

  // Eight overlapping passes over the same fleet state.
  await Promise.all(Array.from({ length: 8 }, () => evaluateAlerts()));

  // Scoped to THIS rule. Matching on the machine id alone would also count alerts from
  // other rules of other kinds, which are separate alerts and legitimately coexist now
  // that dedupe is per-rule -- the old query read those as duplicates.
  const rows = await db.all(
    'SELECT id FROM alerts WHERE rule_id = $1 AND computer_id = $2 AND acked = 0',
    [rule.id, computerId]
  );
  assert.equal(rows.length, 1,
    `${rows.length} open alerts for one machine from 8 concurrent evaluations; dedupe is not atomic`);
});

// fireAlert is called from eight places and every caller reads .deduplicated, so the
// re-read path must return a usable id rather than null.
test('fireAlert reports the winning row to the loser of a race', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const rule = (await (await api(cookie, '/api/alert-rules', {
    method: 'POST',
    body: JSON.stringify({ name: 'Fire directly', kind: 'disk_low', severity: 'warning', config: { minimumFreeGb: 1 }, repeatHours: 24 }),
  })).json());
  const { computerId } = await enroll('WS-FIRE-RACE');

  const key = `fire-race-${Date.now()}`;
  const args = { ruleId: rule.id, kind: 'disk_low', severity: 'warning', message: 'race', computerId, dedupeKey: key };
  const results = await Promise.all(Array.from({ length: 8 }, () => fireAlert(args)));

  const fired = results.filter((r) => r.deduplicated === false);
  assert.equal(fired.length, 1, `${fired.length} callers believed they raised the alert`);
  for (const r of results) {
    assert.ok(r.id !== null && r.id !== undefined,
      `every caller needs the alert id to report a dedupe; got ${JSON.stringify(r)}`);
  }
  const rows = await db.all('SELECT id FROM alerts WHERE dedupe_key = $1', [key]);
  assert.equal(rows.length, 1, `expected one row for the shared dedupe key, got ${rows.length}`);
  assert.equal(Number(fired[0].id), Number(rows[0].id), 'the winner must be the row that was written');
});

// Live-pass defect. defaultDedupeKey() returns `disk_low:{computer_id}` for EVERY
// disk_low rule, and the dedupe lookup matched on that key alone, so two disk rules
// on the same machine suppressed each other: whichever fired first won, and while its
// alert stayed unacked the other could never fire. Observed on a real machine -- a
// 10GB rule fired at 03:40, and a second rule at 999999999GB was then permanently
// unable to alert on it. The STRICTER rule was the one made unreachable, which is the
// worst direction for this bug to fail in.
//
// Dedupe exists to stop one rule repeating itself on a timer, not to let rules
// censor each other. This asserts two same-kind rules both alert.
test('two rules of the same kind can both alert on one machine', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const stamp = Date.now();
  // Disable every pre-existing disk_low rule first. evaluateAlerts() runs ALL enabled
  // rules, and earlier tests leave theirs behind -- an enabled `minimumFreeGb: 1` rule
  // from the fireAlert race test would otherwise fire on this machine first and, before
  // the fix, suppress both of mine. The assertion must be about the two rules under
  // test, not about whatever else the fixture database happens to contain.
  await db.run("UPDATE alert_rules SET enabled = 0 WHERE kind = 'disk_low'");
  const mk = (name, minimumFreeGb) => api(cookie, '/api/alert-rules', {
    method: 'POST',
    body: JSON.stringify({ name: `${name}-${stamp}`, kind: 'disk_low', severity: 'warning', config: { minimumFreeGb }, repeatHours: 24 }),
  }).then((r) => r.json());

  // Both thresholds must be ABOVE the machine's disk_gb, because the evaluator
  // selects `disk_gb < threshold`. A "lax" rule of 1GB matches nothing at all, which
  // is a second way for this test to pass for the wrong reason.
  const lax = await mk('Cross rule lax', 50);
  const strict = await mk('Cross rule strict', 999999999);
  assert.ok(lax?.id && strict?.id, 'both rules must be created');

  const { computerId } = await enroll('WS-CROSS-RULE');
  await db.run('UPDATE computers SET disk_gb = $1 WHERE id = $2', [10, computerId]);

  await evaluateAlerts();
  const ruleIds = new Set((await db.all(
    'SELECT rule_id FROM alerts WHERE computer_id = $1 AND acked = 0', [computerId]
  )).map((r) => Number(r.rule_id)));

  assert.ok(ruleIds.has(Number(lax.id)),
    `the lax rule did not alert; rules that fired: ${[...ruleIds].join(',')}`);
  assert.ok(ruleIds.has(Number(strict.id)),
    'the strict rule was suppressed by the lax rule\'s open alert -- dedupe is not scoped by rule');

  await db.run("UPDATE alert_rules SET enabled = 1 WHERE kind = 'disk_low'");
});

// And the property that must NOT change: one rule still raises exactly one alert for
// one condition, however many times it is evaluated. Scoping dedupe by rule_id must
// not weaken dedupe against a single rule repeating itself.
test('one rule still raises only one alert for a repeating condition', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const rule = await api(cookie, '/api/alert-rules', {
    method: 'POST',
    body: JSON.stringify({ name: `Self dedupe-${Date.now()}`, kind: 'disk_low', severity: 'warning', config: { minimumFreeGb: 999999999 }, repeatHours: 24 }),
  }).then((r) => r.json());

  const { computerId } = await enroll('WS-SELF-DEDUPE');
  await db.run('UPDATE computers SET disk_gb = $1 WHERE id = $2', [10, computerId]);

  for (let i = 0; i < 3; i++) await evaluateAlerts();
  const rows = await db.all(
    'SELECT id FROM alerts WHERE rule_id = $1 AND computer_id = $2', [rule.id, computerId]
  );
  assert.equal(rows.length, 1, `one rule raised ${rows.length} alerts for one machine across 3 passes`);
});

// The two halves of package install live in different processes: the server decides
// what may be uploaded, the agent decides what can actually be run. They can drift,
// and when they do the failure is invisible until a machine tries to install -- the
// upload succeeds, the console shows a deployment, and nothing happens on the endpoint.
// This asserts the agent's runner table covers the server's allowlist.
test('every uploadable package type has an installer on the agent', async () => {
  const deploySrc = readFileSync(new URL('../src/routes/deploy.js', import.meta.url), 'utf8');
  const agentSrc = readFileSync(new URL('../agent/agent.mjs', import.meta.url), 'utf8');

  const allow = deploySrc.match(/ALLOWED_PACKAGE_EXT\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(allow, 'ALLOWED_PACKAGE_EXT not found in src/routes/deploy.js');
  const allowed = [...allow[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  // Read the agent's installer keys rather than trusting the boot self-check alone.
  const table = agentSrc.match(/const INSTALLERS = \{([\s\S]*?)\n\};/);
  assert.ok(table, 'INSTALLERS table not found in agent/agent.mjs');
  const covered = new Set([...table[1].matchAll(/^\s*'([^']+)':/gm)].map((m) => m[1]));
  // .exe is deliberately absent from the table: it needs no installer and is launched
  // directly, so it is the one type that has no entry by design.
  covered.add('.exe');

  const missing = allowed.filter((e) => !covered.has(e));
  assert.deepEqual(missing, [],
    `these types can be uploaded but cannot be run by the agent: ${missing.join(' ')}`);
});

// ---- path traversal & limits --------------------------------------------

test('path traversal is blocked', async () => {
  const { connect } = await import('node:net');
  for (const p of ['/../package.json', '/../../src/db.js', '/..%2fpackage.json', '/public/../package.json']) {
    const status = await new Promise((ok, fail) => {
      const sock = connect(srv.address().port, '127.0.0.1', () => {
        sock.write(`GET ${p} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
      });
      let buf = '';
      sock.on('data', (c) => (buf += c));
      sock.on('end', () => ok(Number(buf.split(' ')[1])));
      sock.on('error', fail);
    });
    assert.notEqual(status, 200, `traversal succeeded for ${p}`);
  }
});

test('static index is served', async () => {
  const r = await fetch(`${base}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
});

test('oversized request body is rejected', async () => {
  const { agentToken } = await enroll('WS-BIG');
  const big = 'x'.repeat(9 * 1024 * 1024);
  const r = await agentFetch(agentToken, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ hostname: 'WS-BIG', junk: big }),
  });
  assert.ok([400, 413].includes(r.status), `expected body-limit rejection, got ${r.status}`);
  await r.arrayBuffer().catch(() => {});
});

// ---- remote control -----------------------------------------------------

// Regression: a view session is what the end user was told when they were asked to
// accept — somebody is watching. It records mode='view' at creation, but the input
// route never re-checked it, so the only thing standing between a watcher and the
// keyboard was a disabled button in the browser. The client is not a trust boundary.
test('a view session accepts no input; only a control session does', async () => {
  const { agentToken, computerId } = await enroll('WS-REMOTE');

  const mk = async (mode) => {
    const cookie = await login('admin', ADMIN_PW);
    const r = await api(cookie, '/api/remote-sessions', {
      method: 'POST', body: JSON.stringify({ computerId, mode }),
    });
    assert.equal(r.status, 201);
    const { id, sessionToken } = await r.json();
    assert.match(sessionToken, /^[a-f0-9]{64}$/, 'the session must carry a token for the machine to answer with');
    // The agent has to accept before the session is live; that hop is the machine's
    // own decision, so a test may not skip it and call the session active. It must
    // also present the token: /state compares it, so an agent guessing an id by
    // increment cannot mark somebody else's session active.
    const acc = await agentFetch(agentToken, `/api/agent/remote-sessions/${id}/state`, {
      method: 'POST',
      headers: { 'x-session-token': sessionToken },
      body: JSON.stringify({ state: 'active' }),
    });
    assert.equal(acc.status, 200, `agent could not activate session ${id}`);
    return { id, cookie, sessionToken };
  };

  const view = await mk('view');
  const refused = await api(view.cookie, `/api/remote-sessions/${view.id}/input`, {
    method: 'POST', body: JSON.stringify({ kind: 'key', data: { text: 'x' } }),
  });
  assert.equal(refused.status, 403, 'a view session accepted operator input');
  assert.match((await refused.json()).error, /view-only/);

  const control = await mk('control');
  const accepted = await api(control.cookie, `/api/remote-sessions/${control.id}/input`, {
    method: 'POST', body: JSON.stringify({ kind: 'key', data: { text: 'x' } }),
  });
  assert.equal(accepted.status, 202, 'a control session refused operator input');

  // The refusal must be a server decision, not an empty queue: a 202 here would mean
  // the guard was passed and the write happened anyway.
  const queued = await agentFetch(agentToken, `/api/agent/remote-sessions/${control.id}/relay`, {
    headers: { 'x-session-token': control.sessionToken },
  });
  const { pending } = await queued.json();
  assert.equal(pending.length, 1, 'expected exactly the control session input in the queue');
  assert.equal(pending[0].data.text, 'x');
});

// Attended consent. A control session is created with consent='attended', which means
// the person at the machine is supposed to be asked. Nothing recorded the answer:
// the state column only ever held requested/denied/active/ended, so input was
// accepted the moment the session went active and the end user had no say. These
// assertions test the REFUSAL, because agent capture does not exist yet — there is no
// end-to-end success path to test against.
test('an attended session carries no input until the machine consents', async () => {
  const { agentToken, computerId } = await enroll('WS-CONSENT');
  const cookie = await login('admin', ADMIN_PW);

  const made = await api(cookie, '/api/remote-sessions', {
    method: 'POST', body: JSON.stringify({ computerId, mode: 'control' }),
  });
  assert.equal(made.status, 201);
  const { id, sessionToken } = await made.json();

  // A machine whose agent presents the wrong token may not activate the session at
  // all. Without the comparison any enrolled agent on any machine could.
  const wrong = await agentFetch(agentToken, `/api/agent/remote-sessions/${id}/state`, {
    method: 'POST',
    headers: { 'x-session-token': 'f'.repeat(64) },
    body: JSON.stringify({ state: 'active' }),
  });
  assert.equal(wrong.status, 403, 'a session was activated with a token that was never issued');

  // Consent cannot be claimed without the token either: same route, valid agent,
  // forged consent marker.
  const forged = await agentFetch(agentToken, `/api/agent/remote-sessions/${id}/state`, {
    method: 'POST', body: JSON.stringify({ state: 'active', consented: true }),
  });
  assert.equal(forged.status, 403, 'a session was activated without presenting its token');

  // Now the real machine answers, with the token it was given.
  const accept = await agentFetch(agentToken, `/api/agent/remote-sessions/${id}/state`, {
    method: 'POST',
    headers: { 'x-session-token': sessionToken },
    body: JSON.stringify({ state: 'active' }),
  });
  assert.equal(accept.status, 200, `machine could not consent -> ${accept.status}`);

  const input = await api(cookie, `/api/remote-sessions/${id}/input`, {
    method: 'POST', body: JSON.stringify({ kind: 'key', data: { text: 'x' } }),
  });
  assert.equal(input.status, 202, 'a consented control session refused input');

  // The relay leg is gated on the same token.
  const noToken = await agentFetch(agentToken, `/api/agent/remote-sessions/${id}/relay`);
  assert.equal(noToken.status, 403, 'relay served input without the session token');
});

// The gate above tests the path where consent arrives. This tests the one where it
// does not, which is the case that mattered: an attended session reaching 'active'
// with nobody at the machine having agreed still carries no keystrokes. consented_at
// is cleared directly because no legitimate path can produce this state — which is
// the point: the handler must refuse it rather than assume it cannot happen.
test('an attended session that never consented carries no input', async () => {
  const { agentToken, computerId } = await enroll('WS-NOCONSENT');
  const cookie = await login('admin', ADMIN_PW);

  const made = await api(cookie, '/api/remote-sessions', {
    method: 'POST', body: JSON.stringify({ computerId, mode: 'control' }),
  });
  const { id, sessionToken } = await made.json();

  const accept = await agentFetch(agentToken, `/api/agent/remote-sessions/${id}/state`, {
    method: 'POST',
    headers: { 'x-session-token': sessionToken },
    body: JSON.stringify({ state: 'active' }),
  });
  assert.equal(accept.status, 200);

  await db.run('UPDATE remote_sessions SET consented_at = NULL WHERE id = $1', [id]);

  const input = await api(cookie, `/api/remote-sessions/${id}/input`, {
    method: 'POST', body: JSON.stringify({ kind: 'key', data: { text: 'secret' } }),
  });
  assert.equal(input.status, 403, 'an unattended, unconsented session accepted a keystroke');
  assert.match((await input.json()).error, /consent/);

  // And nothing reached the queue the agent polls.
  const queued = await agentFetch(agentToken, `/api/agent/remote-sessions/${id}/relay`, {
    headers: { 'x-session-token': sessionToken },
  });
  const { pending } = await queued.json();
  assert.equal(pending.length, 0, 'a refused keystroke still reached the agent queue');
});

// The other direction -- every rule declared in ROLE_RULES must have a route behind it --
// is asserted by scripts/audit-role-rules.mjs, which `npm test` now runs. It lived here too,
// with the coverage test re-implemented as r.pattern.startsWith(prefix): character-for-
// character the same expression, inheriting the same blind spot on :param rules, so the
// two copies disagreed about whether ['POST','/api/scripts/:id/run'] was implemented. The
// script is the single source now, and it calls the router's own exported matcher.

// A non-numeric :id reached the database and came back as a 500 carrying the driver's own
// words -- `{"error":"invalid input syntax for type integer: \"abc\""}`. Wrong status, and
// a small amount of schema detail handed to whoever sent the request.
test('a non-numeric :id is refused as 400 and never reaches the database', async () => {
  const cookie = await login('admin', ADMIN_PW);
  for (const bad of ['abc', 'undefined', '1; DROP TABLE users', '-1', '1.5']) {
    const r = await api(cookie, `/api/users/${encodeURIComponent(bad)}`, { method: 'DELETE' });
    const text = await r.text();
    assert.equal(r.status, 400, `${JSON.stringify(bad)} -> ${r.status} ${text}`);
    const body = JSON.parse(text);
    assert.match(body.error, /positive integer/);
    assert.doesNotMatch(body.error, /syntax|type integer/i,
      `driver text leaked to the client for ${JSON.stringify(bad)}: ${body.error}`);
  }

  // An EMPTY id is a different case and correctly so: /api/users/ matches no route at all, so
  // 404 is the truthful answer. Asserting 400 here would have forced a wrong status to make
  // the test tidy -- the guard only applies once a route has actually matched.
  const empty = await api(cookie, '/api/users/', { method: 'DELETE' });
  assert.equal(empty.status, 404, `expected 404 for an unmatched path, got ${empty.status}`);
  // and the row is genuinely untouched -- the DELETE never ran
  assert.equal((await (await api(cookie, '/api/users')).json()).length > 0, true);
});

// The general half: an unexpected 5xx must not publish its message. Handlers that mean a
// specific thing to say throw with an explicit status, and those still reach the client.
//
// Driven through a route that really throws rather than an injected one: buildHandler() is
// module-private, so there is no supported way to add a route to a running app, and a test
// that reaches past the public API to do it would be testing a shape the app does not have.
// A closed database section produces exactly the untagged-error path this asserts.
test('an unexpected server error answers "internal error", not its own message', async () => {
  const cookie = await login('admin', ADMIN_PW);

  // The typed half, on a real route: a handler's deliberate status must survive the new
  // masking. A 404 from a route that guards its own error keeps its own wording.
  const typed = await api(cookie, '/api/scripts/999999');
  assert.equal(typed.status, 404, `expected the handler's own 404, got ${typed.status}`);
  assert.match((await typed.json()).error, /not found/i);

  // The untyped half: break the database out from under a real query. db.all is stubbed
  // rather than the route, so the throw happens inside real handler code on the real path.
  // db.get is NOT usable here -- userFromToken runs it on every authenticated request, so
  // stubbing that would fail the session first and answer 401, testing nothing.
  const real = db.all;
  db.all = async () => { throw new Error('connection to server at 127.0.0.1 port 5432 failed'); };
  try {
    const r = await api(cookie, '/api/users');
    const text = await r.text();
    assert.equal(r.status, 500, `expected 500, got ${r.status} ${text}`);
    const body = JSON.parse(text);
    assert.equal(body.error, 'internal error', `an untyped error published its own message: ${body.error}`);
    assert.doesNotMatch(body.error, /127\.0\.0\.1|5432|connection/);
  } finally {
    db.all = real;
  }
});

// The compliance report mixed units in one object: `total` and `compliant` are machine-level,
// but `percent` divided an EVALUATION count by a MACHINE count. Nothing asserted the two
// blocks agreed, so "compliant=3, total=2" was representable. The invariant that catches it
// does not depend on any fixture: percent must be derivable from compliant/total in its own
// block, and the machine and evaluation views must not be the same number by accident.
test('the compliance report keeps machines and evaluations in separate units', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const c = await (await api(cookie, '/api/policies/compliance')).json();

  const expectPct = (num, den) => (den === 0 ? 0 : Math.round((num / den) * 1000) / 10);
  assert.equal(c.percent, expectPct(c.compliant, c.total),
    `percent ${c.percent} is not compliant/total over the machine counts (${c.compliant}/${c.total})`);
  assert.equal(c.machines.percent, c.percent, 'the machines block and the top-level percent disagree');
  assert.equal(c.machines.compliant, c.compliant);
  assert.equal(c.machines.total, c.total);

  // The two views are allowed to differ -- that is the point of separating them -- but each
  // must be internally consistent.
  assert.equal(c.evaluations.percent, expectPct(c.evaluations.compliant, c.evaluations.total),
    `evaluations.percent ${c.evaluations.percent} disagrees with ${c.evaluations.compliant}/${c.evaluations.total}`);
  assert.equal(c.evaluations.total, c.totalEvaluations);

  // The arithmetic the old shape got wrong: machine counts can never exceed machine total.
  assert.ok(c.compliant <= c.total, `compliant ${c.compliant} exceeds total ${c.total}`);
  assert.equal(c.compliant + c.noncompliant + c.no_answer, c.total,
    'compliant + noncompliant + no_answer must account for every machine');
});

// Retention has to distinguish "old and finished" from "old and still queued", and
// the only way to prove it does is to put both in the table and check which survived.
// A prune that keys on age alone would delete the pending job, and that job is the only
// record of work an operator asked for -- there is nothing left to retry it from.
test('retention deletes settled rows past their age and keeps queued work', async () => {
  const { pruneOldRows } = await import('../src/auth.js');
  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const probeComputer = (await db.get('SELECT id FROM computers ORDER BY id LIMIT 1')).id;

  // A fresh settled job, an old settled job, and a pending job whose created_at is old.
  // The pending one has finished_at NULL -- it has never run.
  await db.run(
    `INSERT INTO job_queue (computer_id, kind, payload, state, attempts, max_attempts, created_at, run_after, finished_at)
     VALUES ($4,'retain_probe','{}','done',0,1,$1,$1,$2),
            ($4,'retain_probe','{}','done',0,1,$1,$1,$3),
            ($4,'retain_probe','{}','pending',0,1,$1,$1,NULL)`,
    [daysAgo(1), daysAgo(1), daysAgo(365), probeComputer]
  );
  const ids = (await db.all(`SELECT id FROM job_queue WHERE kind = 'retain_probe' ORDER BY id`)).map((r) => r.id);
  assert.equal(ids.length, 3, 'probe rows did not land');

  const res = await pruneOldRows({ force: true });
  assert.ok(typeof res.deleted === 'number', `expected a delete count, got ${JSON.stringify(res)}`);

  const left = (await db.all(`SELECT id, state, finished_at FROM job_queue WHERE kind = 'retain_probe'`));
  const idsLeft = left.map((r) => r.id);
  assert.ok(!idsLeft.includes(ids[1]),
    'the 365-day-old settled job survived a 30-day operational prune');
  assert.ok(idsLeft.includes(ids[0]), 'a job finished yesterday was deleted');
  assert.ok(idsLeft.includes(ids[2]),
    'a pending job with NULL finished_at was deleted -- queued work would be lost');

  // And the once-a-day guard: an unforced call right after a forced one must be a no-op,
  // because the background tick would otherwise run all seven DELETEs every 5 minutes.
  const skipped = await pruneOldRows();
  assert.equal(skipped.skipped, true, 'retention ran twice in a row inside its own interval');

  await db.run(`DELETE FROM job_queue WHERE kind = 'retain_probe'`);
});

// policy_evaluations looks like a log and is not: evaluateAllPolicies upserts one row per
// (rule, machine) pair, so it holds current state. If retention pruned it by age, a fleet
// that is fully compliant would report no_answer on every rule once the rows aged out --
// the exact silent-falsehood the dashboard fix was about. Assert it is excluded, by
// checking a rule that still has a current passing evaluation keeps it.
test('retention never prunes policy_evaluations', async () => {
  const { pruneOldRows } = await import('../src/auth.js');
  const pol = await db.get(`INSERT INTO policies (name, category, version, check_type, definition, created_at, updated_at)
     VALUES ('retain_probe_pol','general',1,'software_installed','{"name":"retain-probe"}',$1,$1) RETURNING id`, [nowIso()]);
  const rule = await db.get(`INSERT INTO policy_rules (policy_id, target_type, target_id, mode, enabled, created_at)
     VALUES ($1,'all',NULL,'audit',1,$2) RETURNING id`, [pol.id, nowIso()]);
  const comp = (await db.get('SELECT id FROM computers ORDER BY id LIMIT 1')).id;

  // An evaluation that is years old but is the machine's current state for this rule.
  await db.run(
    `INSERT INTO policy_evaluations (rule_id, computer_id, status, status_level, reason, evaluated_at)
     VALUES ($1,$2,'pass',1,'retain probe',$3)`,
    [rule.id, comp, new Date(Date.now() - 400 * 86400000).toISOString()]
  );

  await pruneOldRows({ force: true });

  const still = await db.get('SELECT status FROM policy_evaluations WHERE rule_id = $1 AND computer_id = $2',
    [rule.id, comp]);
  assert.equal(still?.status, 'pass',
    'a current evaluation was pruned by age; the compliance report would read it as no_answer');

  await db.run('DELETE FROM policy_evaluations WHERE rule_id = $1', [rule.id]);
  await db.run('DELETE FROM policy_rules WHERE id = $1', [rule.id]);
  await db.run('DELETE FROM policies WHERE id = $1', [pol.id]);
});

// The compliance report counted compliant machines with `perMachine.filter((m) =>
// isCompliant(m.status)).length` -- but the query selects `worst_level`, and `status` is
// only attached later by the .map() that serialises the response. isCompliant(undefined)
// is false for every row, so `compliant` and `no_answer` were both permanently 0 and the
// dashboard reported 0% on a fleet that passed every check.
//
// The existing consistency assertion could not catch it: with compliant=0 and
// no_answer=0, `0 + (total - 0 - 0) + 0 === total` still holds. So this asserts ABSOLUTE
// values against a machine constructed to pass, which is the only thing that distinguishes
// "internally consistent" from "correct".
test('the compliance report counts a machine that passes every check as compliant', async () => {
  const cookie = await login('admin', ADMIN_PW);

  // Baseline first: `before` must be read BEFORE the fixture rows exist, or both fetches
  // describe the same database state and the delta is always zero.
  const before = (await (await api(cookie, '/api/policies/compliance')).json());

  // A rule scoped to exactly this machine. The evaluation row is inserted directly
  // rather than produced by evaluateAllPolicies, because a sweep also evaluates every
  // other rule in the shared fixture DB -- and any rule scoped to 'all' that returns
  // no_answer for this machine would drag its worst status down and make the assertion
  // about someone else's policy.
  const c = await db.get(
    `INSERT INTO computers (hostname, status, disk_gb, poll_interval_s, created_at, updated_at,
                            inventory_interval_s, software_interval_s)
     VALUES ($1,'online',900,$2,$2,$2,1800,3600) RETURNING id`,
    [`compliant-probe-${Date.now()}`, nowIso()]
  );
  const p = await db.get(
    `INSERT INTO policies (name, category, version, check_type, definition, created_at, updated_at)
     VALUES ($1,'disk',1,'disk_space','{"minimumFreeGb":100}',$2,$2) RETURNING id`,
    [`compliant-probe-pol-${Date.now()}`, nowIso()]
  );
  const rule = await db.get(
    `INSERT INTO policy_rules (policy_id, target_type, target_id, mode, enabled, created_at)
     VALUES ($1,'computer',$2,'audit',1,$3) RETURNING id`,
    [p.id, c.id, nowIso()]
  );
  await db.run(
    `INSERT INTO policy_evaluations (rule_id, computer_id, status, status_level, reason, evaluated_at)
     VALUES ($1,$2,'compliant',9,'900GB free, above the 100GB floor',$3)`,
    [rule.id, c.id, nowIso()]
  );

  const after = (await (await api(cookie, '/api/policies/compliance')).json());

  // Delta, not absolute: the shared fixture DB has machines of its own, and this test
  // only owns the one it just inserted. A delta of exactly 1 is what distinguishes a
  // correct count from the old always-zero behaviour -- under the bug this read 0 here
  // regardless of what the other fixtures said.
  assert.equal(after.compliant, before.compliant + 1,
    `a machine with an explicit compliant evaluation did not raise the compliant count ` +
    `(${before.compliant} -> ${after.compliant}); compliant is being read off a column the query does not select`);
  assert.equal(after.no_answer, before.no_answer,
    'no_answer moved even though this machine has an explicit compliant evaluation');
  assert.equal(after.total, before.total + 1, 'the new machine did not appear in the roll-up');
  assert.equal(after.percent,
    after.total === 0 ? 0 : Math.round((after.compliant / after.total) * 1000) / 10);
  assert.ok(after.percent > 0, 'percent is 0 while one machine is compliant');

  await db.run('DELETE FROM policy_evaluations WHERE rule_id = $1', [rule.id]);
  await db.run('DELETE FROM policy_rules WHERE id = $1', [rule.id]);
  await db.run('DELETE FROM policies WHERE id = $1', [p.id]);
  await db.run('DELETE FROM computers WHERE id = $1', [c.id]);
});

// The roll-up is one row per machine, so it was the only unbounded response left on this
// route while every sibling clamped. Paging must not shrink the fleet total -- deriving it
// from perMachine.length after a LIMIT reports a 500-machine fleet as 200 evaluated.
test('compliance paging bounds the detail rows without shrinking the reported fleet', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const full = (await (await api(cookie, '/api/policies/compliance')).json());
  const paged = (await (await api(cookie, '/api/policies/compliance?limit=1')).json());

  assert.ok(paged.perMachine.length <= 1, `limit=1 returned ${paged.perMachine.length} rows`);
  assert.equal(paged.total, full.total, 'the fleet total changed with the page size');
  assert.equal(paged.percent, full.percent, 'the percentage changed with the page size');
  assert.equal(paged.compliant, full.compliant, 'the compliant count changed with the page size');
  assert.equal(paged.evaluations.total, full.evaluations.total, 'the evaluation total changed with the page size');
});

// ---- migration integrity -------------------------------------------------
//
// migrate() runs on every boot, so "it worked once" is not the question. The two that
// matter are: does running it again change anything (idempotency), and does it notice
// that an ALREADY-APPLIED migration file was edited underneath it (drift). Drift is the
// dangerous one -- the file is not re-run, so the database keeps the old shape while
// the code expects the new one, and nothing raises until some endpoint names a column
// that no longer exists.

test('migrate() is idempotent: a second run changes nothing', async () => {
  const before = await db.all('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version');
  assert.ok(before.length > 0, 'no migrations are recorded as applied');

  await migrate();
  await migrate();

  const after = await db.all('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version');
  assert.deepEqual(after, before,
    're-running migrate() altered schema_migrations; a second boot would not be a no-op');
});

test('an edited applied migration is refused by name, not silently skipped', async () => {
  // Simulate the drift the checksum exists to catch: rewrite the stored checksum for a
  // version that is genuinely applied, which is indistinguishable from the file having
  // been edited after the fact.
  const applied = await db.get(
    "SELECT version, checksum FROM schema_migrations WHERE version = '0001_baseline'"
  );
  assert.ok(applied, '0001_baseline is expected to be applied');

  const real = applied.checksum;
  try {
    await db.run('UPDATE schema_migrations SET checksum = $1 WHERE version = $2',
      ['deadbeef'.repeat(8), applied.version]);
    await assert.rejects(() => migrate(), (e) => {
      assert.match(e.message, /edited after they ran/,
        `drift must be reported as drift, not as something else: ${e.message}`);
      assert.match(e.message, /0001_baseline/, 'the error must name the offending version');
      assert.match(e.message, /add a new one/, 'the error must say what to do instead');
      return true;
    });
  } finally {
    await db.run('UPDATE schema_migrations SET checksum = $1 WHERE version = $2',
      [real, applied.version]);
  }

  // And the recovered database migrates cleanly again -- a drift error that left the
  // runner wedged would be worse than no check at all.
  await migrate();
  const restored = await db.get('SELECT checksum FROM schema_migrations WHERE version = $1', [applied.version]);
  assert.equal(restored.checksum, real);
});

// ---- session lifetime ----------------------------------------------------

// userFromToken() deletes an expired session as a side effect of rejecting it. That is
// the only cleanup path, so if it silently stopped deleting, the row would stay and keep
// being looked up on every request forever. Both halves are asserted: the request is
// refused AND the row is gone. Asserting only the 401 would pass even if the delete were
// removed, because an expired row is refused either way.
test('an expired session is refused and its row is deleted', async () => {
  const cookie = await login('operator1', 'operatorpass1x');
  const token = cookie.split('=')[1];
  assert.ok(await db.get('SELECT token FROM sessions WHERE token = $1', [token]),
    'the freshly issued session is not in the table');

  // Scoped to this one token on purpose. userFromToken() deletes the session it is
  // rejecting, not every expired row in the table -- the rest are left to
  // purgeExpiredSessions() on the tick. Blanket-expiring the table and then asserting
  // the table is empty measures a sweep nobody performs.
  //
  // sessions is keyed by token, not id (0001_baseline.sql:33), so that is the column.
  await db.run('UPDATE sessions SET expires_at = $1 WHERE token = $2',
    [new Date(Date.now() - 60000).toISOString(), token]);

  const refused = await api(cookie, '/api/me');
  assert.equal(refused.status, 401, 'an expired session was still accepted');

  assert.equal(await db.get('SELECT token FROM sessions WHERE token = $1', [token]), null,
    'the rejected session row survived; it would be re-read on every request forever');

  // And the same cookie cannot come back to life by replaying it.
  assert.equal((await api(cookie, '/api/me')).status, 401);
});

// The 8h TTL is a promise made to the operator on the login screen. Drift here is silent
// in both directions: a shorter TTL logs people out mid-task, a longer one keeps a
// credential alive past the window it was promised to be discarded in.
test('a fresh session carries the promised 8h lifetime', async () => {
  const cookie = await login('operator1', 'operatorpass1x');
  const token = cookie.split('=')[1];
  const row = await db.get('SELECT expires_at, created_at FROM sessions WHERE token = $1', [token]);
  const hours = (new Date(row.expires_at) - new Date(row.created_at)) / 3600000;
  assert.ok(Math.abs(hours - 8) < 0.05, `session lifetime is ${hours.toFixed(2)}h, expected 8h`);
});

// Deactivating a user must kill the sessions they are holding. The route does
// DELETE FROM sessions WHERE user_id = $1, which is the reason sessions.user_id is
// indexed (0006_hot_path_indexes).
test('deactivating a user ends every session they hold', async () => {
  // A user of its own, not operator1. Deactivating operator1 -- which the whole suite
  // logs in as -- made every later test fail on a 401 that had nothing to do with them,
  // and node:test runs these in declaration order, so the breakage was deterministic.
  const pw = 'deactivateme1x';
  // One call, destructured: hashPassword() mints a fresh random salt on every call, so
  // calling it twice produced a hash from one salt paired with a different one, and the
  // user could never log in.
  const h = hashPassword(pw);
  await db.run(
    `INSERT INTO users (username, pw_hash, pw_salt, role, display_name, active, created_at)
     VALUES ('deactivate1',$1,$2,'operator','Deactivate1',1,$3)`,
    [h.hash, h.salt, nowIso()]
  );
  const cookie = await login('deactivate1', pw);
  const admin = await login('admin', ADMIN_PW);
  assert.equal((await api(cookie, '/api/me')).status, 200);

  const u = await db.get('SELECT id FROM users WHERE username = $1', ['deactivate1']);
  assert.equal((await api(admin, `/api/users/${u.id}`, { method: 'DELETE' })).status, 200);

  assert.equal((await api(cookie, '/api/me')).status, 401,
    'a deactivated user kept a working session');
});

// ---- gaps closed in the coverage pass ------------------------------------

// The extension allowlist already refuses .cmd/.bat, which closes the cmd.exe
// re-parsing vector. What it does NOT close is `x-package-silent-args`, which is stored
// verbatim and shipped to the agent as part of the job payload. For every allowlisted
// type the agent uses real argv (execFile, no shell), so the string is inert there --
// but the server is the only place that still knows that, and nothing asserts it. If a
// future type ever goes through a shell, an operator-supplied arg becomes command
// injection fleet-wide with no gate anywhere.
test('package args are stored and dispatched verbatim, and the payload names its own type', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const marker = '& calc | whoami && echo INJECTED';
  const up = await fetch(`${base}/api/packages`, {
    method: 'POST',
    headers: {
      cookie,
      'x-package-name': 'Args Probe',
      'x-package-filename': 'argsprobe.exe',
      'x-package-silent-args': marker,
    },
    body: Buffer.from('MZ-argsprobe-unique'),
  });
  assert.ok(up.status === 201 || up.status === 200, `upload failed: ${up.status}`);
  const pkg = await up.json();

  // Stored unchanged: the server neither validates nor rewrites it, which is only safe
  // because the agent uses argv. Pinning the stored value makes that assumption visible
  // -- if someone starts sanitising here, this test says so instead of the change landing
  // silently.
  assert.equal(pkg.silent_args, marker, 'the args header was rewritten somewhere');

  const computer = await db.get('SELECT id FROM computers WHERE hostname = $1', ['WS-001']);
  const dep = await api(cookie, '/api/deployments', {
    method: 'POST',
    body: JSON.stringify({ packageId: pkg.id, scopeType: 'computer', scopeId: computer.id }),
  });
  assert.equal(dep.status, 201, 'deployment create failed');

  const job = await db.get(
    "SELECT payload FROM job_queue WHERE kind = 'install' AND payload LIKE $1 LIMIT 1",
    [`%argsprobe%`]
  );
  assert.ok(job, 'no install job was queued for the deployment');
  const payload = JSON.parse(job.payload);
  assert.equal(payload.silentArgs, marker, 'the args reached the agent job altered');
  // The agent dispatches on the extension in the filename, so the filename is the thing
  // that decides whether argv or a shell is used. It must survive the round trip.
  assert.match(payload.filename, /\.exe$/, `dispatch filename was "${payload.filename}"`);
});

// A job already claimed by an earlier poll must not come back. The re-SELECT that
// reports the post-claim attempt count used to carry no state filter, so `?state=running`
// re-dispatched in-flight work on every poll -- the same install running twice.
test('a claimed job is not handed out again by a second poll', async () => {
  const { agentToken, computerId } = await enroll('WS-JOBS-1');

  const created = await db.get(
    `INSERT INTO job_queue (computer_id, kind, payload, state, attempts, max_attempts, created_at, run_after)
     VALUES ($1,'probe','{}','pending',0,3,$2,$2) RETURNING id`,
    [computerId, nowIso()]
  );

  const first = await (await agentFetch(agentToken, '/api/agent/jobs')).json();
  assert.ok(first.items.some((j) => j.id === created.id),
    'the first poll must claim the pending job');

  const second = await (await agentFetch(agentToken, '/api/agent/jobs')).json();
  assert.equal(second.items.some((j) => j.id === created.id), false,
    'the second poll re-dispatched a job the first one already claimed');

  // And explicitly asking for running work returns nothing rather than re-dispatching it.
  const running = await (await agentFetch(agentToken, '/api/agent/jobs?state=running')).json();
  assert.equal(running.items.some((j) => j.id === created.id), false,
    '?state=running returned an already-claimed job, which would run it a second time');
});

// An operator who did not start a session must not be able to type into it. The stream
// route checks this; the input route has the same check and it is the dangerous one,
// because input is what reaches the target's keyboard.
test('an operator cannot type into a remote session they did not start', async () => {
  // The session is started by an admin, because POST /api/remote-sessions is admin in
  // ROLE_RULES. Two operators are created below; the one who does NOT own the session
  // must be refused, and the admin who does must not be.
  const admin = await login('admin', ADMIN_PW);
  const computer = await db.get('SELECT id FROM computers WHERE hostname = $1', ['WS-001']);

  const made = await api(admin, '/api/remote-sessions', {
    method: 'POST', body: JSON.stringify({ computerId: computer.id, mode: 'control' }),
  });
  assert.equal(made.status, 201, `session create failed: ${await made.clone().text()}`);
  const { id, sessionToken } = await made.json();

  // The machine accepts it, unattended -- this is the control case, so consent is not
  // the gate under test here.
  const agent = await db.get('SELECT auth_token FROM agents WHERE computer_id = $1', [computer.id]);
  assert.equal((await agentFetch(agent.auth_token, `/api/agent/remote-sessions/${id}/state`, {
    method: 'POST', body: JSON.stringify({ state: 'active' }),
    headers: { 'x-session-token': sessionToken },
  })).status, 200);

  const mkOperator = async (username, pw) => {
    const h = hashPassword(pw);
    await db.run(
      `INSERT INTO users (username, pw_hash, pw_salt, role, display_name, active, created_at)
       VALUES ($1,$2,$3,'operator',$4,1,$5)`,
      [username, h.hash, h.salt, username, nowIso()]
    );
    return login(username, pw);
  };
  const owner = await mkOperator('opowner1', 'opownerpass1x');
  const outsider = await mkOperator('opoutsid1', 'opoutside1x');

  // The session's admin_id is the admin above, so NEITHER operator owns it. Both must
  // be refused -- this is the case that matters, since input reaches the target keyboard.
  for (const [who, cookie] of [['owner-named operator', owner], ['outsider', outsider]]) {
    assert.equal((await api(cookie, `/api/remote-sessions/${id}/input`, {
      method: 'POST', body: JSON.stringify({ kind: 'key', data: { text: 'whoami' } }),
    })).status, 403, `${who} typed into a session belonging to someone else`);
  }

  // An admin is not bound by the ownership check -- the override is explicit at
  // remote.js:207. Pin it so it stays deliberate.
  assert.ok([200, 202].includes((await api(admin, `/api/remote-sessions/${id}/input`, {
    method: 'POST', body: JSON.stringify({ kind: 'key', data: { text: 'x' } }),
  })).status), 'the session owner (an admin) was refused their own session');
});

// timeoutSeconds is the ONLY thing standing between a hung PowerShell script and an
// agent process that never returns. It is clamped server-side (deploy.js:532) and
// shipped in the job payload, so the value the agent finally sees can differ from the
// value the operator typed. Nothing asserted that hop, so a clamp that clamped the wrong
// end -- or a payload key renamed on one side -- would leave scripts running unbounded.
test('a script timeout survives creation, clamping and dispatch', async () => {
  const cookie = await login('admin', ADMIN_PW);
  const computer = await db.get('SELECT id FROM computers WHERE hostname = $1', ['WS-001']);

  const post = (b) => api(cookie, '/api/scripts', {
    method: 'POST',
    body: JSON.stringify({ name: b.name, kind: 'powershell', content: b.content, timeoutSeconds: b.timeoutSeconds }),
  });

  // Clamped at the top: 99999 becomes the 3600 ceiling, not itself.
  const hi = await (await post({ name: 'timeout-hi', content: 'Write-Output 1', timeoutSeconds: 99999 })).json();
  assert.equal(Number(hi.timeout_s), 3600, `a huge timeout became ${hi.timeout_s}, expected the 3600 ceiling`);

  // The operator's own value passes through untouched.
  const exact = await (await post({ name: 'timeout-exact', content: 'Write-Output 2', timeoutSeconds: 5 })).json();
  assert.equal(Number(exact.timeout_s), 5, `timeout_s is ${exact.timeout_s}, expected 5`);

  // And it reaches the agent as timeoutSeconds, which is the key agent.mjs reads.
  const run = await api(cookie, `/api/scripts/${exact.id}/run`, {
    method: 'POST', body: JSON.stringify({ scopeType: 'computer', scopeId: computer.id }),
  });
  assert.equal(run.status, 201, `script run failed: ${await run.clone().text()}`);

  const job = await db.get(
    "SELECT payload FROM job_queue WHERE kind = 'script' AND payload LIKE $1 LIMIT 1",
    [`%"scriptId":${exact.id}%`]
  );
  assert.ok(job, 'no script job was queued');
  const payload = JSON.parse(job.payload);
  assert.equal(Number(payload.timeoutSeconds), 5,
    `the agent payload carries timeoutSeconds=${payload.timeoutSeconds}, expected 5`);
  assert.equal(payload.scriptId, Number(exact.id));
});

// ROLE_RULES names one rule for GET /api/directory-sync (admin) and one for PATCH
// /api/directory-sync/sources/:id (admin). Everything else under that prefix resolves
// through those two. A change to either would expose directory credentials and the
// ability to rewrite a source, so both directions are pinned: viewer and operator are
// refused, admin gets through.
test('directory sync is admin-only in both directions', async () => {
  const pw = 'dirsyncadm1x';
  const h = hashPassword(pw);
  await db.run(
    `INSERT INTO users (username, pw_hash, pw_salt, role, display_name, active, created_at)
     VALUES ('dirsync1',$1,$2,'admin','DirSync1',1,$3)`,
    [h.hash, h.salt, nowIso()]
  );
  const admin2 = await login('dirsync1', pw);
  const viewer = await login('viewer1', 'viewerpass11xx');
  const operator = await login('operator1', 'operatorpass1x');

  const created = await api(admin2, '/api/directory-sync/sources', {
    method: 'POST',
    body: JSON.stringify({
      name: 'probe', url: 'ldaps://ldap.invalid:636', baseDn: 'dc=example,dc=invalid',
      bindDn: 'cn=probe,dc=example,dc=invalid', bindPassword: 'probe-only-not-a-real-credential',
    }),
  });
  assert.ok([200, 201].includes(created.status), `source create failed: ${await created.clone().text()}`);
  const src = await created.json();
  const id = src.id ?? src.source?.id;
  assert.ok(id, `no id in the create response: ${JSON.stringify(src).slice(0, 120)}`);

  for (const [role, cookie] of [['viewer', viewer], ['operator', operator]]) {
    assert.equal((await api(cookie, '/api/directory-sync/sources')).status, 403,
      `${role} listed directory sources`);
    assert.equal((await api(cookie, `/api/directory-sync/sources/${id}`)).status, 403,
      `${role} read a directory source`);
    assert.equal((await api(cookie, `/api/directory-sync/sources/${id}`, {
      method: 'PATCH', body: JSON.stringify({ name: 'renamed' }),
    })).status, 403, `${role} edited a directory source`);
    assert.equal((await api(cookie, `/api/directory-sync/sources/${id}`, { method: 'DELETE' })).status, 403,
      `${role} deleted a directory source`);
  }

  // The positive case, so a rule that refused everyone would not pass as "secure".
  assert.equal((await api(admin2, '/api/directory-sync/sources')).status, 200);
  assert.equal((await api(admin2, `/api/directory-sync/sources/${id}`)).status, 200);
});

// ---- duplicate hostnames ------------------------------------------------

test('re-enrolling an active hostname reuses the row and revokes the old agent', async () => {
  const first = await enroll('WS-DUP-HOST');
  const second = await enroll('  ws-dup-host  ');
  assert.equal(second.computerId, first.computerId, 're-enroll must reuse the active computer row');

  const rows = await db.all(
    "SELECT id FROM computers WHERE lower(trim(hostname)) = 'ws-dup-host' AND decommissioned_at IS NULL"
  );
  assert.equal(rows.length, 1, `expected one active row, got ${rows.length}`);

  const agents = await db.all(
    "SELECT status FROM agents WHERE computer_id = $1 ORDER BY id", [first.computerId]
  );
  assert.equal(agents.filter((a) => a.status === 'active').length, 1, 'only the newest agent may stay active');
  assert.equal(agents.filter((a) => a.status === 'revoked').length, 1, 'the prior agent must be revoked');

  const oldHb = await agentFetch(first.agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-DUP-HOST' }),
  });
  assert.equal(oldHb.status, 401, 'the revoked token must stop working');
  const newHb = await agentFetch(second.agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-DUP-HOST' }),
  });
  assert.equal(newHb.status, 200, `new token heartbeat failed: ${await newHb.clone().text()}`);
});

test('PATCH and heartbeat refuse renaming onto another active hostname', async () => {
  const a = await enroll('WS-CLASH-A');
  const b = await enroll('WS-CLASH-B');
  const cookie = await login('admin', ADMIN_PW);

  const rename = await api(cookie, `/api/computers/${a.computerId}`, {
    method: 'PATCH', body: JSON.stringify({ hostname: 'ws-clash-b' }),
  });
  assert.equal(rename.status, 409, `expected 409 on clashing rename, got ${rename.status}`);

  const same = await api(cookie, `/api/computers/${a.computerId}`, {
    method: 'PATCH', body: JSON.stringify({ hostname: 'ws-clash-a' }),
  });
  assert.equal(same.status, 200, 'renaming a machine to its own hostname (case change) must work');

  const hb = await agentFetch(a.agentToken, '/api/agent/heartbeat', {
    method: 'POST', body: JSON.stringify({ hostname: 'WS-CLASH-B' }),
  });
  assert.equal(hb.status, 409, `expected 409 on clashing heartbeat, got ${hb.status}`);
  assert.ok(b.computerId, 'second machine still exists');
});
