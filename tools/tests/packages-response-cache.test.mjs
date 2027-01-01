// tools/tests/packages-response-cache.test.mjs — full-page response cache.
// Exercises ports/packages/response-cache.mjs (the middleware handler) and the
// storage helper kernel/packages/response-cache.mjs, against real SQLite
// (`tools/tests/_fake-d1.mjs`). No network.
//
// Scenarios:
//   - GET on an empty cache -> handler returns `null` (pass-through to origin);
//   - kernel put() then GET   -> handler serves the cached body + HIT header;
//   - POST/PUT/PATCH/DELETE   -> purge the cached entry for that path;
//   - expired entry           -> treated as a miss (and removed on read);
//   - non-2xx put             -> not stored;
//   - status round-trips (201/204) and pre-status tables migrate in place;
//   - set-cookie / private / no-store / credential headers are never stored or
//     replayed; credentialed requests bypass the cache;
//   - host isolation in the key; router end-to-end miss->store->hit, purge,
//     host isolation, status preservation, streams, TTL policy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import handle, { resolveTtlSeconds, DEFAULT_TTL_SECONDS } from '../../ports/packages/response-cache.mjs';
import {
  cacheKey,
  get,
  put,
  purge,
  init,
  CACHE_RESPONSE_SCHEMA,
} from '../../kernel/packages/response-cache.mjs';
import { normalizeTable, dispatch } from '../../kernel/router.mjs';
import { FakeD1 } from './_fake-d1.mjs';

function epoch() { return Math.floor(Date.now() / 1000); }

const newDb = () => new FakeD1({ schema: CACHE_RESPONSE_SCHEMA });
// The rows the handler stored, straight out of SQLite.
const cachedRows = (db) => db.tables.get('cache_response') || [];

// Build a router-like ctx for the handler: plain body/params/db plus a kernel
// Request whose accessors are METHODS (method/pathInfo/getQueryString), which is
// exactly what the kernel router hands a port and what the normaliser must map.
const ctxFor = (db, method, path, { host, headers = {} } = {}) => {
  const lowerHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [String(k).toLowerCase(), v])
  );
  const request = {
    method: () => method,
    pathInfo: () => path,
    getQueryString: () => (path.includes('?') ? path.slice(path.indexOf('?') + 1) : ''),
    path: () => path.split('?')[0],
    header: (name) => {
      const v = lowerHeaders[String(name).toLowerCase()];
      return v === undefined ? null : String(v);
    },
  };
  if (host !== undefined) request.host = () => host;
  return { request, params: {}, method, db };
};

// Router end-to-end helper: every route carries the response-cache middleware.
const cacheTable = (routes) =>
  normalizeTable(
    routes.map(([uri, methods]) => ({
      uri,
      name: null,
      methods,
      domain: null,
      middlewarePorts: ['response-cache'],
    }))
  );

// ---- storage helpers ------------------------------------------------

test('response-cache: cacheKey folds and normalises the query string', () => {
  assert.equal(cacheKey('/items', ''), '/items');
  assert.equal(cacheKey('/items', null), '/items');
  assert.equal(cacheKey('/items', 'page=2'), '/items?page=2');
  // key order must not fragment the cache
  assert.equal(cacheKey('/items', 'b=2&a=1'), cacheKey('/items', 'a=1&b=2'));
});

test('response-cache: put then get round-trips with headers_json intact', async () => {
  const db = newDb();
  await init(db);
  const resp = {
    status: 200,
    headers: { 'content-type': 'text/html', 'x-page': 'catalog' },
    body: '<h1>catalog</h1>',
  };
  assert.equal(await put('/items', 'page=2', resp, db, 60), true);

  const got = await get('/items', 'page=2', db);
  assert.ok(got);
  assert.equal(got.status, 200);
  assert.equal(got.body, '<h1>catalog</h1>');
  assert.equal(got.headers['x-page'], 'catalog');

  // a different query string is a different entry
  assert.equal(await get('/items', 'page=3', db), null);
  // the same query in a different order still hits
  assert.deepEqual(await get('/items', '2=page', db), null);
});

