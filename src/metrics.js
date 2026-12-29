// Prometheus text exposition (v0.0.4), hand-rolled. No prom-client: the repo has
// one dependency (`pg`) and this stays that way.
//
// A scrape is a fleet-wide read, so it is cached (METRICS_CACHE_MS, default 15s)
// and every query is individually guarded with its own deadline. A page that only
// half collected must never look healthy, so a partial scrape says so out loud:
// a PARTIAL SCRAPE comment plus uem_metrics_collection_errors 1.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { db, nowIso } from './db.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

// Metric names are [a-zA-Z_:][a-zA-Z0-9_:]* per the exposition format.
export const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

const DURATION_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600];
const RECENT_RUN_LIMIT = 500;

// Env overrides are clamped, never trusted: a typo in METRICS_CACHE_MS must not
// become a zero window that re-runs the fleet query on every scrape, nor an hour
// of stale data.
const clamp = (v, lo, hi, dflt) => (Number.isFinite(v) && v >= lo ? Math.min(v, hi) : dflt);
export const CACHE_MS = clamp(Number(process.env.METRICS_CACHE_MS ?? 15000), 0, 600000, 15000);
export const DEADLINE_MS = clamp(Number(process.env.METRICS_DEADLINE_MS ?? 3000), 100, 60000, 3000);

// Read with fs rather than an import assertion: no JSON-module experimental flag
// to remember, and a missing/unparseable package.json must not break boot.
let VERSION = 'unknown';
try {
  VERSION = String(JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version || 'unknown');
} catch {
  /* build info is a nicety, never a reason to fail a scrape */
}

// ---- exposition primitives ------------------------------------------------

// Label values escape backslash, double quote and newline. Nothing else: the
// format defines exactly these three, so a bare CR is passed through as-is.
export function escapeLabelValue(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

// HELP text escapes backslash and newline only. A double quote is legal in HELP.
export function escapeHelp(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

export function formatValue(v) {
  const n = Number(v);
  if (Number.isNaN(n)) return 'NaN';
  if (!Number.isFinite(n)) return n > 0 ? '+Inf' : '-Inf';
  return Object.is(n, -0) ? '0' : String(n);
}

// A family with no series is skipped entirely rather than emitted as a bare 0:
// Prometheus treats an absent series as "no data", and a synthetic zero for every
// possible label value would read as a real measurement that never happened.
// Labels are sorted so output is stable between scrapes.
export function renderExposition(families, comments = []) {
  const out = comments.map((c) => `# ${c}`);
  for (const f of families) {
    if (!METRIC_NAME_RE.test(f.name)) throw new Error(`invalid metric name: ${f.name}`);
    if (!f.series.length) continue;
    out.push(`# HELP ${f.name} ${escapeHelp(f.help)}`);
    out.push(`# TYPE ${f.name} ${f.type}`);
    for (const s of f.series) {
      const keys = Object.keys(s.labels).sort();
      const body = keys.length ? `{${keys.map((k) => `${k}="${escapeLabelValue(s.labels[k])}"`).join(',')}}` : '';
      out.push(`${f.name}${s.name || ''}${body} ${formatValue(s.value)}`);
    }
  }
  return out.join('\n') + '\n';
}

// Reject rather than hang when the database stalls. The timer is unref'd so a
// pending guard never holds the process open, and the losing promise gets a
// no-op catch so a later rejection is never an unhandled rejection.
function withTimeout(promise, ms) {
  let t;
  promise.catch(() => {});
  const guard = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`query exceeded ${ms}ms`)), ms);
    if (t.unref) t.unref();
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(t));
}

// ---- collection -----------------------------------------------------------

