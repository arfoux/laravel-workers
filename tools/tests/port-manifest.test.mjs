// tools/tests/port-manifest.test.mjs — PORT_MANIFEST (tools/port-manifest.mjs) is
// the single route catalog for the package-port fleet. This test pins the two
// properties a manifest must never lose:
//
//   1. every slug in the manifest resolves to a real file under
//      `ports/packages/` (a manifest entry pointing at a port file that does not
//      exist would crash the build's import long after the manifest looked fine);
//   2. every route in `registry.example.json` (the reference mapping the docs
//      tell users to copy) is covered by the manifest — a registry key with no
//      manifest entry is a port the fleet documents but nobody can serve.
//
// The manifest is the single source of truth for the ROUTES; the registry is the
// single source of truth for what the example app actually maps. The two must
// agree. (What each route reads from `env` / which tables it touches is NOT in
// the manifest: `tools/port-catalog.mjs` compiles those two inventories out of
// the port sources into `docs/ENV-SECRETS.md` + `docs/D1-SCHEMA.md`, gated by
// `port-catalog --check`. There is nothing to compare a manifest copy against,
// which is exactly why there is no copy.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { PORT_MANIFEST, validateManifest, missingRegistryRoutes, missingManifestFiles, REGISTRY_EXAMPLE_PATH } from '../port-manifest.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function loadRegistryRoutes() {
  const raw = JSON.parse(readFileSync(resolve(repoRoot, REGISTRY_EXAMPLE_PATH), 'utf8'));
  return raw.ports || {};
}

// A manifest is well-formed: structure, `file` shape, methods types.
test('the manifest is structurally valid', () => {
  assert.equal(validateManifest().ok, true, validateManifest().problems.join('\n'));
});

// Every slug the manifest names (route ports and non-route ports alike) must
// resolve to an existing file under `ports/packages/`.
test('every manifest route points at an existing port file', () => {
  const missing = missingManifestFiles(repoRoot);
  assert.deepEqual(missing, [], missing.map((m) => `${m.route} -> ${m.file}`).join('\n'));

  const routeSlugs = new Set(Object.values(PORT_MANIFEST).map((e) => e.slug));
  for (const slug of routeSlugs) {
    const file = resolve(repoRoot, 'ports', 'packages', `${slug}.mjs`);
    assert.equal(existsSync(file), true, `manifest references ports/packages/${slug}.mjs but it does not exist`);
  }
});

// The `file` slot is checked for helpers too, not just route ports: a helper
// carries `methods: []`, so a `methods.length > 0` gate would silently skip it
// and let a moved handler leave a stale `file` behind.
test('missingManifestFiles checks helper entries as well as route ports', () => {
  const nonexistent = resolve(repoRoot, 'no-such-repo-root');
  const missing = new Set(missingManifestFiles(nonexistent).map((m) => m.route));
  const helpers = Object.entries(PORT_MANIFEST)
    .filter(([, entry]) => entry.methods.length === 0)
    .map(([route]) => route);
  assert.ok(helpers.length > 0, 'expected at least one helper entry');
  for (const route of helpers) {
    assert.ok(missing.has(route), `helper ${route} was not file-checked`);
  }
});

// The registry key -> slug mapping and the manifest must agree: every route the
// registry maps is present in the manifest, and its manifest slug must NOT
// contradict the registry's slug.
test('every registry.example.json route is in the manifest', () => {
  const registry = loadRegistryRoutes();
  const missing = missingRegistryRoutes(registry);
  assert.deepEqual(missing, [], missing.map((m) => `/${m.path} -> ${m.slug} is not in PORT_MANIFEST`).join('\n'));

  const slugConflicts = Object.entries(registry)
    .filter(([route]) => route in PORT_MANIFEST)
    .filter(([route, slug]) => PORT_MANIFEST[route].slug !== slug)
    .map(([route, slug]) => `${route}: registry -> ${slug}, manifest -> ${PORT_MANIFEST[route].slug}`);
  assert.deepEqual(slugConflicts, [], slugConflicts.join('\n'));
});

