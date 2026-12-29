// UEM API server. Runtime dependencies: `pg` (postgres driver only).
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTlsServer, Server as HttpsServer } from 'node:https';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { db, migrate, nowIso } from './src/db.js';
import { userFromToken, purgeExpiredSessions, pruneOldRows, can } from './src/auth.js';
import {
  Router, sendJson, sendError, sendFile, parseCookies, clientIp,
  applySecurityHeaders, rateLimit,
} from './src/http.js';
import { agentFromToken } from './src/agents.js';
import { registerAuthRoutes } from './src/routes/auth.js';
import { registerInventoryRoutes, reclaimStaleJobs } from './src/routes/inventory.js';
import { registerPolicyRoutes, evaluateAllPolicies } from './src/routes/policies.js';
import { registerDeploymentRoutes } from './src/routes/deploy.js';
import { registerAlertRoutes, registerDirectoryRoutes, evaluateAlerts, sweepRemoteSessions } from './src/routes/alerts.js';
import { registerRemoteRoutes, reapStaleRelays, closeAllStreams } from './src/routes/remote.js';
import { registerDirectorySyncRoutes, syncAllDirectorySources } from './src/routes/directory-sync.js';
import { registerMetricsRoutes } from './src/metrics.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const COOKIE = 'uem_session';
const SECURE_COOKIE = process.env.COOKIE_SECURE === '1';
const HSTS = process.env.HSTS === '1';

// Role policy, declared in one place so the full authorization surface can be read
// without jumping between five route files.
//
// Method alone is not enough: POST /api/groups is an operator action while DELETE
// /api/groups/:id is admin, so the table keys on (method, prefix) pairs and the most
// specific prefix wins. `/api/agent/*` is absent on purpose — those routes are
// authenticated by agent credential, not by user role.
export const ROLE_RULES = [
  ['GET',    '/api',              'viewer'],
  ['POST',   '/api/groups',       'operator'],
  ['PATCH',  '/api/groups',       'operator'],
  ['DELETE', '/api/groups',       'admin'],
  ['POST',   '/api/computers',    'operator'],
  ['PATCH',  '/api/computers',    'operator'],
  ['POST',   '/api/deployments',  'operator'],
  ['POST',   '/api/scripts',      'operator'],
  ['PATCH',  '/api/scripts',      'operator'],
  ['DELETE', '/api/scripts',      'admin'],
  // Execution is separated from authoring: an operator who may create a script must
  // not be able to run it across the fleet.
  ['POST',   '/api/scripts/:id/run', 'admin'],
  ['POST',   '/api/packages',     'operator'],
  ['DELETE', '/api/packages',     'admin'],
  ['POST',   '/api/patches',      'operator'],
  ['PATCH',  '/api/patches',      'admin'],
  ['DELETE', '/api/patches',      'admin'],
  ['POST',   '/api/policies',     'operator'],
  ['PATCH',  '/api/policies',     'admin'],
  ['DELETE', '/api/policies',     'admin'],
  ['POST',   '/api/policy-rules', 'admin'],
  ['DELETE', '/api/policy-rules', 'admin'],
  ['POST',   '/api/remote-sessions', 'admin'],
  // The relay stream is control surface, not read surface: an operator may attach to
  // a session, a viewer may not. It is listed explicitly because GET /api would
  // otherwise resolve it to viewer. Ownership is re-checked inside the handler.
  ['GET',    '/api/remote-sessions/:id/stream', 'operator'],
  ['POST',   '/api/remote-sessions/:id/input',  'operator'],
  ['DELETE', '/api/directory',    'admin'],
  ['POST',   '/api/directory',    'admin'],
  // Directory-sync reads are admin, not the viewer default for GET /api. A source row
  // carries bind DN, base DN and CA path, and its last_error carries raw LDAP text.
  // The /api/directory rules above do NOT cover these: the prefix does not match.
  ['GET',    '/api/directory-sync', 'admin'],
  // /metrics is outside /api, so roleFor() would return null and the boot assertion
  // below would throw on it. It is listed here rather than exempted because a scrape
  // still needs a session, and the page carries fleet size and alert volume.
  ['GET',    '/metrics',          'viewer'],
  // The rules below were previously reached only through the admin fallback. Their
  // handlers already assert admin in-handler, so stating them here changes no
  // effective permission — it converts a silent fall-through into a recorded
  // decision, which is what lets the boot assertion below mean anything.
  ['POST',   '/api/users',             'admin'],
  ['PATCH',  '/api/users/:id',         'admin'],
  ['DELETE', '/api/users/:id',         'admin'],
  ['POST',   '/api/users/:id/password','admin'],
  ['POST',   '/api/enrollment-tokens', 'admin'],
  ['DELETE', '/api/enrollment-tokens/:token', 'admin'],
  ['POST',   '/api/sessions/purge',    'admin'],
  ['POST',   '/api/alert-rules',       'admin'],
  ['PATCH',  '/api/alert-rules/:id',   'admin'],
  ['DELETE', '/api/alert-rules/:id',   'admin'],
  ['POST',   '/api/alerts/test',       'admin'],
  ['POST',   '/api/alerts/:id/ack',    'admin'],
  ['PATCH',  '/api/directory-sync/sources/:id', 'admin'],
  // Self-service. The handler checks only that a user exists, so the blanket admin
  // fallback was denying every viewer and operator the ability to change their own
  // password — a fail-closed accident, not a policy anyone chose.
  ['POST',   '/api/me/password',       'viewer'],
];

