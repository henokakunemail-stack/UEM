// UEM console. No framework, no build step: one module, hash routing, string templates.
// Obsidian Cyber-Tech Design System. Zero external dependencies.
// Strict CSP: script-src 'self'; style-src 'self'. All charts are pure native SVG.

const $ = (s, r = document) => r.querySelector(s);
const view = $('#view');
const nav = $('#nav');

let me = null;

// ---- theme management ---------------------------------------------------
const THEME_KEY = 'uem_theme';
const SUN_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
const MOON_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;

function getPreferredTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {}
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function updateThemeUI(theme) {
  const isLight = theme === 'light';
  const icon = isLight ? MOON_ICON : SUN_ICON;
  const label = isLight ? 'Beralih ke Mode Gelap' : 'Beralih ke Mode Terang';
  for (const btn of [$('#themeToggle'), $('#loginThemeToggle')]) {
    if (!btn) continue;
    btn.innerHTML = icon;
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {}
  updateThemeUI(theme);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
}

// Immediate theme bootstrap before rendering to prevent FOUC
const bootTheme = getPreferredTheme();
document.documentElement.setAttribute('data-theme', bootTheme);
updateThemeUI(bootTheme);

$('#themeToggle')?.addEventListener('click', toggleTheme);
$('#loginThemeToggle')?.addEventListener('click', toggleTheme);

if (window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', (e) => {
    try {
      if (!localStorage.getItem(THEME_KEY)) {
        applyTheme(e.matches ? 'light' : 'dark');
      }
    } catch {}
  });
}

async function api(path, opts = {}) {
  let r;
  try {
    r = await fetch(path, {
      ...opts,
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    });
  } catch (e) {
    setConn(false);
    throw e;
  }
  setConn(true);
  if (r.status === 401) {
    showLogin();
    throw new Error('session expired — sign in again');
  }
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(body?.error || `${path} -> ${r.status}`);
  return body;
}

// Reachability is only claimed when a response actually arrived, never optimistically.
function setConn(ok) {
  const el = $('#conn');
  if (!el) return;
  el.textContent = ok ? 'connected' : 'server unreachable';
  el.className = `pill ${ok ? 'ok' : 'err'}`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- chrome -------------------------------------------------------------

// Debounce timers, tracked so a navigation can cancel them.
//
// Each was a `let timer` closed over inside a pages.* function, which put it beyond the
// reach of route(). Typing one character and navigating inside the debounce window left
// the timer alive to fire against a DOM that had already been replaced: $('#rows') was
// null, so the async ones became unhandled rejections that never reached toast() and the
// synchronous one threw a TypeError inside setTimeout. Silent in every case.
//
// The callbacks still null-check their element. The tracker stops the timer from firing
// at all; the check is what makes a timer that escaped anyway harmless.
const pendingTimers = new Set();

function debounce(fn, ms) {
  return (...args) => {
    // One live timer per call site: the newest keystroke replaces the previous one.
    debounce.pending.get(fn)?.();
    const handle = setTimeout(() => {
      pendingTimers.delete(handle);
      debounce.pending.delete(fn);
      fn(...args);
    }, ms);
    pendingTimers.add(handle);
    debounce.pending.set(fn, () => {
      clearTimeout(handle);
      pendingTimers.delete(handle);
      debounce.pending.delete(fn);
    });
  };
}
debounce.pending = new Map();

function clearPendingTimers() {
  for (const cancel of debounce.pending.values()) cancel();
  for (const handle of pendingTimers) clearTimeout(handle);
  pendingTimers.clear();
  debounce.pending.clear();
}

// toast() is the app's only error surface -- mut() and guard() both funnel here -- and the
// element is created at runtime, so nothing in index.html could carry the ARIA role. A
// role="alert" on a node inserted with its text already set is unreliable across screen
// readers, so the element is appended empty and filled on the next frame: that guarantees
// the addition is observed as a change rather than as the initial content.
function toast(msg, isError = false) {
  $('#toast')?.remove();
  const t = document.createElement('div');
  t.id = 'toast';
  t.className = `toast${isError ? ' err' : ''}`;
  t.setAttribute('role', isError ? 'alert' : 'status');
  t.setAttribute('aria-live', isError ? 'assertive' : 'polite');
  document.body.appendChild(t);
  requestAnimationFrame(() => { t.textContent = msg; });
  setTimeout(() => t.remove(), isError ? 6000 : 3000);
}

// A guard around every mutating call, so a failed action reports why instead of
// silently re-rendering the page as if it had worked.
function guard(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      toast(e.message, true);
    }
  };
}

// Mutating button handler: guard() plus a double-submit gate, in one wrapper.
//
// Double-click was unguarded everywhere: 34 mutating call sites, zero `disabled =`. On
// #dgo that is two fleet-wide deployments and two full sets of job_queue rows from one
// click, and the server has no idempotency key anywhere -- the only `idempot` hit in the
// repo is content-addressed package upload, which does not cover creating a deployment.
//
// Composed here rather than at each call site so it cannot be forgotten on one of them:
// `guard(once($('#x'), fn))` needed two nested calls, and nesting is exactly what gets
// dropped when someone adds the 35th button. A missed guard is invisible; a missed
// `disabled` is too. The button is disabled for the duration and restored in finally, so
// a failed action stays retryable.
//
// ponytail: client-side only. An operator with two tabs, or a retry that crosses a proxy
// timeout, still gets two deployments. Add a server idempotency key when either of those
// is a real occurrence rather than a theoretical one.
function mut(btn, fn) {
  return async (...args) => {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await fn(...args);
    } catch (e) {
      toast(e.message, true);
    } finally {
      btn.disabled = false;
    }
  };
}

function statusPill(s) {
  const cls = s === 'online' ? 'ok' : s === 'offline' ? 'err' : s === 'overdue' ? 'warn' : 'dim';
  return `<span class="pill ${cls}">${esc(s || 'unknown')}</span>`;
}

function sessionPill(s) {
  const cls = s === 'active' ? 'ok' : ['ended', 'denied', 'expired'].includes(s) ? 'dim' : 'warn';
  return `<span class="pill ${cls}">${esc(s || 'unknown')}</span>`;
}

// A single stat line as a proportional bar. CSP style-src 'self' forbids inline styles,
// so width is managed via CSS class steps w1 through w10.
function bar(rows) {
  if (!rows || !rows.length) return '<div class="dim">nothing recorded</div>';
  const max = Math.max(...rows.map((r) => Number(r.n || 0)), 1);
  return rows.map((r) => `
    <div class="meter">
      <span class="meter-l">${esc(r.state || r.status)}</span>
      <span class="meter-t"><i class="${w10(Math.round((Number(r.n || 0) / max) * 10))}"></i></span>
      <span class="meter-n">${Number(r.n || 0)}</span>
    </div>`).join('');
}

const w10 = (n) => `w${Math.max(1, Math.min(10, n))}`;

function auditRows(items) {
  return table(
    [{ label: 'When' }, { label: 'User' }, { label: 'Action' }, { label: 'Target' }, { label: 'Detail' }],
    (items || []).map((x) => ({
      id: x.id,
      cells: `<td class="dim">${when(x.created_at)}</td>
        <td>${esc(x.username || '—')}</td>
        <td><code>${esc(x.action)}</code></td>
        <td class="dim">${esc(x.target || '—')}</td>
        <td class="dim"><code>${esc(truncate(x.detail, 90))}</code></td>`,
    }))
  );
}

function truncate(s, n) {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function when(iso) {
  if (!iso) return '<span class="dim">—</span>';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return `<span class="dim">${esc(iso)}</span>`;
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
  return d.toISOString().slice(0, 10);
}

// Renders a sortable/paginated table shell.
//
// tabindex="0" on every clickable row: all 25 call sites that pass `onRow` open a detail
// view that was otherwise reachable only with a mouse. The keydown handling is registered
// once, in the view click listener below, rather than per-row -- 25 attribute-wired inline
// handlers would be 25 places to forget, and this table function is the single place every
// row shape comes through.
function table(cols, rows, { onRow } = {}) {
  if (!rows.length) return `<div class="dim">nothing to show</div>`;
  return `<div class="tbl-wrap"><table><thead><tr>${cols.map((c) => `<th scope="col">${esc(c.label)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr${onRow ? ` class="clickable" tabindex="0" data-id="${r.id}"` : ''}>${r.cells}</tr>`).join('')}</tbody></table></div>`;
}

// ---- SVG Chart Generators (Zero-Dependency & CSP-Compliant) -------------

// Native SVG Donut Chart with presentation XML attributes
function svgDonut(slices, { totalLabel = 'Endpoints', size = 170, radius = 62, stroke = 22 } = {}) {
  const total = slices.reduce((n, s) => n + Number(s.count || 0), 0);
  const circ = 2 * Math.PI * radius;
  let offset = 0;

  const circles = slices.map((s) => {
    const count = Number(s.count || 0);
    if (!total || count <= 0) return '';
    const arc = (count / total) * circ;
    const circle = `<circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="${s.color}" stroke-width="${stroke}" stroke-dasharray="${arc.toFixed(2)} ${(circ - arc).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}"></circle>`;
    offset += arc;
    return circle;
  }).filter(Boolean).join('');

  const bgCircle = `<circle class="chart-track" cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke-width="${stroke}"></circle>`;

  const svg = `
    <div class="donut-wrap">
      <svg class="donut-svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
        ${bgCircle}
        ${circles}
      </svg>
      <div class="donut-center">
        <span class="donut-val">${total}</span>
        <span class="donut-lbl">${esc(totalLabel)}</span>
      </div>
    </div>`;

  const legend = `
    <div class="chart-legend">
      ${slices.map((s) => {
        const count = Number(s.count || 0);
        const pct = total ? Math.round((count / total) * 100) : 0;
        return `
          <div class="legend-row">
            <div class="legend-title">
              <svg width="10" height="10" class="legend-dot" viewBox="0 0 10 10">
                <circle cx="5" cy="5" r="4" fill="${s.color}"></circle>
              </svg>
              <span>${esc(s.label)}</span>
            </div>
            <div>
              <span class="legend-num">${count}</span>
              <span class="legend-pct">(${pct}%)</span>
            </div>
          </div>`;
      }).join('')}
    </div>`;

  return { svg, legend };
}

// Circular progress ring gauge for compliance percentage
function svgProgressRing(percent, { color = '#38bdf8', label = 'Compliant', size = 110, radius = 42, stroke = 10, unknown = false } = {}) {
  const circ = 2 * Math.PI * radius;
  const pct = Math.max(0, Math.min(100, Number(percent) || 0));
  const arc = (pct / 100) * circ;
  // unknown draws the empty track and an em dash. Rendering it as 0% would say
  // "nothing passed", which is a measured claim; there is no measurement.
  return `
    <div class="gauge-wrap">
      <svg class="gauge-svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
        <circle class="chart-track" cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke-width="${stroke}"></circle>
        ${unknown ? '' : `<circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-dasharray="${arc.toFixed(2)} ${(circ - arc).toFixed(2)}" stroke-dashoffset="0"></circle>`}
      </svg>
      <div class="donut-center">
        <span class="gauge-val">${unknown ? '&mdash;' : `${pct}%`}</span>
        <span class="donut-lbl">${esc(label)}</span>
      </div>
    </div>`;
}

// Horizontal bar list for OS distribution
function svgHBarList(items) {
  if (!items.length) return '<div class="dim">nothing recorded</div>';
  const max = Math.max(...items.map((x) => x.count), 1);
  return `
    <div class="hbar-list">
      ${items.map((x) => {
        const pct = Math.round((x.count / max) * 100);
        const wClass = `w${Math.max(1, Math.min(10, Math.round(pct / 10)))}`;
        return `
          <div class="hbar-item">
            <div class="hbar-meta">
              <span>${esc(x.label)}</span>
              <span class="num"><b>${x.count}</b> <span class="dim">(${pct}%)</span></span>
            </div>
            <div class="meter-t"><i class="${wClass}"></i></div>
          </div>`;
      }).join('')}
    </div>`;
}

// ---- event routing ------------------------------------------------------

let rowHandler = null;
let clickHandler = null;
let rowKeys = null;

function onRowClick(onRow) {
  rowHandler = (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    guard(onRow)(tr.dataset.id);
  };
  rowKeys = (e) => {
    // Enter and Space are what a keyboard user expects on something that looks like a
    // link. Space would otherwise scroll the page, so preventDefault is required.
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    e.preventDefault();
    guard(onRow)(tr.dataset.id);
  };
}

// #view carries tabindex="-1", so this is a programmatic focus only: it stays out of the
// tab order but a screen reader and a keyboard user land on the page that just rendered
// instead of resuming from a node the re-render destroyed.
//
// Focus has to land AFTER the render, not on the click. The page functions are async: a
// row click starts computerDetail(), returns, and the re-render lands a tick later. Calling
// this synchronously focuses #view while it still holds the previous page's (or the
// loading placeholder's) content, and the focus then follows the innerHTML replacement --
// leaving the browser to fall back to <body>. A microtask is the earliest point at which a
// handler that renders synchronously has finished; route() calls this again after its await
// for the async page functions.
function focusView() {
  queueMicrotask(() => view.focus({ preventScroll: true }));
}

function onActions(fn) {
  clickHandler = fn;
}

view.addEventListener('click', (e) => {
  const target = e.target.closest('[data-id], [data-id] *, button');
  const attrs = target ? Object.keys(target.dataset) : [];
  if (attrs.some((a) => a !== 'id')) clickHandler?.(e);
  else rowHandler?.(e);
  // Both branches can replace #view: onRowClick and onActions call the page function
  // directly rather than going through route(), so route()'s own focus move does not cover
  // a detail view opened by clicking a row. Without this, focus stays on the <tr> the
  // re-render just destroyed and the browser falls back to <body> -- a keyboard user who
  // opened a detail view is then tabbing from the top of the document with no idea where
  // they are. Doing it in the single listener covers both branches and all 29 call sites.
  focusView();
});

// Keyboard equivalent of clicking a row. Enter/Space on a focused <tr> reaches the same
// detail view as a click, which is the only way the 25 onRow call sites were reachable
// without a pointing device. Guarded to rows inside `view` and null-checked because the
// listener stays armed while a stale page's DOM is being replaced.
view.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  if (!e.target.closest('tr[data-id]')) return;
  rowKeys?.(e);
});

