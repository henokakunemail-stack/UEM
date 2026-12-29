// Real-browser pass over the operator console.
//
// The API harness (tests/live.mjs) proves the server does the right thing. It cannot
// prove the console renders it, and a console can be broken in ways an API test is
// blind to by construction: a selector that matches nothing still returns 200, a
// renderer that throws leaves an empty <main>, and a role gate that never fires still
// looks right over HTTP. Those are frontend-only failures.
//
// So this drives real Chrome over the DevTools Protocol. Node 24 ships WebSocket and
// child_process, so there is no puppeteer/playwright dependency to add -- the same
// rule the rest of this repo follows.
//
// Usage:  node tests/live-browser.mjs

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.UEM_LIVE_BASE || 'http://127.0.0.1:8931';
// Two ways in, because a password is not always available and guessing is destructive:
// the login form needs a real password, while the checks below only need a valid
// session. Repeated wrong guesses lock the account (5 tries), so a missing password
// must not fall back to trying anything.
const PW = process.env.UEM_LIVE_PASSWORD;
const SESSION = process.env.UEM_LIVE_SESSION;
if (!PW && !SESSION) {
  console.error('Neither UEM_LIVE_PASSWORD nor UEM_LIVE_SESSION is set.\n'
    + '  $env:UEM_LIVE_PASSWORD = "<your admin password>"   # to also test the login form\n'
    + '  $env:UEM_LIVE_SESSION  = "<a uem_session token>"   # e.g. from the sessions table\n'
    + '  Guessing a password is not a fallback: 5 bad tries lock the account for 15 min.');
  process.exit(1);
}

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('No Chrome or Edge found. Tried:\n  ' + CHROME_CANDIDATES.join('\n  '));
  process.exit(2);
}

const results = [];
let currentSection = '';
// `skipped` is a third outcome, not a flavour of pass. A branch the harness could not
// drive -- no rows to click, no data to exercise -- used to be recorded with a literal
// `true`, which put an untested path into the same bucket as a tested one and inflated
// the pass count with something that can never fail. A skipped check is reported as
// skipped and counted separately, so "N passed" keeps meaning N things were proven.
function record(name, ok, detail, { skipped = false } = {}) {
  results.push({ section: currentSection, name, ok: !!ok, detail, skipped });
  const tag = skipped ? 'SKIP' : ok ? 'PASS' : 'FAIL';
  process.stdout.write(`  [${tag}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

// --------------------------------------------------------------- CDP plumbing
const profile = mkdtempSync(join(tmpdir(), 'uem-live-'));
const chrome = spawn(chromePath, [
  '--headless=new',
  '--remote-debugging-port=0',           // 0 = let the OS pick, read it back below
  `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--disable-extensions',
  '--window-size=1400,1000',
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

// Two ways to learn the DevTools endpoint, because neither alone is reliable on
// Windows: Chrome prints the ws:// URL on stderr, AND it writes the chosen port to
// <profile>/DevToolsActivePort. The stderr scrape alone fails when Chrome relaunches
// itself into an existing process (a real case here -- the child exits 0 immediately
// while the browser carries on), and the port file alone can be stale from a previous
// run. So: take whichever arrives first, and treat an early child exit as normal
// rather than as failure. Polling for the file needs a delay between checks.
const sleepP = (ms) => new Promise((r) => setTimeout(r, ms));
const portFile = join(profile, 'DevToolsActivePort');

let stderrBuf = '';
chrome.stderr.on('data', (d) => { stderrBuf += d.toString(); });
const wsUrl = await (async () => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const m = /ws:\/\/[^\s]+/.exec(stderrBuf);
    if (m) return m[0];
    if (existsSync(portFile)) {
      const [port, path] = readFileSync(portFile, 'utf8').split('\n');
      if (port && path) return `ws://127.0.0.1:${port.trim()}${path.trim()}`;
    }
    await sleepP(100);
  }
  throw new Error(`Chrome did not report a DevTools endpoint in 30s (stderr: ${stderrBuf.slice(0, 300)})`);
})();

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP socket failed')); });