// Rules whose prefix carries a :param are matched per segment; everything else keeps
// plain prefix matching. The two cases need different logic because startsWith cannot
// see the difference between a literal `:id` in the rule and a real id in the path:
// '/api/scripts/12/run'.startsWith('/api/scripts/:id/run') is false, so every rule
// naming a param silently never fired. ['POST','/api/scripts/:id/run','admin'] was
// dead text and the route resolved to operator through the fallback instead.
//
// Exported so the role-rule audit asks the same question the router does. The audit used
// to re-implement the test with its own startsWith, which both missed the same param
// cases and duplicated the decision in a second place that nothing checked.
export function ruleMatches(prefix, pathname) {
  if (!prefix.includes(':')) return pathname.startsWith(prefix);
  const p = prefix.split('/');
  const q = pathname.split('/');
  if (p.length !== q.length) return false;
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) continue; // one segment, any value
    if (p[i] !== q[i]) return false;
  }
  return true;
}

function roleFor(method, pathname) {
  if (pathname.startsWith('/api/agent/')) return null;
  let best = null;
  for (const [m, prefix, role] of ROLE_RULES) {
    if (m !== method) continue;
    if (!ruleMatches(prefix, pathname)) continue;
    if (!best || prefix.length > best[1].length) best = [m, prefix, role];
  }
  return best?.[2] ?? (pathname.startsWith('/api/') ? 'admin' : null);
}