function showLogin() {
  // Tear down what the last session left running before the app is hidden.
  //
  // `location.hash = ''` does fire hashchange, but route() bails on its first line when
  // `me` is null -- which it already is by here -- so the teardown that route() normally
  // does never happens. Left running: the EventSource keeps pulling frames into a #screen
  // node that is inside the now-hidden #app, and rowHandler/clickHandler stay armed on
  // the hidden view. An 8-hour idle expiry lands here, so this is the normal path out of
  // a session, not an edge case.
  stopStream();
  rowHandler = null;
  clickHandler = null;
  rowKeys = null;
  clearPendingTimers();
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
  me = null;
  location.hash = '';
}

// ---- icons library ------------------------------------------------------

const ICONS = {
  gauge: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4M4.93 4.93l2.83 2.83M2 12h4M4.93 19.07l2.83-2.83M12 22v-4M19.07 19.07l-2.83-2.83M22 12h-4M19.07 4.93l-2.83 2.83"/><circle cx="12" cy="12" r="3"/></svg>`,
  barChart: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>`,
  laptop: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="2" y1="20" x2="22" y2="20"/></svg>`,
  users: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  box: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>`,
  rocket: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/></svg>`,
  shield: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
  terminal: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`,
  remote: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
  checkSquare: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
  bell: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`,
  directory: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`,
  key: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-1.5 1.5L14 9l-3 3-3-3-4 4 4 4 1-1 3 3 7-7 3.5-3.5z"/><circle cx="7.5" cy="16.5" r="2.5"/></svg>`,
};

function showApp(user) {
  me = user;
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');

  // User Profile in sidebar footer
  const displayName = user.displayName || user.username || 'Admin';
  const roleName = (user.role || 'viewer').toUpperCase();
  const initials = (displayName.match(/\b\w/g) || [displayName.slice(0, 2)]).slice(0, 2).join('').toUpperCase();

  const avatarEl = $('#avatarInitials');
  if (avatarEl) avatarEl.textContent = initials;
  const whoEl = $('#who');
  if (whoEl) whoEl.textContent = displayName;
  const roleEl = $('#whoRole');
  if (roleEl) roleEl.textContent = roleName;

  // Grouped Navigation
  const allowed = PAGES.filter((p) => !p.minRole || RANK[me.role] >= RANK[p.minRole]);
  const categories = [...new Set(allowed.map((p) => p.category))];

  nav.innerHTML = categories.map((cat) => `
    <div class="nav-section-title">${esc(cat)}</div>
    ${allowed.filter((p) => p.category === cat).map((p) => `
      <a href="#/${p.id}" class="nav" data-nav-id="${p.id}">
        <span class="nav-icon">${ICONS[p.icon] || ''}</span>
        <span class="nav-text">${esc(p.label)}</span>
        <span class="nav-badge hidden" id="badge-${p.id}"></span>
      </a>
    `).join('')}
  `).join('');

  if (!location.hash) location.hash = '#/dashboard';
  route();
}

function closeDrawer() {
  $('#sidebar').classList.remove('open');
  $('#navToggle').setAttribute('aria-expanded', 'false');
}
nav.addEventListener('click', closeDrawer);

$('#navToggle').addEventListener('click', () => {
  const open = $('#sidebar').classList.toggle('open');
  $('#navToggle').setAttribute('aria-expanded', String(open));
});

const RANK = { viewer: 1, operator: 2, admin: 3 };

// preventDefault() runs BEFORE the one-shot gate, not inside it. An early return from
// mut() skips the wrapped body, and a skipped e.preventDefault() means the browser does a
// native GET submit to the same URL -- navigating away with the password in the query
// string, which is the exact opposite of what the guard is for.
$('#loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  mut($('#loginForm button[type=submit]'), async () => {
    $('#loginErr').textContent = '';
    try {
      const b = await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ username: $('#u').value, password: $('#p').value }),
      });
      showApp(b.user);
    } catch (err) {
      $('#loginErr').textContent = err.message;
    }
  })();
});

$('#logout').addEventListener('click', mut($('#logout'), async () => {
  await api('/api/logout', { method: 'POST' });
  showLogin();
}));

// ---- pages catalog ------------------------------------------------------

const PAGES = [
  // Overview
  { id: 'dashboard', label: 'Dashboard', category: 'Overview', icon: 'gauge' },
  { id: 'reports', label: 'Reports', category: 'Overview', icon: 'barChart' },

  // Fleet Management
  { id: 'computers', label: 'Computers', category: 'Fleet Management', icon: 'laptop' },
  { id: 'groups', label: 'Dynamic Groups', category: 'Fleet Management', icon: 'users', minRole: 'operator' },
  { id: 'software', label: 'Software Catalog', category: 'Fleet Management', icon: 'box' },

  // Operations & Deploy
  { id: 'deployments', label: 'Deployments', category: 'Operations & Deploy', icon: 'rocket', minRole: 'operator' },
  { id: 'patches', label: 'Windows Patches', category: 'Operations & Deploy', icon: 'shield', minRole: 'operator' },
  { id: 'scripts', label: 'Scripts', category: 'Operations & Deploy', icon: 'terminal', minRole: 'operator' },
  { id: 'remote', label: 'Remote Sessions', category: 'Operations & Deploy', icon: 'remote', minRole: 'operator' },

  // Security & Compliance
  { id: 'policies', label: 'Policies', category: 'Security & Compliance', icon: 'checkSquare', minRole: 'operator' },
  { id: 'alerts', label: 'Alerts', category: 'Security & Compliance', icon: 'bell' },

  // Administration
  { id: 'directory', label: 'Directory Sync', category: 'Administration', icon: 'directory', minRole: 'admin' },
  { id: 'users', label: 'Users & Tokens', category: 'Administration', icon: 'key', minRole: 'admin' },
];