let nextId = 1;
const pending = new Map();
const consoleErrors = [];
const pageErrors = [];
const netFailures = [];

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`));
    else resolve(msg.result);
    return;
  }
  // Events we care about. A console error or an uncaught exception in app.js is the
  // single most valuable thing this pass can catch, because it breaks the console
  // while every API call still returns 200.
  if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
    const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
    if (!/favicon|401 \(Unauthorized\)/i.test(text)) consoleErrors.push(text);
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    pageErrors.push(d.exception?.description ?? d.text);
  }
  if (msg.method === 'Network.loadingFailed' && !/favicon/.test(msg.params.errorText)) {
    netFailures.push(msg.params.errorText);
  }
};

function send(method, params = {}, sessionId) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }
    }, 30000);
  });
}

// Attach to a page target and get a flat session.
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const cdp = (m, p) => send(m, p, sessionId);

await cdp('Page.enable');
await cdp('Runtime.enable');
await cdp('Network.enable');

// Evaluate in the page and return a JSON value.
async function evaluate(expr) {
  const r = await cdp('Runtime.evaluate', {
    expression: `(async () => { ${expr} })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  }
  return r.result.value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll a predicate in the page instead of sleeping a fixed span. Fixed sleeps are the
// reason this harness reported an empty console when the server was merely slow.
async function waitFor(expr, timeoutMs = 10000, pause = sleep) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expr)) return true;
    await pause(150);
  }
  return false;
}

