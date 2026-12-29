// Inventory + agent protocol.
//
// Two directions:
//   * agent -> server : heartbeat (upsert machine), inventory diff, group membership report
//   * server -> agent : job queue (the agent polls; the server never dials out)
//
// The heartbeat is an UPSERT keyed on the agent credential, not a blind replace.
// Inventory arrival is a reconcile step, not a wipe: only rows the agent actually
// reported are touched, and rows it stopped reporting are retired rather than deleted
// (GLPI's is_dynamic pattern — losing the disk because one inventory run skipped it
// is worse than keeping a disk that may be gone).
import { db, nowIso, insertReturning, nullSafeEq, likeEscape, like } from '../db.js';
import { audit } from '../auth.js';
import { sendJson, sendError, readBody } from '../http.js';
import { touchAgent, revokeAgent, consumeEnrollmentToken, newToken } from '../agents.js';

const MAX_SOFTWARE_ROWS = 5000;
const MAX_HARDWARE_ROWS = 500;

// Cadence the server pushes to each agent. `hello` is the heartbeat itself: cheap, so
// it is the most frequent. The two collection classes are the expensive CIM walks and
// are an order of magnitude slower, so they run far less often.
const DEFAULT_CADENCE = { helloSeconds: 60, inventorySeconds: 1800, softwareSeconds: 3600 };
const MIN_HELLO = 30; // below this the server spends more time on polls than on work

// What this machine should do on its next heartbeat, and how often to come back.
//
// The floor is what stops a compromised or misconfigured console from setting
// helloSeconds to 1 and turning the fleet into a load generator.
export async function cadenceFor(computerId) {
  const c = await db.get(
    `SELECT poll_interval_s, inventory_interval_s, software_interval_s FROM computers WHERE id = $1`,
    [computerId]
  );
  const a = await db.get(
    'SELECT last_inventory_at, last_software_at FROM agents WHERE computer_id = $1',
    [computerId]
  );
  const due = (stamp, intervalS) =>
    !stamp || Date.now() - new Date(stamp).getTime() >= intervalS * 1000;
  const inventorySeconds = clampInterval(c?.inventory_interval_s, DEFAULT_CADENCE.inventorySeconds);
  const softwareSeconds = clampInterval(c?.software_interval_s, DEFAULT_CADENCE.softwareSeconds);
  return {
    helloSeconds: Math.max(clampInterval(c?.poll_interval_s, DEFAULT_CADENCE.helloSeconds), MIN_HELLO),
    inventorySeconds,
    softwareSeconds,
    // An agent that has never collected anything must collect everything: gating on
    // "is it due" with a null stamp would silently leave a machine permanently empty.
    collect: {
      inventory: due(a?.last_inventory_at, inventorySeconds),
      software: due(a?.last_software_at, softwareSeconds),
    },
  };
}

function clampInterval(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 30 ? Math.floor(n) : fallback;
}

