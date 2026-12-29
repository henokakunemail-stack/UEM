// LDAP search filter (RFC 4515): parse, serialize, escape.
//
// No imports and no I/O, deliberately: this is the half of the LDAP client that
// an operator can break with a typo in a filter string, and keeping it separate
// makes it testable without a socket.

const MAX_DEPTH = 32;
const MAX_LEN = 4096;

// A malformed filter is the caller's mistake, not a server fault, so it carries the
// status the route layer already knows how to turn into a 400.
export class FilterError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

// RFC 4515 section 3: the four specials plus NUL, each as a \XX hex pair.
export function escapeValue(v) {
  return String(v).replace(/[\0()*\\]/g, (c) =>
    '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

// Inverse of escapeValue. \XX unescapes to a byte; \c passes the character through.
export function unescapeValue(v) {
  return String(v).replace(/\\([0-9a-fA-F]{2})|\\(.)/g, (_, hex, ch) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : ch);
}

// Split an unescaped substring value such as "jo*n*" into its BER parts. Kept here
// rather than in ldap.js because the * splitting rules are filter syntax.
export function parseSubstring(raw) {
  const parts = [];
  let cur = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\') { cur += raw[i] + (raw[i + 1] || ''); i++; continue; }
    if (raw[i] === '*') { parts.push(cur); cur = ''; continue; }
    cur += raw[i];
  }
  parts.push(cur);
  const out = { initial: parts[0] ? unescapeValue(parts[0]) : null, any: [], final: null };
  for (let i = 1; i < parts.length - 1; i++) out.any.push(unescapeValue(parts[i]));
  if (parts[parts.length - 1]) out.final = unescapeValue(parts[parts.length - 1]);
  return out;
}

// Recursive-descent parser. Returns a node tree:
//   { t: '&'|'|', items: [] }        conjunction / disjunction
//   { t: '!', item }                 negation
//   { t: '=', k, v }                 equality; v undefined means present (k=*)
//   { t: ':'|'~='|'>='|'<=', k, v }  substring / approx / ge / le
export function parseFilter(src) {
  if (typeof src !== 'string') throw new FilterError('LDAP filter must be a string');
  const s = src.trim();
  if (s.length > MAX_LEN) throw new FilterError(`LDAP filter is longer than ${MAX_LEN} characters`);
  if (!s) throw new FilterError('LDAP filter is empty');

  let i = 0;
  const fail = (why) => {
    throw new FilterError(
      `invalid LDAP filter: ${why} at position ${i} of ${JSON.stringify(src)}`
    );
  };
  const readAttr = () => {
    let k = '';
    while (i < s.length && !'=~<>:()'.includes(s[i])) k += s[i++];
    if (!k) fail('expected an attribute name');
    return k;
  };
  // Returns the RAW value text with escapes still in place, so the caller can
  // tell an unescaped "*" (a presence test) from an escaped one (\2a is a literal
  // star and must stay an equality).
  const readValue = () => {
    if (s[i] === ')') return undefined;
    let v = '';
    while (i < s.length && s[i] !== ')') {
      if (s[i] === '\\') { v += s[i] + (s[i + 1] || ''); i += 2; continue; }
      v += s[i++];
    }
    return v;
  };
  const item = () => {
    const k = readAttr();
    let op = null;
    if (s.startsWith('<=', i)) op = '<=';
    else if (s.startsWith('>=', i)) op = '>=';
    else if (s.startsWith('~=', i)) op = '~=';
    else if (s[i] === '=') op = '=';
    if (!op) fail('expected a filter operator such as =');
    i += op.length;
    if (op === '=' && s[i] === ':') { i++; return { t: ':', k, v: parseSubstring(readValue() ?? '') }; }
    const raw = readValue();
    // "(attr=*)" is a presence test (Filter[7]), not an equality against "*".
    // Reading it as the literal value would encode a present attribute as one
    // whose value is a star, which matches nothing.
    if (op === '=' && (raw === undefined || raw === '*')) return { t: '=', k };
    // Unescape to the real value. serializeFilter() escapes again on the way
    // out, so parse -> serialize is a true round-trip; keeping the escapes in
    // place here would double-escape them and change what the filter matches.
    return { t: op, k, v: unescapeValue(raw) };
  };
  // RFC 4515: filter = LPAREN filtercomp RPAREN, and filtercomp is and / or / not
  // / item. The parentheses are owned by filter, so a nested `&`/`|` group is
  // closed by ")" and never by the operator character itself -- parsing a set as
  // if it closed on "&" is what makes `(&a&b)` (invalid) and `(&(a)(b))` (valid)
  // behave backwards.
  const node = (depth) => {
    if (depth > MAX_DEPTH) fail('filter is nested too deeply');
    if (s[i] !== '(') fail('expected an opening parenthesis');
    i++;
    const c = s[i];
    if (c === '&' || c === '|') {
      i++;
      const items = [];
      while (s[i] === '(') items.push(node(depth + 1));
      if (!items.length) fail(`operator ${c} needs at least one filter`);
      if (s[i] !== ')') fail(`expected a closing parenthesis after the ${c} group`);
      i++;
      return { t: c, items };
    }
    if (c === '!') {
      i++;
      const inner = node(depth + 1);
      if (s[i] !== ')') fail('expected a closing parenthesis after !');
      i++;
      return { t: '!', item: inner };
    }
    if (c === undefined) fail('unexpected end of filter');
    const n = item();
    if (s[i] !== ')') fail('expected a closing parenthesis');
    i++;
    return n;
  };

  const out = node(0);
  if (i !== s.length) fail('trailing characters after the filter');
  return out;
}

// Node tree (or filter text) back to RFC 4515 text. Round-trips parseFilter.
export function serializeFilter(node) {
  const n = typeof node === 'string' ? parseFilter(node) : node;
  if (!n || typeof n !== 'object') throw new FilterError('cannot serialize a non-filter value');
  switch (n.t) {
    case '&':
    case '|':
      if (!Array.isArray(n.items) || !n.items.length)
        throw new FilterError(`operator ${n.t} needs at least one filter`);
      return `(${n.t}${n.items.map(serializeFilter).join('')})`;
    case '!':
      return `(!${serializeFilter(n.item)})`;
    case '=':
      return n.v === undefined ? `(${n.k}=*)` : `(${n.k}=${escapeValue(n.v)})`;
    case ':': {
      // Substring filters are already structured (initial/any/final), so escape
      // each part rather than the whole value -- escaping the assembled string
      // would turn its wildcards into literals.
      if (!n.v || typeof n.v !== 'object') throw new FilterError('substring filter needs its parts');
      const parts = [];
      if (n.v.initial != null) parts.push(escapeValue(n.v.initial));
      for (const a of n.v.any || []) parts.push(escapeValue(a), '*');
      if (n.v.final != null) parts.push(escapeValue(n.v.final));
      return `(${n.k}:${parts.join('*')})`;
    }
    case '~=':
    case '>=':
    case '<=':
      if (n.v === undefined) throw new FilterError(`operator ${n.t} needs a value`);
      return `(${n.k}${n.t}${n.v})`;
    default:
      throw new FilterError(`unknown filter node ${JSON.stringify(n.t)}`);
  }
}

// Convenience for the sync route: always combine, so the objectClass guard can
// never be left out of a hand-written filter.
export function and(...items) {
  const parts = items.filter((x) => x != null && x !== '').map((x) =>
    typeof x === 'string' ? parseFilter(x) : x);
  if (!parts.length) return parseFilter('(objectClass=*)');
  if (parts.length === 1) return parts[0];
  return { t: '&', items: parts };
}