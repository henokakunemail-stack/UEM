// Test env config. Loaded via `node --import ./tests/setup.mjs` so these values
// are in place before db.js reads process.env at module load.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'uem-test-'));
process.env.SQLITE_PATH = join(dir, 'test.db');
process.env.ADMIN_PASSWORD = 'testpass12345';
process.env.AGENT_SHARED_SECRET = 'test-secret';
process.env.TEST_TMPDIR = dir;
// The limiter is exercised directly in tests/ratelimit.test.js; here it would only
// make ~40 legitimate logins from 127.0.0.1 look like an attack.
process.env.RATE_LIMIT = '0';
// Directory sources refuse to store a bind password unless it can be encrypted, so the
// role-matrix test could not even create a source to then try to read back. Without this
// the route answers "DIRECTORY_KEY is not set" -- correct behaviour, wrong reason for the
// test to fail on. A test-only key on a throwaway sqlite file that never leaves mkdtempSync.
process.env.DIRECTORY_KEY = 'test-only-directory-key-not-a-real-secret';

// This directory is created on every run and nothing ever deleted it: 309 stale
// uem-test-* directories holding 93 MB of throwaway sqlite databases, measured on this
// machine. Registering the removal on exit costs one line and stops the accumulation.
// exit hooks do not fire on an unhandled rejection kill or a process.exit from inside a
// test, so this is a best-effort floor, not a guarantee -- which is why the directories
// are also cheap to reap on a schedule.
process.on('exit', () => {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* best effort */ }
});
