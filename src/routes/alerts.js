// Alerting, reporting, user/group directory and remote-control sessions.
//
// Alert dedup is the part worth reading: an "offline" rule must not produce one
// alert per poll per machine. Each rule carries a dedupe_key template, and firing
// checks whether an identical un-acknowledged alert already exists inside the
// rule's repeat window. Acknowledging (or the condition clearing) re-arms it.

import { db, nowIso, insertReturning, likeEscape, like, forUpdate } from '../db.js';
import { audit, ROLES } from '../auth.js';
import { sendJson, sendError, readBody } from '../http.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const SEVERITIES = ['info', 'warning', 'critical'];
const RULE_KINDS = ['offline', 'disk_low', 'agent_old', 'patch_missing', 'policy_fail', 'job_failed'];

export function registerAlertRoutes(r) {
  r.get('/api/alert-rules', async ({ res }) => {
    const items = await db.all('SELECT * FROM alert_rules ORDER BY name');
    sendJson(res, 200, {
      items,
      total: Number((await db.get('SELECT COUNT(*) AS n FROM alert_rules'))?.n || 0),
    });
  });

  r.post('/api/alert-rules', async ({ req, res, user }) => {
    if (!ROLES[user?.role] || ROLES[user.role] < ROLES.admin)
      return sendError(res, 403, 'alert rule management requires the admin role');
    const b = await readBody(req);
    const name = String(b?.name || '').trim();
    if (!name) return sendError(res, 400, 'name required');
    if (!RULE_KINDS.includes(b?.kind)) return sendError(res, 400, `kind must be one of: ${RULE_KINDS.join(', ')}`);
    const severity = b?.severity || 'warning';
    if (!SEVERITIES.includes(severity)) return sendError(res, 400, `severity must be one of: ${SEVERITIES.join(', ')}`);
    const ins = await db.run(
      insertReturning(
        `INSERT INTO alert_rules (name, kind, severity, enabled, config, dedupe_key, repeat_hours, created_at, updated_at)
         VALUES ($1,$2,$3,1,$4,$5,$6,$7,$7) RETURNING id`
      ),
      [name, b.kind, severity, JSON.stringify(b.config || {}), b.dedupeKey ?? defaultDedupeKey(b.kind),
       Math.min(Number(b.repeatHours) || 24, 720), nowIso()]
    );
    await audit(user, 'alert-rule.create', name, { kind: b.kind }, null);
    sendJson(res, 201, await db.get('SELECT * FROM alert_rules WHERE id = $1', [ins.lastID]));
  });

  r.patch('/api/alert-rules/:id', async ({ req, res, user, params }) => {
    if (!ROLES[user?.role] || ROLES[user.role] < ROLES.admin)
      return sendError(res, 403, 'alert rule management requires the admin role');
    const b = await readBody(req);
    const sets = [];
    const vals = [];
    if (b.enabled !== undefined) { sets.push('enabled'); vals.push(b.enabled ? 1 : 0); }
    if (b.severity !== undefined) {
      if (!SEVERITIES.includes(b.severity)) return sendError(res, 400, 'invalid severity');
      sets.push('severity'); vals.push(b.severity);
    }
    if (b.repeatHours !== undefined) { sets.push('repeat_hours'); vals.push(Math.min(Number(b.repeatHours) || 24, 720)); }
    if (b.config !== undefined) { sets.push('config'); vals.push(JSON.stringify(b.config)); }
    if (!sets.length) return sendError(res, 400, 'no updatable fields');
    await db.run(
      `UPDATE alert_rules SET ${sets.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = $${sets.length + 1} WHERE id = $${sets.length + 2}`,
      [...vals, nowIso(), params.id]
    );
    sendJson(res, 200, await db.get('SELECT * FROM alert_rules WHERE id = $1', [params.id]));
  });

  r.delete('/api/alert-rules/:id', async ({ res, user, params }) => {
    if (!ROLES[user?.role] || ROLES[user.role] < ROLES.admin)
      return sendError(res, 403, 'alert rule management requires the admin role');
    await db.run('DELETE FROM alert_rules WHERE id = $1', [params.id]);
    await audit(user, 'alert-rule.delete', params.id, null, null);
    sendJson(res, 200, { ok: true });
  });

  r.get('/api/alerts', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const open = query.get('open');
    const where = open === '1' ? 'WHERE a.acked = 0' : '';
    sendJson(res, 200, {
      items: await db.all(
        `SELECT a.*, c.hostname FROM alerts a LEFT JOIN computers c ON c.id = a.computer_id
          ${where} ORDER BY a.created_at DESC LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      total: Number((await db.get(`SELECT COUNT(*) AS n FROM alerts a ${where}`))?.n || 0),
      openCount: Number((await db.get('SELECT COUNT(*) AS n FROM alerts WHERE acked = 0'))?.n || 0),
      limit,
      offset,
    });
  });

  r.post('/api/alerts/:id/ack', async ({ req, res, user, params }) => {
    const row = await db.get('SELECT * FROM alerts WHERE id = $1', [params.id]);
    if (!row) return sendError(res, 404, 'alert not found');
    if (row.acked) return sendJson(res, 200, row);
    await db.run('UPDATE alerts SET acked = 1, acked_by = $1, acked_at = $2 WHERE id = $3',
      [user?.id ?? null, nowIso(), params.id]);
    await audit(user, 'alert.ack', params.id, null, null);
    sendJson(res, 200, await db.get('SELECT * FROM alerts WHERE id = $1', [params.id]));
  });

  // Test-fire an alert without waiting for the condition. Useful for verifying a
  // rule end-to-end during rollout, and for confirming the notification path works.
  r.post('/api/alerts/test', async ({ req, res, user }) => {
    if (!ROLES[user?.role] || ROLES[user.role] < ROLES.admin)
      return sendError(res, 403, 'requires the admin role');
    const b = await readBody(req);
    const alert = await fireAlert({
      ruleId: null,
      kind: 'test',
      severity: b?.severity || 'info',
      message: String(b?.message || 'Test alert'),
      computerId: null,
      dedupeKey: null,
    });
    sendJson(res, 201, alert);
  });

  // ---- reporting ---------------------------------------------------------

  r.get('/api/reports/dashboard', async ({ res }) => {
    const now = Date.now();
    const dayAgo = new Date(now - 86400000).toISOString();
    const online = await db.get(
      `SELECT COUNT(*) AS n FROM computers WHERE decommissioned_at IS NULL AND last_seen > $1`,
      [dayAgo]
    );
    const total = await db.get('SELECT COUNT(*) AS n FROM computers WHERE decommissioned_at IS NULL');
    sendJson(res, 200, {
      machines: {
        total: Number(total?.n || 0),
        seenLast24h: Number(online?.n || 0),
        offline: Math.max(Number(total?.n || 0) - Number(online?.n || 0), 0),
      },
      openAlerts: Number((await db.get('SELECT COUNT(*) AS n FROM alerts WHERE acked = 0'))?.n || 0),
      criticalAlerts: Number(
        (await db.get("SELECT COUNT(*) AS n FROM alerts WHERE acked = 0 AND severity = 'critical'"))?.n || 0
      ),
      jobs: await db.all('SELECT state, COUNT(*) AS n FROM job_queue GROUP BY state'),
      deployments: await db.all(
        `SELECT t.status, COUNT(*) AS n FROM deployment_targets t GROUP BY t.status`
      ),
      patches: await db.all('SELECT status, COUNT(*) AS n FROM patch_targets GROUP BY status'),
      topSoftware: await db.all(
        `SELECT t.name, c.hosts_count FROM software_title_counts c
           JOIN software_titles t ON t.id = c.title_id ORDER BY c.hosts_count DESC LIMIT 10`
      ),
      groups: await db.all(
        `SELECT g.name, COUNT(m.computer_id) AS n FROM dynamic_groups g
           LEFT JOIN dynamic_group_members m ON m.group_id = g.id
          GROUP BY g.id, g.name ORDER BY n DESC LIMIT 10`
      ),
    });
  });

  r.get('/api/reports/audit', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 200, 2000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    sendJson(res, 200, {
      items: await db.all(
        'SELECT * FROM audit_log ORDER BY created_at DESC LIMIT $1 OFFSET $2',
        [limit, offset]
      ),
      total: Number((await db.get('SELECT COUNT(*) AS n FROM audit_log'))?.n || 0),
      limit,
      offset,
    });
  });
}

function defaultDedupeKey(kind) {
  switch (kind) {
    case 'offline': return 'offline:{computer_id}';
    case 'disk_low': return 'disk_low:{computer_id}';
    case 'agent_old': return 'agent_old:{computer_id}';
    case 'patch_missing': return 'patch_missing:{computer_id}:{patch_id}';
    case 'policy_fail': return 'policy_fail:{computer_id}:{rule_id}';
    case 'job_failed': return 'job_failed:{computer_id}:{kind}';
    default: return null;
  }
}

// Insert an alert unless an identical one is already open inside the repeat window.
// Fire an alert, or report the open one it deduplicates against.
//
// The dedupe check and the insert were two separate statements. Under sqlite the global
// write lock hid the gap; on postgres a rule that evaluates many machines concurrently
// could read "no duplicate" for the same dedupe_key twice and insert two identical open
// rows. Nothing caught it: alerts.dedupe_key is a plain index, not a unique constraint,
// so the database could not arbitrate either.
//
// Moving the NOT EXISTS into the INSERT does NOT fix it, which is worth recording because
// it looks like it should. Under READ COMMITTED each statement gets its snapshot when it
// starts, so eight inserts that begin before any of them commits all see an empty table
// and all proceed. Verified: that version still let all 8 through.
//
// What works is taking a row lock first. SELECT ... FOR UPDATE on the rule row serializes
// every fire for that rule; a second caller blocks, and when it resumes postgres re-reads
// the row with a fresh snapshot, so it now sees the winner's committed alert and dedupes
// against it. The lock is held for one transaction, not the whole evaluation pass, and
// db.tx() already retries 40P01/40001, so concurrent evaluation cannot turn into a failure.
export async function fireAlert({ ruleId, kind, severity, message, computerId, dedupeKey }) {
  if (dedupeKey && ruleId) {
    return db.tx(async (t) => {
      // Serialize per rule. This both reads repeat_hours and takes the lock. The suffix
      // is emitted for postgres only; sqlite already holds a global write lock.
      const rule = await t.get(
        `SELECT repeat_hours FROM alert_rules WHERE id = $1${forUpdate()}`,
        [ruleId]
      );
      const windowStart = new Date(
        Date.now() - (Number(rule?.repeat_hours) || 24) * 3600000
      ).toISOString();

      // Scoped to the rule. The key alone was NOT enough: defaultDedupeKey('disk_low')
      // is `disk_low:{computer_id}` for every disk_low rule, so two rules with
      // different thresholds and severities produced the SAME key, and whichever
      // fired first silently suppressed the other forever while its alert stayed
      // unacked. Observed live: rule 1 (10GB) fired on this machine at 03:40, so a
      // second rule at 999999999GB could never alert on it — the stricter rule was
      // exactly the one made unreachable. Dedupe is meant to stop one rule repeating
      // itself, not to let rules censor each other.
      const dupe = await t.get(
        `SELECT id FROM alerts
          WHERE dedupe_key = $1 AND rule_id = $2 AND acked = 0 AND created_at > $3
          ORDER BY id DESC LIMIT 1`,
        [dedupeKey, ruleId, windowStart]
      );
      if (dupe) return { id: dupe.id, deduplicated: true };

      const ins = await t.run(
        insertReturning(
          `INSERT INTO alerts (rule_id, severity, kind, message, computer_id, dedupe_key, acked, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,0,$7) RETURNING id`
        ),
        [ruleId, severity, kind, message, computerId ?? null, dedupeKey, nowIso()]
      );
      await t.run('UPDATE alert_rules SET last_fired_at = $1 WHERE id = $2', [nowIso(), ruleId]);
      return { id: ins.lastID, deduplicated: false };
    });
  }
  const ins = await db.run(
    insertReturning(
      `INSERT INTO alerts (rule_id, severity, kind, message, computer_id, dedupe_key, acked, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,0,$7) RETURNING id`
    ),
    [ruleId ?? null, severity, kind, message, computerId ?? null, dedupeKey ?? null, nowIso()]
  );
  if (ruleId) await db.run('UPDATE alert_rules SET last_fired_at = $1 WHERE id = $2', [nowIso(), ruleId]);
  return { id: ins.lastID, deduplicated: false };
}

// ---- evaluation ----------------------------------------------------------

// Evaluate every enabled rule against current state. Safe to call on a timer; the
// dedupe window is what stops it from producing thousands of rows.
export async function evaluateAlerts() {
  const rules = await db.all('SELECT * FROM alert_rules WHERE enabled = 1');
  let fired = 0;
  let resolved = 0;
  for (const rule of rules) {
    const config = safeParse(rule.config) || {};
    switch (rule.kind) {
      case 'offline': {
        const minutes = Number(config.offlineAfterMinutes) || 30;
        const cutoff = new Date(Date.now() - minutes * 60000).toISOString();
        // `last_seen` is the ground truth here, NOT the status column. Selecting on
        // status='online' would mean the first evaluation flips the machine to
        // 'offline' and every later evaluation skips it — the alert could then never
        // fire again, even after an operator acknowledged it. status is a cached
        // display value derived from last_seen; deriving it twice is what breaks.
        const stale = await db.all(
          `SELECT id, hostname, last_seen FROM computers
            WHERE decommissioned_at IS NULL
              AND (last_seen IS NULL OR last_seen < $1)`,
          [cutoff]
        );
        for (const c of stale) {
          const r = await fireAlert({
            ruleId: rule.id, kind: 'offline', severity: rule.severity,
            message: `${c.hostname} has not checked in for ${minutes} minutes`,
            computerId: c.id,
            dedupeKey: renderDedupe(rule.dedupe_key, { computer_id: c.id }),
          });
          if (!r.deduplicated) fired++;
        }
        // Machines that came back must have their open alert resolved, not left open.
        // Otherwise a machine that goes offline, recovers, and goes offline again is
        // silenced forever by its own stale un-acknowledged row.
        const recovered = await db.all(
          `SELECT id FROM computers
            WHERE decommissioned_at IS NULL AND (last_seen IS NULL OR last_seen >= $1)`,
          [cutoff]
        );
        for (const c of recovered) {
          const key = renderDedupe(rule.dedupe_key, { computer_id: c.id });
          if (!key) continue;
          const ackedByRecovery = await db.run(
            'DELETE FROM alerts WHERE kind = $1 AND computer_id = $2 AND dedupe_key = $3 AND acked = 0',
            ['offline', c.id, key]
          );
          if (ackedByRecovery.changes) resolved += ackedByRecovery.changes;
        }
        // Status is NOT updated here. markOfflineAgents() in server.js owns the
        // online/overdue/offline ladder and runs earlier in the same background tick;
        // a second writer that only knows the binary online/offline pair would clobber
        // the overdue tier this feature depends on.
        break;
      }
      case 'disk_low': {
        const threshold = Number(config.minimumFreeGb) || 10;
        const low = await db.all(
          'SELECT id, hostname, disk_gb FROM computers WHERE decommissioned_at IS NULL AND disk_gb IS NOT NULL AND disk_gb < $1',
          [threshold]
        );
        for (const c of low) {
          const r = await fireAlert({
            ruleId: rule.id, kind: 'disk_low', severity: rule.severity,
            message: `${c.hostname} has ${c.disk_gb}GB free, below the ${threshold}GB threshold`,
            computerId: c.id,
            dedupeKey: renderDedupe(rule.dedupe_key, { computer_id: c.id }),
          });
          if (!r.deduplicated) fired++;
        }
        break;
      }
      case 'agent_old': {
        const days = Number(config.days) || 30;
        const cutoff = new Date(Date.now() - days * 86400000).toISOString();
        const old = await db.all(
          `SELECT id, hostname, os_version FROM computers
            WHERE decommissioned_at IS NULL AND os_version IS NOT NULL AND os_version < $1`,
          [cutoff.slice(0, 10)]
        );
        for (const c of old) {
          const r = await fireAlert({
            ruleId: rule.id, kind: 'agent_old', severity: rule.severity,
            message: `${c.hostname} reports OS build ${c.os_version}, older than ${days} days`,
            computerId: c.id,
            dedupeKey: renderDedupe(rule.dedupe_key, { computer_id: c.id }),
          });
          if (!r.deduplicated) fired++;
        }
        break;
      }
      case 'job_failed': {
        const failures = await db.all(
          `SELECT computer_id, kind, COUNT(*) AS n FROM job_queue
            WHERE state = 'failed' AND attempts >= max_attempts GROUP BY computer_id, kind`
        );
        for (const f of failures) {
          const c = await db.get('SELECT hostname FROM computers WHERE id = $1', [f.computer_id]);
          const r = await fireAlert({
            ruleId: rule.id, kind: 'job_failed', severity: rule.severity,
            message: `${c?.hostname || `machine ${f.computer_id}`}: ${f.n} ${f.kind} job(s) failed permanently`,
            computerId: f.computer_id,
            dedupeKey: renderDedupe(rule.dedupe_key, { computer_id: f.computer_id, kind: f.kind }),
          });
          if (!r.deduplicated) fired++;
        }
        break;
      }
      case 'patch_missing': {
        const failing = await db.all(
          `SELECT t.computer_id, t.patch_id, c.hostname, p.kb
             FROM patch_targets t JOIN computers c ON c.id = t.computer_id JOIN patches p ON p.id = t.patch_id
            WHERE t.status = 'failed'`
        );
        for (const f of failing) {
          const r = await fireAlert({
            ruleId: rule.id, kind: 'patch_missing', severity: rule.severity,
            message: `${f.hostname} failed to install ${f.kb}`,
            computerId: f.computer_id,
            dedupeKey: renderDedupe(rule.dedupe_key, { computer_id: f.computer_id, patch_id: f.patch_id }),
          });
          if (!r.deduplicated) fired++;
        }
        break;
      }
      case 'policy_fail': {
        // Only the statuses an operator would call a failure; no_answer is reported
        // separately by the compliance view rather than as an alert, because a
        // machine being offline is an inventory problem, not a policy problem.
        const failing = await db.all(
          `SELECT DISTINCT e.computer_id, e.rule_id, c.hostname, p.name AS policy_name, e.status, e.reason
             FROM policy_evaluations e
             JOIN computers c ON c.id = e.computer_id
             JOIN policy_rules pr ON pr.id = e.rule_id
             JOIN policies p ON p.id = pr.policy_id
            WHERE e.status IN ('missing','unexpected','non_compliant','error') AND pr.enabled = 1`
        );
        for (const f of failing) {
          const r = await fireAlert({
            ruleId: rule.id, kind: 'policy_fail', severity: rule.severity,
            message: `${f.hostname}: ${f.policy_name} is ${f.status} — ${f.reason || 'no reason recorded'}`,
            computerId: f.computer_id,
            dedupeKey: renderDedupe(rule.dedupe_key, { computer_id: f.computer_id, rule_id: f.rule_id }),
          });
          if (!r.deduplicated) fired++;
        }
        break;
      }
      default:
        break;
    }
  }
  return { rules: rules.length, fired, resolved };
}

function renderDedupe(template, vars) {
  if (!template) return null;
  return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? '' : String(vars[k])));
}

function safeParse(text) {
  if (!text) return null;
  try {
    return typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    return null;
  }
}

// ---- users & groups ------------------------------------------------------

export function registerDirectoryRoutes(r) {
  r.get('/api/directory/users', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const q = (query.get('q') || '').trim();
    const where = q
      ? `WHERE ${['sam', 'display_name', 'mail'].map((c) => like(c, '$1')).join(' OR ')}`
      : '';
    const params = q ? [`%${likeEscape(q)}%`] : [];
    sendJson(res, 200, {
      items: await db.all(
        `SELECT u.*, (SELECT COUNT(*) FROM ad_group_members m WHERE m.ad_user_id = u.id) AS group_count
           FROM ad_users u ${where} ORDER BY u.sam, u.display_name LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      total: Number((await db.get(`SELECT COUNT(*) AS n FROM ad_users ${where}`, params))?.n || 0),
      limit,
      offset,
    });
  });

  r.get('/api/directory/groups', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    sendJson(res, 200, {
      items: await db.all(
        `SELECT g.*, (SELECT COUNT(*) FROM ad_group_members m WHERE m.group_id = g.id) AS member_count
           FROM ad_groups g ORDER BY g.name LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      total: Number((await db.get('SELECT COUNT(*) AS n FROM ad_groups'))?.n || 0),
      limit,
      offset,
    });
  });

  r.get('/api/directory/groups/:id', async ({ res, params }) => {
    const g = await db.get('SELECT * FROM ad_groups WHERE id = $1', [params.id]);
    if (!g) return sendError(res, 404, 'group not found');
    sendJson(res, 200, {
      group: g,
      members: await db.all(
        `SELECT u.* FROM ad_group_members m JOIN ad_users u ON u.id = m.ad_user_id
          WHERE m.group_id = $1 ORDER BY u.sam`,
        [params.id]
      ),
    });
  });

  r.post('/api/directory/groups', async ({ req, res, user }) => {
    const b = await readBody(req);
    const dn = String(b?.dn || '').trim();
    if (!dn) return sendError(res, 400, 'dn required');
    if (await db.get('SELECT id FROM ad_groups WHERE dn = $1', [dn]))
      return sendError(res, 409, 'group already exists');
    const ins = await db.run(
      insertReturning('INSERT INTO ad_groups (dn, name, synced_at) VALUES ($1,$2,$3) RETURNING id'),
      [dn, b.name ?? dn, nowIso()]
    );
    await audit(user, 'directory.group.create', dn, null, null);
    sendJson(res, 201, await db.get('SELECT * FROM ad_groups WHERE id = $1', [ins.lastID]));
  });

  r.delete('/api/directory/groups/:id', async ({ res, user, params }) => {
    await db.run('DELETE FROM ad_groups WHERE id = $1', [params.id]);
    await audit(user, 'directory.group.delete', params.id, null, null);
    sendJson(res, 200, { ok: true });
  });

  // ---- remote sessions ---------------------------------------------------

  // Session authorization is the whole of remote control, so it is explicit and
  // narrow: an operator must be an admin, must name the machine, and must say
  // whether they are taking control or only watching. Attended sessions additionally
  // require a consent token from the target machine before the agent will act.
  r.post('/api/remote-sessions', async ({ req, res, user }) => {
    if (!user || user.role !== 'admin')
      return sendError(res, 403, 'remote sessions require the admin role');
    const b = await readBody(req);
    const computer = await db.get(
      'SELECT id, hostname FROM computers WHERE id = $1 AND decommissioned_at IS NULL',
      [b?.computerId]
    );
    if (!computer) return sendError(res, 400, 'computerId is not a known active machine');
    const mode = b?.mode || 'view';
    if (!['view', 'control'].includes(mode)) return sendError(res, 400, 'mode must be view or control');
    const consent = mode === 'control' ? 'attended' : (b?.consent || 'unattended');

    const token = randomBytes(32).toString('hex');
    const ins = await db.run(
      insertReturning(
        // created_at is what sweepRemoteSessions ages a pending request by. Without it
        // the row has no timestamp at all and can never be expired.
        `INSERT INTO remote_sessions (computer_id, admin_id, mode, consent, status, session_token, notes, created_at)
         VALUES ($1,$2,$3,$4,'requested',$5,$6,$7) RETURNING id`
      ),
      [b.computerId, user.id, mode, consent, token, b?.notes ?? null, nowIso()]
    );
    await audit(user, 'remote-session.request', String(ins.lastID), { computer: computer.hostname, mode, consent }, null);
    sendJson(res, 201, {
      id: ins.lastID,
      status: 'requested',
      sessionToken: token,
      message: 'The agent will pick this session up on its next poll.',
    });
  });

  r.get('/api/remote-sessions', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const where = query.get('status') ? 'WHERE s.status = $3' : '';
    const params = [limit, offset, query.get('status')].filter((v) => v !== null);
    sendJson(res, 200, {
      items: await db.all(
        // consented_at is what separates "the session is open" from "the person at the
        // machine said yes". Without it in the payload the console shows a live
        // control session that silently refuses every keystroke.
        `SELECT s.id, s.computer_id, s.mode, s.consent, s.status, s.consented_at, s.started_at, s.ended_at, s.end_reason,
                c.hostname, u.username AS admin
           FROM remote_sessions s JOIN computers c ON c.id = s.computer_id JOIN users u ON u.id = s.admin_id
          ${where} ORDER BY s.id DESC LIMIT $1 OFFSET $2`,
        params
      ),
      limit,
      offset,
    });
  });

  r.post('/api/remote-sessions/:id/end', async ({ req, res, user, params }) => {
    const b = await readBody(req);
    const row = await db.get('SELECT * FROM remote_sessions WHERE id = $1', [params.id]);
    if (!row) return sendError(res, 404, 'session not found');
    if (['ended', 'denied'].includes(row.status)) return sendJson(res, 200, row);
    await db.run(
      `UPDATE remote_sessions SET status = 'ended', ended_at = $1, end_reason = $2 WHERE id = $3`,
      [nowIso(), b?.reason || 'ended by operator', params.id]
    );
    await audit(user, 'remote-session.end', params.id, { reason: b?.reason }, null);
    sendJson(res, 200, await db.get('SELECT * FROM remote_sessions WHERE id = $1', [params.id]));
  });

  // Agent-facing: list sessions offered to this machine, and let the machine accept.
  r.get('/api/agent/remote-sessions', async ({ res, agent }) => {
    sendJson(res, 200, {
      // session_token ships here because it IS the credential the machine must
      // present to answer — /state and /relay both compare it. Withholding it would
      // make an offered session unanswerable, and the console's "waiting for consent"
      // state would be permanent.
      items: await db.all(
        `SELECT s.id, s.mode, s.consent, s.status, s.session_token, u.username AS admin, u.display_name
           FROM remote_sessions s JOIN users u ON u.id = s.admin_id
          WHERE s.computer_id = $1 AND s.status = 'requested' ORDER BY s.id`,
        [agent.computerId]
      ),
    });
  });

  r.post('/api/agent/remote-sessions/:id/state', async ({ req, res, agent, params }) => {
    const b = await readBody(req);
    const state = String(b?.state || '');
    if (!['active', 'denied', 'ended'].includes(state))
      return sendError(res, 400, 'state must be active, denied or ended');
    const row = await db.get(
      'SELECT * FROM remote_sessions WHERE id = $1 AND computer_id = $2',
      [params.id, agent.computerId]
    );
    if (!row) return sendError(res, 404, 'session not found');
    // The machine answers with the token it was given when the session was created.
    // Without the comparison, any enrolled agent on any machine could mark a session
    // active or deny it by guessing an id — the status column was writable by
    // anything holding a valid credential for a *different* computer.
    const presented = String(req.headers['x-session-token'] || '');
    const expected = String(row.session_token || '');
    if (presented.length !== expected.length
      || !timingSafeEqual(Buffer.from(presented), Buffer.from(expected))) {
      return sendError(res, 403, 'session token does not match');
    }
    const now = nowIso();
    await db.run(
      `UPDATE remote_sessions SET status = $1, started_at = CASE WHEN $1 = 'active' THEN $2 ELSE started_at END,
              consented_at = CASE WHEN $1 = 'active' THEN $2 ELSE consented_at END,
              ended_at = CASE WHEN $1 IN ('active','denied','ended') THEN $2 ELSE NULL END,
              end_reason = CASE WHEN $1 = 'denied' THEN 'declined on the machine' ELSE end_reason END
        WHERE id = $3`,
      [state, now, params.id]
    );
    await audit(null, `remote-session.${state}`, params.id, { mode: row.mode, consent: row.consent }, null);
    sendJson(res, 200, { ok: true });
  });
}

// A remote session had exactly two exits before this: the machine answered, or an
// operator pressed End. Neither happens on their own, so every session an operator
// opened and then walked away from sat in 'requested' (or 'active') forever. The
// in-memory reapStaleRelays() closes the operator's stream but never touches the row,
// so the console kept listing a session that no machine would ever answer -- and
// metrics.js counts remote_sessions_active, so it read as live work.
//
// The agent polls for 'requested' work every heartbeat, so a request nobody answered
// is dead on arrival: the window only has to clear one missed poll plus the network
// being briefly down, not a human deciding.
const SESSION_REQUEST_TTL_S = 900;
const SESSION_ACTIVE_TTL_S = 3600;

// Rows created before created_at existed cannot be dated. Expiring them on a guess
// would close sessions that may have been requested seconds ago, so they are left
// alone -- an undated row is a known-unknown, and the operator's End button still
// works on it.
export async function sweepRemoteSessions() {
  const now = Date.now();
  const out = { expired: [], unreachable: [], skippedUndated: 0 };

  const rows = await db.all(
    `SELECT id, status, created_at, started_at FROM remote_sessions
      WHERE status IN ('requested','active') ORDER BY id LIMIT 200`
  );

  for (const s of rows) {
    const ref = s.status === 'requested' ? s.created_at : s.started_at;
    if (!ref) { out.skippedUndated++; continue; }
    const at = new Date(ref).getTime();
    if (!Number.isFinite(at)) { out.skippedUndated++; continue; }

    const ttlS = s.status === 'requested' ? SESSION_REQUEST_TTL_S : SESSION_ACTIVE_TTL_S;
    if (now - at < ttlS * 1000) continue;

    // Guarded on the status it just read, so a machine answering during this sweep
    // cannot have its session closed out from under it.
    const reason = s.status === 'requested' ? 'expired unanswered' : 'agent-unreachable';
    const done = await db.run(
      `UPDATE remote_sessions SET status = 'ended', ended_at = $1, end_reason = $2
        WHERE id = $3 AND status = $4`,
      [nowIso(), reason, s.id, s.status]
    );
    if (!done.changes) continue;
    // audit takes (user, action, target, detail, meta) and a null user is the
    // system's own action, same as the agent-side state report uses.
    await audit(null, 'remote-session.expire', s.id, { reason, was: s.status }, null);
    (s.status === 'requested' ? out.expired : out.unreachable).push(Number(s.id));
  }
  return out;
}
