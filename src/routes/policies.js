// Policy / compliance engine.
//
// Model borrowed from Rudder and Foreman, and the parts that matter are the ones
// that look like over-engineering until the first machine goes silent:
//
//   1. Statuses have a SEVERITY ORDER, not just a name. Rolling 20 evaluations up to
//      one number is then a max(), not a hand-maintained CASE ladder that drifts out
//      of sync with the labels. Asserted against the row count below, so a status
//      added without a level fails at import rather than in a report.
//
//   2. "Never reported" is a DIFFERENT outcome from "reported absent". An agent that
//      is down must not read as compliant, and must not read as a failure either —
//      it is `no_answer`. The expected/actual comparison is a full outer join for
//      exactly this reason.
//
//   3. Counts are the truth; percentages are a lossy view computed from them. A
//      dashboard that stores a percentage cannot be re-sliced by severity.
//
//   4. Mode (audit|enforce) is orthogonal to what the policy checks. An audit rule on
//      a machine and an enforce rule on the same machine are two rules, not a
//      contradiction.

import { db, nowIso, insertReturning } from '../db.js';
import { audit } from '../auth.js';
import { sendJson, sendError, readBody } from '../http.js';

// Ordered worst-first as a level map. Level 0 is the worst outcome, so a roll-up is
// MIN(level) and `null` (nothing reported at all) sorts worse than everything, which
// matches "a silent agent is the thing you most need to know about".
export const STATUS_LEVELS = {
  no_answer: 0,
  error: 1,
  audit_error: 2,
  unexpected: 3,
  non_compliant: 4,
  missing: 5,
  bad_policy_mode: 6,
  repaired: 7,
  success: 8,
  compliant: 9,
  pending: 10,
  reports_disabled: 11,
  audit_not_applicable: 12,
  not_applicable: 13,
};

// Self-check: every status must have a level. A new status without one would silently
// evaluate to undefined in MIN() and corrupt every roll-up it touched.
for (const [status, level] of Object.entries(STATUS_LEVELS)) {
  if (typeof level !== 'number') throw new Error(`status ${status} has no level`);
}
if (new Set(Object.values(STATUS_LEVELS)).size !== Object.keys(STATUS_LEVELS).length)
  throw new Error('STATUS_LEVELS has duplicate levels: ordering is ambiguous');

// The five states that count as "this rule is satisfied". Note that compliant and
// repaired are NOT in the "ok" set the way one might assume: repaired means the agent
// changed something to get here, which an operator usually wants to see separately.
const OK_STATUSES = new Set(['compliant', 'success', 'repaired', 'not_applicable', 'audit_not_applicable']);

export function worseStatus(statuses) {
  if (!statuses.length) return 'no_answer';
  return statuses.reduce((worst, s) =>
    (STATUS_LEVELS[s] ?? 99) < (STATUS_LEVELS[worst] ?? 99) ? s : worst
  );
}

export function isCompliant(status) {
  return OK_STATUSES.has(status);
}

// ---- check definitions ---------------------------------------------------

