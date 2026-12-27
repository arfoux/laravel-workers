#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const appDir = process.cwd();
const cmd = process.argv[2] ?? 'help';
const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;

// The mark, in the terminal (docs/BRAND.md): Laravel red on the stem, Workers
// orange on the arrow. Colour only for a human — a pipe, `NO_COLOR`, or a dumb
// terminal gets the plain one-line version, so `--version` stays
// machine-readable and byte-stable for scripts. `FORCE_COLOR` overrides either
// way (0/empty = never, anything else = always).
const MARK_RED = [255, 45, 32];
const MARK_ORANGE = [243, 128, 32];
const colourise = (() => {
  const forced = process.env.FORCE_COLOR;
  if (forced !== undefined && forced !== '') return forced !== '0';
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  return Boolean(process.stdout.isTTY) && process.env.TERM !== 'dumb';
})();
const paint = (rgb, text) => (colourise ? `\x1b[38;2;${rgb.join(';')}m${text}\x1b[39m` : text);
const stem = (n = 3) => paint(MARK_RED, '█'.repeat(n));
// The L, three rows, arrowhead orange — the same shape as docs/logo.svg.
const MARK_ROWS = () => [stem() + ' ', stem() + ' ', stem() + paint(MARK_ORANGE, '▶')];
// One line of text beside the mark's top row; the rest of the column is blank.
const markBanner = (rows) =>
  MARK_ROWS()
    .map((row, i) => (rows[i] ? row + '  ' + rows[i] : row))
    .join('\n');

// The Laravel app root is not always the cwd. `npx laravel-workers …` may run
// from a subdirectory, and an npm install puts this package at
// <app>/node_modules/laravel-workers — so the cwd is <app> but the package's
// parent is node_modules, never the app. Walk up from both the cwd and the
// package directory until an `artisan` file turns up.
function findAppRoot(start) {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, 'artisan'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null; // filesystem root
    dir = parent;
  }
}

const appRoot = findAppRoot(appDir) ?? findAppRoot(pkgDir) ?? appDir;

const run = (command, args, options = {}) => {
  const { cwd = pkgDir, ...rest } = options;
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', ...rest });
  if (res.error) {
    console.error(res.error.message);
    process.exit(1);
  }
  if (res.status !== 0) process.exit(res.status ?? 1);
};

// Resolve a bundled tool under the package, refuse loudly if the install is
// incomplete, then exec it with the app root as cwd. The tool's relative path
// is written ONCE (here) — the refusal message derives from it, so a rename
// cannot drift the path and the message apart.
const runTool = (rel, args, { inPackage = false } = {}) => {
  const toolPath = join(pkgDir, rel);
  if (!existsSync(toolPath)) {
    console.error(`laravel-workers ${cmd}: ${rel} not found${inPackage ? ' in package' : ''} — reinstall laravel-workers.`);
    process.exit(1);
  }
  run(process.execPath, [toolPath, ...args], { cwd: appRoot });
};

