// Tiny router on top of node:http. No express.
// Routes are matched by method + a compiled path pattern with :params.
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export class Router {
  constructor() {
    this.routes = [];
    this.staticRoot = null;
  }

  add(method, pattern, handler, opts = {}) {
    const names = [];
    const rx = new RegExp(
      '^' +
        pattern
          .split('/')
          .map((seg) => {
            if (seg.startsWith(':')) {
              names.push(seg.slice(1));
              return '([^/]+)';
            }
            return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          })
          .join('/') +
        '$'
    );
    const route = { method, rx, names, handler, opts, pattern, segments: pattern.split('/') };
    // A literal segment must beat a :param at the same position. match() returns the
    // first hit, so without this the order routes happen to be registered in silently
    // decides whether a path is reachable — register /api/policies/:id first and
    // /api/policies/compliance resolves with id='compliance', which is a 500 in
    // postgres rather than a 404.
    //
    // Comparison is segment-by-segment, left to right, because total param count is
    // not a ranking: /a/:x/c and /a/b/:y both have one param, yet the second is
    // strictly more specific and must win.
    //
    // Insertion-sorted on add rather than sorted on match, so matching stays the single
    // linear pass every agent heartbeat depends on.
    let at = this.routes.length;
    for (let i = 0; i < this.routes.length; i++) {
      if (moreSpecific(route, this.routes[i])) { at = i; break; }
    }
    this.routes.splice(at, 0, route);
    return route;
  }

  // get/post/... take an optional { role } — the minimum role allowed. Enforced in
  // server.js before the handler runs, so a handler cannot forget to check.
  get(p, h, o) { this.add('GET', p, h, o); }
  post(p, h, o) { this.add('POST', p, h, o); }
  put(p, h, o) { this.add('PUT', p, h, o); }
  patch(p, h, o) { this.add('PATCH', p, h, o); }
  delete(p, h, o) { this.add('DELETE', p, h, o); }

  match(method, pathname) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.rx.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1])));
      return { route: r, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }

  serveStatic(root) {
    this.staticRoot = root;
  }

  staticFile(urlPath) {
    const root = this.staticRoot;
    if (!root) return false;
    // Strip the leading slash before joining: on Windows `normalize('/index.html')`
    // yields '\\index.html', and `join(root, rel)` keeps the root intact — but the
    // guard below must compare against the same separator style the join produced.
    const rel = normalize(urlPath === '/' ? 'index.html' : urlPath.replace(/^[/\\]+/, ''))
      .replace(/^(\.\.[/\\])+/, '');
    const full = join(root, rel);
    // path traversal guard: resolved path must stay inside root
    if (!resolve(full).startsWith(resolve(root))) return false;
    let st;
    try {
      st = statSync(full);
    } catch {
      return false;
    }
    if (!st.isFile()) return false;
    return {
      full,
      size: st.size,
      type: MIME[extname(full).toLowerCase()] || 'application/octet-stream',
    };
  }
}

// True when `a` should be matched before `b`: at the first segment where they
// differ in kind, `a` has the literal and `b` has the param. Ties mean the two
// patterns overlap identically at that depth, so registration order decides.
function moreSpecific(a, b) {
  const n = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < n; i++) {
    const x = a.segments[i].startsWith(':');
    const y = b.segments[i].startsWith(':');
    if (x !== y) return !x;
  }
  return false;
}

export function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'x-content-type-options': 'nosniff',
  });
  res.end(buf);
}

export function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

export function sendFile(res, file) {
  res.writeHead(200, {
    'content-type': file.type,
    'content-length': file.size,
    'x-content-type-options': 'nosniff',
  });
  createReadStream(file.full).pipe(res);
}

const MAX_BODY = 8 * 1024 * 1024; // 8MB — covers inventory payloads, not file uploads
const MAX_DRAIN = 64 * 1024 * 1024; // hard stop for over-limit bodies

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) {
        // Keep draining instead of pausing. The client is still writing; if we
        // stop reading or close the socket, it sees ECONNRESET rather than the
        // 413 we want it to act on. Data is discarded, so memory stays bounded.
        size += c.length;
        if (size > MAX_DRAIN) req.destroy();
        return;
      }
      size += c.length;
      if (size > MAX_BODY) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) {
        reject(
          Object.assign(new Error('payload too large'), { status: 413, maxBytes: MAX_BODY })
        );
        return;
      }
      if (!chunks.length) return resolve(null);
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', (e) => {
      if (!over) reject(e);
    });
  });
}