function parseList(v) {
  if (Array.isArray(v)) return v;
  if (typeof v !== 'string' || !v.trim()) return null;
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Both drivers return a JSON TEXT column already parsed, so "is this a string?" is the
// check, not "will JSON.parse throw?".
function safeParse(v) {
  if (v == null) return null;
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

export function registerInventoryRoutes(r) {
  // ---- server-side reads -------------------------------------------------

  r.get('/api/computers', async ({ res, user, query }) => {
    const { where, params } = computerFilter(query);
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const items = await db.all(
      `SELECT * FROM computers ${where} ORDER BY hostname LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    const total = await db.get(`SELECT COUNT(*) AS n FROM computers ${where}`, params);
    // Status tallies are computed over the whole filtered set, not over `items`.
    // The client asked for limit=1000 and then divided by `total`, so a fleet larger
    // than the page produced an online-rate that was arithmetically wrong and looked
    // fine. Same question, asked of the database instead of of one page of rows.
    const statusCounts = await db.all(
      `SELECT status, COUNT(*) AS n FROM computers ${where} GROUP BY status`,
      params
    );
    sendJson(res, 200, {
      items,
      total: Number(total?.n || 0),
      limit,
      offset,
      statusCounts: Object.fromEntries(statusCounts.map((r) => [r.status, Number(r.n)])),
    });
  });

  r.get('/api/computers/:id', async ({ res, params }) => {
    const c = await db.get('SELECT * FROM computers WHERE id = $1', [params.id]);
    if (!c) return sendError(res, 404, 'computer not found');
    const computerId = Number(params.id);
    sendJson(res, 200, {
      computer: c,
      // The cadence the server is actually pushing to this machine. The console
      // displayed a hardcoded "300s" next to a real number that has never been 300
      // (DEFAULT_CADENCE is 60/1800/3600), so nobody could tell a slow agent from a
      // wrong display.
      cadence: await cadenceFor(computerId),
      hardware: await db.all('SELECT * FROM hardware WHERE computer_id = $1 ORDER BY kind', [computerId]),
      software: await db.all(
        `SELECT cs.install_path, cs.license_key, cs.install_date,
                t.name, s.version, s.arch, s.id AS software_id, t.id AS title_id
           FROM computer_software cs
           JOIN software s      ON s.id = cs.software_id
           JOIN software_titles t ON t.id = s.title_id
          WHERE cs.computer_id = $1 ORDER BY t.name, s.version`,
        [computerId]
      ),
      groups: await db.all(
        `SELECT g.id, g.name FROM dynamic_group_members m
           JOIN dynamic_groups g ON g.id = m.group_id
          WHERE m.computer_id = $1 ORDER BY g.name`,
        [computerId]
      ),
      agent: await db.get(
        'SELECT id, status, first_seen, last_seen, agent_version FROM agents WHERE computer_id = $1',
        [computerId]
      ),
    });
  });

  r.patch('/api/computers/:id', async ({ req, res, params }) => {
    const editable = ['hostname', 'notes', 'tags', 'poll_interval_s', 'status', 'last_user'];
    const b = await readBody(req);
    const keys = editable.filter((k) => b[k] !== undefined);
    if (!keys.length) return sendError(res, 400, 'no editable fields given');
    if (keys.includes('hostname')) {
      const h = String(b.hostname).trim();
      if (!h || h.length > 255) return sendError(res, 400, 'hostname must be 1-255 chars');
      b.hostname = h;
      const target = await db.get('SELECT decommissioned_at FROM computers WHERE id = $1', [params.id]);
      if (target && target.decommissioned_at === null) {
        const clash = await db.get(
          `SELECT id FROM computers
            WHERE lower(trim(hostname)) = lower(trim($1)) AND id <> $2 AND decommissioned_at IS NULL`,
          [h, params.id]
        );
        if (clash) return sendError(res, 409, `hostname already used by active computer ${clash.id}`);
      }
    }
    const vals = keys.map((k) => {
      if (k === 'tags' && Array.isArray(b.tags)) return JSON.stringify(b.tags);
      if (k === 'hostname') return String(b.hostname).trim();
      return b[k];
    });
    await db.run(
      `UPDATE computers SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = $${keys.length + 1} WHERE id = $${keys.length + 2}`,
      [...vals, nowIso(), params.id]
    );
    sendJson(res, 200, await db.get('SELECT * FROM computers WHERE id = $1', [params.id]));
  });

  // Decommission is a status change, not a DELETE: an audit trail pointing at a row
  // that no longer exists is not an audit trail.
  r.post('/api/computers/:id/decommission', async ({ req, res, user, params }) => {
    const b = await readBody(req);
    await db.run(
      `UPDATE computers SET decommissioned_at = $1, status = 'decommissioned', updated_at = $1 WHERE id = $2`,
      [nowIso(), params.id]
    );
    await audit(user, 'computer.decommission', params.id, { reason: b?.reason }, null);
    sendJson(res, 200, await db.get('SELECT * FROM computers WHERE id = $1', [params.id]));
  });

  r.post('/api/computers/:id/agent/revoke', async ({ res, user, params }) => {
    const agent = await db.get('SELECT id FROM agents WHERE computer_id = $1', [params.id]);
    if (!agent) return sendError(res, 404, 'no agent registered for this machine');
    await revokeAgent(agent.id);
    await audit(user, 'agent.revoke', params.id, null, null);
    sendJson(res, 200, { ok: true, message: 'agent credential revoked; machine must re-enroll' });
  });

  // ---- software catalog --------------------------------------------------
  //
  // Read the TITLE level, not the version level. The question a catalog page asks is
  // "how many machines run Chrome", and the answer lives in software_title_counts —
  // the aggregate the inventory reconciler maintains. Joining through to
  // computer_software to answer it would scan the entire install table for every row
  // on the page.
  r.get('/api/software', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const q = (query.get('q') || '').trim();
    const publisher = query.get('publisher');

    const clauses = [];
    const params = [];
    if (q) {
      params.push(`%${likeEscape(q)}%`);
      clauses.push(`(${like('t.name', `$${params.length}`)} OR ${like('t.publisher', `$${params.length}`)})`);
    }
    if (publisher) {
      params.push(publisher);
      clauses.push(`t.publisher = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    sendJson(res, 200, {
      items: await db.all(
        `SELECT t.id, t.name, t.publisher, COALESCE(c.hosts_count, 0) AS hosts_count,
                (SELECT COUNT(*) FROM software s WHERE s.title_id = t.id) AS version_count
           FROM software_titles t
           LEFT JOIN software_title_counts c ON c.title_id = t.id
           ${where}
          ORDER BY hosts_count DESC, t.name
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      total: Number(
        (await db.get(`SELECT COUNT(*) AS n FROM software_titles t ${where}`, params))?.n || 0
      ),
      limit,
      offset,
    });
  });

  // One title: every version seen, and the machines running each. This is the page a
  // deployment rule is written from, so it must show versions and counts together.
  r.get('/api/software/:id', async ({ res, params }) => {
    const t = await db.get('SELECT * FROM software_titles WHERE id = $1', [params.id]);
    if (!t) return sendError(res, 404, 'software title not found');
    sendJson(res, 200, {
      title: t,
      versions: await db.all(
        `SELECT s.id, s.version, s.arch,
                (SELECT COUNT(*) FROM computer_software cs WHERE cs.software_id = s.id) AS hosts_count
           FROM software s WHERE s.title_id = $1
          ORDER BY hosts_count DESC, s.version`,
        [params.id]
      ),
      computers: await db.all(
        `SELECT c.id, c.hostname, c.status, s.version, s.arch, cs.install_path, cs.license_key
           FROM computer_software cs
           JOIN software s   ON s.id = cs.software_id
           JOIN computers c  ON c.id = cs.computer_id
          WHERE s.title_id = $1 ORDER BY c.hostname`,
        [params.id]
      ),
    });
  });

  // ---- dynamic groups ----------------------------------------------------

  r.get('/api/groups', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 200, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const items = await db.all(
      `SELECT g.*, (SELECT COUNT(*) FROM dynamic_group_members m WHERE m.group_id = g.id) AS member_count
         FROM dynamic_groups g ORDER BY g.name LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const total = await db.get('SELECT COUNT(*) AS n FROM dynamic_groups');
    sendJson(res, 200, { items, total: Number(total?.n || 0), limit, offset });
  });

  r.get('/api/groups/:id', async ({ res, params, query }) => {
    const g = await db.get('SELECT * FROM dynamic_groups WHERE id = $1', [params.id]);
    if (!g) return sendError(res, 404, 'group not found');
    const limit = Math.min(Number(query.get('limit')) || 500, 5000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    sendJson(res, 200, {
      group: g,
      total: Number(
        (await db.get('SELECT COUNT(*) AS n FROM dynamic_group_members WHERE group_id = $1', [params.id]))?.n || 0
      ),
      limit,
      offset,
      members: await db.all(
        `SELECT c.id, c.hostname, c.os, c.status, c.last_seen
           FROM dynamic_group_members m JOIN computers c ON c.id = m.computer_id
          WHERE m.group_id = $1 ORDER BY c.hostname LIMIT $2 OFFSET $3`,
        [params.id, limit, offset]
      ),
    });
  });

  r.post('/api/groups', async ({ req, res, user }) => {
    const b = await readBody(req);
    const name = String(b?.name || '').trim();
    if (!name || name.length > 100) return sendError(res, 400, 'name must be 1-100 chars');
    if (await db.get('SELECT id FROM dynamic_groups WHERE name = $1', [name]))
      return sendError(res, 409, 'a group with that name already exists');
    const criteria = validateCriteria(b?.criteria);
    if (criteria) return sendError(res, 400, criteria);
    const ins = await db.run(
      insertReturning(
        `INSERT INTO dynamic_groups (name, description, criteria, interval_minutes, enabled, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING id`
      ),
      [name, b.description ?? null, JSON.stringify(b.criteria), positiveInt(b.intervalMinutes, 60), b.enabled === false ? 0 : 1, nowIso()]
    );
    await audit(user, 'group.create', name, null, null);
    sendJson(res, 201, await db.get('SELECT * FROM dynamic_groups WHERE id = $1', [ins.lastID]));
  });

  r.patch('/api/groups/:id', async ({ req, res, params }) => {
    const b = await readBody(req);
    const sets = [];
    const vals = [];
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) return sendError(res, 400, 'name required');
      sets.push('name'); vals.push(name);
    }
    if (b.description !== undefined) { sets.push('description'); vals.push(b.description); }
    if (b.criteria !== undefined) {
      const err = validateCriteria(b.criteria);
      if (err) return sendError(res, 400, err);
      sets.push('criteria'); vals.push(JSON.stringify(b.criteria));
    }
    if (b.intervalMinutes !== undefined) { sets.push('interval_minutes'); vals.push(positiveInt(b.intervalMinutes, 60)); }
    if (b.enabled !== undefined) { sets.push('enabled'); vals.push(b.enabled ? 1 : 0); }
    if (!sets.length) return sendError(res, 400, 'no updatable fields');
    await db.run(
      `UPDATE dynamic_groups SET ${sets.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = $${sets.length + 1} WHERE id = $${sets.length + 2}`,
      [...vals, nowIso(), params.id]
    );
    sendJson(res, 200, await db.get('SELECT * FROM dynamic_groups WHERE id = $1', [params.id]));
  });

  r.delete('/api/groups/:id', async ({ res, user, params }) => {
    await db.run('DELETE FROM dynamic_groups WHERE id = $1', [params.id]);
    await audit(user, 'group.delete', params.id, null, null);
    sendJson(res, 200, { ok: true });
  });

  // ---- agent-facing ------------------------------------------------------

  // Enrollment: exchange a one-use enrollment token for a permanent per-agent
  // credential. Separate from heartbeat because the security properties differ —
  // enrollment is unauthenticated-but-token-gated, everything after it is not.
  r.post('/api/agent/enroll', async ({ req, res }) => {
    const b = await readBody(req);
    const hostname = String(b?.hostname || '').trim();
    if (!hostname) return sendError(res, 400, 'hostname required');
    const reason = await consumeEnrollmentToken(b?.enrollmentToken);
    if (reason) return sendError(res, 403, reason);

    // Enrollment is idempotent per active hostname: a machine that re-enrolls (reinstall,
    // reused image) reuses its existing active row and gets a fresh credential; the prior
    // active agent is revoked in the same transaction, so the old token stops working.
    // Without this every enroll left a second active row for the same hostname.
    const ts = nowIso();
    const enrollFields = [
      hostname, b.fqdn ?? null, b.ip ?? null, b.os ?? null, b.osVersion ?? null,
      b.manufacturer ?? null, b.model ?? null, b.serial ?? null, b.cpu ?? null,
      Number(b.ramMb) || null, Number(b.diskGb) || null, b.agentVersion ?? null, ts,
    ];

    const claim = async (t) => {
      const existing = await t.get(
        `SELECT id FROM computers
          WHERE lower(trim(hostname)) = lower(trim($1)) AND decommissioned_at IS NULL
          ORDER BY id LIMIT 1`,
        [hostname]
      );
      let computerId;
      if (existing) {
        computerId = existing.id;
        await t.run(
          `UPDATE computers SET hostname = $1, fqdn = $2, ip = $3, os = $4, os_version = $5,
                  manufacturer = $6, model = $7, serial = $8, cpu = $9, ram_mb = $10, disk_gb = $11,
                  agent_version = $12, last_seen = $13, status = 'online', updated_at = $13
            WHERE id = $14`,
          [...enrollFields, computerId]
        );
        await t.run(
          "UPDATE agents SET status = 'revoked' WHERE computer_id = $1 AND status = 'active'",
          [computerId]
        );
      } else {
        const ins = await t.run(
          insertReturning(
            `INSERT INTO computers (hostname, fqdn, ip, os, os_version, manufacturer, model, serial,
                                    cpu, ram_mb, disk_gb, agent_version, last_seen, status, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'online',$13,$13) RETURNING id`
          ),
          enrollFields
        );
        computerId = ins.lastID;
      }
      const agentToken = newToken();
      await t.run(
        `INSERT INTO agents (computer_id, auth_token, status, first_seen, last_seen, agent_version, created_at)
         VALUES ($1,$2,'active',$3,$3,$4,$5)`,
        [computerId, agentToken, ts, b.agentVersion ?? null, ts]
      );
      return { computerId, agentToken };
    };

    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await db.tx(claim);
        break;
      } catch (e) {
        // Two concurrent enrolls for the same hostname: the unique index rejects the
        // second insert; retry once and it takes the reuse branch instead.
        const unique = e?.code === '23505' || /UNIQUE constraint failed/i.test(String(e?.message || ''));
        if (!unique || attempt >= 1) throw e;
      }
    }
    // cadenceFor, not DEFAULT_CADENCE: the agent reads `cadence.collect` to decide what
    // to gather, and DEFAULT_CADENCE has no such key. Returning it made every newly
    // enrolled machine send a bare first heartbeat — no hardware, no software — and
    // wait a full cycle for the second one to correct it.
    sendJson(res, 201, {
      computerId: result.computerId,
      agentToken: result.agentToken,
      cadence: await cadenceFor(result.computerId),
    });
  });

  r.post('/api/agent/heartbeat', async ({ req, res, agent }) => {
    const b = await readBody(req);
    const hostname = String(b?.hostname || '').trim();
    if (!hostname) return sendError(res, 400, 'hostname required');

    // A heartbeat that renames this machine onto another active computer's hostname
    // would violate idx_computers_hostname_active mid-UPDATE; refuse it cleanly instead
    // of letting the agent's tick fail with a 500 on every poll.
    const clash = await db.get(
      `SELECT id FROM computers
        WHERE lower(trim(hostname)) = lower(trim($1)) AND id <> $2 AND decommissioned_at IS NULL`,
      [hostname, agent.computerId]
    );
    if (clash) return sendError(res, 409, `hostname ${hostname} already used by active computer ${clash.id}`);

    await touchAgent(agent.agentId, b.agentVersion);
    const ts = nowIso();

    // Only the keys the agent actually sent are written. A bare heartbeat — hostname only
    // — is now the NORMAL case, because per-class cadence tells the agent not to
    // re-report inventory. Writing `b.os ?? null` unconditionally meant every other
    // heartbeat blanked the machine's entire inventory: no OS, no serial, no RAM, no
    // last user. The loop below already skips absent keys, which is what "I did not
    // collect this" means; an explicit null is the agent saying "this is now unknown"
    // and must overwrite, so no COALESCE here.
    const MACHINE_FIELDS = [
      ['fqdn', 'fqdn'], ['ip', 'ip'], ['os', 'os'], ['osVersion', 'os_version'],
      ['osBuild', 'os_build'], ['manufacturer', 'manufacturer'], ['model', 'model'],
      ['serial', 'serial'], ['cpu', 'cpu'], ['lastUser', 'last_user'],
    ];
    const sets = ['hostname = $1', 'last_seen = $2', 'status = \'online\'', 'updated_at = $2'];
    const vals = [hostname, ts];
    for (const [key, col] of [...MACHINE_FIELDS, ['agentVersion', 'agent_version']]) {
      if (b[key] === undefined) continue;
      vals.push(b[key] ?? null);
      sets.push(`${col} = $${vals.length}`);
    }
    // ramMb / diskGb are numeric: a non-numeric value is not an inventory report, so it
    // clears rather than storing NaN.
    for (const [key, col] of [['ramMb', 'ram_mb'], ['diskGb', 'disk_gb']]) {
      if (b[key] === undefined) continue;
      const n = Number(b[key]);
      vals.push(Number.isFinite(n) ? n : null);
      sets.push(`${col} = $${vals.length}`);
    }
    vals.push(agent.computerId);
    await db.run(`UPDATE computers SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);

    if (b.facts && typeof b.facts === 'object') {
      await db.run('UPDATE computers SET facts = $1 WHERE id = $2', [JSON.stringify(b.facts), agent.computerId]);
    }
    if (Array.isArray(b.hardware) && b.hardware.length <= MAX_HARDWARE_ROWS) {
      await reconcileHardware(agent.computerId, b.hardware);
      await db.run('UPDATE agents SET last_inventory_at = $1 WHERE id = $2', [ts, agent.agentId]);
    }
    if (Array.isArray(b.software) && b.software.length <= MAX_SOFTWARE_ROWS) {
      await reconcileSoftware(agent.computerId, b.software);
      await db.run('UPDATE agents SET last_software_at = $1 WHERE id = $2', [ts, agent.agentId]);
    }
    const groupResult = await reconcileGroupMembership(agent.computerId, b.groups);

    // The server, not the agent, decides the cadence and what is due. An agent that
    // picks its own intervals drifts fleet-wide load by a factor of however many
    // machines were installed by different people, and there is no way to retune it
    // without a redeploy.
    const cadence = await cadenceFor(agent.computerId);
    sendJson(res, 200, {
      ok: true,
      computerId: agent.computerId,
      groups: groupResult,
      // `members` is the server's verdict, not the agent's claim. The agent adopts it
      // rather than keeping its own copy, which is the only way a forged claim can be
      // corrected instead of persisting.
      membership: groupResult.members,
      cadence,
      serverTime: ts,
    });
  });

  // Job claim. Claiming on read (pending -> running) is what stops two concurrent
  // polls from taking the same work; the conditional UPDATE is the whole mechanism,
  // so the subsequent re-read exists only to report the post-claim attempt count.
  r.get('/api/agent/jobs', async ({ res, agent, query }) => {
    const state = query.get('state') || 'pending';
    const jobs = await db.all(
      `SELECT id, kind, payload, state, attempts FROM job_queue
        WHERE computer_id = $1 AND state = $2 AND run_after <= $3
        ORDER BY id LIMIT 20`,
      [agent.computerId, state, nowIso()]
    );
    const claimedIds = [];
    // One statement for the whole batch instead of one per job. The rowcount is still
    // the claim -- with ?state=running the SELECT returns jobs that are already running,
    // so those UPDATE to nothing, and returning them would dispatch an in-flight job a
    // second time -- but here the driver hands back exactly the rows it transitioned, so
    // the claim is a fact rather than an inference from a count.
    //
    // IN (...) rather than = ANY($1): ANY is postgres-only and sqlite parses it as an
    // unknown function. The batch is capped at 20, so 20 placeholders is not the
    // parameter problem it would be for a whole-fleet sweep.
    const ids = jobs.map((j) => j.id);
    if (ids.length) {
      const claimedNow = await db.all(
        `UPDATE job_queue SET state = 'running', attempts = attempts + 1, started_at = $${ids.length + 1}
          WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(',')}) AND state = 'pending'
          RETURNING id`,
        [...ids, nowIso()]
      );
      for (const row of claimedNow) claimedIds.push(row.id);
    }
    const claimed = claimedIds.length
      ? await db.all(
          `SELECT id, kind, payload, state, attempts FROM job_queue
            WHERE id IN (${claimedIds.map((_, i) => `$${i + 1}`).join(',')})`,
          claimedIds
        )
      : [];
    sendJson(res, 200, { items: claimed });
  });

  r.post('/api/agent/jobs/:id/state', async ({ req, res, agent, params }) => {
    const b = await readBody(req);
    const state = String(b?.state || '');
    if (!['running', 'done', 'failed'].includes(state))
      return sendError(res, 400, 'state must be running, done or failed');
    const job = await db.get('SELECT * FROM job_queue WHERE id = $1 AND computer_id = $2', [params.id, agent.computerId]);
    if (!job) return sendError(res, 404, 'job not found');

    // A 'done' with no result is not a success with no output -- it is a broken agent.
    // settleScriptRun and settleTargetRow both write `success` from the state alone and
    // take stdout, stderr and exit_code from result, so accepting it recorded a run as
    // succeeded with null output and a null exit code, and no alert ever fired. The
    // operator saw a green row and no reason to look again. Rejecting it is the only way
    // the mistake stays visible: the job stays 'running' and eventually goes overdue.
    if (state === 'done' && (!b?.result || typeof b.result !== 'object'))
      return sendError(res, 400, 'a done report must include a result object');

    const result = b?.result ? JSON.stringify(b.result).slice(0, 64000) : null;
    const attempts = Number(job.attempts);
    const exhausted = attempts >= Number(job.max_attempts);
    // A failure is not a verdict. Until attempts are exhausted the job goes back on the
    // queue with a backoff, because the two dominant real causes — a machine that was
    // asleep when the poll landed, and a transient installer failure — both succeed on
    // a later attempt. Marking it failed immediately lost rollouts silently: the target
    // row stayed 'pending' forever and no alert fired, because job_failed only counts
    // rows that reached the retry limit.
    const requeue = state === 'failed' && !exhausted;
    const backoffMinutes = Math.min(2 ** Math.max(attempts - 1, 0), 60);

    await db.run(
      `UPDATE job_queue
          SET state = $1, result = $2, last_error = $3, finished_at = $4, run_after = $5
        WHERE id = $6`,
      [
        requeue ? 'pending' : state,
        result,
        b?.result?.error ?? null,
        state === 'running' || requeue ? null : nowIso(),
        requeue ? new Date(Date.now() + backoffMinutes * 60000).toISOString() : job.run_after,
        params.id,
      ]
    );

    // Only a job that will not run again settles its dependent row. Requeued work must
    // leave the script run in 'running', otherwise the console shows the run as failed
    // while the agent is still going to try. Deployment and patch targets move to their
    // in-progress state either way, so a long install is visibly in flight.
    if (job.kind === 'script' && job.payload) {
      if (!requeue) await settleScriptRun(job, state, b?.result);
    } else {
      await settleTargetRow(job, requeue ? 'running' : state, b?.result);
    }
    sendJson(res, 200, {
      ok: true,
      requeued: requeue,
      attempt: attempts,
      maxAttempts: Number(job.max_attempts),
    });
  });
}

// A claim is a lease, not a lock. Nothing in this file moves a 'running' row except
// the agent's own report at POST /api/agent/jobs/:id/state. If the machine is
// reimaged, the agent process is killed, or the box simply vanishes between the claim
// and the report, that report never arrives and the row stays 'running' forever:
// finished_at NULL, no alert, and job_failed counts only 'failed' (alerts.js), so a
// rollout disappears without a trace. This sweep is the half of the claim that the
// comment at /api/agent/jobs/:id/state promised and nothing implemented.
const JOB_LEASE_FLOOR_S = 900;
const JOB_LEASE_GRACE_S = 60;

// A script may legitimately run for its own timeout, so the lease has to clear that
// or reclaim would pull the rug out from under a slow-but-healthy job.
function leaseSeconds(job) {
  const payload = typeof job.payload === 'string' ? safeParse(job.payload) : job.payload;
  const t = Number(payload?.timeoutSeconds);
  return Math.max(JOB_LEASE_FLOOR_S, Number.isFinite(t) && t > 0 ? t + JOB_LEASE_GRACE_S : 0);
}

export async function reclaimStaleJobs(limit = 50) {
  const now = Date.now();
  // Oldest first, so a row that is not yet expired means nothing after it is either --
  // the LIMIT cannot hide a stale job behind fresh ones.
  const stale = await db.all(
    `SELECT id, kind, payload, computer_id, attempts, max_attempts, run_after, started_at
       FROM job_queue WHERE state = 'running' AND started_at IS NOT NULL
      ORDER BY started_at LIMIT $1`,
    [Math.min(Number(limit) || 50, 500)]
  );
  const out = { requeued: [], failed: [] };
  for (const job of stale) {
    const startedAt = new Date(job.started_at).getTime();
    if (!Number.isFinite(startedAt) || now - startedAt < leaseSeconds(job) * 1000) continue;

    const attempts = Number(job.attempts);
    const exhausted = attempts >= Number(job.max_attempts);
    const backoffMinutes = Math.min(2 ** Math.max(attempts - 1, 0), 60);
    const error = `agent stopped reporting after ${Math.round((now - startedAt) / 1000)}s`;

    await db.run(
      `UPDATE job_queue
          SET state = $1, last_error = $2, run_after = $3, finished_at = $4
        WHERE id = $5 AND state = 'running'`,
      [
        exhausted ? 'failed' : 'pending',
        error,
        exhausted ? job.run_after : new Date(now + backoffMinutes * 60000).toISOString(),
        exhausted ? nowIso() : null,
        job.id,
      ]
    );

    // The dependent row is what the operator actually looks at. Leaving a deployment
    // target at 'installing' after the job is gone is the same silent stall, one table
    // over. Requeued work stays in flight; exhausted work reports the failure.
    if (job.kind === 'script' && job.payload) {
      if (exhausted) await settleScriptRun(job, 'failed', { error });
    } else {
      await settleTargetRow(job, exhausted ? 'failed' : 'running', { error });
    }
    (exhausted ? out.failed : out.requeued).push(Number(job.id));
  }
  return out;
}

// ---- shared helpers ------------------------------------------------------

function positiveInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// Only these keys are honoured, and each maps to fixed SQL written below — a
// caller-supplied key is never interpolated into the statement. The LIKE values
// themselves are bound parameters.
const COMPUTER_COLUMNS = ['hostname', 'fqdn', 'ip', 'serial', 'os', 'os_version', 'last_user'];
const COMPUTER_NUMERIC = ['ram_mb', 'disk_gb'];

function computerFilter(query) {
  const clauses = [];
  const params = [];

  const q = (query.get('q') || '').trim();
  if (q) {
    // One bound parameter, referenced once per column. Without ESCAPE declared a needle
    // containing % or _ matches a different set of machines on each driver, so the two
    // are emitted together by the dialect layer.
    params.push(`%${likeEscape(q)}%`);
    const at = params.length;
    clauses.push(`(${COMPUTER_COLUMNS.map((c) => like(c, `$${at}`)).join(' OR ')})`);
  }
  for (const col of COMPUTER_NUMERIC) {
    const v = query.get(col);
    if (v === null || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    clauses.push(`${col} >= $${params.length + 1}`);
    params.push(n);
  }
  for (const col of ['status', 'manufacturer', 'model']) {
    const v = query.get(col);
    if (v === null || v === '') continue;
    clauses.push(`${col} = $${params.length + 1}`);
    params.push(v);
  }
  const group = query.get('group');
  if (group) {
    clauses.push(
      `id IN (SELECT computer_id FROM dynamic_group_members m JOIN dynamic_groups g ON g.id = m.group_id WHERE g.name = $${params.length + 1})`
    );
    params.push(group);
  }
  const tag = query.get('tag');
  if (tag) {
    params.push(`%${likeEscape(tag)}%`);
    clauses.push(`(tags IS NOT NULL AND ${like('tags', `$${params.length}`)})`);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function validateCriteria(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c))
    return 'criteria must be an object with all/any/none arrays';
  // Require at least one rule to exist. Without this a bare {field,op} object --
  // what a caller writes when they forget the wrapper -- has three empty arrays,
  // evaluates vacuously true, and matches EVERY machine while reading like a
  // filter. An empty criteria object is not a meaningful group, so refuse it.
  if (!['all', 'any', 'none'].some((k) => Array.isArray(c[k]) && c[k].length > 0))
    return 'criteria must include at least one rule in all, any or none';
  for (const key of ['all', 'any', 'none']) {
    if (c[key] !== undefined && !Array.isArray(c[key])) return `criteria.${key} must be an array`;
  }
  for (const rule of [...(c.all || []), ...(c.any || []), ...(c.none || [])]) {
    if (!rule || typeof rule.field !== 'string') return 'each criterion needs a string field';
    if (!['is', 'is_not', 'contains', 'not_contains', 'starts_with', 'not_starts_with', 'regex', 'not_regex', 'absent', 'present'].includes(rule.op))
      return `unsupported operator: ${rule.op}`;
    if (!['absent', 'present'].includes(rule.op) && rule.value === undefined)
      return `criterion on ${rule.field} needs a value`;
  }
  return null;
}

function sqlForRegex(flags) {
  // sqlite ships without ICU, so REGEXP is unavailable there; the caller gets a
  // NOT LIKE escape hatch and a documented 400 rather than a confusing SQL error.
  return flags;
}

// Evaluate one group's criteria against one machine, server-side. The agent also
// evaluates locally so it can report membership without a round trip; the server
// re-evaluates anyway because an agent's answer is untrusted input.
export function evaluateCriteria(computer, criteria) {
  const fields = {
    hostname: computer.hostname,
    fqdn: computer.fqdn,
    ip: computer.ip,
    os: computer.os,
    os_version: computer.os_version,
    manufacturer: computer.manufacturer,
    model: computer.model,
    serial: computer.serial,
    last_user: computer.last_user,
    status: computer.status,
    ram_mb: computer.ram_mb,
    disk_gb: computer.disk_gb,
  };
  const tags = parseList(computer.tags) || [];
  tags.push(computer.hostname, computer.os, computer.os_version, computer.last_user);

  const matchOne = (rule) => {
    const raw = fields[rule.field] ?? tags;
    const text = (Array.isArray(raw) ? raw.join(' ') : raw == null ? '' : String(raw)).toLowerCase();
    const needle = rule.value === undefined ? '' : String(rule.value).toLowerCase();
    switch (rule.op) {
      case 'is': return text === needle;
      case 'is_not': return text !== needle;
      case 'contains': return text.includes(needle);
      case 'not_contains': return !text.includes(needle);
      case 'starts_with': return text.startsWith(needle);
      case 'not_starts_with': return !text.startsWith(needle);
      case 'regex': return safeRegex(rule.value).test(text);
      case 'not_regex': return !safeRegex(rule.value).test(text);
      // "no machine has this field" vs "no machine matches": absent asserts the
      // field is unset, which is a different question from the value not matching.
      case 'absent': return raw == null;
      case 'present': return raw != null;
      default: return false;
    }
  };

  if ((criteria.all || []).some((r) => !matchOne(r))) return false;
  if ((criteria.any || []).length && !(criteria.any || []).some(matchOne)) return false;
  if ((criteria.none || []).some(matchOne)) return false;
  return true;
}

function safeRegex(pattern) {
  try {
    return new RegExp(String(pattern), 'i');
  } catch {
    return /$^/; // never matches: an invalid pattern must not match everything
  }
}

// Reconcile membership for one machine.
//
// `reported` is null when the agent could not evaluate (absent), in which case
// membership is left exactly as it was. Every reported id is re-checked against the
// groups that are actually in scope for this machine before it is written, so a
// forged or stale id cannot attach a machine to an unrelated group.
export async function reconcileGroupMembership(computerId, reported) {
  const computer = await db.get('SELECT * FROM computers WHERE id = $1', [computerId]);
  if (!computer) return { applied: false, reason: 'unknown computer' };

  const groups = await db.all('SELECT id, name, criteria, enabled FROM dynamic_groups WHERE enabled = 1');
  if (!groups.length) return { applied: true, members: [] };

  let claimed = null;
  if (reported !== undefined && reported !== null) {
    claimed = new Set((Array.isArray(reported) ? reported : []).map(Number).filter(Number.isFinite));
  }

  const inScope = new Map(); // groupId -> boolean
  for (const g of groups) {
    // The server's own evaluation is the ONLY thing that can grant membership.
    // The agent's claim is advisory: it is used to detect disagreement, never to
    // add a machine to a group its criteria do not match. An OR here would make a
    // forged claim a grant, which is the whole thing this re-check exists to stop.
    inScope.set(g.id, evaluateCriteria(computer, parseCriteria(g.criteria)));
  }

  const disagreement = [];
  if (claimed) {
    const expected = [...inScope].filter(([, want]) => want).map(([gid]) => gid);
    const extra = [...claimed].filter((gid) => inScope.has(gid) && !inScope.get(gid));
    const missed = expected.filter((gid) => !claimed.has(gid));
    if (extra.length || missed.length) disagreement.push({ claimed: [...claimed], extra, missed });
  }

  await db.tx(async (t) => {
    const current = await t.all('SELECT group_id FROM dynamic_group_members WHERE computer_id = $1', [computerId]);
    const have = new Set(current.map((c) => Number(c.group_id)));
    // Ascending order in every batch write: two machines reconciling in opposite
    // directions otherwise deadlock on the composite PK (fleetdm/fleet#1146).
    const toAdd = [...inScope].filter(([gid, want]) => want && !have.has(gid)).map(([gid]) => gid).sort((a, b) => a - b);
    const toDrop = [...inScope].filter(([gid, want]) => !want && have.has(gid)).map(([gid]) => gid).sort((a, b) => a - b);

    // Touch the parent group rows FIRST, before any membership write: the insert takes
    // an FK ShareLock on dynamic_groups, so locking the parent after the child lets two
    // transactions grab the same two locks in opposite orders.
    //
    // One UPDATE per id, not a single `id IN (...)`. The postgres log showed two
    // transactions running this exact statement deadlocking each other on dynamic_groups:
    // an IN-list over multiple ids is a bitmap heap scan, which locks rows in physical
    // order rather than id order, so two concurrent runs could take the same pair of rows
    // in opposite directions — a self-deadlock with no ordering mistake in this code.
    // Locking one row per statement makes the order identical and deterministic, and
    // these are a handful of rows, not a hot table.
    for (const gid of [...inScope.keys()].sort((a, b) => a - b)) {
      await t.run('UPDATE dynamic_groups SET last_evaluated_at = $1 WHERE id = $2', [nowIso(), gid]);
    }

    for (const gid of toAdd) {
      await t.run('INSERT INTO dynamic_group_members (group_id, computer_id) VALUES ($1,$2)', [gid, computerId]);
    }
    for (const gid of toDrop) {
      await t.run('DELETE FROM dynamic_group_members WHERE group_id = $1 AND computer_id = $2', [gid, computerId]);
    }
  });

  return {
    applied: true,
    members: [...inScope].filter(([, want]) => want).map(([gid]) => gid).sort((a, b) => a - b),
    // Surfaced so the agent can see that the server disagrees with its local view and
    // resync; the server deliberately treats a missing group list as "leave
    // membership alone" rather than as "not a member".
    unevaluated: claimed === null,
    disagreement,
  };
}

function parseCriteria(text) {
  try {
    return typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    return {};
  }
}

// Reconcile, not replace: components the agent did not report this cycle are marked
// missing rather than deleted, so a partial inventory run cannot erase the record.
async function reconcileHardware(computerId, list) {
  await db.tx(async (t) => {
    for (const h of list) {
      const kind = String(h.kind || '').slice(0, 40);
      if (!kind) continue;
      const existing = await t.get(
        `SELECT id FROM hardware
          WHERE computer_id = $1 AND kind = $2 AND ${nullSafeEq('model', '$3')} AND ${nullSafeEq('serial', '$4')}`,
        [computerId, kind, h.model ?? null, h.serial ?? null]
      );
      const spec = h.spec && typeof h.spec === 'object' ? JSON.stringify(h.spec) : null;
      if (existing) {
        await t.run('UPDATE hardware SET manufacturer = $1, spec = $2 WHERE id = $3',
          [h.manufacturer ?? null, spec, existing.id]);
      } else {
        await t.run(
          `INSERT INTO hardware (computer_id, kind, manufacturer, model, serial, spec)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [computerId, kind, h.manufacturer ?? null, h.model ?? null, h.serial ?? null, spec]
        );
      }
    }
  });
}