// Stamp the policy onto each registered route, then assert that every API route got
// one. A new route with no matching rule falls through to admin rather than viewer,
// and the assertion makes that visible at boot instead of in production.
export function buildRouter() {
  const r = new Router();
  r.serveStatic(join(__dirname, 'public'));

  // /health is a liveness check: the process is up and serving. It deliberately does
// not query the database, because a liveness probe that fails when postgres is slow
// gets the container killed for a dependency it cannot fix.
//
// The readiness question ("can this process actually do its job") is answered by
// /ready below, which does touch the database. Reporting the pool as exhausted while
// still answering 200 on /health is how an instance looked healthy while every real
// request was timing out.
r.get('/health', ({ res }) =>
  sendJson(res, 200, {
    status: 'ok',
    driver: db.driver,
    uptime_s: Math.round(process.uptime()),
    time: new Date().toISOString(),
  })
);

r.get('/ready', async ({ res }) => {
  try {
    // A trivial round trip. On postgres a full `SELECT 1` succeeds from a warm pool
    // but queues when every slot is held, which is exactly the failure to surface.
    await db.get('SELECT 1 AS ok');
    sendJson(res, 200, { status: 'ready', driver: db.driver });
  } catch (e) {
    sendJson(res, 503, { status: 'not ready', driver: db.driver, err: e?.message });
  }
});

  registerAuthRoutes(r);
  registerInventoryRoutes(r);
  registerPolicyRoutes(r);
  registerDeploymentRoutes(r);
  registerAlertRoutes(r);
  registerDirectoryRoutes(r);
  registerRemoteRoutes(r);
  registerDirectorySyncRoutes(r);
  registerMetricsRoutes(r);

  const unguarded = [];
  for (const route of r.routes) {
    if (route.pattern === '/health' || route.pattern === '/ready') continue;
    const role = roleFor(route.method, route.pattern);
    if (role) route.opts.role = role;
    // roleFor() falls back to 'admin' for every /api path, so a truthy role says
    // nothing about whether a human decided anything. Coverage is the real property:
    // this assertion used to be satisfiable by no input at all, because `role` was
    // always truthy and `unguarded` was always empty.
    const declared = ROLE_RULES.some(
      ([m, prefix]) => m === route.method && ruleMatches(prefix, route.pattern)
    );
    if (!declared && !route.pattern.startsWith('/api/agent/')) {
      unguarded.push(`${route.method} ${route.pattern}`);
    }
  }
  // Agent routes authenticate with an agent credential, not a user role. Public paths
  // are unauthenticated by definition and carry no role.
  const stray = unguarded.filter((u) => !PUBLIC_PATHS.has(u.split(' ').slice(1).join(' ')));
  if (stray.length) throw new Error(`routes with no role policy: ${stray.join(', ')}`);
  return r;
}

export function createApp() {
  const handler = buildHandler();
  return createHttpServer(handler);
}

// TLS wrapper over the same handler. Kept as a separate function rather than reaching
// into createApp()'s listeners, which would couple the two deployments in a way that
// is invisible at the call site.
export function createTlsApp(tlsOptions) {
  return createTlsServer(tlsOptions, buildHandler());
}

