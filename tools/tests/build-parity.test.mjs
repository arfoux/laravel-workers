// tools/tests/build-parity.test.mjs — regression tests for the area6 BOCOR
// build/deploy fixes: static snapshot dynamic-source refusal, public asset
// policy, explicit Route::bind fail-closed, cache content integrity/hot marker,
// scheduler fail-closed readiness, and worker asset-path guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import phpParser from 'php-parser';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  classifyPublicAsset,
  copyPublicAssets,
  assertSafePublicTree,
  ensureWorkerFirstAssetsConfig,
} from '../snapshot-assets.mjs';
import { validateStaticSnapshots, scanDynamicAst } from '../snapshot-dynamic.mjs';
import {
  readWranglerQueues,
  scheduleAcknowledgement,
  schedulePolicyFindings,
} from '../snapshot-schedule.mjs';
import { computeBuildCacheKey, hashBuildArtifacts, verifyBuildArtifacts, listBuildArtifacts } from '../build-cache.mjs';
import { explicitBindingConflicts } from '../route-meta.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('explicit Route::bind conflicts fail closed with parameter + route names', () => {
  const conflicts = explicitBindingConflicts(
    [{ uri: 'access/bind-explicit/{bound}' }, { uri: 'posts/{post}' }],
    ['bound']
  );
  assert.deepEqual(conflicts, [
    { route: 'access/bind-explicit/{bound}', param: 'bound', binder: 'bound' },
  ]);
});

test('explicit static snapshot refuses dynamic sources; auth/session are never overridable', () => {
  const routeInfo = new Map([
    ['/audit/static/time', { dynamicSources: ['time', 'headers'] }],
    ['/audit/static/req', { dynamicSources: ['request'] }],
    ['/audit/static/db', { dynamicSources: ['db'] }],
    ['/audit/static/session', { dynamicSources: ['session'] }],
    ['/audit/static/auth', { dynamicSources: ['auth'] }],
    ['/static/pure', { dynamicSources: [] }],
  ]);
  const entries = [...routeInfo.keys()].map((r) => [r, r.slice(1) + '.html']);
  const denied = validateStaticSnapshots({ entries, routeInfo, registry: {} });
  assert.equal(denied.ok, false);
  assert.ok(denied.problems.some((p) => p.route === '/audit/static/time' && p.sources.includes('time')));
  assert.equal(denied.problems.some((p) => p.route === '/static/pure'), false);

  const override = validateStaticSnapshots({
    entries,
    routeInfo,
    registry: { staticUnsafe: { '/audit/static/time': 'frozen nightly timestamp' } },
  });
  assert.equal(override.ok, false, 'auth/session still fail even when an override is declared');
  assert.ok(override.acknowledged.some((a) => a.route === '/audit/static/time'));
  assert.ok(override.problems.some((p) => p.route === '/audit/static/auth' && p.hard));
  assert.ok(override.problems.some((p) => p.route === '/audit/static/session' && p.hard));

  const safeOnly = validateStaticSnapshots({
    entries: [['/static/pure', 'static/pure.html']],
    routeInfo,
    registry: {},
  });
  assert.equal(safeOnly.ok, true);

  const bareKey = validateStaticSnapshots({
    entries: [['audit/static/time/', 'audit/static/time.html']],
    routeInfo,
    registry: { staticUnsafe: { '/audit/static/time': 'explicitly frozen' } },
  });
  assert.equal(bareKey.ok, true, 'route spellings without leading/trailing slash must not bypass the gate');
  assert.equal(bareKey.acknowledged.length, 1);
});

test('snapshot dynamic AST scanner catches time/request/auth/session/db/headers sources', () => {
  const parser = new phpParser({ parser: { extractDoc: false }, ast: { withPositions: true } });
  const ast = parser.parseCode(`<?php
Route::get('/x', function () {
  $n = now();
  $h = request()->header('x-test');
  $s = session('k');
  $u = auth()->user();
  $c = Post::where('id', 1)->count();
  return $n;
});
`);
  const findClosure = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.kind === 'closure' || node.kind === 'arrowfunc') return node;
    if (Array.isArray(node)) {
      for (const x of node) {
        const f = findClosure(x);
        if (f) return f;
      }
      return null;
    }
    for (const v of Object.values(node)) {
      const f = findClosure(v);
      if (f) return f;
    }
    return null;
  };
  const closure = findClosure(ast);
  assert.ok(closure, 'parser must produce a closure node');
  const sources = scanDynamicAst(closure, { imports: { Post: 'App\\Models\\Post' } });
  for (const expected of ['time', 'request', 'headers', 'session', 'auth', 'db']) {
    assert.ok(sources.includes(expected), `expected ${expected} in ${JSON.stringify(sources)}`);
  }
});

