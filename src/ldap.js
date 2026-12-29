// Minimal LDAPv3 client over raw TCP/TLS. node:net + node:tls only.
//
// Scope, deliberately: simple bind, search, unbind. No SASL, no StartTLS, no
// modify, no referral chasing. Everything here is BER/DER (X.690); LDAP forbids
// indefinite-length encoding, so every length written and read is definite.
//
// The parser is the part worth reading. TCP is a byte stream, not a message
// stream: one LDAPMessage can arrive in three chunks and three LDAPMessages can
// arrive in one. readTlv() therefore reports "need more bytes" by returning null
// instead of throwing, and decodeMessages() hands the unconsumed tail back. Every
// other framing bug in a hand-rolled LDAP client is throwing on a short buffer.
import net from 'node:net';
import tls from 'node:tls';
import { parseFilter, serializeFilter } from './ldap-filter.js';

export { parseFilter, serializeFilter };

// Refuse to buffer an unbounded frame: a hostile or broken peer can advertise a
// 4-byte length of 4GB and otherwise make this process allocate it.
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

export const SCOPES = { base: 0, one: 1, sub: 2 };

export const RESULT_CODES = {
  0: 'success',
  1: 'operationsError',
  2: 'protocolError',
  3: 'timeLimitExceeded',
  4: 'sizeLimitExceeded',
  5: 'compareFalse',
  6: 'compareTrue',
  7: 'authMethodNotSupported',
  8: 'strongAuthRequired',
  9: 'referral',
  10: 'adminLimitExceeded',
  11: 'unavailableCriticalExtension',
  12: 'confidentialityRequired',
  13: 'saslBindInProgress',
  16: 'noSuchAttribute',
  17: 'undefinedAttributeType',
  18: 'inappropriateMatching',
  19: 'constraintViolation',
  20: 'attributeOrValueExists',
  21: 'invalidAttributeSyntax',
  32: 'noSuchObject',
  33: 'aliasProblem',
  34: 'invalidDNSyntax',
  36: 'aliasDereferencingProblem',
  48: 'inappropriateAuthentication',
  49: 'invalidCredentials',
  50: 'insufficientAccessRights',
  51: 'busy',
  52: 'unavailable',
  53: 'unwillingToPerform',
  54: 'loopDetect',
  64: 'namingViolation',
  65: 'objectClassViolation',
  66: 'notAllowedOnNonLeaf',
  67: 'notAllowedOnRDN',
  68: 'entryAlreadyExists',
  69: 'objectClassModsProhibited',
  71: 'affectsMultipleDSAs',
  80: 'other',
};

// A failure an operator can act on needs the server's own words, not a number.
export function describeResult(code, diagnostic = '') {
  const n = Number(code);
  const name = RESULT_CODES[n] ?? 'unknownResultCode';
  const d = String(diagnostic || '').trim();
  return d ? `${name} (${n}): ${d}` : `${name} (${n})`;
}

export class LdapError extends Error {
  constructor(message, { resultCode = null, kind = 'ldap' } = {}) {
    super(message);
    this.name = 'LdapError';
    this.resultCode = resultCode;
    this.kind = kind;
    // 502: the directory server is a dependency and it is the thing that failed.
    this.status = 502;
  }
}

// ---- BER / DER encoding ---------------------------------------------------

export function encodeLength(n) {
  if (!Number.isInteger(n) || n < 0)
    throw new LdapError('BER length must be a non-negative integer', { kind: 'protocol' });
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

// tag-length-value. `tag` is the single identifier octet, already carrying the
// class and constructed bits (0x60 = [APPLICATION 0] constructed, 0x63 =
// [APPLICATION 3] constructed, and so on).
export function tlv(tag, value) {
  const v = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([Buffer.from([tag]), encodeLength(v.length), v]);
}

// Positive integers only (message ids, sizes, counts). Emitted shortest-form with
// a leading 0x00 when the top bit would otherwise read as a sign bit: DER would
// require two's complement here, and every value we send is non-negative.
function intBytes(n) {
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v) || v < 0)
    throw new LdapError('BER integer must be a non-negative number', { kind: 'protocol' });
  if (v === 0) return Buffer.from([0]);
  const bytes = [];
  for (let x = v; x > 0; x = Math.floor(x / 256)) bytes.unshift(x & 0xff);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return Buffer.from(bytes);
}