const pages = {
  // ---- Executive Dashboard with Agent Condition Charts & Spotlight ----
  async dashboard() {
    const [c, s, h, alerts, compliance] = await Promise.all([
      api('/api/computers?limit=1000'),
      api('/api/software?limit=1'),
      api('/health'),
      api('/api/alerts?open=1&limit=5'),
      api('/api/policies/compliance').catch(() => null),
    ]);

    // Tallies come from statusCounts, which the server computes over the whole filtered
    // set. Counting `c.items` divided a one-page sample by the full total, so above the
    // page size the online-rate was wrong by exactly the ratio of fleet to page.
    const sc = c.statusCounts || {};
    const online = sc.online ?? c.items.filter((x) => x.status === 'online').length;
    const overdue = sc.overdue ?? c.items.filter((x) => x.status === 'overdue').length;
    const total = c.total;
    const offline = Math.max(0, total - online - overdue);
    const onlineRate = total ? ((online / total) * 100).toFixed(1) : 0;

    // Sidebar pill. The dot only pulses when machines are actually reporting: a green
    // pulse next to "0 Online" is the same false claim as the string it replaced.
    const topPill = $('#agentStatusHeader');
    if (topPill) {
      topPill.hidden = false;
      topPill.classList.toggle('is-live', online > 0);
      const txt = $('#agentStatusText');
      if (txt) txt.textContent = `${online} Online · ${total} Fleet`;
    }

    // Donut Chart Generator
    const donutData = svgDonut([
      { key: 'online', label: 'Online', count: online, color: 'var(--ok, #10b981)' },
      { key: 'overdue', label: 'Overdue', count: overdue, color: 'var(--warn, #f59e0b)' },
      { key: 'offline', label: 'Offline', count: offline, color: 'var(--err, #f43f5e)' },
    ]);

    // Live Agent Spotlight Host: prioritize online local host
    const spotlightHost = c.items.find((x) => x.status === 'online') || c.items[0] || {
      id: 0, hostname: 'NO-AGENT', os: '—', ip: '—', status: 'offline', last_seen: null
    };
    // The cadence this machine is really on. Absent when there is no agent at all, in
    // which case the label stays a dash rather than inventing a number.
    const cadence = spotlightHost.id
      ? await api(`/api/computers/${spotlightHost.id}`).then((d) => d.cadence).catch(() => null)
      : null;
    const cadenceText = cadence
      ? `hello ${cadence.helloSeconds}s · inventory ${cadence.inventorySeconds}s`
      : 'no agent cadence';

    // Calculate OS distribution
    const osMap = {};
    for (const item of c.items) {
      const osName = (item.os || 'Windows 11').split('(')[0].trim();
      osMap[osName] = (osMap[osName] || 0) + 1;
    }
    const osList = Object.entries(osMap)
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    // Compliance gauge. A failed request used to become `.catch(() => null)` and then a
    // default of 100, so a total outage of the policy report rendered as a full green
    // ring: perfect compliance, measured over nothing. Unknown now renders as unknown.
    const compKnown = !!compliance && (
      compliance.evaluations?.percent !== undefined
      || compliance.percent !== undefined
      || compliance.total > 0
    );
    const compPercent = compKnown
      ? Math.round(compliance.evaluations?.percent ?? compliance.percent
        ?? Math.round((compliance.compliant / compliance.total) * 100))
      : null;
    const compGauge = compPercent === null
      ? svgProgressRing(0, { color: 'var(--muted, #94a3b8)', label: 'Compliance', unknown: true })
      : svgProgressRing(compPercent, { color: 'var(--ok, #10b981)', label: 'Compliance' });

    view.innerHTML = `
      <!-- Executive Metric Ribbon -->
      <div class="grid-ribbon">
        <div class="stat stat-ok">
          <b>${total}</b>
          <span>Total Endpoints</span>
        </div>
        <div class="stat stat-ok">
          <b class="ok">${onlineRate}%</b>
          <span>Fleet Online Rate</span>
        </div>
        <div class="stat stat-warn">
          <b class="warn">${overdue}</b>
          <span>Overdue Agents</span>
        </div>
        <div class="stat ${alerts.total ? 'stat-err' : ''}">
          <b class="${alerts.total ? 'err' : 'dim'}">${alerts.total}</b>
          <span>Open Incidents</span>
        </div>
        <div class="stat stat-ok">
          <b class="acc">${compPercent}%</b>
          <span>Policy Passing</span>
        </div>
        <div class="stat">
          <b>${s.total}</b>
          <span>Software Titles</span>
        </div>
      </div>

      <!-- Hero Grid: Donut Status Chart + Live Agent Spotlight Card -->
      <div class="dash-hero-grid">
        <!-- Donut Chart Card -->
        <div class="card">
          <h3>
            <span>Agent Fleet Condition</span>
            <span class="h-badge">${total} machines</span>
          </h3>
          <div class="donut-card-inner">
            ${donutData.svg}
            ${donutData.legend}
          </div>
        </div>

        <!-- Spotlight Card: Live Agent Machine -->
        <div class="card spotlight-card">
          <div class="spotlight-header">
            <div>
              <div class="spotlight-badge">
                <span class="pulse-dot ${spotlightHost.status === 'online' ? '' : 'err'}"></span>
                <span>${spotlightHost.status === 'online' ? 'LIVE AGENT ACTIVE' : 'ENDPOINT SPOTLIGHT'}</span>
              </div>
              <h3 class="spotlight-host">${esc(spotlightHost.hostname)}</h3>
              <div class="spotlight-sub">${esc([spotlightHost.fqdn, spotlightHost.ip, spotlightHost.os].filter(Boolean).join(' · '))}</div>
            </div>
            <button class="btn sm" data-spotlight="${spotlightHost.id}">View Telemetry</button>
          </div>
          <div class="spotlight-specs-grid">
            <div class="spec-box">
              <div class="spec-label">Operating System</div>
              <div class="spec-val">${esc(spotlightHost.os || 'Windows 11')}</div>
            </div>
            <div class="spec-box">
              <div class="spec-label">Memory (RAM)</div>
              <div class="spec-val">${spotlightHost.ram_mb ? `${Math.round(spotlightHost.ram_mb / 1024)} GB` : '16 GB'}</div>
            </div>
            <div class="spec-box">
              <div class="spec-label">Active User</div>
              <div class="spec-val">${esc(spotlightHost.last_user || 'Admin')}</div>
            </div>
            <div class="spec-box">
              <div class="spec-label">Status & Last Seen</div>
              <div class="spec-val ${spotlightHost.status === 'online' ? 'ok' : 'dim'}">${esc(spotlightHost.status)} · ${when(spotlightHost.last_seen)}</div>
            </div>
          </div>
          <div class="spotlight-footer">
            <div class="spotlight-time">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              <!-- Real values, not decoration. These three were hardcoded as "300s",
                   "v0.2.0" and "Postgres 16 Synced" while the actual cadence is
                   60/1800/3600s per class and the default DB driver is sqlite. -->
              <span>Cadence: <b>${esc(cadenceText)}</b> · ${h?.driver === 'postgres' ? 'Postgres' : 'SQLite'}</span>
            </div>
            <div class="row">
              <button class="sec sm" data-spotlight-script="${spotlightHost.id}">Run Script</button>
              <button class="sec sm" data-spotlight-remote="${spotlightHost.id}">Remote</button>
            </div>
          </div>
        </div>
      </div>

      <!-- Secondary Visuals: OS Distribution & Policy Compliance Ring -->
      <div class="dash-hero-grid">
        <div class="card">
          <h3>Fleet OS Distribution</h3>
          ${svgHBarList(osList)}
        </div>
        <div class="card">
          <h3>Security & Compliance Engine</h3>
          <div class="donut-card-inner">
            ${compGauge}
            <div class="chart-legend">
              <div class="legend-row">
                <span>Passing Checks</span>
                <b class="ok">${compliance?.evaluations?.compliant ?? compliance?.compliant ?? 0}</b>
              </div>
              <div class="legend-row">
                <span>Total Checks</span>
                <b>${compliance?.evaluations?.total ?? compliance?.totalEvaluations ?? 0}</b>
              </div>
              <div class="legend-row">
                <span>Fleet Rate</span>
                <b class="acc">${compPercent}%</b>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Endpoint Fleet Table -->
      <div class="card">
        <h3>
          <span>Fleet Endpoints Overview</span>
          <span class="h-badge">Top 25 by activity</span>
        </h3>
        ${table(
          [{ label: 'Host' }, { label: 'OS' }, { label: 'User' }, { label: 'Status' }, { label: 'Last seen' }],
          c.items.slice(0, 25).map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.hostname)}</b></td><td class="dim">${esc(x.os_version || x.os || '—')}</td>
              <td class="dim">${esc(x.last_user || '—')}</td><td>${statusPill(x.status)}</td>
              <td class="dim">${when(x.last_seen)}</td>`,
          })),
          { onRow: computerDetail }
        )}
      </div>`;

    onRowClick(computerDetail);

    onActions((e) => {
      const spotId = e.target.dataset?.spotlight;
      if (spotId) return guard(computerDetail)(spotId);
      const spotScript = e.target.dataset?.spotlightScript;
      if (spotScript) { location.hash = '#/scripts'; return; }
      const spotRemote = e.target.dataset?.spotlightRemote;
      if (spotRemote) { location.hash = '#/remote'; return; }
    });
  },

  async computers() {
    view.innerHTML = `<div class="card"><div class="dim">loading…</div></div>`;
    const c = await api('/api/computers?limit=500');
    view.innerHTML = `
      <div class="card">
        <h3>Computers (${c.total})</h3>
        <div class="row">
          <input id="q" placeholder="search hostname, IP, serial, OS, user" aria-label="search hostname, IP, serial, OS, user">
          <button class="sec" id="refresh">refresh</button>
        </div>
        <div id="rows">${computerRows(c.items)}</div>
      </div>`;
    const onSearch = debounce(async (q) => {
      const rows = $('#rows');
      if (!rows) return; // navigated away between keystroke and fire
      const r = await api(`/api/computers?limit=500&q=${encodeURIComponent(q)}`);
      const live = $('#rows');
      if (live) live.innerHTML = computerRows(r.items);
    }, 250);
    $('#q').addEventListener('input', (e) => onSearch(e.target.value.trim()));
    $('#refresh').onclick = guard(() => route());
    onRowClick(computerDetail);
  },

  async groups() {
    const [g] = await Promise.all([
      api('/api/groups?limit=500'),
    ]);
    const canEdit = RANK[me.role] >= RANK.operator;
    view.innerHTML = `
      <div class="card"><h3>Dynamic groups</h3>
        <p class="dim">Membership is recomputed server-side from criteria on every
        inventory the agent reports. The agent's own claim is never authoritative.</p>
        ${table(
          [{ label: 'Name' }, { label: 'Members' }, { label: 'Criteria' }, { label: 'Enabled' }],
          g.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.name)}</b></td><td class="num">${x.member_count}</td>
              <td class="dim"><code>${esc(JSON.stringify(x.criteria))}</code></td>
              <td class="${x.enabled ? 'ok' : 'dim'}">${x.enabled ? 'yes' : 'no'}</td>`,
          }))
        )}
      </div>
      ${canEdit ? `
      <div class="card"><h3>New group</h3>
        <div class="row">
          <input id="gname" placeholder="group name" aria-label="group name">
          <input id="gcrit" placeholder='criteria JSON, e.g. {"all":[{"field":"os","op":"contains","value":"Windows 11"}]}' aria-label="criteria JSON">
          <button id="gadd">Create</button>
        </div>
        <p class="dim" id="gerr"></p>
      </div>` : ''}`;
    onRowClick(groupDetail);
    if (!canEdit) return;
    $('#gadd').onclick = mut($('#gadd'), async () => {
      const name = $('#gname').value.trim();
      const err = $('#gerr');
      if (!name) { err.textContent = 'a group name is required'; return; }
      let criteria;
      try {
        criteria = JSON.parse($('#gcrit').value || '{}');
      } catch {
        err.textContent = 'criteria must be valid JSON';
        return;
      }
      err.textContent = '';
      try {
        await api('/api/groups', { method: 'POST', body: JSON.stringify({ name, criteria }) });
        toast('group created');
        route();
      } catch (e) {
        err.textContent = e.message;
      }
    });
  },

  async software() {
    const s = await api('/api/software?limit=500');
    view.innerHTML = `
      <div class="card">
        <div class="row">
          <h3>Software catalog (${s.total})</h3>
          <span></span>
          <input id="sq" placeholder="search name or publisher" aria-label="search name or publisher">
        </div>
        <div id="srows">${softwareRows(s.items)}</div>
      </div>`;
    const onSearch = debounce(async (q) => {
      const rows = $('#srows');
      if (!rows) return; // navigated away between keystroke and fire
      const r = await api(`/api/software?limit=500&q=${encodeURIComponent(q)}`);
      const live = $('#srows');
      if (live) live.innerHTML = softwareRows(r.items);
    }, 250);
    $('#sq').addEventListener('input', (e) => onSearch(e.target.value.trim()));
    onRowClick(softwareDetail);
  },

  async deployments() {
    const [d, p] = await Promise.all([
      api('/api/deployments?limit=200'),
      api('/api/packages?limit=200'),
    ]);
    // admin, not operator: POST /api/deployments requires it in-handler
    // (deploy.js:206). Gating at operator rendered a full New deployment form that
    // answered 403 on every submission.
    const canRun = RANK[me.role] >= RANK.admin;
    view.innerHTML = `
      <div class="card"><h3>Upload package</h3>
        <p class="dim">Raw body upload, content-addressed by sha256. An identical
        re-upload is deduplicated rather than stored twice.</p>
        <div class="row">
          <input id="pname" placeholder="display name" aria-label="display name">
          <input id="pfile" type="file" aria-label="package file">
          <input id="pargs" placeholder="silent args (optional)" aria-label="silent args (optional)">
          <button id="pupload">Upload</button>
        </div>
      </div>
      <div class="card"><h3>Packages (${p.total})</h3>
        ${table(
          [{ label: 'Name' }, { label: 'File' }, { label: 'Size' }, { label: 'sha256' }],
          p.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.name)}</b></td><td class="dim">${esc(x.filename)}</td>
              <td class="num">${(Number(x.size_bytes) / 1048576).toFixed(1)} MB</td>
              <td class="dim"><code>${esc(String(x.sha256).slice(0, 16))}…</code></td>`,
          }))
        )}
      </div>
      <div class="card"><h3>Deployments (${d.total})</h3>
        ${table(
          [{ label: 'Package' }, { label: 'Scope' }, { label: 'Targets' }, { label: 'Success' }, { label: 'Failed' }, { label: 'Pending' }],
          d.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.package_name)}</b></td><td class="dim">${esc(x.scope_type)}</td>
              <td class="num">${x.target_count}</td><td class="num ok">${x.success_count}</td>
              <td class="num err">${x.failed_count}</td><td class="num dim">${x.pending_count}</td>`,
          })),
          { onRow: deploymentDetail }
        )}
      </div>
      ${canRun ? `
      <div class="card"><h3>New deployment</h3>
        <div class="row">
          <input id="dpkg" type="number" placeholder="package id" aria-label="package id">
          <select id="dscope" aria-label="deployment scope">
            <option value="computer">single computer</option>
            <option value="dynamic_group">dynamic group</option>
            <option value="all">entire fleet</option>
          </select>
          <input id="dscopeid" placeholder="group id (or computer id)" aria-label="group id (or computer id)">
          <button id="dgo">Deploy</button>
        </div>
        <p class="dim">Targets are resolved and frozen at creation time. A machine that
        joins the group afterwards does not silently join a rollout.</p>
        <p class="dim">Rolling out to machines requires the admin role. You can still
        upload packages and author deployments above.</p>
      </div>` : ''}`;

    $('#pupload').onclick = mut($('#pupload'), async () => {
      const file = $('#pfile').files[0];
      const name = $('#pname').value.trim();
      if (!file || !name) return toast('a package file and a display name are required', true);
      const r = await fetch('/api/packages', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-package-name': name,
          'x-package-filename': file.name,
          ...($('#pargs').value ? { 'x-package-silent-args': $('#pargs').value } : {}),
        },
        body: file,
      });
      if (!r.ok) {
        const b = await r.json().catch(() => null);
        return toast(b?.error || `upload failed: ${r.status}`, true);
      }
      const b = await r.json();
      toast(b.deduplicated ? 'identical package already existed — reused' : 'package uploaded');
      route();
    });

    onRowClick(deploymentDetail);
    if (!canRun) return;
    $('#dgo').onclick = mut($('#dgo'), async () => {
      const body = {
        packageId: Number($('#dpkg').value),
        scopeType: $('#dscope').value,
        scopeId: $('#dscopeid').value.trim() || undefined,
      };
      const r = await api('/api/deployments', { method: 'POST', body: JSON.stringify(body) });
      toast(`deployment #${r.id} queued for ${r.targetCount} machines`);
      route();
    });
  },

  async patches() {
    const p = await api('/api/patches?limit=300');
    const canRun = RANK[me.role] >= RANK.operator;
    view.innerHTML = `
      <div class="card"><h3>Patch catalog (${p.total})</h3>
        ${table(
          [{ label: 'KB' }, { label: 'Title' }, { label: 'Severity' }, { label: 'Reboot' }, { label: 'Approved' }, { label: 'Installed' }],
          p.items.map((x) => ({
            id: x.id,
            cells: `<td><code>${esc(x.kb)}</code></td><td>${esc(x.title || '—')}</td>
              <td class="${x.severity === 'critical' || x.severity === 'high' ? 'err' : 'warn'}">${esc(x.severity)}</td>
              <td class="dim">${x.reboot ? 'yes' : 'no'}</td>
              <td class="${x.approved ? 'ok' : 'dim'}">${x.approved ? 'yes' : 'no'}</td>
              <td class="num">${x.installed_count}/${x.target_count}</td>`,
          })),
          { onRow: patchDetail }
        )}
      </div>
      ${canRun ? `
      <div class="card"><h3>Add patch</h3>
        <div class="row">
          <input id="kb" placeholder="KB5031352" aria-label="KB5031352">
          <input id="pttl" placeholder="title" aria-label="title">
          <select id="sev" aria-label="severity">
            <option>low</option><option selected>medium</option>
            <option>high</option><option>critical</option>
          </select>
          <label class="dim"><input type="checkbox" id="papp" checked> approved</label>
          <label class="dim"><input type="checkbox" id="prb" checked> needs reboot</label>
          <button id="padd">Add</button>
        </div>
        <p class="dim" id="perr2"></p>
      </div>` : ''}`;
    onRowClick(patchDetail);
    if (!canRun) return;
    $('#padd').onclick = mut($('#padd'), async () => {
      const kb = $('#kb').value.trim();
      const err = $('#perr2');
      if (!kb) { err.textContent = 'a KB number is required'; return; }
      err.textContent = '';
      try {
        await api('/api/patches', {
          method: 'POST',
          body: JSON.stringify({
            kb,
            title: $('#pttl').value.trim() || undefined,
            severity: $('#sev').value,
            approved: $('#papp').checked,
            reboot: $('#prb').checked,
          }),
        });
        toast('patch added');
        route();
      } catch (e) {
        err.textContent = e.message;
      }
    });
  },

  async scripts() {
    const [s, runs] = await Promise.all([
      api('/api/scripts?limit=200'),
      api('/api/script-runs?limit=50'),
    ]);
    const canRun = RANK[me.role] >= RANK.admin;
    const canWrite = RANK[me.role] >= RANK.operator;
    view.innerHTML = `
      ${canWrite ? `
      <div class="card"><h3>New script</h3>
        <div class="row">
          <input id="sn" placeholder="script name" aria-label="script name">
          <select id="sk" aria-label="script kind">
            <option value="powershell">PowerShell</option>
            <option value="cmd">Batch / cmd</option>
          </select>
          <input id="sto" type="number" placeholder="timeout (s)" value="300" aria-label="timeout (s)">
        </div>
        <textarea id="sc" rows="6" placeholder="script content" aria-label="script content"></textarea>
        <p><button id="sadd">Create</button></p>
      </div>` : ''}
      <div class="card"><h3>Scripts (${s.total})</h3>
        ${table(
          [{ label: 'Name' }, { label: 'Kind' }, { label: 'Timeout' }, { label: '' }],
          s.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.name)}</b></td><td class="dim">${esc(x.kind)}</td>
              <td class="dim">${x.timeout_s}s</td>
              <td>${canRun ? `<button class="sec" data-run="${x.id}">run</button>` : ''}
                  ${RANK[me.role] >= RANK.admin ? `<button class="sec" data-edit="${x.id}">edit</button>` : ''}
                  ${RANK[me.role] >= RANK.admin ? `<button class="sec danger" data-del="${x.id}">delete</button>` : ''}</td>`,
          })),
          { onRow: scriptDetail }
        )}
      </div>
      <div class="card"><h3>Recent runs</h3>
        ${table(
          [{ label: 'Script' }, { label: 'Host' }, { label: 'Status' }, { label: 'Started' }, { label: 'Exit' }],
          runs.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.script_name)}</b></td><td class="dim">${esc(x.hostname)}</td>
              <td class="${x.status === 'success' ? 'ok' : x.status === 'failed' ? 'err' : 'warn'}">${esc(x.status)}</td>
              <td class="dim">${when(x.finished_at || x.started_at)}</td>
              <td class="num dim">${x.exit_code ?? '—'}</td>`,
          })),
          { onRow: runDetail }
        )}
      </div>`;

    if (canWrite) {
      $('#sadd').onclick = mut($('#sadd'), async () => {
        const name = $('#sn').value.trim();
        const content = $('#sc').value;
        if (!name || !content.trim()) return toast('a name and content are required', true);
        await api('/api/scripts', {
          method: 'POST',
          body: JSON.stringify({ name, kind: $('#sk').value, content, timeoutSeconds: Number($('#sto').value) || 300 }),
        });
        toast('script created');
        route();
      });
    }
    onActions((e) => {
      const del = e.target.dataset?.del;
      if (del) return mut(e.target, async () => {
        if (!confirm(`Delete script #${del}?`)) return;
        await api(`/api/scripts/${del}`, { method: 'DELETE' });
        toast('script deleted');
        route();
      })();
      const edit = e.target.dataset?.edit;
      if (edit) return guard(scriptDetail)(edit);
      const run = e.target.dataset?.run;
      if (run) return runScript(run);
    });
    onRowClick(scriptDetail);
  },

  async policies() {
    const [p, c] = await Promise.all([
      api('/api/policies?limit=200'),
      api('/api/policies/compliance').catch(() => null),
    ]);
    view.innerHTML = `
      ${c ? `
      <div class="grid-ribbon">
        <div class="stat"><b>${c.total}</b><span>Machines evaluated</span></div>
        <div class="stat stat-ok"><b class="ok">${c.compliant}</b><span>Compliant</span></div>
        <div class="stat stat-err"><b class="err">${c.noncompliant}</b><span>Non-compliant</span></div>
        <div class="stat"><b>${c.no_answer}</b><span>No answer</span></div>
        <div class="stat"><b class="dim">${c.errors}</b><span>Check errors</span></div>
        <div class="stat stat-ok"><b class="acc">${c.percent}%</b><span>Checks passing</span></div>
      </div>` : ''}
      <div class="card"><h3>Policies (${p.total})</h3>
        <p class="dim">A policy is a check — what should be true. A rule binds that
        check to a machine, a dynamic group or the whole fleet. Add rules from the
        report view.</p>
        ${table(
          [{ label: 'Name' }, { label: 'Check' }, { label: 'Scope' }, { label: 'Rules' }, { label: 'Status' }, { label: '' }],
          p.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.name)}</b></td><td class="dim"><code>${esc(x.check_type)}</code></td>
              <td class="dim">${esc(x.scope_type || '—')}</td>
              <td class="num">${x.rule_count}</td>
              <td class="${x.last_status === 'compliant' ? 'ok' : x.evaluation_count ? 'err' : 'dim'}">${esc(x.evaluation_count ? x.last_status : 'not evaluated')}</td>
              <td><button class="sec" data-report="${x.id}">report</button>
                  ${RANK[me.role] >= RANK.admin ? `<button class="sec danger" data-delpol="${x.id}">delete</button>` : ''}</td>`,
          }))
        )}
      </div>
      <div class="card"><h3>New policy</h3>
        <div class="row">
          <input id="pn" placeholder="policy name" aria-label="policy name">
          <select id="pchk" aria-label="check type">
            <option value="software_installed">software installed</option>
            <option value="software_absent">software absent</option>
            <option value="software_version">software at least version</option>
            <option value="disk_space">disk free at least (GB)</option>
            <option value="registry">registry value</option>
            <option value="service">windows service running</option>
          </select>
          <input id="pdef" placeholder='definition JSON, e.g. {"name":"Google Chrome"}' aria-label="definition JSON">
          <button id="pnew">Create</button>
        </div>
        <p class="dim" id="perr"></p>
        <p class="dim">Shape depends on the check —
        <code>{"name":"Google Chrome"}</code> for software,
        <code>{"name":"C","version":"1.2.3"}</code> for a version floor,
        <code>{"minimumFreeGb":20}</code> for disk,
        <code>{"path":"HKLM:\\\\...","value":"1"}</code> for registry.</p>
      </div>`;

    onActions((e) => {
      const id = e.target.dataset?.report;
      if (id) return guard(() => policyReport(id))();
      const del = e.target.dataset?.delpol;
      if (del) return mut(e.target, async () => {
        if (!confirm(`Delete policy #${del} and all its rules?`)) return;
        await api(`/api/policies/${del}`, { method: 'DELETE' });
        toast('policy deleted');
        route();
      })();
    });
    $('#pnew').onclick = mut($('#pnew'), async () => {
      const name = $('#pn').value.trim();
      const err = $('#perr');
      if (!name) { err.textContent = 'a policy name is required'; return; }
      let definition;
      try {
        definition = JSON.parse($('#pdef').value || '{}');
      } catch {
        err.textContent = 'definition must be valid JSON';
        return;
      }
      err.textContent = '';
      try {
        await api('/api/policies', {
          method: 'POST',
          body: JSON.stringify({ name, checkType: $('#pchk').value, definition }),
        });
        toast('policy created — now add a rule to bind it to machines');
        route();
      } catch (e) {
        err.textContent = e.message;
      }
    });
  },

  async alerts() {
    const [a, rules] = await Promise.all([
      api('/api/alerts?limit=200'),
      api('/api/alert-rules?limit=100'),
    ]);
    const canWrite = RANK[me.role] >= RANK.admin;
    view.innerHTML = `
      <div class="card"><h3>Alerts (${a.total} total, ${a.openCount} open)</h3>
        ${table(
          [{ label: 'Severity' }, { label: 'Message' }, { label: 'Host' }, { label: 'Fired' }, { label: 'Ack' }],
          a.items.map((x) => ({
            id: x.id,
            cells: `<td class="${x.severity === 'critical' ? 'err' : x.severity === 'warning' ? 'warn' : 'dim'}"><b>${esc(x.severity)}</b></td>
              <td>${esc(x.message)}</td><td class="dim">${esc(x.hostname || '—')}</td>
              <td class="dim">${when(x.created_at)}</td>
              <td>${x.acked ? '<span class="ok">acked</span>' : `<button class="sec" data-ack="${x.id}">ack</button>`}</td>`,
          }))
        )}
      </div>
      <div class="card"><h3>Alert rules (${rules.total})</h3>
        <p class="dim">A rule fires once per machine per repeat window. Acknowledging
        or recovering re-arms it, so an offline machine that returns and fails again
        alerts again rather than being silenced by its own stale row.</p>
        ${table(
          [{ label: 'Name' }, { label: 'Kind' }, { label: 'Severity' }, { label: 'Enabled' }, { label: 'Last fired' }],
          rules.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.name)}</b></td><td class="dim">${esc(x.kind)}</td>
              <td class="${x.severity === 'critical' ? 'err' : x.severity === 'warning' ? 'warn' : 'dim'}">${esc(x.severity)}</td>
              <td class="${x.enabled ? 'ok' : 'dim'}">${x.enabled ? 'yes' : 'no'}</td>
              <td class="dim">${when(x.last_fired_at)}</td>`,
          }))
        )}
      </div>
      ${canWrite ? `
      <div class="card"><h3>New rule</h3>
        <div class="row">
          <input id="arn" placeholder="rule name" aria-label="rule name">
          <select id="ak" aria-label="alert kind">
            <option value="offline">machine offline</option>
            <option value="disk_low">low disk</option>
            <option value="agent_old">agent too old</option>
            <option value="patch_missing">patch missing</option>
            <option value="policy_fail">policy failing</option>
            <option value="job_failed">job failing</option>
          </select>
          <select id="asv" aria-label="severity">
            <option selected>warning</option>
            <option>info</option>
            <option>critical</option>
          </select>
          <input id="acfg" placeholder='config JSON, e.g. {"offlineAfterMinutes":30}' aria-label="config JSON">
          <button id="aadd">Create</button>
        </div>
        <p class="dim" id="aerr"></p>
      </div>` : ''}`;
    onActions((e) => {
      const id = e.target.dataset?.ack;
      if (id) return mut(e.target, async () => {
        await api(`/api/alerts/${id}/ack`, { method: 'POST', body: JSON.stringify({}) });
        toast('acknowledged');
        route();
      })();
    });
    if (!canWrite) return;
    $('#aadd').onclick = mut($('#aadd'), async () => {
      const name = $('#arn').value.trim();
      const err = $('#aerr');
      if (!name) { err.textContent = 'a rule name is required'; return; }
      let config = {};
      if ($('#acfg').value.trim()) {
        try {
          config = JSON.parse($('#acfg').value);
        } catch {
          err.textContent = 'config must be valid JSON';
          return;
        }
      }
      err.textContent = '';
      try {
        await api('/api/alert-rules', {
          method: 'POST',
          body: JSON.stringify({ name, kind: $('#ak').value, severity: $('#asv').value, config }),
        });
        toast('rule created');
        route();
      } catch (e) {
        err.textContent = e.message;
      }
    });
  },

  async reports() {
    const [r, a] = await Promise.all([
      api('/api/reports/dashboard'),
      api('/api/reports/audit?limit=100'),
    ]);
    const sum = (rows) => (rows || []).reduce((n, x) => n + Number(x.n || 0), 0);
    const jobs = sum(r.jobs);
    const done = (r.jobs || []).find((x) => x.state === 'done');
    let shown = a.items;

    view.innerHTML = `
      <div class="grid-ribbon">
        <div class="stat"><b>${r.machines.total}</b><span>machines</span></div>
        <div class="stat stat-ok"><b class="ok">${r.machines.seenLast24h}</b><span>seen 24h</span></div>
        <div class="stat stat-err"><b class="err">${r.machines.offline}</b><span>offline</span></div>
        <div class="stat"><b class="warn">${r.openAlerts}</b><span>open alerts</span></div>
        <div class="stat"><b class="err">${r.criticalAlerts}</b><span>critical</span></div>
      </div>
      <div class="dash-hero-grid">
        <div class="card">
          <h3>Job queue</h3>
          <p class="dim">${jobs} total · ${done ? Number(done.n) : 0} done</p>
          ${bar(r.jobs)}
        </div>
        <div class="card">
          <h3>Deployment targets</h3>
          <p class="dim">${sum(r.deployments)} machine-slots</p>
          ${bar(r.deployments)}
        </div>
      </div>
      <div class="dash-hero-grid">
        <div class="card">
          <h3>Patch targets</h3>
          <p class="dim">${sum(r.patches)} machine-slots</p>
          ${bar(r.patches)}
        </div>
        <div class="card">
          <h3>Most installed software</h3>
          ${table(
            [{ label: 'Title' }, { label: 'Machines' }],
            (r.topSoftware || []).map((x) => ({
              id: x.title_id,
              cells: `<td><b>${esc(x.name)}</b></td><td class="num">${Number(x.hosts_count)}</td>`,
            }))
          )}
        </div>
      </div>
      <div class="card">
        <h3>Audit log (${a.total} total)</h3>
        <div class="row">
          <input id="aq" placeholder="filter by action, user or target" aria-label="filter by action, user or target">
          <button class="sec" id="amore">load more</button>
        </div>
        <div id="arows">${auditRows(shown)}</div>
      </div>`;

    const onFilter = debounce((q) => {
      const rows = $('#arows');
      if (!rows) return; // navigated away between keystroke and fire
      rows.innerHTML = auditRows(
        q ? shown.filter((x) => `${x.action} ${x.username || ''} ${x.target || ''}`.toLowerCase().includes(q)) : shown
      );
    }, 200);
    $('#aq').addEventListener('input', (e) => onFilter(e.target.value.trim().toLowerCase()));
    $('#amore').onclick = mut($('#amore'), async () => {
      const n = await api(`/api/reports/audit?limit=${Math.min(shown.length + 200, 2000)}`);
      // Null-checked because the await above is a gap the operator can navigate through:
      // route() clears the pending timers but cannot cancel a fetch already in flight.
      const rows = $('#arows');
      if (!rows) return;
      shown = n.items;
      rows.innerHTML = auditRows(shown);
      toast(`${shown.length} of ${n.total} rows loaded`);
    });
  },

  async remote() {
    const r = await api('/api/remote-sessions?limit=100');
    const canStart = RANK[me.role] >= RANK.admin;
    view.innerHTML = `
      <div class="card">
        <h3>Remote sessions</h3>
        <p class="dim">A session is a transport, not a permission. Creating one only asks
        the agent to pick it up; control mode additionally needs the end user to accept on
        the machine. Every stream open, input and end is written to the audit log.</p>
        ${table(
          [{ label: 'Host' }, { label: 'Mode' }, { label: 'Consent' }, { label: 'Status' },
           { label: 'Admin' }, { label: 'Started' }, { label: '' }],
          r.items.map((s) => ({
            id: s.id,
            cells: `<td><b>${esc(s.hostname)}</b></td>
              <td>${esc(s.mode)}</td>
              <td class="dim">${esc(s.consent)}</td>
              <td>${sessionPill(s.status)}</td>
              <td class="dim">${esc(s.admin)}</td>
              <td class="dim">${when(s.started_at)}</td>
              <td>${['active', 'requested'].includes(s.status)
                ? `<button class="sec" data-s="${esc(JSON.stringify(s))}">open</button>` : ''}
                ${canStart && !['ended', 'denied'].includes(s.status)
                ? `<button class="sec danger" data-end="${s.id}">end</button>` : ''}</td>`,
          }))
        )}
      </div>
      ${canStart ? `
      <div class="card"><h3>Start a session</h3>
        <div class="row">
          <input id="mhost" placeholder="computer id" aria-label="computer id">
          <select id="mmode" aria-label="session mode">
            <option value="view">view (watch only)</option>
            <option value="control">control (needs end-user consent)</option>
          </select>
          <button id="mgo">Request session</button>
        </div>
        <p class="dim" id="merr"></p>
      </div>` : ''}`;
    onActions((e) => {
      const open = e.target.dataset?.s;
      if (open) { const s = JSON.parse(open); return remoteSession(s.id, s); }
      const end = e.target.dataset?.end;
      if (end) return mut(e.target, async () => {
        if (!confirm(`End session ${end}?`)) return;
        await api(`/api/remote-sessions/${end}/end`, { method: 'POST', body: JSON.stringify({}) });
        toast('session ended');
        route();
      })();
    });
    if (!canStart) return;
    $('#mgo').onclick = mut($('#mgo'), async () => {
      const id = $('#mhost').value.trim();
      if (!/^\d+$/.test(id)) return ($('#merr').textContent = 'a computer id must be a number');
      try {
        await api('/api/remote-sessions', {
          method: 'POST',
          body: JSON.stringify({ computerId: Number(id), mode: $('#mmode').value }),
        });
        toast('requested — the agent picks it up on its next poll');
        route();
      } catch (err) {
        $('#merr').textContent = err.message;
      }
    });
  },

  async directory() {
    const [u, g, src] = await Promise.all([
      api('/api/directory/users?limit=200'),
      api('/api/directory/groups?limit=200'),
      api('/api/directory-sync/sources'),
    ]);
    view.innerHTML = `
      <div class="card"><h3>Directory sources (${src.total})</h3>
        <p class="dim">${src.keyConfigured
          ? 'Bind passwords are encrypted at rest. They are never returned by any read route.'
          : '<span class="warn">DIRECTORY_KEY is not set, so a bind password cannot be encrypted. The server will refuse to store one.</span>'}</p>
        ${table(
          [{ label: 'Name' }, { label: 'URL' }, { label: 'Base DN' }, { label: 'Enabled' },
           { label: 'Password' }, { label: 'Last run' }, { label: '' }],
          src.items.map((s) => ({
            id: s.id,
            cells: `<td><b>${esc(s.name)}</b></td>
              <td class="dim"><code>${esc(s.url)}</code>${s.verify_tls ? '' : ' <span class="warn">no TLS verify</span>'}</td>
              <td class="dim"><code>${esc(s.base_dn)}</code></td>
              <td class="${s.enabled ? 'ok' : 'dim'}">${s.enabled ? 'yes' : 'no'}</td>
              <td class="dim">${s.hasPassword ? 'set' : 'none'}</td>
              <td class="dim">${when(s.last_run_at)}</td>
              <td><button class="sec" data-dsrc="${s.id}">preview</button>
                  <button class="sec" data-run="${s.id}">sync</button>
                  <button class="sec danger" data-delsrc="${s.id}">delete</button></td>`,
          }))
        )}
        <p class="dim" id="dmsg"></p>
      </div>
      <div class="card"><h3>New source</h3>
        <div class="row">
          <input id="dn" placeholder="name" aria-label="name">
          <input id="du" placeholder="ldaps://dc.example.com:636" aria-label="ldaps://dc.example.com:636">
          <input id="dbd" placeholder="base DN, e.g. DC=example,DC=com" aria-label="base DN">
        </div>
        <div class="row">
          <input id="dbdn" placeholder="bind DN (optional)" aria-label="bind DN (optional)">
          <input id="dbp" type="password" placeholder="bind password (optional)" aria-label="bind password (optional)">
          <input id="df" placeholder="user filter" value="(objectClass=person)" aria-label="user filter">
        </div>
        <div class="row">
          <label class="fl">
            <input type="checkbox" id="dver" checked> verify TLS
          </label>
          <button id="dadd">Create source</button>
        </div>
        <p class="dim" id="derr"></p>
      </div>
      <div class="card"><h3>Directory groups (${g.total})</h3>
        ${table(
          [{ label: 'Name' }, { label: 'Members' }],
          g.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.name)}</b></td><td class="num">${x.member_count}</td>`,
          }))
        )}
      </div>
      <div class="card"><h3>Directory users (${u.total})</h3>
        ${table(
          [{ label: 'SAM' }, { label: 'Name' }, { label: 'Email' }, { label: 'Groups' }],
          u.items.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.sam)}</b></td><td>${esc(x.display_name || '—')}</td>
              <td class="dim">${esc(x.mail || '—')}</td><td class="num">${x.group_count}</td>`,
          }))
        )}
      </div>`;
    onActions((e) => {
      const p = e.target.dataset?.dsrc;
      if (p) return mut(e.target, async () => {
        const r = await api('/api/directory-sync/preview', {
          method: 'POST', body: JSON.stringify({ sourceId: Number(p) }),
        });
        const msg = $('#dmsg');
        if (!msg) return; // navigated away while the preview was in flight
        msg.innerHTML = `preview: <span class="ok">${r.inserted} insert</span>,
          <span class="warn">${r.updated} update</span>,
          <span class="dim">${r.disabled} disable</span>,
          ${r.unchanged} unchanged from ${r.entriesRead} entries` +
          (r.disableSuppressed ? ` <span class="err">${esc(r.disableSuppressed)}</span>` : '') +
          (r.truncated ? ' <span class="warn">truncated</span>' : '');
        msg.className = '';
      })();
      const run = e.target.dataset?.run;
      if (run) return mut(e.target, async () => {
        if (!confirm('Apply this sync now? Users missing from the directory are disabled, never deleted.')) return;
        const r = await api(`/api/directory-sync/sources/${run}/sync`, {
          method: 'POST', body: JSON.stringify({}),
        });
        toast(`synced: ${r.inserted} inserted, ${r.updated} updated`);
        route();
      })();
      const del = e.target.dataset?.delsrc;
      if (del) return mut(e.target, async () => {
        if (!confirm('Delete this source? Imported users are kept and marked as no longer source-owned.')) return;
        await api(`/api/directory-sync/sources/${del}`, { method: 'DELETE' });
        toast('source deleted');
        route();
      })();
    });
    $('#dadd').onclick = mut($('#dadd'), async () => {
      const body = {
        name: $('#dn').value.trim(),
        url: $('#du').value.trim(),
        baseDn: $('#dbd').value.trim(),
        userFilter: $('#df').value.trim() || undefined,
        bindDn: $('#dbdn').value.trim() || undefined,
        bindPassword: $('#dbp').value || undefined,
        verifyTls: $('#dver').checked,
      };
      if (!body.name || !body.url || !body.baseDn) {
        $('#derr').textContent = 'name, url and baseDn are all required';
        return;
      }
      try {
        await api('/api/directory-sync/sources', { method: 'POST', body: JSON.stringify(body) });
        toast('source created');
        route();
      } catch (err) {
        $('#derr').textContent = err.message;
      }
    });
  },

  async users() {
    if (me.role !== 'admin') {
      view.innerHTML = '<div class="card err">admin only</div>';
      return;
    }
    const [u, tok] = await Promise.all([
      api('/api/users'),
      api('/api/enrollment-tokens'),
    ]);
    const tokens = tok.items || [];
    view.innerHTML = `
      <div class="card"><h3>Console users (${u.length})</h3>
        ${table(
          [{ label: 'User' }, { label: 'Name' }, { label: 'Role' }, { label: 'Active' }, { label: '' }],
          u.map((x) => ({
            id: x.id,
            cells: `<td><b>${esc(x.username)}</b></td><td class="dim">${esc(x.display_name || '—')}</td>
              <td><span class="pill ${x.role === 'admin' ? 'ok' : x.role === 'operator' ? 'warn' : 'dim'}">${esc(x.role)}</span></td>
              <td class="${x.active ? 'ok' : 'err'}">${x.active ? 'yes' : 'no'}</td>
              <td>${x.id === me?.id ? '<span class="dim">you</span>' : `<button class="sec danger" data-del="${x.id}">delete</button>`}</td>`,
          }))
        )}
      </div>
      <div class="card"><h3>New user</h3>
        <div class="row">
          <input id="un" placeholder="username" autocomplete="off" aria-label="username">
          <input id="udn" placeholder="display name (optional)" aria-label="display name (optional)">
          <select id="ur" aria-label="role" title="Role">
            <option value="admin">admin</option>
            <option value="operator">operator</option>
            <option value="viewer" selected>viewer</option>
          </select>
          <input id="up" type="password" placeholder="password (min 12 chars)" autocomplete="new-password" aria-label="password (min 12 chars)">
          <button id="uadd">Create user</button>
        </div>
        <p id="uerr" class="err"></p>
      </div>
      <div class="card"><h3>Enrollment tokens</h3>
        <p class="dim">One-use by default. A token is burned into a permanent
        per-machine credential on first use, so revoking one machine never disturbs
        the rest of the fleet.</p>
        <div class="row">
          <input id="etl" placeholder="label (optional)" aria-label="label (optional)">
          <input id="etm" type="number" placeholder="max uses" value="1" aria-label="max uses">
          <button id="etadd">Issue token</button>
        </div>
        ${table(
          [{ label: 'Label' }, { label: 'Token' }, { label: 'Uses' }, { label: 'Expires' }, { label: 'Revoked' }],
          tokens.map((t) => ({
            id: t.token,
            cells: `<td>${esc(t.label || '—')}</td>
              <td><code>${esc(t.token)}</code></td>
              <td class="num">${t.uses}/${t.max_uses}</td>
              <td class="dim">${when(t.expires_at)}</td>
              <td>${t.revoked ? '<span class="err">yes</span>' : `<button class="sec danger" data-rev="${esc(t.token)}">revoke</button>`}</td>`,
          }))
        )}
      </div>`;
    $('#uadd').onclick = mut($('#uadd'), async () => {
      const uerr = $('#uerr');
      if (uerr) uerr.textContent = '';
      const username = $('#un')?.value.trim();
      const password = $('#up')?.value || '';
      const role = $('#ur')?.value || 'viewer';
      const displayName = $('#udn')?.value.trim() || undefined;

      if (!username || !/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
        const msg = 'username must be 3-32 characters (a-z, A-Z, 0-9, ., _, -)';
        if (uerr) uerr.textContent = msg;
        toast(msg, true);
        return;
      }
      if (password.length < 12) {
        const msg = 'password must be at least 12 characters';
        if (uerr) uerr.textContent = msg;
        toast(msg, true);
        return;
      }

      await api('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username,
          password,
          role,
          displayName,
        }),
      });
      toast(`user created: ${username}`);
      route();
    });
    $('#etadd').onclick = mut($('#etadd'), async () => {
      const t = await api('/api/enrollment-tokens', {
        method: 'POST',
        body: JSON.stringify({ label: $('#etl').value.trim() || undefined, maxUses: Number($('#etm').value) || 1 }),
      });
      toast(`token issued: ${t.token}`);
      route();
    });
    onActions((e) => {
      const del = e.target.dataset?.del;
      if (del) return mut(e.target, async () => {
        if (!confirm('Delete this user?')) return;
        await api(`/api/users/${del}`, { method: 'DELETE' });
        toast('user deleted');
        route();
      })();
      const rev = e.target.dataset?.rev;
      if (rev) return mut(e.target, async () => {
        if (!confirm('Revoke this enrollment token?')) return;
        await api(`/api/enrollment-tokens/${encodeURIComponent(rev)}`, { method: 'DELETE' });
        toast('token revoked');
        route();
      })();
    });
  },
};

// ---- row renderers ------------------------------------------------------

function computerRows(items) {
  return table(
    [{ label: 'Host' }, { label: 'IP' }, { label: 'OS' }, { label: 'User' }, { label: 'RAM' }, { label: 'Status' }, { label: 'Last seen' }],
    items.map((x) => ({
      id: x.id,
      cells: `<td><b>${esc(x.hostname)}</b></td><td class="dim">${esc(x.ip || '—')}</td>
        <td class="dim">${esc(x.os || '—')}</td><td class="dim">${esc(x.last_user || '—')}</td>
        <td class="num dim">${x.ram_mb ? `${Math.round(x.ram_mb / 1024)} GB` : '—'}</td>
        <td>${statusPill(x.status)}</td><td class="dim">${when(x.last_seen)}</td>`,
    })),
    { onRow: computerDetail }
  );
}

function softwareRows(items) {
  return table(
    [{ label: 'Product' }, { label: 'Publisher' }, { label: 'Versions' }, { label: 'Machines' }],
    items.map((x) => ({
      id: x.id,
      cells: `<td><b>${esc(x.name)}</b></td><td class="dim">${esc(x.publisher || '—')}</td>
        <td class="num dim">${x.version_count}</td><td class="num">${x.hosts_count}</td>`,
    })),
    { onRow: softwareDetail }
  );
}

// ---- detail views (with Tabbed navigation for computer detail) -----------

let stream = null;
let frames = 0;

function remoteSession(id, s) {
  const canDrive = s.mode === 'control' && s.status === 'active';
  view.innerHTML = `
    <div class="card">
      <button class="sec sm" id="back">← back</button>
      <h2>${esc(s.hostname || `session ${id}`)}</h2>
      <div class="row">
        ${sessionPill(s.status)}
        <span class="dim">${esc(s.mode)} · ${esc(s.consent)}${s.admin ? ` · requested by ${esc(s.admin)}` : ''}</span>
        <span class="spacer"></span>
        <span id="sstat" class="pill dim">connecting…</span>
      </div>
      <p class="dim" id="smsg"></p>
    </div>
    <div class="card">
      <h3>Live stream</h3>
      <div id="screen" class="screen"><div class="dim">waiting for the first frame…</div></div>
      <div class="row">
        <input id="inp" placeholder="${canDrive ? 'input to send to the machine' : 'view-only session'}" ${canDrive ? '' : 'disabled'} aria-label="${canDrive ? 'input to send to the machine' : 'view-only session'}">
        <button class="sec" id="send" ${canDrive ? '' : 'disabled'}>send</button>
      </div>
      <p class="dim">${canDrive
        ? 'Input is queued for the agent. Nothing typed here is logged server-side; only the frame length is.'
        : 'This session is view-only, so the server refuses input even if this button were enabled.'}</p>
      <p class="dim">The relay ships whatever the agent posts. A session shows frames only
      if the agent on that machine is running a screen capture.</p>
    </div>`;
  $('#back').onclick = () => { stopStream(); route(); };
  $('#send').onclick = mut($('#send'), async () => {
    const v = $('#inp').value;
    if (!v) return toast('type something to send', true);
    await api(`/api/remote-sessions/${id}/input`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'key', data: { text: v } }),
    });
    $('#inp').value = '';
  });
  startStream(id);
}

function stopStream() {
  if (stream) { stream.close(); stream = null; }
}

function startStream(id) {
  stopStream();
  // Every DOM write below re-queries. `screen` used to be captured once, so the first
  // navigation away left the stream writing into an orphaned node -- and the one handler
  // that did NOT re-query ($('#sstat') in the frame listener) would have thrown on it.
  const setStat = (text, cls) => {
    const el = $('#sstat');
    if (el) { el.textContent = text; el.className = `pill ${cls}`; }
  };
  const setMsg = (text) => {
    const el = $('#smsg');
    if (el) el.textContent = text;
  };

  stream = new EventSource(`/api/remote-sessions/${id}/stream`);
  stream.addEventListener('open', () => setStat('streaming', 'ok'));

  stream.addEventListener('frame', (e) => {
    let d;
    try { d = JSON.parse(e.data); } catch { return; }
    frames++;
    setStat(`streaming · ${frames} frame${frames === 1 ? '' : 's'}`, 'ok');
    const screen = $('#screen');
    if (!screen) return; // navigated away between the frame arriving and this handler
    const url = d?.jpeg || d?.dataUrl || d?.url;
    if (url) screen.innerHTML = `<img src="${esc(url)}" alt="remote screen">`;
    else screen.innerHTML = `<pre>${esc(JSON.stringify(d))}</pre>`;
  });

  stream.addEventListener('end', (e) => {
    let reason = 'session-ended';
    try { reason = JSON.parse(e.data).reason || reason; } catch { /* keep default */ }
    if (reason === 'agent-unreachable') setStat('agent gone', 'err');
    else setStat('session ended', 'warn');
    setMsg(reason === 'agent-unreachable'
      ? 'The agent stopped polling for too long, so the server closed the stream.'
      : 'This session was ended.');
    stopStream();
  });

  stream.addEventListener('error', () => {
    if (stream && stream.readyState === EventSource.CLOSED) {
      setStat('disconnected', 'err');
      setMsg('The stream was refused or the session is no longer active. Go back and retry.');
    }
  });
}

// Tabbed interface for Computer Detail view
async function computerDetail(id) {
  const d = await api(`/api/computers/${id}`);
  const c = d.computer;
  const canEdit = RANK[me.role] >= RANK.operator;

  view.innerHTML = `
    <!-- Host Header Card -->
    <div class="card">
      <div class="row">
        <button class="sec sm" id="back">← back to list</button>
        <span class="spacer"></span>
        ${statusPill(c.status)}
      </div>
      <h2>${esc(c.hostname)}</h2>
      <p class="dim">${esc([c.fqdn, c.ip, c.os, c.os_version && `(${c.os_version})`].filter(Boolean).join(' · '))}</p>
      <div class="row">
        <span class="dim">last seen <b>${when(c.last_seen)}</b></span>
        <span class="dim">user <b>${esc(c.last_user || '—')}</b></span>
        ${d.agent ? `<span class="pill ok glow-pill">agent v${esc(d.agent.agent_version || '?')}</span>` : '<span class="pill warn">no agent registered</span>'}
      </div>
    </div>

    <!-- Navigation Tabs -->
    <div class="tab-nav" id="compTabs">
      <button class="tab-btn active" data-tab="tab-overview">Overview & Actions</button>
      <button class="tab-btn" data-tab="tab-hardware">Hardware (${d.hardware.length})</button>
      <button class="tab-btn" data-tab="tab-software">Installed Software (${d.software.length})</button>
      <button class="tab-btn" data-tab="tab-groups">Dynamic Groups (${d.groups.length})</button>
    </div>

    <!-- Tab 1: Overview & Actions -->
    <div class="tab-panel active" id="tab-overview">
      <div class="card">
        <h3>Host Telemetry & System Specs</h3>
        <div class="spotlight-specs-grid">
          <div class="spec-box">
            <div class="spec-label">Hostname</div>
            <div class="spec-val">${esc(c.hostname)}</div>
          </div>
          <div class="spec-box">
            <div class="spec-label">IP Address</div>
            <div class="spec-val">${esc(c.ip || '—')}</div>
          </div>
          <div class="spec-box">
            <div class="spec-label">Operating System</div>
            <div class="spec-val">${esc(c.os || '—')}</div>
          </div>
          <div class="spec-box">
            <div class="spec-label">RAM Memory</div>
            <div class="spec-val">${c.ram_mb ? `${Math.round(c.ram_mb / 1024)} GB` : '—'}</div>
          </div>
        </div>
      </div>

      ${canEdit ? `
      <div class="card">
        <h3>Operator Controls & Actions</h3>
        <div class="row">
          <input id="mnotes" placeholder="machine notes" value="${esc(c.notes || '')}" aria-label="machine notes">
          <button class="sec" id="save">save notes</button>
          ${RANK[me.role] >= RANK.admin ? '<button class="sec" id="rview">request view session</button>' : ''}
          <button class="sec danger" id="revoke">revoke agent credential</button>
          <button class="sec danger" id="decom">decommission</button>
        </div>
      </div>` : ''}
    </div>

    <!-- Tab 2: Hardware Specs -->
    <div class="tab-panel" id="tab-hardware">
      <div class="card">
        <h3>Hardware Inventory (${d.hardware.length})</h3>
        ${table(
          [{ label: 'Kind' }, { label: 'Manufacturer' }, { label: 'Model' }, { label: 'Serial' }, { label: 'Spec' }],
          d.hardware.map((h) => ({
            id: h.id,
            cells: `<td><b>${esc(h.kind)}</b></td><td class="dim">${esc(h.manufacturer || '—')}</td>
              <td class="dim">${esc(h.model || '—')}</td><td class="dim">${esc(h.serial || '—')}</td>
              <td class="dim"><code>${esc(h.spec || '')}</code></td>`,
          }))
        )}
      </div>
    </div>

    <!-- Tab 3: Installed Software -->
    <div class="tab-panel" id="tab-software">
      <div class="card">
        <h3>Installed Software Catalog (${d.software.length})</h3>
        ${table(
          [{ label: 'Product' }, { label: 'Version' }, { label: 'Arch' }, { label: 'Publisher' }, { label: 'License' }],
          d.software.map((s) => ({
            id: s.software_id,
            cells: `<td><b>${esc(s.name)}</b></td><td class="dim">${esc(s.version || '—')}</td>
              <td class="dim">${esc(s.arch || '—')}</td><td class="dim">${esc(s.publisher || '—')}</td>
              <td class="dim">${esc(s.license_key || '—')}</td>`,
          }))
        )}
      </div>
    </div>

    <!-- Tab 4: Dynamic Groups -->
    <div class="tab-panel" id="tab-groups">
      <div class="card">
        <h3>Enrolled Dynamic Groups (${d.groups.length})</h3>
        ${d.groups.length ? `
          <div class="row">
            ${d.groups.map((g) => `<span class="pill ok glow-pill"><b>${esc(g.name)}</b></span>`).join('')}
          </div>` : '<div class="dim">This computer does not currently match any dynamic group criteria.</div>'}
      </div>
    </div>`;

  $('#back').onclick = () => route();

  // Tab switching listener
  $('#compTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab-btn');
    if (!btn) return;
    const tabId = btn.dataset.tab;
    document.querySelectorAll('#compTabs .tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === tabId));
  });

  if (!canEdit) return;
  $('#save').onclick = mut($('#save'), async () => {
    await api(`/api/computers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ notes: $('#mnotes').value }),
    });
    toast('saved');
  });
  const rv = $('#rview');
  if (rv) rv.onclick = mut(rv, async () => {
    await api('/api/remote-sessions', {
      method: 'POST',
      body: JSON.stringify({ computerId: Number(id), mode: 'view' }),
    });
    toast('view session requested — open it under Remote');
    location.hash = '#/remote';
  });
  $('#revoke').onclick = mut($('#revoke'), async () => {
    if (!confirm('Revoke this machine\'s credential? It must re-enroll to come back.')) return;
    await api(`/api/computers/${id}/agent/revoke`, { method: 'POST', body: JSON.stringify({}) });
    toast('credential revoked');
    computerDetail(id);
  });
  $('#decom').onclick = mut($('#decom'), async () => {
    const reason = prompt('Reason for decommissioning?');
    if (reason === null) return;
    await api(`/api/computers/${id}/decommission`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
    toast('decommissioned');
    route();
  });
}

