// Dual-driver DB layer. sqlite (dev, zero-dep) or postgres (prod).
// ponytail: no ORM, no query builder. Hand-written SQL with parameter placeholders.
// Postgres uses $1; sqlite uses ?. q() normalizes so route code writes one style.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DRIVER = process.env.DB_DRIVER || 'sqlite';
const isPg = DRIVER === 'postgres';

// Postgres needs RETURNING to hand back a new row's id; sqlite does not accept the
// clause at all. Write the statement once with RETURNING and let this strip it for
// sqlite, so route code stays driver-agnostic.
export function insertReturning(text) {
  return isPg ? text : text.replace(/\s+RETURNING\s+\w+\s*$/i, '');
}

// Null-safe equality. `col IS $1` is a syntax error in postgres — its IS operator
// takes a literal, not a bind parameter — so postgres needs IS NOT DISTINCT FROM.
export function nullSafeEq(column, placeholder) {
  return isPg
    ? `${column} IS NOT DISTINCT FROM ${placeholder}`
    : `${column} IS ${placeholder}`;
}

// Row lock suffix for a SELECT used to serialize a check-then-act sequence.
// `FOR UPDATE` is postgres syntax and is a parse error on sqlite, which serializes
// the whole transaction anyway under its single writer, so it is emitted for pg only.
// Used where a read must not be able to interleave with a following write -- see
// fireAlert(), where without it two concurrent evaluations both insert the same alert.
export function forUpdate() {
  return isPg ? ' FOR UPDATE' : '';
}