const octets = (s) => Buffer.from(String(s ?? ''), 'utf8');
const encInt = (n) => tlv(0x02, intBytes(n));
const encEnum = (n) => tlv(0x0a, intBytes(n));
const encBool = (b) => tlv(0x01, Buffer.from([b ? 0xff : 0x00]));
const encStr = (s) => tlv(0x04, octets(s));
const encSeq = (...parts) => tlv(0x30, Buffer.concat(parts));

// Choice[7] and [8] carry a raw OCTET STRING with no tag byte: the choice
// alternatives are implicit context tags over a single primitive value.
const rawStr = (s) => octets(s);

export function encFilter(node) {
  const n = typeof node === 'string' ? parseFilter(node) : node;
  if (!n || typeof n !== 'object')
    throw new LdapError('cannot encode a non-filter value', { kind: 'protocol' });
  switch (n.t) {
    case '&':
      return tlv(0xa0, Buffer.concat(n.items.map(encFilter)));
    case '|':
      return tlv(0xa1, Buffer.concat(n.items.map(encFilter)));
    case '!':
      return tlv(0xa2, encFilter(n.item));
    case '=':
      // "(attr=*)" is a presence test, not equality against the empty string.
      return n.v === undefined ? tlv(0x87, rawStr(n.k)) : tlv(0xa3, Buffer.concat([encStr(n.k), encStr(n.v)]));
    case ':': {
      const parts = [encStr(n.k)];
      if (n.v.initial != null) parts.push(tlv(0x80, octets(n.v.initial)));
      for (const a of n.v.any || []) parts.push(tlv(0x81, octets(a)));
      if (n.v.final != null) parts.push(tlv(0x82, octets(n.v.final)));
      return tlv(0xa4, Buffer.concat(parts));
    }
    case '>=':
      return tlv(0xa5, Buffer.concat([encStr(n.k), encStr(n.v)]));
    case '<=':
      return tlv(0xa6, Buffer.concat([encStr(n.k), encStr(n.v)]));
    case '~=':
      return tlv(0xa8, Buffer.concat([encStr(n.k), encStr(n.v)]));
    default:
      throw new LdapError(`cannot encode filter node ${JSON.stringify(n.t)}`, { kind: 'protocol' });
  }
}

function encControls(controls) {
  // Controls ::= SEQUENCE OF control Control, and [0] is an IMPLICIT tag, so the
  // [0] element's content IS the list of Control SEQUENCEs -- there is no extra
  // SEQUENCE wrapper inside it. DER omits criticality when it is FALSE.
  const items = controls.map((c) => {
    const parts = [encStr(c.type)];
    if (c.critical) parts.push(encBool(true));
    parts.push(tlv(0x04, Buffer.isBuffer(c.value) ? c.value : octets(c.value)));
    return encSeq(...parts);
  });
  return tlv(0xa0, Buffer.concat(items));
}
// LDAPMessage ::= SEQUENCE { messageID INTEGER, protocolOp CHOICE, controls [0] Controls OPTIONAL }
//
// controls belongs to the ENVELOPE, as the third field after protocolOp -- not
// inside the SearchRequest. Nesting it inside the op produces bytes a server
// silently ignores, so paged results never engage and a large domain syncs as a
// single truncated page that reports success.
export function encodeMessage(messageId, protocolOp, controls) {
  const parts = [encInt(messageId), protocolOp];
  if (controls && controls.length) parts.push(encControls(controls));
  return tlv(0x30, Buffer.concat(parts));
}

export function encodeBindRequest(messageId, dn, password) {
  // BindRequest ::= [APPLICATION 0] SEQUENCE { version, name, authentication }
  // authentication ::= simple [0] OCTET STRING
  return encodeMessage(messageId, tlv(0x60, Buffer.concat([
    encInt(3),
    encStr(dn),
    tlv(0x80, octets(password)),
  ])));
}

// UnbindRequest ::= [APPLICATION 2] NULL -- a primitive tag with zero content.
export function encodeUnbindRequest(messageId) {
  return encodeMessage(messageId, Buffer.from([0x42, 0x00]));
}

// RFC 2696 simple paged results. Not optional in practice: a directory server
// answers a plain search with at most one page (AD caps it at MaxPageSize, 500
// by default) and reports success, so a single unpaged search silently syncs a
// fraction of the domain and looks like it worked.
export const PAGED_RESULTS_OID = '1.2.840.113556.1.4.319';

// controlValue ::= SEQUENCE { size INTEGER, cookie OCTET STRING }; the cookie is
// opaque bytes, empty on the first page.
export function encodePagedControl(size, cookie) {
  return { type: PAGED_RESULTS_OID, critical: false, value: encSeq(encInt(size), tlv(0x04, cookie || Buffer.alloc(0))) };
}

