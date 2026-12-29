// Audit regressions for kernel/http.mjs (request input/JSON/boolean/string,
// middleware priority, JSON-vs-HTML CSRF/Origin/429 error rendering).
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleHttp, buildRequest } from '../http.mjs';
import { createDatabaseCache } from '../cache.mjs';
import { normalizeTable } from '../router.mjs';
import { Model } from '../model.mjs';
import { applyAuthenticatable } from '../auth.mjs';
import { PreventRequestForgery } from '../csrf.mjs';
import { phpJsonEncode } from '../php-json.mjs';
import { d1 } from './_helpers.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Older Node without node:sqlite: tests skip.
}
const noSqlite = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22)';
const BASE = 'http://localhost';
const FREEZE_S = 1792336827;
const CLIENT_IP = '127.0.0.1';

class LWHttpAuditUser extends Model {}
LWHttpAuditUser.table = 'lw_users';
applyAuthenticatable(LWHttpAuditUser);

function makeDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NULL,
      ip_address TEXT NULL,
      user_agent TEXT NULL,
      payload TEXT NOT NULL,
      last_activity INTEGER NOT NULL
    );
    CREATE TABLE lw_users (
      id INTEGER PRIMARY KEY,
      name TEXT NULL,
      email TEXT UNIQUE,
      email_verified_at TEXT NULL,
      password TEXT NOT NULL,
      remember_token TEXT NULL,
      created_at TEXT NULL,
      updated_at TEXT NULL
    );
    CREATE TABLE cache ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL, "expiration" INTEGER NOT NULL);
    CREATE TABLE cache_locks ("key" TEXT PRIMARY KEY, "owner" TEXT NOT NULL, "expiration" INTEGER NOT NULL);
  `);
  sqlite
    .prepare(
      `INSERT INTO lw_users
         (id, name, email, email_verified_at, password, remember_token, created_at, updated_at)
       VALUES (1, 'Test User', 'u@example.com', NULL, 'hash', NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`
    )
    .run();
  const db = d1(sqlite);
  const cache = createDatabaseCache({
    db,
    config: { 'cache.table': 'cache', 'cache.prefix': 'laravel-cache-', 'cache.lock_table': 'cache_locks' },
  });
  return { sqlite, db, cache };
}

function baseConfig(overrides = {}) {
  return {
    'app.key': 'base64:3xd/I1bUWfA8Rugdso1ILBcgFHCBKkPtC8GLvAsSYHY=',
    'app.url': 'http://localhost',
    'app.debug': false,
    'session.driver': 'database',
    'session.cookie': 'laravel-session',
    'session.lifetime': 120,
    'session.path': '/',
    'session.domain': null,
    'session.secure': null,
    'session.http_only': true,
    'session.same_site': 'lax',
    'session.serialization': 'json',
    'session.table': 'sessions',
    'session.encrypt': false,
    'cookies.except': [],
    'csrf.except': [],
    'auth.defaults.guard': 'web',
    'auth.guards.web': { driver: 'session', provider: 'users' },
    'auth.providers.users': { driver: 'eloquent', model: 'LWHttpAuditUser' },
    'auth.hash_key': 'base64:3xd/I1bUWfA8Rugdso1ILBcgFHCBKkPtC8GLvAsSYHY=',
    'auth.timebox_duration': 200000,
    'auth.rehash_on_login': true,
    'hashing.driver': 'bcrypt',
    'hashing.bcrypt.rounds': '12',
    'hashing.bcrypt.verify': true,
    ...overrides,
  };
}

function json(data, status = 200) {
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) };
}

function requestOptions(db, cache, table, handlers, config = baseConfig(), extra = {}) {
  return {
    table,
    handlers,
    config,
    env: { DB: db },
    db,
    cache,
    models: { LWHttpAuditUser },
    clock: () => FREEZE_S,
    clientIp: CLIENT_IP,
    ...extra,
  };
}

test('audit: route middleware priority runs auth before throttle and does not consume throttle', { skip: noSqlite }, async () => {
  const { sqlite, db, cache } = makeDb();
  try {
    let handlerCalls = 0;
    const table = normalizeTable([
      { uri: '/__probe/mw-order', methods: ['GET', 'HEAD'], middleware: ['web', 'auth', 'throttle:2,1'] },
      { uri: '/__probe/mw-order-rev', methods: ['GET', 'HEAD'], middleware: ['web', 'throttle:2,1', 'auth'] },
      { uri: '/login', name: 'login', methods: ['GET', 'HEAD'], middleware: [] },
    ]);
    const handlers = {
      'GET /__probe/mw-order': async () => {
        handlerCalls += 1;
        return json({ ok: true });
      },
      'GET /__probe/mw-order-rev': async () => {
        handlerCalls += 1;
        return json({ ok: true });
      },
    };
    const options = requestOptions(db, cache, table, handlers);
    for (const path of ['/__probe/mw-order', '/__probe/mw-order-rev']) {
      for (let i = 0; i < 4; i += 1) {
        const res = await handleHttp(
          { method: 'GET', url: BASE + path, headers: { host: 'localhost' }, body: '' },
          options
        );
        assert.equal(res.status, 302, `${path} hit ${i + 1} must be auth redirect, not throttle`);
        assert.equal(res.headers['x-ratelimit-limit'], undefined, `${path} hit ${i + 1} has no throttle headers`);
        assert.equal(res.headers['x-ratelimit-remaining'], undefined);
      }
    }
    assert.equal(handlerCalls, 0);
  } finally {
    sqlite.close();
  }
});

test('audit: request body input wins over query (JSON and form) with safe keys', () => {
  const jsonReq = buildRequest({
    method: 'POST',
    url: 'http://localhost/x?q=qv&a=query_a&__proto__[p]=query',
    headers: { 'content-type': 'application/json' },
    body: '{"a":"hello","b":"body","__proto__":{"p":"body"}}',
  });
  for (const [name, value] of [
    ['all', jsonReq.all().a],
    ['input', jsonReq.input('a')],
    ['string', jsonReq.string('a')],
    ['only-array', jsonReq.only(['a']).a],
    ['only-args', jsonReq.only('a').a],
  ]) {
    assert.equal(value, 'hello', `${name} must use JSON body over query`);
  }
  assert.equal(jsonReq.input('q'), 'qv');
  assert.equal(jsonReq.all().b, 'body');
  assert.equal(jsonReq.input('__proto__.p'), 'body');
  assert.equal(Object.prototype.p, undefined, 'crafted __proto__ must never mutate the prototype');
  assert.equal(Object.prototype.hasOwnProperty.call(jsonReq.all(), '__proto__'), true);
  assert.deepEqual(phpJsonEncode(jsonReq.all()), '{"a":"hello","b":"body","__proto__":{"p":"body"},"q":"qv"}');

  const formReq = buildRequest({
    method: 'POST',
    url: 'http://localhost/x?q=qv&a=query_a',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'a=hello+world',
  });
  for (const [name, value] of [
    ['all', formReq.all().a],
    ['input', formReq.input('a')],
    ['string', formReq.string('a')],
    ['only', formReq.only('a').a],
  ]) {
    assert.equal(value, 'hello world', `${name} must use form body over query`);
  }
  assert.equal(formReq.input('q'), 'qv');
  assert.deepEqual(phpJsonEncode(formReq.all()), '{"a":"hello world","q":"qv"}');
});

test('audit: Request::boolean trims PHP filter_var whitespace (not form feed/NUL/NBSP)', () => {
  const booleanOf = (value) =>
    buildRequest(
      {
        method: 'GET',
        url: 'http://localhost/?password=' + encodeURIComponent(value),
        headers: {},
      },
      { transformers: { trimExcept: ['password'], emptyToNull: false } }
    ).boolean('password');
  for (const c of [' ', '\t', '\n', '\v', '\r']) {
    assert.equal(booleanOf(c + 'true' + c), true, `whitespace ${JSON.stringify(c)}`);
    assert.equal(booleanOf(c + '1' + c), true);
    assert.equal(booleanOf(c + 'yes' + c), true);
    assert.equal(booleanOf(c + 'on' + c), true);
  }
  assert.equal(booleanOf(' TRUE '), true);
  for (const value of ['\ftrue\f', '\0true\0', '\u00a0true\u00a0', 'true x', 'false']) {
    assert.equal(booleanOf(value), false, `must be false: ${JSON.stringify(value)}`);
  }
});

test('audit: Request::json() returns an empty-encoding bag and normalized input shapes', () => {
  const cases = [
    ['[1,2]', '[1,2]', '{"0":1,"1":2,"q":"qv"}'],
    ['"hello"', '["hello"]', '{"0":"hello","q":"qv"}'],
    ['42', '[42]', '{"0":42,"q":"qv"}'],
    ['true', '[true]', '{"0":true,"q":"qv"}'],
    ['false', '[false]', '{"0":false,"q":"qv"}'],
    ['null', '[]', '{"q":"qv"}'],
    ['{bad', '[]', '{"q":"qv"}'],
    ['{}', '[]', '{"q":"qv"}'],
    ['{"a":"hello","n":7}', '{"a":"hello","n":7}', '{"a":"hello","n":7,"q":"qv"}'],
  ];
  for (const [body, expectedPost, expectedAll] of cases) {
    const req = buildRequest({
      method: 'POST',
      url: 'http://localhost/x?q=qv',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(phpJsonEncode(req.json()), '{}', `${body}: no-arg json() encodes {}`);
    assert.equal(typeof req.json().all, 'function', `${body}: ParameterBag-like all()`);
    assert.equal(phpJsonEncode(req.post()), expectedPost, `${body}: post() normalized`);
    assert.equal(phpJsonEncode(req.all()), expectedAll, `${body}: all() normalized + query`);
    assert.deepEqual(req.json().all(), req.post(), `${body}: json().all() matches post()`);
  }
  const obj = buildRequest({
    method: 'POST',
    url: 'http://localhost/x',
    headers: { 'content-type': 'application/json' },
    body: '{"a":{"b":"c"}}',
  });
  assert.equal(obj.json('a.b'), 'c');
  assert.equal(obj.json().get('a.b'), 'c');
  assert.equal(obj.json('missing', 'fallback'), 'fallback');
  const scalar = buildRequest({
    method: 'POST',
    url: 'http://localhost/x',
    headers: { 'content-type': 'application/json' },
    body: '42',
  });
  assert.equal(scalar.json('0'), 42);
});

test('audit: Request::string throws ErrorException on arrays/objects instead of JS coercion', async (t) => {
  if (noSqlite) return t.skip(noSqlite);
  const req = buildRequest({
    method: 'POST',
    url: 'http://localhost/x',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ a: [{ b: 'c' }] }),
  });
  assert.throws(
    () => req.string('a'),
    (e) => e.name === 'ErrorException' && e.message === 'Array to string conversion'
  );
  const form = buildRequest({
    method: 'POST',
    url: 'http://localhost/x',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'a[b]=c',
  });
  assert.throws(
    () => form.string('a'),
    (e) => e.name === 'ErrorException' && e.message === 'Array to string conversion'
  );

  const { sqlite, db, cache } = makeDb();
  try {
    const table = normalizeTable([{ uri: '/__probe/string', methods: ['POST'], middleware: ['web'] }]);
    const handlers = {
      'POST /__probe/string': async (ctx) => json({ string_a: ctx.request.string('a') }),
    };
    const res = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/string',
        headers: {
          host: 'localhost',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ a: [{ b: 'c' }] }),
      },
      requestOptions(db, cache, table, handlers)
    );
    assert.equal(res.status, 500);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(res.body, /<h1>500<\/h1>/);
  } finally {
    sqlite.close();
  }
});

test('audit: CSRF 419 renders JSON for expectsJson/api/* and HTML for plain form', { skip: noSqlite }, async () => {
  const { sqlite, db, cache } = makeDb();
  try {
    const table = normalizeTable([
      { uri: '/__probe/state', methods: ['POST'], middleware: ['web'] },
      { uri: '/api/csrf', methods: ['POST'], middleware: ['web'] },
    ]);
    const handlers = {
      'POST /__probe/state': async () => json({ ok: true }),
      'POST /api/csrf': async () => json({ ok: true }),
    };
    const opts = (config, extra) => requestOptions(db, cache, table, handlers, config, extra);

    const json419 = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/state',
        headers: { host: 'localhost', accept: 'application/json' },
        body: '',
      },
      opts(baseConfig())
    );
    assert.equal(json419.status, 419);
    assert.equal(json419.headers['content-type'], 'application/json');
    assert.equal(json419.body, '{\n    "message": "CSRF token mismatch."\n}');

    const debug419 = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/state',
        headers: { host: 'localhost', accept: 'application/json' },
        body: '',
      },
      opts(baseConfig({ 'app.debug': true }))
    );
    assert.equal(debug419.status, 419);
    assert.equal(debug419.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(debug419.body), {
      message: 'CSRF token mismatch.',
      exception: 'Symfony\\Component\\HttpKernel\\Exception\\HttpException',
    });

    const html419 = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/state',
        headers: { host: 'localhost', accept: 'text/html' },
        body: '',
      },
      opts(baseConfig(), {
        renderErrorView: (status) => (status === 419 ? '<html><body>custom-419</body></html>' : null),
      })
    );
    assert.equal(html419.status, 419);
    assert.equal(html419.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(html419.body, /custom-419/);

    const htmlFallback = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/state',
        headers: { host: 'localhost', accept: 'text/html' },
        body: '',
      },
      opts(baseConfig())
    );
    assert.equal(htmlFallback.status, 419);
    assert.match(htmlFallback.body, /<h1>419<\/h1>/);

    const apiRule = baseConfig({
      'exceptions.should_render_json': { is: ['api/*'], expects_json: true, wants_json: false },
    });
    const api419 = await handleHttp(
      { method: 'POST', url: BASE + '/api/csrf', headers: { host: 'localhost', accept: 'text/html' }, body: '' },
      opts(apiRule)
    );
    assert.equal(api419.status, 419);
    assert.equal(api419.headers['content-type'], 'application/json');
    assert.equal(JSON.parse(api419.body).message, 'CSRF token mismatch.');

    const apiOnlyRule = baseConfig({
      'exceptions.should_render_json': { is: ['api/*'], expects_json: false, wants_json: false },
    });
    const nonApiJsonAccept = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/state',
        headers: { host: 'localhost', accept: 'application/json' },
        body: '',
      },
      opts(apiOnlyRule)
    );
    assert.equal(nonApiJsonAccept.status, 419);
    assert.equal(nonApiJsonAccept.headers['content-type'], 'text/html; charset=utf-8');
  } finally {
    sqlite.close();
    PreventRequestForgery.useOriginOnly(false);
  }
});

test('audit: OriginMismatchException maps to 403 HTML/JSON with Origin mismatch.', { skip: noSqlite }, async () => {
  const { sqlite, db, cache } = makeDb();
  try {
    const table = normalizeTable([{ uri: '/__probe/origin', methods: ['POST'], middleware: ['web'] }]);
    const handlers = { 'POST /__probe/origin': async () => json({ ok: true }) };
    const config = baseConfig({ 'csrf.origin_only': true });

    const json403 = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/origin',
        headers: { host: 'localhost', accept: 'application/json' },
        body: '',
      },
      requestOptions(db, cache, table, handlers, config)
    );
    assert.equal(json403.status, 403);
    assert.equal(json403.headers['content-type'], 'application/json');
    assert.equal(json403.body, '{\n    "message": "Origin mismatch."\n}');

    const debug403 = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/origin',
        headers: { host: 'localhost', accept: 'application/json' },
        body: '',
      },
      requestOptions(db, cache, table, handlers, { ...config, 'app.debug': true })
    );
    assert.equal(debug403.status, 403);
    assert.equal(debug403.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(debug403.body), {
      message: 'Origin mismatch.',
      exception: 'Symfony\\Component\\HttpKernel\\Exception\\HttpException',
    });

    const html403 = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/origin',
        headers: { host: 'localhost', accept: 'text/html' },
        body: '',
      },
      requestOptions(db, cache, table, handlers, config, {
        renderErrorView: (status) => (status === 403 ? '<html><body>custom-403</body></html>' : null),
      })
    );
    assert.equal(html403.status, 403);
    assert.equal(html403.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(html403.body, /custom-403/);

    const fallback403 = await handleHttp(
      {
        method: 'POST',
        url: BASE + '/__probe/origin',
        headers: { host: 'localhost', accept: 'text/html' },
        body: '',
      },
      requestOptions(db, cache, table, handlers, config)
    );
    assert.equal(fallback403.status, 403);
    assert.match(fallback403.body, /<h1>403<\/h1>/);
    assert.match(fallback403.body, /Origin mismatch\./);
  } finally {
    sqlite.close();
    PreventRequestForgery.useOriginOnly(false);
  }
});

test('audit: throttle 429 renders JSON or HTML through the error renderer with rate-limit headers', { skip: noSqlite }, async () => {
  const { sqlite, db, cache } = makeDb();
  try {
    const table = normalizeTable([{ uri: '/__probe/throttle', methods: ['GET', 'HEAD'], middleware: ['web', 'throttle:2,1'] }]);
    const handlers = { 'GET /__probe/throttle': async () => json({ ok: true }) };
    const opts = (headers, extra) =>
      requestOptions(db, cache, table, handlers, baseConfig(), { ...extra, headers });
    const call = (headers, extra = {}) =>
      handleHttp(
        { method: 'GET', url: BASE + '/__probe/throttle', headers: { host: 'localhost', ...headers }, body: '' },
        opts({}, extra)
      );

    assert.equal((await call({}, {})).status, 200);
    assert.equal((await call({}, {})).status, 200);
    const json429 = await call({ accept: 'application/json' });
    assert.equal(json429.status, 429);
    assert.equal(json429.headers['content-type'], 'application/json');
    assert.notEqual(json429.headers['retry-after'], undefined);
    assert.equal(json429.headers['x-ratelimit-limit'], '2');
    assert.equal(json429.headers['x-ratelimit-remaining'], '0');
    assert.equal(json429.body, '{\n    "message": "Too Many Attempts."\n}');

    const debug429 = await call(
      { accept: 'application/json' },
      { config: baseConfig({ 'app.debug': true }) }
    );
    assert.equal(debug429.status, 429);
    assert.equal(debug429.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(debug429.body), {
      message: 'Too Many Attempts.',
      exception: 'Illuminate\\Http\\Exceptions\\ThrottleRequestsException',
    });

    const view429 = await call(
      { accept: 'text/html' },
      { renderErrorView: (status) => (status === 429 ? '<html><body>custom-429</body></html>' : null) }
    );
    assert.equal(view429.status, 429);
    assert.equal(view429.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(view429.body, /custom-429/);
    assert.notEqual(view429.headers['retry-after'], undefined);
    assert.equal(view429.headers['x-ratelimit-limit'], '2');

    const fallback429 = await call({ accept: 'text/html' });
    assert.equal(fallback429.status, 429);
    assert.equal(fallback429.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(fallback429.body, /<h1>429<\/h1>/);
    assert.match(fallback429.body, /Too Many Attempts\./);
    assert.notEqual(fallback429.headers['retry-after'], undefined);
    assert.equal(fallback429.headers['x-ratelimit-limit'], '2');
    assert.equal(fallback429.headers['x-ratelimit-remaining'], '0');
  } finally {
    sqlite.close();
  }
});

test('audit: uploaded files stay out of JSON as {} and expose their metadata', () => {
  const boundary = '----lw-audit-upload';
  const raw = new TextEncoder().encode(
    '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="note"\r\n\r\nhi\r\n' +
      '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="doc"; filename="hello.txt"\r\n' +
      'Content-Type: text/plain\r\n\r\nhello\r\n' +
      '--' + boundary + '--\r\n'
  );
  const req = buildRequest({
    method: 'POST',
    url: 'http://localhost/upload',
    headers: { 'content-type': 'multipart/form-data; boundary=' + boundary },
    body: raw,
  });
  const file = req.file('doc');
  assert.equal(file.getClientOriginalName(), 'hello.txt');
  assert.equal(file.getClientOriginalExtension(), 'txt');
  assert.equal(file.getClientMimeType(), 'text/plain');
  assert.equal(file.getSize(), 5);
  assert.equal(phpJsonEncode(req.all()), '{"note":"hi","doc":{}}');
  assert.equal(phpJsonEncode(file), '{}');
});
