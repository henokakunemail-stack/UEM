// Reset the local admin password. For a dev/staging database only.
//   ADMIN_PASSWORD='...' DB_DRIVER=postgres DATABASE_URL=... node scripts/reset-admin.mjs
//
// Exists because migrate() only seeds an admin when the users table is EMPTY, which is
// the right behaviour in production but means changing the seed password later needs an
// explicit path.
import { hashPassword } from '../src/auth.js';
import { db } from '../src/db.js';

const password = process.env.ADMIN_PASSWORD;
if (!password) {
  console.error('ADMIN_PASSWORD is required');
  process.exit(1);
}

const h = hashPassword(password);
const r = await db.run('UPDATE users SET pw_hash = $1, pw_salt = $2 WHERE username = $3',
  [h.hash, h.salt, 'admin']);
if (!r.changes) {
  console.error('no admin user found; run the server once to seed it');
  process.exit(1);
}
// Old sessions belonged to the old password; keeping them would defeat the reset.
await db.run('DELETE FROM sessions');
console.log('admin password updated, existing sessions revoked');
await db.close();