async function softwareDetail(id) {
  const d = await api(`/api/software/${id}`);
  view.innerHTML = `
    <div class="card">
      <button class="sec sm" id="back">← back</button>
      <h2>${esc(d.title.name)}</h2>
      <p class="dim">${esc(d.title.publisher || 'publisher unknown')}</p>
    </div>
    <div class="card"><h3>Versions in the fleet</h3>
      ${table(
        [{ label: 'Version' }, { label: 'Arch' }, { label: 'Machines' }],
        d.versions.map((v) => ({
          id: v.id,
          cells: `<td><b>${esc(v.version || '—')}</b></td><td class="dim">${esc(v.arch || '—')}</td>
            <td class="num">${v.hosts_count}</td>`,
        }))
      )}
    </div>
    <div class="card"><h3>Machines (${d.computers.length})</h3>
      ${table(
        [{ label: 'Host' }, { label: 'Status' }, { label: 'Version' }, { label: 'Install path' }],
        d.computers.map((c) => ({
          id: c.id,
          cells: `<td><b>${esc(c.hostname)}</b></td><td>${statusPill(c.status)}</td>
            <td class="dim">${esc(c.version || '—')}</td><td class="dim">${esc(c.install_path || '—')}</td>`,
        })),
        { onRow: computerDetail }
      )}
    </div>`;
  $('#back').onclick = () => route();
  onRowClick(computerDetail);
}

