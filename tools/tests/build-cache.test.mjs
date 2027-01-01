// The build cache key is the only thing standing between a changed binding and
// a replayed (stale) readiness verdict: wrangler.jsonc carries the D1/R2/QUEUE
// bindings the verdict reads, so it is an input like .env.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeBuildCacheKey, listBuildArtifacts, missingBuildArtifacts } from '../build-cache.mjs';
import { hashFor, vendorLiteDir } from '../vendor-lite.mjs';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('a wrangler config change invalidates the build cache', () => {
  const app = mkdtempSync(join(tmpdir(), 'lw-cache-'));
  try {
    writeFileSync(join(app, 'wrangler.jsonc'), '{"name":"a"}\n');
    const args = { appDir: app, pkgDir, php: { version: '8.3.30' }, flags: {}, env: {} };
    const first = computeBuildCacheKey(args);
    assert.equal(computeBuildCacheKey(args).key, first.key, 'an unchanged tree must hit');
    writeFileSync(
      join(app, 'wrangler.jsonc'),
      '{"name":"a","queues":{"producers":[{"queue":"q","binding":"QUEUE"}]}}\n'
    );
    assert.notEqual(
      computeBuildCacheKey(args).key,
      first.key,
      'a binding lives in wrangler.jsonc - a changed binding must rebuild, not replay the verdict'
    );
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test('app-supplied worker and port layouts invalidate the build cache', (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'lw-cache-'));
  t.after(() => rmSync(appDir, { recursive: true, force: true }));
  const key = () => computeBuildCacheKey({ appDir, pkgDir }).key;
  for (const [dir, name] of [['src', 'worker.mjs'], ['src/ports', 'one.mjs'], ['edge/src/ports', 'two.mjs']]) {
    const oldKey = key();
    mkdirSync(join(appDir, dir), { recursive: true });
    writeFileSync(join(appDir, dir, name), 'export default 1;');
    assert.notEqual(key(), oldKey);
    const firstKey = key();
    writeFileSync(join(appDir, dir, name), 'export default 2;');
    assert.notEqual(key(), firstKey);
  }
});

test('the effective APP_KEY mode is part of the build cache key', (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'lw-cache-'));
  t.after(() => rmSync(appDir, { recursive: true, force: true }));
  const base = { appDir, pkgDir, php: { version: '8.3.30' }, env: {} };
  // A pre-flip stamp (argv [] and no runtimeAppKey field) meant an inline-key
  // build. The default now means runtime-key, so that stamp must miss.
  const legacyPlain = computeBuildCacheKey({ ...base, flags: { argv: [] } }).key;
  const defaultRuntime = computeBuildCacheKey({ ...base, flags: { argv: [], runtimeAppKey: true } }).key;
  const inlineKey = computeBuildCacheKey({ ...base, flags: { argv: ['--inline-app-key'], runtimeAppKey: false } }).key;
  const runtimeKey = computeBuildCacheKey({ ...base, flags: { argv: ['--runtime-app-key'], runtimeAppKey: true } }).key;
  assert.notEqual(legacyPlain, defaultRuntime, 'a pre-flip cache stamp must not replay an inline-key artifact');
  assert.notEqual(defaultRuntime, inlineKey, 'an embedded-key artifact must never be replayed for a runtime-key build');
  assert.notEqual(defaultRuntime, runtimeKey, 'explicit compatibility argv still invalidates the cache key');
});

test('vendor-lite read-time and write-time cache keys match before and after provisioning', (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'lw-cache-'));
  const cacheHome = mkdtempSync(join(tmpdir(), 'lw-cache-home-'));
  const previousCacheHome = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cacheHome;
  t.after(() => {
    if (previousCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousCacheHome;
    rmSync(cacheHome, { recursive: true, force: true });
    rmSync(appDir, { recursive: true, force: true });
  });

  // No local vendor/: build.mjs computes the read-time key with vendorDir
  // unset, then ensureVendorLite provisions vendorLiteDir(hashFor(appDir)).
  writeFileSync(join(appDir, 'composer.json'), JSON.stringify({ require: { 'laravel/framework': '^13.0' } }));
  const base = { appDir, pkgDir, php: { version: '8.3.30' }, flags: {}, env: {} };
  const readKey = computeBuildCacheKey(base).key;
  const liteRoot = vendorLiteDir(hashFor(appDir));

  assert.equal(
    computeBuildCacheKey({ ...base, vendorDir: liteRoot }).key,
    readKey,
    'the write-time vendorDir must resolve to the same vendor-lite identity as the read-time key'
  );
  assert.equal(
    computeBuildCacheKey({ ...base, vendorDir: join(liteRoot, 'vendor') }).key,
    readKey,
    'LW_VENDOR_DIR spelled as the inner vendor directory must normalize to the same identity'
  );

  // Provisioning happens after the read-time check; files appearing inside the
  // cache entry must not move the key.
  mkdirSync(join(liteRoot, 'vendor', 'composer'), { recursive: true });
  writeFileSync(join(liteRoot, 'vendor', 'autoload.php'), '<?php return [];');
  writeFileSync(join(liteRoot, 'vendor', 'composer', 'installed.json'), '{"packages":[]}');
  assert.equal(computeBuildCacheKey({ ...base, vendorDir: liteRoot }).key, readKey);
  assert.equal(computeBuildCacheKey(base).key, readKey, 'a provisioned vendor-lite entry must hit on the next read-time check');
});