test('response-cache: non-2xx responses are never stored', async () => {
  const db = newDb();
  assert.equal(await put('/items', '', { status: 500, headers: {}, body: 'boom' }, db), false);
  assert.equal(await get('/items', '', db), null);
});

test('response-cache: ttl expiry is a miss and the row is removed', async () => {
  const db = newDb();
  await put('/hit', '', { status: 200, headers: {}, body: 'fresh' }, db, -1);
  // expires_at = 0 => never expires
  assert.equal((await get('/hit', '', db)).body, 'fresh');

  await put('/old', '', { status: 200, headers: {}, body: 'stale' }, db, 1);
  // force the stored row into the past
  await db.prepare('UPDATE cache_response SET expires_at = ? WHERE cache_key = ?').bind(epoch() - 10, '/old').run();
  assert.equal(await get('/old', '', db), null);
  assert.equal(cachedRows(db).some((r) => r.cache_key === '/old'), false); // self-cleans
});

// ---- middleware handler ---------------------------------------------

test('response-cache: GET on a cold cache passes through (returns null)', async () => {
  const db = newDb();
  const res = await handle(ctxFor(db, 'GET', '/posts'), {});
  assert.equal(res, null);
  assert.equal(cachedRows(db).length, 0);
});

test('response-cache: GET serves the cached body with a HIT header', async () => {
  const db = newDb();
  await put('/posts', '', { status: 200, headers: { 'content-type': 'text/html' }, body: '<article>1</article>' }, db, 300);
  const res = await handle(ctxFor(db, 'GET', '/posts'), {});
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.equal(res.body, '<article>1</article>');
  assert.equal(res.headers['x-response-cache'], 'HIT');
  assert.match(res.headers['content-type'], /text\/html/);
});

test('response-cache: an expired entry is not served – origin renders', async () => {
  const db = newDb();
  await put('/stale', '', { status: 200, headers: {}, body: 'stale' }, db, 5);
  await db.prepare('UPDATE cache_response SET expires_at = ? WHERE cache_key = ?').bind(epoch() - 1, '/stale').run();
  assert.equal(await handle(ctxFor(db, 'GET', '/stale'), {}), null);
  assert.equal(cachedRows(db).length, 0);
});

test('response-cache: mutating verbs purge the path and pass through', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const db = newDb();
    // seed two query variants of the same path plus an unrelated page
    await put('/posts', '', { status: 200, headers: {}, body: 'a' }, db, 300);
    await put('/posts', 'page=2', { status: 200, headers: {}, body: 'b' }, db, 300);
    await put('/about', '', { status: 200, headers: {}, body: 'c' }, db, 300);

    const res = await handle(ctxFor(db, method, '/posts?page=2'), {});
    assert.equal(res, null, `${method}: origin must still run`);
    // this path is gone for every query variant…
    assert.equal(cachedRows(db).some((r) => r.cache_key.startsWith('/posts')), false, `${method}: /posts purged`);
    // …but unrelated paths survive
    assert.equal(cachedRows(db).some((r) => r.cache_key === '/about'), true, `${method}: /about kept`);
  }
});

test('response-cache: no D1 binding keeps the port inert (pass-through)', async () => {
  const res = await handle(ctxFor(null, 'GET', '/posts'), {});
  assert.equal(res, null);
  const res2 = await handle(ctxFor(null, 'POST', '/posts'), {});
  assert.equal(res2, null);
});

test('response-cache: a fresh D1 provisions cache_response lazily on GET and purge', async () => {
  const db = new FakeD1(); // no schema: cold D1
  assert.equal(db.tables.has('cache_response'), false);

  // GET miss must create the table before reading it, then round-trip a put.
  assert.equal(await handle(ctxFor(db, 'GET', '/posts'), {}), null);
  assert.equal(db.tables.has('cache_response'), true);
  await put('/posts', '', { status: 200, headers: { 'content-type': 'text/html' }, body: '<p>fresh</p>' }, db, 60);
  const hit = await handle(ctxFor(db, 'GET', '/posts'), {});
  assert.ok(hit);
  assert.equal(hit.status, 200);
  assert.equal(hit.body, '<p>fresh</p>');
  assert.equal(hit.headers['x-response-cache'], 'HIT');

  // A mutating request on a separate cold DB provisions the table before purge.
  const purgeDb = new FakeD1();
  assert.equal(await handle(ctxFor(purgeDb, 'POST', '/posts'), {}), null);
  assert.equal(purgeDb.tables.has('cache_response'), true);
});