// Pull size and the next cookie out of a paged-results controlValue.
export function parsePagedControl(buf) {
  if (!buf) return null;
  const seq = readTlv(buf, 0);
  if (!seq) return null;
  const kids = readChildren(buf, seq);
  if (kids.length < 1) return null;
  return { size: readInt(buf, kids[0]), cookie: kids[1] ? buf.subarray(kids[1].valueStart, kids[1].end) : Buffer.alloc(0) };
}


export function encodeSearchRequest(messageId, {
  baseDn = '', scope = 'sub', filter = '(objectClass=*)', attributes = [],
  sizeLimit = 0, timeLimit = 0, derefAliases = 0, typesOnly = false, controls = [],
} = {}) {
  const scopeValue = typeof scope === 'number' ? scope : SCOPES[scope];
  if (scopeValue === undefined)
    throw new LdapError(`unknown search scope ${JSON.stringify(scope)}`);
  const op = tlv(0x63, Buffer.concat([
    encStr(baseDn),
    encEnum(scopeValue),
    encEnum(derefAliases),
    encInt(sizeLimit),
    encInt(timeLimit),
    encBool(typesOnly),
    encFilter(filter),
    encSeq(...attributes.filter(Boolean).map(encStr)), // AttributeSelection ::= SEQUENCE OF
  ]));
  // controls ride on the envelope, not inside protocolOp.
  return encodeMessage(messageId, op, controls);
}

// ---- BER / DER decoding ---------------------------------------------------

// Returns the TLV starting at `off`, or null when the buffer does not yet hold
// the whole thing. Throws only on bytes that can never become valid.
export function readTlv(buf, off = 0) {
  if (off + 2 > buf.length) return null;
  const tag = buf[off];
  let p = off + 1;
  let len;
  const first = buf[p];
  if (first < 0x80) {
    len = first;
    p++;
  } else {
    const count = first & 0x7f;
    // 0x80 with no length bytes is the BER indefinite form. LDAP forbids it: a
    // peer that uses it never signals the end of a value, so it is a stream we
    // would hang on forever.
    if (count === 0)
      throw new LdapError('indefinite-length BER is not permitted in LDAP', { kind: 'protocol' });
    if (count > 4)
      throw new LdapError(`BER length field of ${count} bytes is not valid`, { kind: 'protocol' });
    if (off + 2 + count > buf.length) return null;
    len = 0;
    for (let i = 1; i <= count; i++) len = len * 256 + buf[p + i];
    if (len > MAX_MESSAGE_BYTES)
      throw new LdapError(`LDAP frame of ${len} bytes exceeds the ${MAX_MESSAGE_BYTES} byte limit`, { kind: 'protocol' });
    p += 1 + count;
  }
  const end = p + len;
  if (end > buf.length) return null;
  return { tag, start: off, headerLen: p - off, length: len, valueStart: p, end };
}

function readChildren(buf, t) {
  const out = [];
  let off = t.valueStart;
  while (off < t.end) {
    const child = readTlv(buf, off);
    if (!child)
      throw new LdapError('truncated BER element inside a constructed value', { kind: 'protocol' });
    out.push(child);
    off = child.end;
  }
  return out;
}

const text = (buf, t) => buf.subarray(t.valueStart, t.end).toString('utf8');

function readInt(buf, t) {
  if (!t.length) throw new LdapError('empty BER integer', { kind: 'protocol' });
  let v = 0;
  for (let i = t.valueStart; i < t.end; i++) v = v * 256 + buf[i];
  return v;
}

// LDAPResult ::= resultCode ENUMERATED, matchedDN LDAPDN, diagnosticMessage LDAPString, referral [3] OPTIONAL
function decodeResult(buf, t) {
  const kids = readChildren(buf, t);
  if (kids.length < 3)
    throw new LdapError(`LDAP response carried ${kids.length} fields, expected at least 3`, { kind: 'protocol' });
  const resultCode = readInt(buf, kids[0]);
  const diagnostic = text(buf, kids[2]);
  return {
    tag: t.tag,
    resultCode,
    ok: resultCode === 0,
    matchedDN: text(buf, kids[1]),
    diagnostic,
    message: resultCode === 0 ? 'success' : describeResult(resultCode, diagnostic),
  };
}

