#!/usr/bin/env node
// tools/oracle-ran.mjs — CI guard: the PHP oracle parity has to RUN.
//
// `node --test kernel/tests/auth.test.mjs` without a Laravel app prints
// `# skipped 4` and exits 0: green CI that proved nothing. The `parity-oracle`
// job re-checked the run with `grep '# skipped 0'` on the TAP text, which has
// two holes:
//
//   * the grep decides the step's exit status, so a FAILING oracle run (which
//     still prints `# skipped 0`) sailed through the step that was meant to
//     guard it;
//   * the grep is coupled to the TAP wording of one Node version — a reporter
//     change makes the guard fail, or pass, for the wrong reason.
//
// This gate runs the oracle files itself and fails unless the run genuinely
// executed them: `node --test` exits 0, at least one test ran, and every
// counter the summary reports is zero (fail, skipped, cancelled, todo). A
// summary it cannot parse is a failure too — never a silent pass.
//
// Usage: node tools/oracle-ran.mjs [test file ...]
//   (default: the oracle parity set the CI job runs)
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { oracleAppRoot } from '../kernel/tests/oracle-app.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_FILES = ['auth', 'cache', 'csrf', 'session', 'ratelimit'].map((name) =>
  path.join('kernel', 'tests', `${name}.test.mjs`),
);
// The vendor-dir resolver (#647) is an app-dependent oracle too: without an app
// it self-skips, so a plain `node --test` is green while proving nothing. The
// parity job has an app with `vendor/` (the framework's lang files), so the
// gate runs it for real - and its own skipped!==0 check keeps it from silently
// dropping out again (it shipped wired nowhere).
DEFAULT_FILES.push(path.join('tools', 'tests', 'vendor-dir.test.mjs'));
// The build-time config fold is an oracle test too, and its PHP half is the
// whole point: `tools/tests/config-eval.test.mjs` folds `config/*.php` and
// compares with PHP 8.3 (189 expressions + a whole config directory, byte for
// byte). Without PHP it SKIPS — the `test` job has none, this one does — so a
// plain `node --test` in the wrong job is green while proving nothing, exactly
// what this gate exists to catch.
DEFAULT_FILES.push(path.join('tools', 'tests', 'config-eval.test.mjs'));
// Same shape, different seam: `tools/tests/redirect-coverage.test.mjs` builds a
// redirect-ONLY app (a temp copy of this job's app, `routes/web.php` replaced)
// and asserts the strict build clears its own redirect findings. It self-skips
// without an app, and the case it pins only becomes reachable when the route
// set carries no compiled controller - which is exactly what the app-less
// `test` job cannot show. The gate's `skipped !== 0` check keeps it honest.
DEFAULT_FILES.push(path.join('tools', 'tests', 'redirect-coverage.test.mjs'));
// The package-port fleet's WIRING is app-dependent too. Every port's unit test
// imports the module and calls it with a ctx it builds itself, which cannot
// catch a port that reads `ctx.request.url`/`ctx.request.method`/`ctx.body` as
// PROPERTIES — the ctx `kernel/router.mjs` actually hands a route port carries
// METHOD accessors, so such a port answers `undefined` and silently uses its own
// default. `tools/tests/packages-wiring.test.mjs` builds a real app, wires a
// representative subset and drives the emitted ports on that ctx; without an app
// it skips, so the gate runs it for real here.
DEFAULT_FILES.push(path.join('tools', 'tests', 'packages-wiring.test.mjs'));
// The runtime APP_KEY build is app-dependent too: it needs a real Laravel app
// to emit a config tree, a Worker, and an artifact set for the secret scan. It
// skips without one, so the parity job must run it for real.
DEFAULT_FILES.push(path.join('tools', 'tests', 'runtime-app-key.test.mjs'));

// Domain-aware route tables are only reachable in a REAL build: the PHP route
// scan + booted route metadata + controller emission + dispatch of the emitted
// modules. `build-domain-routes.test.mjs` builds a temp copy of this job's app
// with same-URI hostless/admin/tenant routes and self-skips without an app, so
// the parity job must run it for real.
DEFAULT_FILES.push(path.join('tools', 'tests', 'build-domain-routes.test.mjs'));

// Two more kernel suites compare against the app's PHP before they answer.
// Both self-skip without LW_LARAVEL_APP, so the regular `test` job cannot
// prove them; the parity job has the app, and this gate's skipped!==0 check
// keeps them from silently dropping out. Verified with the local app:
//   LW_LARAVEL_APP=<app> node --test kernel/tests/http.test.mjs kernel/tests/validator.test.mjs
//   -> tests 138, pass 138, fail 0, skipped 0.
DEFAULT_FILES.push(path.join('kernel', 'tests', 'http.test.mjs'));
DEFAULT_FILES.push(path.join('kernel', 'tests', 'validator.test.mjs'));

