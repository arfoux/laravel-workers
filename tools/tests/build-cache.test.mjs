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