// Every statement here is deliberately a single-table count. Both drivers agree on
// COUNT(*), GROUP BY and MIN, which is exactly what keeps this portable: no
// AVG/percentile, no integer division, no ::int cast, and no query whose meaning
// differs between postgres and sqlite. Verified against both drivers.
const QUERIES = {
  computers_by_status: ['SELECT status, COUNT(*) AS n FROM computers WHERE decommissioned_at IS NULL GROUP BY status', []],
  computers_total: ['SELECT COUNT(*) AS n FROM computers WHERE decommissioned_at IS NULL', []],
  // Coverage is counted over computers, not over agents: a revoked agent row must
  // read as uncovered, which is the whole point of the metric. EXISTS keeps it one
  // machine per machine rather than one row per credential.
  computers_enrolled: ["SELECT COUNT(*) AS n FROM computers c WHERE c.decommissioned_at IS NULL AND EXISTS (SELECT 1 FROM agents a WHERE a.computer_id = c.id AND a.status = 'active')", []],
  agents_active: ["SELECT COUNT(*) AS n FROM agents WHERE status = 'active'", []],
  alerts_open: ['SELECT severity, COUNT(*) AS n FROM alerts WHERE acked = 0 GROUP BY severity', []],
  job_queue_states: ['SELECT state, COUNT(*) AS n FROM job_queue GROUP BY state', []],
  job_queue_oldest_pending: ["SELECT MIN(created_at) AS oldest FROM job_queue WHERE state = 'pending'", []],
  script_runs_by_status: ['SELECT status, COUNT(*) AS n FROM script_runs GROUP BY status', []],
  script_run_durations: ['SELECT started_at, finished_at FROM script_runs WHERE started_at IS NOT NULL AND finished_at IS NOT NULL ORDER BY id DESC LIMIT $1', [RECENT_RUN_LIMIT]],
  software_titles: ['SELECT COUNT(*) AS n FROM software_titles', []],
  software_installs: ['SELECT COUNT(*) AS n FROM computer_software', []],
  remote_sessions_active: ["SELECT COUNT(*) AS n FROM remote_sessions WHERE status = 'active'", []],
};

