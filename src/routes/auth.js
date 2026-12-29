// Authentication, user administration and agent enrollment tokens.
import { db, nowIso, insertReturning } from '../db.js';
import {
  can, audit, ROLES, hashPassword, createSession, destroySession, verifyLogin, verifyPassword,
  purgeExpiredSessions,
} from '../auth.js';
import { sendJson, sendError, readBody, clientIp } from '../http.js';
import { createEnrollmentToken, revokeEnrollmentToken } from '../agents.js';

export function registerAuthRoutes(r) {
  r.post('/api/login', async ({ req, res }) => {
    const body = await readBody(req);
    const ip = clientIp(req);
    const username = String(body?.username || '').trim();
    const password = String(body?.password || '');
    if (!username || !password) return sendError(res, 400, 'username and password required');

    const result = await verifyLogin(username, password, ip);
    if (!result.ok) {
      await audit(null, 'login.failed', username, { reason: result.error }, ip);
      return sendError(res, result.status || 401, result.error);
    }
    const row = result.user;
    const { token, expires } = await createSession(row.id);
    await audit({ id: row.id, username }, 'login.ok', username, null, ip);
    res.setHeader(
      'set-cookie',
      `uem_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${8 * 3600}` +
        (process.env.COOKIE_SECURE === '1' ? '; Secure' : '')
    );
    sendJson(res, 200, {
      user: { id: row.id, username: row.username, role: row.role, displayName: row.display_name },
      expires,
    });
  });

  r.post('/api/logout', async ({ req, res, user, token }) => {
    if (token) await destroySession(token);
    await audit(user, 'logout', null, null, clientIp(req));
    res.setHeader('set-cookie', 'uem_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    sendJson(res, 200, { ok: true });
  });

  r.get('/api/me', async ({ res, user }) => {
    if (!user) return sendError(res, 401, 'not authenticated');
    sendJson(res, 200, { user });
  });

  r.get('/api/users', async ({ res, user }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    sendJson(
      res,
      200,
      await db.all(
        'SELECT id, username, role, display_name, active, failed_logins, locked_until, created_at FROM users ORDER BY username'
      )
    );
  });

  r.post('/api/users', async ({ req, res, user }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    const b = await readBody(req);
    const username = String(b?.username || '').trim();
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username))
      return sendError(res, 400, 'username must be 3-32 chars of a-z A-Z 0-9 . _ -');
    // Length floor only. Composition rules belong to the identity provider or a
    // password policy the operator chooses, not hard-coded into an RMM console that
    // may sit in front of an SSO system.
    if (!b?.password || String(b.password).length < 12)
      return sendError(res, 400, 'password must be at least 12 characters');
    if (!ROLES[b?.role]) return sendError(res, 400, 'invalid role');
    if (await db.get('SELECT id FROM users WHERE username = $1', [username]))
      return sendError(res, 409, 'username already exists');
    const h = hashPassword(String(b.password));
    const ins = await db.run(
      insertReturning(
        `INSERT INTO users (username, pw_hash, pw_salt, role, display_name, active, created_at)
         VALUES ($1,$2,$3,$4,$5,1,$6) RETURNING id`
      ),
      [username, h.hash, h.salt, b.role, b.displayName || username, nowIso()]
    );
    await audit(user, 'user.create', username, { role: b.role }, clientIp(req));
    sendJson(res, 201, { id: ins.lastID, username, role: b.role });
  });

  // Password reset is separate from role changes on purpose: an operator who can
  // create users does not need to be able to reset an admin's password, and the
  // audit trail distinguishes the two acts.
  r.post('/api/users/:id/password', async ({ req, res, user, params }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    const b = await readBody(req);
    if (!b?.password || String(b.password).length < 12)
      return sendError(res, 400, 'password must be at least 12 characters');
    const target = await db.get('SELECT id, username FROM users WHERE id = $1', [params.id]);
    if (!target) return sendError(res, 404, 'user not found');
    const h = hashPassword(String(b.password));
    // One transaction: a crash between the two statements left the password changed
    // and the old sessions alive, which is what a reset is supposed to end.
    await db.tx(async (t) => {
      await t.run(
        'UPDATE users SET pw_hash = $1, pw_salt = $2, failed_logins = 0, locked_until = NULL WHERE id = $3',
        [h.hash, h.salt, target.id]
      );
      // Force every existing session for that user to re-authenticate. Without this a
      // compromised session survives a password reset indefinitely.
      await t.run('DELETE FROM sessions WHERE user_id = $1', [target.id]);
    });
    await audit(user, 'user.password-reset', target.username, null, clientIp(req));
    sendJson(res, 200, { ok: true, sessionsRevoked: true });
  });

  r.patch('/api/users/:id', async ({ req, res, user, params }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    const b = await readBody(req);
    const target = await db.get('SELECT id, username, role, active FROM users WHERE id = $1', [params.id]);
    if (!target) return sendError(res, 404, 'user not found');
    const sets = [];
    const vals = [];
    if (b.role !== undefined) {
      if (!ROLES[b.role]) return sendError(res, 400, 'invalid role');
      // Losing the last admin locks everyone out of user administration with no
      // recovery path short of direct DB access. Refuse rather than allow it.
      if (target.role === 'admin' && b.role !== 'admin') {
        const admins = await db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1");
        if (Number(admins?.n || 0) <= 1) return sendError(res, 409, 'cannot demote the last active admin');
      }
      sets.push('role'); vals.push(b.role);
    }
    if (b.active !== undefined) {
      if (target.role === 'admin' && !b.active) {
        const admins = await db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1");
        if (Number(admins?.n || 0) <= 1) return sendError(res, 409, 'cannot deactivate the last active admin');
      }
      sets.push('active'); vals.push(b.active ? 1 : 0);
    }
    if (b.displayName !== undefined) { sets.push('display_name'); vals.push(b.displayName); }
    if (!sets.length) return sendError(res, 400, 'no updatable fields');
    // Deactivating and revoking in one transaction, for the same reason as the
    // password paths: a crash in between leaves a disabled account still holding
    // working sessions.
    await db.tx(async (t) => {
      await t.run(
        `UPDATE users SET ${sets.map((c, i) => `${c} = $${i + 1}`).join(', ')} WHERE id = $${sets.length + 1}`,
        [...vals, target.id]
      );
      // A deactivated user's sessions must stop working immediately, not at expiry.
      if (b.active === false) await t.run('DELETE FROM sessions WHERE user_id = $1', [target.id]);
    });
    await audit(user, 'user.update', target.username, { role: b.role, active: b.active }, clientIp(req));
    sendJson(res, 200, await db.get('SELECT id, username, role, display_name, active FROM users WHERE id = $1', [target.id]));
  });

  r.delete('/api/users/:id', async ({ req, res, user, params }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    if (Number(params.id) === user.id) return sendError(res, 400, 'cannot delete your own account');
    const target = await db.get('SELECT id, username, role FROM users WHERE id = $1', [params.id]);
    if (!target) return sendError(res, 404, 'user not found');
    if (target.role === 'admin') {
      const admins = await db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1");
      if (Number(admins?.n || 0) <= 1) return sendError(res, 409, 'cannot delete the last active admin');
    }
    await db.run('DELETE FROM users WHERE id = $1', [target.id]);
    await audit(user, 'user.delete', target.username, null, clientIp(req));
    sendJson(res, 200, { ok: true });
  });

  // ---- agent enrollment tokens ------------------------------------------

  r.get('/api/enrollment-tokens', async ({ res, user }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    sendJson(res, 200, {
      items: await db.all(
        `SELECT token, label, max_uses, uses, expires_at, revoked, created_at
           FROM enrollment_tokens ORDER BY created_at DESC LIMIT 200`
      ),
    });
  });

  // Returns the token exactly once, in the response body. It is never retrievable
  // again — the console is expected to hand it to the operator, who pastes it into
  // the machine setup. Storing a second retrievable copy would defeat the point of
  // a single-use credential.
  r.post('/api/enrollment-tokens', async ({ req, res, user }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    const b = await readBody(req);
    const maxUses = Math.min(Math.max(Number(b?.maxUses) || 1, 1), 1000);
    const expiresAt = b?.expiresInHours
      ? new Date(Date.now() + Number(b.expiresInHours) * 3600000).toISOString()
      : null;
    const token = await createEnrollmentToken({
      label: b?.label ?? null, maxUses, expiresAt, createdBy: user?.id ?? null,
    });
    await audit(user, 'enrollment-token.create', b?.label ?? token.slice(0, 8), { maxUses }, clientIp(req));
    sendJson(res, 201, { token, maxUses, expiresAt, message: 'Shown once. Distribute it before leaving this page.' });
  });

  r.delete('/api/enrollment-tokens/:token', async ({ req, res, user, params }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    const changed = await revokeEnrollmentToken(params.token);
    if (!changed) return sendError(res, 404, 'token not found');
    await audit(user, 'enrollment-token.revoke', params.token.slice(0, 8), null, clientIp(req));
    sendJson(res, 200, { ok: true });
  });

  // ---- self-service ------------------------------------------------------

  r.post('/api/me/password', async ({ req, res, user, token }) => {
    if (!user) return sendError(res, 401, 'not authenticated');
    const b = await readBody(req);
    if (!b?.currentPassword || !b?.newPassword)
      return sendError(res, 400, 'currentPassword and newPassword are required');
    if (String(b.newPassword).length < 12)
      return sendError(res, 400, 'new password must be at least 12 characters');
    const row = await db.get('SELECT id, username, pw_hash, pw_salt FROM users WHERE id = $1', [user.id]);
    if (!verifyPassword(String(b.currentPassword), row.pw_hash, row.pw_salt))
      return sendError(res, 401, 'current password is incorrect');
    const h = hashPassword(String(b.newPassword));
    // One transaction. These were two statements: a crash between them left the new
    // password in place AND every existing session valid, which is the exact outcome
    // a password change exists to prevent.
    await db.tx(async (t) => {
      await t.run('UPDATE users SET pw_hash = $1, pw_salt = $2 WHERE id = $3', [h.hash, h.salt, row.id]);
      // Revoke every session, including this one: a password change that leaves the
      // caller's own cookie alive means the change did not actually end the old
      // authentication, which is the thing the operator was trying to achieve.
      await t.run('DELETE FROM sessions WHERE user_id = $1', [row.id]);
    });
    await audit(user, 'user.password-change', row.username, null, clientIp(req));
    sendJson(res, 200, { ok: true, reauthenticate: true });
  });

  r.post('/api/sessions/purge', async ({ res, user }) => {
    if (!can(user, 'admin')) return sendError(res, 403, 'requires admin role');
    await purgeExpiredSessions();
    sendJson(res, 200, { ok: true });
  });
}
