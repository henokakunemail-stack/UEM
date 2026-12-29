// Cross-file contract check for user creation.
//
// The reported bug was not "the form is broken" — it was the form and the endpoint
// disagreeing about the password floor, so a valid-looking submit returned 400 and the
// user was never created. These assertions read the rule out of both files and compare
// the numbers, so renaming a literal in one place cannot silently desync the other.
// Zero frameworks: node:assert/strict + node:fs.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (p) => fs.readFileSync(path.resolve(p), 'utf8');
const js = read('public/app.js');
const routes = read('src/routes/auth.js');
const auth = read('src/auth.js');

// 1. Password floor: the frontend guard must enforce exactly what the endpoint accepts.
const endpointFloor = Number(
  routes.match(/b\?\.password \|\| String\(b\.password\)\.length < (\d+)/)?.[1]
);
assert.equal(
  typeof endpointFloor,
  'number',
  'src/routes/auth.js must contain a numeric password floor to extract'
);
assert.match(
  js,
  new RegExp(`password\\.length < ${endpointFloor}\\b`),
  `frontend guard must reject passwords below the endpoint floor of ${endpointFloor}`
);
assert.ok(
  js.includes(`password (min ${endpointFloor} chars)`),
  `placeholder must state min ${endpointFloor} chars, the value the endpoint enforces`
);

// 2. Role options must cover exactly the roles the endpoint accepts.
const acceptedRoles = Object.keys(
  JSON.parse(auth.match(/export const ROLES = (\{[^}]+\})/)[1].replace(/(\w+):/g, '"$1":'))
).sort();
const selectBlock = js.match(/<select id="ur"[\s\S]*?<\/select>/)[0];
const offeredRoles = [...selectBlock.matchAll(/value="([^"]+)"/g)].map((m) => m[1]).sort();
assert.deepEqual(
  offeredRoles,
  acceptedRoles,
  `role dropdown must offer exactly the roles ROLES accepts (${acceptedRoles.join(', ')})`
);

// 3. Username rules: same regex on both sides.
const endpointUser = routes.match(/(\/\^\[a-zA-Z0-9._-\]\{3,32\}\$\/)/)?.[1];
assert.ok(endpointUser, 'src/routes/auth.js must contain the username regex');
assert.ok(
  js.includes(endpointUser),
  'frontend username guard must use the same regex the endpoint enforces'
);

// 4. Every element the create handler reads must exist in the rendered template.
const start = js.indexOf("$('#uadd').onclick");
assert.ok(start > -1, 'public/app.js must bind a click handler to #uadd');
const handler = js.slice(start, js.indexOf('\n    });', start));
for (const id of [...handler.matchAll(/\$\('#(\w+)'\)/g)].map((m) => m[1])) {
  assert.ok(
    js.includes(`id="${id}"`),
    `#${id} is read by the create handler but never rendered — the click would throw on null`
  );
}

console.log(
  `✔ User-creation contract holds: password floor ${endpointFloor}, ` +
    `roles ${acceptedRoles.join('/')}, every handler-referenced element rendered.`
);