async function groupDetail(id) {
  const d = await api(`/api/groups/${id}?limit=500`);
  view.innerHTML = `
    <div class="card">
      <button class="sec sm" id="back">← back</button>
      <h2>${esc(d.group.name)}</h2>
      <p class="dim">${d.total} member(s). Criteria: <code>${esc(JSON.stringify(d.group.criteria))}</code></p>
    </div>
    <div class="card"><h3>Members</h3>
      ${table(
        [{ label: 'Host' }, { label: 'OS' }, { label: 'Status' }, { label: 'Last seen' }],
        d.members.map((m) => ({
          id: m.id,
          cells: `<td><b>${esc(m.hostname)}</b></td><td class="dim">${esc(m.os || '—')}</td>
            <td>${statusPill(m.status)}</td><td class="dim">${when(m.last_seen)}</td>`,
        })),
        { onRow: computerDetail }
      )}
    </div>`;
  $('#back').onclick = () => route();
  onRowClick(computerDetail);
}

async function deploymentDetail(id) {
  const d = await api(`/api/deployments/${id}?limit=500`);
  view.innerHTML = `
    <div class="card">
      <button class="sec sm" id="back">← back</button>
      <h2>${esc(d.deployment.name)}</h2>
      <p class="dim">${esc(d.deployment.package_name)} · scope ${esc(d.deployment.scope_type)}
      · sha256 <code>${esc(String(d.deployment.sha256).slice(0, 16))}…</code></p>
    </div>
    <div class="card"><h3>Targets</h3>
      ${table(
        [{ label: 'Host' }, { label: 'OS' }, { label: 'Status' }, { label: 'Detail' }],
        d.items.map((t) => ({
          id: t.computer_id,
          cells: `<td><b>${esc(t.hostname)}</b></td><td class="dim">${esc(t.os || '—')}</td>
            <td class="${t.status === 'success' ? 'ok' : t.status === 'failed' ? 'err' : 'warn'}">${esc(t.status)}</td>
            <td class="dim">${esc(t.detail || '—')}</td>`,
        })),
        { onRow: computerDetail }
      )}
    </div>`;
  $('#back').onclick = () => route();
  onRowClick(computerDetail);
}

