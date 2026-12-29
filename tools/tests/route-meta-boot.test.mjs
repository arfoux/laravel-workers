// tools/tests/route-meta-boot.test.mjs - route-meta.php must bind a request
// before inspecting the booted router.
//
// A `Route::view(...)` route makes the router/URL generator resolve the
// request while route metadata is collected; without a bound request the
// whole metadata export failed and the build could not compile routes. This
// integration test needs a real Laravel app (LW_LARAVEL_APP or parity-app /
// e2e-app) and skips cleanly without one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { oracleAppRoot, oracleSkip } from '../../kernel/tests/oracle-app.mjs';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const metaPhp = path.join(pkgDir, 'tools', 'route-meta.php');
const PHP = process.env.PHP_BIN || 'php';
const APP = oracleAppRoot();

function hasPhp() {
  return spawnSync(PHP, ['-v'], { stdio: 'ignore' }).status === 0;
}

function routesCached(app) {
  const dir = path.join(app, 'bootstrap', 'cache');
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((f) => /^routes-/.test(f));
}

const skip = !APP
  ? oracleSkip('route-meta-boot.test.mjs')
  : !hasPhp()
    ? `no PHP interpreter (${PHP})`
    : routesCached(APP)
      ? 'the Laravel app has cached routes; route-meta boots routes/web.php'
      : false;

test('route-meta: explicit Route::bind binders are exported for fail-closed build checks', { skip }, () => {
  const webRoutes = path.join(APP, 'routes', 'web.php');
  const original = readFileSync(webRoutes, 'utf8');
  const probe = `lw_bind_probe_${process.pid}`;
  try {
    writeFileSync(
      webRoutes,
      original +
        `\nRoute::bind('${probe}', fn ($value) => $value);\n` +
        `Route::get('/${probe}/{${probe}}', fn () => 'ok');\n`,
      'utf8'
    );
    const out = execFileSync(PHP, [metaPhp], {
      env: { ...process.env, LW_APP_ROOT: APP },
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const meta = JSON.parse(out);
    assert.ok(Array.isArray(meta.binders), 'the export must carry a binders list');
    assert.ok(meta.binders.includes(probe), `expected ${probe} in binders: ${JSON.stringify(meta.binders)}`);
  } finally {
    writeFileSync(webRoutes, original, 'utf8');
  }
});

test('route-meta: a Route::view route exports metadata after boot', { skip }, () => {
  const webRoutes = path.join(APP, 'routes', 'web.php');
  const original = readFileSync(webRoutes, 'utf8');
  const probe = `__lw_view_probe_${process.pid}`;
  try {
    writeFileSync(webRoutes, original + `\nRoute::view('/${probe}', 'welcome');\n`, 'utf8');
    const out = execFileSync(PHP, [metaPhp], {
      env: { ...process.env, LW_APP_ROOT: APP },
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const meta = JSON.parse(out);
    assert.ok(Array.isArray(meta.routes), 'the export must carry a routes list');
    const route = meta.routes.find((r) => r.uri === probe);
    assert.ok(route, `the Route::view route ${probe} must be present in the metadata`);
    assert.ok(Array.isArray(route.resolved) && route.resolved.length > 0, 'its middleware must resolve');
  } finally {
    writeFileSync(webRoutes, original, 'utf8');
  }
});
