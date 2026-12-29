// Remote-control relay transport. No WebSocket library and no MQTT library: the
// server->operator leg is Server-Sent Events and the operator->agent leg is plain
// POST, both from node:http. The repo keeps exactly one dependency (`pg`).
//
// What this is: a transport for an already-tracked session. `remote_sessions` is
// created and ended by the existing routes in alerts.js; this module only moves
// bytes between an operator's browser and the agent that owns the machine.
//
// Ceiling, stated plainly: the replay buffer is in-memory and per-process, so it
// does not survive a restart and is not shared between nodes. A reconnect replays
// what this process still holds, bounded by RELAY_BUFFER. Durable relay state
// belongs in postgres when a second node or a hard restart guarantee is required.
import { timingSafeEqual } from 'node:crypto';
import { db, nowIso } from '../db.js';
import { sendJson, sendError, rateLimit } from '../http.js';
import { can } from '../auth.js';

// A screen frame at 1280x800 JPEG is tens of KB; anything past this is a bug or an
// attack, and readBody's shared 8MB cap is far too generous to catch it.
const FRAME_CAP = Number(process.env.RELAY_FRAME_CAP || 64 * 1024);
const MAX_STREAMS = Number(process.env.RELAY_MAX_STREAMS || 200);
const MAX_STREAMS_PER_SESSION = Number(process.env.RELAY_MAX_STREAMS_PER_SESSION || 4);
const HEARTBEAT_MS = Number(process.env.RELAY_HEARTBEAT_MS || 15000);
// An agent that stops polling means the operator is watching a dead screen. Past
// this, say so and close rather than leaving a stream that looks alive.
const AGENT_STALE_MS = Number(process.env.RELAY_AGENT_STALE_MS || 120000);
// Queue of frames awaiting collection by the agent. Bounded: a wedged agent must
// not be able to grow this without limit.
const PENDING_CAP = Number(process.env.RELAY_PENDING_CAP || 256);

const INPUT_KINDS = new Set(['key', 'frame', 'clipboard', 'resize', 'ping']);

/** @type {Map<number, {conns: any[], buffer: any[], pending: any[], seq: number, agentSeen: number}>} */
const sessions = new Map();
/** @type {Map<number, Set<any>>} session id -> its live responses, for cap enforcement. */
const liveStreams = new Map();

let openStreams = 0;

// Called from the shutdown path. server.close() only stops new connections; an
// SSE response stays open until the client goes away, so without this the close
// callback never fires and a shutdown that awaits drain hangs forever on a
// stream nobody will ever close.
export function closeAllStreams() {
  let n = 0;
  for (const set of liveStreams.values()) {
    for (const res of set) {
      try { res.end(); } catch { /* already gone */ }
      n++;
    }
  }
  for (const s of sessions.values()) {
    for (const res of s.conns) {
      try { res.end(); } catch { /* already gone */ }
      n++;
    }
  }
  liveStreams.clear();
  sessions.clear();
  openStreams = 0;
  return n;
}

function state(id) {
  let s = sessions.get(id);
  if (!s) {
    s = { conns: [], buffer: [], pending: [], seq: 0, agentSeen: 0 };
    sessions.set(id, s);
  }
  return s;
}

// Bounded ring-ish trim. A session with no consumer should not pin frames forever.
function trim(s) {
  const cap = Number(process.env.RELAY_BUFFER || 512);
  if (s.buffer.length > cap) s.buffer.splice(0, s.buffer.length - cap);
}

function nextSeq(s) {
  return ++s.seq;
}

