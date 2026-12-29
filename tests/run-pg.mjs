// Postgres test configuration.
//
// `node --test` executes test FILES in parallel, and each one drops the public schema
// at startup (UEM_RESET_SCHEMA). Sharing a single database would let one file drop the
// other's tables mid-run, which is exactly the kind of race that makes a green suite
// meaningless. So the suite is driven by a runner script that assigns one database per
// file and executes them sequentially instead.
//
// Usage:  node tests/run-pg.mjs

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

// The password was a literal here and in three other files. It has been in version
// control since the Postgres path was added, so removing it from the tree does not
// unpublish it -- rotate it, then set UEM_PG_ADMIN_URL. No default: a silent fallback
// to a known password is exactly the failure this replaces.
if (!process.env.UEM_PG_ADMIN_URL) {
  console.error(
    'UEM_PG_ADMIN_URL is not set.\n' +
    '  Set it to a maintenance connection, e.g.\n' +
    '  $env:UEM_PG_ADMIN_URL = "postgres://postgres:<password>@127.0.0.1:5432/postgres"\n' +
    '  The password this file used to hardcode is compromised -- rotate it first.'
  );
  process.exit(2);
}
const CONN = process.env.UEM_PG_ADMIN_URL;
const BASE_DB = process.env.UEM_TEST_DB_BASE || 'uem_test';

// The psql binary was a hardcoded absolute path at three call sites below, so the
// documented procedure only worked if Postgres happened to live in
// C:\Program Files\PostgreSQL\16. Override it when it does not.
const PSQL = process.env.UEM_PSQL || 'C:\\Program Files\\PostgreSQL\\16\\bin\\psql.exe';

// Globbed from disk rather than hard-coded: a deleted test file listed here would get
// its own database created and then reported as a failing file.
//
// Both suffixes, matching the two patterns in package.json. This filter used to accept
// only `.test.js`, so every `.test.mjs` file was silently absent from the Postgres run
// as well as from `npm test` -- and nothing in the repo reported the omission.
const FILES = readdirSync(join(ROOT, 'tests'))
  .filter((f) => f.endsWith('.test.js') || f.endsWith('.test.mjs'))
  .sort()
  .map((f) => `tests/${f}`);

function psql(sql) {
  const url = new URL(CONN);
  execFileSync(
    PSQL,
    ['-U', decodeURIComponent(url.username), '-h', url.hostname, '-p', url.port || '5432',
     '-d', url.pathname.replace(/^\//, ''), '-tAc', sql],
    { env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) }, stdio: 'pipe' }
  );
}

const admin = new URL(CONN);
const basePort = Number(admin.port || 5432);
const user = decodeURIComponent(admin.username);
const pass = decodeURIComponent(admin.password);

function dbUrl(dbName) {
  return `postgres://${user}:${pass}@${admin.hostname}:${basePort}/${dbName}`;
}

function ensureDatabase(name) {
  const exists = execFileSync(
    PSQL,
    ['-U', user, '-h', admin.hostname, '-p', String(basePort), '-d', 'postgres', '-tAc',
     `SELECT 1 FROM pg_database WHERE datname='${name}'`],
    { env: { ...process.env, PGPASSWORD: pass }, encoding: 'utf8' }
  ).trim();
  if (exists !== '1') {
    execFileSync(
      PSQL,
      ['-U', user, '-h', admin.hostname, '-p', String(basePort), '-d', 'postgres', '-c',
       `CREATE DATABASE ${name}`],
      { env: { ...process.env, PGPASSWORD: pass }, stdio: 'pipe' }
    );
    console.log(`  created database ${name}`);
  }
}

// Sequential on purpose: each file owns its own database, so ordering does not matter,
// but running one at a time keeps the output readable and avoids connection storms.
let failed = 0;
for (const file of FILES) {
  const tag = file.replace(/^tests[\\/]/, '').replace(/[^a-zA-Z0-9]/g, '_');
  const dbName = `${BASE_DB}_${tag}`;
  ensureDatabase(dbName);
  console.log(`\n--- ${file}  (db: ${dbName}) ---`);
  try {
    const out = execFileSync(
      process.execPath,
      ['--import', './tests/setup.mjs', '--test', file],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          DB_DRIVER: 'postgres',
          DATABASE_URL: dbUrl(dbName),
          UEM_RESET_SCHEMA: '1',
          ADMIN_PASSWORD: 'testpass12345',
          RATE_LIMIT: '0',
        },
        stdio: 'pipe',
      }
    );
    const summary = out.split('\n').filter((l) => /^ℹ (tests|pass|fail)/.test(l)).join('  ');
    console.log(`  ${summary}`);
  } catch (e) {
    failed++;
    console.log('  FAILED');
    // Print the whole run, not a grep. The old filter kept only `error:`-shaped lines,
    // which a plain `assert.equal` mismatch does not produce — so a failing assertion
    // showed its test name and nothing else, and a driver-only failure was
    // undiagnosable from the suite output. Full output on failure is the entire point
    // of running a pg suite separately.
    const out = ((e.stdout || '') + (e.stderr || '')).trimEnd();
    console.log(out.split('\n').slice(-60).join('\n'));
  }
}
console.log(failed ? `\n${failed} file(s) failed` : '\nall files passed');
process.exit(failed ? 1 : 0);