function buildHandler() {
  const router = buildRouter();

  // Two different limiters, because the threat is different on each surface. Login
  // is a handful of requests from an operator, so 10/min is generous; the agent
  // surface is every machine checking in on its own schedule, so it needs a budget
  // that scales with the fleet rather than a small constant.
  const loginLimiter = rateLimit({ windowMs: 60000, max: 10 });
  const apiLimiter = rateLimit({ windowMs: 60000, max: 600 });
  const agentLimiter = rateLimit({ windowMs: 60000, max: 1200 });

  return async (req, res) => {
    const started = process.hrtime.bigint();

    // Reject traversal before URL parsing. `new URL()` collapses '/../x' to '/x',
    // so by the time we have a pathname the evidence is gone and the static
    // handler would happily serve a file outside the public root.
    let rawPath = (req.url || '').split('?')[0];
    try {
      rawPath = decodeURIComponent(rawPath);
    } catch {
      return sendError(res, 400, 'malformed path encoding');
    }
    if (/(^|[\\/])\.\.([\\/]|$)/.test(rawPath)) {
      return sendError(res, 400, 'invalid path');
    }

    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      return sendError(res, 400, 'malformed URL');
    }

    applySecurityHeaders(res, { hsts: HSTS });

    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      // structured log line: greppable, no log dependency
      console.log(
        JSON.stringify({
          lvl: level,
          t: new Date().toISOString(),
          method: req.method,
          path: url.pathname,
          status: res.statusCode,
          ms: Math.round(ms * 100) / 100,
        })
      );
    });

    // The try starts here, not at the dispatch: agentFromToken and userFromToken hit the
    // pool and throw on a timeout or a dead socket, and an exception escaping this handler
    // kills the process the same way a malformed cookie did.
    try {
      const cookies = parseCookies(req);
      const token = cookies[COOKIE] || null;

      const hit = router.match(req.method, url.pathname);
      const isAgentRoute = url.pathname.startsWith('/api/agent/');
      const isPublic = PUBLIC_PATHS.has(url.pathname);

      // ---- rate limiting -------------------------------------------------
      // Applied before any credential work so a brute-force attempt costs a map
      // lookup, not a scrypt hash.
      const limiter = url.pathname === '/api/login' ? loginLimiter
        : isAgentRoute ? agentLimiter
        : url.pathname.startsWith('/api/') ? apiLimiter
        : null;
      if (limiter) {
        const verdict = limiter(req);
        res.setHeader('x-ratelimit-remaining', String(verdict.remaining));
        if (!verdict.allowed) {
          res.setHeader('retry-after', String(verdict.retryAfterSeconds));
          return sendError(res, 429, `rate limit exceeded; retry in ${verdict.retryAfterSeconds}s`);
        }
      }

      // ---- authentication ----------------------------------------------
      // Agent credential first: an agent route must never fall through to the session
      // guard, or a logged-in operator could drive the agent API as a machine.
      let agent = null;
      if (isAgentRoute) {
        if (url.pathname !== '/api/agent/enroll') {
          agent = await agentFromToken(req.headers['x-agent-token']);
          if (!agent) return sendError(res, 401, 'invalid or revoked agent credential');
        }
      }

      const user = isPublic || isAgentRoute ? null : await userFromToken(token);

      if (!hit) {
        if (req.method === 'GET' || req.method === 'HEAD') {
          const f = router.staticFile(url.pathname);
          if (f) return sendFile(res, f);
          const idx = router.staticFile('/index.html');
          if (idx) return sendFile(res, idx);
        }
        return sendError(res, 404, 'not found');
      }
      if (hit.methodNotAllowed) return sendError(res, 405, 'method not allowed');

      // Every :id in this app addresses a SERIAL/INTEGER primary key (46 routes use it), so a
      // non-numeric one is a malformed request, not a missing row. Left to reach the database it
      // became a 500 carrying the driver's own words -- `DELETE /api/users/abc` answered
      // `{"error":"invalid input syntax for type integer: \"abc\""}`, which is both the wrong
      // status and a small amount of schema detail handed to whoever sent it. Rejecting here
      // fixes all 46 routes at once; patching each handler would be 46 chances to forget one.
      if (hit.params.id !== undefined && !/^\d+$/.test(hit.params.id)) {
        return sendError(res, 400, 'id must be a positive integer');
      }

      if (isPublic) {
        // no session required
      } else if (isAgentRoute) {
        // authenticated above by agent credential
      } else if (url.pathname.startsWith('/api/') && !user) {
        return sendError(res, 401, 'not authenticated');
      }

      // Role gate. Applied here rather than inside each handler so that a new route is
      // denied by default until it declares a role — the failure mode of a forgotten
      // in-handler check is a viewer silently running scripts.
      //
      // Public routes have no user by definition, so the gate must not apply to them;
      // agent routes are authorized by credential, not by role.
      const requiredRole = isPublic || isAgentRoute ? null : hit.route.opts?.role;
      if (requiredRole && !can(user, requiredRole)) {
        return sendError(res, 403, `requires ${requiredRole} role`);
      }

      await hit.route.handler({
        req,
        res,
        user,
        token,
        agent,
        params: hit.params,
        query: url.searchParams,
        ip: clientIp(req),
      });
    } catch (e) {
      const status = e?.status || 500;
      if (status >= 500) {
        console.error(
          JSON.stringify({
            lvl: 'error',
            t: new Date().toISOString(),
            path: url.pathname,
            err: e?.message,
            stack: e?.stack?.split('\n').slice(0, 4).join(' | '),
          })
        );
      }
      if (!res.headersSent) {
        // A 5xx message is for the operator's log, not the client's screen. Handlers that
        // mean a specific thing to say (a 400 from a rejected body, a 409 from a guard) throw
        // with an explicit `status`, and those still reach the client verbatim below -- so this
        // only suppresses text nobody chose to publish. An unexpected error used to answer
        // with the raw driver message, which is how `invalid input syntax for type integer`
        // found its way into a response.
        const clientMessage = status >= 500 && !(e && e.status) ? 'internal error' : (e?.message || 'internal error');
        sendError(res, status, clientMessage);
      }
      // For an over-limit body the request stream is still paused and the socket
      // cannot be reused. Flush the response first, then close: destroying before
      // the write completes makes the client see ECONNRESET instead of the 413.
      if (status === 413) {
        res.once('finish', () => setImmediate(() => req.destroy()));
        res.once('close', () => req.destroy());
      }
    }
  };
}