function audit(user, action, target, detail) {
  // Fire-and-forget: an audit write must never be the reason a frame is dropped.
  return db
    .run(
      `INSERT INTO audit_log (user_id, username, action, target, detail, ip, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [user?.id ?? null, user?.username ?? null, action, target, detail, null, nowIso()]
    )
    .catch(() => {});
}

export function relayStats() {
  return {
    sessions: sessions.size,
    openStreams,
    maxStreams: MAX_STREAMS,
    frameCapBytes: FRAME_CAP,
    agentStaleMs: AGENT_STALE_MS,
  };
}

// ---- frame reader ---------------------------------------------------------

// readBody's 8MB cap is far too loose for a frame, and its 413 only surfaces as an
// uncaught throw. This caps at FRAME_CAP and keeps draining after overflow so the
// client sees the 413 rather than an ECONNRESET -- a content-length precheck alone
// is bypassed by chunked encoding, so the byte count is tracked as data arrives.
function readFrame(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > cap) {
        over = true;
        chunks.length = 0;
        return;
      }
      if (!over) chunks.push(c);
    });
    req.on('end', () => {
      if (over) {
        reject(
          Object.assign(new Error(`relay frame exceeds ${cap} bytes`), { status: 413 })
        );
        return;
      }
      if (!chunks.length) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', (e) => {
      if (!over) reject(e);
    });
  });
}

function writeFrame(res, frame) {
  // The `id:` line is what makes Last-Event-ID reconnect work.
  res.write(`event: ${frame.event}\nid: ${frame.id}\ndata: ${JSON.stringify(frame.data)}\n\n`);
}

// ---- session resolution ---------------------------------------------------

async function loadSession(id) {
  return db.get(
    `SELECT id, computer_id, admin_id, mode, consent, status, session_token, consented_at
       FROM remote_sessions WHERE id = $1`,
    [id]
  );
}

// Constant-time string compare for two secrets of possibly unequal length. The
// length is not secret (a hex token's length is fixed by construction) but comparing
// lengths first is what keeps timingSafeEqual from throwing on a short input.
function timingSafeEqualish(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// Attended consent, enforced. The console can ask for a control session a user will
// be told about, but 'attended' is only a claim until the machine records it, and
// nothing recorded it: input was accepted the moment the session went active. The
// queue this guards holds raw keystrokes and clipboard, so the gate sits on the
// write path rather than on connect.
export function consentSatisfied(session) {
  return session.consent !== 'attended' || !!session.consented_at;
}

// An ended or revoked session must stop delivering immediately, so this is
// re-checked on every poll and every frame -- not only at connect time.
async function stillLive(id) {
  const row = await loadSession(id);
  return row && row.status === 'active';
}

// ---- routes ---------------------------------------------------------------

export function registerRemoteRoutes(router) {
  // Caps are per-operator-per-IP rather than the shared limiter: the generic budget
  // is sized for request/response calls and an SSE stream is one long-lived
  // request that would otherwise starve ordinary API traffic.
  const inputLimiter = rateLimit({ windowMs: 60000, max: 600 });
  const agentLimiter = rateLimit({ windowMs: 60000, max: 600 });

  // GET /api/remote-sessions/:id/stream -- SSE to the operator's browser.
  router.get('/api/remote-sessions/:id/stream', async ({ req, res, user, params, query }) => {
    const id = Number(params.id);
    const session = await loadSession(id);
    if (!session) return sendError(res, 404, 'remote session not found');

    // Authorization is checked here AND inside the operator gate in server.js, which
    // would otherwise resolve this path to viewer. A viewer may list sessions; only
    // an operator or admin may open a control stream into one.
    if (!can(user, 'operator')) return sendError(res, 403, 'requires operator role');
    // Scope: the session's initiator, or any admin. A third party cannot attach to
    // someone else's live session even as an operator.
    if (user.role !== 'admin' && session.admin_id !== user.id) {
      return sendError(res, 403, 'not your remote session');
    }
    if (session.status !== 'active') {
      return sendError(res, 409, `session is ${session.status}, not active`);
    }

    // Caps must be enforced BEFORE writeHead, or the 503 can no longer be sent.
    if (openStreams >= MAX_STREAMS) return sendError(res, 503, 'relay stream limit reached');
    let mine = liveStreams.get(id);
    if (!mine) {
      mine = new Set();
      liveStreams.set(id, mine);
    }
    if (mine.size >= MAX_STREAMS_PER_SESSION) {
      return sendError(res, 503, 'per-session stream cap reached');
    }

    const s = state(id);
    const cursor = Number(req.headers['last-event-id'] || query.get('cursor') || 0) || 0;
    const replay = s.buffer.filter((f) => f.id > cursor);

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    for (const f of replay) writeFrame(res, f);

    openStreams++;
    mine.add(res);
    s.conns.push(res);

    let dead = false;
    let ping = null;
    let watch = null;
    const bye = () => {
      if (dead) return;
      dead = true;
      // Both timers, not just the heartbeat. Clearing only `ping` left the liveness
      // check running for the life of the process, so every closed stream leaked an
      // interval -- exactly the failure this teardown exists to prevent.
      clearInterval(ping);
      clearInterval(watch);
      openStreams--;
      mine.delete(res);
      const at = s.conns.indexOf(res);
      if (at >= 0) s.conns.splice(at, 1);
      // A session with no consumers and no agent keeps no buffer. In-memory only,
      // so dropping it loses replay history -- which is the documented ceiling.
      if (!s.conns.length && !liveStreams.get(id)?.size && sessions.get(id) === s && !s.agentSeen) {
        sessions.delete(id);
      }
    };

    // Comment heartbeat: without it a proxy reaps an idle stream and the operator
    // sees a silently dead UI rather than a closed one.
    ping = setInterval(() => {
      if (dead) return;
      try {
        res.write(': ping\n\n');
      } catch {
        bye();
      }
    }, HEARTBEAT_MS);
    if (ping.unref) ping.unref();

    // Re-check liveness so an ended session tears the stream down within one beat
    // instead of streaming frames for a session the operator no longer owns.
    watch = setInterval(async () => {
      if (dead) return;
      if (!(await stillLive(id))) {
        try {
          writeFrame(res, { id: nextSeq(s), event: 'end', data: { reason: 'session-ended' } });
          res.end();
        } catch {
          /* client already gone */
        }
        bye();
      }
    }, HEARTBEAT_MS);
    if (watch.unref) watch.unref();

    req.on('close', bye);
    res.on('error', bye);
    res.on('close', bye);

    audit(user, 'remote-session.stream.connect', `remote_session:${id}`, JSON.stringify({ replayed: replay.length }));
  });

  // POST /api/remote-sessions/:id/input -- operator to agent.
  router.post('/api/remote-sessions/:id/input', async ({ req, res, user, params }) => {
    if (!inputLimiter(req).allowed) return sendError(res, 429, 'relay input rate limit exceeded');
    const id = Number(params.id);
    const session = await loadSession(id);
    if (!session) return sendError(res, 404, 'remote session not found');
    if (!can(user, 'operator')) return sendError(res, 403, 'requires operator role');
    if (user.role !== 'admin' && session.admin_id !== user.id) {
      return sendError(res, 403, 'not your remote session');
    }
    if (session.status !== 'active') return sendError(res, 409, `session is ${session.status}, not active`);
    // A view session is what the end user was told when they were asked: somebody is
    // watching. It carries no consent token and takes nothing, so accepting that consent
    // must not hand over the keyboard. Without this the client button was the only thing
    // enforcing the distinction, and the client is not the trust boundary.
    if (session.mode !== 'control') return sendError(res, 403, 'this is a view-only session');
    // An attended session that the machine has not agreed to carries no input. The
    // operator's screen keeps streaming either way, so this is the only place the
    // promise can be broken.
    if (!consentSatisfied(session)) {
      return sendError(res, 403, 'waiting for the person at the machine to consent');
    }

    let body;
    try {
      body = await readFrame(req, FRAME_CAP);
    } catch (e) {
      // Handled here rather than thrown: server.js only destroys the request on 413
      // when the error escapes its catch, so catching it here means WE must close it.
      const status = e.status || 500;
      if (!res.headersSent) sendError(res, status, e.message);
      if (status === 413) req.destroy();
      return;
    }
    if (!body || typeof body !== 'object') return sendError(res, 400, 'expected a JSON object');
    if (!INPUT_KINDS.has(body.kind)) {
      return sendError(res, 400, `kind must be one of ${[...INPUT_KINDS].join(', ')}`);
    }

    const s = state(id);
    if (s.pending.length >= PENDING_CAP) {
      return sendError(res, 503, 'agent is not collecting; relay queue full');
    }
    const item = { id: nextSeq(s), kind: body.kind, data: body.data ?? null };
    s.pending.push(item);
    sendJson(res, 202, { seq: item.id, queued: s.pending.length });
  });

  // GET /api/agent/remote-sessions/:id/relay -- agent long-poll.
  router.get('/api/agent/remote-sessions/:id/relay', async ({ req, res, agent, params }) => {
    if (!agentLimiter(req).allowed) return sendError(res, 429, 'relay poll rate limit exceeded');
    const id = Number(params.id);
    const session = await loadSession(id);
    if (!session) return sendError(res, 404, 'remote session not found');
    // Same ownership idiom as the existing /state route: the agent credential must
    // belong to the machine the session targets.
    if (session.computer_id !== agent.computerId) {
      return sendError(res, 403, 'agent does not own this session');
    }
    if (session.status !== 'active') return sendError(res, 409, `session is ${session.status}, not active`);
    // The credential that proves this poll comes from the machine the session was
    // issued for. Agent identity alone is not enough: an agent whose computer_id
    // matched could relay frames for a session it was never offered.
    if (!timingSafeEqualish(session.session_token, req.headers['x-session-token'])) {
      return sendError(res, 403, 'session token does not match');
    }

    const s = state(id);
    s.agentSeen = Date.now();
    const pending = s.pending.splice(0, PENDING_CAP);
    // streamPos lets a reconnecting operator know how far the agent has read.
    sendJson(res, 200, {
      pending,
      streamPos: s.seq,
      seq: s.seq,
      status: session.status,
    });
  });

  // POST /api/agent/remote-sessions/:id/relay -- agent to operator.
  router.post('/api/agent/remote-sessions/:id/relay', async ({ req, res, agent, params }) => {
    if (!agentLimiter(req).allowed) return sendError(res, 429, 'relay post rate limit exceeded');
    const id = Number(params.id);
    const session = await loadSession(id);
    if (!session) return sendError(res, 404, 'remote session not found');
    if (session.computer_id !== agent.computerId) {
      return sendError(res, 403, 'agent does not own this session');
    }
    if (session.status !== 'active') return sendError(res, 409, `session is ${session.status}, not active`);

    let body;
    try {
      body = await readFrame(req, FRAME_CAP);
    } catch (e) {
      const status = e.status || 500;
      if (!res.headersSent) sendError(res, status, e.message);
      if (status === 413) req.destroy();
      return;
    }
    if (!body || typeof body.kind !== 'string') return sendError(res, 400, 'expected { kind, data }');

    const s = state(id);
    s.agentSeen = Date.now();
    const frame = { id: nextSeq(s), event: body.kind, data: body.data ?? null };
    s.buffer.push(frame);
    trim(s);
    // Liveness is re-checked per frame: a session ended between two frames must not
    // keep delivering.
    if (!(await stillLive(id))) {
      sendJson(res, 409, { error: 'session-ended' });
      return;
    }
    for (const conn of s.conns) {
      try {
        writeFrame(conn, frame);
      } catch {
        /* torn down by its own close handler */
      }
    }
    // Only the length is ever recorded. Keystrokes and screen content are never
    // logged or audited -- this is remote control of a user's machine.
    sendJson(res, 202, { seq: frame.id, delivered: s.conns.length, bytes: JSON.stringify(frame.data ?? '').length });
  });

  // Background-friendly entry point: report whether any session's agent has gone
  // stale, so a caller can emit terminal events. Exported for the background tick.
  return router;
}

// Expire sessions whose agent stopped polling. Without this the operator watches a
// frozen screen indefinitely; with it, the stream is closed and the reason named.
export async function reapStaleRelays() {
  const out = { reaped: [], now: Date.now() };
  for (const [id, s] of sessions) {
    if (!s.conns.length || !s.agentSeen) continue;
    if (out.now - s.agentSeen < AGENT_STALE_MS) continue;
    const frame = { id: nextSeq(s), event: 'end', data: { reason: 'agent-unreachable' } };
    for (const conn of s.conns) {
      try {
        writeFrame(conn, frame);
        conn.end();
      } catch {
        /* already gone */
      }
    }
    out.reaped.push(id);
  }
  return out;
}
