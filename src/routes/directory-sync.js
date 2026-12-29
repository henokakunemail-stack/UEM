// AD/LDAP directory sync.
//
// The shape of this feature is the point: a sync is a DIFF, and the diff is
// visible before anything is written. `preview` connects, searches and reports
// what would change; only `sync` writes. That ordering exists because the failure
// mode of directory sync is an operator pointing at the wrong base DN and
// disabling every account in the company -- so the disable path is gated on a
// run that actually read something, and never hard-deletes (a synced user may
// still own assets, group memberships and logon script assignments).
//
// Users missing from the directory are DISABLED, not deleted. Deleting would
// cascade through the FKs from ad_group_members and logon_scripts and destroy
// history that has nothing to do with the directory.
import { readFileSync } from 'node:fs';
import { scryptSync, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { db, nowIso, insertReturning } from '../db.js';
import { audit, ROLES } from '../auth.js';
import { sendJson, sendError, readBody } from '../http.js';
import { connectAndBind, describeResult } from '../ldap.js';
import { and, parseFilter, serializeFilter } from '../ldap-filter.js';

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_PAGE_SIZE = 5000;
const MAX_ENTRIES = 200000;
const SAMPLE = 25; // per-bucket rows kept in a stored diff, so a preview is not a data dump

const ATTRS = ['sAMAccountName', 'displayName', 'cn', 'mail', 'userPrincipalName', 'userAccountControl'];

// Returns true when the request was DENIED and the response has already been
// sent. sendError() itself returns undefined, so a helper that returned its value
// would be falsy on the deny path and the handler would fall straight through
// into the admin branch -- the caller must test a boolean.
function requireAdmin(res, user, what) {
  if (!ROLES[user?.role] || ROLES[user.role] < ROLES.admin) {
    sendError(res, 403, `${what} requires the admin role`);
    return true;
  }
  return false;
}

// ---- credential storage ---------------------------------------------------

// The bind password is a domain credential: it authenticates as a real account
// against a real domain controller. Stored encrypted with AES-256-GCM under a key
// derived from DIRECTORY_KEY.
//
// If DIRECTORY_KEY is unset there is nothing to derive from, and the honest move
// is to refuse rather than store a plaintext domain password in a column that
// reads like it is protected.
function masterKey() {
  const secret = process.env.DIRECTORY_KEY;
  if (!secret || secret.length < 16)
    throw Object.assign(
      new Error(
        'DIRECTORY_KEY is not set (min 16 chars), so the directory bind password cannot be encrypted. ' +
        'Refusing to store it in plaintext.'
      ),
      { status: 503 }
    );
  return scryptSync(secret, 'uem-directory-sync', 32);
}

export function encryptSecret(plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ct.toString('base64url')}`;
}

export function decryptSecret(blob) {
  const parts = String(blob || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1')
    throw Object.assign(new Error('stored directory credential is not a recognised format'), { status: 500 });
  const [iv, tag, ct] = parts.slice(1).map((p) => Buffer.from(p, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

// Never let a bind password reach a log, an audit row or a response. TLS and
// socket errors happily echo connection strings, so this is applied to every
// message that leaves this module.
function redact(text, secret) {
  let out = String(text ?? '');
  if (secret) out = out.split(secret).join('***redacted***');
  return out.replace(/(bindPassword|password)=?[^\s,&]*/gi, '$1=***redacted***');
}

// A hint an operator can recognise without it being the password: length plus
// first and last character only.
function hint(plain) {
  if (!plain) return null;
  return `${plain.length} chars, starts ${plain[0]}, ends ${plain[plain.length - 1]}`;
}

function publicSource(row) {
  if (!row) return null;
  const { bind_password_enc, ...rest } = row;
  return {
    ...rest,
    verifyTls: !!row.verify_tls,
    enabled: !!row.enabled,
    hasPassword: !!bind_password_enc,
    // The hint is only recoverable while the caller is editing the source, so it
    // lives on the create/update response, not on every read.
    passwordHint: null,
  };
}

// ---- mapping --------------------------------------------------------------

function first(a, ...keys) {
  for (const k of keys) {
    const v = a[k.toLowerCase()];
    if (v == null) continue;
    const s = Array.isArray(v) ? v[0] : v;
    if (s !== '' && s != null) return String(s).trim();
  }
  return null;
}

// AD's userAccountControl bit 0x2 (ACCOUNTDISABLE). Absent attribute means we do
// not know, and "do not know" must not become "disabled".
function ldapDisabled(a) {
  const raw = a.useraccountcontrol;
  if (raw == null) return null;
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isFinite(n)) return null;
  return (n & 0x2) !== 0;
}

function toUser(entry) {
  const sam = first(entry.attributes, 'sAMAccountName', 'samaccountname');
  const name = first(entry.attributes, 'displayName', 'cn');
  const mail = first(entry.attributes, 'mail', 'userPrincipalName', 'userprincipalname');
  return { dn: entry.dn, sam, displayName: name, mail, disabled: ldapDisabled(entry.attributes) };
}

// ---- diff -----------------------------------------------------------------

function changed(existing, incoming) {
  const fields = [];
  const cmp = (col, val) => {
    const a = existing[col] ?? null;
    const b = val ?? null;
    if (a !== b) fields.push({ field: col, from: a, to: b });
  };
  cmp('sam', incoming.sam);
  cmp('display_name', incoming.displayName);
  cmp('mail', incoming.mail);
  const enabled = incoming.disabled === null ? true : !incoming.disabled;
  if (Number(existing.enabled) !== (enabled ? 1 : 0)) fields.push({ field: 'enabled', from: !!existing.enabled, to: enabled });
  return fields;
}

// Walk the directory and diff against what this source last wrote. Streaming: the
// entry callback fires per entry, so only the local rows are held in memory, not
// the directory contents.
async function computeDiff(source, { apply, user }) {
  const started = Date.now();
  const baseDn = source.base_dn;
  const pageSize = Math.min(Number(source.page_size) || 500, MAX_PAGE_SIZE);
  const maxEntries = Math.min(Number(source.max_entries) || 50000, MAX_ENTRIES);
  const timeoutMs = Number(source.timeout_ms) || DEFAULT_TIMEOUT_MS;
  const verifyTls = source.verify_tls === 1 || source.verify_tls === true;

  // Filter is validated here, not at save time only, so a hand-edited row cannot
  // smuggle a filter past the parser on the one run that matters.
  const filter = and('(objectClass=*)', source.user_filter || '(objectClass=person)');
  serializeFilter(filter);

  const existing = await db.all(
    'SELECT id, dn, sam, display_name, mail, enabled FROM ad_users WHERE source_id = $1',
    [source.id]
  );
  const byDn = new Map(existing.map((r) => [String(r.dn).toLowerCase(), r]));
  const bySam = new Map();
  for (const r of existing) if (r.sam) bySam.set(String(r.sam).toLowerCase(), r);

  const toInsert = [];
  const toUpdate = [];
  const seen = new Set();
  let read = 0;

  let ca;
  if (source.ca_path) {
    try {
      ca = readFileSync(source.ca_path);
    } catch (e) {
      throw Object.assign(new Error(`cannot read CA file ${source.ca_path}: ${redact(e.message, null)}`), { status: 400 });
    }
  }

  const password = source.bind_password_enc ? decryptSecret(source.bind_password_enc) : '';
  let client;
  try {
    client = await connectAndBind({
      url: source.url,
      dn: source.bind_dn || '',
      password,
      timeoutMs,
      deadlineMs: Math.max(timeoutMs * 6, 60000),
      allowPlaintext: !verifyTls,
      tlsOptions: { rejectUnauthorized: verifyTls, ca },
    });
  } catch (e) {
    // The bind password is never in this message, but redact anyway: a TLS error
    // from a misconfigured URL can echo whatever was in the request line.
    throw Object.assign(new Error(redact(e.message, password)), { status: e.status || 502 });
  }

  let truncated = false;
  try {
    const res = await client.search({
      baseDn,
      scope: 'sub',
      filter,
      attributes: ATTRS,
      pageSize,
      maxEntries,
      onEntry: (entry) => {
        const u = toUser(entry);
        read++;
        // A user with no sAMAccountName cannot be matched on login name, so it
        // would be inserted blind and never reconciled. Count it, skip it.
        if (!u.sam) return true;
        const key = u.dn.toLowerCase();
        const row = byDn.get(key) || bySam.get(u.sam.toLowerCase());
        seen.add(row ? String(row.dn).toLowerCase() : key);
        if (!row) {
          toInsert.push(u);
          return true;
        }
        const fields = changed(row, u);
        if (fields.length) toUpdate.push({ id: row.id, dn: row.dn, fields });
        return true;
      },
    });
    truncated = !!res.truncated;
  } catch (e) {
    throw Object.assign(new Error(redact(e.message, password)), { status: e.status || 502 });
  } finally {
    await client.unbind().catch(() => {});
  }

  // Anything this source owns that the walk did not see. Gated, because this is
  // the branch that disables real accounts:
  //   * a truncated run did not read the whole domain, so "missing" means
  //     "not read yet", not "deleted";
  //   * a zero-entry run is almost always a wrong base DN or a filter that
  //     matches nothing, and disabling the entire directory on that is the exact
  //     disaster preview exists to prevent.
  const canDisable = read > 0 && !truncated;
  const candidates = canDisable
    ? existing.filter((r) => !seen.has(String(r.dn).toLowerCase()))
    : [];
  const toDisable = candidates.filter((r) => Number(r.enabled) === 1);

  const unchanged = Math.max(0, read - toInsert.length - toUpdate.length);
  const summary = {
    inserted: toInsert.length,
    updated: toUpdate.length,
    disabled: toDisable.length,
    unchanged,
    entriesRead: read,
    truncated,
    // Said out loud in the response, not just implied by an empty disable list.
    disableSuppressed: canDisable ? null : read === 0 ? 'no entries matched; refusing to disable anything' : 'run was truncated; refusing to disable anything',
  };
  const sample = {
    toInsert: toInsert.slice(0, SAMPLE),
    toUpdate: toUpdate.slice(0, SAMPLE),
    toDisable: toDisable.slice(0, SAMPLE).map((r) => ({ id: r.id, dn: r.dn, sam: r.sam })),
  };

  if (!apply) {
    const durationMs = Date.now() - started;
    const run = await db.run(
      insertReturning(
        `INSERT INTO directory_sync_runs (source_id, started_at, finished_at, mode, status, entries_read,
             inserted, updated, disabled, unchanged, truncated, duration_ms, detail, initiated_by, created_at)
         VALUES ($1,$2,$3,'preview','ok',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`
      ),
      [source.id, new Date(started).toISOString(), new Date().toISOString(), read,
        toInsert.length, toUpdate.length, toDisable.length, unchanged, truncated ? 1 : 0,
        durationMs, JSON.stringify({ ...summary, sample }), user?.id ?? null, nowIso()]
    );
    await audit(user, 'directory-sync.preview', String(source.id), summary, null);
    return { mode: 'preview', runId: run.lastID, ...summary, sample, durationMs };
  }

  // Apply. One transaction: a half-applied sync leaves the console describing a
  // directory state that never existed.
  const durationMs = Date.now() - started;
  const result = await db.tx(async (t) => {
    for (const u of toInsert) {
      await t.run(
        insertReturning(
          `INSERT INTO ad_users (dn, sam, display_name, mail, enabled, synced_at, source_id, last_seen_sync_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$6) RETURNING id`
        ),
        [u.dn, u.sam, u.displayName, u.mail, u.disabled === true ? 0 : 1, nowIso(), source.id]
      );
    }
    for (const u of toUpdate) {
      const sets = [];
      const vals = [];
      for (const f of u.fields) {
        sets.push(f.field);
        vals.push(f.field === 'enabled' ? (f.to ? 1 : 0) : (f.to ?? null));
      }
      const base = vals.length;
      await t.run(
        `UPDATE ad_users SET ${sets.map((c, i) => `${c} = $${i + 1}`).join(', ')},
            synced_at = $${base + 1}, last_seen_sync_at = $${base + 1}, source_id = $${base + 2}
          WHERE id = $${base + 3}`,
        [...vals, nowIso(), source.id, u.id]
      );
    }
    // Never a hard delete. A user this source imported and the directory no longer
    // lists still owns assets and group memberships.
    if (toDisable.length) {
      const ids = toDisable.map((r) => r.id);
      await t.run(
        `UPDATE ad_users SET enabled = 0, synced_at = $1 WHERE id IN (${ids.map((_, i) => `$${i + 2}`).join(',')})`,
        [nowIso(), ...ids]
      );
    }
    await t.run(
      `UPDATE directory_sources SET last_sync_at = $1, last_status = 'ok', last_error = NULL,
          last_duration_ms = $2, last_inserted = $3, last_updated = $4, last_disabled = $5, updated_at = $1
        WHERE id = $6`,
      [nowIso(), durationMs, toInsert.length, toUpdate.length, toDisable.length, source.id]
    );
    await t.run(
      `INSERT INTO directory_sync_runs (source_id, started_at, finished_at, mode, status, entries_read,
           inserted, updated, disabled, unchanged, truncated, duration_ms, detail, initiated_by, created_at)
       VALUES ($1,$2,$3,'apply','ok',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [source.id, new Date(started).toISOString(), new Date().toISOString(), read,
        toInsert.length, toUpdate.length, toDisable.length, unchanged, truncated ? 1 : 0,
        durationMs, JSON.stringify({ ...summary, sample }), user?.id ?? null, nowIso()]
    );
    return summary;
  });

  await audit(user, 'directory-sync.sync', String(source.id), result, null);
  return { mode: 'apply', ...result, sample, durationMs };
}