test('public asset policy is recursive, keeps .well-known, blocks php/dotfiles/dev markers', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lw-public-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = join(root, 'app');
  const distDir = join(root, 'dist');
  mkdirSync(join(appDir, 'public', 'assets'), { recursive: true });
  mkdirSync(join(appDir, 'public', 'nested', '.secret'), { recursive: true });
  mkdirSync(join(appDir, 'public', '.well-known', 'acme-challenge'), { recursive: true });
  writeFileSync(join(appDir, 'public', 'robots.txt'), 'User-agent: *');
  writeFileSync(join(appDir, 'public', 'assets', 'app.css'), 'body{}');
  writeFileSync(join(appDir, 'public', 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(appDir, 'public', 'index.php'), '<?php echo 1;');
  writeFileSync(join(appDir, 'public', 'nested', 'config.php'), '<?php echo 2;');
  writeFileSync(join(appDir, 'public', 'nested', '.env'), 'SECRET=1');
  writeFileSync(join(appDir, 'public', 'nested', '.htaccess'), 'Deny all');
  writeFileSync(join(appDir, 'public', 'nested', 'app.dev.js'), 'dev');
  writeFileSync(join(appDir, 'public', 'nested', 'hot'), 'http://localhost:5173');
  writeFileSync(join(appDir, 'public', 'nested', 'secret.pem'), '-----BEGIN');
  writeFileSync(join(appDir, 'public', 'nested', '.secret', 'token.txt'), 'nope');
  writeFileSync(join(appDir, 'public', '.well-known', 'security.txt'), 'Contact: mailto:x@example.com');
  writeFileSync(join(appDir, 'public', '.well-known', 'acme-challenge', 'token'), 'abc');
  assert.equal(classifyPublicAsset('.well-known/security.txt').include, true);
  assert.equal(classifyPublicAsset('assets/app.css').include, true);
  assert.equal(classifyPublicAsset('nested/config.php').include, false);
  assert.equal(classifyPublicAsset('nested/.env').include, false);
  const logs = [];
  const res = copyPublicAssets({ appDir, distDir, log: (l) => logs.push(l) });
  assert.equal(res.copied, 5);
  assert.ok(logs.some((l) => l.includes('ignored public/nested/config.php')));
  assert.ok(logs.some((l) => l.includes('ignored public/nested/.env')));
  assert.ok(logs.some((l) => l.includes('ignored public/nested/app.dev.js')));
  const copied = listBuildArtifacts(join(distDir, 'public')).map((f) => f.replace(/\\/g, '/'));
  assert.deepEqual(copied, [
    '.well-known/acme-challenge/token',
    '.well-known/security.txt',
    'assets/app.css',
    'assets/app.js',
    'robots.txt',
  ]);
  assert.doesNotThrow(() => assertSafePublicTree(join(distDir, 'public')));
  writeFileSync(join(distDir, 'public', 'assets', 'leak.php'), '<?php');
  assert.throws(() => assertSafePublicTree(join(distDir, 'public')), /leak\.php/);
});

test('wrangler config normalization enables run_worker_first while preserving JSONC comments', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lw-wrangler-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'wrangler.jsonc');
  writeFileSync(
    file,
    `{
  // keep this comment
  "name": "demo",
  "assets": {
    "directory": "./dist/public",
    "binding": "ASSETS", // trailing comma test
    "not_found_handling": "404-page"
  }
}
`
  );
  const first = ensureWorkerFirstAssetsConfig({ appDir: root });
  assert.equal(first.changed, true);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /\/\/ keep this comment/);
  const cfg = JSON.parse(text.replace(/\/\/.*$/gm, ''));
  assert.equal(cfg.assets.run_worker_first, true);
  assert.equal(cfg.assets.not_found_handling, '404-page');
  assert.equal(ensureWorkerFirstAssetsConfig({ appDir: root }).changed, false);

  writeFileSync(file, '{"name":"a","assets":{"directory":"./dist/public","run_worker_first":false}}\n');
  assert.equal(ensureWorkerFirstAssetsConfig({ appDir: root }).changed, true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).assets.run_worker_first, true);

  writeFileSync(file, '{"name":"a"}\n');
  assert.throws(() => ensureWorkerFirstAssetsConfig({ appDir: root }), /no "assets" object/);

  rmSync(file);
  const toml = join(root, 'wrangler.toml');
  writeFileSync(toml, 'name = "a"\n\n[assets]\ndirectory = "./dist/public"\nbinding = "ASSETS"\n');
  assert.equal(ensureWorkerFirstAssetsConfig({ appDir: root }).changed, true);
  assert.match(readFileSync(toml, 'utf8'), /run_worker_first = true/);
  assert.equal(ensureWorkerFirstAssetsConfig({ appDir: root }).changed, false);
});