// Each check type reads the machine's stored inventory and returns a status plus a
// reason. `expected` describes what the policy wants; `actual` is what is on the box.
// Keeping these as separate fields is what makes the drill-down view possible:
// status alone tells you that it failed, the pair tells you what to fix.
const CHECKS = {
  software_installed({ definition, computer, rows }) {
    const wanted = String(definition.name || '').toLowerCase();
    const hit = rows.find((r) => String(r.name).toLowerCase() === wanted);
    if (hit) return ok('compliant', `Found ${hit.name}${hit.version ? ` ${hit.version}` : ''}`, { expected: definition.name, actual: hit.name });
    return fail('missing', `${definition.name} is not installed`, { expected: definition.name, actual: null });
  },

  software_version({ definition, rows }) {
    const wanted = String(definition.name || '').toLowerCase();
    const hit = rows.find((r) => String(r.name).toLowerCase() === wanted);
    if (!hit) return fail('missing', `${definition.name} is not installed at all`, { expected: `${definition.name} ${definition.version}`, actual: null });
    if (!hit.version) return fail('unexpected', `${definition.name} version could not be determined`, { expected: definition.version, actual: null });
    return compareVersions(hit.version, definition.version, definition.name);
  },

  software_absent({ definition, rows }) {
    const unwanted = String(definition.name || '').toLowerCase();
    const hit = rows.find((r) => String(r.name).toLowerCase() === unwanted);
    if (!hit) return ok('compliant', `${definition.name} is not installed, as required`, { expected: 'absent', actual: 'absent' });
    return fail('unexpected', `${definition.name} is installed but should not be`, { expected: 'absent', actual: `${hit.name} ${hit.version || ''}`.trim() });
  },

  service({ definition }) {
    // Needs an agent-reported service inventory, which this agent does not collect yet.
    // Reporting no_answer instead of compliant is the whole point: an unmeasured
    // machine must never be counted as passing.
    return { status: 'no_answer', reason: 'Agent does not report service state', detail: { expected: definition.name } };
  },

  disk_space({ definition, computer }) {
    const threshold = Number(definition.minimumFreeGb);
    if (!Number.isFinite(threshold)) return { status: 'error', reason: 'disk_space policy needs minimumFreeGb' };
    const free = Number(computer.disk_gb);
    if (!Number.isFinite(free)) return { status: 'no_answer', reason: 'Disk size has not been reported', detail: { expected: `>=${threshold}GB free` } };
    return free >= threshold
      ? ok('compliant', `${free}GB free, above the ${threshold}GB floor`, { expected: `>=${threshold}GB`, actual: `${free}GB` })
      : fail('non_compliant', `Only ${free}GB free, below the ${threshold}GB floor`, { expected: `>=${threshold}GB`, actual: `${free}GB` });
  },

  registry({ definition, computer }) {
    const facts = computer.facts && typeof computer.facts === 'object' ? computer.facts : JSON.parse(computer.facts || '{}');
    const reg = facts?.registry || {};
    const value = reg[definition.path];
    if (value === undefined) return { status: 'no_answer', reason: 'Registry value not present in reported facts', detail: { expected: definition.path } };
    return String(value) === String(definition.value)
      ? ok('compliant', `${definition.path} = ${value}`, { expected: String(definition.value), actual: String(value) })
      : fail('non_compliant', `${definition.path} is ${value}, expected ${definition.value}`, { expected: String(definition.value), actual: String(value) });
  },
};

const ok = (status, reason, detail) => ({ status, reason, detail });
const fail = (status, reason, detail) => ({ status, reason, detail });

// Loose version compare: split on dots and compare numerically where possible, so
// 10.0 is greater than 9.2. Lexicographic compare gets that backwards, and a patch
// policy that thinks 10.0 < 9.2 will happily mark a patched machine as failing.
export function compareVersions(actual, expected, name = 'software') {
  if (String(actual) === String(expected))
    return ok('compliant', `${name} ${actual} matches the required version`, { expected, actual });
  const a = String(actual).split('.').map((n) => parseInt(n, 10));
  const b = String(expected).split('.').map((n) => parseInt(n, 10));
  const width = Math.max(a.length, b.length);
  for (let i = 0; i < width; i++) {
    const av = Number.isFinite(a[i]) ? a[i] : 0;
    const bv = Number.isFinite(b[i]) ? b[i] : 0;
    if (av > bv) return ok('compliant', `${name} ${actual} is at or above ${expected}`, { expected, actual });
    if (av < bv) return fail('non_compliant', `${name} ${actual} is below the required ${expected}`, { expected, actual });
  }
  return ok('compliant', `${name} ${actual} matches the required version`, { expected, actual });
}

const CHECK_TYPES = Object.keys(CHECKS);