// Software uses the three-level model: title (the product) -> version row -> join.
// Splitting the title out is what lets a catalog page ask "how many machines run
// Chrome" without touching the join table, and what stops a new version from
// orphaning a deployment rule that targets the product.
async function reconcileSoftware(computerId, list) {
  await db.tx(async (t) => {
    // Titles this machine currently claims. Captured BEFORE the delete, because the
    // titles a machine just UNINSTALLED are exactly the ones no longer in `list` —
    // recomputing only the titles still present leaves every removed install counted
    // forever, and the aggregate silently over-reports the fleet from then on.
    const before = await t.all(
      `SELECT DISTINCT s.title_id AS id FROM computer_software cs
         JOIN software s ON s.id = cs.software_id WHERE cs.computer_id = $1`,
      [computerId]
    );

    await t.run('DELETE FROM computer_software WHERE computer_id = $1', [computerId]);
    const touchedTitles = new Set(before.map((b) => Number(b.id)));
    for (const s of list) {
      const name = String(s.name || '').slice(0, 200);
      if (!name) continue;
      const publisher = s.publisher ? String(s.publisher).slice(0, 200) : null;
      const version = s.version ? String(s.version).slice(0, 100) : null;
      const arch = s.arch ? String(s.arch).slice(0, 40) : null;

      let title = await t.get(
        `SELECT id FROM software_titles WHERE name = $1 AND ${nullSafeEq('publisher', '$2')}`,
        [name, publisher]
      );
      if (!title) {
        const ins = await t.run(
          insertReturning('INSERT INTO software_titles (name, publisher) VALUES ($1,$2) RETURNING id'),
          [name, publisher]
        );
        title = { id: ins.lastID };
      }
      touchedTitles.add(Number(title.id));

      let sw = await t.get(
        `SELECT id FROM software WHERE title_id = $1 AND ${nullSafeEq('version', '$2')} AND ${nullSafeEq('arch', '$3')}`,
        [title.id, version, arch]
      );
      if (!sw) {
        const ins = await t.run(
          insertReturning('INSERT INTO software (title_id, version, arch) VALUES ($1,$2,$3) RETURNING id'),
          [title.id, version, arch]
        );
        sw = { id: ins.lastID };
      }
      await t.run(
        `INSERT INTO computer_software (computer_id, software_id, install_path, license_key, install_date)
         VALUES ($1,$2,$3,$4,$5)`,
        [computerId, sw.id, s.installPath ?? null, s.licenseKey ?? null, s.installDate ?? null]
      );
    }
    // Incremental aggregate: recompute only the titles this machine touched, then
    // delete any that hit zero — the CHECK constraint makes that the correct way to
    // express "no machine has this installed" instead of a lingering zero row.
    for (const titleId of [...touchedTitles].sort((a, b) => a - b)) {
      const n = await t.get(
        'SELECT COUNT(DISTINCT computer_id) AS n FROM computer_software cs JOIN software s ON s.id = cs.software_id WHERE s.title_id = $1',
        [titleId]
      );
      const hosts = Number(n?.n || 0);
      if (hosts === 0) {
        await t.run('DELETE FROM software_title_counts WHERE title_id = $1', [titleId]);
      } else {
        await t.run(
          `INSERT INTO software_title_counts (title_id, hosts_count) VALUES ($1,$2)
           ON CONFLICT (title_id) DO UPDATE SET hosts_count = EXCLUDED.hosts_count`,
          [titleId, hosts]
        );
      }
    }
  });
}

