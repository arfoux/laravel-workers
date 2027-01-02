// tools/tests/build-domain-routes.test.mjs - domain-aware route tables through
// a REAL build.
//
// Same-URI routes coexist in a Laravel app when their domains differ:
// a hostless `/shared`, `/shared` on `admin.example.com`, and `/shared` on
// `{tenant}.example.com`. The route scan, booted-route metadata, controller
// compilation and table emission must keep three separate variants - three
// route ids, three handler keys, three route names and three controller modules
// - and the generated router must dispatch each host to its own controller.
//
// This is the build-level sibling of kernel/tests/router.test.mjs (which pins
// routeKey/match/dispatch on hand-written tables) and route-map.test.mjs (the
// route() name table). It builds a temp copy of the oracle app with the route
// set replaced, following redirect-coverage.test.mjs / runtime-app-key.test.mjs:
// without LW_LARAVEL_APP (or parity-app / e2e-app) it skips, and
// tools/oracle-ran.mjs runs it for real in the parity-oracle job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { oracleAppRoot, oracleSkip } from '../../kernel/tests/oracle-app.mjs';

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILD = path.join(PKG_DIR, 'build.mjs');
const PHP = process.env.PHP_BIN || 'php';
const SOURCE_APP = oracleAppRoot();
const SKIP_REASON = SOURCE_APP ? false : oracleSkip('build-domain-routes.test.mjs');

const SKIP_DIRS = new Set(['vendor', 'node_modules', 'dist', '.cache', '.git', '.wrangler']);

const BOOTSTRAP = `<?php

use Illuminate\\Foundation\\Application;
use Illuminate\\Foundation\\Configuration\\Exceptions;
use Illuminate\\Foundation\\Configuration\\Middleware;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(web: __DIR__.'/../routes/web.php')
    ->withMiddleware(function (Middleware $middleware): void {
        //
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        //
    })->create();
`;

// The admin route spells its domain with a scheme on purpose: Route::getDomain()
// strips it, and the build must key the route and emit the handler by the bare
// host (`admin.example.com`), not by the URL.
const ROUTES = `<?php

use App\\Http\\Controllers\\DomainAdminController;
use App\\Http\\Controllers\\DomainHostlessController;
use App\\Http\\Controllers\\DomainTenantController;
use Illuminate\\Support\\Facades\\Route;

Route::get('/shared', [DomainHostlessController::class, 'index'])->name('shared');
Route::domain('https://admin.example.com')->get('/shared', [DomainAdminController::class, 'index'])->name('admin.shared');
Route::domain('{tenant}.example.com')->get('/shared', [DomainTenantController::class, 'index'])->name('tenant.shared');
`;

const CONTROLLERS = {
  'app/Http/Controllers/DomainHostlessController.php': `<?php

namespace App\\Http\\Controllers;

class DomainHostlessController extends Controller
{
    public function index()
    {
        return response('hostless');
    }
}
`,
  'app/Http/Controllers/DomainAdminController.php': `<?php

namespace App\\Http\\Controllers;

class DomainAdminController extends Controller
{
    public function index()
    {
        return response('admin');
    }
}
`,
  'app/Http/Controllers/DomainTenantController.php': `<?php

namespace App\\Http\\Controllers;

class DomainTenantController extends Controller
{
    public function index(string $tenant)
    {
        return response('tenant:' . $tenant);
    }
}
`,
};

/** A directory link (junction on Windows, a plain dir symlink elsewhere). */
function linkDir(target, at) {
  symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * Rebuild `vendor/` inside the fixture: `autoload.php` and `composer/` are real
 * COPIES, every package directory is a junction to the source app. Copying the
 * composer dir keeps `$baseDir` inside the fixture, so PHP resolves our new
 * `App\Http\Controllers\*` classes from the fixture rather than the source app.
 * (Same provisioning as kernel/tests/login-flow.test.mjs.)
 */
function provisionVendor(dir) {
  const src = path.join(SOURCE_APP, 'vendor');
  const dst = path.join(dir, 'vendor');
  mkdirSync(dst, { recursive: true });
  cpSync(path.join(src, 'autoload.php'), path.join(dst, 'autoload.php'));
  cpSync(path.join(src, 'composer'), path.join(dst, 'composer'), { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'composer' || entry.name === 'autoload.php') continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) linkDir(from, to);
    else cpSync(from, to);
  }
}

/** Remove every LINK in the fixture's `vendor/` without following it. */
function unlinkVendorLinks(dir) {
  const vendor = path.join(dir, 'vendor');
  let entries;
  try {
    entries = readdirSync(vendor, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const p = path.join(vendor, entry.name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isSymbolicLink()) continue;
    try {
      rmdirSync(p);
    } catch {
      try {
        rmSync(p, { force: true });
      } catch {
        /* best effort: the recursive remove below still runs */
      }
    }
  }
}

/**
 * The source app's `config` declaration, without its route policy. The copy
 * still carries the app's PHP classes and vendor packages, so keep the config
 * groups the source app declared (a class reading an undeclared group would
 * fail --strict on an unrelated route); drop static/ports/ignore/snapshots.
 */
function fixtureRegistry() {
  const file = path.join(SOURCE_APP, 'registry.json');
  if (!existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`the source app's registry.json is not valid JSON (${file}): ${e.message}`);
  }
  const config = Array.isArray(parsed.config) ? parsed.config.map(String) : [];
  return config.length ? { config } : null;
}

function makeFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'lw-domain-routes-'));
  t.after(() => {
    unlinkVendorLinks(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  cpSync(SOURCE_APP, dir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(SOURCE_APP, src);
      if (!rel) return true;
      if (SKIP_DIRS.has(rel.split(path.sep)[0])) return false;
      return path.basename(src) !== 'registry.json';
    },
  });
  provisionVendor(dir);

  // Minimal bootstrap: web routes + our controllers only. It drops the source
  // app's health route, api/console route files and custom middleware so the
  // route table under test is exactly the three `/shared` variants.
  writeFileSync(path.join(dir, 'bootstrap', 'app.php'), BOOTSTRAP);
  writeFileSync(path.join(dir, 'routes', 'web.php'), ROUTES);
  if (existsSync(path.join(dir, 'routes', 'api.php'))) {
    writeFileSync(path.join(dir, 'routes', 'api.php'), '<?php\n');
  }
  if (existsSync(path.join(dir, 'routes', 'console.php'))) {
    writeFileSync(path.join(dir, 'routes', 'console.php'), '<?php\n');
  }
  // No source views: nothing here renders Blade, and a source view calling
  // @vite without a built manifest would turn the build into a frontend build.
  rmSync(path.join(dir, 'resources', 'views'), { recursive: true, force: true });

  for (const [rel, body] of Object.entries(CONTROLLERS)) {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }

  const registry = { autoSnapshot: false, ...(fixtureRegistry() || {}) };
  writeFileSync(path.join(dir, 'registry.json'), JSON.stringify(registry, null, 2) + '\n');
  return dir;
}

test('same-URI routes on different domains keep separate route ids, handlers, names and controllers', { skip: SKIP_REASON }, async (t) => {
  const dir = makeFixture(t);
  const res = spawnSync(process.execPath, [BUILD, '--strict', '--no-cache'], {
    cwd: dir,
    env: { ...process.env, LW_NO_BUILD_CACHE: '1', PHP_BIN: PHP },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const log = `${res.stdout || ''}${res.stderr || ''}`;
  if (res.error) throw new Error(`domain-routes build failed to start: ${res.error.message}`);
  assert.equal(res.status, 0, `the strict build must succeed for same-URI domain routes:\n${log}`);

  const dist = (rel) => path.join(dir, 'dist', rel);
  const { routeTable, handlers, routeNames } = await import(pathToFileURL(dist('src/routes.generated.mjs')).href);
  const { routeMap } = await import(pathToFileURL(dist('src/models.generated.mjs')).href);
  const { dispatch } = await import(pathToFileURL(dist('kernel/router.mjs')).href);

  // --- route table: three variants, each carrying its own host metadata ---
  assert.equal(routeTable.length, 3, `expected 3 route-table entries, got:\n${JSON.stringify(routeTable, null, 2)}`);
  assert.deepEqual(
    routeTable.map((r) => r.domain ?? '<hostless>').sort(),
    ['<hostless>', '{tenant}.example.com', 'admin.example.com'].sort(),
    'each route must preserve its domain (hostless stays null, scheme stripped, placeholder kept)'
  );
  const byDomain = (domain) => routeTable.find((r) => r.domain === domain);
  const hostless = byDomain(null);
  const admin = byDomain('admin.example.com');
  const tenant = byDomain('{tenant}.example.com');
  assert.ok(hostless && admin && tenant, 'expected hostless, admin and tenant route entries');
  for (const entry of routeTable) {
    assert.equal(entry.uri, '/shared', 'every variant keeps the same URI');
    assert.equal(entry.kind, 'controller');
  }
  assert.equal(hostless.name, 'shared');
  assert.equal(admin.name, 'admin.shared');
  assert.equal(tenant.name, 'tenant.shared');

  // --- controller output: the hostless route keeps its old slug; every host
  // variant hashes its domain into the module name and emits a real file ---
  assert.equal(hostless.controller, 'shared', 'hostless routes keep the existing module slug');
  assert.match(admin.controller, /^shared--admin-example-com-[0-9a-f]{8}$/);
  assert.match(tenant.controller, /^shared--tenant-example-com-[0-9a-f]{8}$/);
  assert.equal(new Set(routeTable.map((r) => r.controller)).size, 3, 'controller modules must not collide');
  for (const entry of routeTable) {
    assert.ok(
      existsSync(dist(`src/controllers/${entry.controller}.mjs`)),
      `emitted controller module ${entry.controller}.mjs must exist`
    );
  }

  // --- handler keys: domain is part of the key, so same-URI handlers do not
  // overwrite one another and each resolves to a distinct module function ---
  const getKeys = Object.keys(handlers).filter((key) => key.startsWith('GET ')).sort();
  assert.deepEqual(
    getKeys,
    ['GET /shared', 'GET {tenant}.example.com/shared', 'GET admin.example.com/shared'].sort()
  );
  assert.equal(
    new Set(getKeys.map((key) => handlers[key])).size,
    3,
    'each host variant must point at its own compiled handler'
  );

  // --- route names survive per variant, in both the name index and route() ---
  assert.deepEqual(routeNames, {
    shared: '/shared',
    'admin.shared': '/shared',
    'tenant.shared': '/shared',
  });
  assert.deepEqual(routeMap, {
    shared: 'shared',
    'admin.shared': 'shared',
    'tenant.shared': 'shared',
  });

  // --- generated router dispatch: same path, three hosts, three controllers ---
  const call = (host) => dispatch({ method: 'GET', path: '/shared', host }, routeTable, handlers);
  const hostlessRes = await call('any.example.test');
  const adminRes = await call('admin.example.com');
  const tenantRes = await call('acme.example.com');
  assert.equal(hostlessRes && hostlessRes.status, 200);
  assert.equal(hostlessRes.body, 'hostless');
  assert.equal(adminRes && adminRes.status, 200);
  assert.equal(adminRes.body, 'admin');
  assert.equal(tenantRes && tenantRes.status, 200);
  assert.equal(tenantRes.body, 'tenant:acme', 'the {tenant} host parameter must reach the compiled controller');
});