async function collect({ deadlineMs = DEADLINE_MS, queries = QUERIES } = {}) {
  const started = process.hrtime.bigint();
  const deadlineAt = Date.now() + deadlineMs;
  const errors = [];
  const skipped = [];

  // One guard per query. A broken statement must cost its own metric and nothing
  // else, so this catches rather than rethrowing, and records why.
  const q = async (name, sql, params = []) => {
    const left = deadlineAt - Date.now();
    if (left <= 0) { skipped.push(name); return null; }
    try {
      return await withTimeout(db.all(sql, params), left);
    } catch (e) {
      errors.push(`${name}: ${String(e.message).split('\n')[0]}`);
      return null;
    }
  };

  const names = Object.keys(queries);
  const out = {};
  await Promise.all(names.map(async (name) => { out[name] = await q(name, ...queries[name]); }));

  // db.js already forces postgres INT8 through Number(), so COUNT arrives as a
  // number on both drivers. Number() here is belt-and-braces, not a real cast.
  const n = (rows) => Number(rows?.[0]?.n ?? 0);
  // A group-by label is emitted only for groups that exist. Inventing zeros for
  // statuses/severities/states not present would pin a series at 0 forever.
  const labelled = (rows, key) => (rows || []).map((r) => ({ labels: { [key]: String(r[key]) }, value: n([r]) }));

  const total = n(out.computers_total);
  const enrolled = n(out.computers_enrolled);

  const oldestAt = out.job_queue_oldest_pending?.[0]?.oldest ? Date.parse(out.job_queue_oldest_pending[0].oldest) : NaN;
  const oldestAge = Number.isFinite(oldestAt)
    ? Math.max(0, Math.round(((Date.now() - oldestAt) / 1000) * 1000) / 1000)
    : 0;

  // Timestamps are TEXT ISO8601 (migration convention), so duration is computed in
  // JS rather than by the database: julianday/EXTRACT differ per driver.
  const samples = [];
  for (const r of out.script_run_durations || []) {
    const ms = Date.parse(r.finished_at) - Date.parse(r.started_at);
    if (Number.isFinite(ms) && ms >= 0) samples.push(ms / 1000);
  }
  const durationSeries = [
    ...DURATION_BUCKETS.map((b) => ({
      labels: { le: formatValue(b) },
      value: samples.filter((s) => s <= b).length,
    })),
    { labels: { le: '+Inf' }, value: samples.length },
    { name: '_sum', labels: {}, value: Math.round(samples.reduce((a, b) => a + b, 0) * 1000) / 1000 },
    { name: '_count', labels: {}, value: samples.length },
  ];

  const elapsed = Math.round((Number(process.hrtime.bigint() - started) / 1e6) / 1000 * 1e6) / 1e6;
  const bad = errors.length + skipped.length;

  const comments = [`collected at ${nowIso()}`];
  if (bad) {
    comments.push(
      `PARTIAL SCRAPE: ${bad} of ${names.length} queries failed or were skipped past the ${deadlineMs}ms deadline; every other value on this page is unreliable`
    );
    for (const e of errors) comments.push(`query failed: ${e}`);
    for (const s of skipped) comments.push(`query skipped past deadline: ${s}`);
  }

  return renderExposition([
    { name: 'uem_build_info', type: 'gauge', help: 'Build information; value is always 1.', series: [{ labels: { version: VERSION }, value: 1 }] },
    { name: 'uem_uptime_seconds', type: 'gauge', help: 'Process uptime in seconds.', series: [{ labels: {}, value: Math.round(process.uptime() * 1000) / 1000 }] },
    { name: 'uem_process_resident_memory_bytes', type: 'gauge', help: 'Resident set size of the server process in bytes.', series: [{ labels: {}, value: process.memoryUsage().rss }] },
    { name: 'uem_computers', type: 'gauge', help: 'Managed computers by status. Decommissioned machines are excluded.', series: labelled(out.computers_by_status, 'status') },
    { name: 'uem_computers_total', type: 'gauge', help: 'Total managed computers, excluding decommissioned.', series: out.computers_total ? [{ labels: {}, value: total }] : [] },
    { name: 'uem_computers_enrolled', type: 'gauge', help: 'Managed computers holding an active agent credential.', series: out.computers_enrolled ? [{ labels: {}, value: enrolled }] : [] },
    { name: 'uem_computers_agent_coverage_ratio', type: 'gauge', help: 'Share of managed computers with an active agent, 0 to 1.', series: out.computers_total && total > 0 ? [{ labels: {}, value: enrolled / total }] : [] },
    { name: 'uem_agents_active', type: 'gauge', help: 'Agent credentials currently active.', series: out.agents_active ? [{ labels: {}, value: n(out.agents_active) }] : [] },
    { name: 'uem_alerts', type: 'gauge', help: 'Open (unacknowledged) alerts by severity.', series: labelled(out.alerts_open, 'severity') },
    { name: 'uem_job_queue', type: 'gauge', help: 'Jobs currently in each queue state.', series: labelled(out.job_queue_states, 'state') },
    { name: 'uem_job_queue_oldest_pending_age_seconds', type: 'gauge', help: 'Age in seconds of the oldest job still waiting to be claimed.', series: out.job_queue_oldest_pending ? [{ labels: {}, value: oldestAge }] : [] },
    { name: 'uem_script_runs', type: 'gauge', help: 'Script runs by status.', series: labelled(out.script_runs_by_status, 'status') },
    { name: 'uem_script_runs_duration_seconds', type: 'histogram', help: `Completed script run duration, over the most recent ${RECENT_RUN_LIMIT} runs.`, series: out.script_run_durations ? durationSeries : [] },
    { name: 'uem_software_titles', type: 'gauge', help: 'Distinct software titles in the catalog.', series: out.software_titles ? [{ labels: {}, value: n(out.software_titles) }] : [] },
    { name: 'uem_software_installs', type: 'gauge', help: 'Per-machine software install rows.', series: out.software_installs ? [{ labels: {}, value: n(out.software_installs) }] : [] },
    { name: 'uem_remote_sessions_active', type: 'gauge', help: 'Remote control sessions currently active.', series: out.remote_sessions_active ? [{ labels: {}, value: n(out.remote_sessions_active) }] : [] },
    { name: 'uem_metrics_last_scrape_duration_seconds', type: 'gauge', help: 'Wall-clock time the last uncached collection took.', series: [{ labels: {}, value: elapsed }] },
    { name: 'uem_metrics_collection_errors', type: 'gauge', help: '1 when this scrape is partial, 0 when every query succeeded.', series: [{ labels: {}, value: bad ? 1 : 0 }] },
  ], comments);
}

// ---- cache ----------------------------------------------------------------

let cache = null;
let inflight = null;

export function isCacheFresh() {
  return !!cache && Date.now() - cache.at < CACHE_MS;
}

// Concurrent scrapes share one collection. Without this, a scraper that times out
// and retries immediately would queue a second full fleet read behind the first.
export async function renderMetrics() {
  if (isCacheFresh()) return cache.body;
  if (inflight) return inflight;
  inflight = collect()
    .then((body) => { cache = { body, at: Date.now() }; return body; })
    .finally(() => { inflight = null; });
  return inflight;
}

// ---- route ----------------------------------------------------------------

// Written by hand rather than through sendJson: the exposition format is not
// JSON and the content-type must be exactly the 0.0.4 text type.
export function registerMetricsRoutes(router) {
  router.get('/metrics', async ({ res }) => {
    const cached = isCacheFresh();
    const buf = Buffer.from(await renderMetrics(), 'utf8');
    res.writeHead(200, {
      'content-type': CONTENT_TYPE,
      'content-length': buf.length,
      'x-metrics-cache': cached ? 'hit' : 'miss',
    });
    res.end(buf);
  }, { role: 'viewer' });
}