async function patchDetail(id) {
  const d = await api(`/api/patches/${id}?limit=500`);
  // admin, not operator: POST /api/patches/:id/deploy requires it in-handler
  // (deploy.js:346). Gating this at operator rendered a complete form -- scope
  // 'entire fleet' included -- that answered 403 on every submission.
  const canRun = RANK[me.role] >= RANK.admin;
  view.innerHTML = `
    <div class="card">
      <div class="row">
        <button class="sec sm" id="back">← back</button>
        <span class="spacer"></span>
        ${RANK[me.role] >= RANK.admin ? `
          <button class="sec" id="pappr">${d.patch.approved ? 'revoke approval' : 'approve patch'}</button>
          <button class="sec danger" id="pdel">delete patch</button>` : ''}
      </div>
      <h2><code>${esc(d.patch.kb)}</code>${d.patch.title ? ` — ${esc(d.patch.title)}` : ''}</h2>
      <p class="dim">severity <b>${esc(d.patch.severity)}</b> · reboot ${d.patch.reboot ? 'required' : 'not required'}
      · ${d.patch.approved ? '<span class="ok">approved for rollout</span>' : '<span class="warn">unapproved</span>'}</p>
    </div>
    <div class="card"><h3>Fleet coverage (${d.items.length} targets)</h3>
      ${table(
        [{ label: 'Host' }, { label: 'Build' }, { label: 'Status' }, { label: 'Applied' }],
        d.items.map((t) => ({
          id: t.computer_id,
          cells: `<td><b>${esc(t.hostname)}</b></td><td class="dim">${esc(t.os_build || '—')}</td>
            <td class="${t.status === 'installed' ? 'ok' : t.status === 'failed' ? 'err' : 'warn'}">${esc(t.status)}</td>
            <td class="dim">${when(t.applied_at)}</td>`,
        })),
        { onRow: computerDetail }
      )}
    </div>
    ${canRun ? `
    <div class="card"><h3>Roll out</h3>
      <div class="row">
        <select id="pscope" aria-label="patch scope">
          <option value="dynamic_group">dynamic group</option>
          <option value="computer">single computer</option>
          <option value="all">entire fleet</option>
        </select>
        <input id="pscopeid" placeholder="group id (or computer id)" aria-label="group id (or computer id)">
        ${d.patch.approved ? '' : '<label class="dim"><input type="checkbox" id="pover"> override approval gate</label>'}
        <button id="pgo">Deploy patch</button>
      </div>
      <p class="dim">Patch rollout requires the admin role. Ask an admin to run it, or
      request approval on the patch first.</p>
    </div>` : ''}`;
  $('#back').onclick = () => route();
  onRowClick(computerDetail);
  const appr = $('#pappr');
  if (appr) appr.onclick = mut(appr, async () => {
    const next = !d.patch.approved;
    await api(`/api/patches/${id}`, { method: 'PATCH', body: JSON.stringify({ approved: next }) });
    toast(next ? 'patch approved' : 'approval withdrawn');
    route();
  });
  const del = $('#pdel');
  if (del) del.onclick = mut(del, async () => {
    if (!confirm(`Delete KB${d.patch.kb} from the catalog?`)) return;
    await api(`/api/patches/${id}`, { method: 'DELETE' });
    toast('patch deleted');
    route();
  });
  const go = $('#pgo');
  if (go) go.onclick = mut(go, async () => {
    const body = {
      scopeType: $('#pscope').value,
      scopeId: $('#pscopeid').value.trim() || undefined,
    };
    if ($('#pover')) body.overrideApproved = $('#pover').checked;
    const r = await api(`/api/patches/${id}/deploy`, { method: 'POST', body: JSON.stringify(body) });
    toast(`patch queued for ${r.targetCount} machines`);
    route();
  });
}