test('vendor metadata changes invalidate the build cache for local and explicit vendor trees', (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'lw-cache-'));
  const external = mkdtempSync(join(tmpdir(), 'lw-vendor-'));
  t.after(() => {
    rmSync(appDir, { recursive: true, force: true });
    rmSync(external, { recursive: true, force: true });
  });
  const base = { appDir, pkgDir, php: { version: '8.3.30' }, flags: {}, env: {} };
  const vendor = join(appDir, 'vendor');
  mkdirSync(join(vendor, 'composer'), { recursive: true });
  writeFileSync(join(vendor, 'autoload.php'), '<?php return 1;');
  writeFileSync(join(vendor, 'composer', 'installed.json'), '{"packages":[]}');
  const localKey = computeBuildCacheKey(base).key;
  writeFileSync(join(vendor, 'composer', 'installed.json'), '{"packages":[{"name":"a/b"}]}');
  assert.notEqual(computeBuildCacheKey(base).key, localKey, 'changed installed metadata must rebuild');

  const projectVendor = join(external, 'vendor');
  mkdirSync(join(projectVendor, 'composer'), { recursive: true });
  writeFileSync(join(projectVendor, 'autoload.php'), '<?php return 1;');
  writeFileSync(join(projectVendor, 'composer', 'installed.json'), '{"packages":[]}');
  const explicitKey = computeBuildCacheKey({ ...base, vendorDir: external }).key;
  writeFileSync(join(projectVendor, 'autoload.php'), '<?php return 2;');
  assert.notEqual(
    computeBuildCacheKey({ ...base, vendorDir: external }).key,
    explicitKey,
    'LW_VENDOR_DIR pointing at a project directory must hash the inner vendor identity'
  );
});

test('cache key has no wall-clock fallback when composer metadata is absent or unreadable', (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'lw-cache-'));
  const emptyDir = mkdtempSync(join(tmpdir(), 'lw-cache-empty-'));
  const realNow = Date.now;
  let tick = 1000;
  Date.now = () => ++tick;
  t.after(() => {
    Date.now = realNow;
    rmSync(appDir, { recursive: true, force: true });
    rmSync(emptyDir, { recursive: true, force: true });
  });
  const base = (dir) => ({ appDir: dir, pkgDir, php: { version: '8.3.30' }, flags: {}, env: {} });
  writeFileSync(join(appDir, 'composer.json'), '{ not json');
  assert.equal(
    computeBuildCacheKey(base(appDir)).key,
    computeBuildCacheKey(base(appDir)).key,
    'malformed lockless composer.json must not inject Date.now() into the key'
  );
  assert.equal(
    computeBuildCacheKey(base(emptyDir)).key,
    computeBuildCacheKey(base(emptyDir)).key,
    'an app with no composer files still needs a deterministic key'
  );
});

test('LW_BLADE_JS and LW_CRON_SECRET are build cache inputs', (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'lw-cache-'));
  t.after(() => rmSync(appDir, { recursive: true, force: true }));
  const base = { appDir, pkgDir, php: { version: '8.3.30' }, flags: {} };
  const key = (env) => computeBuildCacheKey({ ...base, env }).key;
  assert.notEqual(key({ LW_BLADE_JS: '1' }), key({ LW_BLADE_JS: '0' }), 'LW_BLADE_JS changes the compiled blade output');
  assert.notEqual(key({ LW_CRON_SECRET: 'a' }), key({ LW_CRON_SECRET: 'b' }), 'LW_CRON_SECRET changes the build-time cron verdict');
});

test('artifact inventory detects a missing schema and nested runtime file', (t) => {
  const dist = mkdtempSync(join(tmpdir(), 'lw-dist-'));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  const kernel = join('kernel', 'queue.mjs');
  mkdirSync(join(dist, 'kernel'));
  writeFileSync(join(dist, kernel), 'export {};');
  writeFileSync(join(dist, 'schema.sql'), 'CREATE TABLE sample (id INTEGER);');
  const files = listBuildArtifacts(dist);
  assert.deepEqual(missingBuildArtifacts(dist, files), []);
  rmSync(join(dist, 'schema.sql'));
  rmSync(join(dist, kernel));
  assert.deepEqual(missingBuildArtifacts(dist, files), [kernel, 'schema.sql']);
});
