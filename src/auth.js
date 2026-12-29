// Auth: scrypt password hashing, DB-backed sessions, role-based access control.
// Zero dependencies — node:crypto only.
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { db, nowIso } from './db.js';

const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8h
const SCRYPT_N = 16384;

export const ROLES = { admin: 3, operator: 2, viewer: 1 };

export function hashPassword(plain, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(plain, salt, 64, { N: SCRYPT_N }).toString('hex');
  return { hash, salt };
}

export function verifyPassword(plain, hash, salt) {
  const candidate = scryptSync(plain, salt, 64, { N: SCRYPT_N });
  const expected = Buffer.from(hash, 'hex');
  // length check first: timingSafeEqual throws on mismatched buffer sizes
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}

export async function verifyLogin(username, password, ip) {
  const row = await db.get('SELECT * FROM users WHERE username = $1', [username]);

  // A locked account is a real state, not a rate-limit estimate: the operator gets a
  // clear message and the audit log records the lockout, instead of a generic 401
  // that looks like a wrong password.
  if (row?.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
    return { ok: false, status: 423, error: `account locked until ${row.locked_until}` };
  }

  // Verify against a decoy when the user is unknown so a missing account and a wrong
  // password take the same time. Without this, response latency enumerates accounts.
  const ok = row
    ? verifyPassword(password, row.pw_hash, row.pw_salt)
    : verifyPassword(password, 'x'.repeat(128), 'y'.repeat(32));

  if (!ok || !row?.active) {
    if (row) await recordFailedLogin(row);
    return { ok: false, status: 401, error: 'invalid credentials' };
  }
  await db.run('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [row.id]);
  return { ok: true, user: row };
}

const LOCK_THRESHOLD = 5;
const LOCK_MINUTES = 15;

async function recordFailedLogin(row) {
  // The increment is computed in SQL, not in JS from a value read earlier. The old
  // read-modify-write let concurrent attempts all read the same count and write the
  // same next value, so a password-spraying run counted as a handful of attempts and
  // the LOCK_THRESHOLD of 5 was never reached.
  const until = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
  const res = await db.get(
    `UPDATE users
        SET failed_logins = failed_logins + 1,
            locked_until = CASE WHEN failed_logins + 1 >= ${LOCK_THRESHOLD} THEN $2 ELSE locked_until END
      WHERE id = $1
      RETURNING failed_logins, locked_until`,
    [row.id, until]
  );
  if (Number(res?.failed_logins || 0) >= LOCK_THRESHOLD && res?.locked_until) {
    // Reset the counter only on the transition into lock, so the next attempt after
    // the lock expires starts from zero rather than from the threshold.
    await db.run(
      'UPDATE users SET failed_logins = 0 WHERE id = $1 AND locked_until = $2',
      [row.id, res.locked_until]
    );
    console.log(JSON.stringify({ lvl: 'warn', msg: 'account locked', username: row.username, until }));
  }
}

export async function createSession(userId) {
  const token = randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db.run(
    'INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES ($1,$2,$3,$4)',
    [token, userId, expires, nowIso()]
  );
  return { token, expires };
}

export async function destroySession(token) {
  await db.run('DELETE FROM sessions WHERE token = $1', [token]);
}

export async function userFromToken(token) {
  if (!token) return null;
  const row = await db.get(
    `SELECT u.id, u.username, u.role, u.display_name, u.active, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = $1`,
    [token]
  );
  if (!row) return null;
  if (!row.active) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await destroySession(token);
    return null;
  }
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    displayName: row.display_name,
  };
}

export async function purgeExpiredSessions() {
  await db.run('DELETE FROM sessions WHERE expires_at < $1', [nowIso()]);
}

// Retention for the tables that grow forever. Nothing else prunes them: the only
// periodic DELETE in the codebase was purgeExpiredSessions, so audit_log, alerts and
// the per-machine result tables accumulated every row since install with no ceiling.
// On a fleet that checks in every 60s that is ~500k audit rows a year per 10 machines.
//
// Two ages, not one, because they answer different questions. Audit history is
// evidence of what an operator did and is kept long enough to investigate an incident
// after the fact; job and target rows are the console's own record of an action and
// are only interesting until the operator has looked at them.
//
// ponytail: ages are constants, not configuration, and there is no archive path --
// rows are deleted, never moved. Add a per-table RETENTION_DAYS env and an archive
// table when an operator asks to be able to prove what happened eight months ago.
const RETENTION_DAYS = { audit: 180, operational: 30 };

// Which column names "when this row finished". Chosen per table from the real schema,
// not assumed: script_runs and deployment_targets have finished_at but no created_at,
// patch_targets has applied_at and neither of the others, and computer_software is
// absent entirely because it carries no timestamp -- it is replaced wholesale on every
// heartbeat, so it is bounded by fleet size rather than by age.
//
// policy_evaluations is deliberately NOT here, and that is the interesting exclusion.
// It looks like a log and is not: evaluateAllPolicies upserts one row per
// (rule, machine) pair every tick, so the table holds current state and nothing else.
// Pruning it by age would delete the passing evaluation of a machine that still passes,
// and every compliance surface reads it as "this rule has not been evaluated for this
// machine" -- a fleet that is fully compliant would report as no_answer on every rule
// once the rows aged out. Current state has no age; it is replaced, not expired.
const RETENTION_TARGETS = [
  ['audit_log', 'created_at', 'audit'],
  ['alerts', 'created_at', 'audit'],
  ['job_queue', 'finished_at', 'operational'],
  ['script_runs', 'finished_at', 'operational'],
  ['deployment_targets', 'finished_at', 'operational'],
  ['patch_targets', 'applied_at', 'operational'],
  ['directory_sync_runs', 'started_at', 'operational'],
];

// Once a day, not once a tick. The background tick runs every 5 minutes and the
// youngest row this can possibly delete is 30 days old, so 287 of every 288 runs
// issue seven indexed DELETEs that match nothing. Process-local, so a restart costs
// one redundant pass -- which is free, and preferable to a marker row that has to be
// migrated and can drift.
let lastPruneAt = 0;
const PRUNE_INTERVAL_MS = 86400000;

export async function pruneOldRows({ force = false } = {}) {
  if (!force && Date.now() - lastPruneAt < PRUNE_INTERVAL_MS) return { skipped: true };
  lastPruneAt = Date.now();

  const cutoff = {};
  for (const [kind, days] of Object.entries(RETENTION_DAYS))
    cutoff[kind] = new Date(Date.now() - days * 86400000).toISOString();

  let deleted = 0;
  for (const [table, column, kind] of RETENTION_TARGETS) {
    // Only settled rows. A pending job_queue row with a null finished_at has never run
    // and must survive any prune -- deleting it would silently drop work an operator
    // queued, with nothing left to retry it from. `<` on a NULL compares false anyway,
    // so this is belt and braces rather than the mechanism.
    const r = await db.run(
      `DELETE FROM ${table} WHERE ${column} IS NOT NULL AND ${column} < $1`,
      [cutoff[kind]]
    );
    deleted += r.changes || 0;
  }
  return { deleted, days: RETENTION_DAYS };
}

export function can(user, requiredRole) {
  if (!user) return false;
  return (ROLES[user.role] || 0) >= (ROLES[requiredRole] || 99);
}

export async function audit(user, action, target, detail, ip) {
  await db.run(
    `INSERT INTO audit_log (user_id, username, action, target, detail, ip, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      user?.id ?? null,
      user?.username ?? 'agent',
      action,
      target ?? null,
      detail ? JSON.stringify(detail) : null,
      ip ?? null,
      nowIso(),
    ]
  );
}