// SearchResultEntry ::= [APPLICATION 4] SEQUENCE { objectName LDAPDN, attributes PartialAttributeList }
function decodeEntry(buf, t) {
  const kids = readChildren(buf, t);
  if (kids.length !== 2)
    throw new LdapError(`searchResEntry carried ${kids.length} fields, expected 2`, { kind: 'protocol' });
  const attributes = {};
  for (const attr of readChildren(buf, kids[1])) {
    const parts = readChildren(buf, attr);
    if (parts.length !== 2)
      throw new LdapError('PartialAttribute carried an unexpected field count', { kind: 'protocol' });
    const type = text(buf, parts[0]);
    // Attribute names are case-insensitive in LDAP; lowercase keys so a caller
    // cannot miss on sAMAccountName vs samaccountname.
    const values = readChildren(buf, parts[1]).map((v) => buf.subarray(v.valueStart, v.end).toString('utf8'));
    attributes[type.toLowerCase()] = values.length === 1 ? values[0] : values;
  }
  return { tag: t.tag, dn: text(buf, kids[0]), attributes };
}

// controls [0] Controls, where Controls is SEQUENCE OF control. Decoded into a
// plain oid -> Buffer map because that is the only thing a caller ever asks of it.
function decodeControls(buf, t) {
  const out = new Map();
  if (!t || t.tag !== 0xa0) return out;
  // Controls ::= SEQUENCE OF Control, so the children of the [0] ARE the Control
  // SEQUENCEs -- there is no extra wrapper level to descend through.
  for (const c of readChildren(buf, t)) {
    const parts = readChildren(buf, c);
    if (!parts.length) continue;
    const value = parts[parts.length - 1];
    out.set(text(buf, parts[0]), value && value.tag === 0x04 ? buf.subarray(value.valueStart, value.end) : null);
  }
  return out;
}

// Decode one LDAPMessage. Returns null if the buffer holds only part of one.
export function decodeMessage(buf, off = 0) {
  const env = readTlv(buf, off);
  if (!env) return null;
  if (env.tag !== 0x30)
    throw new LdapError(`expected an LDAPMessage SEQUENCE, got tag 0x${env.tag.toString(16)}`, { kind: 'protocol' });
  const parts = readChildren(buf, env);
  if (parts.length < 2)
    throw new LdapError(`LDAPMessage carried ${parts.length} fields, expected at least 2`, { kind: 'protocol' });
  const op = parts[1];
  const base = { messageId: readInt(buf, parts[0]), tag: op.tag, end: env.end, controls: decodeControls(buf, parts[2]) };
  if (op.tag === 0x64) return { ...base, type: 'searchResEntry', ...decodeEntry(buf, op) };
  if (op.tag === 0x65) return { ...base, type: 'searchResDone', ...decodeResult(buf, op) };
  if (op.tag === 0x61) return { ...base, type: 'bindResponse', ...decodeResult(buf, op) };
  if (op.tag === 0x73)
    return { ...base, type: 'searchResRef', uris: readChildren(buf, op).map((u) => text(buf, u)) };
  return { ...base, type: 'unknown' };
}

// Pull every complete LDAPMessage out of `buf`, returning the unconsumed tail so
// a partial frame survives into the next chunk. This is the whole TCP framing job.
export function decodeMessages(buf) {
  const messages = [];
  let off = 0;
  for (;;) {
    const m = decodeMessage(buf, off);
    if (!m) break;
    messages.push(m);
    off = m.end;
  }
  return { messages, rest: buf.subarray(off) };
}

// ---- client ---------------------------------------------------------------

export class LdapClient {
  #socket = null;
  #buf = Buffer.alloc(0);
  #nextId = 1;
  #pending = new Map();
  #deadline = null;
  #closed = false;

  constructor({ timeoutMs = 10000, deadlineMs = 30000, tlsOptions = {}, allowPlaintext = false } = {}) {
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 10000;
    this.deadlineMs = Number(deadlineMs) > 0 ? Number(deadlineMs) : 30000;
    this.tlsOptions = tlsOptions || {};
    this.allowPlaintext = !!allowPlaintext;
    this.secure = false;
    this.server = null;
  }

