// Audit ROLE_RULES in both directions.
//
// server.js already asserts one direction at boot: every REGISTERED route must resolve
// to a role policy, or the process throws (server.js:117-122). That catches a new route
// someone forgot to think about.
//
// It does not catch the other direction: a rule declared in ROLE_RULES for a route that
// does not exist. That is exactly how PATCH and DELETE /api/scripts/:id stayed declared
// while unwired -- `public/app.js` had a delete button, ROLE_RULES said admin-only, and
// the route answered 405 before the role gate could ever run.
//
// Zero declared-but-unimplemented is the invariant. Run: node scripts/audit-role-rules.mjs

import { buildRouter, ROLE_RULES, ruleMatches } from '../server.js';

const router = buildRouter();

// A declared rule is satisfied if some registered route is covered by it.
//
// Coverage uses the router's own matcher. This used to be an independent
// `r.pattern.startsWith(prefix)`, which was character-for-character the same blind
// spot the matcher itself had: a rule naming a param never matched a route naming a
// param, so ['POST','/api/scripts/:id/run'] reported as declared-but-unimplemented
// unless some unrelated prefix happened to cover it. Duplicating the decision in a
// second place that nothing checks is how the two copies drifted in the first place.
function isCovered(method, prefix) {
  return router.routes.some((r) => r.method === method && ruleMatches(prefix, r.pattern));
}

const missing = ROLE_RULES.filter(([m, prefix]) => !isCovered(m, prefix));

// The inverse, for completeness: rules whose authority is reduced on SOME sub-paths because
// a MORE SPECIFIC rule for the same method wins there. Most-specific-prefix-wins means a broad
// ['GET','/api'] defers for any path another GET rule covers -- expected for the /api default,
// so only report rules narrower than the /api fallback.
//
// Reported as "partly overridden", not "shadowed": ['POST','/api/scripts'] still governs the
// exact path /api/scripts and only defers on /api/scripts/:id/run. Nothing here is unreachable.
const narrowed = ROLE_RULES.filter(([m, prefix]) => {
  if (!prefix.startsWith('/api/')) return false;
  return ROLE_RULES.some(([m2, p2]) => m2 === m && p2.length > prefix.length && p2.startsWith(prefix));
});

console.log(`ROLE_RULES entries: ${ROLE_RULES.length}`);
console.log(`registered routes:   ${router.routes.length}`);

if (missing.length) {
  console.error(`\nFAIL: ${missing.length} declared rule(s) with no matching route:`);
  for (const [m, prefix, role] of missing) console.error(`  ${m} ${prefix} -> ${role}`);
  process.exit(1);
}
console.log('declared-but-unimplemented: 0');

// Overriding is reported, not failed: a narrower rule winning on its own sub-path is how
// most-specific-prefix-wins expresses "operators may author, admins may execute". Failing here
// would fail the design, not catch a bug.
const broadDefault = ROLE_RULES.filter(([m, p]) => m === 'GET' && p === '/api');
const overridden = narrowed.filter(([, p]) => !broadDefault.some(([, bp]) => bp === p));
if (overridden.length) {
  console.log(`\nnote: ${overridden.length} rule(s) overridden on sub-paths by a more specific rule:`);
  for (const [m, prefix, role] of overridden) console.log(`  ${m} ${prefix} -> ${role}`);
}

console.log('\nOK: every declared rule has a matching route.');