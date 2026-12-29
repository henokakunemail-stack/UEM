// Mutation check for the two error-handling tests in tests/api.test.js.
//
// A test that cannot fail is worse than no test, and the previous mutation attempt in this
// repo was a PowerShell -replace that silently matched nothing and reported 69/69 while
// testing nothing. This asserts the mutation APPLIED before trusting the result, and exits
// non-zero if it did not.
//
// Usage: node scripts/mutate-error-mask.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const SERVER = 'server.js';
const POLICIES = 'src/routes/policies.js';

const CASES = [
  {
    file: SERVER,
    name: 'id guard removed',
    from: "if (hit.params.id !== undefined && !/^\\d+$/.test(hit.params.id)) {",
    to: "if (false) {",
    expect: 'a non-numeric :id is refused as 400',
  },
  {
    file: SERVER,
    name: '5xx masking removed',
    from: "const clientMessage = status >= 500 && !(e && e.status) ? 'internal error' : (e?.message || 'internal error');",
    to: "const clientMessage = (e?.message || 'internal error');",
    expect: 'an unexpected server error answers "internal error"',
  },
  {
    // The original bug, restored exactly: percent divided an evaluation count by a machine
    // count. If the new test is real, putting the old arithmetic back must fail it.
    file: POLICIES,
    name: 'compliance percent reverted to the evaluation/machine mix',
    from: "percent: machineTotal === 0 ? 0 : Math.round((compliantMachines / machineTotal) * 1000) / 10,\n      evaluations:",
    to: "percent: totalEvaluations === 0 ? 0 : Math.round((compliantEvaluations / totalEvaluations) * 1000) / 10,\n      evaluations:",
    expect: 'the compliance report keeps machines and evaluations in separate units',
  },
];

const originals = new Map();
let failed = false;

for (const c of CASES) {
  const file = c.file || SERVER;
  if (!originals.has(file)) originals.set(file, readFileSync(file, 'utf8'));
  const original = originals.get(file);
  writeFileSync(file, original);
  if (!original.includes(c.from)) {
    console.error(`FAIL  ${c.name}: the pattern to mutate is not in ${file}.`);
    console.error(`      looked for: ${c.from}`);
    console.error('      The source moved. This check has to be updated, not skipped.');
    failed = true;
    continue;
  }
  writeFileSync(file, original.replace(c.from, c.to));

  let out = '';
  let code = 0;
  try {
    out = execFileSync('node',
      ['--import', './tests/setup.mjs', '--test', 'tests/api.test.js'],
      { encoding: 'utf8', env: { ...process.env, ADMIN_PASSWORD: process.env.ADMIN_PASSWORD } });
  } catch (e) {
    code = e.status ?? 1;
    out = `${e.stdout || ''}${e.stderr || ''}`;
  }

  // The suite must now FAIL, and it must fail on the named test -- not somewhere else.
  const named = out.includes(`✖ ${c.expect}`);
  const passing = /# pass (\d+)/.exec(out)?.[1] ?? /pass (\d+)/.exec(out)?.[1];
  const ok = code !== 0 && named;

  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${c.name}: suite exit ${code}, `
    + `fails on "${c.expect}": ${named ? 'yes' : 'NO'} (pass count ${passing ?? '?'})`);
  if (!ok) {
    failed = true;
    console.log(out.split('\n').filter((l) => l.includes('✖') || l.includes('AssertionError')).slice(0, 8).join('\n'));
  }
}

for (const [file, src] of originals) writeFileSync(file, src);
console.log(failed ? '\nMUTATION CHECK FAILED' : '\nMUTATION CHECK PASSED: every test fails without its fix.');
process.exit(failed ? 1 : 0);