// The event-dump port is compared byte for byte with tools/event-dump.php.
// Its container-binding fixtures need two app classes; the parity job creates
// them (ci.yml) and Laravel 13.11 ships the `register(): void` provider the
// probe edits. Without either prerequisite the test SKIPs, so the gate runs it
// for real. Verified with the local app: standalone 3/3, full gate 216/216,
// 0 skipped.
DEFAULT_FILES.push(path.join('tools', 'tests', 'event-dump.test.mjs'));

// The dump's inherited-rules check needs PHP but no Laravel app. PHP is on
// every CI runner (including `test`); keep it in this oracle gate so the
// skipped!==0 assertion catches any accidental app/platform skip.
DEFAULT_FILES.push(path.join('tools', 'tests', 'formrequest-inherited.test.mjs'));
// The Breeze-shaped login flow provisions its own app from the one this job
// supplies (a stock skeleton has no /login), so it runs here for real instead of
// skipping. It needs PHP + `vendor/`, both of which this job has.
DEFAULT_FILES.push(path.join('kernel', 'tests', 'login-flow.test.mjs'));

// The remaining app-gated suites self-skip without a Laravel app; a plain
// `node --test` in CI is green while proving nothing. They all run against the
// parity job's app and are kept here so the skipped!==0 check guards them:
// FormRequest dump (compiler), route-meta boot (Route::bind / Route::view), and
// the route-dump scan compared against route:list.
DEFAULT_FILES.push(path.join('compiler', 'tests', 'formrequest-dump.test.mjs'));
DEFAULT_FILES.push(path.join('tools', 'tests', 'route-meta-boot.test.mjs'));
DEFAULT_FILES.push(path.join('tools', 'tests', 'routes-oracle-parity.test.mjs'));

// `kernel/tests/worker-entry.test.mjs` is app-gated too, but it needs a BUILT app
// (`dist/src/worker.mjs`), which the parity-app does not have; the e2e job runs
// it explicitly through this same gate after the build.

/**
 * Decide whether a `node --test --test-reporter=tap` run proved the oracle
 * suite. Pure so the runner logic is unit-testable without an app or PHP.
 * Returns `{ ok, counts, problems, tail }`.
 */
export function evaluateOracleRun(run, out) {
  const text = String(out || '');
  const counter = (label) => {
    const m = text.match(new RegExp(`^# ${label} (\\d+)$`, 'm'));
    return m ? Number(m[1]) : null;
  };
  const counts = {
    tests: counter('tests'),
    pass: counter('pass'),
    fail: counter('fail'),
    skipped: counter('skipped'),
    cancelled: counter('cancelled'),
    todo: counter('todo'),
  };
  const problems = [];
  if (run && run.error) problems.push(`could not run node --test: ${run.error.message}`);
  if (Object.values(counts).includes(null)) {
    problems.push('the TAP summary could not be parsed (did the reporter change?)');
  } else {
    if (counts.tests === 0) problems.push('no test was collected');
    if (counts.pass === 0) problems.push('no test passed');
    if (counts.fail !== 0) problems.push(`${counts.fail} test(s) failed`);
    if (counts.skipped !== 0) problems.push(`${counts.skipped} test(s) skipped — the oracle parity did not run`);
    if (counts.cancelled !== 0) problems.push(`${counts.cancelled} test(s) cancelled`);
    if (counts.todo !== 0) problems.push(`${counts.todo} test(s) marked todo`);
  }
  if (run && run.status !== 0 && problems.length === 0) {
    problems.push(`node --test exited ${run.status === null ? 'on a signal' : run.status}`);
  }
  const tail = text.split('\n').slice(-25).join('\n');
  return { ok: problems.length === 0, counts, problems, tail };
}

function main() {
  const files = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_FILES;
  const app = oracleAppRoot();
  if (!app) {
    process.stderr.write(
      'oracle-ran: no Laravel app — set LW_LARAVEL_APP to an app with vendor/ installed ' +
        '(or create the conventional parity-app/ directory).\n',
    );
    process.exit(1);
  }

  process.stdout.write(`oracle-ran: app ${app}\noracle-ran: node --test ${files.join(' ')}\n`);
  // The TAP reporter is EXPLICIT: on a non-TTY stdout (a piped CI step, a
  // `spawnSync` capture like this one) Node's default reporter changed to the
  // `ℹ tests N` spec format, while this gate's parser reads `# tests N`. Node 22
  // and Node 26 therefore answered different text for the same passing run, and
  // a green suite read as "the TAP summary could not be parsed" (exit 1). The
  // `tap` reporter is the stable contract; ask for it instead of inferring it
  // from the child's environment.
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: repoRoot, encoding: 'utf8' });
  const out = `${run.stdout || ''}${run.stderr || ''}`;
  const result = evaluateOracleRun(run, out);
  if (!result.ok) {
    process.stdout.write(`${out}\n`);
    process.stderr.write(`oracle-ran FAILED: ${result.problems.join('; ')}\n`);
    process.exit(1);
  }
  process.stdout.write(`${result.tail}\noracle-ran OK: ${result.counts.tests} tests ran, 0 skipped, 0 failed\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