  get closed() { return this.#closed; }

  nextId() {
    const id = this.#nextId++;
    if (this.#nextId > 0x7fffffff) this.#nextId = 1;
    return id;
  }

  #fail(err) {
    this.#closed = true;
    if (this.#deadline) { clearTimeout(this.#deadline); this.#deadline = null; }
    for (const [, p] of this.#pending) p.reject(err);
    this.#pending.clear();
    if (this.#socket) { try { this.#socket.destroy(); } catch { /* already gone */ } }
    this.#socket = null;
  }

  // A hard ceiling on the whole conversation. Without it a silent peer (firewalled
  // after accept, or an LDAP proxy that accepts and never answers) holds a request
  // open forever: an idle socket never errors and never times out on its own.
  #armDeadline() {
    if (this.#deadline) clearTimeout(this.#deadline);
    this.#deadline = setTimeout(() => this.#fail(new LdapError(
      `LDAP session to ${this.server || 'the directory'} exceeded the ${this.deadlineMs}ms deadline`,
      { kind: 'timeout' }
    )), this.deadlineMs);
    this.#deadline.unref?.();
  }

  async connect(url) {
    const u = new URL(String(url));
    const secure = u.protocol === 'ldaps:';
    if (!secure && !(u.protocol === 'ldap:' && this.allowPlaintext))
      throw new LdapError(
        `refusing plaintext LDAP: a bind to ${u.protocol}//${u.hostname} would send the bind password in clear text. ` +
        'Use ldaps://, or set verifyTls false to opt out explicitly.',
        { kind: 'tls' }
      );
    const host = u.hostname;
    const port = Number(u.port) || (secure ? 636 : 389);
    this.server = `${host}:${port}`;

    if (!secure) {
      console.warn(JSON.stringify({
        lvl: 'warn',
        msg: 'directory sync over PLAINTEXT ldap:// -- bind DN and password are unprotected on the wire',
        server: this.server,
      }));
    }

    const sock = secure
      ? tls.connect({
        host,
        port,
        servername: u.hostname,
        // Verification is on unless the operator explicitly turned it off, which
        // the sync route has already logged loudly at save time.
        rejectUnauthorized: this.tlsOptions.rejectUnauthorized !== false,
        ca: this.tlsOptions.ca,
      })
      : net.connect({ host, port });

    this.#socket = sock;
    sock.setTimeout(this.timeoutMs);
    await new Promise((resolve, reject) => {
      const onErr = (e) => { cleanup(); reject(new LdapError(`cannot reach ${this.server}: ${e.message}`, { kind: 'network' })); };
      const onReady = () => { cleanup(); resolve(); };
      const onTimeout = () => {
        cleanup();
        reject(new LdapError(`connecting to ${this.server} timed out after ${this.timeoutMs}ms`, { kind: 'timeout' }));
      };
      const cleanup = () => {
        sock.removeListener('error', onErr);
        sock.removeListener(secure ? 'secureConnect' : 'connect', onReady);
        sock.removeListener('timeout', onTimeout);
      };
      sock.once('error', onErr);
      sock.once('timeout', onTimeout);
      sock.once(secure ? 'secureConnect' : 'connect', onReady);
    });

    this.secure = secure;
    this.#armDeadline();

    sock.on('data', (chunk) => this.#onData(chunk));
    sock.on('error', (e) => this.#fail(new LdapError(`LDAP socket error: ${e.message}`, { kind: 'network' })));
    sock.on('timeout', () => this.#fail(new LdapError(
      `LDAP session to ${this.server} idle for ${this.timeoutMs}ms`, { kind: 'timeout' })));
    sock.on('close', () => {
      if (!this.#closed)
        this.#fail(new LdapError(`LDAP connection to ${this.server} closed unexpectedly`, { kind: 'network' }));
    });
    return this;
  }

  #onData(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    let messages;
    let rest;
    try {
      ({ messages, rest } = decodeMessages(this.#buf));
      this.#buf = rest;
    } catch (e) {
      this.#fail(e);
      return;
    }
    for (const m of messages) {
      const p = this.#pending.get(m.messageId);
      // An id we are not waiting on: unsolicited notification or an already
      // settled operation. Nothing to deliver, and nothing to crash over.
      if (!p) continue;
      // Retire the id only when this message ENDS the operation. A search spans
      // many messages under one id -- entries, then searchResDone -- and paging
      // re-uses that same id for every page. Deleting on the first done would
      // leave the second page's done with nothing to resolve, and the walk
      // would hang forever with no error.
      const terminal = m.type !== 'searchResEntry' && m.type !== 'searchResRef';
      if (terminal) this.#pending.delete(m.messageId);
      p.deliver(m);
    }
  }

  // One outstanding request per message id. Entries for a search arrive as many
  // messages under one id and are handed to onEntry; only the terminating
  // searchResDone resolves or rejects the promise.
  #request(id, bytes, { onEntry } = {}) {
    if (this.#closed || !this.#socket)
      return Promise.reject(new LdapError(
        `LDAP connection to ${this.server || 'the directory'} is not open`, { kind: 'network' }));
    return new Promise((resolve, reject) => {
      const p = {
        onEntry,
        deliver: (m) => {
          if (onEntry && (m.type === 'searchResEntry' || m.type === 'searchResRef')) {
            try { onEntry(m); } catch (e) { this.#fail(e); }
            return;
          }
          if (m.ok === false) {
            reject(new LdapError(describeResult(m.resultCode, m.diagnostic), { resultCode: m.resultCode }));
            return;
          }
          resolve(m);
        },
      };
      this.#pending.set(id, p);
      this.#socket.write(bytes, (e) => {
        if (e) reject(new LdapError(`LDAP write failed: ${e.message}`, { kind: 'network' }));
      });
    });
  }

  // Simple bind only. A wrong password comes back as invalidCredentials (49) with
  // the server's own diagnostic, which is why the error carries the code.
  async bind(dn = '', password = '') {
    const id = this.nextId();
    return this.#request(id, encodeBindRequest(id, dn, password));
  }

  // Streams entries through onEntry instead of collecting them, so a search over
  // a whole domain costs one entry of memory at a time. maxEntries stops the walk
  // once the caller's cap is reached and reports truncated, rather than letting a
  // runaway directory push unbounded rows at us.
  //
  // With pageSize set, this loops paged-results pages until the server hands back
  // an empty cookie. Without the loop a directory that caps a single response
  // would return one page and report success, and the sync would quietly import a
  // fraction of the domain.
  async search(options = {}) {
    const pageSize = Number(options.pageSize) || 0;
    const max = Number(options.maxEntries) || 0;
    let entries = 0;
    let truncated = false;
    let cookie = Buffer.alloc(0);
    let pages = 0;
    let last = null;
    do {
      const id = this.nextId();
      const controls = pageSize
        ? [encodePagedControl(pageSize, cookie), ...(options.controls || [])]
        : (options.controls || []);
      const done = await this.#request(id, encodeSearchRequest(id, { ...options, controls }), {
        onEntry: (m) => {
          if (truncated || m.type !== 'searchResEntry') return;
          if (max && entries >= max) { truncated = true; return; }
          entries++;
          if (max && entries >= max) truncated = true;
          if (options.onEntry && options.onEntry(m) === false) truncated = true;
        },
      });
      last = done;
      pages++;
      const paged = pageSize ? parsePagedControl(done.controls?.get(PAGED_RESULTS_OID)) : null;
      // An empty cookie is how a server says "that was the last page". A server
      // that ignores paged-results sends no control at all, so that also stops.
      if (!paged || !paged.cookie || paged.cookie.length === 0) break;
      cookie = paged.cookie;
    } while (!truncated);
    return { entries, truncated, pages, resultCode: last?.resultCode ?? 0, message: last?.message ?? 'success' };
  }