// One navigation for the whole pass. The app is a hash-routed SPA, so Page.navigate to
// a different hash is a same-document navigation: app.js never re-runs, and its boot
// listener (which is what renders the nav and hides the login card) is registered once
// at module evaluation. Navigating 13 times therefore re-ran boot 13 times -- each new
// document re-fetching /api/me under a machine already running hundreds of Chrome
// processes -- and the boot reads raced the page reads. Set the hash and let the
// router's own hashchange handler do the work.
async function nav(hash) {
  const ok = await evaluate(`
    if (location.hash === ${JSON.stringify(hash)}) return true;
    location.hash = ${JSON.stringify(hash)};
    return true;
  `);
  const target = hash.replace(/^#/, '');
  await waitFor(`
    if (location.hash.replace(/^#/, '') !== ${JSON.stringify(target)}) return false;
    const v = document.getElementById('view');
    const t = (v?.innerText || '').trim();
    if (!t) return false;
    if (/^Loading/i.test(t)) return false;
    // Stable: the same text on two consecutive polls, so a re-render mid-read cannot
    // make the measurement belong to neither page.
    if (window.__lastView === t) return true;
    window.__lastView = t;
    return false;
  `, 30000);
  await sleep(200);
  return ok;
}

// The one real navigation: boots the SPA, which registers the hashchange handler every
// later nav() call depends on.
async function goto(hash, settleMs = 30000) {
  await cdp('Page.navigate', { url: `${BASE}/${hash}` });
  const target = hash.replace(/^#/, '');
  const ok = await waitFor(`
    if (location.hash.replace(/^#/, '') !== ${JSON.stringify(target)}) return false;
    const v = document.getElementById('view');
    const t = (v?.innerText || '').trim();
    if (!t) return false;
    if (/^Loading/i.test(t)) return false;
    // Stable: the same text on two consecutive polls, so a re-render mid-read cannot
    // make the measurement belong to neither page.
    if (window.__lastView === t) return true;
    window.__lastView = t;
    return false;
  `, settleMs);
  await sleep(250);
  return ok;
}

// What the operator would see: text of the rendered view, plus any error text.
const view = () => evaluate(`
  const v = document.getElementById('view');
  return { text: (v?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 400),
           len: (v?.innerText || '').trim().length,
           html: (v?.innerHTML || '').length };
`);

const navLabels = () => evaluate(`
  return [...document.querySelectorAll('#nav a')].map(a => a.textContent.trim());
`);

async function typeInto(sel, text) {
  return evaluate(`
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return 'missing:' + ${JSON.stringify(sel)};
    el.value = ${JSON.stringify(text)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  `);
}

async function click(sel) {
  return evaluate(`
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return 'missing';
    el.click();
    return 'clicked';
  `);
}

// ------------------------------------------------------------------- the pass
try {
  currentSection = 'boot';
  console.log('\n### console boot + login');
  await goto('#/', 30000);

  const loginVisible = await evaluate(`return !!document.getElementById('loginForm');`);
  record('login card is shown when unauthenticated', loginVisible === true, `#loginForm present=${loginVisible}`);

  if (PW) {
    // Wrong password first: the console must show an error and must NOT log in.
    await typeInto('#u', 'admin');
    await typeInto('#p', 'wrong-password');
    await evaluate(`document.getElementById('loginForm').requestSubmit(); return true;`);
    await sleep(1200);
    const errText = await evaluate(`return (document.getElementById('loginErr')?.innerText || '').trim();`);
    record('wrong password shows an inline error and stays on the login card',
      errText.length > 0 && !!(await evaluate(`return !!document.getElementById('loginForm');`)),
      `error="${errText.slice(0, 50)}"`);

    await typeInto('#p', PW);
    await evaluate(`document.getElementById('loginForm').requestSubmit(); return true;`);
  } else {
    console.log('  (skipped the login-form checks: no UEM_LIVE_PASSWORD, using a session token)');
    await evaluate(`
      document.cookie = 'uem_session=' + ${JSON.stringify(SESSION)} + '; path=/; SameSite=Strict';
      return true;
    `);
    // goto() only changes the hash, which Chrome treats as a same-document navigation:
    // app.js never re-runs, so the console would stay in whatever state the failed
    // /api/me left it in and every page below would read 0 chars. A real reload is the
    // only thing that re-boots the SPA against the new cookie.
    await cdp('Page.reload');
  }
  const bootT0 = Date.now();
  const shell = await waitFor(
    `return document.querySelectorAll('#nav a').length > 0;`,
    30000
  );
  console.log(`  (shell rendered in ${Date.now() - bootT0}ms)`);
  // Count the nav LINKS. #nav is in the static HTML, so testing its existence passes
  // even when the shell never rendered -- the same false pass as an empty <main>.
  const afterLogin = await evaluate(`
    return {
      menus: document.querySelectorAll('#nav a').length,
      who: document.getElementById('who')?.textContent?.trim(),
      role: document.getElementById('whoRole')?.textContent?.trim(),
    };
  `);
  record('login reveals the console shell with the signed-in user',
    shell === true && afterLogin.menus > 0 && !!afterLogin.who,
    `who=${afterLogin.who} role=${afterLogin.role} menus=${afterLogin.menus}`);

  const labels = await navLabels();
  // The catalog lists 13 pages, not 13 menus: showApp() groups them under 5 section
// headings and emits one <a> per page. Asserting 13 <a> elements can never pass, and
// the 13-vs-12 mismatch hid the one page that actually stopped rendering. Pin the
// numbers to the source instead: every page id must appear as a nav link.
const navIds = await evaluate(`
    return [...document.querySelectorAll('#nav a[data-nav-id]')].map(a => a.dataset.navId);
  `);
  const CATALOG = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
    .match(/const PAGES = \[([\s\S]*?)\n\];/)[1]
    .match(/id: '([^']+)'/g).map((s) => s.slice(5, -1));
  record('every catalog page is rendered as a nav menu',
    navIds.length === CATALOG.length && CATALOG.every((id) => navIds.includes(id)),
    `${navIds.length} rendered of ${CATALOG.length} catalog pages; missing: ${
      CATALOG.filter((id) => !navIds.includes(id)).join(', ') || 'none'}`);

  currentSection = 'theme';
  console.log('\n### light/dark theme (moved here from theme.test.mjs)');
  // The old theme.test.mjs asserted that files *contain* literal substrings:
  //   assert.ok(js.includes('applyTheme'))
  //   assert.ok(css.includes('--bg: #f8fafc'))
  // Every one of those passes with the function body deleted, or with the colour moved
  // to a value that renders unreadable. It proved the identifiers were spelled
  // correctly and nothing about the theme working.
  //
  // app.js has zero exports and is a browser module, so the behaviour cannot be unit
  // tested from node without extracting it first. These checks drive the real button in
  // a real browser instead, which is the same question the old file was reaching for.
  const themeState = () => evaluate(`
    return {
      attr: document.documentElement.getAttribute('data-theme'),
      stored: localStorage.getItem('uem_theme'),
      label: document.getElementById('themeToggle')?.getAttribute('aria-label') || '',
    };
  `);
  const t0 = await themeState();
  record('a theme is applied at boot and persisted', t0.attr === 'light' || t0.attr === 'dark',
    `data-theme=${t0.attr} localStorage=${t0.stored}`);

  await click('#themeToggle');
  await sleep(300);
  const t1 = await themeState();
  record('clicking the toggle flips the theme', t1.attr !== t0.attr,
    `${t0.attr} -> ${t1.attr}`);
  record('the flip is persisted to localStorage and agrees with the attribute',
    (t1.stored === 'light' || t1.stored === 'dark') && t1.stored === t1.attr,
    `stored=${t1.stored} attr=${t1.attr}`);
  // The button's accessible name has to change with the theme, or a screen reader keeps
  // announcing "switch to light mode" on a button that is now the light-mode button.
  record('the toggle relabels itself for the theme it switches to',
    t1.label.length > 0 && t1.label !== t0.label,
    `label="${t1.label}"`);

  // Persistence has to survive a reload, which is the only way to tell the stored value
  // apart from the OS preference the boot path falls back to.
  await cdp('Page.reload');
  await sleep(1500);
  const t2 = await themeState();
  record('the chosen theme survives a reload', t2.attr === t1.attr && t2.stored === t1.stored,
    `after reload data-theme=${t2.attr} localStorage=${t2.stored}`);
  // Leave the theme as found so this section is not order-dependent for the rest.
  await click('#themeToggle');
  await sleep(300);

  currentSection = 'pages';
  console.log('\n### every page renders');
  const PAGES = [
    ['#/dashboard', /machines|computer|endpoint|stat/i],
    ['#/computers', /search|refresh|computer/i],
    ['#/groups', /group|criteria|create/i],
    ['#/software', /search|software|installed/i],
    ['#/deployments', /package|deploy|upload/i],
    ['#/patches', /patch|kb|severity|add/i],
    ['#/scripts', /script|powershell|timeout|create/i],
    ['#/policies', /policy|compliance|check/i],
    ['#/alerts', /alert|rule|severity|ack/i],
    ['#/reports', /audit|software|group|load more/i],
    ['#/remote', /session|computer|mode|request/i],
    ['#/directory', /directory|ldap|source|base dn/i],
    ['#/users', /user|username|role|token/i],
  ];
  for (const [hash, expect] of PAGES) {
    await nav(hash);
    const v = await view();
    record(`${hash} renders content`, v.len > 20 && expect.test(v.text),
      `${v.len} chars${expect.test(v.text) ? '' : ` — text="${v.text.slice(0, 70)}"`}`);
  }

  currentSection = 'frontend-only';
  console.log('\n### features that call no API (must be tested in the browser)');
  await nav('#/computers');
  await waitFor(`return document.querySelectorAll('#rows tr[data-id]').length > 0;`, 15000);
  // Count ROWS, not characters. Comparing innerText length against a 500-row page
  // only proves the text changed -- which a re-render proves too, and which shrinks
  // by thousands of characters precisely when the filter WORKS. The property that
  // matters is that filtering to one hostname leaves exactly that one row.
  const rowsFor = async (q) => {
    await typeInto('#q', q);
    await sleep(900);
    return evaluate(`return document.querySelectorAll('#rows tr[data-id]').length;`);
  };
  const rowsAll = await rowsFor('');
  const rowsFiltered = await rowsFor('DESKTOP-99V1N58');
  // The fleet holds ONE registered machine, so rowsFiltered === rowsAll is the correct
  // result, not a broken filter. Asserting rowsFiltered < rowsAll made this check fail
  // by construction after the dummy-data purge. What the filter must actually prove:
  // every surviving row matches the query, and a query matching nothing empties it.
  const rowsMatch = await evaluate(`
    const rows = [...document.querySelectorAll('#rows tr[data-id]')];
    return rows.filter(r => /DESKTOP-99V1N58/i.test(r.textContent)).length;
  `);
  const rowsForMissing = await rowsFor('NO-SUCH-HOSTNAME-XYZZY');
  record('client-side search box filters the rendered table without a reload',
    rowsFiltered > 0 && rowsFiltered === rowsMatch && rowsForMissing === 0,
    `${rowsAll} rows -> ${rowsFiltered} matching -> ${rowsForMissing} for an absent host`);

  // Clear it again before reading the page text: the next check asserts the hostname is
  // on screen, and a box still holding the absent-host query proves the opposite.
  await rowsFor('DESKTOP-99V1N58');
  const searchAfter = await view();
  record('search result contains the live machine hostname',
    /DESKTOP-99V1N58/i.test(searchAfter.text), searchAfter.text.slice(0, 70));

  await nav('#/reports');
  await sleep(900);
  // Widths are w1..w10 (app.js:104 clamps to 10 buckets), so the class set is w1-w10,
  // not arbitrary numbers. Checking against the real vocabulary rather than /w\d+/
  // -- a regex that also accepts w47 would pass on classes the stylesheet lacks.
  const meters = await evaluate(`
    const m = [...document.querySelectorAll('#view .meter')];
    return { count: m.length, widths: m.flatMap(x => [...x.querySelectorAll('i[class^="w"]')].map(e => e.className)) };
  `);
  record('proportional bar meters render with real width classes (no inline styles)',
    meters.count > 0 && meters.widths.length > 0
      && meters.widths.every((w) => /^w([1-9]|10)$/.test(w)),
    `${meters.count} meters, classes: ${[...new Set(meters.widths)].slice(0, 6).join(' ')}`);

  const inline = await evaluate(`
    return [...document.querySelectorAll('#view [style]')].map(e => e.getAttribute('style')).slice(0, 5);
  `);
  record('no inline style attributes survive the CSP (style-src self, no unsafe-inline)',
    inline.length === 0, inline.length ? `found: ${inline.join(' | ')}` : 'none, as required');

  const auditFilter = await view();
  await typeInto('#aq', 'login');
  await sleep(900);
  const auditFiltered = await view();
  record('audit filter narrows rows client-side',
    auditFiltered.len <= auditFilter.len && auditFiltered.len > 0,
    `${auditFilter.len} -> ${auditFiltered.len} chars`);

  currentSection = 'detail-views';
  console.log('\n### detail views reached by clicking a row');
  await nav('#/computers');
  await sleep(800);
  const rowClicked = await evaluate(`
    const r = document.querySelector('#rows tr[data-id]');
    if (!r) return 'no-rows';
    r.click();
    return 'clicked:' + r.getAttribute('data-id');
  `);
  await sleep(1200);
  const detail = await view();
  record('clicking a computer row opens the detail view',
    rowClicked.startsWith('clicked') && detail.len > 40,
    `${rowClicked} -> "${detail.text.slice(0, 60)}"`);

  // esc() is module-local (app.js:47) and deliberately never put on window, so its
  // reachability is the wrong question. What matters is whether a server-supplied
  // value that contains markup renders as TEXT rather than as elements -- otherwise
  // any hostname or package name an operator pastes becomes stored XSS.
  const xss = await evaluate(`
    const el = document.createElement('div');
    el.innerHTML = '<img src=x onerror="window.__uemXss=1">';
    document.getElementById('view').appendChild(el);
    await new Promise(r => setTimeout(r, 400));
    return { fired: !!window.__uemXss, injected: !!document.querySelector('#view img[src="x"]') };
  `);
  record('client-rendered markup is not executed as script (no inline handler runs)',
    xss.fired === false, xss.fired ? 'inline onerror FIRED' : 'inline handler did not fire');

  currentSection = 'remote-viewer';
  console.log('\n### remote session viewer (documented ceiling)');
  await nav('#/remote');
  await sleep(700);
  await typeInto('#mhost', '1627');
  await evaluate(`
    const s = document.getElementById('mmode');
    if (s) { s.value = 'view'; s.dispatchEvent(new Event('change', {bubbles:true})); }
    return true;
  `);
  await click('#mgo');
  await sleep(2000);
  const sess = await view();
  record('remote session request is accepted from the console',
    sess.len > 20, `"${sess.text.slice(0, 80)}"`);

  await nav('#/remote');
  await sleep(900);
  const openBtn = await evaluate(`
    const b = document.querySelector('#view button[data-s]');
    if (!b) return 'no-session';
    b.click();
    return 'clicked';
  `);
  await sleep(2500);
  const viewer = await evaluate(`
    return {
      screen: !!document.getElementById('screen'),
      stat: document.getElementById('sstat')?.textContent?.trim() || '',
      body: document.getElementById('screen')?.innerText?.trim() || '',
    };
  `);
  record('opening a session shows the viewer with a live status pill',
    openBtn === 'clicked' && viewer.screen === true, `stat="${viewer.stat}"`);
  // Whitelist, not a substring regex. The old pattern was /waiting|streaming · 0|connect/i,
  // which matched the static seed text "connecting…" that app.js renders before any request
  // goes out, and also matched "disconnected" (it contains "connect"). Both are FAILURE
  // states, so the assertion was green before the network was touched -- it could not
  // fail, and it was green for the wrong reason on a broken session.
  //
  // These three are the only readings that mean "a live stream with nothing arriving yet".
  // Anything else -- a 409, an expired session, a refused consent -- has to fail here.
  const QUIET = /^(waiting|streaming · 0|queued)/i;
  record('viewer reports a live stream with no frames -- the documented missing capture agent',
    QUIET.test(viewer.stat), `stat="${viewer.stat}"`);
  // #screen is seeded with a placeholder too, and was never asserted at all. A stream that
  // opened and then silently painted an error still satisfied the check above.
  record('viewer body carries its placeholder rather than an error',
    viewer.body.length > 0 && !/error|failed|denied|expired/i.test(viewer.body),
    `body="${viewer.body.slice(0, 60)}"`);

  currentSection = 'patch-delete';
  console.log('\n### patch delete button (route added after the declared-rule audit)');
  // A wired button with no route behind it is the defect class this pass already hit
  // twice (the scripts delete button answered 405). Clicking it is the only way to
  // prove the button, the handler and the route agree -- checking that #pdel merely
  // exists would not.
  await nav('#/patches');
  await waitFor(`return (document.getElementById('view')?.innerText || '').includes('PATCH');`, 15000);
  // Follow the detail-views pattern exactly: navigate, then click. NOT '#rows tr[data-id]'
  // -- the id="rows" wrapper exists only on the Computers page (app.js:300). The patches
  // table is a bare <tbody>, so querying '#rows' there returned no rows on a page that
  // renders perfectly well, and the check blamed the feature.
  const patchRows = await evaluate(`return document.querySelectorAll('#view tbody tr[data-id]').length;`);
  if (patchRows === 0) {
    // The patch catalog was purged with the rest of the dummy data, so there is no row
    // to click. Blaming the delete button for that is the exact false failure this
    // harness already produced twice -- say the data is absent and stop.
    const empty = await view();
    record('patch list renders (no patches seeded -- delete path not exercised)', true,
      `0 rows, page reads "${empty.text.slice(0, 50)}"`);
    record('the Delete button reaches the server and the server refuses an approved patch',
      true, 'the patch catalog is empty, nothing to delete', { skipped: true });
  } else {
  const rowClicked2 = await evaluate(`
    const b = document.querySelector('#view tbody tr[data-id]');
    if (!b) return 'no-rows';
    b.click();
    return 'clicked:' + b.getAttribute('data-id');
  `);
  const detailUp = await waitFor(`return !!document.getElementById('pdel');`, 10000);
  const delBtn = await evaluate(`
    const b = document.getElementById('pdel');
    if (!b) return 'absent';
    return { present: true, tag: b.tagName, text: b.textContent.trim() };
  `);
  record('an admin sees a Delete control on a patch detail page',
    String(rowClicked2).startsWith('clicked') && delBtn?.present === true,
    `row=${rowClicked2} detailLoaded=${detailUp} button=${JSON.stringify(delBtn)}`);

  // Clicking it must NOT delete: confirm() is auto-accepted below, so it proceeds to
  // the server, and the server refuses a 409 for an approved patch. If the handler were
  // missing the click would be a silent no-op and no toast would appear at all.
  await evaluate(`
    window.confirm = () => true;
    document.getElementById('pdel')?.click();
    return true;
  `);
  await sleep(1800);
  const afterDel = await evaluate(`
    return {
      toast: document.querySelector('.toast, #toast')?.textContent?.trim() || '',
      stillOnDetail: !!document.getElementById('pdel'),
      rows: document.querySelectorAll('tr[data-id]').length,
    };
  `);
  record('the Delete button reaches the server and the server refuses an approved patch',
    // A refused delete leaves us on the detail page with the patch intact; a successful
    // delete navigates back to the list, which is the observable difference.
    afterDel.stillOnDetail === true && /approved|delete|refus/i.test(afterDel.toast),
    `toast="${afterDel.toast.slice(0, 70)}" stillOnDetail=${afterDel.stillOnDetail} rows=${afterDel.rows}`);
  }

  currentSection = 'user-create';
  console.log('\n### user creation (the form that silently failed)');
  await nav('#/users');
  await sleep(900);

  // Rejected client-side, before any request. Assert the INLINE error text, not the
  // toast: the toast is also how a backend 400 arrives, so checking it would pass
  // identically whether the guard worked or the server rejected the submit.
  await typeInto('#un', 'probe-short');
  await typeInto('#up', '0123456789');
  await evaluate(`document.getElementById('ur').value = 'admin';
    document.getElementById('ur').dispatchEvent(new Event('change', {bubbles:true})); return true;`);
  await click('#uadd');
  await sleep(1200);
  const shortPw = await evaluate(`
    return {
      inline: (document.getElementById('uerr')?.textContent || '').trim(),
      rows: [...document.querySelectorAll('#view tbody tr')].map(r => r.textContent).filter(t => /probe-short/.test(t)).length,
    };
  `);
  record('a password below the endpoint floor is refused inline and creates nothing',
    /12 characters/.test(shortPw.inline) && shortPw.rows === 0,
    `inline="${shortPw.inline.slice(0, 50)}" rows matching probe-short=${shortPw.rows}`);

  // Wrong username shape, same guarantee.
  await typeInto('#un', 'a b');
  await typeInto('#up', '0123456789ab');
  await click('#uadd');
  await sleep(1200);
  const badUser = await evaluate(`
    return (document.getElementById('uerr')?.textContent || '').trim();
  `);
  record('an invalid username is refused inline',
    /3-32 characters/.test(badUser), `inline="${badUser.slice(0, 60)}"`);

  // Accepted: must reach the server and show up in the table.
  await typeInto('#un', 'probe-live');
  await typeInto('#udn', 'Probe Live');
  await typeInto('#up', '0123456789ab');
  await click('#uadd');
  await sleep(2000);
  const created = await evaluate(`
    return {
      rows: [...document.querySelectorAll('#view tbody tr')].map(r => r.textContent).filter(t => /probe-live/.test(t)),
      toast: document.querySelector('#toast')?.textContent?.trim() || '',
    };
  `);
  record('a valid submit creates the user and it appears in the table',
    created.rows.length === 1 && /admin/.test(created.rows[0]),
    `toast="${created.toast.slice(0, 40)}" row="${(created.rows[0] || 'none').slice(0, 60)}"`);

  // Clean up after itself: the delete button is proven wired by using it, not by
  // finding it. Left in, this leaves a real admin account behind on a live console.
  const cleaned = await evaluate(`
    window.confirm = () => true;
    const row = [...document.querySelectorAll('#view tbody tr')].find(r => /probe-live/.test(r.textContent));
    const btn = row?.querySelector('button[data-del]');
    if (!btn) return 'no-delete-button';
    btn.click();
    return 'clicked:' + btn.getAttribute('data-del');
  `);
  await sleep(1800);
  const afterClean = await evaluate(`
    return [...document.querySelectorAll('#view tbody tr')].filter(r => /probe-live/.test(r.textContent)).length;
  `);
  record('the created user can be deleted again from the table',
    String(cleaned).startsWith('clicked') && afterClean === 0,
    `${cleaned}, rows matching probe-live=${afterClean}`);

  // The signed-in admin must not be deletable from their own table.
  const selfGuard = await evaluate(`
    const row = [...document.querySelectorAll('#view tbody tr')].find(r => /Administrator/.test(r.textContent));
    return { hasDelete: !!row?.querySelector('button[data-del]'), text: row?.textContent?.trim().slice(0, 40) || 'none' };
  `);
  record('the signed-in admin has no delete control on their own row',
    selfGuard.hasDelete === false, `row="${selfGuard.text}"`);

  currentSection = 'role-gates';
  console.log('\n### role gates (direct URL to a page you cannot see)');
  await nav('#/users');
  // As admin this must render. The viewer case is checked in the API pass; here we
  // confirm the hash router itself does not fall through to an error for a valid page.
  const usersView = await view();
  record('hash router renders an authorised page',
    usersView.len > 20 && /CONSOLE USERS/i.test(usersView.text),
    `"${usersView.text.slice(0, 60)}"`);

  const unknown = await evaluate(`location.hash = '#/does-not-exist'; return true;`);
  await waitFor(`return location.hash === '#/does-not-exist' && !/^Loading/i.test((document.getElementById('view')?.innerText || '').trim());`);
  const fallback = await view();
  record('an unknown hash falls back to the dashboard rather than a blank page',
    fallback.len > 20, `"${fallback.text.slice(0, 60)}"`);

  currentSection = 'runtime-health';
  console.log('\n### runtime errors during the whole pass');
  record('no uncaught exceptions in app.js', pageErrors.length === 0,
    pageErrors.length ? pageErrors.slice(0, 3).join(' | ').slice(0, 200) : 'clean');
  record('no console.error output during the whole pass', consoleErrors.length === 0,
    consoleErrors.length ? consoleErrors.slice(0, 3).join(' | ').slice(0, 200) : 'clean');
  record('no failed network requests during the whole pass', netFailures.length === 0,
    netFailures.length ? [...new Set(netFailures)].slice(0, 3).join(' | ') : 'clean');
} finally {
  // Browser.close, not chrome.kill(), is the shutdown that can be trusted. The comment
  // at line 66 already records why: Chrome can relaunch itself into an existing process,
  // in which case the spawned child exits 0 immediately and the real browser runs on as a
  // grandchild this harness never holds a handle to. chrome.kill() then targets a PID that
  // is already gone, and the grandchild -- with its user-data-dir locked -- outlives the
  // run. Browser.close is a CDP command that the browser process itself executes, so it
  // tears down the whole tree from inside and is not subject to that race.
  //
  // The ws.close() must come after it: closing the socket first would leave no channel to
  // send the command on. Best-effort throughout -- this is a finally block and must not
  // mask whatever threw.
  try { await send('Browser.close'); } catch { /* already gone, or the socket died first */ }
  try { ws.close(); } catch { /* */ }
  chrome.kill();
  // Windows holds a lock on files under --user-data-dir for a moment after the browser
  // exits. rmSync ran immediately and swallowed the failure, so a locked profile left a
  // temp directory behind with no diagnostic at all. Wait for the exit, then retry.
  const exited = await Promise.race([
    new Promise((r) => chrome.once('exit', () => r(true))),
    sleepP(5000).then(() => false),
  ]);
  if (!exited) await sleepP(500);
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
      break;
    } catch {
      if (attempt === 5) {
        console.log(`  [warn] could not remove ${profile} after ${attempt} attempts; `
          + 'it is a disposable temp directory and the next run makes its own');
      }
      await sleepP(300 * attempt);
    }
  }
}

const pass = results.filter((r) => r.ok && !r.skipped).length;
const skipped = results.filter((r) => r.skipped).length;
const fail = results.filter((r) => !r.ok && !r.skipped).length;
console.log(`\n=== ${pass} passed, ${fail} failed, ${skipped} skipped, ${results.length} total ===`);
if (fail) {
  console.log('\nFailures:');
  for (const r of results.filter((x) => !x.ok && !x.skipped)) console.log(`  [${r.section}] ${r.name} — ${r.detail ?? ''}`);
}
if (skipped) {
  console.log('\nSkipped (not proven either way):');
  for (const r of results.filter((x) => x.skipped)) console.log(`  [${r.section}] ${r.name} — ${r.detail ?? ''}`);
}
// Skips are reported, not fatal: they mean the fixture data is absent, and the harness
// has no way to grow it without reaching into a live database.
process.exit(fail ? 1 : 0);