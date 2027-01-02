// tools/oracle-ran.mjs is the CI gate that proves the app-gated oracle suites
// actually RAN. These tests pin its TAP evaluation (pass, skip, fail, crash,
// unparseable summary) and that the default set includes every app-gated suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_FILES, evaluateOracleRun } from '../oracle-ran.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function tap(counts = {}) {
  const values = { tests: 1, pass: 1, fail: 0, skipped: 0, cancelled: 0, todo: 0, ...counts };
  return [
    'TAP version 13',
    'ok 1 - sample oracle test',
    `# tests ${values.tests}`,
    '# suites 0',
    `# pass ${values.pass}`,
    `# fail ${values.fail}`,
    `# cancelled ${values.cancelled}`,
    `# skipped ${values.skipped}`,
    `# todo ${values.todo}`,
    '',
  ].join('\n');
}

test('oracle-ran: a clean TAP run passes and reports its counts', () => {
  const result = evaluateOracleRun({ status: 0 }, tap({ tests: 3, pass: 3 }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.counts.tests, 3);
  assert.equal(result.counts.pass, 3);
  assert.match(result.tail, /ok 1 - sample oracle test/);
});

test('oracle-ran: any skipped, failed, cancelled or todo test fails the gate', () => {
  const skipped = evaluateOracleRun({ status: 0 }, tap({ tests: 4, pass: 3, skipped: 1 }));
  assert.equal(skipped.ok, false);
  assert.match(skipped.problems.join('; '), /1 test\(s\) skipped/);

  const failed = evaluateOracleRun({ status: 1 }, tap({ tests: 4, pass: 3, fail: 1 }));
  assert.equal(failed.ok, false);
  assert.match(failed.problems.join('; '), /1 test\(s\) failed/);

  const cancelled = evaluateOracleRun({ status: 0 }, tap({ tests: 4, pass: 3, cancelled: 1 }));
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.problems.join('; '), /1 test\(s\) cancelled/);

  const todo = evaluateOracleRun({ status: 0 }, tap({ tests: 4, pass: 3, todo: 1 }));
  assert.equal(todo.ok, false);
  assert.match(todo.problems.join('; '), /1 test\(s\) marked todo/);
});

test('oracle-ran: an unparseable summary, empty run or spawn error fails', () => {
  const unparseable = evaluateOracleRun({ status: 0 }, 'ℹ tests 1\nℹ pass 1\n');
  assert.equal(unparseable.ok, false);
  assert.equal(unparseable.counts.tests, null);
  assert.match(unparseable.problems.join('; '), /TAP summary could not be parsed/);

  const zero = evaluateOracleRun({ status: 0 }, tap({ tests: 0, pass: 0 }));
  assert.equal(zero.ok, false);
  assert.match(zero.problems.join('; '), /no test was collected/);
  assert.match(zero.problems.join('; '), /no test passed/);

  const error = evaluateOracleRun({ status: null, error: new Error('spawn ENOENT') }, tap());
  assert.equal(error.ok, false);
  assert.match(error.problems.join('; '), /could not run node --test: spawn ENOENT/);

  // A non-zero exit with a clean-looking summary (e.g. a crash after tests)
  // must still fail.
  const crashed = evaluateOracleRun({ status: 2 }, tap());
  assert.equal(crashed.ok, false);
  assert.match(crashed.problems.join('; '), /node --test exited 2/);
});

test('oracle-ran: the default set covers the app-gated suites and every file exists', () => {
  const defaults = DEFAULT_FILES.map((file) => file.replace(/\\/g, '/'));
  for (const file of [
    'compiler/tests/formrequest-dump.test.mjs',
    'tools/tests/route-meta-boot.test.mjs',
    'tools/tests/routes-oracle-parity.test.mjs',
    'tools/tests/event-dump.test.mjs',
    'tools/tests/build-domain-routes.test.mjs',
    'tools/tests/packages-wiring.test.mjs',
    'tools/tests/vendor-dir.test.mjs',
    'kernel/tests/http.test.mjs',
    'kernel/tests/login-flow.test.mjs',
  ]) {
    assert.ok(defaults.includes(file), `${file} must be in the app-oracle default set`);
  }
  assert.equal(new Set(DEFAULT_FILES).size, DEFAULT_FILES.length, 'default set has no duplicates');
  for (const file of DEFAULT_FILES) {
    assert.ok(existsSync(path.join(repoRoot, file)), `${file} must exist`);
  }
});