test('build cache verifies artifact content hash and ignores public/hot state', (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'lw-cache-'));
  t.after(() => rmSync(appDir, { recursive: true, force: true }));
  mkdirSync(join(appDir, 'public'), { recursive: true });
  writeFileSync(join(appDir, 'public', 'robots.txt'), 'orig');
  writeFileSync(join(appDir, 'public', 'hot'), 'http://localhost:5173');
  const key = () =>
    computeBuildCacheKey({ appDir, pkgDir: ROOT, php: { version: '8.3.30' }, flags: {}, env: {} }).key;
  const withHot = key();
  writeFileSync(join(appDir, 'public', 'hot'), 'http://localhost:9999');
  assert.equal(key(), withHot, 'public/hot must not change the cache input key');
  rmSync(join(appDir, 'public', 'hot'));
  assert.equal(key(), withHot, 'restoring/removing public/hot must not change the cache input key');

  const dist = join(appDir, 'dist');
  mkdirSync(join(dist, 'public'), { recursive: true });
  writeFileSync(join(dist, 'public', 'robots.txt'), 'orig');
  writeFileSync(join(dist, 'src.mjs'), 'export default 1;');
  const files = listBuildArtifacts(dist);
  const digest = hashBuildArtifacts(dist, files);
  const stamp = { version: 3, artifacts: files, artifactDigest: digest };
  assert.equal(verifyBuildArtifacts(dist, stamp).ok, true);
  assert.equal(verifyBuildArtifacts(dist, { ...stamp, artifactDigest: '0'.repeat(64) }).ok, false);
  writeFileSync(join(dist, 'public', 'robots.txt'), 'STALE_DIST_MARKER');
  const tampered = verifyBuildArtifacts(dist, stamp);
  assert.equal(tampered.ok, false);
  assert.match(tampered.reason, /content changed/);
  writeFileSync(join(dist, 'extra.txt'), 'extra');
  const extra = verifyBuildArtifacts(dist, { ...stamp, artifacts: files });
  assert.equal(extra.ok, false);
  assert.ok(extra.extra.includes('extra.txt'));

  const freshFile = join(dist, 'fresh.txt');
  writeFileSync(freshFile, 'fresh');
  const freshFiles = listBuildArtifacts(dist);
  const freshStamp = {
    version: 3,
    artifacts: freshFiles,
    artifactDigest: hashBuildArtifacts(dist, freshFiles),
  };
  rmSync(freshFile);
  const missing = verifyBuildArtifacts(dist, freshStamp);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['fresh.txt']);
});