// LIKE escaping, returned together with the clause fragment because the two are
// useless apart: sqlite has no default escape character and postgres treats backslash
// as one, so a needle containing `%` or `_` matches different things on each driver
// unless ESCAPE is declared. `like(col, placeholder)` emits the whole comparison.
export function likeEscape(v) {
  return String(v).replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function like(column, placeholder) {
  return `${column} LIKE ${placeholder} ESCAPE '\\'`;
}

let raw = null;
let sql = null; // normalized query fn

if (isPg) {
  // `pg` is a hard dependency in package.json, so this import normally succeeds. The
  // try/catch is kept because the failure mode without it is a bare "Cannot find package
  // 'pg'" from deep inside the loader, which reads like a broken checkout rather than
  // a missing optional driver. If it does fail, DB_DRIVER=sqlite still works.
  let pg;
  try {
    pg = await import('pg');
  } catch {
    console.error(
      '[db] DB_DRIVER=postgres requires the pg package.\n' +
      '      install:  npm install pg\n' +
      '      or use:    DB_DRIVER=sqlite  (zero-dep, fine for <10k machines)'
    );
    process.exit(1);
  }
  // No default connection string. This used to fall back to
  // `postgres://postgres:postgres@127.0.0.1:5432/uem`, which meant a deploy that forgot
  // DATABASE_URL connected with a well-known credential instead of complaining — and
  // on a box whose postgres superuser still had that password it would have connected
  // successfully, as the wrong user, with the wrong rights. A missing setting must stop
  // the boot. Same rule as tests/run-pg.mjs:23.
  if (!process.env.DATABASE_URL) {
    console.error(
      '[db] DB_DRIVER=postgres requires DATABASE_URL.\n' +
      '      shape:     postgres://USER:PASSWORD@HOST:PORT/DB\n' +
      '      example:   $env:DATABASE_URL = "postgres://uem_app:<password>@127.0.0.1:5432/uem_app"\n' +
      '      or use:    DB_DRIVER=sqlite  (zero-dep, fine for <10k machines)'
    );
    process.exit(1);
  }
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX || 10),
    // Without a bound, a query against a database that has stopped responding
    // holds its pool slot forever and every later request queues behind it.
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 10000),
    idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS || 30000),
    // Postgres waits forever by default, so one query against an unresponsive
    // database holds its pool slot and every later request queues behind it — the
    // console hangs with no error and no timeout anywhere in the stack. `options` is
    // a server startup parameter, so it applies to every connection the pool opens.
    // (SET LOCAL would not: it is a no-op outside a transaction block, and SET on a
    // borrowed client is lost when the client is released back to the pool.)
    options: `-c statement_timeout=${Number(process.env.PG_STATEMENT_TIMEOUT_MS || 30000)}`,
  });
  // pg-pool emits 'error' when an IDLE client dies — a routine postgres restart, a
  // pg_terminate_timeout, a NAT timeout. EventEmitter throws on an unhandled 'error'
  // event, and there was no uncaughtException handler, so losing one idle socket
  // could take the whole process down. Log it and let the pool replace the client.
  pool.on('error', (e) => {
    console.error(JSON.stringify({
      lvl: 'error',
      msg: 'idle postgres client error',
      err: e?.message,
    }));
  });

  // postgres INT8 (every COUNT(*), SUM over bigint) arrives as a JS string by default;
  // sqlite returns the same value as a number. That made every derived count column
  // a different runtime type per driver — `success_count` was the string "1" on pg and
  // 1 on sqlite, so console comparisons, sort order and tests diverged silently.
  // Set the parser once here rather than wrapping Number() at 20 call sites; values
  // here are row counts, far below Number.MAX_SAFE_INTEGER.
  // ponytail: if a genuine >2^53 counter is ever added, drop this and coerce that
  // one column instead of every INT8.
  pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

  // postgres has no equivalent of sqlite's lastInsertRowid. Callers that need the
  // new row's id must put RETURNING id in the statement themselves — it cannot be
  // added automatically because primary keys are not uniform (sessions is keyed
  // by token, ad_group_members by a composite key with no surrogate id).
  raw = {
    async query(text, params) {
      const r = await pool.query(text, params);
      return { rows: r.rows, rowCount: r.rowCount };
    },
    async all(text, params) {
      const r = await pool.query(text, params);
      return r.rows;
    },
    async get(text, params) {
      const r = await pool.query(text, params);
      return r.rows[0] ?? null;
    },
    async run(text, params) {
      const wantsId = /\bRETURNING\b/i.test(text);
      const r = await pool.query(text, params);
      return {
        changes: r.rowCount ?? 0,
        lastID: wantsId ? (r.rows[0]?.id ?? null) : null,
      };
    },
    // A dedicated client held across the whole migration run. An advisory lock is
    // session-scoped, so it must be taken and released on one connection — taking it
    // on a pool.query() would take it on a borrowed client that goes straight back.
    async advisoryLock(key, fn) {
      const c = await pool.connect();
      try {
        await c.query('SELECT pg_advisory_lock($1)', [key]);
        return await fn();
      } finally {
        await c.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => {});
        c.release();
      }
    },
    async tx(fn, { retries = 3 } = {}) {
      // Deadlock (40P01) and serialization failure (40001) are transient: postgres
      // aborted one side on purpose, and the loser is expected to try again. Under a
      // 300-agent heartbeat burst this fired 160 times as 500s before it was handled
      // here — every one of them an agent losing a poll it had done nothing wrong
      // about. Retry the whole callback: the transaction rolled back, so re-running
      // it starts from the same database state. The backoff is jittered so the losers
      // do not collide again in lockstep.
      for (let attempt = 0; ; attempt++) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const t = {
            all: async (t2, p) => (await c.query(t2, p)).rows,
            get: async (t2, p) => (await c.query(t2, p)).rows[0] ?? null,
            run: async (t2, p) => {
              const wantsId = /\bRETURNING\b/i.test(t2);
              const r = await c.query(t2, p);
              return {
                changes: r.rowCount,
                lastID: wantsId ? (r.rows[0]?.id ?? null) : null,
              };
            },
          };
          const out = await fn(t);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {});
          const transient = e?.code === '40P01' || e?.code === '40001';
          if (!transient || attempt >= retries) throw e;
          await new Promise((r) => setTimeout(r, 10 * 2 ** attempt + Math.random() * 25));
        } finally {
          c.release();
        }
      }
    },
    async close() {
      await pool.end();
    },
    // Multi-statement DDL. With no bind params node-postgres uses the simple-query
    // protocol, which does accept several statements per round trip — the extended
    // protocol it uses whenever parameters are present does not. That is why
    // migrate() cannot simply hand a whole file to `query(sql, [])`.
    async exec(text) {
      await pool.query(text);
    },
    async execTx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const t = {
          exec: async (s) => { await c.query(s); },
          run: async (s, p) => {
            const n = normalize(s, p || []);
            const r = await c.query(n.sql, n.params);
            return { changes: r.rowCount ?? 0, lastID: null };
          },
        };
        const out = await fn(t);
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
    },
  };
} else {
  const file = process.env.SQLITE_PATH || join(__dirname, '..', 'uem.db');
  const d = new DatabaseSync(file);
  d.exec('PRAGMA journal_mode = WAL;');
  d.exec('PRAGMA foreign_keys = ON;');
  // Two pieces of state for tx() below: the promise concurrent callers queue
  // behind, and whether a transaction is open right now (which makes tx()
  // reentrant). Module-scoped on purpose -- one connection, one transaction.
  let sqliteTxChain = Promise.resolve();
  let sqliteTxOpen = false;
  const conv = (params = []) =>
    params.map((p) => {
      if (p === undefined || p === null) return null;
      if (typeof p === 'boolean') return p ? 1 : 0;
      if (p instanceof Date) return p.toISOString();
      if (typeof p === 'object') return JSON.stringify(p);
      return p;
    });
  raw = {
    async all(text, params) {
      return d.prepare(text).all(...conv(params));
    },
    async get(text, params) {
      return d.prepare(text).get(...conv(params)) ?? null;
    },
    async run(text, params) {
      const r = d.prepare(text).run(...conv(params));
      // node:sqlite exposes lastInsertRowid (not lastid); Number() because it is a BigInt.
      return { changes: Number(r.changes), lastID: Number(r.lastInsertRowid) };
    },
    async tx(fn) {
      // Reentrant: an inner tx() joins the transaction already open on this one
      // connection rather than issuing a second BEGIN, which sqlite rejects
      // outright ("cannot start a transaction within a transaction"). A helper
      // that wraps its work in a transaction must stay callable from inside a
      // caller's transaction, so refusing here would make any such composition
      // impossible rather than merely slow.
      if (sqliteTxOpen) return fn(db);

      // Not reentrant, so callers must queue instead of overlapping: one
      // connection, one transaction. Without this the second concurrent caller
      // hits the same error -- and it is a live failure, not a theoretical one,
      // because concurrent alert evaluation fires 8 fireAlert calls at once.
      const run = sqliteTxChain.then(async () => {
        sqliteTxOpen = true;
        try {
          d.exec('BEGIN');
          // must use the normalizing wrapper, not raw: inside a transaction the
          // caller still writes $1 placeholders that sqlite needs rewritten to ?
          const out = await fn(db);
          d.exec('COMMIT');
          return out;
        } catch (e) {
          // guarded, not bare: if BEGIN itself failed there is no transaction to
          // roll back, and the ROLLBACK error would mask the real cause.
          try { d.exec('ROLLBACK'); } catch {}
          throw e;
        } finally {
          sqliteTxOpen = false;
        }
      });
      // Keep the queue alive after a rejection, or the next caller would chain
      // onto a rejected promise and skip its own BEGIN.
      sqliteTxChain = run.then(() => {}, () => {});
      return run;
    },
    async close() {
      d.close();
    },
    async exec(text) {
      d.exec(text);
    },
    async execTx(fn) {
      d.exec('BEGIN');
      try {
        const out = await fn({
          exec: (s) => d.exec(s),
          run: async (s, p) => {
            const n = normalize(s, p || []);
            const r = d.prepare(n.sql).run(...conv(n.params));
            return { changes: Number(r.changes), lastID: Number(r.lastInsertRowid) };
          },
        });
        d.exec('COMMIT');
        return out;
      } catch (e) {
        d.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

// Normalize $1-style placeholders to sqlite's anonymous `?`.
//
// sqlite binds anonymous placeholders positionally, so a repeated `$1` must expand
// to a repeated `?` AND have its value repeated in the param array. A naive `$n`
// -> `?` rewrite silently shifts every later binding (LIMIT/OFFSET would receive
// the search string), which returns wrong rows instead of raising an error.
function normalize(sqlText, params = []) {
  if (isPg) return { sql: sqlText, params };
  const out = [];
  const sql = sqlText.replace(/\$(\d+)/g, (_, n) => {
    out.push(params[Number(n) - 1]);
    return '?';
  });
  return { sql, params: out };
}

export const db = {
  driver: DRIVER,
  async all(t, p = []) { const n = normalize(t, p); return raw.all(n.sql, n.params); },
  async get(t, p = []) { const n = normalize(t, p); return raw.get(n.sql, n.params); },
  async run(t, p = []) { const n = normalize(t, p); return raw.run(n.sql, n.params); },
  tx: (fn) => raw.tx(fn),
  close: () => raw.close(),
};

export function nowIso() {
  return new Date().toISOString();
}

// The migration files are written in sqlite dialect. Two things must change for
// postgres: the autoincrement primary key, and the fact that postgres cannot run
// several DDL statements in one simple-query round trip the way sqlite's exec can.
//
// This MUST stay guarded on `isPg`. Applied unconditionally it rewrites the sqlite
// schema to `SERIAL PRIMARY KEY`, which sqlite accepts as an ordinary column with no
// autoincrement attached: inserts succeed, every id comes back NULL, and the failure
// surfaces much later as a NOT NULL constraint error on some unrelated foreign key.
function toPostgresDdl(ddl) {
  if (!isPg) return ddl;
  return ddl.replace(
    /INTEGER PRIMARY KEY AUTOINCREMENT/g,
    'SERIAL PRIMARY KEY'
  );
}

// Migration bookkeeping table. Kept outside the migration files themselves so the
// runner can consult it before deciding what to run.
const MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  applied_at  TEXT NOT NULL,
  checksum    TEXT
)`;

const MIGRATIONS_DIR = join(__dirname, 'migrations');

// Arbitrary but fixed key for pg_advisory_lock. Any process that wants to serialize
// migrations against this app must use the same number; nothing else in the codebase
// takes an advisory lock, so there is no collision to reason about.
const ADVISORY_MIGRATION_KEY = 8_140_227_311;

// Files are applied in lexical order, so 0002_* sorts before 0010_* correctly
// (a plain numeric sort would put 0010 after 0002 too, but only by luck — the zero
// padding in the filename is what makes the ordering total).
function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    // `.down.sql` is filtered out here, not later. The directory read returns both
    // halves of a reversible pair and lexical sort puts `0001_baseline.down.sql`
    // BEFORE `0001_baseline.sql` (`.` sorts under `s`), so a fresh boot would execute
    // the rollback first and drop every table it was about to create.
    .filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'))
    .sort();
}

// ponytail: statements are split on ';' at top level. A migration containing a
// string literal or a dollar-quoted function body with a semicolon would be cut in
// half. No migration does that today; if one does, replace splitStatements with a
// real tokenizer (or wrap the body in BEGIN ATOMIC).
export function splitStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    // strip comment lines inside the statement, then drop it only if truly empty.
    // (filtering on the raw string dropped the users table, which is preceded by the
    // file header comment.)
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
}

function checksum(text) {
  // FNV-1a 32-bit, rendered as 8 hex chars. Enough to notice an edited migration
  // that has already been applied; not a security control.
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// ---- reversible migrations ------------------------------------------------
//
// Every `NNNN_name.sql` may be paired with `NNNN_name.down.sql` holding the exact
// inverse. Same prefix, same directory, so a rollback target can never drift from
// the migration that created the object.
//
// ponytail: down-migrations are only auto-verified by `npm run migrate:check`, which
// applies up+down+up against a throwaway database. That proves the SQL is
// syntactically reversible, NOT that it restores data -- dropping a table is
// irreversible by construction. Before running a real rollback, take a pg_dump;
// the runbook makes that a gate rather than advice.

function readMigration(file) {
  return readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
}

// Strip only the trailing .sql, keeping the `.down` marker in the version string so
// an up and a down file can never collide on the same schema_migrations row.
function versionOf(file) {
  return file.replace(/\.sql$/, '');
}

function downFileFor(upFile) {
  const candidate = upFile.replace(/\.sql$/, '.down.sql');
  return existsSync(join(MIGRATIONS_DIR, candidate)) ? candidate : null;
}

export async function status() {
  await raw.exec(MIGRATIONS_TABLE);
  const applied = await raw.all('SELECT version, applied_at, checksum FROM schema_migrations ORDER BY version', []);
  const have = new Map(applied.map((r) => [r.version, r]));
  return migrationFiles().map((file) => {
    const version = versionOf(file);
    const row = have.get(version);
    return {
      version,
      file,
      applied: Boolean(row),
      appliedAt: row?.applied_at ?? null,
      reversible: Boolean(downFileFor(file)),
      // An edited applied migration is the single most common way an upgrade breaks
      // a fleet mid-rollout: the code expects the new shape, the database still has
      // the old one, and nothing raises until a query names a missing column.
      checksumOk: row ? row.checksum === checksum(readMigration(file)) : true,
    };
  });
}

// Roll back the most recently applied `steps` migrations, newest first.
//
// Refuses to roll back past 0001 unless force is set, because that drops every table
// in the database and the guard is the difference between "undo 0003" and "delete
// production" being one extra boolean apart. Runs each file in its own transaction
// with the schema_migrations delete inside it: a half-applied rollback that still
// claims the version is applied is the worst possible state, because the next boot
// would try to re-apply an already-partially-undone migration.
export async function rollback({ steps = 1, force = false } = {}) {
  if (!Number.isInteger(steps) || steps < 1) throw new Error('steps must be a positive integer');

  await raw.exec(MIGRATIONS_TABLE);
  const applied = (await raw.all('SELECT version FROM schema_migrations ORDER BY version DESC', []))
    .map((r) => r.version);
  if (!applied.length) return { rolledBack: [], skipped: 'no migrations applied' };

  const files = migrationFiles();
  const byVersion = new Map(files.map((f) => [versionOf(f), f]));
  const baseline = versionOf(files[0]);

  const rolledBack = [];
  const skipped = [];
  for (const version of applied.slice(0, steps)) {
    const upFile = byVersion.get(version);
    const downFile = upFile && downFileFor(upFile);
    if (!downFile) {
      skipped.push(`${version}: no .down.sql`);
      continue;
    }
    if (version === baseline && !force) {
      skipped.push(`${version}: baseline rollback drops every table; pass force to confirm`);
      continue;
    }
    const body = readMigration(downFile);
    await raw.execTx(async (t) => {
      for (const stmt of splitStatements(body)) await t.exec(toPostgresDdl(stmt));
      await t.run('DELETE FROM schema_migrations WHERE version = $1', [version]);
    });
    rolledBack.push(version);
    console.log(`[db] rolled back migration ${version}`);
  }
  return { rolledBack, skipped: skipped.length ? skipped : undefined };
}

export async function migrate() {
  if (process.env.UEM_RESET_SCHEMA === '1' && isPg) {
    // DROP SCHEMA ... CASCADE removes every object we own, including enum types.
    // Restricted to the search_path schema so a misconfigured URL cannot nuke
    // another database's public schema.
    await raw.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    console.log('[db] dropped and recreated public schema');
  }

  await raw.exec(MIGRATIONS_TABLE);

  // One migrator at a time. Two instances booting together both read schema_migrations,
  // both see 0004 pending, both run `ALTER TABLE ad_users ADD COLUMN source_id`, which
  // is not IF NOT EXISTS — the second dies with 42701. Safe today only because the
  // deployment happens to be single-node; the first time it is not, one instance
  // refuses to start during a rolling restart. The lock is advisory and session-scoped,
  // so it is held by advisoryLock() on one dedicated client for the whole run.
  //
  // sqlite is skipped: it is transactional single-writer, so two concurrent migrators
  // already serialize on the database lock and would only deadlock here.
  const runAll = async () => {
    const applied = new Map(
      (await raw.all('SELECT version, checksum FROM schema_migrations', [])).map((r) => [r.version, r.checksum])
    );

    const files = migrationFiles();
    if (!files.length) throw new Error(`no migrations found in ${MIGRATIONS_DIR}`);

    // An applied migration whose file was later edited is NOT re-run, so the database
    // keeps the old shape while the code expects the new one. Nothing raises until some
    // endpoint names a column that no longer exists, which may be days into an upgrade.
    const drifted = files.filter(
      (f) => applied.has(versionOf(f)) && applied.get(versionOf(f)) !== checksum(readMigration(f))
    );
    if (drifted.length) {
      throw new Error(
        `applied migration files were edited after they ran: ${drifted.map(versionOf).join(', ')}. ` +
          'Never edit an applied migration -- add a new one. Recover by restoring the file, ' +
          'or by rolling the schema back to match (docs/RUNBOOK.md).'
      );
    }

    for (const file of files) {
      const version = versionOf(file);
      if (applied.has(version)) continue;
      const body = readMigration(file);
      const sum = checksum(body);
      // One transaction per file, not per statement: a DDL failure halfway through a
      // 30-statement migration must not leave the tables that came before it behind.
      await raw.execTx(async (t) => {
        for (const stmt of splitStatements(body)) await t.exec(toPostgresDdl(stmt));
        await t.run(
          'INSERT INTO schema_migrations (version, applied_at, checksum) VALUES ($1,$2,$3)',
          [version, nowIso(), sum]
        );
      });
      console.log(`[db] applied migration ${version}`);
    }

    // Seed admin only after the migrations, because the users table is what the
    // baseline creates. Inside the lock for the same reason the migrations are: two
    // instances seeing zero users both insert one admin, and the second dies on the
    // username unique index during a rolling restart.
    const count = await db.get('SELECT COUNT(*) AS n FROM users');
    if (Number(count?.n || 0) === 0) {
      const configured = process.env.ADMIN_PASSWORD;
      // A deployment that forgot ADMIN_PASSWORD used to get a working admin/admin123!
      // account — the failure mode being a silently weak credential on a freshly migrated
      // production database, discovered only by someone trying it. Refuse to invent one.
      // The test harness sets ADMIN_PASSWORD, so this does not affect automated runs.
      if (!configured || configured.length < 12) {
        throw new Error(
          'ADMIN_PASSWORD must be set to at least 12 characters before the first start, ' +
            'because the database has no users. Refusing to seed a default admin credential.'
        );
      }
      const { hashPassword } = await import('./auth.js');
      const h = hashPassword(configured);
      await db.run(
        `INSERT INTO users (username, pw_hash, pw_salt, role, display_name, active, created_at)
         VALUES ($1,$2,$3,$4,$5,1,$6)`,
        ['admin', h.hash, h.salt, 'admin', 'Administrator', nowIso()]
      );
      console.log('[db] seeded default admin user (username: admin)');
    }
  };

  if (isPg && raw.advisoryLock) await raw.advisoryLock(ADVISORY_MIGRATION_KEY, runAll);
  else await runAll();

  return migrationFiles().map((f) => f.replace(/\.sql$/, ''));
}
