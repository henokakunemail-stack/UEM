// Find computers sharing one active hostname and retire the losers.
//
//   node scripts/dedupe-hostnames.mjs            # dry run (default): report only
//   node scripts/dedupe-hostnames.mjs --apply    # revoke loser agents + decommission
//
// Run this BEFORE `migrate up` on a database created before migration 0009: the
// partial unique index cannot be created while duplicate active rows exist.
//
// Losers are soft-decommissioned, never deleted: FK history (jobs, deployments,
// alerts, remote sessions) stays attached to its row. Winner per hostname is the row
// with an active agent, then the most recent last_seen, then the highest id.
import { db, nowIso } from '../src/db.js';

const apply = process.argv.includes('--apply');

const norm = (h) => String(h).trim().toLowerCase();

const rows = await db.all(
  `SELECT c.id, c.hostname, c.status, c.last_seen, c.decommissioned_at,
          (SELECT COUNT(*) FROM agents a WHERE a.computer_id = c.id AND a.status = 'active') AS active_agents
     FROM computers c
    WHERE c.decommissioned_at IS NULL
    ORDER BY c.id`
);

const groups = new Map();
for (const r of rows) {
  const k = norm(r.hostname);
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}

const rank = (a, b) => {
  const aa = Number(a.active_agents) > 0, ba = Number(b.active_agents) > 0;
  if (aa !== ba) return aa ? -1 : 1;
  const as = a.last_seen || '', bs = b.last_seen || '';
  if (as !== bs) return as > bs ? -1 : 1;
  return Number(b.id) - Number(a.id);
};

const plans = [];
for (const [key, list] of groups) {
  if (list.length < 2) continue;
  const sorted = [...list].sort(rank);
  plans.push({ hostname: key, winner: sorted[0], losers: sorted.slice(1) });
}

if (!plans.length) {
  console.log('no duplicate active hostnames found');
  await db.close();
  process.exit(0);
}

for (const p of plans) {
  console.log(`\nhostname "${p.hostname}" — winner id ${p.winner.id} (agents active: ${p.winner.active_agents}, last_seen: ${p.winner.last_seen ?? 'never'})`);
  for (const l of p.losers) {
    const deps = await db.get(
      `SELECT
         (SELECT COUNT(*) FROM job_queue WHERE computer_id = $1 AND state IN ('pending','running')) AS open_jobs,
         (SELECT COUNT(*) FROM agents WHERE computer_id = $1 AND status = 'active') AS active_agents,
         (SELECT COUNT(*) FROM deployment_targets WHERE computer_id = $1) AS deployment_targets,
         (SELECT COUNT(*) FROM patch_targets WHERE computer_id = $1) AS patch_targets,
         (SELECT COUNT(*) FROM policy_evaluations WHERE computer_id = $1) AS policy_evaluations,
         (SELECT COUNT(*) FROM alerts WHERE computer_id = $1) AS alerts,
         (SELECT COUNT(*) FROM remote_sessions WHERE computer_id = $1) AS remote_sessions`,
      [l.id]
    );
    console.log(`  loser id ${l.id} (status ${l.status}, last_seen ${l.last_seen ?? 'never'}) -> decommission` +
      ` | active_agents=${deps.active_agents} open_jobs=${deps.open_jobs}` +
      ` deployments=${deps.deployment_targets} patches=${deps.patch_targets}` +
      ` policy_evals=${deps.policy_evaluations} alerts=${deps.alerts} remote_sessions=${deps.remote_sessions}`);
  }
}

if (!apply) {
  console.log(`\ndry run: ${plans.reduce((n, p) => n + p.losers.length, 0)} loser(s) would be decommissioned. Re-run with --apply.`);
  await db.close();
  process.exit(0);
}

const ts = nowIso();
await db.tx(async (t) => {
  for (const p of plans) {
    for (const l of p.losers) {
      const revoked = await t.run(
        "UPDATE agents SET status = 'revoked' WHERE computer_id = $1 AND status = 'active'",
        [l.id]
      );
      await t.run(
        `UPDATE computers SET status = 'decommissioned', decommissioned_at = $1, updated_at = $1 WHERE id = $2`,
        [ts, l.id]
      );
      console.log(`decommissioned id ${l.id} (${l.hostname}); revoked ${revoked.changes} agent(s)`);
    }
  }
});

console.log(`\napplied: ${plans.reduce((n, p) => n + p.losers.length, 0)} computer(s) decommissioned.`);
await db.close();
