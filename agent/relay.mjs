// Agent-side relay client. Long-polls the server for operator input and posts screen
// frames back. Node stdlib only, same as the rest of the project.
//
// Split from agent.mjs deliberately: relay is optional, has different cadence needs
// (it only matters while a session is active) and different failure modes (a wedged
// remote-control channel must never take the inventory loop down with it).
//
// Config, matching agent.mjs:
//   UEM_SERVER           base URL, default http://127.0.0.1:3000
//   UEM_AGENT_TOKEN      per-machine credential from enrollment, or read from state
//   UEM_STATE_DIR        where that credential lives
//   UEM_RELAY_INTERVAL_MS  poll gap when idle, default 5000
//   UEM_RELAY_TIMEOUT_MS   per-request timeout, default 30000
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_RELAY_INTERVAL_MS = 5000;
export const DEFAULT_RELAY_TIMEOUT_MS = 30000;

export function relayConfig(env = process.env, stateDir = env.UEM_STATE_DIR) {
  const base = (env.UEM_SERVER || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const dir = stateDir || join(__dirname, '.state');
  let token = env.UEM_AGENT_TOKEN || null;
  // Same on-disk shape agent.mjs uses, so a machine already enrolled needs no
  // reconfiguration to gain relay.
  if (!token) {
    const f = join(dir, 'agent.json');
    if (existsSync(f)) {
      try {
        token = JSON.parse(readFileSync(f, 'utf8')).token || null;
      } catch {
        token = null;
      }
    }
  }
  return {
    base,
    token,
    intervalMs: Number(env.UEM_RELAY_INTERVAL_MS || DEFAULT_RELAY_INTERVAL_MS),
    timeoutMs: Number(env.UEM_RELAY_TIMEOUT_MS || DEFAULT_RELAY_TIMEOUT_MS),
    fetch: env.UEM_FETCH || globalThis.fetch,
  };
}

// One poll/dispatch cycle, exported so it is testable without a timer.
// Returns what it did, so a caller can assert on observed state rather than on the
// absence of an exception.
export async function relayOnce(sessionId, cfg, { sendFrame } = {}) {
  const out = { sessionId, polled: false, received: 0, sent: 0, skipped: null, error: null };
  if (!cfg.token) {
    out.skipped = 'no agent token';
    return out;
  }
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    out.skipped = 'no active session id';
    return out;
  }

  const headers = {
    'x-agent-token': cfg.token,
    'content-type': 'application/json',
  };
  const timeout = AbortSignal.timeout(cfg.timeoutMs);

  // -- collect operator input
  try {
    const r = await cfg.fetch(`${cfg.base}/api/agent/remote-sessions/${sessionId}/relay`, {
      headers,
      signal: timeout,
    });
    if (r.status === 409 || r.status === 404) {
      // Session ended or never existed. Reported, not thrown: the caller decides
      // whether to stop polling.
      out.skipped = `server said ${r.status}`;
      return out;
    }
    if (r.ok) {
      const body = await r.json();
      out.polled = true;
      out.streamPos = body.streamPos ?? 0;
      for (const item of body.pending || []) {
        out.received++;
        if (typeof sendFrame !== 'function') continue;
        try {
          await sendFrame(item);
        } catch (e) {
          // One bad input must not abandon the rest of the batch.
          out.error = `input ${item.id}: ${e.message}`;
        }
      }
    } else {
      out.skipped = `poll returned ${r.status}`;
    }
  } catch (e) {
    out.error = `poll failed: ${e.message}`;
    return out;
  }

  // -- push a frame if asked to
  if (typeof sendFrame === 'function' && out.polled) {
    try {
      const frame = await sendFrame(null);
      if (frame && typeof frame === 'object') {
        const r = await cfg.fetch(`${cfg.base}/api/agent/remote-sessions/${sessionId}/relay`, {
          method: 'POST',
          headers,
          body: JSON.stringify(frame),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
        if (r.ok) out.sent++;
        else out.skipped = `send returned ${r.status}`;
      }
    } catch (e) {
      out.error = out.error || `send failed: ${e.message}`;
    }
  }
  return out;
}

// Loop form. Not imported by agent.mjs -- an operator or the service host runs this
// alongside the main agent loop while a session is active.
export async function runRelay(sessionId, cfg = relayConfig(), opts = {}) {
  const { signal, sendFrame, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = opts;
  let last = null;
  while (!signal?.aborted) {
    last = await relayOnce(sessionId, cfg, { sendFrame });
    if (signal?.aborted) break;
    // A hard failure backs off further than the idle gap: hammering an unreachable
    // server is how a relay client takes the host down with it.
    const gap = last.error ? cfg.intervalMs * 4 : cfg.intervalMs;
    await sleep(gap);
  }
  return last;
}