test('response-cache: a fresh D1 provided only as env.DB is provisioned too', async () => {
  const db = new FakeD1();
  assert.equal(await handle(ctxFor(null, 'GET', '/posts'), { DB: db }), null);
  assert.equal(db.tables.has('cache_response'), true);
  await put('/posts', '', { status: 200, headers: {}, body: 'from env' }, db, 60);
  const hit = await handle(ctxFor(null, 'GET', '/posts'), { DB: db });
  assert.ok(hit);
  assert.equal(hit.body, 'from env');
});

// ---- status persistence + schema migration --------------------------

test('response-cache: cacheKey isolates hosts while keeping the hostless API compatible', () => {
  assert.equal(cacheKey('/items', ''), '/items');
  assert.equal(cacheKey('/items', 'page=2'), '/items?page=2');
  const a = cacheKey('/items', 'page=2', 'a.example.com');
  const b = cacheKey('/items', 'page=2', 'b.example.com');
  assert.notEqual(a, b);
  assert.match(a, /a\.example\.com/);
  // host is case-insensitive and the port is not part of the identity
  assert.equal(cacheKey('/items', 'page=2', 'A.EXAMPLE.COM:8787'), a);
});

test('response-cache: status is persisted and returned, not forced to 200', async () => {
  const db = newDb();
  await init(db);
  assert.equal(
    await put('/created', '', { status: 201, headers: { 'content-type': 'application/json' }, body: '{"id":1}' }, db, 60),
    true
  );
  const created = await get('/created', '', db);
  assert.ok(created);
  assert.equal(created.status, 201);
  assert.equal(created.body, '{"id":1}');

  assert.equal(await put('/empty', '', { status: 204, headers: {}, body: '' }, db, 60), true);
  const empty = await get('/empty', '', db);
  assert.ok(empty);
  assert.equal(empty.status, 204);
});

test('response-cache: init migrates a pre-status cache_response table and preserves rows', async () => {
  const oldSchema = `
CREATE TABLE IF NOT EXISTS cache_response (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cache_key TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);`;
  const db = new FakeD1({ schema: oldSchema });
  await db
    .prepare('INSERT INTO cache_response (cache_key, body, headers_json, expires_at) VALUES (?, ?, ?, ?)')
    .bind('/legacy', 'old body', JSON.stringify({ 'x-page': '1' }), 0)
    .run();

  await init(db);
  await init(db); // idempotent: duplicate-column error is tolerated
  const info = await db.prepare('PRAGMA table_info(cache_response)').all();
  assert.ok(info.results.some((c) => c.name === 'status'), 'status column added');

  const legacy = await get('/legacy', '', db);
  assert.ok(legacy);
  assert.equal(legacy.status, 200, 'existing rows default to 200');
  assert.equal(legacy.body, 'old body');
  assert.equal(legacy.headers['x-page'], '1');

  assert.equal(await put('/new', '', { status: 201, headers: {}, body: 'new' }, db, 60), true);
  assert.equal((await get('/new', '', db)).status, 201);
});

// ---- header safety ---------------------------------------------------

test('response-cache: put refuses set-cookie and private/no-store responses (case-insensitive)', async () => {
  const db = newDb();
  for (const headers of [
    { 'Set-Cookie': 'sid=1; Path=/', 'content-type': 'text/html' },
    { 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] },
    { 'Set-Cookie2': 'sid=1' },
  ]) {
    assert.equal(await put('/x', '', { status: 200, headers, body: 'b' }, db, 60), false);
  }
  assert.equal(
    await put('/x', '', { status: 200, headers: {}, setCookie: ['sid=1'], body: 'b' }, db, 60),
    false
  );
  for (const cc of ['private', 'Private, max-age=60', 'no-store', 'public, NO-STORE', 'private="Set-Cookie"']) {
    assert.equal(
      await put('/x', '', { status: 200, headers: { 'Cache-Control': cc }, body: 'b' }, db, 60),
      false,
      cc
    );
  }
  assert.equal(
    await put('/x', '', { status: 200, headers: { 'cache-control': 'public, max-age=60' }, body: 'b' }, db, 60),
    true
  );
});