const HELP = `laravel-workers — compile a Laravel app to a JS bundle for Cloudflare Workers

Usage: npx laravel-workers <command> [options]

Commands:
  build [--scaffold] [--no-cache]               compile the app to dist/ (no cloud; strict)
      --inline-app-key       embed APP_KEY in the bundle (default: Worker secret)
      --runtime-app-key      accepted for compatibility; runtime APP_KEY is the default
  deploy [options]                              build, then (optionally) provision D1 and deploy
      --mode <1|2|3>         1=build only · 2=+D1 · 3=+D1+deploy (prompted when a TTY)
      --deploy               shorthand for --mode 3
      --db                   shorthand for --mode 2
      --name <worker>        worker name (modes 2/3)
      --d1-auto              auto create/reuse <worker>-db
      --d1-id <uuid>         use an existing D1 by id
      --inline-app-key       build with APP_KEY embedded (default: Worker secret)
      --runtime-app-key      accepted for compatibility; runtime APP_KEY is the default
      --skip-schema          don't apply dist/schema.sql
      --schema=apply         apply the schema even when the D1 has tables
      --plan [--check]       preview; no writes (--check adds read-only D1 checks)
      --allow-account-change  allow a different Cloudflare account than recorded
      --yes / -y             skip prompts (CI); drift/unconfirmed account change fails
  init                        scaffold registry.json + wrangler.jsonc (idempotent)
  status                     show the recorded deploy state (lw-state.json)
  doctor [--cloud] [--strict]  preflight checks (PHP, vendor, wrangler, deploy state)
      --cloud               also verify wrangler login and the recorded account
      --strict              missing app root/PHP/vendor/wrangler becomes FAIL (2);
                            plain doctor reports them as WARNs and exits 0
  shadow [--app <root>] [--scenarios <file>] [--build] [--json]
                             proof harness: real PHP app vs the compiled worker
      --app <root>           Laravel app root (or LW_SHADOW_APP)
      --scenarios <file>     scenario file (default shadow/scenarios/<app>.mjs)
      --build                run build.mjs --strict in the app first
      --json                 machine-readable report on stderr
      coverage               byte-identical STEP coverage floor: 100% by default
                             (LW_SHADOW_MIN_COVERAGE=0..1 overrides; steps, not code lines)
  verify                     VERIFY-S0 — does this app boot under the build?
      --pin-sha              pin the current compiled hash as the sha baseline
                             (only for a known-good S0 dump; writes one file)
  vendor:ensure              provision a composer-free vendor tree (CI prewarm)
  php:ensure                 resolve or provision the PHP interpreter (CI prewarm)

  --version                  print version and exit
  --help | -h                show this help

Developer tasks (test/bench/docs) run via the package.json scripts:
  npm test · npm run bench · npm run check:docs · npm run test:corpus
`;

if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  if (colourise) {
    // The mark sits beside the first line of the existing help text; the copy
    // itself is generated in exactly one place (HELP), never duplicated.
    const [first, ...rest] = HELP.split('\n');
    process.stdout.write('\n' + markBanner([first]) + '\n' + rest.join('\n'));
  } else {
    process.stdout.write(HELP);
  }
  process.exit(0);
}
if (cmd === '--version' || cmd === '-v') {
  if (colourise) {
    process.stdout.write('\n' + markBanner([`laravel-workers ${version}`, 'Laravel → Cloudflare Workers']) + '\n');
  }
  process.stdout.write('laravel-workers ' + version + '\n');
  process.exit(0);
}