  // Best-effort unbind then close. A failed unbind must not mask the result of
  // the operation that ran before it, so this reports rather than throws.
  async unbind() {
    if (this.#closed || !this.#socket) { this.close(); return false; }
    let ok = true;
    try {
      this.#socket.write(encodeUnbindRequest(this.nextId()));
    } catch {
      ok = false;
    }
    this.close();
    return ok;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#deadline) { clearTimeout(this.#deadline); this.#deadline = null; }
    for (const [, p] of this.#pending)
      p.reject(new LdapError('LDAP connection closed before the response arrived', { kind: 'network' }));
    this.#pending.clear();
    if (this.#socket) { try { this.#socket.destroy(); } catch { /* already gone */ } }
    this.#socket = null;
  }
}

// Connect, bind, and hand back a client ready for searching, so the caller has one
// setup path and one finally block. Always unbind the result.
export async function connectAndBind({ url, dn = '', password = '', timeoutMs, deadlineMs, tlsOptions, allowPlaintext = false }) {
  const client = new LdapClient({ timeoutMs, deadlineMs, tlsOptions, allowPlaintext });
  try {
    await client.connect(url);
  } catch (e) {
    client.close();
    throw e;
  }
  try {
    const res = await client.bind(dn, password);
    if (!res.ok)
      throw new LdapError(`LDAP bind as ${dn || '(anonymous)'} failed: ${describeResult(res.resultCode, res.diagnostic)}`,
        { resultCode: res.resultCode });
    return client;
  } catch (e) {
    client.close();
    throw e;
  }
}