test('scheduler policy blocks by default, and requires producer + ack with declared gap', (t) => {
  const events = [
    { name: 'audit-every-minute', expression: '* * * * *', command: 'audit:run', without_overlapping: true },
  ];
  const noAck = schedulePolicyFindings({
    events,
    queues: {
      producers: [{ binding: 'QUEUE', queue: 'q' }],
      consumers: [{ queue: 'q' }],
    },
    ack: { acknowledged: false, reason: null },
  });
  assert.equal(noAck.length, 1);
  assert.equal(noAck[0].severity, 'block');
  assert.match(noAck[0].cause, /cannot execute|never execute/);
  assert.match(noAck[0].fix, /scheduleExternalConsumer/);

  const ack = { acknowledged: true, reason: 'external worker' };
  const noProducer = schedulePolicyFindings({
    events,
    queues: { producers: [], consumers: [] },
    ack,
  });
  assert.equal(noProducer.length, 1);
  assert.equal(noProducer[0].severity, 'block');

  const producerOnly = schedulePolicyFindings({
    events,
    queues: { producers: [{ binding: 'QUEUE', queue: 'q' }], consumers: [] },
    ack,
  });
  assert.equal(producerOnly.length, 1);
  assert.equal(producerOnly[0].severity, 'declared');
  assert.match(producerOnly[0].cause, /NO queues\.consumers/);

  const withConsumer = schedulePolicyFindings({
    events,
    queues: { producers: [{ binding: 'QUEUE', queue: 'q' }], consumers: [{ queue: 'q' }] },
    ack,
  });
  assert.equal(withConsumer.length, 1);
  assert.equal(withConsumer[0].severity, 'declared');
  assert.match(withConsumer[0].cause, /withoutOverlapping|never execute/);

  const dir = mkdtempSync(join(tmpdir(), 'lw-sched-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    '{"queues":{"producers":[{"binding":"QUEUE","queue":"q"}],"consumers":[{"queue":"q"}]}}\n'
  );
  assert.deepEqual(readWranglerQueues(dir), {
    producers: [{ binding: 'QUEUE', queue: 'q' }],
    consumers: [{ queue: 'q' }],
  });
  assert.equal(scheduleAcknowledgement({ scheduleExternalConsumer: 'external' }).acknowledged, true);
  assert.equal(scheduleAcknowledgement({}).acknowledged, false);
});

async function loadWorkerHarness(t) {
  const base = join(ROOT, '.cache');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'lw-worker-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src', 'runtime'), { recursive: true });
  cpSync(join(ROOT, 'src', 'worker.mjs'), join(dir, 'src', 'worker.mjs'));
  cpSync(join(ROOT, 'kernel'), join(dir, 'kernel'), { recursive: true });
  const put = (rel, body) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  put('src/routes.generated.mjs', 'export const routeTable = [];\nexport const handlers = {};\nexport const builtAt = "test";\n');
  put('src/guard-ports.generated.mjs', 'export const guardPorts = {};\n');
  put('src/schedule.generated.mjs', 'export const events = [];\nexport default { events };\n');
  put(
    'src/config.generated.mjs',
    'export default { "app.key": "base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };\nexport const requiresAppKeyBinding = false;\n'
  );
  put('src/models.generated.mjs', 'export const models = {};\n');
  put('src/classes.generated.mjs', 'export const classes = {};\n');
  put('src/error-renderer.mjs', 'export const renderErrorView = () => "";\n');
  put('src/runtime/rt-from-context.mjs', 'export function buildRt() { return {}; }\n');
  return import(pathToFileURL(join(dir, 'src', 'worker.mjs')).href);
}

test('worker guards reserved _routes.json and encoded/decoded traversal before ASSETS', async (t) => {
  const worker = await loadWorkerHarness(t);
  assert.equal(worker.hasUnsafeTraversalPath('https://edge.test/audit-nested/..%2f..%2f.env'), true);
  assert.equal(worker.hasUnsafeTraversalPath('https://edge.test/a/%2e%2e/b'), true);
  assert.equal(worker.hasUnsafeTraversalPath('https://edge.test/a/%252e%252e/b'), true);
  assert.equal(worker.hasUnsafeTraversalPath('https://edge.test/a/..%5cb'), true);
  assert.equal(worker.hasUnsafeTraversalPath('https://edge.test/assets/app.css'), false);
  assert.equal(worker.hasUnsafeTraversalPath('https://edge.test/.well-known/security.txt'), false);
  assert.equal(worker.isReservedMetadataPath('https://edge.test/_routes.json?x=1'), true);
  assert.equal(worker.isReservedMetadataPath('https://edge.test/%5Froutes.json'), true);

  let assetsCalls = 0;
  const env = {
    ASSETS: {
      fetch: async () => {
        assetsCalls++;
        return new Response('asset body', { status: 200, headers: { 'content-type': 'text/css' } });
      },
    },
  };
  for (const url of [
    'https://edge.test/_routes.json',
    'https://edge.test/audit-nested/..%2f..%2f.env',
    'https://edge.test/a/%2e%2e%2fb',
    'https://edge.test/a/%252e%252e%2fb',
    'https://edge.test/a/%5c..%5cb',
  ]) {
    const res = await worker.default.fetch(new Request(url), env, { waitUntil() {} });
    assert.equal(res.status, 404, `${url} must be a plain 404, never a redirect/asset`);
    assert.equal(res.headers.get('location'), null);
    assert.doesNotMatch(await res.text(), /includes|exclude|version/);
  }
  assert.equal(assetsCalls, 0, 'blocked paths must never reach ASSETS.fetch');

  const ok = await worker.default.fetch(new Request('https://edge.test/assets/app.css'), env, { waitUntil() {} });
  assert.equal(ok.status, 200);
  assert.equal(assetsCalls, 1, 'legitimate static paths still reach ASSETS.fetch');
});