// Manifest entries have a `methods` array (non-empty for a route port, empty
// for a non-route port) and their `file` matches the port file for `slug`.
test('each route entry declares methods and the slug file', () => {
  for (const [route, entry] of Object.entries(PORT_MANIFEST)) {
    assert.ok(Array.isArray(entry.methods), `${route}: methods must be an array`);
    assert.match(entry.file, /^ports\/packages\/[a-z0-9-]+\.mjs$/, `${route}: file shape`);
    assert.equal(entry.file, `ports/packages/${entry.slug}.mjs`, `${route}: file must match slug`);
    if (entry.methods.length === 0) {
      assert.equal(route, entry.slug, `${route}: a non-route port must be keyed by its slug`);
    } else {
      assert.ok(entry.methods.length > 0, `${route}: methods must be non-empty`);
      assert.ok(route.startsWith('/'), `${route}: a route port must be keyed by its path`);
    }
  }
});

// Middleware ports (localization, response-cache) run around a route's handler
// via registry.json's `middlewarePorts`, never as a route port in
// `registry.ports`. The manifest must list them by slug with empty methods,
// never under a made-up route key such as `/localization`.
test('middleware ports are slug-keyed non-route entries, not registry routes', () => {
  const registry = loadRegistryRoutes();
  const registrySlugs = new Set(Object.values(registry));
  for (const slug of ['localization', 'response-cache']) {
    assert.deepEqual(PORT_MANIFEST[slug], {
      slug,
      methods: [],
      file: `ports/packages/${slug}.mjs`,
    }, `${slug} must be a slug-keyed non-route manifest entry with methods: []`);
    assert.equal(`/${slug}` in PORT_MANIFEST, false, `${slug} must not be a route-port manifest key`);
    assert.equal(registrySlugs.has(slug), false, `${slug} must not be mapped under registry.ports`);
  }
});

// webhook-server is a helper now, not a default route: the example registry
// and the route manifest must not map /webhook-server/send (an exposed handler
// was an authenticated signing oracle + arbitrary-https egress). The module
// stays available for in-process app code (e.g. signPayload) and is inventoried
// as a slug-keyed non-route entry.
test('webhook-server is a helper with no default route', () => {
  const registry = loadRegistryRoutes();
  assert.equal('/webhook-server/send' in registry, false);
  assert.equal(Object.values(registry).includes('webhook-server'), false);
  assert.equal('/webhook-server/send' in PORT_MANIFEST, false);
  assert.deepEqual(PORT_MANIFEST['webhook-server'], {
    slug: 'webhook-server',
    methods: [],
    file: 'ports/packages/webhook-server.mjs',
  });
});

// Inventory: every port source under ports/packages/ is represented in the
// manifest, except the two fixed-path-less route ports whose placement is the
// app's choice: `echo` (alternate handler for the colliding
// /broadcasting/auth) and `mollie-webhook` (no path declared). Both are
// documented in docs/PACKAGE-PORTS.md. This is what catches a middleware port
// such as localization silently falling out of the manifest while the docs
// still claim it is inventoried.
test('every shipped port file is inventoried (except the documented path-less two)', () => {
  const dir = resolve(repoRoot, 'ports', 'packages');
  const onDisk = readdirSync(dir)
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => f.slice(0, -4))
    .sort();
  const inventoried = new Set(Object.values(PORT_MANIFEST).map((e) => e.slug));
  const exceptions = new Set(['echo', 'mollie-webhook']);
  const missing = onDisk.filter((slug) => !exceptions.has(slug) && !inventoried.has(slug));
  assert.deepEqual(
    missing,
    [],
    missing.map((slug) => `ports/packages/${slug}.mjs is absent from tools/port-manifest.mjs`).join('\n'),
  );
  for (const slug of ['localization', 'response-cache', 'webhook-server']) {
    assert.ok(onDisk.includes(slug), `${slug} must exist on disk`);
    assert.ok(inventoried.has(slug), `${slug} must be inventoried`);
  }
});