// Routes reachable without a session. Keep this list explicit and small: every
// entry is a hole in the auth wall, so add one only when there is a reason.
const PUBLIC_PATHS = new Set(['/api/login', '/api/logout', '/health', '/ready']);

// A background timer is not a cron and not a scheduler: it is a coarse nudge that
// makes the fleet view converge even if nobody opens the console. Anything that must
// happen on a precise schedule belongs in a real scheduler.
function startBackgroundWork(intervalMs) {
  let running = false;
  const tick = async () => {
    // The comment below forbids parallel writers; a bare setInterval does not enforce
    // that, because a tick slower than the interval starts a second one on top of it.
    // Two overlapping ticks mean two sqlite transactions, or two policy sweeps mutating
    // the same rows.
    if (running) return;
    running = true;
    try {
      await purgeExpiredSessions();
      // Runs before the evaluate sweep so the tick that is about to write a fresh
      // generation of rows is also the one that removed the settled ones, rather than
      // two passes fighting over the same table.
      await pruneOldRows();
      await markOfflineAgents();
      // Both of these settle work that nothing else ever will, and both run BEFORE
      // evaluateAlerts on purpose. job_failed counts rows that reached 'failed', so a
      // job reclaimed to 'failed' here is alertable in this same tick; running it
      // after would cost the alert a full interval.
      await reclaimStaleJobs();
      await sweepRemoteSessions();
      await evaluateAlerts();
      await evaluateAllPolicies();
      // Directory sync runs last and sequentially, never in parallel with another
      // writer: sqlite's tx() is one global transaction, so two concurrent syncs fail
      // with "cannot start a transaction within a transaction".
      await syncAllDirectorySources();
      // Close operator relay streams whose agent stopped polling. Without this the
      // operator watches a frozen screen until they give up, and nothing in the
      // logs says why.
      await reapStaleRelays();
    } catch (e) {
      console.error(JSON.stringify({ lvl: 'error', msg: 'background tick failed', err: e?.message }));
    } finally {
      running = false;
    }
  };
  const t = setInterval(tick, intervalMs);
  t.unref();
  return t;
}