// A source that failed must say so where an operator will see it, so a directory
// that stopped syncing does not look like a directory with no changes.
async function recordFailure(sourceId, e, user) {
  const message = redact(e?.message, null);
  await db.run(
    `UPDATE directory_sources SET last_status = 'error', last_error = $1, updated_at = $2 WHERE id = $3`,
    [String(message).slice(0, 2000), nowIso(), sourceId]
  ).catch(() => {});
  await db.run(
    `INSERT INTO directory_sync_runs (source_id, started_at, finished_at, mode, status, error, created_at)
     VALUES ($1,$2,$3,'apply','error',$4,$5)`,
    [sourceId, nowIso(), nowIso(), String(message).slice(0, 2000), nowIso()]
  ).catch(() => {});
  await audit(user, 'directory-sync.error', String(sourceId), { error: String(message).slice(0, 500) }, null)
    .catch(() => {});
}

// ---- routes ---------------------------------------------------------------

export function registerDirectorySyncRoutes(r) {
  const loadSource = async (id) => db.get('SELECT * FROM directory_sources WHERE id = $1', [id]);

  r.post('/api/directory-sync/sources', async ({ req, res, user }) => {
    if (requireAdmin(res, user, 'directory source management')) return;
    const b = await readBody(req);
    const name = String(b?.name || '').trim();
    const url = String(b?.url || '').trim();
    const baseDn = String(b?.baseDn || '').trim();
    if (!name) return sendError(res, 400, 'name required');
    if (!url) return sendError(res, 400, 'url required');
    if (!baseDn) return sendError(res, 400, 'baseDn required');

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return sendError(res, 400, 'url must be a valid ldaps:// URL');
    }
    if (!['ldaps:', 'ldap:'].includes(parsed.protocol))
      return sendError(res, 400, 'url scheme must be ldaps: (or ldap: with verifyTls false)');

    // Reject a bad filter before it can ever reach a directory server.
    const userFilter = String(b?.userFilter || '(objectClass=person)');
    try {
      parseFilter(userFilter);
    } catch (e) {
      return sendError(res, 400, e.message);
    }

    const verifyTls = b?.verifyTls === false ? 0 : 1;
    if (parsed.protocol === 'ldap:' && verifyTls) {
      // "Never silently fall back to plaintext." This is not silent: it is a 400
      // naming the exact opt-out.
      return sendError(res, 400, 'ldap:// carries the bind password in clear text. Use ldaps://, or set verifyTls false to accept that explicitly.');
    }
    if (verifyTls === 0) {
      console.warn(JSON.stringify({ lvl: 'warn', msg: 'directory source created with TLS verification DISABLED', url, name }));
    }

    let passwordEnc = null;
    let passwordHint = null;
    if (b?.bindPassword) {
      try {
        passwordEnc = encryptSecret(b.bindPassword);
        passwordHint = hint(b.bindPassword);
      } catch (e) {
        return sendError(res, e.status || 500, redact(e.message, b.bindPassword));
      }
    }

    const ins = await db.run(
      insertReturning(
        `INSERT INTO directory_sources (name, url, bind_dn, bind_password_enc, base_dn, user_filter,
             verify_tls, ca_path, enabled, page_size, max_entries, timeout_ms, created_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`
      ),
      [name, url, b?.bindDn ?? null, passwordEnc, baseDn, userFilter, verifyTls, b?.caPath ?? null,
        b?.enabled === false ? 0 : 1,
        Math.min(Number(b?.pageSize) || 500, MAX_PAGE_SIZE),
        Math.min(Number(b?.maxEntries) || 50000, MAX_ENTRIES),
        Math.min(Number(b?.timeoutMs) || DEFAULT_TIMEOUT_MS, 120000),
        user?.id ?? null, nowIso()]
    );
    await audit(user, 'directory-sync.source.create', String(ins.lastID),
      { name, url, baseDn, verifyTls: !!verifyTls, hasPassword: !!passwordEnc }, null);
    const row = await loadSource(ins.lastID);
    sendJson(res, 201, { ...publicSource(row), passwordHint });
  });

  r.get('/api/directory-sync/sources', async ({ res }) => {
    const rows = await db.all(
      `SELECT s.*, (SELECT MAX(started_at) FROM directory_sync_runs r WHERE r.source_id = s.id) AS last_run_at
         FROM directory_sources s ORDER BY s.name`
    );
    sendJson(res, 200, {
      items: rows.map(publicSource),
      total: rows.length,
      keyConfigured: !!process.env.DIRECTORY_KEY,
    });
  });

  r.get('/api/directory-sync/sources/:id', async ({ res, params }) => {
    const row = await loadSource(params.id);
    if (!row) return sendError(res, 404, 'directory source not found');
    sendJson(res, 200, {
      source: publicSource(row),
      runs: await db.all(
        'SELECT id, started_at, finished_at, mode, status, entries_read, inserted, updated, disabled, unchanged, truncated, duration_ms, error FROM directory_sync_runs WHERE source_id = $1 ORDER BY id DESC LIMIT 20',
        [params.id]
      ),
    });
  });

  r.patch('/api/directory-sync/sources/:id', async ({ req, res, user, params }) => {
    if (requireAdmin(res, user, 'directory source management')) return;
    const row = await loadSource(params.id);
    if (!row) return sendError(res, 404, 'directory source not found');
    const b = await readBody(req);

    const sets = [];
    const vals = [];
    const str = (col, v) => { sets.push(col); vals.push(v); };
    if (b.name !== undefined) { const v = String(b.name || '').trim(); if (!v) return sendError(res, 400, 'name cannot be empty'); str('name', v); }
    if (b.url !== undefined) { const v = String(b.url || '').trim(); if (!v) return sendError(res, 400, 'url cannot be empty'); str('url', v); }
    if (b.baseDn !== undefined) { const v = String(b.baseDn || '').trim(); if (!v) return sendError(res, 400, 'baseDn cannot be empty'); str('base_dn', v); }
    if (b.bindDn !== undefined) str('bind_dn', b.bindDn || null);
    if (b.caPath !== undefined) str('ca_path', b.caPath || null);
    if (b.enabled !== undefined) str('enabled', b.enabled ? 1 : 0);
    if (b.verifyTls !== undefined) str('verify_tls', b.verifyTls ? 1 : 0);
    if (b.pageSize !== undefined) str('page_size', Math.min(Number(b.pageSize) || 500, MAX_PAGE_SIZE));
    if (b.maxEntries !== undefined) str('max_entries', Math.min(Number(b.maxEntries) || 50000, MAX_ENTRIES));
    if (b.timeoutMs !== undefined) str('timeout_ms', Math.min(Number(b.timeoutMs) || DEFAULT_TIMEOUT_MS, 120000));
    if (b.userFilter !== undefined) {
      try { parseFilter(String(b.userFilter)); } catch (e) { return sendError(res, 400, e.message); }
      str('user_filter', String(b.userFilter));
    }
    let passwordHint = null;
    if (b.bindPassword) {
      try {
        passwordHint = hint(b.bindPassword);
        str('bind_password_enc', encryptSecret(b.bindPassword));
      } catch (e) {
        return sendError(res, e.status || 500, redact(e.message, b.bindPassword));
      }
    }
    if (!sets.length) return sendError(res, 400, 'no updatable fields');
    await db.run(
      `UPDATE directory_sources SET ${sets.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = $${sets.length + 1} WHERE id = $${sets.length + 2}`,
      [...vals, nowIso(), params.id]
    );
    await audit(user, 'directory-sync.source.update', String(params.id),
      { fields: sets.filter((s) => s !== 'bind_password_enc'), passwordChanged: !!b.bindPassword }, null);
    const updated = await loadSource(params.id);
    sendJson(res, 200, { ...publicSource(updated), passwordHint });
  });

  r.delete('/api/directory-sync/sources/:id', async ({ res, user, params }) => {
    if (requireAdmin(res, user, 'directory source management')) return;
    const row = await loadSource(params.id);
    if (!row) return sendError(res, 404, 'directory source not found');
    // ad_users.source_id is ON DELETE SET NULL, so removing a source leaves the
    // users it imported in place and merely marks them as no longer
    // source-owned. Deleting the people is not this route's decision to make.
    await db.run('DELETE FROM directory_sources WHERE id = $1', [params.id]);
    await audit(user, 'directory-sync.source.delete', String(params.id), { name: row.name }, null);
    sendJson(res, 200, { ok: true, note: 'imported users were retained and marked as no longer source-owned' });
  });

  // ---- two-phase: preview, then apply ------------------------------------

  r.post('/api/directory-sync/preview', async ({ req, res, user }) => {
    if (requireAdmin(res, user, 'directory sync')) return;
    const b = await readBody(req);
    const source = await loadSource(b?.sourceId);
    if (!source) return sendError(res, 404, 'directory source not found');
    try {
      sendJson(res, 200, await computeDiff(source, { apply: false, user }));
    } catch (e) {
      await recordFailure(source.id, e, user);
      throw e;
    }
  });

  // GET form returns the stored last preview, so an operator can look at a diff
  // again without re-running it against the directory.
  r.get('/api/directory-sync/preview', async ({ res, query }) => {
    const sourceId = query.get('sourceId');
    const row = await db.get(
      `SELECT * FROM directory_sync_runs
        WHERE mode = 'preview' ${sourceId ? 'AND source_id = $1' : ''}
        ORDER BY id DESC LIMIT 1`,
      sourceId ? [sourceId] : []
    );
    if (!row) return sendError(res, 404, 'no stored preview yet; run POST /api/directory-sync/preview first');
    sendJson(res, 200, { ...row, detail: safeParse(row.detail) });
  });

  r.post('/api/directory-sync/sources/:id/sync', async ({ req, res, user, params }) => {
    if (requireAdmin(res, user, 'directory sync')) return;
    const source = await loadSource(params.id);
    if (!source) return sendError(res, 404, 'directory source not found');
    try {
      sendJson(res, 200, await computeDiff(source, { apply: true, user }));
    } catch (e) {
      await recordFailure(source.id, e, user);
      throw e;
    }
  });
}

// Background entry point. Call it from the tick in server.js's
// startBackgroundWork(), alongside evaluateAlerts().
//
// Sequential on purpose: db.tx() on the sqlite driver is a single global
// transaction, so two overlapping syncs would fail with "cannot start a
// transaction within a transaction" rather than queue.
export async function syncAllDirectorySources() {
  const sources = await db.all('SELECT * FROM directory_sources WHERE enabled = 1 ORDER BY id');
  const out = [];
  for (const source of sources) {
    const started = Date.now();
    try {
      const r = await computeDiff(source, { apply: true, user: null });
      out.push({ id: source.id, name: source.name, ok: true, ...r, durationMs: Date.now() - started });
    } catch (e) {
      const message = redact(e?.message, null);
      await recordFailure(source.id, e, null);
      out.push({ id: source.id, name: source.name, ok: false, error: message, durationMs: Date.now() - started });
    }
  }
  return out;
}

function safeParse(v) {
  if (v == null) return null;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
}

export { describeResult };