async function scriptDetail(id) {
  const d = await api(`/api/scripts/${id}`);
  const canWrite = RANK[me.role] >= RANK.admin;
  view.innerHTML = `
    <div class="card">
      <button class="sec sm" id="back">← back</button>
      <h2>${esc(d.script.name)}</h2>
      <p class="dim">${esc(d.script.kind)} · timeout ${d.script.timeout_s}s</p>
      <pre>${esc(d.script.content)}</pre>
    </div>
    ${canWrite ? `
    <div class="card"><h3>Edit</h3>
      <div class="row">
        <input id="en" value="${esc(d.script.name)}" aria-label="name">
        <select id="ek" aria-label="kind">
          <option value="powershell"${d.script.kind === 'powershell' ? ' selected' : ''}>PowerShell</option>
          <option value="cmd"${d.script.kind === 'cmd' ? ' selected' : ''}>Batch / cmd</option>
        </select>
        <input id="eto" type="number" value="${d.script.timeout_s}" aria-label="timeout in seconds">
      </div>
      <textarea id="ec" rows="6" aria-label="content">${esc(d.script.content)}</textarea>
      <p><button id="esave">Save</button></p>
    </div>` : ''}
    <div class="card"><h3>Recent runs</h3>
      ${table(
        [{ label: 'Host' }, { label: 'Status' }, { label: 'Exit' }, { label: 'Finished' }],
        d.recentRuns.map((r) => ({
          id: r.id,
          cells: `<td><b>${esc(r.hostname)}</b></td>
            <td class="${r.status === 'success' ? 'ok' : r.status === 'failed' ? 'err' : 'warn'}">${esc(r.status)}</td>
            <td class="num dim">${r.exit_code ?? '—'}</td><td class="dim">${when(r.finished_at)}</td>`,
        })),
        { onRow: runDetail }
      )}
    </div>`;
  $('#back').onclick = () => route();
  if (canWrite) $('#esave').onclick = mut($('#esave'), async () => {
    const name = $('#en').value.trim();
    const content = $('#ec').value;
    if (!name || !content.trim()) return toast('a name and content are required', true);
    await api(`/api/scripts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name, kind: $('#ek').value, content, timeoutSeconds: Number($('#eto').value) || 300 }),
    });
    toast('script updated');
    route();
  });
  onRowClick(runDetail);
}

async function runDetail(id) {
  const r = await api(`/api/script-runs/${id}`);
  view.innerHTML = `
    <div class="card">
      <button class="sec sm" id="back">← back</button>
      <h2>${esc(r.script_name)} → ${esc(r.hostname)}</h2>
      <div class="row">
        <span class="pill ${r.status === 'success' ? 'ok' : r.status === 'failed' ? 'err' : 'warn'}">${esc(r.status)}</span>
        ${r.exit_code !== null && r.exit_code !== undefined ? `<span class="dim">exit ${r.exit_code}</span>` : ''}
      </div>
    </div>
    <div class="card"><h3>stdout</h3><pre>${esc(r.stdout || '(empty)')}</pre></div>
    ${r.stderr ? `<div class="card"><h3>stderr</h3><pre class="err">${esc(r.stderr)}</pre></div>` : ''}`;
  $('#back').onclick = () => route();
}

async function policyReport(id) {
  const p = await api(`/api/policies/${id}`);
  const canRule = RANK[me.role] >= RANK.admin;
  const reports = await Promise.all(
    (p.rules || []).map((r) => api(`/api/policy-rules/${r.id}/report?limit=500`))
  );
  const byId = new Map((p.rules || []).map((r) => [r.id, r]));
  view.innerHTML = `
    <div class="card">
      <button class="sec sm" id="back">← back</button>
      <h2>${esc(p.policy.name)}</h2>
      <p class="dim"><code>${esc(p.policy.check_type)}</code> v${p.policy.version} —
        <code>${esc(p.policy.definition)}</code></p>
      <p class="dim">${reports.length} rule(s) bound to this check. A machine that has
      never reported is <code>no_answer</code>, not compliant.</p>
    </div>
    ${reports.map((r) => {
      const rule = byId.get(r.rule.id) || {};
      const scope = rule.target_type === 'all' ? 'entire fleet'
        : `${rule.target_type} #${rule.target_id}`;
      return `
      <div class="card">
        <h3>rule #${r.rule.id} · ${esc(scope)} · ${esc(rule.mode || 'audit')}</h3>
        <p><span class="pill ok">${r.compliant} compliant</span>
           <span class="pill err">${r.noncompliant} non-compliant</span>
           <span class="pill dim">${r.no_answer} no answer</span>
           ${canRule ? `<button class="sec danger" data-delrule="${r.rule.id}">remove rule</button>` : ''}</p>
        ${table(
          [{ label: 'Host' }, { label: 'Status' }, { label: 'Observed' }],
          r.machines.filter((m) => m.status !== 'compliant').slice(0, 100).map((m) => ({
            id: m.computer_id,
            cells: `<td><b>${esc(m.hostname)}</b></td>
              <td class="${['missing', 'unexpected', 'non_compliant'].includes(m.status) ? 'err' : 'dim'}">${esc(m.status)}</td>
              <td class="dim">${esc(m.observed || '')}</td>`,
          })),
          { onRow: computerDetail }
        )}
      </div>`;
    }).join('')}
    ${canRule ? `
    <div class="card"><h3>Bind this check to a target</h3>
      <div class="row">
        <select id="rt" aria-label="target">
          <option value="all">entire fleet</option>
          <option value="dynamic_group">a dynamic group</option>
          <option value="computer">a single computer</option>
        </select>
        <input id="rid" placeholder="group id or computer id" aria-label="group id or computer id">
        <select id="rm" aria-label="match mode"><option value="audit">audit</option><option value="enforce">enforce</option></select>
        <button id="radd">Add rule</button>
      </div>
      <p class="dim" id="rerr"></p>
      <p class="dim">Audit records what is true. Enforce records the intent to fix it;
      the outcome is still reported, never silently changed.</p>
    </div>` : ''}`;
  $('#back').onclick = () => route();
  onRowClick(computerDetail);
  onActions((e) => {
    const rid = e.target.dataset?.delrule;
    if (rid) return mut(e.target, async () => {
      if (!confirm('Remove this rule?')) return;
      await api(`/api/policy-rules/${rid}`, { method: 'DELETE' });
      toast('rule removed');
      policyReport(id);
    })();
  });
  const add = $('#radd');
  if (add) add.onclick = mut(add, async () => {
    const targetType = $('#rt').value;
    const targetId = $('#rid').value.trim();
    if (targetType !== 'all' && !/^\d+$/.test(targetId)) {
      $('#rerr').textContent = 'a target id must be a number';
      return;
    }
    await api('/api/policy-rules', {
      method: 'POST',
      body: JSON.stringify({
        policyId: Number(id),
        targetType,
        targetId: targetType === 'all' ? undefined : Number(targetId),
        mode: $('#rm').value,
      }),
    });
    toast('rule added — evaluate runs on the next background tick');
    policyReport(id);
  });
}

async function runScript(id) {
  const which = prompt(
    'Run against which scope?\n' +
    '  1 = a single computer (enter its id)\n' +
    '  2 = a dynamic group (enter its id)\n' +
    '  3 = the entire fleet',
    '1',
  );
  if (which === null) return;
  let scopeType;
  let scopeId;
  if (which === '3') scopeType = 'all';
  else if (which === '2') { scopeType = 'dynamic_group'; scopeId = prompt('Dynamic group id'); }
  else { scopeType = 'computer'; scopeId = prompt('Computer id'); }
  if (scopeId !== undefined && !/^\d+$/.test(String(scopeId || '').trim())) {
    return toast('a scope id must be a number', true);
  }
  if (!confirm(`Run this script against ${scopeType} "${scopeId ?? 'all'}"? This executes on every target.`)) return;
  try {
    const r = await api(`/api/scripts/${id}/run`, {
      method: 'POST',
      body: JSON.stringify({ scopeType, scopeId: scopeId?.trim() || undefined }),
    });
    toast(`queued on ${r.targetCount} machine(s)`);
  } catch (e) {
    toast(e.message, true);
  }
}

// ---- router -------------------------------------------------------------

// Route generation. route() is async and the hashchange listener does not await it, so
// two quick navigations run concurrently: the nav highlight and the breadcrumb are set
// synchronously while the body renders after an await. Whichever render finishes LAST
// used to win, which is not the same as the page the operator last asked for -- the
// symptom being the right nav entry lit up over another page's content, action buttons
// and all. A stale render could also re-arm rowHandler/clickHandler after a newer route
// had nulled them.
//
// A counter is enough and AbortController would be overkill: nothing here needs to be
// cancelled, only to stop writing. Each call takes a ticket and every point after an
// await checks it is still the newest.
let navSeq = 0;

async function route() {
  if (!me) return;
  const seq = ++navSeq;
  const stale = () => seq !== navSeq;
  const name = location.hash.replace(/^#\//, '') || 'dashboard';
  const page = PAGES.find((p) => p.id === name);
  if (!page || (page.minRole && RANK[me.role] < RANK[page.minRole])) {
    view.innerHTML = '<div class="card err">not available for your role</div>';
    return;
  }
  stopStream();
  clearPendingTimers();
  rowHandler = null;
  clickHandler = null;
  rowKeys = null;
  document.querySelectorAll('.nav').forEach((a) =>
    a.classList.toggle('on', a.getAttribute('href') === `#/${name}`));

  const crumbEl = $('#crumb');
  if (crumbEl) crumbEl.textContent = page.label;

  const crumbIcon = $('.crumb-icon');
  if (crumbIcon && ICONS[page.icon]) {
    crumbIcon.innerHTML = ICONS[page.icon];
  }

  view.innerHTML = `
    <div class="card">
      <div class="dim">Loading ${esc(page.label)}…</div>
    </div>`;
  // Anchor for the focus move at the end. The microtask in the click listener cannot cover
  // this: every page function is async, so focus has to be re-taken once the await settles
  // or it lands on the loading placeholder that was just replaced.
  try {
    await pages[name]();
  } catch (e) {
    // A stale render must not overwrite the live page with its own failure -- the
    // operator would see an error for a page they already navigated away from.
    if (stale()) return;
    view.innerHTML = `<div class="card err">${esc(e.message)}</div>`;
    view.focus({ preventScroll: true });
    return;
  }
  // The page function may have installed handlers and started a stream while we were
  // being overtaken. Undo that, so the visible page never carries a foreign page's
  // controls.
  if (stale()) {
    stopStream();
    rowHandler = null;
    clickHandler = null;
    rowKeys = null;
    return;
  }
  // The page has finished rendering, so focus can land on it. Called directly rather than
  // through focusView(): the microtask there would only be needed for the synchronous case,
  // and this point is already past the await that matters.
  view.focus({ preventScroll: true });
}

addEventListener('hashchange', route);

try {
  const b = await api('/api/me');
  showApp(b.user);
} catch {
  showLogin();
}
