// Agent identity and per-machine credentials.
//
// The shared-secret model (one secret every machine holds) is unrecoverable: revoking
// one stolen machine means rotating a credential 300 machines are using. Enrollment
// is therefore token-based and the token is burned into a per-agent credential on
// first use, exactly like the existing `uem` deployment does.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { db, nowIso } from './db.js';

const TOKEN_BYTES = 32;

export function newToken() {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

// Constant-time compare for equal-length hex strings. lengthSafeEqual throws on a
// length mismatch, and a length mismatch is itself a signal, so compare length first
// and return false without leaking timing.
export function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Issue an enrollment token. `maxUses` defaults to 1: a token meant for one machine
// that gets pasted into ten is a credential leak, not a convenience.
export async function createEnrollmentToken({ label, maxUses = 1, expiresAt, createdBy } = {}) {
  const token = newToken();
  await db.run(
    `INSERT INTO enrollment_tokens (token, label, max_uses, uses, expires_at, revoked, created_by, created_at)
     VALUES ($1,$2,$3,0,$4,0,$5,$6)`,
    [token, label ?? null, Math.max(1, Number(maxUses) || 1), expiresAt ?? null, createdBy ?? null, nowIso()]
  );
  return token;
}

export async function revokeEnrollmentToken(token) {
  const r = await db.run('UPDATE enrollment_tokens SET revoked = 1 WHERE token = $1', [token]);
  return r.changes > 0;
}

// Consume one use of an enrollment token, or explain why it cannot be consumed.
// Returns a reason string on failure and null on success, so callers can map reason
// -> status code without duplicating the rule set.
//
// The guard is a single conditional UPDATE, not a SELECT followed by an UPDATE. That
// ordering looked safe under sqlite, whose one global write lock serialized the two
// statements, but postgres runs them concurrently: a batch of machines enrolling from
// the same provisioning run would all read uses=0 and all increment, so a maxUses:1
// token would enroll every machine instead of one. Deciding and consuming in one
// statement makes the database the arbiter — the loser's WHERE clause simply does not
// match, and it is told the token was already used.
//
// This keeps the pre-existing checks for revoked/expired/unknown here as well: they are
// distinct failure messages the caller maps to distinct status codes, and folding them
// into the UPDATE would collapse "revoked" into "already used".
export async function consumeEnrollmentToken(token) {
  const row = await db.get(
    'SELECT token, max_uses, uses, expires_at, revoked FROM enrollment_tokens WHERE token = $1',
    [token]
  );
  if (!row) return 'unknown enrollment token';
  if (row.revoked) return 'enrollment token revoked';
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now())
    return 'enrollment token expired';

  // Atomic claim: succeeds only if the token still has a use left at the moment this
  // statement runs. `uses` is read in the same statement that increments it, so two
  // concurrent callers cannot both see room.
  //
  // expires_at is compared as text, not as a timestamp. That is safe because every
  // writer stores it via toISOString() (src/routes/auth.js:179), which is fixed-width
  // UTC with a trailing Z -- so lexical order is chronological order. A row written by
  // hand in any other format would compare wrongly, which is why the created token
  // table has no default and nothing accepts a raw date string.
  const claimed = await db.run(
    `UPDATE enrollment_tokens SET uses = uses + 1
      WHERE token = $1 AND revoked = 0 AND uses < max_uses
        AND (expires_at IS NULL OR expires_at = '' OR expires_at > $2)`,
    [token, nowIso()]
  );
  if (!claimed.changes) {
    const after = await db.get(
      'SELECT revoked, uses, max_uses, expires_at FROM enrollment_tokens WHERE token = $1',
      [token]
    );
    if (!after) return 'unknown enrollment token';
    if (after.revoked) return 'enrollment token revoked';
    if (after.expires_at && new Date(after.expires_at).getTime() < Date.now())
      return 'enrollment token expired';
    return 'enrollment token already used';
  }
  return null;
}

// Bind a fresh machine to a fresh credential. Called once, at enrollment; the agent
// stores the returned token and presents it on every subsequent request.
export async function registerAgent(computerId, agentVersion) {
  const token = newToken();
  await db.run(
    `INSERT INTO agents (computer_id, auth_token, status, first_seen, last_seen, agent_version, created_at)
     VALUES ($1,$2,'active',$3,$3,$4,$5)`,
    [computerId, token, nowIso(), agentVersion ?? null, nowIso()]
  );
  return token;
}

// Resolve an agent credential to its principal. Returns null for unknown or revoked
// agents so the caller has one failure mode to handle, not two.
export async function agentFromToken(token) {
  if (!token || typeof token !== 'string') return null;
  const row = await db.get(
    `SELECT a.id, a.computer_id, a.status, a.agent_version, c.hostname
       FROM agents a JOIN computers c ON c.id = a.computer_id
      WHERE a.auth_token = $1`,
    [token]
  );
  if (!row || row.status !== 'active') return null;
  return {
    agentId: row.id,
    computerId: row.computer_id,
    hostname: row.hostname,
    agentVersion: row.agent_version,
  };
}

export async function touchAgent(agentId, agentVersion) {
  await db.run(
    'UPDATE agents SET last_seen = $1, agent_version = COALESCE($2, agent_version) WHERE id = $3',
    [nowIso(), agentVersion ?? null, agentId]
  );
}

// Revoke one machine without touching any other machine's credential.
export async function revokeAgent(agentId) {
  const r = await db.run("UPDATE agents SET status = 'revoked' WHERE id = $1", [agentId]);
  return r.changes > 0;
}