if (cmd === 'test' || cmd === 'test:db' || cmd === 'test:sqlite' || cmd === 'test:hash' || cmd === 'test:validator' || cmd === 'test:services' || cmd === 'test:budget' || cmd === 'test:corpus' || cmd === 'test:shadow' || cmd === 'test:pack' || cmd === 'test:str' || cmd === 'bench' || cmd === 'check:docs') {
  console.error(`laravel-workers: developer tasks run via the package.json scripts (npm test / npm run bench / npm run check:docs / npm run test:corpus), not through the CLI. Run from the laravel-workers checkout.`);
  process.exit(2);
} else if (cmd === 'init') {
  runTool('tools/init.mjs', [], { inPackage: true });
} else if (cmd === 'build') {
  const buildPath = join(pkgDir, 'build.mjs');
  if (!existsSync(buildPath)) {
    console.error('laravel-workers build: build.mjs not found in package — reinstall laravel-workers. Run from your Laravel app root via npx laravel-workers build.');
    process.exit(1);
  }
  if (!existsSync(join(appRoot, 'artisan'))) {
    console.error('laravel-workers build: artisan not found — run from your Laravel app root via npx laravel-workers build (a directory containing artisan is required).');
    process.exit(1);
  }
  run(process.execPath, [buildPath, '--strict', ...process.argv.slice(3)], { cwd: appRoot });
} else if (cmd === 'shadow') {
  // The shadow harness: the real app (PHP oracle) vs the compiled worker.
  const shadowPath = join(pkgDir, 'shadow', 'run.mjs');
  if (!existsSync(shadowPath)) {
    console.error('laravel-workers shadow: shadow/run.mjs not found in package - reinstall laravel-workers.');
    process.exit(1);
  }
  const args = process.argv.slice(3);
  if (!args.includes('--app') && !process.env.LW_SHADOW_APP) {
    console.error('laravel-workers shadow: --app <laravel-app-root> is required (or set LW_SHADOW_APP).');
    process.exit(2);
  }
  run(process.execPath, [shadowPath, ...args], { cwd: appDir });
} else if (cmd === 'vendor:ensure') {
  // Build a (or reuse the cached) vendor tree the build needs to boot the app.
  // Content-addressed by composer.lock, so a second project with the same lock
  // costs nothing and a fresh clone never runs a full `composer install`.
  runTool('tools/vendor-lite.mjs', process.argv.slice(3), { inPackage: true });
} else if (cmd === 'php:ensure') {
  // Resolve (or provision) the interpreter that can boot THIS app. The build
  // does this automatically; the explicit command exists for CI prewarming and
  // for operators who want the download to happen outside a build.
  const { resolvePhp } = await import(pathToFileURL(join(pkgDir, 'tools', 'php-runtime.mjs')).href);
  const { provisionPhp } = await import(pathToFileURL(join(pkgDir, 'tools', 'php-provision.mjs')).href);
  let requirement = null;
  try {
    requirement = JSON.parse(readFileSync(join(appRoot, 'composer.json'), 'utf8')).require?.php || null;
  } catch {
    requirement = null;
  }
  try {
    const r = resolvePhp({ requirement });
    console.log(`PHP ${r.version} (${r.bin})${requirement ? ` — satisfies ${requirement}` : ''}`);
  } catch (e) {
    if (!requirement) {
      console.error(e.message);
      process.exit(1);
    }
    console.log(e.message.split('\n')[0]);
    console.log(`provisioning PHP ${requirement}...`);
    try {
      const p = await provisionPhp(requirement);
      console.log(`PHP ${p.version} at ${p.bin}${p.cached ? ' (cached)' : ' (downloaded, sha256 verified)'}`);
      console.log(`  -> use it: PHP_BIN="${p.bin}" npx laravel-workers build --strict`);
    } catch (e2) {
      console.error(e2.message);
      process.exit(1);
    }
  }
} else if (cmd === 'verify') {
  const verifyPath = join(pkgDir, 'tools', 'verify-s0.php');
  if (!existsSync(verifyPath)) {
    console.error('laravel-workers verify: tools/verify-s0.php not found in package.');
    process.exit(1);
  }
  const verifyArgs = process.argv.slice(3);
  const jsonMode = verifyArgs.includes('--json');
  const vendorDir = process.env.LW_VENDOR_DIR;
  const vendorCandidates = vendorDir
    ? [join(vendorDir, 'autoload.php'), join(vendorDir, 'vendor', 'autoload.php')]
    : [join(appRoot, 'vendor', 'autoload.php'), join(dirname(pkgDir), 'vendor', 'autoload.php')];
  if (!vendorCandidates.some((p) => existsSync(p))) {
    const reason = vendorDir
      ? `LW_VENDOR_DIR="${vendorDir}" has no autoload.php`
      : 'no Laravel vendor/ found — run from your Laravel app root via npx laravel-workers verify';
    const message = `VERIFY-S0: SKIP (${reason})`;
    if (jsonMode) console.log(JSON.stringify({ status: 'SKIP', checks: 0, reason }));
    else console.log(message);
    process.exit(0);
  }
  // Boot with the same resolver build and doctor use: `php` alone misses machines
  // whose only interpreter is `php8.3` (Laragon/Herd/Homebrew/asdf/...).
  let phpRequirement = null;
  try {
    phpRequirement = JSON.parse(readFileSync(join(appRoot, 'composer.json'), 'utf8')).require?.php || null;
  } catch {
    phpRequirement = null; // no/unreadable composer.json: no constraint to enforce
  }
  const { resolvePhp } = await import(pathToFileURL(join(pkgDir, 'tools', 'php-runtime.mjs')).href);
  let phpBin;
  try {
    phpBin = resolvePhp({ requirement: phpRequirement }).bin;
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  run(phpBin, [verifyPath, ...verifyArgs], { cwd: appRoot, env: { ...process.env, LW_APP_ROOT: appRoot } });
} else if (cmd === 'deploy') {
  runTool('tools/deploy.mjs', process.argv.slice(3));
} else if (cmd === 'status') {
  runTool('tools/status.mjs', []);
} else if (cmd === 'doctor') {
  runTool('tools/doctor.mjs', process.argv.slice(3));
} else {
  console.error(`laravel-workers: unknown command "${cmd}". Try: build | deploy | init | status | doctor | shadow | verify | vendor:ensure | php:ensure | help`);
  process.exit(1);
}