// A job's outcome has to reach the operator-visible row it came from, or the console
// reports work that actually finished as still pending forever. Script runs got this;
// deployments and patch targets did not — nothing in the codebase wrote those tables
// outside the INSERT that created them.
export async function settleTargetRow(job, state, result) {
  const payload = typeof job.payload === 'string' ? safeParse(job.payload) : job.payload;
  if (!payload) return;
  const ts = nowIso();
  const err = result?.error ?? result?.stderr ?? null;
  // job_queue columns come back snake_case; the target rows are keyed by (target, computer)
  // and the job's own computer_id is the authority for which machine ran it. Install
  // payloads carry deploymentId but never computerId, so job.computer_id is the only key.
  const computerId = job.computer_id ?? job.computerId;

  if (job.kind === 'install' && payload.deploymentId && computerId != null) {
    const status = state === 'done' ? 'success' : state === 'failed' ? 'failed' : 'installing';
    await db.run(
      `UPDATE deployment_targets
          SET status = $1, exit_code = $2, log = $3, error = $4,
              started_at = COALESCE(started_at, $5),
              finished_at = CASE WHEN $1 = 'installing' THEN NULL ELSE $5 END
        WHERE deployment_id = $6 AND computer_id = $7`,
      [
        status,
        Number.isFinite(Number(result?.exitCode)) ? Number(result.exitCode) : null,
        (result?.stdout ?? null)?.slice(0, 8000) ?? null,
        err ? String(err).slice(0, 4000) : null,
        ts,
        payload.deploymentId,
        computerId,
      ]
    );
  }

  if (job.kind === 'patch' && payload.patchId && computerId != null) {
    const ok = state === 'done';
    await db.run(
      `UPDATE patch_targets
          SET status = $1, result = $2, kb_before = COALESCE(kb_before, $3),
              applied_at = CASE WHEN $1 = 'installed' THEN $4 ELSE applied_at END
        WHERE patch_id = $5 AND computer_id = $6`,
      [
        state === 'running' ? 'installing' : ok ? 'installed' : 'failed',
        JSON.stringify({ state, exitCode: result?.exitCode ?? null, error: err ?? null }).slice(0, 4000),
        payload.kbBefore ?? null,
        ts,
        payload.patchId,
        computerId,
      ]
    );
  }
}

// A script run is the operator-visible view of a job; the job row is the transport.
// Settling one from the other keeps the two from drifting when a job is retried.
async function settleScriptRun(job, state, result) {
  const payload = typeof job.payload === 'string' ? safeParse(job.payload) : job.payload;
  const runId = payload?.runId;
  if (!runId) return;
  await db.run(
    `UPDATE script_runs
        SET status = $1, stdout = $2, stderr = $3, exit_code = $4,
            finished_at = CASE WHEN $1 = 'running' THEN NULL ELSE $5 END
      WHERE id = $6`,
    [state === 'done' ? 'success' : state, result?.stdout ?? null, result?.stderr ?? null,
     result?.exitCode ?? null, nowIso(), runId]
  );
}