// A machine that stopped checking in is not binary. Two tiers, because they answer
// different questions and conflating them hides the interesting case:
//   overdue — missed a few heartbeats. Probably a network blip or a laptop that slept.
//               Worth seeing on the dashboard, not worth an alert.
//   offline — past the hard deadline. The machine is down or unmanaged.
//
// Derived here rather than trusted from the agent's own status field, because an agent
// that crashed never gets to report that it is gone.
async function markOfflineAgents() {
  const overdueMin = Number(process.env.OVERDUE_AFTER_MINUTES || 5);
  const offlineMin = Number(process.env.OFFLINE_AFTER_MINUTES || 30);
  const now = nowIso();
  const overdue = new Date(Date.now() - overdueMin * 60000).toISOString();
  const offline = new Date(Date.now() - offlineMin * 60000).toISOString();

  // Ordered so a machine can only ever move down the ladder, never back up into a
  // state it has already passed: the 'overdue' UPDATE and the 'offline' UPDATE each
  // name the states they may replace, and running them in this order means a single
  // pass cannot produce offline -> overdue.
  const a = await db.run(
    `UPDATE computers SET status = 'overdue'
      WHERE status = 'online' AND decommissioned_at IS NULL AND (last_seen IS NULL OR last_seen < $1)`,
    [overdue]
  );
  const b = await db.run(
    `UPDATE computers SET status = 'offline'
      WHERE status IN ('online','overdue') AND decommissioned_at IS NULL AND (last_seen IS NULL OR last_seen < $1)`,
    [offline]
  );
  return { overdue: a.changes, offline: b.changes, at: now };
}

export async function start() {
  const versions = await migrate();
  await purgeExpiredSessions();

  // TLS is terminated here when a cert and key are configured, so the app never has
  // to be fronted by another process to be considered production-safe. Behind a
  // reverse proxy that already terminates, leave these unset and set HSTS=1 there.
  const keyPath = process.env.TLS_KEY;
  const certPath = process.env.TLS_CERT;
  const useTls = keyPath && certPath && existsSync(keyPath) && existsSync(certPath);
  const server = useTls
    ? createTlsApp({ key: readFileSync(keyPath), cert: readFileSync(certPath) })
    : createApp();

  await new Promise((ok) => server.listen(PORT, HOST, ok));
  const bg = startBackgroundWork(Number(process.env.BACKGROUND_INTERVAL_MS || 300000));

  // Report the protocol the socket actually negotiated, not the one that was asked
  // for. Deriving it from `useTls` is what let a plaintext listener log "https://":
  // the startup line looked right while every client got ERR_SSL_WRONG_VERSION_NUMBER.
  // instanceof https.Server is the ground truth.
  const servingTls = server instanceof HttpsServer;

  console.log(
    JSON.stringify({
      lvl: 'info',
      msg: 'uem api started',
      url: `${servingTls ? 'https' : 'http'}://${HOST}:${PORT}`,
      driver: db.driver,
      tls: servingTls,
      migrations: versions,
    })
  );

  const shutdown = async (sig) => {
    console.log(JSON.stringify({ lvl: 'info', msg: 'shutting down', sig }));
    clearInterval(bg);
    // Streams first: server.close() waits for open responses, and an SSE response
    // never ends on its own. Then wait for in-flight requests before dropping the
    // pool — exiting mid-upload truncates the body the agent was still sending.
    closeAllStreams();
    await new Promise((ok) => server.close(ok));
    try {
      await db.close();
    } catch { /* already closed */ }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Last line of defence. The handler above now covers the request path, but a
  // rejection from a timer, a stream callback or a pool event still reaches here
  // with no caller to catch it, and an unhandled rejection terminates the process on
  // Node >= 15. Log, then exit non-zero and let the supervisor restart: swallowing
  // it would leave the process serving requests with a corrupted world model and
  // turn the next bug into silence.
  const fatal = (kind) => (e) => {
    console.error(
      JSON.stringify({
        lvl: 'error',
        msg: `fatal ${kind}`,
        err: e?.message ?? String(e),
        stack: e?.stack?.split('\n').slice(0, 4).join(' | '),
      })
    );
    process.exit(1);
  };
  process.on('unhandledRejection', fatal('unhandledRejection'));
  process.on('uncaughtException', fatal('uncaughtException'));

  return server;
}

// Entry point check. Comparing import.meta.url to a hand-built string breaks on
// Windows, where paths contain backslashes; pathToFileURL does the conversion.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((e) => {
    console.error('failed to start:', e);
    process.exit(1);
  });
}
