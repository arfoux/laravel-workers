#!/usr/bin/env node
// build.mjs — Build pipeline (Laravel → Workers artifact)
//
// "Booting" happens HERE (build time): the real Laravel app renders pages and
// exports its route table. The artifact shipped to Cloudflare is request-time
// static: prerendered HTML + small JS ports. Nothing boots at request time.
//
// Route tiers (see README):
//   ports    — live JS handlers (registry.json → "ports"), highest priority
//   static   — manual page map (registry.json → "static")
//   snapshot — automatic: clean GET routes rendered at build time land on the edge
//   ignore   — consciously skipped (registry.json → "ignore")
//
// Usage: node build.mjs [--strict] [--scaffold]

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { buildRoutesJson } from './tools/routes-json.mjs';
import { workerNames } from './tools/app-name.mjs';
import { GENERATED_BANNER, COMPILED_BANNER } from './tools/generated.mjs';
import { mergePorts, serializeRegistry } from './tools/registry-json.mjs';
import {
  STUB_MARKER,
  assertSafePortSlug,
  portImportSpecifier,
  assertContainedPortPath,
  buildStubSource,
  findStubPorts,
  guardPortEntries,
  evaluateGuardConfig,
  defaultAuthUserModel,
  guardProblemMessage,
  guardPortsModuleSource,
} from './tools/ports.mjs';
import { applyMiddlewarePorts } from './tools/middleware-ports.mjs';
import { normalizeRouteMiddleware, explicitBindingConflicts } from './tools/route-meta.mjs';
import { BLOB_DDL, BLOB_TABLE } from './kernel/storage.mjs';
import { validateTable, routeKey as runtimeRouteKey } from './kernel/router.mjs';
import { ADVISORY, BLOCK, DECLARED, isBuildEnvDbFailure, renderReadiness, sweepAppSources } from './tools/readiness.mjs';
import { utcTriggersFor } from './tools/schedule-utc.mjs';
import { snake } from './kernel/str.mjs';
import { deserializeOrdered, configModuleSource, redactConfigSecret } from './tools/order-json.mjs';
import { parseJsonc } from './tools/jsonc.mjs';
import { compilePolicies } from './compiler/src/policy.mjs';
import { compileClasses, compileOneMethod } from './compiler/src/classes.mjs';
import { reachableClasses, reachedMailables } from './compiler/src/mail-reach.mjs';
import { viewFileName } from './compiler/src/view-name.mjs';
import { slugifyRoute } from './tools/route-slug.mjs';
import { buildRouteMap } from './tools/route-map.mjs';
import { hasBlockingControllerSkips, controllerSkipFinding, controllerStubEntries, dedupeControllerSkips } from './tools/controller-coverage.mjs';
import { jsoncValue, stripTomlComments, wranglerCronTriggers } from './tools/wrangler-crons.mjs';
import { snapshotFiles, assertNoSnapshotCollisions, assertSafeStaticName, assertContainedSnapshotPath } from './tools/snapshot-paths.mjs';
import { copyPublicAssets, assertSafePublicTree, ensureWorkerFirstAssetsConfig } from './tools/snapshot-assets.mjs';
import { validateStaticSnapshots } from './tools/snapshot-dynamic.mjs';
import { readWranglerQueues, scheduleAcknowledgement, schedulePolicyFindings } from './tools/snapshot-schedule.mjs';
import { sourceIdentity } from './tools/git-sha.mjs';
import { notTriggerableFindings, shiftedTriggerFindings } from './tools/schedule-gaps.mjs';
import { ensureVendorLite } from './tools/vendor-lite.mjs';
import { readInstalledPackages } from './compiler/package-bindings.mjs';
import { ORACLE_PHP, resolvePhp } from './tools/php-runtime.mjs';
import { compileView } from './compiler/blade.mjs';
import { normalizeViewDumpFiles } from './compiler/src/livewire-markers.mjs';
import { transpile } from './compiler/src/transpiler.mjs';
import {
  precomputeDirective,
  resolveFixturePath,
  assertResponseShape,
  readFixture,
  assertFixtureFresh,
} from './compiler/src/precompute.mjs';
import { phpJsonEncode } from './kernel/php-json.mjs';
import { provisionPhp } from './tools/php-provision.mjs';
import { computeBuildCacheKey, listBuildArtifacts, hashBuildArtifacts, verifyBuildArtifacts } from './tools/build-cache.mjs';
import { scanConfigReads, configGateMissing } from './tools/config-gate.mjs';
import { syncScratchPhpCache } from './tools/scratch-php-cache.mjs';
import { envString, readAppEnv } from './tools/env-file.mjs';
import { SKIP_REASONS, RUNTIME_REASONS, needsPortFix } from './tools/route-gaps.mjs';
import { commitDist, discardStaging } from './compiler/src/dist-swap.mjs';
import { mutatingMigrations, renderSchemaSql } from './tools/schema-sql.mjs';
import {
  cpSync,
  existsSync,
  lstatSync,
  statSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { relativizeContextJson, relativizeSnapshotUrls } from './tools/snapshot-urls.mjs';

// The spellings an emitted artifact can carry for the runtime APP_KEY: the
// Laravel form, the raw 32 bytes, JSON-escaped slashes, and the common
// URL-encoded forms. Redaction and the artifact scan use the same list.
function appKeySpellings(key) {
  const raw = String(key).replace(/^base64:/, '');
  return [...new Set([String(key), raw, raw.replaceAll('/', '\\/'), encodeURIComponent(key), encodeURIComponent(raw)])];
}

const pkgDir = dirname(fileURLToPath(import.meta.url));
let appDir;
if (existsSync(join(process.cwd(), 'artisan')) && existsSync(join(process.cwd(), 'vendor'))) {
  appDir = process.cwd();
} else if (existsSync(join(dirname(pkgDir), 'artisan'))) {
  appDir = dirname(pkgDir);
} else {
  appDir = process.cwd();
}
const isNpmMode = appDir !== pkgDir && existsSync(join(appDir, 'artisan'));
// The build writes into a STAGING directory and swaps it into place only after
// every artifact landed (see the end of this file). A build that fails halfway
// used to leave a half-written `dist/` behind - an operator (or a watcher)
// could then deploy an artifact the build never finished, and the bundler's
// error named a missing file instead of the skipped route that caused it.
const distFinal = isNpmMode ? join(appDir, 'dist') : join(pkgDir, 'dist');
const dist = distFinal + '.building';
const cacheDir = isNpmMode ? join(appDir, '.cache', 'laravel-workers') : join(pkgDir, '.cache');
const strict = process.argv.includes('--strict');
const scaffold = process.argv.includes('--scaffold');
// APP_KEY is loaded from a Worker secret by default: the bundle must not carry
// the app's signing key. `--inline-app-key` is the explicit opt-out.
const runtimeAppKey = !process.argv.includes('--inline-app-key');
// A cache HIT is a no-op build: no PHP boots, no vendor provisioning, no
// APP_KEY write. The escape hatch must exist because the key is a model, not a
// proof: an operator can always force the full pipeline.
const noCache = process.argv.includes('--no-cache') || process.env.LW_NO_BUILD_CACHE === '1';
// The interpreter that boots the app. It is RESOLVED below, once composer.json
// has been read: the app's own `require.php` decides which installed PHP can
// parse it, and hard-coding `php` from PATH fails for every user whose default
// differs from the app's. `PHP` stays a module-level binding so every tool call
// below uses the same binary.
let PHP = 'php';
// The PHP preflight lives below, after `fail` is initialised (calling a
// `const` before its declaration throws ReferenceError, and a bare catch
// would swallow it — the preflight would be dead code on exactly the path it
// exists to handle).

// Where the app's PHP dependencies live. An app that runs locally has them in
// <app>/vendor; a fresh clone has none, and `vendor:ensure` (tools/vendor-lite.mjs)
// keeps a content-addressed copy instead. Either way the helpers and artisan
// read the same override, so nothing below has to know which it is.
let vendorDir = process.env.LW_VENDOR_DIR ? resolve(process.env.LW_VENDOR_DIR) : null;
// The check lives below, beside `fail`: calling `fail` before its declaration
// throws a TDZ ReferenceError on exactly the path it exists to handle.
// Child PHP processes inherit this: artisan needs it, and the tools/*.php helpers
// read it through tools/_root.php.
// `dbSandboxPath` (set below, before the first boot) points at the build-time
// SQLite sandbox when the app's own SQLite database is absent — so every child
// that boots the app (routes, prerender, config dump) can reach the schema
// without the operator having a populated database. It is never a cloud resource.
let dbSandboxPath = null;
// Every PHP child (prerender, compile-view, dumps) renders what the EDGE will
// serve, so it must run in the production environment, not the dev one the
// app's own .env carries on a developer machine (APP_ENV=local, APP_DEBUG=true).
// Measured on a real app: Laravel Boost's InjectBoost only runs outside
// production (BoostServiceProvider::shouldRun) and injected a
// `<script id="browser-logger-active">` into every prerendered snapshot - dev
// tooling shipped to the edge, and the snapshot byte-diverged from the live
// production render. A real environment variable always wins over .env in
// Laravel, so these two override the app's .env; an operator who exported
// APP_ENV/APP_DEBUG explicitly keeps their value.
// Only these variables reach a child that BOOTS PR app code (artisan, the
// config fold, prerender, the dumps). Spreading process.env handed that code
// CLOUDFLARE_API_TOKEN / GH_TOKEN / GITHUB_TOKEN and every other CI secret.
// The app-config names mirror tools/build-cache.mjs ENV_KEYS (the inputs that
// already change the artifact) plus what PHP/Node need to start; DB_PASSWORD
// and cloud tokens are deliberately absent. APP_KEY is the sole secret-shaped
// exception: tools/_root.php checks getenv('APP_KEY') before Laravel loads .env
// and otherwise mints a new key PER CHILD, so config dump and prerender would
// sign with different keys. The app can already read it from .env on disk.
const CHILD_ENV_KEYS = [
  // OS/runtime essentials — without these a child cannot spawn on Windows/CI.
  'PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'RUNNER_TEMP',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA',
  'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  // Node / non-secret CI markers an app config may branch on.
  'NODE_ENV', 'CI', 'GITHUB_ACTIONS', 'GITHUB_WORKSPACE', 'RUNNER_OS',
  // App settings that are build inputs (build-cache.mjs ENV_KEYS).
  'APP_ENV', 'APP_URL', 'APP_DEBUG', 'APP_KEY',
  'DB_CONNECTION', 'DB_DATABASE', 'DB_HOST', 'DB_PORT', 'DB_USERNAME',
  'CACHE_STORE', 'CACHE_DRIVER', 'SESSION_DRIVER', 'QUEUE_CONNECTION',
  'FILESYSTEM_DISK', 'MAIL_MAILER', 'LOG_CHANNEL',
  'LW_APP_ROOT', 'LW_VENDOR_DIR', 'LW_CONFIG', 'LW_PORTS_DIR',
];
let scratchPhpCacheChecked = false;
const childEnv = () => {
  // A `bootstrap/cache/packages.php` built against ANOTHER vendor tree (a
  // developer's `composer install`, which has require-dev) names providers
  // whose class the composer-free vendor-lite tree never ships — measured on a
  // real app: Class "Laravel\Boost\BoostServiceProvider" not found, and the
  // build refused to render. Keep the child's package/services caches inside
  // the build scratch dir so a stale file cannot poison the boot; an operator
  // who exported these keeps their value.
  const phpCacheDir = join(cacheDir, 'php');
  mkdirSync(phpCacheDir, { recursive: true });
  // Laravel only rebuilds these when they are missing, so the provider list a
  // child boots would otherwise be frozen at the first build in this scratch dir
  // (tools/scratch-php-cache.mjs has the measurement). An operator who exported
  // the cache paths keeps their own file, untouched.
  if (!scratchPhpCacheChecked) {
    scratchPhpCacheChecked = true;
    if (!process.env.APP_PACKAGES_CACHE && !process.env.APP_SERVICES_CACHE) {
      const scratch = syncScratchPhpCache({ appDir, vendorDir, phpCacheDir });
      if (scratch.invalidated && scratch.removed.length) {
        console.log(
          `  -> scratch provider cache stale (vendor identity changed) - dropped ${scratch.removed.join(', ')}, Laravel rebuilds it on the next boot`
        );
      }
    }
  }
  // Relative, because Laravel's normalizeCachePath() only treats '/' and '\' as
  // absolute prefixes: a Windows "C:\..." value would be joined onto basePath.
  const phpCacheRel = relPath(phpCacheDir) + '/';
  const env = Object.create(null);
  for (const key of CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    // config-dump hard-fails on credential-like keys; the two below are the
    // ones the compiled rung structurally reads. Operators may append exact
    // keys through the same flag (see tools/config-dump.mjs).
    LW_ALLOW_SECRET_CONFIG_KEYS: [
      'app.key',
      'auth.hash_key',
      ...String(process.env.LW_ALLOW_SECRET_CONFIG_KEYS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ].join(','),
    ...env,
    APP_ENV: process.env.APP_ENV || 'production',
    APP_DEBUG: process.env.APP_DEBUG || 'false',
    APP_PACKAGES_CACHE: process.env.APP_PACKAGES_CACHE || phpCacheRel + 'packages.php',
    APP_SERVICES_CACHE: process.env.APP_SERVICES_CACHE || phpCacheRel + 'services.php',
    LW_APP_ROOT: appDir,
    ...(vendorDir ? { LW_VENDOR_DIR: vendorDir } : {}),
    ...(dbSandboxPath ? { DB_DATABASE: dbSandboxPath } : {}),
  };
};

// One place the operator looks to answer "can my app run at the edge?"
const findings = [];
const note = (f) => findings.push(f);
const relPath = (p) => relative(appDir, p).split('\\').join('/');

// A missing wrangler.jsonc is deploy input, not a dist artifact, so it must be
// restored even on a build-cache hit: otherwise the next `deploy` fails after a
// successful (cached) build. Scaffolding is local and never provisions a D1.
function ensureWranglerConfig() {
  const wranglerPath = join(appDir, 'wrangler.jsonc');
  if (existsSync(wranglerPath)) {
    console.log('  -> wrangler.jsonc already exists - left as-is (run `npx laravel-workers deploy` to provision/fill database_id)');
    return;
  }
  const { worker: slug, database: dbSlug } = workerNames(appDir);
  writeFileSync(wranglerPath, `{
  "name": "${slug}",
  "main": "./dist/src/worker.mjs",
  "compatibility_date": "2026-10-01",
  "assets": { "directory": "./dist/public", "binding": "ASSETS", "not_found_handling": "404-page", "run_worker_first": true },
  "d1_databases": [ { "binding": "DB", "database_name": "${dbSlug}", "database_id": "REPLACE_WITH_D1_ID" } ],
  "observability": { "enabled": true }
}
`);
  console.log(`  -> wrangler.jsonc: written (worker name "${slug}") — run \`npx laravel-workers deploy\` (guided) or \`npx wrangler d1 create ${dbSlug}\` (manual)`);
}

// PHP/Node child output is third-party text: it can echo APP_KEY, DB_PASSWORD
// or a cloud token into the verdict and the CI log. Redact exact values from
// the environment, the app's .env, and secret-shaped assignments before any
// of it is printed. The .env read closes the gap where a file-only APP_KEY is
// not in process.env (the generated key still lives there only when this
// build created it).
const SECRET_ENV_KEY = /^APP_KEY$|TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL/i;
const SECRET_ASSIGN = /(["']?[\w.-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|credentials?)[\w.-]*["']?\s*[:=]\s*)(["']?)([^\s"',;}\]]{1,200})\2/gi;
const redactSecrets = (text) => {
  let out = String(text ?? '');
  const values = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (SECRET_ENV_KEY.test(key) && typeof value === 'string' && value.length >= 4) values.push(value);
  }
  try {
    for (const [key, value] of Object.entries(readAppEnv(appDir, {}))) {
      if (SECRET_ENV_KEY.test(key) && typeof value === 'string' && value.length >= 4) values.push(value);
    }
  } catch {
    /* an unreadable .env must not mask the failure being reported */
  }
  for (const value of new Set(values)) out = out.split(value).join('[REDACTED]');
  return out
    .replace(SECRET_ASSIGN, '$1$2[REDACTED]$2')
    .replace(/(["']?(?:app|auth|hash)[._-]?key["']?\s*[:=]\s*)(["']?)([^\s"',;}\]]{1,200})\2/gi, '$1$2[REDACTED]$2')
    .replace(/\bBearer\s+[\w.-]{8,}/gi, 'Bearer [REDACTED]');
};
const fail = (msg) => {
  console.error('BUILD FAILED: ' + msg);
  // The staging directory is thrown away: `dist/` keeps the last build that
  // COMPLETED (a failed build must never leave a half-written dist behind).
  discardStaging(dist);
  // A failed build must never print a green verdict. Failures raised before
  // their own check runs (missing frontend manifest, PHP preflight) would
  // otherwise leave `findings` empty and the banner would read RUNS ON THE
  // EDGE directly under BUILD FAILED. Record the failure as the blocking
  // finding so the verdict is DOES NOT RUN with the reason attached.
  if (!findings.some((f) => f && f.severity === BLOCK)) {
    note({
      severity: BLOCK,
      area: 'config',
      cause: msg.split('\n')[0],
      fix: 'fix the error above, then re-run the build',
    });
  }
  console.error(renderReadiness(findings, { dist: relPath(distFinal) }));
  process.exit(1);
};

// LW_VENDOR_DIR is checked here, after `fail` exists: on a bad vendor dir the
// guard records a BLOCK finding, discards staging and prints the readiness
// banner before exiting 1.
if (vendorDir) {
  const ok = existsSync(join(vendorDir, 'autoload.php')) || existsSync(join(vendorDir, 'vendor/autoload.php'));
  if (!ok) fail(`LW_VENDOR_DIR is set to "${process.env.LW_VENDOR_DIR}" but no autoload.php was found there (looked for <dir>/autoload.php and <dir>/vendor/autoload.php)`);
}

// Resolve the interpreter that can boot THIS app.
//
// The app's `require.php` is the constraint, not the machine's default: an app
// declaring `^8.4` cannot be parsed by 8.3 at all, and an older app may not run
// on 8.4. `resolvePhp` honours PHP_BIN, then `php` from PATH, then any versioned
// interpreter installed on the machine (Laragon, XAMPP, C:\php, Herd,
// Homebrew, asdf, phpenv, mise), highest satisfying version first. When nothing
// satisfies it, the error names every interpreter found and the ways out.
let phpRequirement = null;
if (isNpmMode) {
  try {
    phpRequirement = JSON.parse(readFileSync(join(appDir, 'composer.json'), 'utf8')).require?.php || null;
  } catch {
    phpRequirement = null; // no/unreadable composer.json: no constraint to enforce
  }
}
let resolved = null;
try {
  resolved = resolvePhp({ requirement: phpRequirement });
} catch (e) {
  // Nothing installed can boot the app. When the app declares a requirement and
  // provisioning is allowed, fetch a portable interpreter into the cache rather
  // than refusing to build: "this machine has no PHP 8.4" is not a reason an
  // 8.4 app cannot be built. LW_NO_PHP_PROVISION=1 opts out (offline CI).
  if (phpRequirement && !process.env.LW_NO_PHP_PROVISION) {
    console.log(`• php: no installed interpreter satisfies ${phpRequirement} — provisioning a portable build`);
    try {
      const p = await provisionPhp(phpRequirement);
      resolved = { bin: p.bin, version: p.version, source: p.source };
      console.log(`  -> php ${p.version} ${p.cached ? 'reused from cache' : 'downloaded and verified (sha256)'} at ${p.bin}`);
    } catch (e2) {
      fail(e.message + '\n  automatic provisioning also failed: ' + e2.message);
    }
  } else {
    fail(e.message);
  }
}
PHP = resolved.bin;
// A build with a different interpreter is valid — it boots the app — but the
// parity suite is pinned to ORACLE_PHP, so say which one was used. Silence
// here would let a version-specific divergence look like a compiler bug.
if (resolved.source !== 'PATH' || resolved.version !== ORACLE_PHP) {
  console.log(
    `• php: ${resolved.version} (${resolved.bin})` +
      (phpRequirement ? ` — app requires ${phpRequirement}` : '') +
      (resolved.version === ORACLE_PHP ? '' : `; parity suite is pinned to ${ORACLE_PHP}`)
  );
}
const lwConfig = process.env.LW_CONFIG ? resolve(appDir, process.env.LW_CONFIG) : null;
if (lwConfig && !existsSync(lwConfig))
  fail(`LW_CONFIG is set to "${process.env.LW_CONFIG}" but that file was not found (resolved: ${lwConfig})`);
// The first candidate path that exists on disk, or null. Five sites pick a
// source that way (registry, worker, ports, the frontend manifest twice) — one
// copy, so the "first wins" rule cannot drift between them.
const firstExisting = (candidates) => candidates.find((p) => existsSync(p)) || null;
const registryCandidates = [
  ...(lwConfig ? [lwConfig] : []),
  join(appDir, 'registry.json'),
  join(appDir, 'laravel-workers.json'),
  join(appDir, 'edge/registry.json'),
  join(pkgDir, 'registry.json'),
];
let registryPath = firstExisting(registryCandidates);
if (lwConfig && registryPath === lwConfig) console.log(`• registry: LW_CONFIG -> ${registryPath}`);
let registry = {};
if (registryPath) {
  try {
    registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  } catch (e) {
    fail(
      `the registry (${relPath(registryPath)}) is not valid JSON: ${e.message} — fix the file; ` +
        'it is read as-is, so comments and trailing commas are not allowed'
    );
  }
} else {
  registryPath = join(appDir, 'registry.json');
  console.log('• registry: none found — using defaults (autoSnapshot on, no ports/ignore); add registry.json or set LW_CONFIG to declare routes');
}
const lwPortsDir = process.env.LW_PORTS_DIR ? resolve(appDir, process.env.LW_PORTS_DIR) : null;
if (lwPortsDir && !existsSync(lwPortsDir))
  fail(`LW_PORTS_DIR is set to "${process.env.LW_PORTS_DIR}" but that directory was not found (resolved: ${lwPortsDir})`);
const autoSnapshot = registry.autoSnapshot !== false;
const staticMap = Object.entries(registry.static || {});
// S146h: a `static` value is an output file name under dist/public. Refuse a
// traversal before any prerender or write happens, through the build's normal
// failure path (the writer below repeats the check as a backstop).
for (const [route, file] of staticMap) {
  try {
    assertSafeStaticName(file);
  } catch (e) {
    fail(`registry static route ${JSON.stringify(route)}: ${e.message}`);
  }
}
const portEntries = Object.entries(registry.ports || {});

// S146i: a `ports` value is an output file name, not a path. Refuse traversal
// before the early controller write below, through the build's normal failure
// path; the writers repeat the check as a backstop.
for (const [route, name] of portEntries) {
  try {
    assertSafePortSlug(name);
  } catch (e) {
    fail(`registry port route ${JSON.stringify(route)}: ${e.message}`);
  }
}
// registry.json → "middlewarePorts": { "<route>": ["<slug>", ...] }. A middleware
// port answers from BOTH sides of the route — it runs before the route's own
// handler and continues on `null` (a response short-circuits). That is how a
// header/cookie/URL-locale port (or a response cache) wraps a compiled
// controller the build already serves, without copying that controller into a
// port just to answer one cross-cutting concern. The slugs share `ports/` with
// route ports; the values are a list so ordering is explicit.
const middlewarePortsMap = new Map();
{
  const raw = registry.middlewarePorts;
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) {
    fail('registry.json "middlewarePorts" must be an object mapping a route to a list of port slugs, e.g. { "/localization": ["localization"] }');
  }
  for (const [route, value] of Object.entries(raw || {})) {
    const slugs = Array.isArray(value) ? value : [value];
    if (!slugs.length || slugs.some((s) => typeof s !== 'string' || !/^[A-Za-z0-9._-]+$/.test(s))) {
      fail(`registry.json "middlewarePorts" for ${route} must name one or more port slugs (letters, digits, . _ -)`);
    }
    middlewarePortsMap.set(route, slugs);
  }
}
const ignoreMap = Object.entries(registry.ignore || {});
const viewMap = Object.entries(registry.views || {});
// registry.json maps are [route, value] pairs. The "is this route declared?"
// guard and the "what does it declare?" lookup must agree, so both go through
// one reader — a second spelling of the predicate drifts silently.
const registryEntry = (entries, route) => entries.find(([r]) => r === route) || null;
// registry.json → "config": ["needs"] — the app's own config groups the
// COMPILED code may read. The runtime config dump is a curated set (framework
// keys + these groups): a group the app forgets to declare stays out of dist,
// and the post-compile check below refuses a compiled `config('<group>...')`
// that the dump cannot answer (it would silently read null instead of PHP's
// value). A group is declared by name because the app's config/ may carry
// credentials (seal.keys, mail.password) the bundle must not embed.
const configGroups = Array.isArray(registry.config) ? registry.config.map(String) : [];
// registry.json → "guards": { "<driver>": "<slug>" }. A guard driver the app
// registers with Auth::extend() is PHP app code the compiled rung cannot run,
// so the app supplies the JS that answers it (ports/<slug>.mjs — the same port
// seam the routes use). The driver is the key, exactly like Auth::extend().
const { entries: guardEntries, errors: guardEntryErrors } = guardPortEntries(registry);
if (guardEntryErrors.length) {
  fail('registry.json "guards" cannot be read:\n  - ' + guardEntryErrors.join('\n  - '));
}
const portedDrivers = new Set(guardEntries.map(([guardDriver]) => guardDriver));
// Ensure the local deploy config before the cache short-circuit: the file is
// not part of dist/, so a cache hit must still restore a config the operator
// deleted. The build never provisions the D1 it names.
ensureWranglerConfig();
// Worker-level asset guards (reserved `_routes.json`, encoded traversal) only
// run if Cloudflare invokes the Worker BEFORE matching a static asset. Existing
// wrangler configs predate this build and do not set `run_worker_first`; normalize
// them here so local `wrangler dev` and production both route every request
// through the Worker guard before ASSETS. JSONC comments/spans are preserved.
try {
  ensureWorkerFirstAssetsConfig({ appDir, log: console.log });
} catch (e) {
  fail(e.message);
}
// ---- unchanged-input build cache -------------------------------------------
// The cache is checked BEFORE vendor provisioning and APP_KEY mutation: on a
// hit the only PHP process is the version probe inside resolvePhp(), not a
// Laravel boot. A missing/incomplete dist is a miss, so a crashed or manually
// deleted artifact never masquerades as current.
const cacheStampPath = join(cacheDir, 'build-cache.json');
// The cache key's inputs, in ONE place: the read-time check below and the
// write-through stamp at the end of the build MUST hash the same shape, or a
// change to one side makes the stored key unmatchable and every subsequent
// build pays an unexplained full rebuild. A function, not a frozen object:
// `resolved` is filled in after provisioning, and the write-through must see
// that late value while the read-time check sees the early one.
const buildCacheKeyInputs = () => ({
  appDir,
  pkgDir,
  registryPath,
  vendorDir,
  php: resolved,
  flags: { strict, scaffold, runtimeAppKey, argv: process.argv.slice(2).filter((a) => a !== '--no-cache') },
  env: process.env,
  extraDirs: lwPortsDir ? [lwPortsDir] : [],
});
let buildCacheKey = null;
let buildCacheInfo = null;
try {
  buildCacheInfo = computeBuildCacheKey(buildCacheKeyInputs());
  buildCacheKey = buildCacheInfo.key;
} catch (e) {
  console.log(`  build cache: key could not be computed (${String(e.message || e).slice(0, 160)}) — running the full build`);
}
if (noCache) {
  console.log('• build cache: disabled (--no-cache / LW_NO_BUILD_CACHE=1)');
} else if (buildCacheKey) {
  let stamp = null;
  try {
    stamp = JSON.parse(readFileSync(cacheStampPath, 'utf8'));
  } catch {
    /* no stamp or unreadable: miss */
  }
  if (stamp && stamp.version === 3 && stamp.key === buildCacheKey && Array.isArray(stamp.artifacts) && stamp.artifacts.length) {
    const verified = verifyBuildArtifacts(distFinal, stamp);
    if (verified.ok) {
      console.log(
        `• build cache: hit (${buildCacheInfo.files} input files unchanged; built with PHP ${stamp.phpVersion || '?'}) — dist/ is current`
      );
      // The verdict is a property of the artifact, not of the work: a cache hit
      // that stayed silent hid the gaps from the log a CI reporter reads.
      if (typeof stamp.readiness === 'string' && stamp.readiness.trim()) {
        console.log(stamp.readiness);
      } else {
        console.log('  (this cached build predates the stored verdict — pass --no-cache to print it)');
      }
      console.log('  (pass --no-cache or set LW_NO_BUILD_CACHE=1 to rebuild anyway)');
      process.exit(0);
    }
    console.log(`• build cache: miss (${verified.reason}) — running the build`);
  } else {
    console.log(`• build cache: miss (${buildCacheInfo.files} input files hashed) — running the build`);
  }
}

if (!vendorDir && !existsSync(join(appDir, 'vendor/autoload.php'))) {
  // No vendor/ and no override: provision a composer-free vendor-lite cache
  // (fetch dist zips + write our own autoloader - no composer install).
  try {
    const v = await ensureVendorLite(appDir, { silent: true });
    vendorDir = v.dir;
    console.log(`  -> vendor: provisioned via composer-free vendor-lite at ${v.dir}`);
  } catch (e) {
    note({
      route: null,
      area: 'config',
      severity: BLOCK,
      cause: 'the app has no vendor/ (and LW_VENDOR_DIR is not set)',
      fix: 'the build boots your app to read its routes, config and schema, so it needs the PHP dependencies',
      paths: [
        { tier: 'free', what: 'the laravel-workers vendor-lite installer fetches the needed packages directly (no composer install)' },
        { tier: 'free', what: 'or reuse a cached tree: npx laravel-workers vendor:ensure && LW_VENDOR_DIR=<printed dir> npx laravel-workers build --strict' },
      ],
    });
    fail(`vendor provisioning failed: ${e.message}`);
  }
}

// ---- installed Composer packages (for the package facade gate) ----
// Resolve the app's installed package set ONCE here, after vendor provisioning
// (vendor-lite included), and thread it through every compile path: the
// controller extract/emit child processes, compiled classes, policies and
// model accessors/mutators. A package-bound facade (`Sanctum::create()`,
// `Broadcast::...`) whose owning package is not installed is then refused at
// build time instead of compiling with no package behind it. `metadata: false`
// (no installed.json/composer.lock/composer.json) is preserved so the refusal
// names the missing metadata instead of guessing.
const installedPackages = readInstalledPackages({ appDir, vendorDir });
const installedPackagesMeta = {
  packages: [...installedPackages.packages].sort(),
  source: installedPackages.source,
  metadata: installedPackages.metadata,
};

// ---- ensure APP_KEY (automatic; no artisan, no manual step) ----
// The compiled worker encrypts cookies/sessions with app.key, so the key must be
// STABLE across builds and deploys — a per-build random key would invalidate
// every session on redeploy. So: if the app already has a key (in .env, or in
// the real environment), keep it; otherwise write one into .env exactly like
// `artisan key:generate` would (base64 of 32 random bytes).
{
  const envPath = join(appDir, '.env');
  let envText = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  // Read the FILE alone (`extra = {}`): a key the operator exported is checked
  // separately below, so seeding the repository here would hide "the file has none".
  const hasKeyInEnvFile = !!envString(appDir, 'APP_KEY', '', {});
  const hasKeyInProcess = !!(process.env.APP_KEY && String(process.env.APP_KEY).trim());
  if (!hasKeyInEnvFile && !hasKeyInProcess) {
    if (!existsSync(envPath)) {
      const examplePath = join(appDir, '.env.example');
      if (existsSync(examplePath)) {
        envText = readFileSync(examplePath, 'utf8');
      }
    }
    const key = 'base64:' + randomBytes(32).toString('base64');
    envText = /^APP_KEY=.*$/m.test(envText)
      ? envText.replace(/^APP_KEY=.*$/m, 'APP_KEY=' + key)
      : envText + (envText.endsWith('\n') || envText === '' ? '' : '\n') + 'APP_KEY=' + key + '\n';
    writeFileSync(envPath, envText);
    process.env.APP_KEY = key;
    console.log('  -> APP_KEY: generated and written to .env (the worker signs cookies with it)');
  }
}

// A Vite app writes public/build/manifest.json; a Mix/webpack app writes
// public/mix-manifest.json. Whether the build NEEDS the frontend manifests is
// a property of the app, not of the repo:
//   - any Blade view calling @vite()/mix()  → the compiled HTML embeds hashed
//     asset URLs from the manifest → a missing manifest makes compile-view.php
//     throw (ViteManifestNotFoundException / an asset() miss) → fail loud with
//     the real reason. No silent-wrong HTML ships.
//   - no view touches the frontend manifests (a backend-only API app) → nothing
//     needs them; defer here used to fail the whole build for NO reason.
// So this block records WHICH manifest exists. A fullstack app without one no
// longer stops here with a to-do: the build runs the app's OWN frontend
// toolchain — bun first (probed once at the start of this step), npm as the
// automatic fallback — and re-checks. It only stops when there is nothing to
// run (no package.json, no "build" script, neither bun nor npm on PATH) or the
// frontend build itself fails: loud, above the compile table. The path is the
// one the app's own `bun run build` / `npm run build` writes.
{
  const manifestCandidates = [
    join(appDir, 'public/build/manifest.json'),
    join(appDir, 'public/dist/manifest.json'),
    join(appDir, 'public/mix-manifest.json'),
  ];
  const manifestPath = firstExisting(manifestCandidates);
  if (!manifestPath) {
    // The app is fullstack iff some Blade view calls the frontend (Vite's
    // @vite() or Laravel Mix's mix()). `mix` must stand alone — a lookbehind
    // keeps CSS `color-mix(...)` inside a welcome page's inline <style> from
    // reading as a frontend build (it did: a backend-only run installed bun
    // dependencies for nothing). A missing manifest means the compiled HTML
    // would reference asset URLs that don't exist — silent-wrong — so build
    // NOW with the view that needs it. Backend-only: no manifest needed.
    const viewsRoot = join(appDir, 'resources', 'views');
    const viteViews = [];
    const scan = (dir) => {
      if (!existsSync(dir)) return;
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name);
        if (ent.isDirectory()) scan(p);
        else if (/\.blade\.php$/.test(ent.name)) {
          const src = readFileSync(p, 'utf8');
          if (/@vite\s*\(|(?<![-\w])mix\s*\(/.test(src)) viteViews.push(relPath(p));
        }
      }
    };
    scan(viewsRoot);
    if (viteViews.length) {
      const viewList =
        viteViews.length > 1 ? viteViews.length + ' Blade views (' + viteViews.join(', ') + ')' : viteViews[0];
      const candidates = manifestCandidates.map((p) => relPath(p)).join(', ');
      // The diagnosis every fullstack failure opens with: name the views that
      // call the frontend. One copy - each site appends what to do next.
      // `fullstackNoManifest` is the two no-manifest renderings, which also name
      // the manifest paths that were looked for.
      const fullstackPrefix = (views) => 'this is a FULLSTACK app: ' + views + ' call @vite()/mix()';
      const fullstackNoManifest = (views, paths) =>
        fullstackPrefix(views) + ', but no frontend manifest is built (' + paths + ')';
      let scripts = {};
      try {
        scripts = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).scripts || {};
      } catch {
        // no package.json / unreadable — scripts stays empty
      }
      if (!scripts.build) {
        fail(
          fullstackNoManifest(viewList, candidates) +
            ' and there is no package.json "build" script to run automatically. ' +
            'Add the Vite frontend (package.json with scripts.build) or drop @vite()/mix() from those views. ' +
            'A backend-only API app (no @vite in any view) needs no manifest at all.'
        );
      }
      // Runner choice is probed ONCE, at the start: bun first — it is an
      // engine of this toolchain and keeps its installs fast — with npm as the
      // automatic fallback when bun is absent from PATH or its install/build
      // fails. Install runs only when node_modules is absent: touching an
      // existing tree would be a surprise.
      const hadDeps = existsSync(join(appDir, 'node_modules'));
      const has = (cmd) => {
        try {
          execFileSync(cmd, ['--version'], { cwd: appDir, stdio: 'ignore', shell: process.platform === 'win32' });
          return true;
        } catch {
          return false;
        }
      };
      const run = (cmd, args) => {
        console.log(`\u2022 manifest: no frontend manifest — running \`${cmd} ${args.join(' ')}\` (the app's own Vite)`);
        execFileSync(cmd, args, { cwd: appDir, stdio: 'inherit', shell: process.platform === 'win32' });
      };
      const attempt = (cmd) => {
        if (!hadDeps) {
          // bun on Windows can take bunfig's `dir = "~/.bun/install/cache"`
          // as a path RELATIVE TO THE APP and litter `~/` inside the project
          // (observed on every local install). Pin an absolute cache dir:
          // same global cache, clean tree.
          const install =
            cmd === 'bun' ? ['install', '--cache-dir=' + join(homedir(), '.bun', 'install', 'cache')] : ['install'];
          run(cmd, install);
        }
        run(cmd, ['run', 'build']);
      };
      const exitOf = (e) => (e && e.status != null ? e.status : 'unknown');
      const bunTried = has('bun');
      let runner = null;
      if (bunTried) {
        try {
          attempt('bun');
          runner = hadDeps ? 'bun run build' : 'bun install + bun run build';
        } catch (e) {
          console.log(
            `\u2022 manifest: bun failed (exit ${exitOf(e)}) — falling back to npm (output above)`
          );
        }
      }
      if (!runner) {
        if (!has('npm')) {
          fail(
            fullstackNoManifest(viewList, candidates) +
              ' and neither `bun` nor `npm` is on PATH to run the app\u2019s frontend build. ' +
              'Install bun (or npm), or run the frontend build yourself, then re-run.'
          );
        }
        try {
          attempt('npm');
          runner = hadDeps ? 'npm run build' : 'npm install + npm run build';
        } catch (e) {
          fail(
            fullstackPrefix(viewList) +
              ', and the automatic frontend build failed (' +
              (bunTried ? 'bun fell back to npm; ' : '') +
              'exit ' +
              exitOf(e) +
              ', output above). Fix the app\u2019s frontend (`bun run build` / `npm install && npm run build`) and re-run. ' +
              'With no manifest at (' +
              candidates +
              ') the compiled HTML would reference assets that 404 at the edge.'
          );
        }
      }
      const built = firstExisting(manifestCandidates);
      if (!built) {
        fail(
          'the frontend build finished but wrote none of the expected manifests (' +
            candidates +
            ') — check the output path in vite.config / webpack.mix.js.'
        );
      }
      console.log(`\u2022 manifest: ${relPath(built)} (frontend built automatically — ${runner})`);
    } else {
      console.log(
        '\u2022 manifest: no frontend manifest found (' +
          manifestCandidates.map((p) => relPath(p)).join(', ') +
          ') — no Blade view calls @vite()/mix(), treating this as backend-only (no frontend build needed)'
      );
    }
  } else {
    console.log(`\u2022 manifest: ${relPath(manifestPath)}`);
  }
}

// ---------- 1. compile migrations → D1 schema (+ a build-time DB sandbox) ----------
// One `migrate` run does two jobs: the D1 schema snapshot (dist/schema.json +
// dist/schema.sql, written later) AND a throwaway SQLite with that schema
// applied, so the build can BOOT the app for prerendering even on a fresh
// skeleton that ships no database file. A fresh `laravel new` app cannot boot
// without one (the session middleware reads `sessions` on every request), which
// used to read as "DOES NOT RUN" on the simplest possible project. The sandbox
// is NOT the app's database and NOT the cloud D1: it lives in the build cache,
// lasts only for the build. Applying dist/schema.sql to the remote D1 is done
// by `laravel-workers deploy` (or manually with
// `wrangler d1 execute DB --file=dist/schema.sql --remote`).
console.log('\u2022 compiling migrations \u2192 schema (D1 SQLite dialect, in-memory)');
mkdirSync(cacheDir, { recursive: true });
const schemaPath = join(cacheDir, 'schema.json');
{
  // Read the app's DB setting the way its own config does (`env()` → .env, an
  // exported value winning). A QUOTED file value needs the same stripping
  // Laravel's Dotenv does, or `DB_CONNECTION="sqlite"` reads as `"sqlite"` and
  // the build-time sandbox is skipped for an app that did want it.
  const dbConn = envString(appDir, 'DB_CONNECTION', 'sqlite');
  const dbDatabase = envString(appDir, 'DB_DATABASE', 'database/database.sqlite');
  const dbFile = resolve(appDir, dbDatabase);
  // A file that exists but has never been migrated (the classic
  // `touch database/database.sqlite`) holds no schema either, so it counts as
  // absent — and it is never written to: seeding the build's own sandbox is a
  // build cache file, the app's data file stays the operator's to migrate.
  const hasOwnDb = existsSync(dbFile) && lstatSync(dbFile).size > 0;
  if (dbConn === 'sqlite' && !hasOwnDb) {
    dbSandboxPath = join(cacheDir, 'build.sqlite');
  }
}
execFileSync(
  PHP,
  [join(pkgDir, 'tools', 'schema-compile.php'), schemaPath, ...(dbSandboxPath ? [dbSandboxPath] : [])],
  { cwd: appDir, env: childEnv() }
);
if (dbSandboxPath) {
  console.log(
    `  -> build-time DB sandbox: ${dbSandboxPath}\n` +
      '     (the schema is applied so the app boots for prerender; the guided deploy\n' +
      '      applies it; manual: `wrangler d1 execute DB --file=dist/schema.sql --remote`)'
  );
}

// ---------- 1. export routes from the Laravel app ----------
console.log('• exporting routes from the route files with the static parser (no PHP boot)');
let listed;
let scannerStderr = '';
try {
  // stderr is captured (then echoed) so a REFUSED dump can be read: the scanner
  // exits 0 and still prints the JSON, so its diagnostics are the only carrier
  // of the reason (see the refusal branch below).
  const dumpProc = spawnSync(process.execPath, [join(pkgDir, 'tools', 'routes-dump.mjs')], {
    cwd: appDir,
    env: childEnv(),
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  scannerStderr = String(dumpProc.stderr || '').trim();
  if (scannerStderr) process.stderr.write(redactSecrets(scannerStderr) + '\n');
  const rawRoutes = String(dumpProc.stdout || '');
  // spawnSync reports a failure instead of throwing the way execFileSync did,
  // so re-raise it in the same shape the handler below expects (stderr/stdout
  // carried through): a scanner that CRASHES must not be mistaken for one that
  // merely returned no routes.
  if (dumpProc.error || dumpProc.status !== 0) {
    const err = dumpProc.error || new Error('routes-dump.mjs exited with status ' + dumpProc.status);
    err.stderr = scannerStderr;
    err.stdout = rawRoutes;
    throw err;
  }
  try {
    listed = JSON.parse(rawRoutes);
  } catch {
    // A dump failure (a broken config/env file, a syntax error in a route or
    // config PHP source) is printed to STDOUT while the process still exits 0
    // — the real cause is in that text, not on stderr.
    const tail = redactSecrets(rawRoutes.trim() ? rawRoutes.trim().split('\n').slice(-15).map((l) => '    ' + l).join('\n') : '    (empty)');
    fail(
      'route export failed — the route dump did not return the JSON route table\n' +
      '  dump output:\n' + tail +
      '\n  the build cannot continue without the route table — fix the error above, then re-run the build'
    );
  }
} catch (e) {
  // The scan is pure JS now, so a crash here is a parser/tooling failure, not
  // a boot failure — say that instead of pointing at .env/APP_KEY/DB.
  const stderr = e.stderr ? e.stderr.toString().trim() : '';
  const stdout = e.stdout ? e.stdout.toString().trim() : '';
  const outTail = stdout ? stdout.split('\n').slice(-15).join('\n') : '';
  const errTail = stderr ? stderr.split('\n').slice(-15).join('\n') : '';
  const combined = redactSecrets([errTail, outTail].filter(Boolean).join('\n'));
  const errDetail = combined ? '\n  scanner output:\n    ' + combined.replace(/\n/g, '\n    ') : '';
  note({
    severity: BLOCK,
    area: 'route',
    cause: 'the static route scan failed' + (combined ? ': ' + combined.split('\n').pop().trim() : ''),
    fix: 'run `node tools/routes-dump.mjs` in the app directory to see the raw error',
  });
  fail(
    'route export crashed' + errDetail +
      '\n  the build cannot continue without the route table — this is a failure\n' +
      '  of the static scanner itself (a route file it cannot parse, most likely)\n' +
      '  -> run `node tools/routes-dump.mjs` in the app directory, fix what it prints'
  );
}
// The scanner REFUSES a route set it cannot serve (two URIs that compile to the
// same controller module): it still prints the JSON, so the refusal has to be
// read off stderr — otherwise the build would write one handler over the other
// and serve both URLs from it.
// A scanner refusal the build must mirror: the scanner writes `routes: parse
// issue <cause>` on stderr, and the build turns that into a BLOCK finding and
// stops. Three refusals share the shape (a URI collision, an unexpanded
// helper, a per-method middleware option) — one copy, so a new refusal cannot
// be handled in one place and forgotten in another.
const refuseScannerIssue = (marker, fix) => {
  const line = scannerStderr.split(/\r?\n/).find((l) => l.includes(marker));
  if (!line) return;
  const cause = line.replace(/^\s*routes: parse issue\s*/, '');
  note({ severity: BLOCK, area: 'route', cause, fix });
  fail(cause);
};
refuseScannerIssue(
  'both compile to the controller module',
  'rename one of the two routes (their URIs slugify to the same controller module)'
);
// The scanner also refuses a Router helper it cannot EXPAND (Route::singleton()/
// apiSingleton(), or a resources() with a dynamic list): those routes would be
// absent from the table, so the edge would 404 what PHP answers — a silent
// wrong-serve, which is exactly what the scanner exists to prevent.
refuseScannerIssue(
  'is not expanded by the static scanner',
  'declare those routes with the singular helpers (Route::resource()/get()/post()...) so the scanner can read them'
);
// A resource option that guards a SINGLE method (`middleware_for` /
// `excluded_middleware_for`, or the ->middlewareFor() chain) is not modelled:
// ignoring it would serve that method WITHOUT the middleware the app attaches,
// so the scanner refuses and the build must refuse with it.
refuseScannerIssue(
  'uses a per-method middleware option',
  'declare the resource routes explicitly (or move the middleware to the whole resource/group) so the scanner can read them'
);
// Laravel only reports `path` for closure routes — controller-action routes
// (Route::get('/x', [XController::class, 'm']), Route::resource, invokable
// controllers) come back with path === null even though they live in routes/.
const isAppRoute = (r) => {
  const p = String(r.path || '');
  if (p) return p.startsWith('routes/');
  const action = String(r.action || '');
  return action !== '' && action !== 'Closure';
};
const appRoutes = listed.filter(isAppRoute);
const normalize = (u) => (u === '/' || u === '' ? '/' : '/' + String(u).replace(/^\/+|\/+$/g, ''));
const normalizeDomain = (d) => {
  if (d == null) return null;
  const s = String(d).replace(/https?:\/\//g, '');
  return s || null;
};
// A route variant is one Laravel Route: its method set may differ per domain.
// Hostless routes keep the plain URI as the internal key (and handler key), so
// the common case is byte-identical to before; domain routes use `@domain|uri`.
// The URI part is what registry.json, snapshots, route() and report paths use.
const routeId = (uri, domain) => {
  const u = normalize(uri);
  const d = normalizeDomain(domain);
  return d ? '@' + d + '|' + u : u;
};
const routeUriOf = (id) => {
  const s = String(id);
  if (!s.startsWith('@')) return s;
  const i = s.indexOf('|');
  return i === -1 ? s : s.slice(i + 1);
};
const routeDomainOf = (id) => {
  const s = String(id);
  if (!s.startsWith('@')) return null;
  const i = s.indexOf('|');
  return i === -1 ? null : s.slice(1, i);
};
const routeLabelOf = (id) => {
  const d = routeDomainOf(id);
  return d ? d + ' ' + routeUriOf(id) : routeUriOf(id);
};
const domainSlugPart = (domain) => {
  const readable = String(domain)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = createHash('sha256').update(String(domain)).digest('hex').slice(0, 8);
  return (readable || 'host') + '-' + hash;
};
// Domain variants cannot share a controller module: two hosts may point the
// same URI at two different controllers. Hostless routes keep the old slug.
const controllerModuleBase = (id) => {
  const domain = routeDomainOf(id);
  const base = slugifyRoute(routeUriOf(id));
  return domain ? `${base}--${domainSlugPart(domain)}` : base;
};
// The static scan cannot see middleware added by a provider, controller
// HasMiddleware / #[Middleware] attributes, or the booted router's real
// group/alias tables. Read the authoritative route metadata from Laravel
// (HTTP kernel bootstrap; console boot leaves middleware groups unexpanded),
// then normalize it below into the tokens kernel/http.mjs runs.
console.log('• reading authoritative route metadata from Laravel (middleware, bindings)');
let bootedRouteMeta = [];
let bootedBinders = [];
try {
  const metaOut = execFileSync(
    PHP,
    ['-d', 'display_errors=stderr', join(pkgDir, 'tools', 'route-meta.php')],
    { cwd: appDir, env: childEnv(), encoding: 'utf8', maxBuffer: 1 << 28 }
  );
  const parsed = JSON.parse(metaOut);
  if (!parsed || !Array.isArray(parsed.routes)) throw new Error('route-meta returned no routes array');
  bootedRouteMeta = parsed.routes;
  bootedBinders = Array.isArray(parsed.binders) ? parsed.binders : [];
} catch (e) {
  const stderr = String(e.stderr || '').trim();
  const stdout = String(e.stdout || '').trim();
  const detail = redactSecrets(stderr || stdout || String(e.message || '')).slice(-2000);
  fail(
    'route metadata export failed — the booted Laravel app did not answer tools/route-meta.php' +
      (detail ? ':\n  ' + detail.replace(/\n/g, '\n  ') : '')
  );
}
const routeMetaIndex = new Map();
for (const meta of bootedRouteMeta) {
  for (const method of String(meta.methods || '').split('|')) {
    const m = method.trim().toUpperCase();
    if (!m) continue;
    const key = m + ' ' + normalize(meta.uri);
    const list = routeMetaIndex.get(key) || [];
    list.push(meta);
    routeMetaIndex.set(key, list);
  }
}
const routeMetaFor = (method, uri, domain) => {
  const list = routeMetaIndex.get(String(method).toUpperCase() + ' ' + normalize(uri)) || [];
  if (!list.length) return null;
  const wanted = normalizeDomain(domain);
  return list.find((m) => normalizeDomain(m.domain) === wanted) || null;
};
// DECLARATION order, never a re-sort. Laravel answers the FIRST route whose
// pattern fits, walking the method's routes in REGISTRATION order
// (RouteCollection::match() -> Route::matches() first-wins), so an overlapping
// pattern pair resolves by precedence: a probe on Laravel 13 with
// `products/{id}` declared BEFORE `products/new` answers `products/{id}` for
// GET /products/new (reversing the declaration reverses the answer). The routes
// dump keeps declaration order for exactly this reason, and `new Set()` dedupes
// by URI while keeping the first occurrence - a uri-lexicographic table would
// answer `products/new` instead (the URL `-` and `{}` ordering differs).
const routes = [];
{
  const seen = new Set();
  for (const r of appRoutes) {
    const id = routeId(r.uri, r.domain);
    if (seen.has(id)) continue;
    seen.add(id);
    routes.push(id);
  }
}
const routeUris = [...new Set(routes.map(routeUriOf))];
const registryEntryForRoute = (entries, route) => registryEntry(entries, routeUriOf(route));
const routeIdsForUri = (uri) => routes.filter((r) => routeUriOf(r) === normalize(uri));
// A needsPort/failure row keyed by a route variant: hostless rows keep the old
// shape; a domain variant adds its internal key and a readable host+path label.
const variantEntry = (key, extra = {}) => {
  const id = String(key);
  if (!routeDomainOf(id)) return { route: routeUriOf(id), ...extra };
  return { key: id, label: routeLabelOf(id), route: routeUriOf(id), ...extra };
};
// Dynamic-source evidence per route variant (captured by routes-dump for
// closures and controller methods). Keep variants separate: a domain variant
// on the same path must not contaminate a hostless static-snapshot audit.
// The explicit-static gate keys entries by path, so it only sees the hostless
// variant; a static path with any domain variant is refused before validation.
const routeDynamicInfoVariants = new Map();
for (const r of appRoutes) {
  const id = routeId(r.uri, r.domain);
  const info = routeDynamicInfoVariants.get(id) || { action: r.action || null, dynamicSources: new Set(), closureRuntime: null };
  if (r.action) info.action = r.action;
  if (Array.isArray(r.dynamicSources)) for (const s of r.dynamicSources) info.dynamicSources.add(s);
  if (r.closureRuntime) info.closureRuntime = info.closureRuntime || r.closureRuntime;
  routeDynamicInfoVariants.set(id, info);
}
const routeDynamicInfo = new Map();
for (const [id, info] of routeDynamicInfoVariants) {
  if (routeDomainOf(id)) continue;
  routeDynamicInfo.set(routeUriOf(id), {
    action: info.action,
    dynamicSources: [...info.dynamicSources],
    closureRuntime: info.closureRuntime,
  });
}
const methodsFor = new Map();
const metaFor = new Map(); // 'METHOD <routeId>' -> { name, domain, ... }
for (const r of appRoutes) {
  const uri = normalize(r.uri);
  const domain = normalizeDomain(r.domain);
  const id = routeId(uri, domain);
  const set = methodsFor.get(id) || new Set();
  const methods = String(r.method || 'GET').split('|');
  for (const m of methods) if (m) set.add(m);
  methodsFor.set(id, set);
  for (const m of methods) {
    if (!m) continue;
    const key = m.toUpperCase() + ' ' + id;
    const bootMeta = routeMetaFor(m, uri, domain);
    if (!bootMeta) {
      fail(
        `route metadata missing for ${m.toUpperCase()} ${domain ? `${domain} ${uri}` : uri} (${r.action || 'unknown action'}) — ` +
          'the static route scan and the booted Laravel app disagree; fix the route scan or remove the stale route'
      );
    }
    metaFor.set(key, {
      name: r.name ?? null,
      domain: domain ?? null,
      action: r.action ?? null,
      middleware: normalizeRouteMiddleware(bootMeta),
      bindingFields: bootMeta.bindingFields && typeof bootMeta.bindingFields === 'object' ? bootMeta.bindingFields : {},
      scopeBindings: bootMeta.scopeBindings === true,
      preventsScopedBindings: bootMeta.preventsScopedBindings === true,
      withTrashed: bootMeta.withTrashed === true,
      closureRuntime: r.closureRuntime || null,
      wheres: r.wheres ?? null,
    });
  }
}
// Registry entries are keyed by PATH, so one entry applies to every route
// variant with that URI (hostless plus every domain). That is only sound when
// all variants resolve to the same verb->action map and middleware; otherwise a
// port/view/middleware port silently answers the wrong host. Fail closed and
// list every variant; `ignore` is the explicit escape and reports its removed
// variants below instead.
{
  const variantBehaviors = (id) => {
    const methods = [...new Set([...(methodsFor.get(id) || [])].map((m) => String(m).toUpperCase()))].sort();
    return methods.map((method) => {
      const meta = metaFor.get(method + ' ' + id);
      return {
        method,
        action: meta?.action ?? null,
        middleware: Array.isArray(meta?.middleware) ? meta.middleware : [],
      };
    });
  };
  const shareableAction = (action) => {
    if (!action) return false;
    const cls = String(action).replace(/^\\+/, '').split('@')[0];
    return (
      cls !== 'Closure' &&
      cls !== 'Illuminate\\Routing\\ViewController' &&
      cls !== 'Illuminate\\Routing\\RedirectController'
    );
  };
  const describeRegistryVariant = (id, behaviors) => {
    const allSameAction = behaviors.length > 0 && behaviors.every((b) => b.action === behaviors[0].action);
    const actionText = allSameAction
      ? behaviors[0].action ?? '<no action>'
      : behaviors.map((b) => `${b.method} ${b.action ?? '<no action>'}`).join(', ');
    return `  - ${routeDomainOf(id) || '(hostless)'} ${routeUriOf(id)} -> ${actionText}`;
  };
  const registrySections = [
    ['ports', portEntries],
    ['views', viewMap],
    ['middlewarePorts', middlewarePortsMap],
  ];
  for (const [section, entries] of registrySections) {
    for (const [route] of entries) {
      const ids = routeIdsForUri(route);
      if (ids.length < 2) continue;
      const variants = ids.map((id) => ({ id, behaviors: variantBehaviors(id) }));
      const identical = variants.every(
        (v) =>
          v.behaviors.length > 0 &&
          v.behaviors.length === variants[0].behaviors.length &&
          JSON.stringify(v.behaviors) === JSON.stringify(variants[0].behaviors)
      );
      const shareable = variants.every(
        (v) => v.behaviors.length > 0 && v.behaviors.every((b) => shareableAction(b.action))
      );
      if (identical && shareable) continue;
      const reason = !shareable
        ? 'Closure, ViewController, and RedirectController actions cannot be shared across domain variants'
        : 'the variants differ in their verb->action map or middleware';
      fail(
        `registry.json "${section}" entry "${route}" matches ${variants.length} route variants on different domains, but a path-keyed entry applies to every host:\n` +
          variants.map((v) => describeRegistryVariant(v.id, v.behaviors)).join('\n') +
          `\n  ${reason}; every variant must have the same verb->action map and middleware list.` +
          '\n  fix: point the entry at a path unique to one route, or make every domain variant use the same action and middleware so one handler is valid on every host'
      );
    }
  }
}
// Explicit Route::bind('param', ...) binders override implicit id binding on
// the PHP side. The compiled edge implements only implicit model/id binding,
// so any route parameter covered by a custom binder must fail closed (ports
// and ignored routes are explicit escapes, not snapshots/controllers).
{
  const bindingConflicts = explicitBindingConflicts(
    routes.map((id) => ({ uri: routeUriOf(id), domain: routeDomainOf(id) })),
    bootedBinders,
    (route) =>
      portEntries.some(([r]) => normalize(r) === route.uri) ||
      ignoreMap.some(([r]) => normalize(r) === route.uri)
  );
  if (bindingConflicts.length) {
    fail(
      'LW_BIND explicit Route::bind() parameter(s) are not supported by the compiled edge:\n' +
        bindingConflicts
          .map((c) => `  - route ${String(c.route).startsWith('/') ? c.route : '/' + c.route}: parameter "${c.param}" has an explicit Route::bind('${c.binder}', ...) closure; the edge would silently fall back to implicit binding`)
          .join('\n') +
        '\n  fix: declare the route in registry.json "ports" with a JS port that reproduces the custom binder, or move the route to "ignore"'
    );
  }
}
// DB::table() aside, Route::redirect()/permanentRedirect() routes carry their
// destination + status as route fields (captured in routes-dump.mjs). Build a
// uri -> {destination, status} map so the route table can emit a redirect
// handler for them. The first declaration wins (Laravel answers the first
// matching route).
const redirectMap = new Map();
for (const r of appRoutes) {
  if (!r.redirectDestination) continue;
  const id = routeId(r.uri, r.domain);
  redirectMap.set(id, { destination: r.redirectDestination, status: r.redirectStatus });
}
const otherMethods = (route) =>
  [...(methodsFor.get(route) || new Set())].filter((m) => m !== 'GET' && m !== 'HEAD');
// first non-null name/domain/middleware across the route's methods (they share a
// uri in the table; middleware is preferred from GET like middlewareForRoute).
// The emitted `middleware` is what kernel/http.mjs uses to decide whether the
// `web` group (EncryptCookies → StartSession → CSRF) and route middleware
// (auth/guest/throttle) run — omitting it silently downgraded every compiled
// route to the bare, session-less path.
const metaForRoute = (route) => {
  let name = null;
  let domain = null;
  let middleware = null;
  let wheres = null;
  let bindingFields = null;
  let scopeBindings = false;
  let preventsScopedBindings = false;
  let withTrashed = false;
  let closureRuntime = null;
  for (const m of methodsFor.get(route) || []) {
    const meta = metaFor.get(m + ' ' + route);
    if (!meta) continue;
    if (name == null) name = meta.name;
    if (domain == null) domain = meta.domain;
    if (middleware == null && meta.middleware) middleware = meta.middleware;
    // The requirements belong to the Route object, so every method of one route
    // carries the same map; the first entry that has one is that map.
    if (wheres == null && meta.wheres) wheres = meta.wheres;
    if (!bindingFields && meta.bindingFields && Object.keys(meta.bindingFields).length) {
      bindingFields = meta.bindingFields;
    }
    if (meta.scopeBindings) scopeBindings = true;
    if (meta.preventsScopedBindings) preventsScopedBindings = true;
    if (meta.withTrashed) withTrashed = true;
    if (!closureRuntime && meta.closureRuntime) closureRuntime = meta.closureRuntime;
  }
  // `wheres` is omitted (not null) when the route has none, so the generated
  // table keeps its old shape for unconstrained apps.
  return {
    name,
    domain,
    middleware,
    bindingFields: bindingFields || {},
    scopeBindings,
    preventsScopedBindings,
    withTrashed,
    closureRuntime,
    ...(wheres ? { wheres } : {}),
  };
};
// A route's meta field, preferring GET — the only method controller
// transpilation supports today. Both the route:list action and the route:list
// middleware read it the same way; one copy, so the preference cannot drift.
const preferGetMeta = (route, field) => {
  const getMeta = metaFor.get('GET ' + route);
  if (getMeta && getMeta[field]) return getMeta[field];
  for (const m of methodsFor.get(route) || []) {
    const meta = metaFor.get(m + ' ' + route);
    if (meta && meta[field]) return meta[field];
  }
  return null;
};
const actionForRoute = (route) => preferGetMeta(route, 'action');
const middlewareForRoute = (route) => preferGetMeta(route, 'middleware');
// The verb a uri's "main" handler answers: GET when present, else the first
// non-HEAD verb (POST for form-only routes). Extra verbs (e.g. Breeze's
// GET+POST /login) are compiled as separate per-verb handlers below.
const mainVerbFor = (route) => {
  const set = methodsFor.get(route) || new Set();
  if (set.has('GET')) return 'GET';
  const others = [...set].filter((m) => m !== 'HEAD');
  return others.length ? others[0] : null;
};
const extraVerbsFor = (route) =>
  [...(methodsFor.get(route) || new Set())].filter((m) => m !== 'HEAD' && m !== mainVerbFor(route));
const metaForVerb = (route, verb) => metaFor.get(String(verb).toUpperCase() + ' ' + route) || null;
// Middleware kernel/http.mjs actually honours. auth/guest run on top of the web
// group; numeric `throttle:n[,m]` runs against the D1-backed `database` cache.
const HONOURED_MIDDLEWARE = new Set(['web', 'api', 'substitute_bindings', 'bindings', 'auth', 'auth.basic', 'guest']);
const isHonouredMiddleware = (m) => {
  const str = String(m);
  const name = str.split(':')[0];
  if (HONOURED_MIDDLEWARE.has(name)) return true;
  if (name !== 'throttle') return false;
  const spec = str.slice('throttle'.length).replace(/^:/, '');
  return spec === '' || /^\d+(,\d+)?$/.test(spec); // numeric spec only
};
// The one definition of "this route is throttled against the D1-backed cache":
// `isHonouredMiddleware` already answers the numeric-spec question, so this is a
// thin name for the audit that counted it separately (#697 - the two copies
// could drift).
const isNumericThrottle = (m) => String(m).split(':')[0] === 'throttle' && isHonouredMiddleware(m);

const MIDDLEWARE_FIX = (m, route) => {
  const name = String(m).split(':')[0];
  const ignore = '{\"ignore\": {\"' + route + '\": \"<why the edge does not serve it>\"}}';
  switch (name) {
    case 'verified': return 'email verification needs a signed URL the edge cannot mint the same way -- add a port, or ' + ignore;
    case 'signed': return 'signed URLs are verified against app.key (a port can do it with WebCrypto) -- add a port, or ' + ignore;
    case 'password.confirm': return 'the password-confirm window is session state the compiled rung does not port -- add a port, or ' + ignore;
    case 'can': return 'a route-level `can:` check needs the policy at the route stage -- call `$this->authorize()` inside the controller instead (that compiles), or add a port';
    case 'throttle': return 'a NAMED rate limiter lives in AppServiceProvider and the build cannot read it -- use a numeric throttle (e.g. throttle:60,1) or ' + ignore;
    case 'cors': return 'CORS headers are added by a port or by the Cloudflare dashboard (Transform Rules) -- the compiled rung does not add them';
    default: return 'add a port for this route (build --scaffold), or ' + ignore;
  }
};
console.log(`  app routes (${routes.length}): ${routes.map(routeLabelOf).join('  ')}`);
const skippedRoutes = [
  ...new Set(listed.filter((r) => !isAppRoute(r)).map((r) => normalize(r.uri))),
];
if (skippedRoutes.length) {
  const shown = skippedRoutes.slice(0, 5).join(', ');
  console.log(
    `  skipped ${skippedRoutes.length} route(s) defined outside routes/ (not part of the edge build): ${shown}${
      skippedRoutes.length > 5 ? ', …' : ''
    }`
  );
}

// ---------- 2. prerender helper (boots the real app, build time only) ----------
// Origins a snapshot must turn relative: localhost (what prerender renders
// against) AND the app's own APP_URL. A Herd/Valet domain (myapp.test) is just
// as much a dev origin — keeping it absolute ships dead links to the edge.
// External origins (laravel.com, fonts, APIs) are never touched.
const appUrlOrigin = (() => {
  // `env('APP_URL')`: an exported value wins over the file, and a quoted file
  // value is stripped the way Dotenv strips it (`APP_URL="https://app.test"`),
  // so the origin is not silently dropped for a quoted config.
  const raw = envString(appDir, 'APP_URL', '');
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return u.host ? u.protocol + '//' + u.host : '';
  } catch {
    return ''; // no APP_URL / not an absolute URL
  }
})();
// The rewrite pattern lives in tools/snapshot-urls.mjs so the bare-root case
// (`route('home')` -> `http://localhost`, no path) is covered by a test.

// The framework can write an error page to stdout around our payload (console
// exception renderers bypass PHP output buffering), so prerender.php terminates
// its stdout with a marker and the JSON that follows it.
const PRERENDER_MARKER = '---LW-PRERENDER-JSON---';

// A failure that is NOT an app bug: the route asks for a runtime binding the
// build sandbox has no access to (D1 at build time), or the build machine cannot
// reach the database the app is configured for (MySQL/Postgres with no live
// server, unknown database, missing PDO driver — see isBuildEnvDbFailure()).
// Kept separate so the verdict can mark it DECLARED (works once deployed)
// instead of BLOCK, which would tell the operator to "fix the route".
const isRuntimeBindingError = isBuildEnvDbFailure;

// Track E (prerender-batch): every route that will be rendered enters ONE
// boot — one PHP process, one Laravel startup, N requests in order. The
// marker still fences the payload (an error page can surround it on stdout).
// `renderErrorPage()` runs through the same helper with `--error 404`, so the
// spawn, the marker fence and the failure messages live once.
const runPrerender = (args, label) => {
  let out;
  try {
    out = execFileSync(PHP, ['-d', 'display_errors=stderr', join(pkgDir, 'tools', 'prerender.php'), ...args], {
      cwd: appDir,
      env: childEnv(),
      maxBuffer: 1 << 28,
    }).toString('utf8');
  } catch (e) {
    const stderr = String(e.stderr || '').trim();
    const stdout = String(e.stdout || '').trim();
    const detail = redactSecrets((stderr || stdout || String(e.message || '')).slice(-2000));
    fail(`prerender crashed (${label})${detail ? `:\n${detail}` : ''}`);
  }
  const idx = out.lastIndexOf(PRERENDER_MARKER);
  const jsonText = idx >= 0 ? out.slice(idx + PRERENDER_MARKER.length) : out;
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    fail(`prerender returned non-JSON for ${label}: ${jsonText.trim().slice(0, 200)}`);
  }
  if (!Array.isArray(parsed)) fail(`prerender returned no array for ${label}`);
  return parsed;
};
const prerenderBatch = (uris) => {
  const byUri = new Map();
  if (!uris.length) return byUri;
  const parsed = runPrerender(uris, `${uris.length} routes, first ${uris[0]}`);
  if (parsed.length !== uris.length) {
    fail(
      `prerender returned ${parsed.length} result(s) for ${uris.length} route(s) — one boot must answer every URI`
    );
  }
  for (const p of parsed) byUri.set(typeof p.uri === 'string' ? p.uri : '', p);
  return byUri;
};

// The page the edge answers a path outside `_routes.json` with. It renders through the
// framework's own error path, not through a route, so no route of the app can capture
// the request the page is rendered for (`tools/prerender.php --error 404`).
//
// A render that does not produce an HTML 404 is NOT a build failure: the app shipped
// without this page before, and a 404 view that needs the request, a session or a table
// the build sandbox cannot reach (an API-only app whose 404 view answers JSON) is a
// reason to say so, not to block a build that is otherwise correct. The caller reports
// the problem and leaves the page out; the platform's null-body 404 is then what an
// unknown path keeps.
const renderErrorPage = () => {
  const [page] = runPrerender(['--error', '404'], 'the 404 page');
  if (!page) return { problem: 'prerender --error 404 returned no payload' };
  if (page.error) return { problem: `the app could not render its 404 page: ${page.error}` };
  if (page.status !== 404) return { problem: `the 404 page rendered as HTTP ${page.status}, not 404` };
  if (!String(page.content_type || '').includes('text/html')) {
    return { problem: `the 404 page rendered as ${page.content_type || '(no content type)'}, not HTML` };
  }
  if (!page.body) return { problem: 'the 404 page rendered empty' };
  return { body: page.body };
};

// ---------- 3. dist skeleton + prerendered pages ----------
const hotFile = join(appDir, 'public/hot');
const hotAside = join(appDir, 'public/hot.edge-build-aside');
// `public/hot` must stay aside for the WHOLE build, not just the prerender:
// `@vite` reads that marker to decide dev-vs-build, and the COMPILE phase (error
// view contexts, view compilation) and the `public/` copy both run AFTER step 3.
// A marker in place at that moment bakes `http://[::1]:5173/__laravel_vite_plugin__/...`
// into the compiled contexts (measured: build.mjs restored it too early and 10
// error contexts carried the dev URLs). The restore is therefore deferred to the
// end of the build, and to process exit so a failed build leaves no aside behind.
const restoreHot = () => {
  try {
    if (existsSync(hotAside)) renameSync(hotAside, hotFile);
  } catch {
    /* locked by a running dev server - the next build discards the aside */
  }
};
process.on('exit', restoreHot);
if (existsSync(hotFile)) {
  renameSync(hotFile, hotAside);
  console.log('  (moved public/hot aside for the build)');
}
// Clean dist/. On Windows a running `wrangler dev` (or editor) can hold a handle on
// dist/ or a subdirectory: file deletion still works, so wipe the contents and keep
// the locked directory shells — the build refreshes every artifact and commitDist
// replaces the tree at the end. A file that can NOT be deleted is fatal here: stage 1
// reuses the SAME tree, so the file would be served by the dev server while the new
// build runs, and `dist` would mix two builds. Stop the process and re-run instead
// (same contract as #734 in commitDist).
for (const entry of readdirSync(appDir)) {
  if (entry.startsWith('dist.old-')) {
    try {
      rmSync(join(appDir, entry), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    } catch {
      /* still locked — try again next build */
    }
  }
}
const undeletable = [];
try {
  rmSync(dist, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch {
  if (existsSync(dist)) {
    for (const entry of readdirSync(dist)) {
      try {
        rmSync(join(dist, entry), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        undeletable.push(relative(appDir, join(dist, entry)));
      }
    }
  }
}
if (undeletable.length > 0) {
  throw new Error(
    'the build cannot refresh ' +
      dist +
      ': ' +
      undeletable.join(', ') +
      ' is locked by a running process (usually `wrangler dev`). Stop it and re-run the build.'
  );
}
mkdirSync(join(dist, 'public'), { recursive: true });
mkdirSync(join(dist, 'src'), { recursive: true });

const publicRoot = resolve(dist, 'public');
const writePage = (file, html) => {
  const outPath = assertContainedSnapshotPath(publicRoot, file);
  const { html: rel, fixed } = relativizeSnapshotUrls(html, appUrlOrigin);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, rel);
  // The size on disk, not the string length: the log says "bytes" and the pages
  // carry multi-byte characters (an em dash is 1 char, 3 bytes).
  return { bytes: Buffer.byteLength(rel), fixed };
};

// A compiled view's captured context carries the same dev origin the snapshots
// do: compile-view.php boots the app with host `localhost`, so `@vite` and the
// precomputed `url()` entries come back as `http://localhost/build/...`. Unlike
// a snapshot these views run in the worker per request, and the origin would
// then be the visitor's own machine — the page fetches its stylesheet from
// localhost and renders unstyled. Rewrite it here, exactly as writePage() does.
const writeContextModule = (view, context) => {
  writeFileSync(
    join(dist, 'src', 'contexts', viewFileName(view) + '.mjs'),
    'export default ' + relativizeContextJson(context, appUrlOrigin) + ';\n'
  );
};

const snapshots = [];
const partials = [];
const needsPort = [];
const uncompiledExtraNonPost = [];
// Every controller the transpiler REFUSED to emit. A `continue` in the emit
// loop used to drop the route from the coverage verdict: the build said
// "all routes handled" while the Worker had no handler (P7). Each skip is
// recorded here so --strict fails, the finding names the route, and
// --scaffold can write the 501 port stub the claim promises.
const failedControllers = [];
const recordControllerSkip = (p, reason) => {
  const key = p.key ?? p.route;
  const route = routeUriOf(key);
  const entry = { route, verb: String(p.verb || 'GET').toUpperCase(), reason };
  if (routeDomainOf(key)) {
    entry.key = key;
    entry.label = routeLabelOf(key);
  }
  failedControllers.push(entry);
};

// Track E (prerender-batch): the render set is decided BEFORE the boot —
// every filter below only reads build state, then one batch covers the
// static entries and the auto-snapshots.
// The routes the build already accounts for outside the compiled-controller
// path: static files, ports, middleware ports, views and ignored routes. Two
// readers need the SAME list — the snapshot set below (a route here is not
// snapshotted) and the coverage report's `unknown` set (a route here is not
// "unknown"). One source, so a new edge mechanism cannot be added to one and
// forgotten in the other.
const handledRoutes = () => [
  ...new Set([
    ...staticMap.map(([r]) => r),
    ...portEntries.map(([r]) => r),
    ...middlewarePortsMap.keys(),
    ...viewMap.map(([r]) => r),
    ...ignoreMap.map(([r]) => r),
  ]),
];
const handled = new Set(handledRoutes());
// Why a route is NOT snapshotted, or null when it is. Kept pure (no side
// effects) so the set can be collected before the single prerender batch.
const snapshotSkip = (route) => {
  if (!autoSnapshot) return SKIP_REASONS.autoSnapshotOff();
  const methods = methodsFor.get(route) || new Set();
  if (!methods.has('GET')) return SKIP_REASONS.noGet([...methods].join(', '));
  if (routeUriOf(route).includes('{')) return SKIP_REASONS.dynamic();
  // A controller route of the APP is compiled, not snapshotted: the build-time
  // page is the fallback for a route the build cannot compile. Snapshotting
  // it answered a stale page for anything the request decides (a query
  // string, a row created during the run) while the compiled controller was
  // never reached - the shadow compared the baked page and called it parity.
  //
  // A FRAMEWORK controller is different: `Illuminate\...` is not the app's
  // code and the build never compiles it (the composer autoload cannot even
  // resolve it), so its snapshot is the right answer - Laravel's own `/up`
  // health route is exactly that.
  const action = actionForRoute(route);
  const actionClass = action && action.includes('@') ? action.slice(0, action.lastIndexOf('@')) : action;
  if (actionClass && actionClass !== 'Closure' && !/^Illuminate\\/.test(actionClass)) {
    return SKIP_REASONS.controller();
  }
  if (actionClass === 'Closure') {
    const runtime = metaForRoute(route).closureRuntime;
    if (runtime) return SKIP_REASONS.closureRuntime(runtime);
  }
  const blockingMiddleware = (middlewareForRoute(route) || []).filter(
    (m) => !['web', 'api', 'substitute_bindings', 'bindings'].includes(String(m).split(':')[0])
  );
  if (blockingMiddleware.length) return SKIP_REASONS.middleware(blockingMiddleware);
  // Served from public/ by the asset layer, a snapshot is reachable on EVERY
  // host. A route bound to one domain (or a host placeholder) must stay in the
  // Worker so the router can enforce the host; otherwise a request to another
  // domain would get the page the other host rendered at build time.
  if (routeDomainOf(route)) return SKIP_REASONS.domain();
  return null;
};
// Explicit `registry.static` entries are prerendered assets too: snapshotting a
// route that reads time/request/headers/session/auth/DB would freeze one
// build-time value for every visitor. Refuse by default; auth/session are never
// overridable, other sources only with an explicit registry.staticUnsafe ack.
// A static entry is emitted into public/ and served by the asset layer, which
// cannot restrict it to a host. Refuse it when any route on that path is
// domain-bound: prerendering with the build's default host could also select a
// placeholder route (e.g. {tenant}) and publish one tenant's page everywhere.
{
  const domainStatic = staticMap.flatMap(([route]) =>
    routeIdsForUri(route)
      .filter((id) => routeDomainOf(id))
      .map((id) => `  - registry static "${route}" matches ${routeLabelOf(id)}`)
  );
  if (domainStatic.length) {
    fail(
      'LW_STATIC domain-bound static route(s) are not supported:\n' + domainStatic.join('\n') +
        '\n  a public asset answers every host, and a placeholder domain can match the build host; ' +
        'remove the static entry (let the route compile as a controller/port) or make the route hostless'
    );
  }
}
{
  const checked = validateStaticSnapshots({ entries: staticMap, routeInfo: routeDynamicInfo, registry });
  for (const a of checked.acknowledged) {
    console.log(`  ! static ${a.route}: dynamic source(s) ${a.sources.join(', ')} acknowledged via registry staticUnsafe (${a.reason})`);
  }
  if (!checked.ok) {
    fail('LW_STATIC unsafe explicit snapshot(s):\n' + checked.problems.map((p) => '  - ' + p.message).join('\n'));
  }
}
const prerenderUris = [...new Set(staticMap.map(([r]) => r))];
for (const route of routes) {
  if (handled.has(routeUriOf(route)) || snapshotSkip(route)) continue;
  prerenderUris.push(routeUriOf(route));
}
const prerendered = prerenderBatch(prerenderUris);
const prerender = (route) => {
  const res = prerendered.get(route);
  if (!res) fail(`prerender returned no result for ${route}`);
  return res;
};

// P6: before the first write, register every page the two loops below will
// produce with its output files. Two distinct claimants for one file would
// silently overwrite each other - notably a route named `/index` (index.html,
// the root page) or `/404` (404.html, the edge error page). snapshot-paths.mjs
// knows those reserved names and refuses the collision; the predicates here
// are the ones the write loops use, so a skipped render claims nothing.
const willWriteStatic = (res) => res.status >= 200 && res.status < 300;
const willWriteSnapshot = (res) =>
  res.status >= 200 && res.status < 300 && String(res.content_type || '').includes('text/html');
const pageClaims = [];
for (const [route, file] of staticMap) {
  if (willWriteStatic(prerender(route))) {
    pageClaims.push({ route, files: snapshotFiles(route, file), label: `static route ${route}` });
  }
}
for (const route of routes) {
  const uri = routeUriOf(route);
  if (handled.has(uri) || snapshotSkip(route)) continue;
  if (willWriteSnapshot(prerender(uri))) {
    pageClaims.push({ route: uri, files: snapshotFiles(uri), label: `snapshot ${routeLabelOf(route)}` });
  }
}
try {
  assertNoSnapshotCollisions(pageClaims);
} catch (e) {
  fail(e.message);
}

// 3a. manual static pages (registry.json → "static")
for (const [route, file] of staticMap) {
  const res = prerender(route);
  if (!willWriteStatic(res)) {
    const rawDetail = res.error ? String(res.error) : (res.body ? String(res.body) : '');
    const detail = redactSecrets(res.error ? `: ${res.error}` : (res.body ? `: ${String(res.body).slice(0, 150).replace(/\n/g, ' ')}` : ''));
    note({ route, area: 'route', severity: BLOCK, cause: `static entry "${route}" returned HTTP ${res.status}${detail}`, fix: rawDetail.includes('key:generate') ? 'run `npx laravel-workers init` to write .env + APP_KEY' : isRuntimeBindingError(rawDetail) ? 'this static entry reads a D1 binding, or a database, that the build cannot reach -- a static entry must prerender clean, so give the app a local sqlite fallback for the build (config/database.php) or make the route dynamic' : rawDetail.includes('database') ? 'prerender renders this route for real, so it needs live data: prepare a local DB with data (touch database/database.sqlite && php artisan migrate --seed). Note: the D1 schema itself does NOT need this — schema-compile derives it from migrations in memory' : 'a deployed build will prerender this route too -- fix the exception the app throws for bare GET `/` first' });
    fail(`static route ${route} returned HTTP ${res.status}${detail}`);
  }
  // The page lands under both spellings it is reachable as (tools/snapshot-paths.mjs):
  // `/docs/guide` from the flat file, `/docs/guide/` from the folder one. Under
  // Cloudflare's default `html_handling` a single spelling would answer the other
  // with a 307, where PHP answers 200 for both.
  const files = snapshotFiles(route, file);
  const written = files.map((f) => writePage(f, res.body));
  console.log(
    `• static ${route} -> public/${files.join(' + public/')} (${written[0].bytes} bytes, ${written.reduce((n, w) => n + w.fixed, 0)} URL(s) made relative)`
  );
  const staticVariants = routeIdsForUri(route);
  for (const variant of (staticVariants.length ? staticVariants : [route])) {
    if (otherMethods(variant).length) partials.push(variantEntry(variant, { methods: otherMethods(variant) }));
  }
}

// 3b. auto-snapshot: clean GET routes appear on the edge on the next deploy
for (const route of routes) {
  const uri = routeUriOf(route);
  if (handled.has(uri)) continue;
  const skip = snapshotSkip(route);
  if (skip) {
    needsPort.push(variantEntry(route, { reason: skip }));
    continue;
  }
  const others = otherMethods(route);
  const res = prerender(uri);
  if (willWriteSnapshot(res)) {
    const files = snapshotFiles(uri);
    const written = files.map((f) => writePage(f, res.body));
    if (!snapshots.includes(uri)) snapshots.push(uri);
    console.log(
      `• snapshot ${routeLabelOf(route)} -> public/${files.join(' + public/')} (${written[0].bytes} bytes, ${written.reduce((n, w) => n + w.fixed, 0)} URL(s) made relative)`
    );
    if (others.length) partials.push(variantEntry(route, { methods: others }));
  } else if (res.status >= 200 && res.status < 300) {
    needsPort.push(variantEntry(route, { reason: RUNTIME_REASONS.nonHtml(res.status, res.content_type) }));
  } else {
    const to = res.location ? ` -> ${res.location}` : '';
    const why = res.error ? `: ${res.error}` : '';
    needsPort.push(variantEntry(route, { reason: RUNTIME_REASONS.http(res.status, to, why) }));
  }
}

// ---------- 2b. runtime config (compiled HTTP kernel) ----------
// kernel/http.mjs reads a FLAT dotted config. Anything the compiled rung cannot
// honour fails the build here instead of producing a silently-degraded worker.
console.log('• dumping runtime config via `tools/config-dump.mjs`');
let runtimeConfig;
try {
  const raw = execFileSync(process.execPath, [join(pkgDir, 'tools', 'config-dump.mjs'), ...configGroups], {
    cwd: appDir,
    env: childEnv(),
    maxBuffer: 1 << 24,
  }).toString('utf8');
  try {
    runtimeConfig = deserializeOrdered(raw);
  } catch {
    const tail = redactSecrets(
      raw.trim() ? raw.trim().split('\n').slice(-15).map((l) => '    ' + l).join('\n') : '    (empty)'
    );
    note({
      severity: BLOCK,
      area: 'config',
      cause: 'runtime config dump failed — config-dump.mjs did not return the JSON config',
      fix: 'the dump error below is the cause; check APP_KEY, session.driver, and config file validity',
    });
    fail(
      'config dump failed — config-dump.mjs did not return the JSON runtime config\n' +
      '  dump output:\n' + tail
    );
  }
} catch (e) {
  const msg = redactSecrets(String(e.stderr || e.message || '').trim().slice(0, 800));
  note({
    severity: BLOCK,
    area: 'config',
    cause: 'runtime config dump failed' + (msg ? ': ' + msg : ''),
    fix: 'check APP_KEY, session.driver, and config file validity; ensure required keys are present and valid JSON',
  });
  fail('config dump failed: ' + msg);
}
{
  const problems = [];
  const problem = (cause, fix) => { problems.push(cause); note({ route: null, area: 'config', severity: BLOCK, cause, fix }); };
  for (const group of configGroups) {
    const present = Object.keys(runtimeConfig).some((k) => k === group || k.startsWith(group + '.'));
    if (!present) problem(
      `registry.json "config" declares the group '${group}' but config/${group}.php dumped nothing — ` +
        'the compiled code would read null; fix the group name or the config file'
    );
  }
  if (runtimeAppKey && !/^base64:[A-Za-z0-9+/]{43}=$/.test(runtimeConfig['app.key'] ?? '')) {
    problem(
      'the runtime APP_KEY build requires a Laravel AES-256 APP_KEY',
      'use a base64 key generated by php artisan key:generate (or pass --inline-app-key to embed it)'
    );
  }
  if (!runtimeConfig['app.key']) problem('app.key is empty', 'build.mjs auto-generates APP_KEY into .env when absent — if you see this, .env has APP_KEY= with no value; set it to the output of `node -e "console.log(\'base64:\',require(\'crypto\').randomBytes(32).toString(\'base64\'))"`');
  const driver = runtimeConfig['session.driver'];
  if (driver !== 'database' && driver !== 'cookie') {
    problem(`session.driver '${driver}' is not supported by the compiled rung (database/cookie only)`);
  }
  if (runtimeConfig['session.encrypt']) {
    problem('SESSION_ENCRYPT=true (EncryptedStore) is not supported by the compiled rung yet');
  }
  if (runtimeConfig['cookies.serialize']) {
    problem('EncryptCookies::$serialize must be false (cookie serialization is not ported)');
  }
  if ((runtimeConfig['hashing.driver'] || 'bcrypt') !== 'bcrypt') {
    problem(`hashing.driver '${runtimeConfig['hashing.driver']}' is not supported (bcrypt only)`);
  }
  const guardVerdict = evaluateGuardConfig(runtimeConfig, portedDrivers);
  if (guardVerdict.problems.length) problem(guardProblemMessage(guardVerdict.problems));
  // A driver the app ports: the compiled rung delegates it to app-supplied JS,
  // so the divergence risk moves to that file — say so, and point at the proof.
  for (const guard of guardVerdict.notes) {
    note({
      route: null,
      area: 'config',
      severity: DECLARED,
      cause: guard.cause,
      fix: guard.fix,
    });
  }
  // A ported driver no guard uses is a typo, not a protection.
  for (const guardDriver of guardVerdict.unused) {
    console.log(
      `  ! registry.json "guards" ports the driver '${guardDriver}' but no auth.guards entry uses it`
    );
  }
  if (problems.length) {
    fail('unsupported runtime config (the compiled rung would diverge from PHP):\n  - ' + problems.join('\n  - '));
  }
  const appKey = String(runtimeConfig['app.key']);
  const emittedConfig = runtimeAppKey
    ? redactConfigSecret({ ...runtimeConfig, 'app.key': null, 'auth.hash_key': null }, appKeySpellings(appKey))
    : runtimeConfig;
  writeFileSync(
    join(dist, 'src', 'config.generated.mjs'),
    GENERATED_BANNER + '\n' + configModuleSource(emittedConfig)
      + (runtimeAppKey ? '\nexport const requiresAppKeyBinding = true;\n' : '')
  );
  if (runtimeAppKey) console.log('  -> the Worker reads APP_KEY from its runtime secret binding');
  console.log(`  -> dist/src/config.generated.mjs (session: ${driver}, guard: ${runtimeConfig['auth.defaults.guard']})`);

  // The guard ports (registry.json → "guards"): static imports, so the bundle
  // carries exactly the drivers the app declared — and a Worker can have no
  // dynamic import it cannot see. Empty when the app ports no driver.
  writeFileSync(join(dist, 'src', 'guard-ports.generated.mjs'), guardPortsModuleSource(guardEntries));
  if (guardEntries.length) {
    console.log(`  -> dist/src/guard-ports.generated.mjs (${guardEntries.map(([d]) => d).join(', ')})`);
  }
}

// The CORS paths (config/cors.php): HandleCors adds the CORS headers to the
// responses of the paths it matches, and answers the preflight with a 204.
// The compiled worker does not add the CORS headers, so the routes under a
// CORS path are skipped (a silent answer without the headers would break the
// browser's CORS - a divergence the build must not ship).
const corsPaths = (() => {
  const raw = runtimeConfig['cors.paths'];
  if (!raw || typeof raw !== 'object') return [];
  const out = [];
  for (const value of Object.values(raw)) {
    if (Array.isArray(value)) {
      for (const p of value) if (typeof p === 'string') out.push(p);
    } else if (typeof value === 'string') {
      out.push(value);
    }
  }
  return out;
})();
// Laravel matches CORS paths with `$request->is($pattern)` -> Str::is(): '*'
// matches any run of characters ANYWHERE in the pattern (full match), on the
// slash-trimmed path. `fullUrlIs()` is path-only too unless the pattern carries
// a scheme/host, which no sane cors.paths entry does.
const corsPathFor = (uri) => {
  const path = String(uri == null ? '' : uri).replace(/^\/+/, '').replace(/\/+$/, '');
  for (const pattern of corsPaths) {
    const p = pattern === '/' ? '/' : String(pattern).replace(/^\/+/, '').replace(/\/+$/, '');
    const re = new RegExp('^' + p.split('*').map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    if (re.test(path)) return pattern;
  }
  return null;
};

// The routes that dispatch a queued job, the pushed job classes, why a class
// did not compile and the compiled set, plus the cron triggers the schedule
// produced: the queue check at the end reads all of them.
const queuePushes = [];
// The job FQCN(s) the emitted handlers push (`{ route, job }`). The cron drain
// (src/worker.mjs) builds its handler map from the COMPILED classes, so a push
// of a job the class compiler refused is a job that can never run - the queue
// check at the end reads this list as well as `queuePushes`.
const queueJobs = [];
// Why a class did not compile (FQCN -> message): the queue check names the
// class compiler's own reason instead of a generic one.
const queueClassErrors = new Map();
// The FQCNs the class compiler produced (exactly the drain's handler map).
let compiledClassFqcns = new Set();
let cronTriggers = [];

// ---------- 3b-bis. the app's schedule -> Cloudflare Cron Triggers ----------
// The edge cannot run an artisan command, but it can *trigger* it: the schedule
// becomes a cron trigger (the padanan — Free allows 5 triggers per account) and
// the due event is queued for the app runtime that still exists.
{
  console.log('• dumping the app schedule via `tools/schedule-dump.mjs`');
  let schedule = { events: [] };
  try {
    // spawnSync, not execFileSync: the dump reports its own limits on STDERR
    // (its stdout is the PHP oracle's byte-compared JSON and cannot carry a
    // note) — e.g. `->lastDayOfMonth()` bakes the BUILD month's last day into
    // the trigger forever (audit #808). execFileSync would discard that stderr
    // on a successful exit: a warning nobody prints is not a warning.
    const r = spawnSync(process.execPath, [join(pkgDir, 'tools', 'schedule-dump.mjs')], {
      cwd: appDir,
      env: childEnv(),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (r.error) throw r.error;
    if (r.status !== 0) throw Object.assign(new Error(`schedule-dump.mjs exited with status ${r.status}`), { stderr: r.stderr });
    const warn = String(r.stderr || '').trim();
    if (warn) console.log(warn.split('\n').map((l) => '  ' + l).join('\n'));
    schedule = JSON.parse(String(r.stdout || '').toString('utf8'));
  } catch (e) {
    const detail = redactSecrets(String(e.stderr || e.message || '').trim().slice(0, 300));
    console.log(`  schedule dump failed — the artifact ships an empty schedule: ${detail.slice(0, 200)}`);
    // A schedule that failed to compile is a missing cron trigger: the build
    // must say so in the verdict, not only in scrollback.
    note({
      route: null,
      severity: BLOCK,
      cause: `the schedule did not compile (${detail})`,
      fix: 'the edge ships no cron triggers until schedule-dump succeeds — run `node tools/schedule-dump.mjs` alone to see the full error',
    });
  }
  const events = Array.isArray(schedule.events) ? schedule.events : [];
  writeFileSync(
    join(dist, 'src', 'schedule.generated.mjs'),
    GENERATED_BANNER + '\n' +
      'export const events = ' + JSON.stringify(events, null, 2) + ';\n' +
      'export default { events };\n'
  );
  // The Cloudflare cron trigger list (5 triggers per account on Free). A trigger
  // is evaluated in UTC, but a Laravel event is a WALL-CLOCK expression in the
  // app's timezone (Laravel copies `config('app.timezone')` onto every event), so
  // the expression is mapped onto its UTC instants — see tools/schedule-utc.mjs
  // for why a verbatim copy silently never fires for a non-UTC app.
  const mapped = events
    .filter((e) => e && e.cron_triggerable && e.expression)
    .map((e) => ({ event: e, ...utcTriggersFor(e.expression, e.timezone) }))
    .filter((m) => m.trigger);
  const uniqueTriggers = [...new Set(mapped.map((m) => m.trigger))];
  cronTriggers = uniqueTriggers;
  for (const m of mapped) {
    if (m.strategy === 'shifted' && m.event.timezone) {
      console.log(`  -> ${m.event.name}: ${m.event.expression} in ${m.event.timezone} -> UTC trigger ${m.trigger}`);
    }
  }
  // The shifted/per-minute findings are built by `tools/schedule-gaps.mjs`, so
  // their shape is pinned by tools/tests/schedule-gaps.test.mjs.
  for (const f of shiftedTriggerFindings(mapped)) note(f);
  writeFileSync(
    join(dist, 'cron.json'),
    JSON.stringify(
      {
        crons: uniqueTriggers,
        events: events.map((e) => {
          const m = mapped.find((x) => x.event === e);
          return { name: e.name, expression: e.expression, timezone: e.timezone ?? null, trigger: m ? m.trigger : null };
        }),
      },
      null,
      2
    ) + '\n'
  );
  const notTriggerable = events.filter((e) => e && !e.cron_triggerable);
  console.log(
    `  -> dist/src/schedule.generated.mjs (${events.length} event(s), ${uniqueTriggers.length} cron trigger(s))`
  );
  if (uniqueTriggers.length) {
    console.log(
      `  -> dist/cron.json (add the crons to wrangler.jsonc: {"triggers":{"crons":[${uniqueTriggers
        .map((c) => JSON.stringify(c))
        .join(', ')}]}})`
    );
  }
  // An event the build cannot express as a cron trigger is SHIPPED (it is in
  // `schedule.generated.mjs`) but never fires at the edge. That is a DECLARED gap
  // that has to reach the verdict — `tools/schedule-gaps.mjs` builds the finding
  // (tools/tests/schedule-gaps.test.mjs pins it), the `console.log` below only
  // keeps the build log readable.
  for (const e of notTriggerable) {
    console.log(`     ! ${e.name}: ${e.reason || 'not triggerable at the edge'}`);
  }
  for (const f of notTriggerableFindings(events)) note(f);
  // Fail-closed scheduler readiness: the Worker can trigger cron and enqueue
  // due-event metadata to env.QUEUE, but it cannot execute Laravel event
  // callbacks / artisan commands or enforce withoutOverlapping/onOneServer.
  // A non-empty schedule therefore BLOCKS unless registry.json explicitly
  // acknowledges an external consumer; even then the verdict stays DECLARED
  // (and a producer binding without a consumer is named, never silently OK).
  {
    const queues = readWranglerQueues(appDir);
    const ack = scheduleAcknowledgement(registry);
    const schedFindings = schedulePolicyFindings({ events, queues, ack });
    for (const f of schedFindings) note(f);
    const blockingSchedule = schedFindings.find((f) => f.severity === BLOCK);
    if (blockingSchedule) {
      fail(blockingSchedule.cause + '\n  fix: ' + blockingSchedule.fix);
    }
    for (const f of schedFindings) {
      if (f.severity === DECLARED) console.log(`  ! schedule: ${f.cause}`);
    }
  }
}

// Eloquent auth providers name their model as a string; the compiled rung needs the
// generated Model class, so those FQCNs are always dumped into models.generated.mjs.
const authProviderFqcns = Object.entries(runtimeConfig)
  .filter(([k, v]) => k.startsWith('auth.providers.') && v && v.driver === 'eloquent' && typeof v.model === 'string')
  .map(([, v]) => v.model);
const authUserFqcn = defaultAuthUserModel(runtimeConfig);

// ---------- 3c. compile view controllers ----------
// The route → module name lives in one place (`tools/route-slug.mjs`), shared
// with the routes-dump collision check and the port scaffolder: three copies of
// this rule had drifted into `|| 'home'`, which refuses any app that declares
// both `/` and `/home`.
//
// #366: the collision check must be CASE-INSENSITIVE. The scanner's own check
// sees the URIs as PHP declares them, but `route:list` (reporting the *matched
// pattern*) is what the build writes modules for — and Windows/macOS
// filesystems are case-insensitive, so `/Posts` and `/posts` would otherwise
// land on one `posts.mjs` and both URLs would be served by whichever handler was
// written last. `slugifyRoute` lowercases both, which is exactly the invariant
// (it never produces an uppercase character, so nothing loses information).
{
  const owner = new Map();
  for (const route of routes) {
    const slug = controllerModuleBase(route);
    const prior = owner.get(slug);
    if (prior !== undefined && prior !== route) {
      fail(
        'the routes ' + JSON.stringify(routeLabelOf(prior)) + ' and ' + JSON.stringify(routeLabelOf(route)) +
          ' both compile to the controller module "' + slug + '.mjs" — the build would write one handler over the other and serve both URLs from it' +
          '\n  fix: rename one route, or declare one of them in registry.json (port/ignore) if the app is not yours to rename'
      );
    }
    owner.set(slug, route);
  }
}

// Does the app bind a Cloudflare product under a given name? `product` is the
// wrangler key ('r2_buckets' | 'd1_databases' | 'queues' etc.).
// wrangler.jsonc is JSONC: comments, trailing commas and a BOM are all legal,
// and JSON.parse rejects every one of them (`{"a":1,}` and a BOM both throw —
// verified against tools/jsonc.mjs on those inputs). A rejected parse answered
// `false` for EVERY product, so the `d1_databases`/`r2_buckets` notes fired for
// apps that did bind them. The project's own reader is the authority — the same
// one `deploy` edits — so the source-aware AST is turned back into plain data.
// `jsoncValue` lives in `tools/wrangler-crons.mjs` (imported above), which pins
// it against `tools/jsonc.mjs` in tools/tests/wrangler-crons.test.mjs.

// The app's wrangler.jsonc as plain data, or null when there is none or it does not
// parse. The read lives here once: both the binding check below and the assets check
// after it answer the same question about the same file.
function readWranglerJsonc(appRoot) {
  const jsonc = join(appRoot, 'wrangler.jsonc');
  if (!existsSync(jsonc)) return null;
  try {
    return jsoncValue(parseJsonc(readFileSync(jsonc, 'utf8')));
  } catch {
    /* a wrangler.jsonc we cannot parse is not a config we can rely on */
    return null;
  }
}

// Does the app ask the ASSETS layer to serve `public/404.html`? Cloudflare serves the
// nearest `404.html` with a 404 status for a request that matches no asset only when
// `assets.not_found_handling` says so ("Static Site Generation (SSG) and custom 404
// pages"); the build writes the file, the app owns the switch in its own config.
function servesCustom404(appRoot) {
  const cfg = readWranglerJsonc(appRoot);
  if (cfg && cfg.assets && typeof cfg.assets === 'object') {
    if (cfg.assets.not_found_handling === '404-page') return true;
  }
  const toml = join(appRoot, 'wrangler.toml');
  if (existsSync(toml)) {
    try {
      const text = stripTomlComments(readFileSync(toml, 'utf8'));
      const assets = text.split(/^\s*\[assets\]\s*$/m)[1] || '';
      return /^\s*not_found_handling\s*=\s*["']404-page["']/m.test(assets.split(/^\s*\[/m)[0]);
    } catch {
      /* ignore */
    }
  }
  return false;
}

function hasBinding(appRoot, product, name) {
  const cfg = readWranglerJsonc(appRoot);
  if (cfg) {
    // `d1_databases` and `r2_buckets` are arrays of `{ binding, ... }`;
    // Queues nests its bindings instead —
    // {"queues":{"producers":[{"queue":"...","binding":"QUEUE"}]}}
    // (docs/queues/configuration/configure-queues). Reading `cfg.queues` as
    // an array answered `false` no matter what the app bound, so the
    // schedule note below fired for every app with cron triggers.
    const list = product === 'queues' ? cfg.queues && cfg.queues.producers : cfg[product];
    if (Array.isArray(list) && list.some((b) => b && b.binding === name)) return true;
  }
  const toml = join(appRoot, 'wrangler.toml');
  if (existsSync(toml)) {
    try {
      const text = readFileSync(toml, 'utf8');
      // Every [[product]] block (up to the next table): does one bind the name?
      // Same divergence as the JSON above: `[[d1_databases]]`/`[[r2_buckets]]`
      // bind directly, Queues binds through `[[queues.producers]]`.
      const table = product === 'queues' ? 'queues.producers' : product;
      return text
        .split(new RegExp('\\[\\[' + table.split('.').join('\\.') + '\\]\\]'))
        .slice(1)
        .some((b) => new RegExp('binding\\s*=\\s*"' + name + '"').test(b.split(/\n\s*\[/)[0]));
    } catch {
      /* ignore */
    }
  }
  return false;
}

mkdirSync(join(dist, 'src', 'controllers'), { recursive: true });
mkdirSync(join(dist, 'src', 'views'), { recursive: true });
mkdirSync(join(dist, 'src', 'contexts'), { recursive: true });

// ---------- Blade compilation: blade2php is the authority ----------
// `blade2php` is the standalone compiler this package depends on (one-way: it
// knows nothing about laravel-workers). It emits the bytes Illuminate's
// BladeCompiler emits, so the transpiler's input contract is unchanged.
//
// compile-view.php still runs: it ALSO captures the view's runtime context
// (config, routes, vite, urls) by booting the app, and that capture is what
// the static-discovery phase replaces. The split is therefore PHP for the
// context, blade2php for the template.
//
// PHP's compiled output is kept as the ORACLE, not the product: a divergence
// or a blade2php failure is recorded as a blocking finding and the build falls
// back to the PHP bytes, so no build ever ships worse output than it did
// before the seam existed. LW_BLADE_JS=0 opts out entirely.
const bladeLaravel = (() => {
  try {
    const req = JSON.parse(readFileSync(join(appDir, 'composer.json'), 'utf8')).require?.['laravel/framework'] ?? '';
    const m = /(\d+)/.exec(String(req));
    return m ? m[1] : null;
  } catch {
    return null; // no composer.json / no constraint: blade2php's own default
  }
})();
// The EXACT framework version from composer.lock (no boot, no vendor). Laravel
// changed bytes WITHIN a major — the view-data filter switched in v11.43.0 —
// so apps pinned to an older 11.x would diverge on every include if only the
// major reached blade2php.
const bladeInstalled = (() => {
  try {
    const lock = JSON.parse(readFileSync(join(appDir, 'composer.lock'), 'utf8'));
    const pkgs = [...(lock.packages || []), ...(lock['packages-dev'] || [])];
    const fw = pkgs.find((p) => p && p.name === 'laravel/framework');
    return fw && fw.version ? String(fw.version).replace(/^v/, '') : null;
  } catch {
    return null;
  }
})();

const bladeOff = process.env.LW_BLADE_JS === '0';
const blade = { checked: 0, diverged: 0, failed: 0 };

// The first byte where two compilations differ, for a message that locates the
// divergence instead of just announcing it.
const firstDiff = (a, b) => {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : limit;
};

// The `<x-...>` component tags in a Blade source, in first-seen order and
// without duplicates. A `<x-slot>` / `</x-slot>` pair is the component SLOT
// syntax, not a component of its own — only the opening tag of another name
// counts. The tag name can carry dots (`<x-forms.input>`) and a `::` namespace
// prefix (`<x-admin::alert>`); both are kept whole so the message names what the
// author wrote.
function viewComponentTags(sourcePath) {
  if (typeof sourcePath !== 'string' || !existsSync(sourcePath)) return [];
  let source;
  try {
    source = readFileSync(sourcePath, 'utf8');
  } catch {
    return [];
  }
  const seen = new Set();
  for (const m of source.matchAll(/<\s*x-([A-Za-z0-9][A-Za-z0-9._:-]*)/g)) {
    const name = m[1];
    if (name === 'slot') continue;
    seen.add(name);
  }
  return [...seen];
}
// How a component tag reads in a message: `<x-name>`. Three sites print the
// list (the route-view skip, the wave skip's reason and its console line) — one
// copy, so the display form cannot drift.
const formatComponentTags = (tags) => tags.map((t) => '<x-' + t + '>').join(', ');

function bladeCompile(dump, label, opts = {}) {
  if (bladeOff || !hasCompiledPhp(dump)) return 'skipped';
  if (typeof dump.path !== 'string' || !existsSync(dump.path)) return 'skipped';
  let out;
  try {
    out = compileView(readFileSync(dump.path, 'utf8'), {
      laravel: bladeLaravel ?? undefined,
      installed: bladeInstalled ?? undefined,
      app: appDir,
      path: dump.path,
    });
  } catch (e) {
    blade.failed++;
    const cause = `blade2php could not compile ${label}: ${e.code ? e.code + ' ' : ''}${e.message}`;
    console.error('  ! ' + cause);
    note({ severity: opts.soft ? DECLARED : BLOCK, area: 'view', cause, fix: 'report it with the view source; until then this view builds with the PHP compiler' });
    return 'failed';
  }
  blade.checked++;
  const at = firstDiff(out.compiled, dump.compiled);
  if (at >= 0) {
    blade.diverged++;
    const around = (s) => s.slice(Math.max(0, at - 60), at + 60).replace(/\s+/g, ' ');
    const cause =
      `blade2php diverged from Laravel for ${label} at byte ${at} ` +
      `(blade2php: "${around(out.compiled)}" | Laravel: "${around(dump.compiled)}")`;
    console.error('  ! ' + cause);
    // #312: an app that OVERRIDES Blade's compilation (a custom compiler that
    // rewrites `@include`/`$__env->make()` into its own helper — BookStack's
    // theming does exactly this) makes blade2php diverge for EVERY view that
    // goes through the override. For an ERROR view that is not fatal: the
    // status-only page is a faithful fallback, so the divergence is DECLARED
    // (documented gap) and the view is skipped from the registry rather than
    // stopping the whole build. For a route view the divergence stays BLOCK:
    // shipping a body that differs from Laravel is a silent divergence.
    note({
      severity: opts.soft ? DECLARED : BLOCK,
      area: 'view',
      cause,
      fix: opts.soft
        ? 'the app customises Blade compilation for this error view; the compiled rung serves the status-only page for it instead — port the view or accept the difference'
        : 'report it with the view source; until then this view builds with the PHP compiler',
    });
    return 'diverged';
  }
  // Byte-identical: the dump already holds exactly what blade2php produced, so
  // rewriting it would be pointless I/O. The check is the value here — it is
  // what lets the PHP compiler be deleted from this path later.
  return 'ok';
}

// Track E (transpile-batch): the transpiler is pure JS, so spawning
// `node compiler/bin/transpile.mjs` per view was process overhead only.
// Same code as the CLI, same bytes — the CLI stays for standalone debugging.
const transpileToModule = (dumpPath, viewModulePath) => {
  let data;
  try {
    data = JSON.parse(readFileSync(dumpPath, 'utf8'));
  } catch (e) {
    throw new Error(JSON.stringify([{ code: 'LW004', message: 'cannot read input: ' + (e.message || e), line: 0, column: 0, hint: '' }]));
  }
  if (typeof data.compiled !== 'string') {
    throw new Error(JSON.stringify([{ code: 'LW004', message: 'no .compiled string in JSON', line: 0, column: 0, hint: '' }]));
  }
  const viewDataKinds = data.viewDataKinds && typeof data.viewDataKinds === 'object' ? data.viewDataKinds : null;
  const { code, errors } = transpile(data.compiled, { viewDataKinds, view: true });
  if (errors && errors.length) throw new Error(JSON.stringify(errors));
  const tmp = viewModulePath + '.tmp-' + process.pid;
  writeFileSync(tmp, code, 'utf8');
  renameSync(tmp, viewModulePath);
};

// Read one dump, run the pure-JS Blade check, and emit the view + context
// modules. The manifest pass below uses this for the dependency closure that
// compile-view.php just compiled in the same boot.
// The kinds of the view data (the pagination view receives a paginator): the
// transpiler needs them to allow the method calls, so they are stamped into the
// dump before it is transpiled. Two sites reach it (the manifest pass and the
// wave loop) — one copy, so the stamp cannot drift.
const stampViewDataKinds = (dump, dumpPath, kinds) => {
  if (!kinds) return;
  dump.viewDataKinds = kinds;
  writeFileSync(dumpPath, JSON.stringify(dump));
};
// A dump is usable only when it carries the compiled PHP string. Three sites
// read a dump and must agree on that definition — one copy, so it cannot drift.
const hasCompiledPhp = (dump) => !!dump && typeof dump.compiled === 'string';
const emitViewModule = (view, dumpPath, viewModulePath, viewDataKinds) => {
  const dump = JSON.parse(readFileSync(dumpPath, 'utf8'));
  if (!hasCompiledPhp(dump)) {
    throw new Error('compile-view produced no compiled PHP');
  }
  bladeCompile(dump, view);
  stampViewDataKinds(dump, dumpPath, viewDataKinds);
  transpileToModule(dumpPath, viewModulePath);
  writeContextModule(view, dump.context);
  return dump;
};

// Track E (compile-view-batch): compile-view.php boots the whole framework per
// call; --batch runs the identical single-view steps for every job in ONE boot.
// A failed job leaves its dump unwritten and reports `view <name>: <error>` on
// stderr; every other job still writes its dump. The batch exits 1 if any job
// failed, but the dumps it did write are the per-view signal below.
const viewJobs = [];
let lastViewManifest = null;
const runViewJobs = (opts = {}) => {
  if (!viewJobs.length) return '';
  const jobsPath = join(cacheDir, 'view-jobs.json');
  const manifestPath = join(cacheDir, 'view-manifest.json');
  mkdirSync(cacheDir, { recursive: true });
  // The phase plan, not a bare wave: `recursive` lets compile-view.php walk
  // the compiled `make('...')` dependency closure in the same boot. The old
  // shape (an array) remains accepted by the tool for standalone callers.
  writeFileSync(
    jobsPath,
    JSON.stringify({
      jobs: viewJobs,
      outDir: cacheDir,
      recursive: opts.recursive === true,
      manifest: manifestPath,
    })
  );
  rmSync(manifestPath, { force: true });
  lastViewManifest = null;
  let stderr = '';
  try {
    execFileSync(PHP, [join(pkgDir, 'tools', 'compile-view.php'), '--batch', jobsPath], {
      cwd: appDir,
      env: childEnv(),
      maxBuffer: 1 << 28,
    });
  } catch (e) {
    stderr = String(e.stderr || e.stdout || e.message || '');
  } finally {
    rmSync(jobsPath, { force: true });
    try {
      lastViewManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      lastViewManifest = null;
    }
  }
  viewJobs.length = 0;
  // Livewire's component-only Blade guards are not part of the edge's reference
  // compile (compiler/src/livewire-markers.mjs): drop them before any reader
  // compares `blade2php`'s output against the dump or transpiles it. A no-op for
  // an app without Livewire.
  const lwDumps = normalizeViewDumpFiles(cacheDir);
  if (lwDumps.guards) {
    console.log(
      `  -> Livewire's component-only Blade markers dropped from ${lwDumps.files} reference compile(s) — ` +
        'the edge never renders inside a Livewire component'
    );
  }
  return stderr;
};
// The batch's error line for one view (`view <name>: <error>`), or the tail of
// whatever killed the whole batch (a boot crash writes no per-view lines).
const viewJobError = (stderr, name) => {
  const prefix = `view ${name}: `;
  const line = String(stderr || '').split(/\r?\n/).find((l) => l.startsWith(prefix));
  if (line) return line.slice(prefix.length);
  return String(stderr || '').trim().split('\n').slice(-4).join(' / ');
};

const controllerByRoute = new Map();

// ---------- 3x. route views + error views, compiled in ONE boot ----------
// The jobs are collected here (collection is pure filesystem + route state);
// the loops below only read the dumps a single --batch run left behind. A
// dump the batch did not write = that view's `view <name>: ...` error line.
const errorViewDir = join(appDir, 'resources', 'views', 'errors');
const appErrorCodes = existsSync(errorViewDir)
  ? readdirSync(errorViewDir)
      .filter((f) => f.endsWith('.blade.php'))
      .map((f) => f.replace(/\.blade\.php$/, ''))
      .sort()
  : [];
// The framework's error views EXTEND `errors::minimal`, which extends
// `errors::layout`: the whole closure compiles, so the layout is in the list.
const frameworkErrorCodes = [
  '401', '402', '403', '404', '419', '429', '500', '503',
  'layout', 'minimal',
];
const errorViewCodes = [...new Set([...appErrorCodes, ...frameworkErrorCodes])].sort();
// Which of the codes come from the framework (the app did not override them):
// their view NAME is the namespaced one.
const frameworkOnly = new Set(errorViewCodes.filter((c) => !appErrorCodes.includes(c)));
const errorViewImports = [];
const errorViewCases = [];
mkdirSync(cacheDir, { recursive: true });

const viewJobSeen = new Set();
const queueViewJob = (name, out, uri) => {
  if (viewJobSeen.has(out)) return; // two routes, one view: the last URI wins,
  viewJobSeen.add(out);             // exactly like the per-view dumps did
  rmSync(out, { force: true });     // a dump from a previous build must not pass for this one
  viewJobs.push({ name, out, uri });
};
for (const [route, view] of viewMap) queueViewJob(view, join(cacheDir, view + '.compiled.json'), route);
for (const code of errorViewCodes) {
  const viewName = frameworkOnly.has(code) ? 'errors::' + code : 'errors.' + code;
  queueViewJob(viewName, join(cacheDir, 'errors.' + code + '.compiled.json'), '/');
}
const viewStderr = runViewJobs({ recursive: true });

// The tail both transpile failures end with: point the reader at the standalone
// transpiler for the full error. One copy — the two sites differ in what they
// were transpiling, not in how to debug it.
const transpileFailHint = (dumpPath) =>
  '  the compiler refuses what it cannot port — run it standalone for the full error:\n' +
  `    node compiler/bin/transpile.mjs ${dumpPath} --json`;

for (const [route, view] of viewMap) {
  const slug = slugifyRoute(routeUriOf(route));
  const viewRouteIds = routeIdsForUri(route);
  const viewTargets = viewRouteIds.length ? viewRouteIds : [route];
  const dumpPath = join(cacheDir, view + '.compiled.json');
  console.log(`compiling view ${view} for ${route}`);
  if (!existsSync(dumpPath)) {
    // A view that fails to compile must land in the verdict, not only in
    // scrollback: the route would otherwise ship with no handler at all.
    const detail = redactSecrets(viewJobError(viewStderr, view));
    console.log(`  view ${view}: compile FAILED — ${detail.slice(0, 300)}`);
    for (const key of viewTargets) {
      needsPort.push(variantEntry(key, { reason: `the view for ${route} did not compile (${view}): ${detail.slice(0, 200)}` }));
    }
    continue;
  }
  const dump = JSON.parse(readFileSync(dumpPath, 'utf8'));
  if (!hasCompiledPhp(dump)) fail('compile-view produced no compiled PHP for ' + route);

  bladeCompile(dump, route);

  // #721: a `<x-...>` component is documented as a port (README "Blade components
  // stay a port"). Laravel's own compiled PHP for one carries the framework
  // plumbing (`$attributes instanceof Illuminate\View\ComponentAttributeBag`),
  // and the transpiler refuses that operator — the route used to skip with
  // `LW002 unsupported operator instanceof` pointing at GENERATED bytes, which
  // sends the reader hunting an `instanceof` they never wrote. Refuse at the
  // source instead, naming the component.
  const componentTags = viewComponentTags(dump.path);
  if (componentTags.length) {
    const list = formatComponentTags(componentTags);
    console.log(`  view ${view}: skipped — Blade component(s) ${list} (components stay a port)`);
    for (const key of viewTargets) {
      needsPort.push(variantEntry(key, {
        reason:
          `the view for ${route} (${view}) uses Blade component(s) ${list} — a component renders through ` +
          '`$__env->startComponent()`, which the compiled rung does not implement; write a port for this route',
      }));
    }
    continue;
  }

  // The module NAME goes through viewFileName(): the error views below are
  // written as `errors.<code>.mjs`, and two different view names that sanitize
  // to the same file (`errors.404` and `errors/404`) must stop the build
  // instead of one silently overwriting the other.
  const viewModulePath = join(dist, 'src', 'views', viewFileName(view) + '.mjs');
  try {
    transpileToModule(dumpPath, viewModulePath);
  } catch (e) {
    // A transpiler refusal used to escape here as a raw stack dump with NO
    // READINESS block. fail() keeps the invariant: verdict first, staging thrown.
    const detail = String(e.message || '').trim().split('\n').slice(-4).join(' / ');
    fail(
      `transpiling the view for ${route} failed (${view}): ${detail}\n` +
        transpileFailHint(dumpPath)
    );
  }

  writeContextModule(view, dump.context);

  const controllerPath = join(dist, 'src', 'controllers', slug + '.mjs');
  writeFileSync(
    controllerPath,
    [
      "import main from '../views/" + viewFileName(view) + ".mjs';",
      "import context from '../contexts/" + viewFileName(view) + ".mjs';",
      "import { buildRt } from '../runtime/rt-from-context.mjs';",
      "import { html } from '../../kernel/response.mjs';",
      '',
      'export default async function handle(ctx, env) {',
      '  const rt = buildRt(context, { strict: true, db: env && env.DB ? env.DB : null, http: ctx });',
      '  await main(rt);',
      '  return html(rt.__output);',
      '}',
      '',
        ].join('\n')
  );

  for (const key of viewTargets) controllerByRoute.set(key, slug);
  console.log(`  -> dist/src/controllers/${slug}.mjs`);
}

// ---------- 3c1. compile error views ----------
// Laravel renders `errors::<code>`: the app's resources/views/errors/<code>
// when it exists, else the FRAMEWORK's own view
// (vendor/laravel/framework/src/Illuminate/Foundation/Exceptions/views - the
// Handler registers that namespace per render, RegisterErrorViewPaths). Both
// are Blade, so both compile here; a status with neither keeps the
// status-only page (and the shadow reports it as a divergence).
if (errorViewCodes.length) {
  console.log(`• error views: compiling ${errorViewCodes.length} (${errorViewCodes.join(', ')})`);
  mkdirSync(join(dist, 'src', 'views'), { recursive: true });
  mkdirSync(join(dist, 'src', 'contexts'), { recursive: true });
  for (const code of errorViewCodes) {
    const viewName = frameworkOnly.has(code) ? 'errors::' + code : 'errors.' + code;
    // The name the compiled Blade calls back (`$__env->make('errors::minimal')`)
    // and the name the renderer keys on differ for the framework views: the
    // runtime registry uses the `errors::<name>` form the source writes.
    const registryName = frameworkOnly.has(code) ? 'errors::' + code : viewName;
    const dumpPath = join(cacheDir, 'errors.' + code + '.compiled.json');
    console.log(`  compiling error view ${viewName}`);
    if (!existsSync(dumpPath)) {
      const detail = redactSecrets(viewJobError(viewStderr, viewName));
      note({
        severity: BLOCK,
        area: 'view',
        cause: `error view ${viewName} failed to compile: ${detail.slice(0, 300)}`,
        fix: `check the view source compiles; ensure compile-view.php can write its cache output (${relPath(dumpPath)})`,
      });
      fail('compile-view failed for ' + code + ': ' + detail.slice(0, 800));
    }
    const dump = JSON.parse(readFileSync(dumpPath, 'utf8'));
    if (!hasCompiledPhp(dump)) {
      // #313: without a `view`-area finding the READINESS banner shows whatever
      // BLOCK happened to be pushed earlier — often a ROUTE — for a failure that
      // is entirely in the error view.
      note({
        severity: BLOCK,
        area: 'view',
        cause: `compile-view produced no compiled PHP for the error view ${viewName}`,
        fix: `re-run the build; if it persists, compile the view standalone: node compiler/bin/transpile.mjs ${relPath(dumpPath)} --json`,
      });
      fail('compile-view produced no compiled PHP for ' + viewName);
    }

    const bladeVerdict = bladeCompile(dump, viewName, { soft: true });
    if (bladeVerdict === 'failed' || bladeVerdict === 'diverged') {
      // #312/#313: an app whose Blade compilation is overridden diverges here.
      // The status-only page is a faithful fallback for an error status, so the
      // view is skipped (documented DECLARED gap) rather than stopping the
      // build with a message that pointed at the ROUTE instead of the view.
      console.log(`  ~ skipping error view ${viewName} (${bladeVerdict}; status-only page will be served)`);
      continue;
    }

    // Same guard as the route views: This name must not collide with a route
    // view's file (viewFileName throws on a collision, stopping the build).
    const errorViewFileName = viewFileName('errors.' + code);
    const viewModulePath = join(dist, 'src', 'views', errorViewFileName + '.mjs');
    try {
      transpileToModule(dumpPath, viewModulePath);
    } catch (e) {
      // This site crashed the build with a raw execFileSync dump and no READINESS
      // block (seen: LW003 on Arr::except for a Laravel 11 app) — fail() instead.
      const detail = String(e.message || '').trim().split('\n').slice(-4).join(' / ');
      // #313: name the VIEW as the blocking reason. Without this the READINESS
      // banner showed whatever BLOCK finding happened to be pushed earlier —
      // often a ROUTE — for a failure that is entirely in the error view.
      note({
        severity: BLOCK,
        area: 'view',
        cause: `transpiling the error view ${viewName} failed: ${detail}`,
        fix: `run the standalone transpiler for the full error: node compiler/bin/transpile.mjs ${relPath(dumpPath)} --json`,
      });
      fail(
        `transpiling the error view ${viewName} failed: ${detail}\n` +
          transpileFailHint(dumpPath)
      );
    }

    writeFileSync(
      join(dist, 'src', 'contexts', errorViewFileName + '.mjs'),
      'export default ' + relativizeContextJson(dump.context, appUrlOrigin) + ';\n'
    );

    const importName = 'errorView_' + String(code).replace(/[^A-Za-z0-9_]/g, '_');
    errorViewImports.push(`import ${importName}Main from './views/${errorViewFileName}.mjs';`);
    errorViewImports.push(`import ${importName}Context from './contexts/${errorViewFileName}.mjs';`);
    errorViewCases.push({ code, importName, registryName });
    console.log(`  -> dist/src/views/${errorViewFileName}.mjs`);
  }
}

const errorViewModulePath = join(dist, 'src', 'error-views.generated.mjs');
const errorViewLines = [GENERATED_BANNER, ...errorViewImports];
if (errorViewCases.length) {
  errorViewLines.push("import { buildRt } from './runtime/rt-from-context.mjs';");
  errorViewLines.push('');
  // The layout registry the compiled error views resolve through
  // (`$__env->make('errors::minimal')`): every non-status view compiled above.
  errorViewLines.push('const errorViewRegistry = {};');
  for (const { code, importName } of errorViewCases) {
    if (/^[0-9]/.test(code)) continue;
    errorViewLines.push(
      `errorViewRegistry[${JSON.stringify('errors::' + code)}] = { main: ${importName}Main, context: ${importName}Context };`
    );
  }
  errorViewLines.push('');
  errorViewLines.push('export const errorViews = {');
  for (const { code, importName, registryName } of errorViewCases) {
    if (!/^[0-9]/.test(code)) continue;
    errorViewLines.push(`  ${JSON.stringify(code)}: (status, request, ctx, error) => {`);
    // The exception the view sees: Laravel's framework views call
    // `$exception->getMessage()` (403/500), and the compiled handler's error is
    // a plain JS Error with `.status` - so it is wrapped in the exception
    // surface those views use (Laravel's Throwable API).
    errorViewLines.push(
      `    const ex = error == null ? null : { message: String(error.message == null ? '' : error.message), status: Number(error.status) || Number(status) || 500,` +
        ` getMessage() { return String(this.message); }, getCode() { return 0; }, getStatusCode() { return this.status; } };`
    );
    errorViewLines.push(
      `    const rt = buildRt(${importName}Context, { strict: true, views: { ...errorViewRegistry }, data: { exception: ex, errors: {} } });`
    );
    errorViewLines.push(`    const rendered = ${importName}Main(rt);`);
    // PhpEngine::evaluatePath() returns ltrim(ob_get_clean()): a rendered view
    // never starts with whitespace (Laravel's own 404 body starts with
    // "<!DOCTYPE", not a newline).
    errorViewLines.push('    const finish = () => String(rt.__output).replace(/^[ \\t\\n\\r\\0\\x0B]+/, "");');
    errorViewLines.push('    return rendered && typeof rendered.then === "function" ? rendered.then(finish) : finish();');
    errorViewLines.push('  },');
  }
  errorViewLines.push('};');
} else {
  errorViewLines.push('export const errorViews = {};');
}
writeFileSync(errorViewModulePath, errorViewLines.join('\n') + '\n');

const errorRendererPath = join(dist, 'src', 'error-renderer.mjs');
writeFileSync(
  errorRendererPath,
  [
    GENERATED_BANNER,
    "import { errorViews } from './error-views.generated.mjs';",
    '',
    'export function renderErrorView(status, request, ctx, error) {',
    '  const code = String(status);',
    '  let key = code;',
    '  if (!Object.prototype.hasOwnProperty.call(errorViews, key)) {',
    '    key = String(Math.floor(Number(status) / 100)) + "xx";',
    '  }',
    '  const render = errorViews[key];',
    '  if (typeof render !== "function") return null;',
    '  try {',
    '    const rendered = render(Number(status), request, ctx, error);',
    '    return rendered && typeof rendered.then === "function" ? rendered.catch(() => null) : rendered;',
    '  } catch (e) {',
    '    return null;',
    '  }',
    '}',
    '',
  ].join('\n')
);
console.log(`  -> dist/src/error-renderer.mjs (${errorViewCases.length} view(s))`);

for (const [route, name] of portEntries) {
  const slug = String(name);
  const controllerPath = assertContainedPortPath(join(dist, 'src', 'controllers'), slug);
  writeFileSync(
    controllerPath,
    [
      `export { default } from ${portImportSpecifier('../ports/', slug)};`,
      '',
        ].join('\n')
  );
  for (const key of routeIdsForUri(route)) controllerByRoute.set(key, slug);
  console.log(`port controller ${route} -> dist/src/controllers/${slug}.mjs`);
}

// ---------- 3c2. transpile controllers (single-method routes that still need a port) ----------
// A route only leaves the "needs a port" list when its controller method was fully
// transpiled at build time. The uri's main verb (GET, else POST) plus any extra
// verb (Breeze's GET+POST /login) are each compiled to their own "METHOD uri"
// handler / table entry. Anything outside the supported subset (auth flows,
// relations, unknown calls, non-scalar params, ...) stays blocked under --strict
// or keeps needing a port — the build never silently degrades.
const controllerRoutes = new Map(); // route -> { slug, fqcn, method }
// Does any compiled controller use the Storage facade? (decides the object store)
let usesStorage = false;
const verbControllers = []; // extra-verb handlers: { route, verb, slug, fqcn, method }
// The HTTP verbs the compiled rung can serve. OPTIONS is not one of them (the
// platform answers the CORS preflight, not the app).
const COMPILABLE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
{
  const methodsOk = (route) => {
    const main = mainVerbFor(route);
    // The compiled rung serves GET/POST/PUT/PATCH/DELETE; OPTIONS is not one
    // of them (the platform answers the CORS preflight).
    return COMPILABLE_METHODS.has(main);
  };
  // One rule for "the action string names a compilable controller method":
  // `Fqcn@method` (or a bare invokable class -> __invoke), and both halves must
  // be plain identifiers. The main-verb loop and the extra-verb loop used to
  // write it twice — one copy, so a route cannot compile under one and not the
  // other.
  const parseActionTarget = (action) => {
    const at = action.lastIndexOf('@');
    const fqcn = at >= 0 ? action.slice(0, at) : action;
    const method = at >= 0 ? action.slice(at + 1) : '__invoke';
    if (!/^[A-Za-z_][A-Za-z0-9_\\]*$/.test(fqcn) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) return null;
    return { fqcn, method };
  };
  const targets = [];
  for (const n of needsPort) {
    const route = n.key ?? n.route;
    // A Route::redirect()/permanentRedirect() route is served by the redirect
    // handler the route table emits for it (kind 'redirect'), not by a compiled
    // controller: its action is the FRAMEWORK RedirectController, which
    // resolvePsr4() cannot reach from the app's autoload map. Listing it here
    // only printed a "cannot resolve ... via composer autoload" line that read
    // like a gap the edge already covers.
    if (redirectMap.has(route)) continue;
    if (!methodsOk(route)) continue;
    const action = actionForRoute(route);
    if (!action || action === 'Closure') continue;
    const mwList = middlewareForRoute(route) || [];
    const blocking = mwList.filter((m) => !isHonouredMiddleware(m));
    if (blocking.length) {
      console.log(`  skip controller ${routeLabelOf(route)}: middleware [${blocking.join(', ')}] not transpiled — write a port`);
      continue;
    }
    const parsed = parseActionTarget(action);
    if (!parsed) continue;
    targets.push({ route, verb: mainVerbFor(route), fqcn: parsed.fqcn, method: parsed.method });
  }

  // Extra verbs on a uri whose main verb is already handled by a snapshot / view /
  // static page (Breeze's GET+POST /login is the canonical case). Each compiles to
  // its own handler keyed "METHOD uri"; a verb that cannot compile stays a partial
  // and still blocks the strict build.
  const extraTargets = [];
  // Verbs the compiled rung can serve as a controller. OPTIONS is not one of them
  // (the browser/CORS preflight is answered by the platform, not the app).
  for (const route of routes) {
    // A port owns the URI for every verb (the handler runs at request time), so
    // there is nothing to transpile here - and no "skipped" line that would read
    // like a gap the port already covers.
    if (registryEntryForRoute(portEntries, route)) continue;
    // A redirect route's redirect handler answers EVERY verb it declares
    // (redirect registers with any()), so there are no "extra" verbs to refuse -
    // the extra-verb loop must skip it, or it would fail the strict build on the
    // OPTIONS/QUERY verbs the redirect handler already covers.
    if (redirectMap.has(route)) continue;
    for (const verb of extraVerbsFor(route)) {
      const meta = metaForVerb(route, verb);
      const action = meta && meta.action;
      if (!COMPILABLE_METHODS.has(String(verb).toUpperCase())) {
        const alreadyTracked = partials.some((p) => (p.key ?? p.route) === route && p.methods.includes(verb));
        const ignored = !!registryEntryForRoute(ignoreMap, route);
        if (!alreadyTracked && !ignored) {
          uncompiledExtraNonPost.push(variantEntry(route, { verb }));
        }
        console.log(`  skip ${verb} ${routeLabelOf(route)}: only GET/POST/PUT/PATCH/DELETE handlers are compiled — write a port`);
        continue;
      }
      if (!action || action === 'Closure') continue;
      const mwList = (meta && meta.middleware) || [];
      const blocking = mwList.filter((m) => !isHonouredMiddleware(m));
      if (blocking.length) {
        const reason = `middleware [${blocking.join(', ')}] not transpiled`;
        console.log(`  skip ${verb} ${routeLabelOf(route)}: ${reason} — write a port`);
        recordControllerSkip({ route, verb, meta }, reason);
        continue;
      }
      const parsed = parseActionTarget(action);
      if (!parsed) {
        const reason = `unparseable controller action ${JSON.stringify(action)}`;
        console.log(`  skip ${verb} ${routeLabelOf(route)}: ${reason} — write a port`);
        recordControllerSkip({ route, verb, meta }, reason);
        continue;
      }
      extraTargets.push({ route, verb, fqcn: parsed.fqcn, method: parsed.method });
    }
  }
  for (const t of extraTargets) {
    if (!targets.some((x) => x.route === t.route && x.verb === t.verb)) targets.push(t);
  }

  // `authProviderFqcns` widens the gate: an app with no controller route at all
  // (all redirects, ports or snapshots) still needs its auth provider model in
  // the generated registry, and this block is where the model dump lives.
  if (targets.length || authProviderFqcns.length) {
    if (targets.length) {
      console.log(`• controller routes: trying to transpile ${targets.length} route(s)`);
    }

    const formatControllerErrors = (errs) =>
      Array.isArray(errs) && errs.length
        ? errs
            .map((x) => `${x.code || 'LW'} ${x.message || ''}${x.line ? ` (line ${x.line})` : ''}`)
            .join('; ')
        : 'unknown error';
    const formatControllerError = (e) => {
      const raw = String(e.stderr || e.stdout || e.message || '').trim();
      try {
        const errs = JSON.parse(raw);
        if (Array.isArray(errs) && errs.length) return formatControllerErrors(errs);
      } catch {
        /* not a JSON error payload */
      }
      return raw.slice(0, 300) || 'unknown error';
    };

    // resolve controller PHP files through the app's composer PSR-4 map
    let psr4 = {};
    try {
      const composer = JSON.parse(readFileSync(join(appDir, 'composer.json'), 'utf8'));
      psr4 = Object.fromEntries(
        Object.entries((composer.autoload && composer.autoload['psr-4']) || {}).map(([prefix, dirs]) => [
          prefix,
          Array.isArray(dirs) ? dirs : [dirs],
        ])
      );
    } catch {
      /* defaults below win */
    }
    const resolvePsr4 = (fqcn) => {
      let best = null;
      for (const [prefix, dirs] of Object.entries(psr4)) {
        if (fqcn.startsWith(prefix) && (!best || prefix.length > best[0].length)) best = [prefix, dirs];
      }
      if (!best) return null;
      const rest = fqcn.slice(best[0].length).replace(/\\/g, '/') + '.php';
      for (const d of best[1]) {
        const p = join(appDir, String(d).replace(/[\\/]+$/, ''), rest);
        if (existsSync(p)) return p;
      }
      return null;
    };

    mkdirSync(join(dist, 'src', 'controllers'), { recursive: true });
    mkdirSync(join(dist, 'src', 'views'), { recursive: true });
    mkdirSync(join(dist, 'src', 'contexts'), { recursive: true });
    const metaDir = join(cacheDir, 'controllers');
    mkdirSync(metaDir, { recursive: true });
    const installedMetaPath = join(metaDir, 'installed-packages.json');
    writeFileSync(installedMetaPath, JSON.stringify(installedPackagesMeta));
    // phase A: extract method metadata (params, model classes, views).
    // One Node process for every controller: extraction is pure AST work, so
    // spawning one process per method only adds startup overhead and makes the
    // build's process count O(routes).
    const prepared = [];
    const resolvable = [];
    // One target per (route, verb): a redirect route expands to five verbs and
    // used to print the same "cannot resolve" line five times.
    const unresolved = new Set();
    for (const t of targets) {
      const file = resolvePsr4(t.fqcn);
      if (!file) {
        const key = `${t.route}|${t.fqcn}`;
        if (!unresolved.has(key)) {
          unresolved.add(key);
          console.log(`  controller ${routeLabelOf(t.route)}: skipped — cannot resolve ${t.fqcn} via composer autoload`);
        }
        continue;
      }
      resolvable.push({ ...t, file });
    }
    if (resolvable.length) {
      const batchPath = join(metaDir, 'extract-jobs.json');
      writeFileSync(batchPath, JSON.stringify(resolvable.map((t) => ({ file: t.file, method: t.method }))));
      try {
        const raw = execFileSync(
          process.execPath,
          [
            join(pkgDir, 'compiler', 'bin', 'controller.mjs'),
            'extract',
            '--batch', batchPath,
            '--installed', installedMetaPath,
          ],
          { cwd: appDir, maxBuffer: 1 << 28 }
        ).toString('utf8');
        const results = JSON.parse(raw);
        for (let i = 0; i < resolvable.length; i++) {
          const t = resolvable[i];
          const r = results[i];
          if (!r || !r.ok) {
            console.log(`  controller ${routeLabelOf(t.route)}: skipped — ${formatControllerErrors(r && r.errors)}`);
            continue;
          }
          prepared.push({ ...t, meta: r });
        }
      } catch (e) {
        console.log(`  controller metadata batch failed — ${formatControllerError(e)}`);
      } finally {
        rmSync(batchPath, { force: true });
      }
    }

    // The auth provider models are dumped even when NO controller compiled:
    // `config/auth.php` names them as strings, the kernel resolves the guard at
    // request time (`resolveAuthConfig`) and fails loud when the generated
    // registry lacks the class. An app whose routes are all redirects, ports or
    // snapshots still authenticates, so it still needs its user model compiled.
    if (prepared.length || authProviderFqcns.length) {
      // phase B: model metadata (one PHP dump for every referenced class)
      const aliasToFqcns = new Map(); // alias -> Set(fqcn)

      for (const p of prepared) {
        for (const c of p.meta.classes || []) {
          const set = aliasToFqcns.get(c.alias) || new Set();
          set.add(c.fqcn);
          aliasToFqcns.set(c.alias, set);
        }
      }
      // The class-typed parameters (a parameter that is not a plain Request):
      // a FormRequest (injected like a Request) or a model (Laravel's implicit
      // route-model binding). The PHP dump decides which one it is. One rule —
      // the FormRequest candidates and the model-bound parameters are the same
      // set, so it is collected once.
      const classTypedParamFqcns = new Set();
      for (const p of prepared) {
        for (const param of p.meta.params || []) {
          if (param.inject === 'request') continue;
          if (!param.typeFqcn) continue;
          classTypedParamFqcns.add(param.typeFqcn);
        }
      }
      // Class constants (e.g. RouteServiceProvider::HOME) are dumped too — the
      // value is baked into the handler.
      const constantFqcns = new Set();
      for (const p of prepared) {
        for (const c of p.meta.constants || []) constantFqcns.add(c.fqcn);
      }
      const allFqcns = [...new Set([...aliasToFqcns.values()].flatMap((s) => [...s]))];
      // The model-bound parameters (Laravel's implicit route-model binding:
      // `show(Post $post)`): the type must be dumped too — the model and the key
      // it binds on.
      for (const fqcn of classTypedParamFqcns) {
        if (!allFqcns.includes(fqcn)) allFqcns.push(fqcn);
      }
      // One rule for "an fqcn joins the generated registry": its short name is
      // the alias, and it must appear in the dump list. Three sources feed it
      // (auth provider models, the metadata phase's models, the models a policy
      // mentions) — one copy, so the rule cannot drift between them.
      const registerFqcn = (fqcn) => {
        const short = fqcn.split('\\').pop();
        if (!aliasToFqcns.has(short)) aliasToFqcns.set(short, new Set());
        aliasToFqcns.get(short).add(fqcn);
        if (!allFqcns.includes(fqcn)) allFqcns.push(fqcn);
      };
      // Eloquent auth provider models (config('auth.providers.*.model')) must be in the
      // generated registry even when no compiled controller references them.
      for (const fqcn of authProviderFqcns) registerFqcn(fqcn);
      const modelDump = new Map();
      let policyDump = { globals: { before: 0, after: 0, abilities: [], definitions: {} }, models: [] };
      const formRequestDump = new Map();
      const formRequestList = [...classTypedParamFqcns];

      // One PHP boot for every metadata oracle: model reflection (recursive
      // relation closure), Gate/policy inspection and FormRequest rule
      // evaluation all read the same booted application. This replaced the
      // model-dump rounds + policy dump + extra model dump + FormRequest dump
      // (up to 6 boots) with one phase worker.
      if (allFqcns.length || formRequestList.length) {
        const planPath = join(metaDir, 'metadata-plan.json');
        writeFileSync(
          planPath,
          JSON.stringify({ models: allFqcns, formRequests: formRequestList })
        );
        console.log(
          `• metadata phase: one PHP boot (${allFqcns.length} model(s), ${formRequestList.length} FormRequest(s))`
        );
        try {
          const raw = execFileSync(PHP, [join(pkgDir, 'tools', 'metadata-phase.php'), planPath], {
            cwd: appDir,
            env: childEnv(),
            maxBuffer: 1 << 28,
          }).toString('utf8');
          const data = JSON.parse(raw);
          for (const d of data.models || []) modelDump.set(d.fqcn, d);
          if (data.policy) policyDump = data.policy;
          for (const d of data.formRequests || []) formRequestDump.set(d.fqcn, d);
          for (const err of data.errors || []) {
            console.log(`  metadata ${err.section}: ${err.message}`);
          }
          // Relations and policy models pulled in by the phase are compiled too
          // (the emit loop walks `aliasToFqcns`); their short name is the alias.
          for (const fqcn of modelDump.keys()) registerFqcn(fqcn);
        } catch (e) {
          console.log(
            `  metadata phase failed — controller routes stay blocked: ${String(e.stderr || e.message || '')
              .trim()
              .slice(0, 200)}`
          );
        } finally {
          rmSync(planPath, { force: true });
        }
      }

      // The event listeners (the classes): at the edge there is no listener
      // runtime, so the build compiles the listeners (and the event classes).
      let classesDump = { events: {}, classes: {} };
      try {
        const raw = execFileSync(process.execPath, [join(pkgDir, 'tools', 'event-dump.mjs'), appDir], {
          cwd: appDir,
          env: childEnv(),
        }).toString('utf8');
        classesDump = JSON.parse(raw);
      } catch (e) {
        console.log(
          `  event dump failed — the routes that dispatch an event stay blocked: ${String(e.stderr || e.message || '')
            .trim()
            .slice(0, 200)}`
        );
      }

      // The GLOBAL Gate abilities' callback classes (`Gate::define('x',
      // 'App\\Policies\\Y@method')`) are app classes too: the kernel's gate
      // instantiates them, so they join the compiled set.
      const gateCallbackClasses = Object.values(
        (policyDump.globals && policyDump.globals.definitions) || {}
      )
        .filter((d) => d && d.kind === 'string' && d.callback)
        .map((d) => String(d.callback).split('@')[0]);
      if (gateCallbackClasses.length) {
        const seen = new Set(Object.keys(classesDump.classes || {}));
        for (const fqcn of gateCallbackClasses) {
          if (!seen.has(fqcn)) {
            try {
              const raw = execFileSync(process.execPath, [join(pkgDir, 'tools', 'class-dump.mjs'), fqcn], {
                cwd: appDir,
                env: childEnv(),
              }).toString('utf8');
              const extra = JSON.parse(raw);
              for (const [k, v] of Object.entries(extra.classes || {})) classesDump.classes[k] = v;
            } catch (e) {
              console.log(
                `  the Gate callback class ${fqcn} was not dumped — its routes stay blocked: ${String(
                  e.stderr || e.message || ''
                )
                  .trim()
                  .slice(0, 200)}`
              );
            }
          }
        }
      }

      // The models the policies mention (the user, the subject) join the
      // generated registry. metadata-phase.php already dumped them recursively,
      // so this is alias bookkeeping only — no extra PHP boot.
      const policyModelFqcns = new Set();
      for (const pm of policyDump.models || []) {
        const paramLists = Object.values(pm.methods || {}).map((x) => x.params || []);
        if (pm.before) paramLists.push(pm.before.params || []);
        for (const params of paramLists) {
          for (const p of params) {
            if (p.type && !p.builtin && !policyModelFqcns.has(p.type)) policyModelFqcns.add(p.type);
          }
        }
      }
      for (const fqcn of policyModelFqcns) registerFqcn(fqcn);

      // A policy (and a compiled class) may read a class constant too
      // (`Post::PUBLISHED`): its model and policy classes join the dump, so
      // the body compiles instead of stopping on an unavailable constant.
      // This runs AFTER both dumps (they declare their own maps below the
      // controller loop, so reading them earlier is a TDZ error).
      for (const e of policyDump.models || []) {
        if (e && e.model) constantFqcns.add(e.model);
        if (e && e.policy) constantFqcns.add(e.policy);
      }
      for (const fqcn of Object.keys(classesDump.classes || {})) constantFqcns.add(fqcn);

      // Class constants — dumped at build time and baked into the handler.
      const constantDump = new Map();
      if (constantFqcns.size) {
        const list = [...constantFqcns];
        console.log(`• dumping class constants (${list.length}): ${list.join(', ')}`);
        try {
          const raw = execFileSync(process.execPath, [join(pkgDir, 'tools', 'constants-dump.mjs'), ...list], {
            cwd: appDir,
            env: childEnv(),
          }).toString('utf8');
          for (const d of JSON.parse(raw)) constantDump.set(d.fqcn, d);
        } catch (e) {
          console.log(
            `  constants dump failed — controller routes stay blocked: ${String(e.stderr || e.message || '')
              .trim()
              .slice(0, 200)}`
          );
        }
      }

      // views used by prepared controllers (compiled once). A view that fails
      // to compile is recorded in `failedViews` and every route that needs it is
      // skipped with its own line ("controller <route>: skipped — view "x" did
      // not compile", below); no extra per-view note is pushed — see the wave
      // loop's asymmetry note.
      // A view can depend on other views (a layout: `@extends('layouts.app')`, a
      // partial: `@include('partials.x')`) — the compiled PHP names them, so
      // the build compiles the whole closure and the handler imports it.
      const neededViews = new Set();
      for (const p of prepared) for (const v of p.meta.views || []) neededViews.add(v);
      // The pagination view (the framework's `pagination::tailwind`): a route
      // with a paginator renders it (`$paginator->links()`).
      const paginationView = runtimeConfig['pagination.view'] || 'pagination::tailwind';
      const usesPagination = prepared.some((p) => p.meta.usesPaginator);
      if (usesPagination) neededViews.add(paginationView);
      // The kinds of the data the views receive (a view carries no type
      // information, so the build tells the compiler).
      const viewDataKinds = {};
      for (const p of prepared) {
        for (const [v, kinds] of Object.entries(p.meta.viewDataKinds || {})) {
          const merged = { ...(viewDataKinds[v] || {}) };
          for (const [key, kind] of Object.entries(kinds || {})) {
            if (kind && typeof kind === 'object' && kind.kind === 'model') {
              const d = modelDump.get(kind.fqcn);
              if (!d || d.model !== true) continue;
              const relNames = (Array.isArray(d.relations) ? d.relations : [])
                .map((r) => (r && typeof r.name === 'string' ? r.name : null))
                .filter(Boolean);
              merged[key] = {
                kind: 'model',
                fqcn: kind.fqcn,
                relations: relNames,
                unsupportedRelations: Array.isArray(d.unsupportedRelations) ? d.unsupportedRelations : [],
              };
            } else {
              merged[key] = kind;
            }
          }
          viewDataKinds[v] = merged;
        }
      }
      if (usesPagination) {
        viewDataKinds[paginationView] = {
          ...(viewDataKinds[paginationView] || {}),
          paginator: 'paginator',
          elements: 'array',
        };
      }
      const compiledViews = new Set();
      const failedViews = new Set();
      // Why a view is skipped, keyed by view name: the route's `controller ...
      // skipped` line names the view, and this carries the reason next to it
      // (a component, say) instead of leaving the reader to scroll up.
      const viewSkipReason = new Map();
      const viewDeps = new Map();
      const scanViewDeps = (view, compiledPhp) => {
        const deps = [];
        const re = /make\(\s*'([^']+)'/g;
        let m;
        while ((m = re.exec(String(compiledPhp || '')))) {
          if (m[1] && !deps.includes(m[1])) deps.push(m[1]);
        }
        viewDeps.set(view, deps);
        return deps;
      };
      // One rule for "this view is compiled": mark it and enqueue the
      // dependencies its compiled PHP names that are not yet compiled or
      // failed. Three sites reach it (a view already on disk, a wave member,
      // a recursive-batch member) — one copy, so the closure walk cannot drift.
      const markCompiled = (view, compiledPhp) => {
        compiledViews.add(view);
        for (const d of scanViewDeps(view, compiledPhp)) {
          if (!compiledViews.has(d) && !failedViews.has(d)) viewQueue.push(d);
        }
      };
      // One rule for "this view failed to compile": mark it failed and print
      // the `skipped` line. Two sites reach it (the wave loop and the recursive
      // batch) — one copy, so the failure bookkeeping cannot drift.
      const failView = (view, detail) => {
        failedViews.add(view);
        console.log(`  view ${view}: skipped — ${String(detail).slice(0, 300)}`);
      };
      // The mailable's views (the dump carries them): a mailable's view is not
      // reached from a route, so the build compiles it here.
      const mailViews = Array.isArray(classesDump.mailViews) ? classesDump.mailViews : [];
      // The views PER mailable: only the route that sends a mailable needs
      // them (the flat list above is the compile queue).
      const mailViewsByClass =
        classesDump.mailViewsByClass && typeof classesDump.mailViewsByClass === 'object'
          ? classesDump.mailViewsByClass
          : {};
      const viewQueue = [...neededViews, ...mailViews];
      while (viewQueue.length) {
        // Track E (compile-view-batch): one wave = one boot. The deps of a view
        // only become known once its dump exists (scanViewDeps reads the
        // compiled PHP for `make('...')`), so each depth level of the closure
        // is one batch, not one boot per view.
        const wave = [];
        const waveSeen = new Set();
        while (viewQueue.length) {
          const view = viewQueue.shift();
          if (compiledViews.has(view) || failedViews.has(view)) continue;
          const viewModulePath = join(dist, 'src', 'views', viewFileName(view) + '.mjs');
          const dumpPath = join(cacheDir, viewFileName(view) + '.compiled.json');
          if (existsSync(viewModulePath) && existsSync(dumpPath)) {
            // Already compiled (another route used it): read the dump for the
            // views it depends on.
            try {
              const dump = JSON.parse(readFileSync(dumpPath, 'utf8'));
              markCompiled(view, dump.compiled);
            } catch {
              failedViews.add(view);
            }
            continue;
          }
          if (waveSeen.has(view)) continue; // two routes named it in one wave
          waveSeen.add(view);
          wave.push(view);
        }
        if (!wave.length) continue;
        // One batch run for the whole wave; a dump it failed to write marks
        // that view failed (the per-view `view <name>: ...` error line).
        for (const view of wave) {
          const dumpPath = join(cacheDir, viewFileName(view) + '.compiled.json');
          rmSync(dumpPath, { force: true }); // a dump from a previous build must not pass for this one
          console.log(`compiling view ${view} (controller)`);
          viewJobs.push({ name: view, out: dumpPath, uri: '/' });
        }
        const waveStderr = runViewJobs({ recursive: true });
        for (const view of wave) {
          const viewModulePath = join(dist, 'src', 'views', viewFileName(view) + '.mjs');
          const dumpPath = join(cacheDir, viewFileName(view) + '.compiled.json');
          if (!existsSync(dumpPath)) {
            // A view that fails to compile is recorded here, not turned into a
            // per-view `note()`. That is deliberate, and it is the one
            // asymmetry against the error-view path (which DOES note): a route
            // view always has routes that carry the finding — each is skipped
            // with `controller <route>: skipped — view "x" did not compile`
            // (or the non-controller route's `the view for <route> did not
            // compile`), and the skipped route reaches the verdict on its own —
            // while an error view is reached through `abort()` and has no route
            // to speak for it. A second per-view note here would only duplicate
            // the finding and inflate the `--strict` count. The skipped views
            // are also excluded from `viewsFor()` above, so a parent whose
            // dependency is missing cannot silently compile.
            failedViews.add(view);
            console.log(`  view ${view}: skipped — ${viewJobError(waveStderr, view).slice(0, 300)}`);
            continue;
          }
          try {
            const dump = JSON.parse(readFileSync(dumpPath, 'utf8'));
            if (!hasCompiledPhp(dump)) throw new Error('compile-view produced no compiled PHP');

            bladeCompile(dump, view);

            // #721: `<x-...>` components stay a port (README). Laravel's own
            // compiled PHP for one carries `$attributes instanceof
            // Illuminate\View\ComponentAttributeBag`, and the transpiler refuses
            // that operator — the route used to skip with `LW002 unsupported
            // operator instanceof` at GENERATED bytes, sending the reader after
            // an `instanceof` they never wrote. Refuse at the source instead,
            // naming the component.
            const componentTags = viewComponentTags(dump.path);
            if (componentTags.length) {
              failedViews.add(view);
              viewSkipReason.set(
                view,
                `it uses the Blade component(s) ${formatComponentTags(componentTags)} — ` +
                  'a component renders through `$__env->startComponent()`, which the compiled rung does not implement'
              );
              console.log(
                `  view ${view}: skipped — Blade component(s) ${formatComponentTags(componentTags)} (components stay a port)`
              );
              continue;
            }

            stampViewDataKinds(dump, dumpPath, viewDataKinds[view]);
            transpileToModule(dumpPath, viewModulePath);
            writeContextModule(view, dump.context);
            markCompiled(view, dump.compiled);
          } catch (e) {
            failView(view, String(e.stderr || e.message || '').trim());
          }
        }

        // A dependency the recursive batch could not compile is a routing
        // failure too: mark it before the readiness check so `viewsFor()` does
        // not accept a parent whose layout/include is missing from the dump set.
        for (const [view, detail] of Object.entries(
          (lastViewManifest && lastViewManifest.failed) || {}
        )) {
          if (compiledViews.has(view) || failedViews.has(view)) continue;
          failedViews.add(view);
          console.log(`  view ${view}: skipped — ${String(detail).slice(0, 300)}`);
        }

        // compile-view.php's recursive batch already compiled the dependency
        // closure into dumps. Emit those modules now so the next loop iteration
        // sees them as complete instead of paying another PHP boot for a wave
        // that is already on disk.
        const waveSet = new Set(wave);
        for (const view of (lastViewManifest && lastViewManifest.views) || []) {
          if (waveSet.has(view) || compiledViews.has(view) || failedViews.has(view)) continue;
          const viewModulePath = join(dist, 'src', 'views', viewFileName(view) + '.mjs');
          const dumpPath = join(cacheDir, viewFileName(view) + '.compiled.json');
          if (!existsSync(dumpPath)) {
            failedViews.add(view);
            continue;
          }
          try {
            const dump = emitViewModule(view, dumpPath, viewModulePath, viewDataKinds[view]);
            markCompiled(view, dump.compiled);
          } catch (e) {
            failView(view, String(e.stderr || e.message || '').trim());
          }
        }
      }
      // The views a route needs: the ones it renders + the closure of their
      // dependencies (the layout).
      const viewsFor = (views) => {
        const out = [];
        const seen = new Set();
        const add = (v) => {
          if (seen.has(v)) return;
          seen.add(v);
          out.push(v);
          for (const d of viewDeps.get(v) || []) add(d);
        };
        for (const v of views || []) add(v);
        return out;
      };

      // generated model classes + route-name -> uri map (imported by controller handlers)
      const classVarNames = new Map(); // fqcn -> generated class identifier
      const modelLines = [COMPILED_BANNER, "import { Model } from '../kernel/model.mjs';", ''];
      // The relation lines wait until every model class is DECLARED (a class
      // binding is not hoisted, so `static relations` may only name one after
      // the declaration ran).
      const relationLines = [];
      // The compiled accessors + the ones that did not compile (the build
      // reports them and the routes that read them stay blocked).
      const accessorLines = [];
      const accessorErrors = [];
      const accessorWork = [];
      const mutatorWork = [];
      const mutatorErrors = [];
      // fqcn -> the accessor attribute names / mutator method names the edge
      // now CARRIES (compiled): they leave `notCompiled`, so a read/call of one
      // is not refused.
      const compiledAccessors = new Map();
      const compiledMutators = new Map();
      const mutatorErrorByFqcn = new Map();
      // varName/fqcn/names: `.notCompiled` waits for the accessor pass.
      const notCompiledWork = [];
      for (const [, fqcns] of aliasToFqcns) {
        for (const fqcn of fqcns) {
          if (classVarNames.has(fqcn)) continue;
          const d = modelDump.get(fqcn);
          if (!d || !d.model) continue;
          const varName = 'M_' + fqcn.replace(/[^A-Za-z0-9]/g, '_');
          classVarNames.set(fqcn, varName);
          modelLines.push(`export class ${varName} extends Model {}`);
          modelLines.push(`${varName}.table = ${JSON.stringify(d.table)};`);
          modelLines.push(`${varName}.primaryKey = ${JSON.stringify(d.primaryKey || 'id')};`);
          const casts = d.casts || {};
          modelLines.push(`${varName}.fillable = ${JSON.stringify(d.fillable || [])};`);
          modelLines.push(`${varName}.guarded = ${JSON.stringify(d.guarded || ['*'])};`);
          modelLines.push(`${varName}.casts = ${JSON.stringify(casts)};`);
          // `hashed` casts hash at set-time like Eloquent's
          // castAttributeAsHashedString(), using the app's configured bcrypt
          // rounds (Hash::make() parity). Only emitted when the cast is present.
          if (Object.values(casts).some((c) => String(c).toLowerCase() === 'hashed')) {
            const rounds = Number(runtimeConfig['hashing.bcrypt.rounds'] ?? 12);
            modelLines.push(`${varName}.hashRounds = ${Number.isFinite(rounds) ? rounds : 12};`);
          }
          modelLines.push(`${varName}.timestamps = ${d.timestamps === false ? 'false' : 'true'};`);
          modelLines.push(`${varName}.softDeletes = ${d.softDeletes ? 'true' : 'false'};`);
          modelLines.push(`${varName}.hidden = ${JSON.stringify(d.hidden || [])};`);
          modelLines.push(`${varName}.visible = ${JSON.stringify(d.visible || [])};`);
          modelLines.push(`${varName}.appends = ${JSON.stringify(d.appends || [])};`);
          // Emitted after the accessor pass: an accessor the edge COMPILES leaves the
          // list, so the kernel does not refuse the read at request time.
          notCompiledWork.push([varName, fqcn, d.notCompiled || []]);
          // The model's ACCESSORS (`getFullNameAttribute`): compiled in the
          // second pass, once every model class is declared.
          for (const acc of Array.isArray(d.accessors) ? d.accessors : []) {
            accessorWork.push([varName, fqcn, acc]);
          }
          for (const mut of Array.isArray(d.mutators) ? d.mutators : []) {
            mutatorWork.push([varName, fqcn, mut]);
          }
          // The declared relations (dumped from the model's own return types):
          // `static relations = { comments: { type, model, foreignKey, ... } }`
          // - the kernel loads one lazily when it is read as a property.
          for (const rel of Array.isArray(d.relations) ? d.relations : []) {
            relationLines.push([varName, rel]);
          }
          modelLines.push('');
        }
      }
      // The relations, now that every model class exists. A relation whose
      // related model is not compiled is dropped: the read must fail the build
      // (it stays in `notCompiled`), never answer a half-loaded relation.
      for (const [varName, rel] of relationLines) {
        const relatedVar = classVarNames.get(rel.related);
        if (!relatedVar) continue;
        const parts = [
          `type: ${JSON.stringify(rel.type)}`,
          `model: ${relatedVar}`,
          `foreignKey: ${JSON.stringify(rel.foreignKey)}`,
          rel.type === 'belongsTo'
            ? `ownerKey: ${JSON.stringify(rel.ownerKey)}`
            : `localKey: ${JSON.stringify(rel.localKey)}`,
        ];
        if (Array.isArray(rel.wheres) && rel.wheres.length) {
          parts.push(`wheres: ${JSON.stringify(rel.wheres)}`);
        }
        if (Array.isArray(rel.orders) && rel.orders.length) {
          parts.push(`orders: ${JSON.stringify(rel.orders)}`);
        }
        modelLines.push(
          `${varName}.relations = Object.assign({}, ${varName}.relations, { ${JSON.stringify(
            rel.name
          )}: { ${parts.join(', ')} } });`
        );
      }
      // The model surface the accessor bodies compile against (the same maps
      // the controller path uses - built here because the model file is written
      // before those are declared).
      // The alias bookkeeping every model surface shares: the FQCN set, the
      // not-compiled map, the alias->FQCN map, and (optionally) the relations.
      // The #698 rule — a short name two models share is never guessed, the
      // FQCN key stays — lives here ONCE: the accessor map and the policy map
      // used to write it twice, so editing one silently diverged the other.
      const collectModelAliasMaps = ({ fqcns, notCompiled, classFqcns, relations }) => {
        for (const [alias, fqcnSet] of aliasToFqcns) {
          for (const fqcn of fqcnSet) {
            const d = modelDump.get(fqcn);
            if (!d || !d.model) continue;
            fqcns.add(fqcn);
            if (fqcnSet.size === 1) classFqcns[alias] = fqcn;
            classFqcns[fqcn] = fqcn;
            if (Array.isArray(d.notCompiled) && d.notCompiled.length) {
              notCompiled.set(alias, d.notCompiled);
              notCompiled.set(fqcn, d.notCompiled);
            }
            if (relations && Array.isArray(d.relations) && d.relations.length) {
              const byName = {};
              for (const rel of d.relations) {
                byName[rel.name] = { type: rel.type, related: rel.related, foreignKey: rel.foreignKey };
              }
              relations.set(alias, byName);
              relations.set(fqcn, byName);
            }
          }
        }
      };
      const accModelFqcns = new Set();
      const accNotCompiled = new Map();
      const accRelations = new Map();
      const accClassFqcns = {};
      collectModelAliasMaps({
        fqcns: accModelFqcns,
        notCompiled: accNotCompiled,
        classFqcns: accClassFqcns,
        relations: accRelations,
      });
      for (const [varName, fqcn, acc] of accessorWork) {
        const compiledAcc = compileOneMethod(fqcn, acc.file, acc.method, {
          installed: installedPackages,
          models: accModelFqcns,
          modelNotCompiled: accNotCompiled,
          modelClassFqcns: accClassFqcns,
          modelRelations: accRelations,
      authUser: authUserFqcn,
      // The class constants are dumped later in the build, so an accessor
          // that reads one fails loud (a precise reason) instead of guessing.
          constants: {},
          classes: new Set(Object.keys(classesDump.classes || {})),
        });
        if (compiledAcc.error) {
          accessorErrors.push(`${fqcn}::${acc.method}() — ${compiledAcc.error}`);
          continue;
        }
        modelLines.push(`${varName}.prototype[${JSON.stringify(acc.method)}] = ${compiledAcc.js};`);
        const names = compiledAccessors.get(fqcn) || [];
        names.push(acc.name, snake(acc.name));
        compiledAccessors.set(fqcn, names);
      }
      for (const [varName, fqcn, mut] of mutatorWork) {
        if (Number(mut.required ?? mut.params) > 1) {
          mutatorErrors.push(`${fqcn}::${mut.method}() — requires ${mut.required ?? mut.params} parameters, but Eloquent passes exactly one value to a setXAttribute mutator`);
          const list = mutatorErrorByFqcn.get(fqcn) || [];
          list.push(`${mut.method}() requires ${mut.required ?? mut.params} parameters`);
          mutatorErrorByFqcn.set(fqcn, list);
          continue;
        }
        const compiledMut = compileOneMethod(fqcn, mut.file, mut.method, {
          installed: installedPackages,
          models: accModelFqcns,
          modelNotCompiled: accNotCompiled,
          modelClassFqcns: accClassFqcns,
          modelRelations: accRelations,
          authUser: authUserFqcn,
          constants: {},
          classes: new Set(Object.keys(classesDump.classes || {})),
        });
        if (compiledMut.error) {
          mutatorErrors.push(`${fqcn}::${mut.method}() — ${compiledMut.error}`);
          const list = mutatorErrorByFqcn.get(fqcn) || [];
          list.push(`${mut.method}(): ${compiledMut.error}`);
          mutatorErrorByFqcn.set(fqcn, list);
          continue;
        }
        modelLines.push(`${varName}.prototype[${JSON.stringify(mut.method)}] = ${compiledMut.js};`);
        const names = compiledMutators.get(fqcn) || [];
        names.push(mut.method);
        compiledMutators.set(fqcn, names);
      }
      for (const e of accessorErrors) console.log(`  ! accessor ${e}`);
      for (const e of mutatorErrors) console.log(`  ! mutator ${e}`);
      for (const [varName, fqcn, names] of notCompiledWork) {
        const stillRefused = names.filter(
          (n) =>
            !(compiledAccessors.get(fqcn) || []).includes(n) &&
            !(compiledMutators.get(fqcn) || []).includes(n)
        );
        modelLines.push(`${varName}.notCompiled = ${JSON.stringify(stillRefused)};`);
      }
      modelLines.push('');
      const mapPairs = [];
      for (const [alias, fqcns] of aliasToFqcns) {
        if (fqcns.size !== 1) continue; // ambiguous alias: never guessed
        const fqcn = [...fqcns][0];
        if (!classVarNames.has(fqcn)) continue;
        mapPairs.push(`${JSON.stringify(alias)}: ${classVarNames.get(fqcn)}`);
        mapPairs.push(`${JSON.stringify(fqcn)}: ${classVarNames.get(fqcn)}`);
      }
      modelLines.push('export const models = { ' + mapPairs.join(', ') + ' };');
      const routeMapObj = buildRouteMap(routes, methodsFor, metaFor, routeUriOf);
      modelLines.push('export const routeMap = ' + JSON.stringify(routeMapObj) + ';');
      modelLines.push('');
      writeFileSync(join(dist, 'src', 'models.generated.mjs'), modelLines.join('\n'));

      // The compiled policies (the Gate checks). The policies become plain
      // async functions; the guest rules and the before() hook are baked in.
      const knownModelFqcnSet = new Set();
      const modelNotCompiled = new Map();
      const modelClassFqcns = {};
      collectModelAliasMaps({
        fqcns: knownModelFqcnSet,
        notCompiled: modelNotCompiled,
        classFqcns: modelClassFqcns,
      });
      // The dumped constants keyed by the name the source writes (the alias
      // and the FQCN). An alias shared by two classes is skipped: the
      // transpiler must not guess which one the source meant.
      const constantsByAlias = {};
      const aliasOwners = new Map();
      for (const [fqcn, dumped] of constantDump) {
        if (!dumped || dumped.error) continue;
        const alias = fqcn.split('\\').pop();
        if (aliasOwners.has(alias) && aliasOwners.get(alias) !== fqcn) {
          aliasOwners.set(alias, null);
        } else {
          aliasOwners.set(alias, fqcn);
        }
      }
      for (const [fqcn, dumped] of constantDump) {
        if (!dumped || dumped.error) continue;
        const alias = fqcn.split('\\').pop();
        if (aliasOwners.get(alias) === fqcn) constantsByAlias[alias] = dumped.constants || {};
        constantsByAlias[fqcn] = dumped.constants || {};
      }
      const policyCompile = compilePolicies(policyDump, {
        installed: installedPackages,
        models: knownModelFqcnSet,
        modelNotCompiled,
        modelClassFqcns,
        // The user of a policy: the app's default-guard provider model.
        userModel: authUserFqcn,
        // The class constants the policy bodies may read.
        constants: constantsByAlias,
      });
      writeFileSync(join(dist, 'src', 'policies.generated.mjs'), policyCompile.code);
      const policiesMeta = policyCompile.meta;
      console.log(
        `  -> dist/src/policies.generated.mjs (${Object.keys(policiesMeta).length} model(s)${
          policyCompile.errors.length ? `, ${policyCompile.errors.length} policy/policies did not compile` : ''
        })`
      );
      for (const e of policyCompile.errors) {
        console.log(`     ! ${e.model}: ${e.message}`);
      }

      // The classes (the event listeners + the event classes): the compiled
      // constructors and methods (the edge has no listener runtime).
      const classesCompile = compileClasses(classesDump, {
        installed: installedPackages,
        models: knownModelFqcnSet,
        modelNotCompiled,
        modelClassFqcns,
        modelRelations: accRelations,
        authUser: authUserFqcn,
        // The class constants a listener/service body may read.
        constants: constantsByAlias,
        classes: new Set(Object.keys(classesDump.classes || {})),
        // Gate metadata for compiled class methods (a FormRequest's
        // authorize() calling Gate::allows('create', Post::class)).
        policies: policiesMeta,
      });
      writeFileSync(join(dist, 'src', 'classes.generated.mjs'), classesCompile.code);
      // The alias of each compiled class (`new PostPublished($id)`): an
      // ambiguous short name is not resolved (the build fails loud on it).
      const classAliases = new Map();
      for (const fqcn of Object.keys(classesCompile.meta)) {
        const alias = fqcn.split('\\').pop();
        if (classAliases.has(alias)) classAliases.delete(alias);
        else classAliases.set(alias, fqcn);
      }
      // The events that did not compile (the event class itself or one of its
      // listeners): a dispatch of one of them would be a silent no-op (the edge
      // has no listener runtime), so the routes that dispatch it stay blocked -
      // and the build names the reason (the listener is queued, the listener
      // injects a service, ...).
      const classErrors = new Map();
      for (const e of classesCompile.errors) classErrors.set(e.class, e.message);
      // The queue check at the end reads these two: the classes block is where
      // the compiled set and the class compiler's own reasons exist.
      compiledClassFqcns = new Set(Object.keys(classesCompile.meta));
      for (const [cls, why] of classErrors) queueClassErrors.set(cls, why);
      const blockedClasses = {};
      const blockedShortNames = new Set();
      // EVERY class that did not compile is blocked - not only the event
      // classes: a mailable with Laravel 13's modern API, a listener with a
      // queued trait, ... The transpiler then refuses to instantiate it, and
      // the route that instantiates it is stopped with the reason.
      // One rule for "this class is blocked": record the fqcn's reason and, the
      // first time its short name is seen, the short name too (the transpiler
      // resolves either form). Two sources feed it — the class compiler's own
      // errors and the event/listener closure — one copy, so the rule cannot
      // drift between them.
      const blockClass = (fqcn, why) => {
        blockedClasses[fqcn] = why;
        const short = fqcn.split('\\').pop();
        if (!blockedShortNames.has(short)) {
          blockedShortNames.add(short);
          blockedClasses[short] = why;
        }
      };
      for (const [cls, why] of classErrors) blockClass(cls, why);
      for (const [event, info] of Object.entries(classesDump.events || {})) {
        const names = [event, ...(info.listeners || [])];
        const bad = names.find((n) => classErrors.has(n));
        if (!bad) continue;
        const why = classErrors.get(bad);
        blockClass(event, why);
      }
      const classesMeta = {
        fqcns: Object.keys(classesCompile.meta),
        // The JOB classes (app/Jobs): `Job::dispatch()` writes a queue row and
        // the cron consumer runs the class's handle(), so the transpiler must
        // know which classes are jobs (a plain `dispatch()` on anything else
        // is not a queue push).
        jobs: Object.keys(classesDump.classes || {}).filter(
          (fqcn) => (classesDump.classes[fqcn] || {}).kind === 'job'
        ),
        aliases: Object.fromEntries(classAliases),
        blocked: blockedClasses,
        // The compiled classes' own methods (FQCN -> { methods, base }): a
        // call on an INLINE instance (`(new OrderService())->doIt($o)`) must
        // hand the runtime over as the first argument - the compiled methods
        // are `async function (rt, ...)`. Without this the app's first
        // argument landed in the `rt` slot (a 500 where Laravel answers 200).
        registry: Object.fromEntries(
          Object.entries(classesCompile.meta).map(([fqcn, m]) => [
            fqcn,
            { methods: m.methods || [], base: m.base || null },
          ])
        ),
        // Any compiled class body that consulted the Gate (a FormRequest
        // authorize() or a listener): the controller wiring must import
        // policies/gateDefinitions and hand them to the runtime.
        gateUsed: Object.values(classesCompile.meta).some((m) => m && m.usedGate),
      };
      console.log(
        `  -> dist/src/classes.generated.mjs (${classesMeta.fqcns.length} class(es)${
          classesCompile.errors.length ? `, ${classesCompile.errors.length} did not compile` : ''
        })`
      );
      for (const e of classesCompile.errors) {
        console.log(`     ! ${e.code || 'LW002'} ${e.class}: ${e.message}`);
      }

      // phase C: emit one handler module per transpilable route
      let emittedCount = 0;
      for (const p of prepared) {
        // A class the route instantiates that did not compile (a mailable with
        // Laravel 13's modern API, ...) makes the route fail at REQUEST time -
        // the build stops the route and names the reason.
        const brokenClass = (p.meta.newClasses || []).find(
          (c) => classErrors.has(c.fqcn) || classErrors.has(c.alias)
        );
        if (brokenClass) {
          const reason = `the class ${brokenClass.fqcn} did not compile: ${
            classErrors.get(brokenClass.fqcn) || classErrors.get(brokenClass.alias)
          }`;
          console.log(`  controller ${routeLabelOf(p.route)}: skipped — ${reason}`);
          recordControllerSkip(p, reason);
          continue;
        }
        const ambiguous = (p.meta.classes || []).find((c) => (aliasToFqcns.get(c.alias) || new Set()).size > 1);
        if (ambiguous) {
          const reason = `model alias "${ambiguous.alias}" is ambiguous between namespaces`;
          console.log(`  controller ${routeLabelOf(p.route)}: skipped — ${reason}`);
          recordControllerSkip(p, reason);
          continue;
        }
        // A JOB class is not a model: `Job::dispatch()` is a queue push the
        // transpiler compiles, so it must not be judged by the model dump.
        const jobFqcns = new Set(
          Object.keys(classesDump.classes || {}).filter(
            (fqcn) => (classesDump.classes[fqcn] || {}).kind === 'job'
          )
        );
        // A framework class the transpiler compiles ITSELF (`Collection::make()`
        // / `Collection::wrap()` -> the kernel Collection) is not an app model,
        // so the model dump must not judge it. Without this the route is
        // skipped with "not a usable Eloquent model" - a misleading refusal for
        // a construct that compiles.
        const frameworkFqcns = new Set(['Collection', 'Illuminate\\Support\\Collection']);
        // A class the dump does not know AT ALL is not a model — it is a
        // service, a facade or a utility (`Sealer::durationToMilliseconds()`,
        // `Rule::unique()`) and the transpiler has its own, accurate answer for
        // it ("unknown class ..."). Judging it here reported every such route as
        // "X is not a usable Eloquent model", which is both wrong and useless:
        // the route did not fail because of the model dump.
        //
        // "not an Eloquent model" is the dump's way of saying "this is not a
        // model at all" — also not a model problem. Every OTHER error is: the
        // class looked like a model the dump should have read and it could not
        // ("class not found", a fatal in the model, ...).
        const badModel = (p.meta.classes || []).find((c) => {
          if (jobFqcns.has(c.fqcn)) return false;
          if (frameworkFqcns.has(c.fqcn)) return false;
          const d = modelDump.get(c.fqcn);
          if (!d) return false;
          if (!d.model && d.error === 'not an Eloquent model') return false;
          return !d.model;
        });
        if (badModel) {
          const d = modelDump.get(badModel.fqcn);
          // Name what actually happened and what to do: the dump TRIED to read
          // this class as a model and failed (a model whose boot fatals, a
          // class that cannot be autoloaded). "is not a usable Eloquent model"
          // alone reads as "make it a model and it compiles", which is wrong
          // for a service/facade — the route needs a port either way.
          const reason = `${badModel.fqcn} could not be compiled (${
            d && d.error ? d.error : 'the model dump rejected it'
          }); write a port for this route`;
          console.log(`  controller ${routeLabelOf(p.route)}: skipped — ${reason}`);
          recordControllerSkip(p, reason);
          continue;
        }
        // FormRequest rules for this route (by FQCN). A class-typed parameter
        // that is not a FormRequest is a service — the route needs a port.
        const formRequests = {};
        let formRequestError = null;
        for (const param of p.meta.params || []) {
          if (param.inject === 'request') continue;
          if (!param.typeFqcn) continue;
          // A model-typed parameter is the implicit route-model binding (the
          // model comes from the route segment) — it is not a FormRequest.
          const md = modelDump.get(param.typeFqcn);
          if (md && md.model) continue;
          const dumped = formRequestDump.get(param.typeFqcn);
          if (!dumped || dumped.error) {
            // The dump knows WHY (a rule object, an overridden
            // prepareForValidation(), ...): the reason must survive - a generic
            // "unsupported type" would hide it.
            formRequestError =
              dumped && dumped.error
                ? `$${param.name} (${param.typeHint}): ${dumped.error}`
                : `$${param.name} has unsupported type "${param.typeHint}" — only scalar parameters, Illuminate\\Http\\Request and FormRequest are supported here`;
            break;
          }
          // The class compiler's own verdict on the FormRequest CLASS. A hook
          // body it cannot compile (`withValidator($validator)` whose
          // `$validator` carries no type hint, `$validator->errors()->add(...)`
          // in an untyped callback) fails the class, and the route that injects
          // it used to ship a compiled handler anyway: `rt.formRequest()` then
          // could not build the instance, so EVERY request to the route
          // answered 500 - while the build printed "READINESS: RUNS ON THE
          // EDGE / every route is served by a compiled handler" and exited 0
          // under `--strict` (audit #891). The class error IS the route's
          // reason, so it is what the route reports.
          const frClassError = queueClassErrors.get(param.typeFqcn);
          if (frClassError) {
            formRequestError = `$${param.name} (${param.typeHint}): ${frClassError}`;
            break;
          }
          // The app's own hooks (prepareForValidation, authorize,
          // validationData, withValidator, after, passedValidation) ARE
          // compiled: the build compiles the FormRequest class like any other
          // app class, and the runtime's lifecycle (rt.formRequest) calls
          // those methods on the instance in Laravel's order. The hook list
          // therefore travels in the META — without it the runtime takes the
          // rule-only path and runs NO hook, so an `authorize()` that denies
          // answered 200 and a `withValidator()`/`after()` 422 answered 200
          // (audit #874). `validator()` is the one hook that stays refused,
          // and the DUMP owns that refusal (`tools/formrequest-dump.php`,
          // LW003) because it is the code that can see the app's own factory —
          // which the edge does not have. A hook body the class compiler
          // cannot compile fails that class, and the guard above turns that
          // failure into the route's own reason (audit #891).
          formRequests[param.typeFqcn] = {
            rules: dumped.rules || {},
            messages: dumped.messages || {},
            attributes: dumped.attributes || {},
            hooks: Array.isArray(dumped.hooks) ? dumped.hooks : [],
          };
        }
        if (formRequestError) {
          console.log(`  controller ${routeLabelOf(p.route)}: skipped — ${formRequestError}`);
          recordControllerSkip(p, formRequestError);
          continue;
        }
        // Class constants for this route (by alias — the transpiler resolves the
        // alias as written in the source).
        const constants = {};
        let constantError = null;
        for (const c of p.meta.constants || []) {
          const dumped = constantDump.get(c.fqcn);
          if (!dumped || dumped.error) {
            constantError = `${c.fqcn} (${dumped ? dumped.error : 'not dumped'})`;
            break;
          }
          if (constants[c.alias]) {
            constantError = `${c.alias} is ambiguous between classes`;
            break;
          }
          constants[c.alias] = dumped.constants || {};
        }
        if (constantError) {
          const reason = `class constant ${constantError}`;
          console.log(`  controller ${routeLabelOf(p.route)}: skipped — ${reason}`);
          recordControllerSkip(p, reason);
          continue;
        }
        // The views the route renders + the ones they depend on (the layout).
        // The route's views + the pagination view (when the route has a
        // paginator: `$paginator->links()` renders it).
        const routeViewNames = [...(p.meta.views || [])];
        // A mailable's view (the route sends a mail): the runtime renders it
        // through the ROUTE's runtime, so the view must be in THIS route's
        // view map. The mailables a route can send are the ones it REACHES:
        // the classes its body instantiates, the listeners of the events it
        // dispatches, and their dependencies - a route that dispatches an event
        // whose listener sends a mailable needs that mailable's view.
        // The views are attached per route: a mailable no route reaches costs
        // no route a view (and one broken mailable view no longer skips every
        // route of the app).
        const routeReach = reachableClasses(p.meta.newClasses, classesMeta, {
          classMeta: classesCompile.meta,
          dumpClasses: classesDump.classes,
          events: classesDump.events,
        });
        for (const mailable of reachedMailables(routeReach.reached, classesDump.classes)) {
          for (const v of mailViewsByClass[mailable] || []) routeViewNames.push(v);
        }
        if (p.meta.usesPaginator) routeViewNames.push(paginationView);
        const routeViews = viewsFor(routeViewNames);
        const missingView = routeViews.find((v) => !compiledViews.has(v));
        if (missingView) {
          // A mailable's view that did not compile: the reason names the
          // mailable (the class that renders it) and the route that reaches it -
          // the route would answer 500 where Laravel sends the mail.
          const mailableOf = Object.keys(mailViewsByClass).find(
            (m) => (mailViewsByClass[m] || []).includes(missingView)
          );
          const reason = viewSkipReason.get(missingView);
          const why = reason ? ' — ' + reason : '';
          const skipReason = mailableOf
            ? `the view "${missingView}" of the mailable ${mailableOf} did not compile${why}`
            : `view "${missingView}" did not compile${why}`;
          console.log(`  controller ${routeLabelOf(p.route)}: skipped — ${skipReason}`);
          recordControllerSkip(p, skipReason);
          continue;
        }
        // The CORS paths (HandleCors): the compiled worker does not add the CORS
        // headers, so a route under a CORS path is skipped (a silent answer
        // without the headers would break the browser's CORS).
        const corsPath = corsPathFor(routeUriOf(p.route));
        if (corsPath) {
          const skipReason = `the app configures CORS for "${corsPath}" and the compiled worker does not add the CORS headers — remove the CORS config (config/cors.php) or answer the preflight on the platform`;
          console.log(`  controller ${routeLabelOf(p.route)}: skipped — ${skipReason}`);
          recordControllerSkip(p, skipReason);
          continue;
        }
        const isExtraVerb = extraVerbsFor(p.route).includes(p.verb);
        // `--` keeps the extra-verb slug apart from a base route slug
        // (POST /posts -> "posts--post" vs GET /posts/{post} -> "posts-post").
        // A domain route carries a host hash so two hosts on one URI cannot
        // overwrite each other's controller module.
        const moduleBase = controllerModuleBase(p.route);
        const slug = isExtraVerb
          ? `${moduleBase}--${String(p.verb).toLowerCase()}`
          : moduleBase;
        const routeBindingMeta = metaForRoute(p.route);
        const meta = {
          routeUri: routeUriOf(p.route),
          // The pagination view (the framework's `pagination::tailwind`): the
          // handler imports it when the route has a paginator.
          paginationView,
          // A paginator in the method + the kinds of the data the views get.
          usesPaginator: !!p.meta.usesPaginator,
          viewDataKinds: p.meta.viewDataKinds || {},
          bindingFields: routeBindingMeta.bindingFields || {},
          scopeBindings: routeBindingMeta.scopeBindings === true,
          preventsScopedBindings: routeBindingMeta.preventsScopedBindings === true,
          withTrashed: routeBindingMeta.withTrashed === true,
          routeParams: (() => {
            const names = (s) =>
              (String(s || '').match(/\{([^}]+)\}/g) || []).map((m) =>
                m.slice(1, -1).replace(/[?*]$/, '').split(':')[0]
              );
            const seen = [];
            // Symfony's RouteCompiler orders host variables before path ones;
            // the router already binds both into ctx.params.
            for (const name of [...names(routeBindingMeta.domain), ...names(routeUriOf(p.route))]) {
              if (!seen.includes(name)) seen.push(name);
            }
            return seen;
          })(),
          // The auth provider model (`$request->user()->posts()`): the
          // compiler seeds its FQCN so relation calls on the current user are
          // compiled without naming the User class in the controller.
      authUser: authUserFqcn,
      // The route's normalized middleware: the controller emitter uses it
          // to know when auth/guest middleware resolves the auth user model.
          middleware: (metaForVerb(p.route, p.verb) || routeBindingMeta).middleware || [],
          models: (() => {
            // The models this route uses: the classes in the body + the
            // model-bound parameters (the implicit route-model binding), plus
            // the Eloquent auth provider model so `$request->user()->relation()`
            // has its declared relation metadata. Relation targets join too:
            // loading a relation runs the target model's global scopes/events.
            const list = [];
            const seen = new Set();
            const push = (alias, fqcn) => {
              if (!fqcn || seen.has(fqcn)) return;
              seen.add(fqcn);
              const d = modelDump.get(fqcn) || {};
              list.push({
                alias,
                fqcn,
                // The methods the app declares on the model (the relations, the
                // accessors): the compiler rejects them (a relation read as a
                // property used to answer null - a wrong answer, silently).
                notCompiled: (d.notCompiled || []).filter(
                  (n) =>
                    !(compiledAccessors.get(fqcn) || []).includes(n) &&
                    !(compiledMutators.get(fqcn) || []).includes(n)
                ),
                // The relations the model declares: a property read of one is
                // COMPILED (a lazy load), not refused. A relation whose model
                // is not compiled is dropped here, so it stays refused.
                relations: (Array.isArray(d.relations) ? d.relations : []).filter((r) =>
                  modelDump.has(r.related) && modelDump.get(r.related).model
                ),
                // The route-model binding key ('id' by default) + the key.
                routeKey: d.routeKey || d.primaryKey || 'id',
                primaryKey: d.primaryKey || 'id',
                softDeletes: !!d.softDeletes,
                globalScopes: Array.isArray(d.globalScopes) ? d.globalScopes : [],
                modelEvents: Array.isArray(d.events) ? d.events : [],
                dispatchesEvents: Array.isArray(d.dispatchesEvents) ? d.dispatchesEvents : [],
                attributeMethods: Array.isArray(d.attributeMethods) ? d.attributeMethods : [],
                unsupportedCasts: Array.isArray(d.unsupportedCasts) ? d.unsupportedCasts : [],
                mutatorErrors: mutatorErrorByFqcn.get(fqcn) || [],
              });
              for (const rel of Array.isArray(d.relations) ? d.relations : []) {
                if (rel && rel.related && modelDump.has(rel.related)) {
                  push(String(rel.related).split('\\').pop(), rel.related);
                }
              }
            };
            for (const c of p.meta.classes || []) {
              const d = modelDump.get(c.fqcn);
              if (!d || !d.model) continue;
              push(c.alias, c.fqcn);
            }
            for (const param of p.meta.params || []) {
              if (param.inject === 'request') continue;
              if (!param.typeFqcn) continue;
              const d = modelDump.get(param.typeFqcn);
              if (!d || !d.model) continue;
              push(param.typeFqcn.split('\\').pop(), param.typeFqcn);
            }
            for (const fqcn of authProviderFqcns) {
              const d = modelDump.get(fqcn);
              if (!d || !d.model) continue;
              push(fqcn.split('\\').pop(), fqcn);
            }
            return list;
          })(),
          views: routeViews,
          constants,
          formRequests,
          // The Gate metadata (the policies, their abilities, the guest rules).
          policies: policiesMeta,
          // The GLOBAL Gate::define() abilities: the compilable ones (a
          // 'Class@method' string callback) reach the kernel's gate; a closure
          // never gets here (the transpiler refuses the call).
          gateDefinitions: Object.fromEntries(
            Object.entries((policyDump.globals || {}).definitions || {}).filter(
              ([, d]) => d && d.kind === 'string' && d.callback
            )
          ),
          classes: classesMeta,
          // The object store: the app's default disk (the compiled rung has ONE
          // store — the padanan for it) + the configured disk names.
          storage: {
            defaultDisk: runtimeConfig['filesystems.default'] || null,
            disks: Array.isArray(runtimeConfig['filesystems.disks'])
              ? runtimeConfig['filesystems.disks']
              : [],
          },
          // Hash::make() must use the app's configured bcrypt rounds.
          hashRounds: Number(runtimeConfig['hashing.bcrypt.rounds'] ?? 12) || 12,
        };

        // @lw-precompute: the PHP controller is the source of truth. Its real
        // answer is generated by a build-time oracle, compared with the
        // checked-in fixture (a mismatch is a BUILD FAILED), and then handed
        // to the emitter as a literal response — no bcrypt at request time.
        let precompute = null;
        try {
          precompute = precomputeDirective(readFileSync(p.file, 'utf8'), p.method);
        } catch (e) {
          fail(`controller ${routeLabelOf(p.route)}: ${e.message}`);
        }
        if (precompute) {
          const fixturePath = resolveFixturePath(appDir, precompute.path);
          const fixture = readFixture(fixturePath);
          let raw = '';
          try {
            raw = execFileSync(
              PHP,
              [
                '-d', 'display_errors=stderr',
                join(pkgDir, 'tools', 'controller-oracle.php'),
                appDir,
                `${p.fqcn}@${p.method}`,
              ],
              { cwd: appDir, env: childEnv(), encoding: 'utf8', maxBuffer: 1 << 20, timeout: 120000 }
            );
          } catch (e) {
            fail(
              `controller ${routeLabelOf(p.route)}: @lw-precompute PHP oracle failed for ${p.fqcn}@${p.method}\n` +
                String(e.stderr || e.message || '').trim()
            );
          }
          let oracle = null;
          try {
            oracle = assertResponseShape(JSON.parse(raw), 'PHP oracle answer');
            assertFixtureFresh(fixture, oracle);
            // The body must really be PHP's JSON encoding of the same data —
            // the emitter bakes the body bytes verbatim into the worker.
            if (phpJsonEncode(oracle.json) !== oracle.body) {
              throw new Error(
                `PHP body is not phpJsonEncode(json): ${JSON.stringify(oracle.body)} vs ${JSON.stringify(phpJsonEncode(oracle.json))}`
              );
            }
          } catch (e) {
            fail(`controller ${routeLabelOf(p.route)}: @lw-precompute ${e.message}`);
          }
          meta.precomputed = { ...fixture, fixture: relPath(fixturePath) };
          console.log(
            `  controller ${routeLabelOf(p.route)}: precomputed ${p.fqcn}@${p.method} from ${relPath(fixturePath)} (PHP oracle verified)`
          );
        }
        const metaPath = join(metaDir, slug + '.meta.json');
        writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        const outPath = join(dist, 'src', 'controllers', slug + '.mjs');
        try {
          execFileSync(
            process.execPath,
            [
              join(pkgDir, 'compiler', 'bin', 'controller.mjs'),
              'emit',
              '--file', p.file,
              '--method', p.method,
              '--meta', metaPath,
              '--out', outPath,
              '--installed', installedMetaPath,
            ],
            { cwd: appDir }
          );
          // A handler that queues a job writes a `lw_jobs` row the CRON
          // TRIGGER drains. With no trigger the job would never run, so the
          // build refuses it below (the route itself is fine - the deployment
          // is not). The pushed FQCN(s) are kept too: the drain runs a job only
          // when its class COMPILED (worker.mjs reads `methods.handle` from
          // dist/src/classes.generated.mjs), so a push of a job the class
          // compiler refused is refused below as well.
          const emitted = readFileSync(outPath, 'utf8');
          if (emitted.includes('rt.queuePush(')) {
            queuePushes.push(routeLabelOf(p.route));
            for (const m of emitted.matchAll(/rt\.queuePush\(\s*("(?:[^"\\]|\\.)*")/g)) {
              queueJobs.push({ route: routeLabelOf(p.route), job: JSON.parse(m[1]) });
            }
          }
          if (isExtraVerb) {
            verbControllers.push({ route: p.route, verb: p.verb, slug, fqcn: p.fqcn, method: p.method });
            console.log(`  controller ${p.verb} ${routeLabelOf(p.route)} -> dist/src/controllers/${slug}.mjs (${p.fqcn}@${p.method})`);
          } else {
            controllerRoutes.set(p.route, { slug, fqcn: p.fqcn, method: p.method });
            console.log(`  controller ${routeLabelOf(p.route)} -> dist/src/controllers/${slug}.mjs (${p.fqcn}@${p.method})`);
          }
          emittedCount++;
        } catch (e) {
          const detail = formatControllerError(e);
          console.log(`  controller ${routeLabelOf(p.route)}: skipped — ${detail}`);
          recordControllerSkip(p, detail);
          // The upload: the operator needs to know that the edge has no
          // multipart parser and what to do about it (an object store — R2
          // asks for a credit card; the free path is the D1 blob store — or
          // remove/disable the upload).
          if (/an uploaded file/.test(detail)) {
            console.log(
              '     ! this route uploads a file: the edge has no multipart parser. Bind R2\n' +
                '       ("r2_buckets": [{"binding":"R2","bucket_name":"<bucket>"}] in wrangler.jsonc - R2 asks for a\n' +
                '       credit card; the free path is the D1 blob store, 1.4 MB per object) or remove/disable\n' +
                '       the upload in this route.'
            );
          }
        }
      }
      if (emittedCount) {
        console.log(`• controllers transpiled: ${emittedCount}/${targets.length}`);
        for (let i = needsPort.length - 1; i >= 0; i--) {
          if (controllerRoutes.has(needsPort[i].key ?? needsPort[i].route)) needsPort.splice(i, 1);
        }
      }
      // A route a COMPILED controller serves is NOT a snapshot: the build-time
      // page is the fallback for a route the build could not compile. Keeping
      // both hid the controller (the shadow compared a page baked at build
      // time and called it parity - a stale answer for anything that depends
      // on the request: a query string, a row created during the run).
      for (const route of [...snapshots]) {
        if (!controllerRoutes.has(route)) continue;
        snapshots.splice(snapshots.indexOf(route), 1);
        for (const file of snapshotFiles(route)) {
          const outPath = assertContainedSnapshotPath(publicRoot, file);
          try {
            rmSync(outPath, { force: true });
          } catch {
            /* the page was never written */
          }
        }
        console.log(`  snapshot ${route} dropped - the compiled controller serves it`);
      }

      // The Storage facade needs an object store: the app's local disk is
      // object storage at the edge (there is no local filesystem). R2 when the
      // app binds it, else the D1 blob store (one row per object - no extra
      // Cloudflare product, no card). With neither, the compiled handler would
      // only fail at request time - catch it here, where the build can still
      // tell the operator what to add.
      if (emittedCount) {
        const controllerDir = join(dist, 'src', 'controllers');
        const controllerSources = readdirSync(controllerDir)
          .filter((f) => f.endsWith('.mjs'))
          .map((f) => readFileSync(join(controllerDir, f), 'utf8'));
        usesStorage = controllerSources.some((s) => s.includes('rt.storage()'));
        if (usesStorage) {
          if (hasBinding(appDir, 'r2_buckets', 'R2')) {
            console.log('• Storage:: -> R2 (the R2 binding)');
          } else if (hasBinding(appDir, 'd1_databases', 'DB')) {
            console.log('• Storage:: -> the D1 blob store (no R2 binding): one row per object in lw_blobs.');
            console.log('  Free-plan limits apply: 100k row writes/day, 5M row reads/day, 500 MB per database, 1.4 MB per object.');
            console.log('  Bind an R2 bucket ("r2_buckets": [{"binding":"R2",...}]) for real object storage (it asks for a credit card).');
          } else {
            note({ route: null, area: 'runtime', severity: DECLARED, cause: 'a compiled controller uses the Storage facade, but the app binds neither R2 nor D1 — at the edge there is no local filesystem, so Storage::put/get/exists/delete have no object store to back them', fix: 'add the D1 binding (the app ships a D1 blob store, no extra product) or an R2 bucket to wrangler.toml. Until then, Storage facade calls return null at request time.', paths: [{ tier: 'free', what: 'add the D1 binding to wrangler.toml ({"d1_databases":[{"binding":"DB",...}]}) — the app ships a D1 blob store (one row per object in lw_blobs), no extra Cloudflare product' }, { tier: 'paid', what: 'or bind an R2 bucket ({"r2_buckets":[{"binding":"R2",...}]}) — real object storage, asks for a credit card' }] });
          }
        }
        // The compiled cache store is the D1-backed `database` store (the
        // Laravel DatabaseCacheStore, oracle-verified). A compiled route that
        // uses the cache on another driver (redis, memcached, file, ...) would
        // read and write a DIFFERENT store - a silent divergence. The build
        // stops instead.
        const usesCache = controllerSources.some((s) => s.includes('rt.cache()'));
        if (usesCache && runtimeConfig['cache.driver'] !== 'database') {
          note({ route: null, area: 'config', severity: DECLARED, cause: `a compiled controller uses the cache, but cache.driver is '${runtimeConfig['cache.driver']}' — the compiled rung has exactly one cache store: the D1-backed 'database' store`, fix: 'set CACHE_STORE=database (with the cache + cache_locks tables) or write a port for the route. Until then, cache reads/writes hit a different store than the compiled rung expects — a silent divergence.', paths: [{ tier: 'free', what: 'set CACHE_STORE=database and migrate the cache + cache_locks tables — the compiled rung then reads/writes the D1-backed store' }, { tier: 'free', what: 'or write a port for the route (the port handles the cache)' }] });
        }
      }
    }
  }
}

// Extra verbs that compiled to their own handler no longer need a port; the rest
// stay as partials so `--strict` still fails on them.
{
  // A PORT answers every verb on its route (the worker dispatch keys "METHOD
  // uri" to the port for each method the route declares), so a route the
  // registry already answers with a port is resolved for ALL its verbs - not
  // only the ones a compiled controller happened to pick up.
  const portRoutes = new Set(portEntries.map(([route]) => route));
  const resolved = new Set(verbControllers.map((v) => v.route + ' ' + v.verb));
  for (const p of partials) {
    const key = p.key ?? p.route;
    if (portRoutes.has(routeUriOf(key))) for (const m of p.methods) resolved.add(key + ' ' + m);
  }
  const remaining = [];
  for (const p of partials) {
    const key = p.key ?? p.route;
    const left = p.methods.filter((m) => !resolved.has(key + ' ' + m));
    if (left.length) remaining.push(variantEntry(key, { methods: left }));
  }
  partials.length = 0;
  partials.push(...remaining);
}

// Always emit the registries the worker template imports (models, policies,
// classes) - even when NO controller compiled and no dump ran. The template is
// copied into dist unconditionally, so a missing registry is a bundler error
// ("Could not resolve ./classes.generated.mjs") instead of the build naming the
// routes it skipped. A real registry (written earlier) wins.
const writeFallbackRegistry = (name, body) => {
  const file = join(dist, 'src', name);
  if (!existsSync(file)) writeFileSync(file, body);
};
writeFallbackRegistry(
  'models.generated.mjs',
  COMPILED_BANNER + '\nimport { Model } from \'../kernel/model.mjs\';\n\nexport const models = { };\nexport const routeMap = {};\n'
);
writeFallbackRegistry(
  'policies.generated.mjs',
  COMPILED_BANNER + '\nexport const policies = {};\nexport const gateDefinitions = {};\n'
);
writeFallbackRegistry(
  'classes.generated.mjs',
  COMPILED_BANNER + '\nexport const classes = {};\nexport const eventListeners = {};\nexport default classes;\n'
);

// ---------- 3d. schema snapshot ----------
// Keep the count so the success footer can name the D1 tables and remind the
// operator that the schema statement must be applied ONCE by hand. The schema
// itself was compiled at the top of the build (it also seeds the DB sandbox).
let schemaTableCount = 0;
if (!existsSync(schemaPath)) {
  // #309: `tools/schema-compile.php` can die before it writes the snapshot (an
  // app whose boot helper is missing, a fatal the migrate run swallowed, a
  // failed write). Copying a file that is not there threw a raw ENOENT from
  // `cpSync`; the build must instead say WHAT is missing and stop.
  note({
    severity: BLOCK,
    area: 'schema',
    cause: 'tools/schema-compile.php produced no schema snapshot (dist/schema.json)',
    fix: 'run `node tools/schema-compile.php <out>` (or the build with LW_DEBUG=1) and read the PHP error above; usually a migration that cannot run against SQLite, a missing boot helper, or an unwritable cache dir',
  });
  fail('schema snapshot missing — tools/schema-compile.php wrote no ' + relPath(schemaPath));
}
cpSync(schemaPath, join(dist, 'schema.json'));
console.log('  -> dist/schema.json');

// The same schema as plain SQL. `npx laravel-workers deploy` applies it to the
// selected D1; the manual equivalent is
// `wrangler d1 execute DB --file=dist/schema.sql`. The blob store table (the
// Storage facade on D1) is included when the app uses Storage::.
{
  const head =
    '-- laravel-workers: the D1 schema for this app\n' +
    '-- apply: npx laravel-workers deploy --mode 3\n' +
    '-- manual: npx wrangler d1 execute DB --file=dist/schema.sql --remote\n';
  const blob = usesStorage
    ? '\n-- the Storage facade on D1 (one row per object)\n' + BLOB_DDL + ';\n'
    : '';
  // #738: the render is `tools/schema-sql.mjs` so the unique/partial indexes
  // Laravel declares as separate `CREATE INDEX` statements travel with the
  // tables (see that file's header, and tools/tests/schema-sql.test.mjs).
  let rendered;
  try {
    rendered = renderSchemaSql(JSON.parse(readFileSync(schemaPath, 'utf8')), { head, blob });
  } catch {
    fail('the schema snapshot could not be read as JSON. Fix the schema compilation before deploying.');
  }
  writeFileSync(join(dist, 'schema.sql'), rendered.sql);
  schemaTableCount = rendered.tableCount;
  console.log(
    `  -> dist/schema.sql (${rendered.tableCount} table(s)` +
      (rendered.indexCount ? ` + ${rendered.indexCount} index(es)` : '') +
      (usesStorage ? ` + ${BLOB_TABLE}` : '') +
      ')'
  );

  // #737: a migration that mutates an existing table (`Schema::table()`,
  // `Schema::drop()`, ...) cannot reach an EXISTING D1 through this tool — the
  // snapshot is CREATE-only, `deploy` skips the schema when the D1 has tables,
  // and `--schema=apply` re-runs the CREATEs, which fails on the first table
  // that exists. ADVISORY, not BLOCK: a fresh database gets the final shape
  // from the snapshot and needs nothing extra, so a green build stays green —
  // the operator with a live D1 is the one who has to act. The docs used to
  // present `--schema=apply` as this path's escape hatch; the deploy help
  // already said it cannot be.
  const mutating = mutatingMigrations(appDir);
  if (mutating.length) {
    note({
      route: null,
      area: 'schema',
      severity: ADVISORY,
      cause:
        `${mutating.length} migration(s) mutate an EXISTING table (${mutating.join(', ')}): ` +
        'dist/schema.sql is CREATE-only, so they cannot reach a D1 that already has that table',
      fix:
        'nothing to do for a fresh D1 (the snapshot carries the final shape); for a D1 that already has the ' +
        'table, apply the change yourself in `npx wrangler d1 execute DB --command "ALTER TABLE ..." --remote` ' +
        '- see the deploy section of docs/CI.md',
    });
  }
}

// ---------- 4. copy static assets ----------
// Static Assets IS the document root at the edge: every public entry ships or
// the URL 404s. The policy is recursive and consistent at every depth
// (tools/snapshot-assets.mjs): all *.php, dotfiles/secrets/.htaccess and Vite
// hot/dev markers are ignored anywhere; `.well-known/**` public metadata is the
// one dot-directory copied recursively. Every ignored entry is logged with its
// reason, and a post-copy gate refuses any unsafe file that still reached
// dist/public (e.g. from a future copy/generation path).
try {
  copyPublicAssets({ appDir, distDir: dist, log: console.log });
  const checked = assertSafePublicTree(join(dist, 'public'));
  console.log(`  public assets: recursive PHP/dotfile/dev-marker filter verified (${checked.checked} file(s))`);
} catch (e) {
  fail(e.message);
}

// ---------- 5. worker + ports + routes ----------
const workerCandidates = [join(appDir, 'src/worker.mjs'), join(pkgDir, 'src/worker.mjs')];
const workerSrc = firstExisting(workerCandidates);
if (!workerSrc) fail('no worker template found — looked for src/worker.mjs in the app and in the package (reinstall laravel-workers)');
if (runtimeAppKey && workerSrc !== join(pkgDir, 'src/worker.mjs')) {
  fail('the runtime APP_KEY build requires the built-in Worker template to load the secret binding; pass --inline-app-key to embed the key in a custom worker');
}
cpSync(workerSrc, join(dist, 'src/worker.mjs'));
const portsCandidates = [
  ...(lwPortsDir ? [lwPortsDir] : []),
  join(appDir, 'src/ports'),
  join(appDir, 'ports'),
  join(appDir, 'edge/src/ports'),
  join(pkgDir, 'src/ports'),
];
const portsSrc = firstExisting(portsCandidates) || join(pkgDir, 'src/ports');
if (portsSrc === lwPortsDir) console.log(`• ports: LW_PORTS_DIR -> ${portsSrc}`);
const missingPortFiles = [
  ...portEntries.map(([route, name]) => [route, String(name)]),
  ...[...middlewarePortsMap.entries()].flatMap(([route, slugs]) => slugs.map((s) => [route, s])),
].filter(([, slug]) => !existsSync(assertContainedPortPath(portsSrc, slug)));
if (missingPortFiles.length)
  fail(
    'port file(s) missing in ' + portsSrc + ': ' +
      missingPortFiles.map(([route, slug]) => `${route} -> ${slug}.mjs`).join(', ') +
      ' — create them, fix the "ports"/"middlewarePorts" mapping in registry.json, or point LW_PORTS_DIR at the right directory'
  );
const missingGuardPorts = guardEntries.filter(([, slug]) => !existsSync(assertContainedPortPath(portsSrc, slug)));
if (missingGuardPorts.length)
  fail(
    'guard port file(s) missing in ' + portsSrc + ': ' +
      missingGuardPorts.map(([guardDriver, slug]) => `driver '${guardDriver}' -> ${slug}.mjs`).join(', ') +
      ' — a guard port exports `default { async user(ctx) { return user | null } }` (see docs/PACKAGE-PORTS.md, "A guard port, in practice")'
  );
if (existsSync(portsSrc)) {
  cpSync(portsSrc, join(dist, 'src/ports'), { recursive: true });
} else {
  mkdirSync(join(dist, 'src/ports'), { recursive: true });
  console.log('  ! no ports directory found — created empty dist/src/ports');
}
cpSync(join(pkgDir, 'kernel'), join(dist, 'kernel'), { recursive: true });
// kernel/auth.mjs and kernel/hash.mjs import bcryptjs (pure JS, WebCrypto
// fallback). The dist tree is what Wrangler bundles, so the package must live
// inside it: a bare `bcryptjs` import from <app>/dist resolves only if
// <app>/dist/node_modules/bcryptjs exists (the app itself need not depend on it).
let bcryptSrc = [join(pkgDir, 'node_modules', 'bcryptjs'), join(appDir, 'node_modules', 'bcryptjs')].find((p) =>
  existsSync(join(p, 'index.js'))
);
if (!bcryptSrc) {
  // npm hoists a package dependency to the consumer's top-level node_modules,
  // so it is often NOT under <pkgDir>/node_modules. Resolve it the same way
  // Node resolves the import, then copy the resulting package.
  try {
    bcryptSrc = dirname(createRequire(import.meta.url).resolve('bcryptjs'));
  } catch {
    // reported below
  }
}
if (bcryptSrc && existsSync(join(bcryptSrc, 'index.js'))) {
  cpSync(bcryptSrc, join(dist, 'node_modules', 'bcryptjs'), { recursive: true });
} else {
  fail(
    'bcryptjs is missing — kernel/auth.mjs and kernel/hash.mjs import it, and the dist bundle cannot resolve it.\n' +
      '  Reinstall laravel-workers (npm i) or add bcryptjs to the app and run npm i.'
  );
}
cpSync(join(pkgDir, 'compiler', 'runtime'), join(dist, 'src', 'runtime'), { recursive: true });

const builtAt = new Date().toISOString();

// Provenance for the artifact: which commit this dist came from, and which tool
// built it. `status` reads it back (dist/build-info.json), `deploy` records the
// same identity in lw-state.json, and `deploy` tags the wrangler version with the
// commit so Cloudflare's own `wrangler deployments list` can name the source
// instead of `Unknown (deployment)` — the question this answers is "which commit
// is live" (docs/EVIDENCE.md finding 4).
//
// Deliberately NOT served anywhere: `/health` carries `builtAt` only, because the
// app's commit is the app's business and a public endpoint should not announce it.
const toolVersion = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
const source = sourceIdentity(appDir);
writeFileSync(
  join(dist, 'build-info.json'),
  JSON.stringify({ toolVersion, builtAt, source }, null, 2) + '\n'
);
// A uri's base entry answers only its main verb; extra verbs (POST on a
// snapshotted GET uri, etc.) get their own table entry below so router.routeKey()
// — which keys a handler by the entry's first method — resolves each verb.
const baseMethodsFor = (route) => {
  const all = [...(methodsFor.get(route) || new Set())];
  const extras = extraVerbsFor(route);
  if (!extras.length) return all;
  const kept = all.filter((m) => !extras.includes(m));
  return kept.length ? kept : all;
};
const routeTable = routes.map((route) => {
  const uri = routeUriOf(route);
  const ignored = registryEntryForRoute(ignoreMap, route);
  const ported = registryEntryForRoute(portEntries, route);
  // One route, two handlers is a contradiction: `ignore` says "the edge does
  // not serve this", `ports` says "it does". Picking one silently dropped the
  // port's verbs (PUT /profil had no handler while the build stayed green), so
  // the build names the conflict instead of guessing.
  if (ignored && ported) {
    fail(
      `registry.json declares ${routeLabelOf(route)} in BOTH "ports" and "ignore" — the port answers the route and the ignore removes it.\n` +
        '  keep "ports" and let the port answer the verbs it does not implement (405/404), or keep "ignore" and drop the port.'
    );
  }
  if (ignored) {
    return { uri, ...metaForRoute(route), methods: baseMethodsFor(route), kind: 'ignore', reason: ignored[1] };
  }
  if (ported) {
    const slug = ported[1];
    // A port is app-authored code, not a compiled method: it answers EVERY verb
    // the route declares. baseMethodsFor() drops the "extra" verb (POST on a
    // GET+POST route) because a COMPILED controller gets that verb's own entry,
    // which does not exist for a port -- the port would then never be reached.
    return { uri, ...metaForRoute(route), methods: [...(methodsFor.get(route) || new Set())], kind: 'port', controller: slug };
  }
  // A view whose compile failed has NO controller (the loop above pushed a
  // needsPort finding and moved on), so it must fall through to `unhandled`
  // instead of emitting `import handlerN from './controllers/undefined.mjs'`
  // - an import wrangler cannot resolve.
  const viewEntry = registryEntryForRoute(viewMap, route);
  if (viewEntry && controllerByRoute.has(route)) {
    const slug = controllerByRoute.get(route);
    const view = viewEntry[1];
    return { uri, ...metaForRoute(route), methods: baseMethodsFor(route), kind: 'view', view, controller: slug };
  }
  // Route::redirect()/permanentRedirect(): the edge serves the redirect itself
  // (a Location response), so it is its own kind - not a controller to compile.
  // The handler substitutes the destination's {param}s from the request path
  // and answers the recorded status (301 for permanentRedirect, else 302).
  // Every verb the route declares gets a handler: `redirect()` registers with
  // `any()`, so OPTIONS/QUERY included. The extra-verb pass above skips this
  // route (there is nothing "extra" to refuse - the handler covers those verbs).
  if (redirectMap.has(route)) {
    const { destination, status } = redirectMap.get(route);
    // ALL the route's verbs (redirect registers with any()) are answered by the
    // redirect handler, so they are ALL kept - baseMethodsFor() would filter the
    // non-GET verbs out as "extras", leaving only GET|HEAD handlers. The
    // extra-verb loop skips this route for the same reason.
    const methods = [...(methodsFor.get(route) || new Set())];
    return { uri, ...metaForRoute(route), methods, kind: 'redirect', destination, status };
  }
  if (controllerRoutes.has(route)) {
    const info = controllerRoutes.get(route);
    return { uri, ...metaForRoute(route), methods: baseMethodsFor(route), kind: 'controller', controller: info.slug };
  }
  // registry.static is path-keyed and served from public/: it cannot enforce a
  // route domain. (A domain-bound static entry was turned into needsPort above.)
  const staticEntry = routeDomainOf(route) ? null : registryEntryForRoute(staticMap, route);
  if (staticEntry) {
    const file = staticEntry[1];
    return { uri, ...metaForRoute(route), methods: baseMethodsFor(route), kind: 'snapshot', snapshot: snapshotFiles(uri, file)[0] };
  }
  if (!routeDomainOf(route) && snapshots.includes(uri)) {
    return { uri, ...metaForRoute(route), methods: baseMethodsFor(route), kind: 'snapshot', snapshot: snapshotFiles(uri)[0] };
  }
  return { uri, ...metaForRoute(route), methods: baseMethodsFor(route), kind: 'unhandled' };
});
for (const v of verbControllers) {
  const meta = metaForVerb(v.route, v.verb) || {};
  routeTable.push({
    uri: routeUriOf(v.route),
    name: meta.name ?? null,
    domain: meta.domain ?? null,
    middleware: meta.middleware ?? null,
    methods: [v.verb],
    kind: 'controller',
    controller: v.slug,
  });
}

// The router compiles each entry's URI regex ON FIRST USE, inside the Worker:
// a requirement the JS engine cannot compile (an invalid pattern, or a PCRE
// construct with no JS equivalent) — or one it compiles to a DIFFERENT meaning
// (`\h` is horizontal whitespace in PCRE and the literal 'h' in JS) — would
// then throw, or silently match other paths, on every request that reaches the
// route — a failure the operator only discovers in production. Compile (and
// translate-check) them here instead, where the failure names the route and
// stops the build.
try {
  validateTable(routeTable);
} catch (e) {
  const cause = e && e.message ? e.message : String(e);
  note({
    route: null,
    area: 'route',
    severity: BLOCK,
    cause: 'a route URI cannot be compiled faithfully: ' + cause,
    fix: 'rewrite the `->where($param, $expression)` requirement into a form JS reads the same way as PHP (the common forms are translated; the rest is refused here), then re-run the build',
  });
  fail(
    'a route URI cannot be compiled faithfully: ' + cause + '\n' +
      '  the router would answer a different path (or throw) inside every request that reaches this route, so the build stops instead —\n' +
      '  fix the route pattern/requirement (see the finding above), then re-run the build'
  );
}

// registry.json → "middlewarePorts": annotate the route a port wraps, and refuse
// a route that has NO request-time handler. A middleware port runs inside the
// Worker, so on a `snapshot`/`unhandled` route it would never run — the asset
// bundle (or a 404) answers the request before any JS. That is a silent
// no-op exactly like the bug this seam exists to close, so the build stops.
applyMiddlewarePorts(routeTable, middlewarePortsMap, (route) => !!registryEntry(ignoreMap, route), fail);

// ---------- 5a. middleware audit ----------
// The app's own GLOBAL stack: anything the compiled kernel does not run is
// written to `middleware.prevented` by config-dump and would 500 on every
// request, so the build stops here and names each class.
{
  const prevented = Array.isArray(runtimeConfig['middleware.prevented']) ? runtimeConfig['middleware.prevented'] : [];
  if (prevented.length) {
    for (const cls of prevented) {
      note({
        route: null,
        area: 'middleware',
        severity: BLOCK,
        cause: `bootstrap/app.php puts ${cls} on the global middleware stack, and the compiled rung does not run it`,
        fix: 'drop the class from ->use()/prepend()/append() (or replace() it with a class the kernel honours), or add a port for it — every request would otherwise answer 500' ,
      });
    }
    fail(
      'global middleware the compiled rung does not run:\n  - ' + prevented.join('\n  - ') +
        '\n  remove it from the global stack in bootstrap/app.php, or add a port.'
    );
  }
}
// kernel/http.mjs honours exactly this set. Anything else on a view / controller /
// snapshot route would be bypassed at the edge — fail the build instead.
// The set and the numeric-throttle rule live ONCE (above, at `isHonouredMiddleware`):
// two copies of the same list drift silently (#697).
// The middleware audit walks the route TABLE; a route that never became a
// snapshot or a controller skips it, so its middleware is named from the
// needsPort loop instead. Both sites must emit the same finding — one copy.
const noteUnhonouredMiddleware = (route, middleware, registryRoute = route) => {
  for (const m of middleware) {
    if (isHonouredMiddleware(m)) continue;
    note({ route, area: 'middleware', severity: BLOCK, cause: `runs the "${m}" middleware, which the compiled rung does not honour`, fix: MIDDLEWARE_FIX(m, registryRoute) });
  }
};
{
  const offenders = [];
  let throttleRoutes = 0;
  for (const entry of routeTable) {
    if (
      entry.kind !== 'view' &&
      entry.kind !== 'controller' &&
      entry.kind !== 'snapshot' &&
      entry.kind !== 'redirect'
    ) continue;
    if ((entry.middleware || []).some(isNumericThrottle)) throttleRoutes++;
    const bad = (entry.middleware || []).filter((m) => !isHonouredMiddleware(m));
    if (bad.length) {
      const shown = entry.domain ? `${entry.domain} ${entry.uri}` : entry.uri;
      offenders.push(`${shown} [${bad.join(', ')}] (${entry.kind})`);
      noteUnhonouredMiddleware(shown, bad, entry.uri);
    }
  }
  if (offenders.length) {
    fail(
      'route middleware the compiled rung does not honour:\n  - ' +
        offenders.join('\n  - ') +
        '\n  add a port for these routes, or drop the middleware.\n' +
        '  (named rate limiters — throttle:name — need their AppServiceProvider\n' +
        '  definition; the build only honours numeric throttle:n,m)'
    );
  }
  // `throttle` reads/writes the D1-backed `database` cache store. Without it,
  // the compiled limiter 500s at request time — but the operator can rewrite
  // the app (set CACHE_STORE=database) to make it work. So this is a declared
  // gap, not a hard block: the build ships, and the operator knows exactly
  // what to do to close the gap.
  if (throttleRoutes && runtimeConfig['cache.driver'] !== 'database') {
    note({ route: null, area: 'config', severity: DECLARED, cause: `${throttleRoutes} route(s) use throttle middleware, but cache.driver is '${runtimeConfig['cache.driver']}' — the compiled limiter needs the D1-backed 'database' store`, fix: 'set CACHE_STORE=database and migrate the cache + cache_locks tables (the free path) — or add a port for the throttled routes. Until then the throttled routes 500 at request time.', paths: [{ tier: 'free', what: 'set CACHE_STORE=database in the app and migrate the cache + cache_locks tables — the compiled limiter then reads/writes D1' }, { tier: 'free', what: 'or add a port for the throttled route(s) — the port handles the throttling' }] });
  }
}

const controllerImports = [];
const controllerMap = [];
let controllerIndex = 0;
for (const entry of routeTable) {
  if (entry.kind === 'view' || entry.kind === 'port' || entry.kind === 'controller') {
    assertSafePortSlug(entry.controller);
    const idx = controllerIndex++;
    controllerImports.push(`import handler${idx} from ${portImportSpecifier('./controllers/', entry.controller)};`);
    controllerMap.push({ uri: entry.uri, domain: entry.domain, methods: entry.methods, idx });
  }
}

const routeNames = {};
for (const [key, meta] of metaFor) {
  if (meta.name) routeNames[meta.name] = routeUriOf(key.slice(key.indexOf(' ') + 1));
}

// Middleware ports (registry.json → "middlewarePorts"): a route port that may
// DECLINE to answer. Imported straight from dist/src/ports/<slug>.mjs (no
// controller shim — they are not a route's own handler) and keyed "MW <slug>",
// the key kernel/router.mjs dispatch() resolves by slug before the handler.
const middlewarePortImports = [];
const middlewarePortHandlers = [];
for (const slug of [...new Set([...middlewarePortsMap.values()].flat())]) {
  assertSafePortSlug(slug);
  const idx = middlewarePortHandlers.length;
  middlewarePortImports.push(`import mw${idx} from ${portImportSpecifier('./ports/', slug)};`);
  middlewarePortHandlers.push(`  ${JSON.stringify('MW ' + slug)}: mw${idx},`);
}

const handlersLines = controllerMap.flatMap(({ uri, domain, methods, idx }) => {
  const m = methods && methods.length ? methods : ['GET'];
  // ONE KEY PER VERB: a route may declare GET+POST (Breeze's /login) and the
  // worker dispatch keys on "VERB uri" (or "VERB domain+uri" for a host-bound
  // route, matching kernel/router.mjs routeKey()), so an entry registered only
  // under methods[0] leaves every other verb unrouted.
  return m.map((verb) => `  ${JSON.stringify(runtimeRouteKey({ uri, methods: [verb], domain }))}: handler${idx},`);
});

// Route::redirect()/permanentRedirect() routes are their own handler (not a
// compiled controller): the kernel's redirect-route.mjs answers them — a
// transcription of Illuminate\Routing\RedirectController + Symfony's
// RedirectResponse (destination substitution, encoding, status, headers, body).
// Emitted INLINE per verb, matching the compiled-handler keys.
const redirectHandlersLines = routeTable
  .filter((e) => e.kind === 'redirect')
  .flatMap(({ uri, domain, methods, destination, status }) => {
    const m = methods && methods.length ? methods : ['GET'];
    const destLit = JSON.stringify(destination);
    const statusLit = Number(status) || 302;
    return m.map(
      (verb) =>
        `  ${JSON.stringify(runtimeRouteKey({ uri, methods: [verb], domain }))}: (ctx) => redirectRouteResponse(ctx.request, ctx.routeParams, ${destLit}, ${statusLit}),`
    );
  });

writeFileSync(
  join(dist, 'src', 'routes.generated.mjs'),
  [
    GENERATED_BANNER,
    ...(redirectHandlersLines.length
      ? [`import { redirectRouteResponse } from '../kernel/redirect-route.mjs';`]
      : []),
    ...controllerImports,
    ...middlewarePortImports,
    `export const builtAt = ${JSON.stringify(builtAt)};`,
    'export const routeTable = ' + JSON.stringify(routeTable, null, 2) + ';',
    'export const routeNames = ' + JSON.stringify(routeNames, null, 2) + ';',
    'export const handlers = {',
    ...handlersLines,
    ...redirectHandlersLines,
    ...middlewarePortHandlers,
    '};',
    '',
  ].join('\n')
);
// ---------- 5b. Cloudflare Static Assets routing ----------
// The `include` list comes from the handlers the worker ACTUALLY registers
// (`handlers`, keyed "VERB uri") — not from the route table: a route whose
// controller failed to compile is absent from the worker, so including it would
// send the request to the Worker only to answer its 404 (and it would widen a
// wildcard prefix). One entry per path, since `_routes.json` is path-based.
mkdirSync(join(dist, 'public'), { recursive: true });
const workerPaths = new Map();
const addWorkerPath = (uri, methods) => {
  const path = String(uri === '' ? '/' : uri);
  const who = (methods && methods.length ? methods : ['GET']).join(',');
  // A path served by two verbs with different handlers is still one include rule.
  if (workerPaths.has(path)) workerPaths.get(path).verbs += ' ' + who;
  else workerPaths.set(path, { verbs: who });
};
for (const { uri, methods } of controllerMap) addWorkerPath(uri, methods);
// A Route::redirect()/permanentRedirect() route has no compiled controller, but
// it IS a handler the worker registers (kind 'redirect'). Without an include
// rule Cloudflare answers it from the static bundle — there is no such file, so
// a redirect route 404'd in production and its handler never ran.
for (const entry of routeTable) {
  if (entry.kind === 'redirect') addWorkerPath(entry.uri, entry.methods);
}
const routesJson = buildRoutesJson(
  [...workerPaths.keys()].map((uri) => ({ uri, kind: 'worker' })),
  // `/_routes.json` itself must route through the Worker so the worker-level
  // guard can answer 404 for the manifest metadata instead of the static ASSETS
  // layer exposing its body. `/health` is the worker's built-in health route.
  { publicDirs: ['build'], extraInclude: ['/health', '/_routes.json'] }
);
writeFileSync(join(dist, 'public', '_routes.json'), JSON.stringify(routesJson, null, 2) + '\n');
console.log(`  -> dist/public/_routes.json (${(routesJson.include || []).length} include, ${(routesJson.exclude || []).length} exclude)`);

// 5c. the edge's 404 body. A path in neither `include` nor `exclude` is answered by
// the ASSETS layer, so the app's 404 page has to BE an asset: with
// `assets.not_found_handling: "404-page"` Cloudflare serves the nearest `404.html`
// with a 404 status, and without it the platform's null-body 404 comes back —
// measured live as `GET /nonexistent-route-for-404` -> 404, 0 B while PHP answers the
// app's own page (docs/EVIDENCE.md finding 2).
//
// Written HERE, beside `_routes.json`, because section 4 copies the app's `public/`
// over `dist/public` AFTER the snapshots: a step-3 write would be overwritten by an
// app that ships its own `public/404.html`. Such an app keeps its file — it is the
// app's own choice of 404 page, and the knob serves whichever one is there.
const appFourOhFour = join(appDir, 'public', '404.html');
let servesFourOhFour = false;
if (existsSync(appFourOhFour)) {
  servesFourOhFour = true;
  console.log('  -> public/404.html ships from the app - used as the edge 404 page as-is');
} else {
  const page = renderErrorPage();
  if (page.problem) {
    console.log(`  WARN the edge 404 page was not written: ${page.problem}`);
    note({
      route: null,
      area: 'route',
      severity: DECLARED,
      cause: `a path outside _routes.json keeps the platform's null-body 404: ${page.problem}`,
      fix:
        'make resources/views/errors/404.blade.php renderable at BUILD time - the build renders it through Laravel\'s exception handler, so a view that needs a live database, a session or the request cannot be baked into dist/public/404.html - or ship a public/404.html of your own, which the build uses as the edge 404 page as-is',
    });
  } else {
    const written = writePage('404.html', page.body);
    servesFourOhFour = true;
    console.log(`  -> dist/public/404.html (${written.bytes} bytes, the app's own 404 page)`);
  }
}
if (servesFourOhFour && !servesCustom404(appDir)) {
  console.log('  -> add "not_found_handling": "404-page" to the "assets" block in wrangler.jsonc to serve it');
  note({
    route: null,
    area: 'config',
    severity: DECLARED,
    cause:
      'the build writes dist/public/404.html (the page PHP answers an unknown path with), but the app\'s wrangler config does not ask the ASSETS layer to serve it, so a path outside _routes.json still gets the platform\'s null-body 404',
    fix:
      'add "not_found_handling": "404-page" inside the "assets" block of wrangler.jsonc (or `not_found_handling = "404-page"` under [assets] in wrangler.toml). Cloudflare then serves dist/public/404.html with a 404 status for a request that matches no asset and no include rule. The file ships either way - the switch is the app\'s.',
  });
}

// `needsPortFix(n)` (tools/route-gaps.mjs) turns the reason a route was not
// handled into WHAT TO DO. It lives beside `SKIP_REASONS`/`RUNTIME_REASONS` —
// the constructors this file uses to BUILD those reasons — so a message edit
// cannot silently drop the readiness line to the generic fallback
// (tools/tests/route-gaps.test.mjs pins the pairing). The DB-gap classifier
// stays here and is passed in.

// ---------- 6. coverage report ----------
const unknown = handledRoutes().filter((r) => !routeUris.includes(r));
const stubPorts = findStubPorts(portsSrc);
// A Route::redirect()/permanentRedirect() route is served by the redirect
// handler emitted for it (kind 'redirect'), so it must not stay in needsPort as
// a "no handler" block. The removal runs HERE, before the coverage verdict, and
// not inside the controller-compile step: that step's cleanup is guarded by
// `if (emittedCount)`, so an app whose routes are ALL redirects (nothing to
// compile) never ran it and failed --strict on every route it serves. The
// failure was conditional on unrelated routes - adding one controller made the
// same app build clean - which is why it read as an app problem, not a build one.
for (let i = needsPort.length - 1; i >= 0; i--) {
  if (redirectMap.has(needsPort[i].key ?? needsPort[i].route)) needsPort.splice(i, 1);
}
const runtimeBinding = needsPort.filter((n) => isRuntimeBindingError(n.reason));
const blocked = (needsPort.length - runtimeBinding.length) > 0 || partials.length > 0 || unknown.length > 0 || stubPorts.length > 0 || uncompiledExtraNonPost.length > 0 || hasBlockingControllerSkips(failedControllers);
// `needsPort` and `partials` already report a route+verb as a BLOCK finding;
// `CONTROLLER FAILED` must not print (or turn into a finding) a second row for
// the same route+verb. Merging duplicate controller skips also keeps the
// reason list complete without repeating rows. The original array still drives
// the verdict and --scaffold, so a real skip can never be lost from those.
const reportedFailedControllers = dedupeControllerSkips(failedControllers, {
  needsPort,
  partials,
  mainVerbFor,
});

if (snapshots.length) console.log(`• auto-snapshots (${snapshots.length}): ${snapshots.join(', ')}`);
for (const p of partials)
  console.log(`  WARN ${p.label || p.route}: GET is snapshotted, but ${p.methods.join(', ')} needs a port`);
for (const x of uncompiledExtraNonPost)
  console.log(`  WARN ${x.label || x.route}: ${x.verb} needs a port (only GET/POST handlers are compiled)`);
for (const n of needsPort) console.log(`  UNHANDLED ${n.label || n.route}: ${n.reason}`);
for (const f of reportedFailedControllers) console.log(`  CONTROLLER FAILED ${f.verb} ${f.label || f.route}: ${f.reason}`);
if (needsPort.length)
  console.log('  -> add a port, a "static" entry, or "ignore" (with a reason) in registry.json');
if (unknown.length) console.log(`  registry entries not found in route:list: ${unknown.join(', ')}`);
if (stubPorts.length)
  console.log(
    `  STUB ${stubPorts.length} port(s) not implemented yet (returning 501): ${stubPorts
      .map((n) => relative(appDir, join(portsSrc, n)))
      .join(', ')}`
  );
for (const [route, reason] of ignoreMap) {
  const ids = routeIdsForUri(route);
  for (const id of ids.length ? ids : [null]) {
    console.log(`  IGNORED ${id ? routeLabelOf(id) : route} -- ${reason || 'no reason given'}`);
  }
}
if (!blocked)
  console.log(
    `• coverage: all ${routes.length} route(s) handled — static ${staticMap.length}, snapshots ${snapshots.length}, ports ${portEntries.length}, controllers ${controllerRoutes.size}, extra-verb controllers ${verbControllers.length}, ignored ${ignoreMap.length}`
  );

// Every undecided route becomes a finding with the action that resolves it.
// The reasons above are already specific ("dynamic segment", "HTTP 500"); what
// the operator lacks is the STEP, so each row names one.
for (const n of needsPort) {
  const shown = n.label || n.route;
  if (isRuntimeBindingError(n.reason)) {
    note({ route: shown, area: 'route', severity: DECLARED, cause: `needs a runtime binding (auto-gap): ${n.reason}`, fix: 'the build cannot prerender a route that needs a live connection -- give the build a reachable database (a sqlite fallback via config/database.php is the free path) or declare the binding in wrangler.jsonc (d1_databases) / set the env at deploy time; the edge then serves the route' });
  } else {
    note({ route: shown, area: 'route', severity: BLOCK, cause: `no handler: ${n.reason}`, fix: needsPortFix(n, isRuntimeBindingError) });
  }
  // A route that never became a snapshot or a controller skips the middleware
  // audit above (that one walks the route TABLE), so its middleware is never
  // named - and the reason it could not be served is usually the middleware,
  // not the status it happened to answer. `verified` reads as "HTTP 500"; the
  // truth is a stage the compiled rung does not run.
  noteUnhonouredMiddleware(n.label || n.route, middlewareForRoute(n.key ?? n.route) || [], n.route);
}
for (const p of partials) note({ route: p.label || p.route, area: 'route', severity: BLOCK, cause: `GET is snapshotted, but ${p.methods.join(', ')} has no handler`, fix: `write a port for ${p.methods.join('/')} ${p.label || p.route} (build --scaffold), or ignore the route with a reason` });
for (const x of uncompiledExtraNonPost) note({ route: x.label || x.route, area: 'route', severity: BLOCK, cause: `${x.verb} has no handler (only GET/POST/PUT/PATCH/DELETE compile)`, fix: `write a port for ${x.verb} ${x.label || x.route}, or ignore the route with a reason` });
for (const u of unknown) note({ route: u, area: 'registry', severity: BLOCK, cause: 'registry.json names this route, but `artisan route:list` has no such route', fix: 'fix the path in registry.json (it must match route:list exactly), or delete the entry' });
for (const ss of stubPorts) note({ route: null, area: 'route', severity: BLOCK, cause: `the port ${relPath(join(portsSrc, ss))} is still the scaffold stub (it answers 501)`, fix: 'implement the handler against env.DB (or another binding), then re-run the build' });
for (const f of reportedFailedControllers) note(controllerSkipFinding(f));
// An `ignore` is a decision, not a failure: it ships, so it is reported as a
// declared gap and never changes a green build into a red one. List every
// matched variant (domain + URI), because one path-keyed ignore removes all of
// them and the reader must see each domain it takes away.
for (const [route, reason] of ignoreMap) {
  const ids = routeIdsForUri(route);
  const labels = ids.length ? ids.map((id) => routeLabelOf(id)) : [route];
  for (const label of labels) {
    note({ route: label, area: 'route', severity: DECLARED, cause: `ignored -- ${reason || 'no reason given'}`, fix: reason ? null : 'registry.json: give the "ignore" entry a reason (the next reader needs it)' });
  }
}


// ---------- 6b. app-source sweep (advisory only) ----------------------------
// The compiler is the authority on what compiles. This sweep is not: it names
// constructs the sandbox CANNOT ever carry even if the route is compiled, so
// the operator fixes them before hitting the first build failure. Advisory
// means severity = ADVISORY: green builds are not turned red by this list.
// We walk only app/ (not vendor/) because everything outside the app is
// framework code -- the build already refuses or ignores it correctly.
{
  const sweepDir = join(appDir, 'app');
  if (existsSync(sweepDir)) {
    const files = [];
    const walk = (d) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (lstatSync(p).isDirectory()) {
          walk(p);
          continue;
        }
        if (!e.endsWith('.php')) continue;
        try {
          files.push({ file: relPath(p), source: readFileSync(p, 'utf8') });
        } catch {
          /* unreadable file: not a build input */
        }
      }
    };
    walk(sweepDir);
    for (const f of sweepAppSources(files)) note(f);
  }
}

// ---------- 7. scaffold stubs for routes that need a port ----------

if (scaffold && (needsPort.length || failedControllers.length)) {
  const scaffoldTargets = new Set([
    ...needsPort.map((n) => n.key ?? n.route),
    ...failedControllers.map((f) => f.key ?? f.route),
  ]);
  const entries = controllerStubEntries(needsPort, failedControllers, {
    slugifyRoute,
    extraVerbsFor: (route) => {
      const ids = routeIdsForUri(route);
      const list = ids.length ? ids : [route];
      return [...new Set(list.flatMap((id) => extraVerbsFor(id)))].map((v) => String(v).toUpperCase());
    },
  }).filter((entry) => {
    const variants = routeIdsForUri(entry.route);
    const working = variants.filter((id) => !scaffoldTargets.has(id));
    if (!working.length) return true;
    console.log(
      `  scaffold: skipped ${entry.route} — a path-keyed registry port would also replace the handled route(s) ` +
        `${working.map(routeLabelOf).join(', ')}; implement the path port manually or ignore the route with a reason`
    );
    return false;
  });
  for (const { route, verb, slug } of entries) {
    const stubDir = isNpmMode ? (portsSrc !== join(pkgDir, 'src/ports') ? portsSrc : join(appDir, 'src/ports')) : join(pkgDir, 'src/ports');
    mkdirSync(stubDir, { recursive: true });
    const stub = assertContainedPortPath(stubDir, slug);
    if (existsSync(stub)) {
      console.log(`  scaffold: ${relative(appDir, stub)} already exists`);
    } else {
      writeFileSync(stub, buildStubSource(route, verb));
      console.log(`  scaffolded ${relative(appDir, stub)} (${STUB_MARKER} — build --strict fails until implemented)`);
    }
  }
  const { registry: nextRegistry, added } = mergePorts(registry, entries);
  if (added.length) {
    writeFileSync(registryPath, serializeRegistry(nextRegistry));
    for (const { route, slug } of added) {
      console.log(`  registry.json: "ports" += ${JSON.stringify(route)}: ${JSON.stringify(slug)}`);
    }
  } else {
    console.log('  registry.json: all scaffolded ports already registered');
  }
}
if (blocked && !scaffold) {
  if (needsPort.length || failedControllers.length) console.log('  (tip: re-run with --scaffold to generate + register port stubs)');
  else if (stubPorts.length) console.log('  (tip: implement the stub port(s), then re-run)');
}
if (strict && blocked) {
  const stubNote = stubPorts.length
    ? ` — ${stubPorts.length} port(s) are still scaffold stubs (returning 501): ${stubPorts.join(', ')}`
    : '';
  // Count the findings themselves, not the route arrays - the routes were
  // re-checked into multiple findings (one per unresolved middleware), and
  // that's what the readiness block above prints.
  const blocking = findings.filter((f) => f.severity === BLOCK).length;
  fail(
    'coverage check failed (--strict)' +
      ` — ${blocking} finding(s) need a decision, listed above` +
      (scaffold ? ' — port stubs were scaffolded + registered; implement them, then re-run' : '') +
      stubNote
  );
}

// A queued job with no cron trigger never runs: the route would answer 200 and
// the work would silently never happen (Laravel runs it). This runs LAST -
// `queuePushes` is filled while the controllers are emitted.
//
// The check reads the build-time schedule (`cronTriggers`), but a Controller may
// own its own cron trigger through the OUTER web surface instead: `POST
// /__lw/cron` (kernel/worker.mjs, gated on `LW_CRON_SECRET`) runs `runSchedule`
// AND `drainQueue` over the same `lw_jobs` table. That is the documented
// padanan for an app with no consumer runtime, so refusing the push would be
// refusing the app's only queue path. `GET` reaches this check (the compiler
// only turns `Job::dispatch()` into `rt.queuePush(` inside a GET handler: a
// POST controller is emitted elsewhere), so the app answers it by routing a GET
// to the dispatching Controller - `GET /jobs` in lw-showcase. When it does, the
// queue cause below is set DECLARED (it shows in the verdict and the route
// ships) instead of BLOCK.
// Cron triggers the operator declared DIRECTLY in wrangler.jsonc/toml
// (`triggers.crons`), as opposed to the ones the build derives from the app's
// own schedule. A deployed Worker drains the D1 `lw_jobs` table from whichever
// trigger fires, so a push is only a silent no-op when NEITHER source has a
// trigger. lw-showcase, for one, registers no schedule on purpose and relies on
// its wrangler cron (`*/5 * * * *`) to drain — the schedule-only check below
// would refuse that push even though the deployed trigger runs it.
// `tools/wrangler-crons.mjs` owns both readers (and pins them with tests); the
// `warn` below is what keeps a malformed config from being reported as "no cron
// trigger" — the file is the operator's to fix, and the verdict names it.
const deployedCronTriggers = wranglerCronTriggers(appDir, (message) => console.log(`  ! ${message}`));
const queueCronSecret = !!process.env.LW_CRON_SECRET;
if (
  queuePushes.length &&
  !(cronTriggers && cronTriggers.length) &&
  !deployedCronTriggers.length
) {
  const queuePaths = [
    { tier: 'free', what: 'expose the HTTP cron face: set LW_CRON_SECRET and call `POST /__lw/cron` with `X-LW-Cron` - it runs the schedule AND drains lw_jobs (the same drain the deployed trigger runs)' },
    { tier: 'free', what: 'add `[triggers] crons = ["*/1 * * * *"]` to wrangler.toml - the compiled rung writes the job to the D1 lw_jobs table and the cron trigger drains it (free accounts get 5 triggers)' },
    { tier: 'free', what: 'or dispatch inline with QUEUE_CONNECTION=sync when the work is small enough to finish in the request' },
    { tier: 'paid', what: 'Cloudflare Queues with a consumer you write - charged per operation' },
  ];
  for (const route of queuePushes) note({ route, area: 'queue', severity: queueCronSecret ? DECLARED : BLOCK, cause: 'dispatches a queued job, but the worker has no build-time cron trigger', fix: queueCronSecret ? 'the build ran with LW_CRON_SECRET set, so the HTTP cron face is armed: POST /__lw/cron drains lw_jobs (and runs the schedule). Set the same secret on the deployed Worker, or add a wrangler.toml cron trigger.' : 'add `[triggers] crons = ["*/1 * * * *"]` to wrangler.toml (a Worker has no long-lived consumer), or dispatch the job inline (QUEUE_CONNECTION=sync)', paths: queuePaths });
  if (!queueCronSecret) {
    fail(
      'the route(s) ' + queuePushes.join(', ') + ' dispatch a queued job, but the worker has no cron trigger - ' +
        'a Worker has no long-lived queue consumer, so the job would never run. Add a cron trigger ' +
        '(wrangler.toml `[triggers] crons = ["*/1 * * * *"]`), bind LW_CRON_SECRET so the HTTP cron face ' +
        'drains lw_jobs, or dispatch the job inline ' +
        "(Laravel's sync driver) instead"
    );
  }
}

// A pushed job whose class did not COMPILE can never run either: the drain
// builds its handler map from the compiled classes (src/worker.mjs reads
// `methods.handle` out of dist/src/classes.generated.mjs), so the row would sit
// until the drain dropped it - the work would silently never happen while the
// route still answered 200. Laravel runs the job, so the build refuses the
// deployment and names the class compiler's own reason for the class.
const uncompiledJobs = queueJobs.filter((e) => !compiledClassFqcns.has(e.job));
if (uncompiledJobs.length) {
  const routes = [...new Set(uncompiledJobs.map((e) => e.route))];
  const jobs = [...new Set(uncompiledJobs.map((e) => e.job))];
  for (const e of uncompiledJobs) {
    const why = queueClassErrors.get(e.job);
    note({
      route: e.route,
      area: 'queue',
      severity: BLOCK,
      cause: 'dispatches the job ' + e.job + ', but that class did not compile' + (why ? ' - ' + why : ''),
      fix: 'make the job class compile (the class compiler error above names it) — the cron drain runs a job only when its class compiled, so an uncompiled job is a silent no-op',
      paths: [
        { tier: 'free', what: 'fix the class so it compiles (the reason above is the class compiler\'s own), then re-run the build' },
        { tier: 'free', what: 'or dispatch inline with QUEUE_CONNECTION=sync when the work fits in the request — but an uncompiled class cannot run there either, so the class still has to compile' },
      ],
    });
  }
  fail(
    'the route(s) ' + routes.join(', ') + ' dispatch a queued job whose class did not compile (' + jobs.join(', ') +
      ') - the cron drain runs a job only when its class compiled, so the job would never run while the route ' +
      'answered 200. Fix the class compiler error named above'
  );
}

// ---------- the Blade seam verdict ----------
// "0 diverged" is the evidence that the PHP Blade compiler can be dropped from
// this path; a silent pass would hide the one number that matters.
if (!bladeOff) {
  console.log(
    `• blade2php: ${blade.checked} view(s) compiled byte-identical to Laravel` +
      (bladeLaravel ? ` (${bladeLaravel})` : '') +
      (blade.diverged || blade.failed ? ` — ${blade.diverged} diverged, ${blade.failed} failed (PHP compiler used for those)` : '')
  );
}

// ---------- every config key the compiled code reads ----------
// The dump carries the framework keys plus the groups registry.json declares,
// as a FLAT map of dotted paths, and `rt.config(k)` answers only an exact own
// key (`compiler/runtime/rt-from-context.mjs` — `hasOwnProperty(configCtx, k)`,
// then the caller's default, then a loud throw). The gate asks the SAME
// question, so a compiled `config('x.y')` the dump cannot answer fails the build
// instead of shipping a worker that answers null (a wrong value) or throws a 500.
// A NON-LITERAL call (`config('app.' . $k)` compiles to
// `rt.config(rt.concat("app.", v_k))`) cannot be resolved to ONE key here, but
// the PREFIX it reads from can: a dynamic read under a prefix the dump carries
// no key for throws `config: missing key ... with no default` for EVERY value of
// $k, which is the same 500 the literal case above prevents (S25). A read whose
// key is fully dynamic (`config($k)`) still cannot be checked — the runtime
// answers the dump's value, the caller's default, or throws, never a silent null.
{
  // The fix hint both config-gate failures end with: name the group(s) so the
  // reader knows what to add to registry.json. One copy — the two failures
  // differ in their cause, not in what the reader must do.
  const configFixHint = (groups) =>
    '  fix: add the group to registry.json "config" (e.g. "config": ' +
    JSON.stringify(groups) + ') if the values are not credentials';
  const { missing, uncovered } = configGateMissing(scanConfigReads(join(dist, 'src')), runtimeConfig);
  if (missing.length) {
    const groups = [...new Set(missing.map((k) => k.split('.')[0]))];
    fail(
      'the compiled code reads config key(s) the runtime dump does not carry: ' + missing.join(', ') +
        ' — at the edge those throw `config: missing key ... with no default` (a 500) where PHP\n' +
        '  answers the value (or null, for a key the app never set)\n' +
        configFixHint(groups)
    );
  }
  // A dynamic read can answer any key under its prefix, so "does the dump carry
  // a key under this prefix at all" is what decides between a usable read and a
  // guaranteed throw (`configGateMissing`). Only the group is named in the fix
  // hint: that is what registry.json declares.
  if (uncovered.length) {
    const groups = [...new Set(uncovered.map((p) => p.split('.')[0]))];
    fail(
      'the compiled code reads config under prefix(es) the runtime dump carries no key for: ' +
        uncovered.join(', ') +
        ' — the key is built at request time (`config("app." . $k)`), so EVERY value throws\n' +
        '  `config: missing key ... with no default` (a 500)\n' +
        configFixHint(groups)
    );
  }
}

if (runtimeAppKey) {
  // Prerenders, generated PHP contexts and app-supplied assets can also
  // carry the build-time key. Refuse to publish literal or URL-encoded copies.
  const spellings = appKeySpellings(String(runtimeConfig['app.key']));
  for (const file of listBuildArtifacts(dist)) {
    const path = join(dist, file);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const bytes = readFileSync(path);
    if (spellings.some((secret) => file.includes(secret) || bytes.includes(secret))) {
      fail(`an emitted artifact contains the build-time APP_KEY (${file}). Remove the key from compiled views, configuration and static assets.`);
    }
  }
}

// ---------- the swap ----------
// Every check passed and every artifact landed in the staging directory: move
// the previous `dist/` aside and put the new one in its place. A build that
// failed above never reaches this line, so `dist/` still holds the last build
// that COMPLETED (compiler/src/dist-swap.mjs).
commitDist(dist, distFinal);

// Restore the Vite dev marker BEFORE hashing the final cache inputs and writing
// the stamp: the stamp must describe the tree the next build will actually see
// (the old order hashed while public/hot was moved aside and wrote a stamp that
// immediately missed after restoreHot()). The marker is also excluded from the
// cache key itself in tools/build-cache.mjs (defense in depth). Everything the
// build reads through `@vite` has already been written by this point.
restoreHot();

// The cache check ran before APP_KEY generation and vendor provisioning. Those
// steps mutate inputs (.env, vendor/composer/installed.php), so hash again now:
// the stamp must describe the tree the next build will actually see, otherwise
// the first build after `key:generate`/`vendor:ensure` can never hit.
//
// --no-cache is read-opt-out, not write-blind: a forced build still mutates
// hashed inputs itself (the prerender boots write sessions through the app's
// sqlite cache table, and `database/` hashing tracks that file), so without
// this write-through every build after a forced one would first pay an
// unexplained full rebuild.
try {
  const finalInfo = computeBuildCacheKey(buildCacheKeyInputs());
  const artifacts = listBuildArtifacts(distFinal);
  const artifactDigest = hashBuildArtifacts(distFinal, artifacts);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    cacheStampPath,
    JSON.stringify(
      {
        version: 3,
        key: finalInfo.key,
        artifacts,
        artifactDigest,
        createdAt: new Date().toISOString(),
        files: finalInfo.files,
        bytes: finalInfo.bytes,
        phpVersion: resolved && resolved.version,
        dist: relPath(distFinal),
        // The verdict travels with the stamp so a cache hit can still print it.
        readiness: renderReadiness(findings),
      },
      null,
      2
    )
  );
  if (noCache) console.log('  build cache: stamp refreshed — the next run without --no-cache can hit');
} catch (e) {
  console.log(`  (warning: build cache stamp not written: ${String(e.message || e).slice(0, 160)})`);
}

console.log(
  `done. dist: ${relative(appDir, distFinal)}  (static: ${staticMap.length}, snapshots: ${snapshots.length}, ports: ${portEntries.length}, controllers: ${controllerRoutes.size}, ignored: ${ignoreMap.length})`
);

// The build is green: say what that green MEANS. A green build with two
// ignored routes is not the same product as one with none, and the operator
// must see the difference here - not discover it at the edge.
console.log(renderReadiness(findings));

// The first deploy needs the D1 schema to exist before the worker serves
// requests. `npx laravel-workers deploy` does that (and D1 provisioning) in one
// guided command; the manual Wrangler route is printed for operators who
// manage Cloudflare themselves. The build runs neither: both need an account
// and auth token, and creating a database is provisioning, not compiling.
if (schemaTableCount) {
  console.log(
    `  schema: ${relPath(join(distFinal, 'schema.sql'))} (${schemaTableCount} table(s))\n` +
      '    apply:  npx laravel-workers deploy --mode 3  (guided: also creates/reuses D1)\n' +
      '    manual: npx wrangler d1 execute DB --file=dist/schema.sql --remote'
  );
}
console.log(
  '  next:   npx laravel-workers deploy --mode 3  (guided: build + D1 + schema + deploy)\n' +
    '  manual: npx wrangler deploy               (after the D1 schema exists)\n' +
    '  local:  npx wrangler dev                  (preview without deploying)'
);