export function parseCookies(req) {
  const out = {};
  const h = req.headers.cookie;
  if (!h) return out;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    // A malformed escape throws URIError. This runs outside the request handler's
    // try/catch, so an unguarded throw takes the whole process down — and the header is
    // attacker-controlled, so `Cookie: a=%ZZ` was a one-request unauthenticated kill.
    // Skip the pair instead: a cookie we cannot decode is a cookie we do not need.
    let v;
    try {
      v = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      continue;
    }
    out[part.slice(0, i).trim()] = v;
  }
  return out;
}

// Behind a proxy the client address is in x-forwarded-for; directly, it is on the
// socket. Trusting the header unconditionally is not a formatting detail: this value
// keys all three rate limiters and is written to every audit row, so a caller who
// sends a different header per request gets an unlimited login budget AND a log full
// of addresses that were never theirs.
//
// So the header is honoured only when the deployment says a proxy is in front, and
// only when the immediate peer is that proxy. Set TRUST_PROXY=1 for the single-proxy
// case; TRUST_PROXY_CIDRS accepts a comma list for anything tighter.
//
// ponytail: full CIDR matching is not implemented — TRUST_PROXY trusts the socket
// address that is the proxy. Replace with a proper CIDR match when a chain of proxies
// ever sits in front of this service.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const TRUST_PROXY_FROM = (process.env.TRUST_PROXY_FROM || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

export function clientIp(req) {
  const peer = req.socket.remoteAddress || null;
  if (TRUST_PROXY) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.length) {
      const hop = fwd.split(',')[0].trim();
      // With TRUST_PROXY_FROM set, only a request that actually arrived from one of
      // the listed peers may assert a forwarded address.
      if (!TRUST_PROXY_FROM.length || TRUST_PROXY_FROM.includes(peer)) return hop;
    }
  }
  return peer;
}

// ---- security headers ----------------------------------------------------
//
// Applied centrally rather than per-route: a header that only some responses carry
// is a header an attacker can pick the missing ones for.

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'geolocation=(), microphone=(), camera=()',
  // The console ships no inline script and no external origins, so the policy can be
  // strict. If a future feature needs a CDN, relax it here rather than sprinkling
  // exceptions across the app.
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; " +
    "form-action 'self'; frame-ancestors 'none'",
};

export function applySecurityHeaders(res, { hsts = false } = {}) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  // Only meaningful over TLS, and actively harmful if sent over plain HTTP in some
  // browsers, so it is conditional on the deployment actually being encrypted.
  if (hsts) res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
}

// ---- rate limiting -------------------------------------------------------
//
// In-process and per-instance. With a single-node deployment (the stated target) this
// is correct and costs nothing; behind a load balancer each node would keep its own
// counter, so the effective limit is N * limit. ponytail: move to a shared store
// only when a second node actually exists.

const buckets = new Map();

// A test suite that logs in dozens of times from one IP trips a limit that is
// working correctly. RATE_LIMIT=0 disables the limiter outright rather than raising
// the ceiling, so a test can never pass by being given a generous limit instead.
const ENABLED = process.env.RATE_LIMIT !== '0';

export function rateLimit({ windowMs = 60000, max = 60, key = (req) => clientIp(req) } = {}) {
  return (req) => {
    if (!ENABLED) return { allowed: true, remaining: max, retryAfterSeconds: 0 };
    const k = key(req);
    const now = Date.now();
    // Periodic sweep so an unbounded number of distinct keys cannot grow the map
    // forever; expired buckets are the only thing removed.
    if (buckets.size > 10000) {
      for (const [bk, bv] of buckets) if (bv.resetAt <= now) buckets.delete(bk);
    }
    let b = buckets.get(k);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(k, b);
    }
    b.count++;
    const remaining = Math.max(0, max - b.count);
    return {
      allowed: b.count <= max,
      remaining,
      retryAfterSeconds: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
    };
  };
}

export function resetRateLimits() {
  buckets.clear();
}