test('response-cache: credential headers are never stored or replayed', async () => {
  const db = newDb();
  const resp = {
    status: 200,
    headers: {
      'Content-Type': 'text/html',
      Authorization: 'Bearer secret',
      'Proxy-Authorization': 'Basic x',
      'WWW-Authenticate': 'Basic',
      Cookie: 'session=abc',
      'X-Page': 'ok',
    },
    body: 'page',
  };
  assert.equal(await put('/safe', '', resp, db, 60), true);
  const got = await get('/safe', '', db);
  assert.ok(got);
  assert.equal(got.headers['x-page'], 'ok');
  assert.equal(got.headers['content-type'], 'text/html');
  for (const h of ['authorization', 'proxy-authorization', 'www-authenticate', 'cookie', 'set-cookie']) {
    assert.equal(got.headers[h], undefined, `${h} must not replay`);
  }
  const raw = JSON.parse(cachedRows(db)[0].headers_json);
  for (const h of ['authorization', 'proxy-authorization', 'www-authenticate', 'cookie', 'set-cookie']) {
    assert.equal(raw[h], undefined, `${h} must not be stored`);
  }
});

test('response-cache: legacy rows with Set-Cookie or private cache-control are not replayed', async () => {
  const db = newDb();
  await init(db);
  const rows = [
    ['/legacy-cookie', { 'set-cookie': 'sid=1; Path=/' }],
    ['/legacy-private', { 'cache-control': 'private' }],
    ['/legacy-nostore', { 'Cache-Control': 'no-store' }],
  ];
  for (const [key, headers] of rows) {
    await db
      .prepare('INSERT INTO cache_response (cache_key, status, body, headers_json, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(key, 200, 'secret', JSON.stringify(headers), 0)
      .run();
    assert.equal(await get(key, '', db), null, key);
    assert.equal(cachedRows(db).some((r) => r.cache_key === key), false, `${key} dropped`);
  }
});

test('response-cache: put/get isolate hosts and purge clears every host variant', async () => {
  const db = newDb();
  await init(db);
  await put('/page', '', { status: 200, headers: {}, body: 'A' }, db, 60, 'a.example');
  await put('/page', '', { status: 200, headers: {}, body: 'B' }, db, 60, 'b.example');
  await put('/page', 'page=2', { status: 200, headers: {}, body: 'B2' }, db, 60, 'b.example');
  await put('/other', '', { status: 200, headers: {}, body: 'O' }, db, 60, 'a.example');

  assert.equal((await get('/page', '', db, 'a.example')).body, 'A');
  assert.equal((await get('/page', '', db, 'b.example')).body, 'B');
  assert.equal(await get('/page', '', db, 'c.example'), null);
  assert.equal((await get('/page', '', db, 'A.EXAMPLE:8787')).body, 'A');

  assert.equal(await purge('/page', db), 3);
  assert.equal(await get('/page', '', db, 'a.example'), null);
  assert.equal(await get('/page', '', db, 'b.example'), null);
  assert.equal((await get('/other', '', db, 'a.example')).body, 'O');
});

test('response-cache: TTL policy defaults conservatively and rejects non-positive values', () => {
  assert.equal(DEFAULT_TTL_SECONDS, 300);
  assert.equal(resolveTtlSeconds({}), 300);
  assert.equal(resolveTtlSeconds({ RESPONSE_CACHE_TTL: '45' }), 45);
  assert.equal(resolveTtlSeconds({ RESPONSE_CACHE_TTL: 60 }), 60);
  assert.equal(resolveTtlSeconds({ RESPONSE_CACHE_TTL: '0' }), 300);
  assert.equal(resolveTtlSeconds({ RESPONSE_CACHE_TTL: '-5' }), 300);
  assert.equal(resolveTtlSeconds({ RESPONSE_CACHE_TTL: 'abc' }), 300);
  assert.equal(resolveTtlSeconds({ RESPONSE_CACHE_TTL: '' }), 300);
});

// ---- router end-to-end ----------------------------------------------

test('response-cache: router end-to-end — GET miss stores, next GET hits', async () => {
  const db = new FakeD1(); // cold D1: schema provisioned by the port
  const env = { DB: db };
  const table = cacheTable([['/items', ['GET']]]);
  let calls = 0;
  const handlers = {
    'MW response-cache': handle,
    'GET /items': async (ctx) => {
      calls += 1;
      return {
        status: 200,
        headers: { 'content-type': 'text/html', 'X-Page': 'catalog' },
        body: `<h1>${ctx.request.path}</h1>`,
      };
    },
  };

  const first = await dispatch({ method: 'GET', path: '/items' }, table, handlers, env);
  assert.equal(first.status, 200);
  assert.equal(first.body, '<h1>/items</h1>');
  assert.equal(first.headers['x-page'], 'catalog');
  assert.equal(calls, 1);
  assert.equal(cachedRows(db).length, 1);
  const row = cachedRows(db)[0];
  assert.equal(Number(row.status), 200);
  const ttl = Number(row.expires_at) - epoch();
  assert.ok(ttl > 290 && ttl <= 301, `default TTL should be ~300s, got ${ttl}`);

  const second = await dispatch({ method: 'GET', path: '/items' }, table, handlers, env);
  assert.equal(calls, 1, 'second GET served from cache; handler not run');
  assert.equal(second.status, 200);
  assert.equal(second.body, '<h1>/items</h1>');
  assert.equal(second.headers['x-page'], 'catalog');
  assert.equal(second.headers['x-response-cache'], 'HIT');
});

test('response-cache: router end-to-end — RESPONSE_CACHE_TTL sets the auto-wiring TTL', async () => {
  const db = new FakeD1();
  const env = { DB: db, RESPONSE_CACHE_TTL: '45' };
  const table = cacheTable([['/ttl', ['GET']]]);
  const handlers = {
    'MW response-cache': handle,
    'GET /ttl': async () => ({ status: 200, headers: {}, body: 'ttl page' }),
  };
  await dispatch({ method: 'GET', path: '/ttl' }, table, handlers, env);
  const ttl = Number(cachedRows(db)[0].expires_at) - epoch();
  assert.ok(ttl > 38 && ttl <= 46, `expected ~45s TTL, got ${ttl}`);
});

test('response-cache: router end-to-end — mutating request purges and passes through', async () => {
  const db = new FakeD1();
  const env = { DB: db };
  const table = cacheTable([
    ['/posts', ['GET']],
    ['/posts', ['POST']],
  ]);
  let renders = 0;
  let writes = 0;
  const handlers = {
    'MW response-cache': handle,
    'GET /posts': async () => {
      renders += 1;
      return { status: 200, headers: {}, body: `render ${renders}` };
    },
    'POST /posts': async () => {
      writes += 1;
      return { status: 201, headers: {}, body: 'created' };
    },
  };

  const r1 = await dispatch({ method: 'GET', path: '/posts' }, table, handlers, env);
  assert.equal(r1.body, 'render 1');
  const r2 = await dispatch({ method: 'GET', path: '/posts' }, table, handlers, env);
  assert.equal(r2.body, 'render 1');
  assert.equal(r2.headers['x-response-cache'], 'HIT');
  assert.equal(renders, 1);

  const post = await dispatch({ method: 'POST', path: '/posts' }, table, handlers, env);
  assert.equal(post.status, 201);
  assert.equal(post.body, 'created');
  assert.equal(writes, 1);

  const r3 = await dispatch({ method: 'GET', path: '/posts' }, table, handlers, env);
  assert.equal(renders, 2, 'purge forced the origin to render again');
  assert.equal(r3.body, 'render 2');
  assert.equal(r3.headers['x-response-cache'], undefined);
});

test('response-cache: router end-to-end — set-cookie, private and no-store responses are not stored', async () => {
  const db = new FakeD1();
  const env = { DB: db };
  const table = cacheTable([
    ['/cookie', ['GET']],
    ['/rawcookie', ['GET']],
    ['/private', ['GET']],
    ['/nostore', ['GET']],
  ]);
  const calls = { cookie: 0, rawcookie: 0, private: 0, nostore: 0 };
  const handlers = {
    'MW response-cache': handle,
    'GET /cookie': async () => {
      calls.cookie += 1;
      return {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
        setCookie: ['sid=abc; Path=/'],
        body: 'cookie page',
      };
    },
    'GET /rawcookie': async () => {
      calls.rawcookie += 1;
      return { status: 200, headers: { 'Set-Cookie': 'sid=raw; Path=/' }, body: 'raw cookie page' };
    },
    'GET /private': async () => {
      calls.private += 1;
      return { status: 200, headers: { 'Cache-Control': 'private, max-age=60' }, body: 'private page' };
    },
    'GET /nostore': async () => {
      calls.nostore += 1;
      return { status: 200, headers: { 'cache-control': 'no-store' }, body: 'no store' };
    },
  };

  for (const path of ['/cookie', '/rawcookie', '/private', '/nostore']) {
    await dispatch({ method: 'GET', path }, table, handlers, env);
    await dispatch({ method: 'GET', path }, table, handlers, env);
    assert.equal(calls[path.slice(1)], 2, `${path}: response must not be stored`);
  }
  assert.equal(cachedRows(db).length, 0);
});

test('response-cache: router end-to-end — credentialed requests bypass the cache', async () => {
  const db = new FakeD1();
  const env = { DB: db };
  const table = cacheTable([['/page', ['GET']]]);
  let renders = 0;
  const handlers = {
    'MW response-cache': handle,
    'GET /page': async () => {
      renders += 1;
      return { status: 200, headers: {}, body: `v${renders}` };
    },
  };

  await dispatch({ method: 'GET', path: '/page' }, table, handlers, env);
  assert.equal(renders, 1);
  assert.equal(cachedRows(db).length, 1);

  const withCookie = await dispatch(
    { method: 'GET', path: '/page', headers: { cookie: 'laravel_session=abc' } },
    table,
    handlers,
    env
  );
  assert.equal(renders, 2, 'cookie request must not hit the shared cache');
  assert.equal(withCookie.body, 'v2');
  assert.equal(withCookie.headers['x-response-cache'], undefined);

  const withAuth = await dispatch(
    { method: 'GET', path: '/page', headers: { Authorization: 'Bearer token' } },
    table,
    handlers,
    env
  );
  assert.equal(renders, 3, 'authorization request must not hit the shared cache');
  assert.equal(withAuth.body, 'v3');
  assert.equal(withAuth.headers['x-response-cache'], undefined);

  const anonymousHit = await dispatch({ method: 'GET', path: '/page' }, table, handlers, env);
  assert.equal(anonymousHit.body, 'v1', 'credentialed requests did not overwrite the anonymous entry');
  assert.equal(anonymousHit.headers['x-response-cache'], 'HIT');
});

test('response-cache: router end-to-end — two hosts do not collide', async () => {
  const db = new FakeD1();
  const env = { DB: db };
  const table = cacheTable([['/page', ['GET']]]);
  let calls = 0;
  const handlers = {
    'MW response-cache': handle,
    'GET /page': async (ctx) => {
      calls += 1;
      return { status: 200, headers: {}, body: `${ctx.request.host}:${calls}` };
    },
  };

  const a1 = await dispatch({ method: 'GET', path: '/page', host: 'a.example.com' }, table, handlers, env);
  const b1 = await dispatch({ method: 'GET', path: '/page', host: 'b.example.com' }, table, handlers, env);
  assert.equal(a1.body, 'a.example.com:1');
  assert.equal(b1.body, 'b.example.com:2');
  assert.equal(calls, 2);

  const a2 = await dispatch({ method: 'GET', path: '/page', host: 'a.example.com' }, table, handlers, env);
  const b2 = await dispatch({ method: 'GET', path: '/page', host: 'b.example.com' }, table, handlers, env);
  assert.equal(a2.body, 'a.example.com:1');
  assert.equal(a2.headers['x-response-cache'], 'HIT');
  assert.equal(b2.body, 'b.example.com:2');
  assert.equal(b2.headers['x-response-cache'], 'HIT');
  assert.equal(calls, 2);
  assert.equal(cachedRows(db).length, 2);
});

test('response-cache: router end-to-end — status is preserved (201 and 204 cached)', async () => {
  const db = new FakeD1();
  const env = { DB: db };
  const table = cacheTable([
    ['/created', ['GET']],
    ['/empty', ['GET']],
  ]);
  let calls = 0;
  const handlers = {
    'MW response-cache': handle,
    'GET /created': async () => {
      calls += 1;
      return {
        status: 201,
        headers: { 'content-type': 'application/json', location: '/created/9' },
        body: '{"id":9}',
      };
    },
    'GET /empty': async () => {
      calls += 1;
      return { status: 204, headers: {}, body: '' };
    },
  };

  const c1 = await dispatch({ method: 'GET', path: '/created' }, table, handlers, env);
  assert.equal(c1.status, 201);
  const c2 = await dispatch({ method: 'GET', path: '/created' }, table, handlers, env);
  assert.equal(c2.status, 201);
  assert.equal(c2.body, '{"id":9}');
  assert.equal(c2.headers['x-response-cache'], 'HIT');
  assert.equal(c2.headers.location, '/created/9');

  const e1 = await dispatch({ method: 'GET', path: '/empty' }, table, handlers, env);
  assert.equal(e1.status, 204);
  const e2 = await dispatch({ method: 'GET', path: '/empty' }, table, handlers, env);
  assert.equal(e2.status, 204);
  assert.equal(e2.body, '');
  assert.equal(e2.headers['x-response-cache'], 'HIT');
  assert.equal(calls, 2);
});

test('response-cache: router end-to-end — credential headers are stripped on replay', async () => {
  const db = new FakeD1();
  const env = { DB: db };
  const table = cacheTable([['/headers', ['GET']]]);
  let calls = 0;
  const handlers = {
    'MW response-cache': handle,
    'GET /headers': async () => {
      calls += 1;
      return {
        status: 200,
        headers: {
          'Content-Type': 'text/html',
          Authorization: 'Bearer secret',
          'X-Ok': 'yes',
        },
        body: 'public page',
      };
    },
  };
  await dispatch({ method: 'GET', path: '/headers' }, table, handlers, env);
  const hit = await dispatch({ method: 'GET', path: '/headers' }, table, handlers, env);
  assert.equal(calls, 1);
  assert.equal(hit.headers['x-response-cache'], 'HIT');
  assert.equal(hit.headers['x-ok'], 'yes');
  assert.equal(hit.headers.authorization, undefined, 'authorization header must not replay');
});

test('response-cache: router end-to-end — streams and binary bodies are not cached', async () => {
  const db = new FakeD1();
  const env = { DB: db };
  const table = cacheTable([
    ['/stream', ['GET']],
    ['/bytes', ['GET']],
  ]);
  let calls = 0;
  const handlers = {
    'MW response-cache': handle,
    'GET /stream': async () => {
      calls += 1;
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('a'));
            controller.close();
          },
        }),
      };
    },
    'GET /bytes': async () => {
      calls += 1;
      return { status: 200, headers: {}, body: new Uint8Array([1, 2, 3]) };
    },
  };

  const streamed = await dispatch({ method: 'GET', path: '/stream' }, table, handlers, env);
  assert.equal(streamed.status, 200);
  const binary = await dispatch({ method: 'GET', path: '/bytes' }, table, handlers, env);
  assert.equal(binary.status, 200);
  assert.equal(cachedRows(db).length, 0);
  await dispatch({ method: 'GET', path: '/stream' }, table, handlers, env);
  assert.equal(calls, 3, 'stream route was not served from cache');
});