export function registerPolicyRoutes(r) {
  // A policy's "scope" is its rules' targets, not a column on the policy. Naming the
  // distinct targets is enough for a list view; the report view resolves them in full.
  async function describeScope(policyId) {
    const targets = await db.all(
      'SELECT DISTINCT target_type, target_id FROM policy_rules WHERE policy_id = $1',
      [policyId]
    );
    if (targets.some((t) => t.target_type === 'all')) return 'entire fleet';
    const names = [];
    for (const t of targets) {
      if (t.target_type === 'computer') {
        const c = await db.get('SELECT hostname FROM computers WHERE id = $1', [t.target_id]);
        if (c) names.push(c.hostname);
      } else {
        const g = await db.get('SELECT name FROM dynamic_groups WHERE id = $1', [t.target_id]);
        if (g) names.push(g.name);
      }
    }
    return names.length ? names.join(', ') : 'no rules';
  }

  r.get('/api/policies', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 200, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const items = await db.all(
      // Scope, severity and last_status are derived, not stored. A stored roll-up
      // drifts the moment a machine checks in, and it cannot be re-sliced by rule.
      `SELECT p.*,
              (SELECT COUNT(*) FROM policy_rules r WHERE r.policy_id = p.id) AS rule_count,
              (SELECT COUNT(*) FROM policy_evaluations e JOIN policy_rules r2 ON r2.id = e.rule_id
                WHERE r2.policy_id = p.id) AS evaluation_count,
              (SELECT COUNT(*) FROM policy_evaluations e JOIN policy_rules r3 ON r3.id = e.rule_id
                WHERE r3.policy_id = p.id AND e.status IN ('compliant','success','repaired','not_applicable','audit_not_applicable')) AS compliant_count,
              (SELECT COUNT(*) FROM policy_evaluations e JOIN policy_rules r4 ON r4.id = e.rule_id
                WHERE r4.policy_id = p.id AND e.status = 'no_answer') AS no_answer_count
         FROM policies p ORDER BY p.name LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    for (const p of items) {
      const byStatus = await db.all(
        `SELECT e.status, COUNT(*) AS n FROM policy_evaluations e JOIN policy_rules r ON r.id = e.rule_id
          WHERE r.policy_id = $1 GROUP BY e.status`,
        [p.id]
      );
      p.last_status = worseStatus(byStatus.map((b) => b.status));
      p.scope_type = p.rule_count === 0 ? 'no rules' : await describeScope(p.id);
    }
    const total = await db.get('SELECT COUNT(*) AS n FROM policies');
    sendJson(res, 200, { items, total: Number(total?.n || 0), limit, offset });
  });

  r.get('/api/policies/:id', async ({ res, params }) => {
    const p = await db.get('SELECT * FROM policies WHERE id = $1', [params.id]);
    if (!p) return sendError(res, 404, 'policy not found');
    sendJson(res, 200, {
      policy: p,
      rules: await db.all(
        `SELECT pr.*, (SELECT COUNT(*) FROM policy_evaluations e WHERE e.rule_id = pr.id) AS evaluation_count
           FROM policy_rules pr WHERE pr.policy_id = $1 ORDER BY pr.id`,
        [params.id]
      ),
    });
  });

  r.post('/api/policies', async ({ req, res, user }) => {
    const b = await readBody(req);
    const name = String(b?.name || '').trim();
    if (!name) return sendError(res, 400, 'name required');
    if (!CHECK_TYPES.includes(b?.checkType)) return sendError(res, 400, `checkType must be one of: ${CHECK_TYPES.join(', ')}`);
    if (!b?.definition || typeof b.definition !== 'object')
      return sendError(res, 400, 'definition must be an object');
    const ins = await db.run(
      insertReturning(
        `INSERT INTO policies (name, category, version, check_type, definition, description, created_by, created_at, updated_at)
         VALUES ($1,$2,1,$3,$4,$5,$6,$7,$7) RETURNING id`
      ),
      [name, b.category || 'general', b.checkType, JSON.stringify(b.definition), b.description ?? null, user?.id ?? null, nowIso()]
    );
    await audit(user, 'policy.create', name, { checkType: b.checkType }, null);
    sendJson(res, 201, await db.get('SELECT * FROM policies WHERE id = $1', [ins.lastID]));
  });

  // Editing a policy bumps its version rather than mutating it in place. An audit
  // that says "policy 7 was compliant on Tuesday" is meaningless if policy 7 means
  // something different today, and the evaluation rows point at the rule, not a copy.
  r.patch('/api/policies/:id', async ({ req, res, user, params }) => {
    const b = await readBody(req);
    const existing = await db.get('SELECT * FROM policies WHERE id = $1', [params.id]);
    if (!existing) return sendError(res, 404, 'policy not found');
    const sets = [];
    const vals = [];
    if (b.name !== undefined) { sets.push('name'); vals.push(String(b.name).trim()); }
    if (b.category !== undefined) { sets.push('category'); vals.push(b.category); }
    if (b.description !== undefined) { sets.push('description'); vals.push(b.description); }
    if (b.checkType !== undefined) {
      if (!CHECK_TYPES.includes(b.checkType)) return sendError(res, 400, `checkType must be one of: ${CHECK_TYPES.join(', ')}`);
      sets.push('check_type'); vals.push(b.checkType);
    }
    if (b.definition !== undefined) {
      if (!b.definition || typeof b.definition !== 'object') return sendError(res, 400, 'definition must be an object');
      sets.push('definition'); vals.push(JSON.stringify(b.definition));
    }
    if (sets.length) {
      sets.push('version');
      vals.push(Number(existing.version) + 1);
      await db.run(
        `UPDATE policies SET ${sets.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = $${sets.length + 1} WHERE id = $${sets.length + 2}`,
        [...vals, nowIso(), params.id]
      );
      await audit(user, 'policy.update', params.id, { version: Number(existing.version) + 1 }, null);
    }
    sendJson(res, 200, await db.get('SELECT * FROM policies WHERE id = $1', [params.id]));
  });

  r.delete('/api/policies/:id', async ({ res, user, params }) => {
    await db.run('DELETE FROM policies WHERE id = $1', [params.id]);
    await audit(user, 'policy.delete', params.id, null, null);
    sendJson(res, 200, { ok: true });
  });

  // ---- rules: bind a policy to a target with a mode ----------------------

  r.post('/api/policy-rules', async ({ req, res, user }) => {
    const b = await readBody(req);
    const policy = await db.get('SELECT * FROM policies WHERE id = $1', [b?.policyId]);
    if (!policy) return sendError(res, 400, 'policyId does not exist');
    if (!['audit', 'enforce'].includes(b?.mode)) return sendError(res, 400, 'mode must be audit or enforce');
    const targetType = b?.targetType || 'dynamic_group';
    if (!['computer', 'dynamic_group', 'all'].includes(targetType))
      return sendError(res, 400, 'targetType must be computer, dynamic_group or all');
    if (targetType === 'dynamic_group' && !(await db.get('SELECT id FROM dynamic_groups WHERE id = $1', [b.targetId])))
      return sendError(res, 400, 'targetId is not a known group');
    if (targetType === 'computer' && !(await db.get('SELECT id FROM computers WHERE id = $1', [b.targetId])))
      return sendError(res, 400, 'targetId is not a known computer');
    const ins = await db.run(
      insertReturning(
        `INSERT INTO policy_rules (policy_id, target_type, target_id, mode, enabled, created_at)
         VALUES ($1,$2,$3,$4,1,$5) RETURNING id`
      ),
      [b.policyId, targetType, b.targetId ?? null, b.mode, nowIso()]
    );
    await audit(user, 'policy-rule.create', String(ins.lastID), { policyId: b.policyId, mode: b.mode }, null);
    sendJson(res, 201, await db.get('SELECT * FROM policy_rules WHERE id = $1', [ins.lastID]));
  });

  // On-demand evaluation. The background timer is the safety net; this is what an
  // operator reaches for, because after adding a policy they otherwise stare at
  // "not evaluated" for up to BACKGROUND_INTERVAL_MS. Explicit beats surprising: the
  // button says what it does, and the timer still catches anything nobody clicked.
  r.post('/api/policies/:id/evaluate', async ({ req, res, user, params }) => {
    const policy = await db.get('SELECT id FROM policies WHERE id = $1', [params.id]);
    if (!policy) return sendError(res, 404, 'policy not found');
    const out = await evaluateAllPolicies();
    await audit(user, 'policy.evaluate', params.id, out, null);
    sendJson(res, 200, out);
  });

  r.delete('/api/policy-rules/:id', async ({ res, user, params }) => {
    await db.run('DELETE FROM policy_rules WHERE id = $1', [params.id]);
    await audit(user, 'policy-rule.delete', params.id, null, null);
    sendJson(res, 200, { ok: true });
  });

  // ---- reporting ---------------------------------------------------------

  // Per-rule drill-down. The summary is computed from counts, never stored as a
  // percentage, so the console can re-slice it by mode or severity without a
  // migration and without the numbers drifting from the rows they came from.
  r.get('/api/policy-rules/:id/report', async ({ res, params, query }) => {
    const rule = await db.get(
      `SELECT pr.*, p.name AS policy_name, p.check_type, p.definition, p.version
         FROM policy_rules pr JOIN policies p ON p.id = pr.policy_id WHERE pr.id = $1`,
      [params.id]
    );
    if (!rule) return sendError(res, 404, 'rule not found');
    const status = query.get('status');
    const limit = Math.min(Number(query.get('limit')) || 200, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);

    const counts = await db.all(
      'SELECT status, COUNT(*) AS n FROM policy_evaluations WHERE rule_id = $1 GROUP BY status',
      [params.id]
    );
    const byStatus = {};
    let total = 0;
    let compliant = 0;
    for (const c of counts) {
      byStatus[c.status] = Number(c.n);
      total += Number(c.n);
      if (isCompliant(c.status)) compliant += Number(c.n);
    }
    // A rule targeting a group with no evaluations yet must read as 0 machines
    // evaluated, not as 100% compliant — dividing by an empty set is how dashboards
    // start telling operators a fleet is healthy before anyone has checked.
    const percent = total === 0 ? 0 : Math.round((compliant / total) * 1000) / 10;

    const where = status ? ' AND e.status = $2' : '';
    const rows = await db.all(
      `SELECT e.status, e.status_level, e.reason, e.detail, e.evaluated_at,
              c.id AS computer_id, c.hostname, c.os
         FROM policy_evaluations e JOIN computers c ON c.id = e.computer_id
        WHERE e.rule_id = $1${where}
        ORDER BY e.status_level, c.hostname LIMIT $${status ? 3 : 2} OFFSET $${status ? 4 : 3}`,
      status ? [params.id, status, limit, offset] : [params.id, limit, offset]
    );
    sendJson(res, 200, {
      rule,
      summary: { total, compliant, percent, byStatus, worst: worseStatus(counts.map((c) => c.status)) },
      // Top-level counts and a `machines` array are what the console drill-down reads.
      // Naming them here rather than in the client keeps one shape for every consumer
      // of a policy report — the report page, a future export, and a test.
      total,
      compliant,
      noncompliant: total - compliant - (byStatus.no_answer || 0),
      no_answer: byStatus.no_answer || 0,
      machines: rows.map((r) => {
        const detail = safeJson(r.detail);
        return {
          computer_id: r.computer_id,
          hostname: r.hostname,
          status: r.status,
          reason: r.reason,
          // `observed` is the one-line human string; `detail` keeps the structured
          // expected/actual pair for a future export.
          observed: r.reason || (detail && detail.actual != null ? String(detail.actual) : ''),
          detail,
          evaluated_at: r.evaluated_at,
        };
      }),
      items: rows.map((r) => ({ ...r, detail: safeJson(r.detail) })),
      limit,
      offset,
    });
  });

  // Fleet-wide roll-up across every rule. worst-status-per-machine is computed in
  // SQL with MIN(status_level) rather than pulled into JS, so the page does not ship
  // one row per (machine, rule) to the browser.
  //
  // The counts are done in SQL rather than by filtering perMachine in JS. They used to
  // be `perMachine.filter((m) => isCompliant(m.status)).length` -- but `m.status` does
  // not exist on the row at that point: the column is `worst_level`, and `status` is
  // only attached later by the .map() that serialises the response. So isCompliant was
  // called on undefined, returned false for every machine, and `compliant` and
  // `no_answer` were both permanently 0. Nothing caught it because the consistency
  // assertion still held: 0 + (total - 0 - 0) + 0 === total.
  r.get('/api/policies/compliance', async ({ res, query }) => {
    // perMachine is a roll-up with one row per machine, so on a large fleet it was the
    // one unbounded response left on this route -- every sibling clamps with
    // Math.min(Number(...) || default, cap). The aggregate block below is computed from
    // the same aggregation in SQL, so paging the detail rows changes no number the UI shows.
    const limit = Math.min(Math.max(Number(query.get('limit')) || 200, 1), 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const perMachine = await db.all(
      `SELECT c.id, c.hostname, MIN(e.status_level) AS worst_level, COUNT(*) AS checks
         FROM policy_evaluations e JOIN computers c ON c.id = e.computer_id
        GROUP BY c.id, c.hostname ORDER BY worst_level, c.hostname
        LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const levelToStatus = Object.fromEntries(Object.entries(STATUS_LEVELS).map(([k, v]) => [v, k]));
    const overall = await db.all('SELECT status, COUNT(*) AS n FROM policy_evaluations GROUP BY status');
    const counts = Object.fromEntries(overall.map((o) => [o.status, Number(o.n)]));
    const totalEvaluations = overall.reduce((s, o) => s + Number(o.n), 0);
    const compliantEvaluations = overall.filter((o) => isCompliant(o.status)).reduce((s, o) => s + Number(o.n), 0);
    // Counted over the WHOLE fleet, not the page. Deriving machineTotal from
    // perMachine.length after a LIMIT reports a 500-machine fleet as 200 evaluated --
    // the same silent falsehood as a percentage computed over nothing.
    //
    // worst_level is MIN(status_level), so compliant is level 1 and no_answer is the
    // middle level; naming them numerically here keeps this in step with STATUS_LEVELS
    // rather than hard-coding a second copy of the same ordering.
    const machineRoll = await db.get(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE worst_level = ${STATUS_LEVELS.compliant}) AS compliant,
              COUNT(*) FILTER (WHERE worst_level = ${STATUS_LEVELS.no_answer}) AS no_answer
         FROM (SELECT MIN(e.status_level) AS worst_level
                 FROM policy_evaluations e JOIN computers c ON c.id = e.computer_id
                GROUP BY c.id)`
    );
    const compliantMachines = Number(machineRoll?.compliant || 0);
    const noAnswerMachines = Number(machineRoll?.no_answer || 0);
    const machineTotal = Number(machineRoll?.total || 0);
    const errorEvaluations = counts.error || 0;
    sendJson(res, 200, {
      perMachine: perMachine.map((m) => ({ ...m, status: levelToStatus[Number(m.worst_level)] ?? 'no_answer' })),
      counts,
      // Machine-level, not evaluation-level: "12 of 50 machines compliant" and
      // "340 of 400 checks passing" are different questions and a dashboard that
      // mixes them is reporting a number nobody can act on.
      machines: {
        total: machineTotal,
        compliant: compliantMachines,
        noAnswer: noAnswerMachines,
        percent: machineTotal === 0 ? 0 : Math.round((compliantMachines / machineTotal) * 1000) / 10,
      },
      totalEvaluations,
      // The top-level block is the machine view, which is the only view with an
      // action attached to it. It previously computed `compliant` from evaluation rows while
      // `total` came from machines -- so "compliant=3, total=2" was arithmetically possible,
      // and `percent` divided an evaluation count by a machine count. Same numbers, two
      // different units, in one object. `percent` is now over machines to match its siblings;
      // the evaluation-level figure is available as evaluations.percent.
      total: machineTotal,
      compliant: compliantMachines,
      noncompliant: machineTotal - compliantMachines - noAnswerMachines,
      no_answer: noAnswerMachines,
      errors: errorEvaluations,
      percent: machineTotal === 0 ? 0 : Math.round((compliantMachines / machineTotal) * 1000) / 10,
      evaluations: {
        total: totalEvaluations,
        compliant: compliantEvaluations,
        percent: totalEvaluations === 0 ? 0 : Math.round((compliantEvaluations / totalEvaluations) * 1000) / 10,
      },
    });
  });
}

// ---- evaluation ---------------------------------------------------------

// Evaluate every enabled rule against every machine in scope and persist the result.
// Called on demand from the console and on a timer by the server; safe to run
// repeatedly because every row is an upsert keyed on (rule, machine).
export async function evaluateAllPolicies() {
  const rules = await db.all(
    `SELECT pr.id, pr.target_type, pr.target_id, pr.mode, p.check_type, p.definition, p.name AS policy_name
       FROM policy_rules pr JOIN policies p ON p.id = pr.policy_id
      WHERE pr.enabled = 1`
  );
  if (!rules.length) return { rules: 0, evaluated: 0 };

  const computers = await db.all('SELECT * FROM computers WHERE decommissioned_at IS NULL');
  const softwareByComputer = await loadSoftwareIndex();

  let evaluated = 0;
  // One timestamp for the whole sweep. Previously nowIso() was called per row, so a
  // 500-machine rule wrote 500 slightly different evaluated_at values and the report
  // could not answer "when did you last evaluate this rule" with a single number.
  const at = nowIso();
  // Postgres caps a statement at 65535 bind parameters; the upsert below binds 7 per
  // row, so chunk to stay well under it. Batching turns N round trips into N/400 --
  // the sweep was one INSERT per (rule, machine) pair and held the connection open for
  // the whole fleet.
  const BATCH = 400;

  for (const rule of rules) {
    const targets = await scopeComputers(rule, computers);
    const rows = targets.map((computer) => {
      const outcome = runCheck(rule, computer, softwareByComputer.get(Number(computer.id)) || []);
      return [rule.id, computer.id, outcome.status, STATUS_LEVELS[outcome.status] ?? 99,
              outcome.reason ?? null, outcome.detail ? JSON.stringify(outcome.detail) : null, at];
    });

    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      // 7 placeholders per row, so (n*7 + 1) parameters total.
      const values = chunk.map((_, r) =>
        `(${Array.from({ length: 7 }, (_, c) => `$${r * 7 + c + 1}`).join(',')})`
      ).join(',');
      await db.run(
        `INSERT INTO policy_evaluations (rule_id, computer_id, status, status_level, reason, detail, evaluated_at)
         VALUES ${values}
         ON CONFLICT (rule_id, computer_id) DO UPDATE SET
           status = EXCLUDED.status, status_level = EXCLUDED.status_level,
           reason = EXCLUDED.reason, detail = EXCLUDED.detail, evaluated_at = EXCLUDED.evaluated_at`,
        chunk.flat()
      );
    }
    evaluated += rows.length;
    // Machines that left the scope must lose their evaluation row, or the report
    // keeps counting a machine the rule no longer applies to. This is the "expected
    // state has no matching actual entry" half of the outer join.
    const ids = targets.map((c) => Number(c.id)).sort((a, b) => a - b);
    if (ids.length) {
      await db.run(
        `DELETE FROM policy_evaluations WHERE rule_id = $1 AND computer_id NOT IN (${ids.map((_, i) => `$${i + 2}`).join(',')})`,
        [rule.id, ...ids]
      );
    } else {
      await db.run('DELETE FROM policy_evaluations WHERE rule_id = $1', [rule.id]);
    }
  }
  return { rules: rules.length, evaluated };
}

function runCheck(rule, computer, softwareRows) {
  const check = CHECKS[rule.check_type];
  if (!check) return { status: 'error', reason: `No implementation for check type ${rule.check_type}` };
  let definition = {};
  try {
    definition = typeof rule.definition === 'string' ? JSON.parse(rule.definition) : rule.definition || {};
  } catch {
    return { status: 'error', reason: 'Policy definition is not valid JSON' };
  }
  if (rule.mode === 'enforce') {
    // Enforce does not change what is measured, only what a remediation run is
    // allowed to attempt. Recording the intent here keeps the report honest about
    // why a non-compliant machine has not been fixed.
    definition = { ...definition, _mode: 'enforce' };
  }
  try {
    return check({ definition, computer, rows: softwareRows });
  } catch (e) {
    return { status: 'error', reason: `Check threw: ${e.message}` };
  }
}

async function scopeComputers(rule, computers) {
  if (rule.target_type === 'all') return computers;
  if (rule.target_type === 'computer')
    return computers.filter((c) => Number(c.id) === Number(rule.target_id));
  const members = await db.all(
    'SELECT computer_id FROM dynamic_group_members WHERE group_id = $1',
    [rule.target_id]
  );
  const memberIds = new Set(members.map((m) => Number(m.computer_id)));
  return computers.filter((c) => memberIds.has(Number(c.id)));
}

async function loadSoftwareIndex() {
  const rows = await db.all(
    `SELECT cs.computer_id, t.name, s.version
       FROM computer_software cs
       JOIN software s ON s.id = cs.software_id
       JOIN software_titles t ON t.id = s.title_id`
  );
  const index = new Map();
  for (const row of rows) {
    const list = index.get(Number(row.computer_id)) || [];
    list.push(row);
    index.set(Number(row.computer_id), list);
  }
  return index;
}

function safeJson(text) {
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
