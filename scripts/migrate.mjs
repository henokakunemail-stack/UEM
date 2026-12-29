// Migration maintenance CLI. Dependency-free, uses only the project's own db layer.
//
//   node scripts/migrate.mjs status          list versions, applied state, reversibility
//   node scripts/migrate.mjs up             apply pending migrations (idempotent)
//   node scripts/migrate.mjs down [steps]    roll back the newest N reversible migrations
//   node scripts/migrate.mjs check           fail if any applied migration was edited
//
// `down` never touches 0001 unless --force is passed, because rolling back the
// baseline drops every table in the database.
import { migrate, rollback, status, db } from '../src/db.js';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'status';
const flags = new Set(argv.filter((a) => a.startsWith('--')));

const FIX = 'Run `node scripts/migrate.mjs up` to apply pending migrations.';

async function main() {
  if (cmd === 'status') {
    const rows = await status();
    console.log('version                    applied  reversible  checksum  file');
    for (const r of rows) {
      console.log(
        [
          r.version.padEnd(27),
          (r.applied ? r.appliedAt : '-').padEnd(8),
          String(r.reversible).padEnd(11),
          (r.checksumOk ? 'ok' : 'DRIFTED').padEnd(9),
          r.file,
        ].join(' ')
      );
    }
    const pending = rows.filter((r) => !r.applied);
    const bad = rows.filter((r) => !r.checksumOk);
    if (pending.length) console.log(`\n${pending.length} pending. ${FIX}`);
    if (bad.length) console.log(`\n${bad.length} applied migration(s) were edited after running. See docs/RUNBOOK.md.`);
    // Non-zero so a deploy pipeline stops instead of booting against a stale schema.
    process.exit(bad.length ? 1 : 0);
  }

  if (cmd === 'up') {
    const applied = await migrate();
    console.log(`[migrate] schema at ${applied.length} version(s): ${applied.join(', ')}`);
    return;
  }

  if (cmd === 'down') {
    const steps = Number(argv[1]);
    if (!Number.isInteger(steps) || steps < 1) throw new Error('usage: down <steps>  (default 1)');
    // Advisory, not a substitute for the dump: this is a destructive operation.
    console.warn(
      `[migrate] rolling back ${steps} migration(s). Take a pg_dump first if the data matters.`
    );
    const out = await rollback({ steps, force: flags.has('--force') });
    console.log(JSON.stringify(out, null, 2));
    if (out.skipped) process.exit(2);
    return;
  }

  if (cmd === 'check') {
    const rows = await status();
    const bad = rows.filter((r) => !r.checksumOk);
    if (bad.length) {
      console.error(
        `DRIFT: ${bad.map((r) => `${r.version} (${r.file})`).join(', ')} was edited after being applied.`
      );
      process.exit(1);
    }
    console.log('ok: every applied migration matches its file.');
    return;
  }

  throw new Error(`unknown command '${cmd}'. Use status | up | down | check.`);
}

main()
  .catch((e) => {
    console.error(`[migrate] ${e.message}`);
    process.exit(1);
  })
  .finally(() => db.close().catch(() => {}));
