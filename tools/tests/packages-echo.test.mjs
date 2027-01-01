// tools/tests/packages-echo.test.mjs — laravel/echo broadcast-auth half.
// ports/packages/echo.mjs answers POST /broadcasting/auth for Echo clients:
// Bearer Sanctum token → user id → D1 `channel_memberships` membership check →
// signed `{auth}` (private) / `{auth, channel_data}` (presence). Exercised for
// real against an in-memory FakeD1 (no network, no real D1). Signing is cross-
// checked byte-for-byte against node:crypto HMAC-SHA256.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto, createHmac } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

import handle, { ensureSchema } from '../../ports/packages/echo.mjs';
import { ensureSchema as ensureSanctumSchema } from '../../ports/packages/sanctum.mjs';
import { createPersonalAccessToken } from '../../kernel/packages/token.mjs';
import { FakeD1 } from './_fake-d1.mjs';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const json = (res) => JSON.parse(res.body);

// Drive the route. `auth` is the plaintext Sanctum token (or null for none).
function ctx({ auth = null, socketId = '1.1', channelName = 'private-room', body } = {}) {
  const headers = {};
  if (auth !== null) headers.authorization = `Bearer ${auth}`;
  return {
    body: body !== undefined ? body : new URLSearchParams({ socket_id: socketId, channel_name: channelName }),
    request: { headers },
  };
}

// Mint a Sanctum plaintext token (`{id}|{random}`) and persist its sha256 row
// into an EXISTING personal_access_tokens table (no schema setup here).
async function insertToken(db, { id = 1, userId = 42, plain } = {}) {
  const { plain: minted, row } = await createPersonalAccessToken(userId, 'echo-test', [], { id });
  const usePlain = plain ?? minted;
  await db.prepare(
    `INSERT INTO personal_access_tokens
       (id, tokenable_type, tokenable_id, name, token, abilities, last_used_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, row.tokenable_type, row.tokenable_id, row.name, row.token, row.abilities, row.last_used_at, row.expires_at).run();
  return usePlain;
}

// Mint a Sanctum plaintext token (`{id}|{random}`) and persist its sha256 row,
// exactly the shape kernel/packages/token.mjs + the `sanctum` port produce.
async function seedToken(db, opts = {}) {
  // The Sanctum `personal_access_tokens` store is the `sanctum` port's table;
  // create it the same way production does on the first request.
  await ensureSanctumSchema({ DB: db });
  return insertToken(db, opts);
}

// Grant (user, channel) access in the edge's stand-in for Broadcast::channel().
async function grant(db, { userId = 42, channel = 'private-room' } = {}) {
  await db.prepare('INSERT INTO channel_memberships (user_id, channel) VALUES (?, ?)')
    .bind(userId, channel).run();
}

// Record every CREATE statement that reaches the fake, so tests can prove DDL
// runs once per binding rather than on every request.
function recordDdl(db) {
  const ddl = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const text = String(sql);
    if (/^\s*CREATE\b/i.test(text)) ddl.push(text);
    return prepare(sql);
  };
  return ddl;
}

const ENV = { BROADCAST_KEY: 'ek', BROADCAST_SECRET: 'es' };

// ---- Schema ----------------------------------------------------------------

test('echo: ensureSchema creates channel_memberships and the shared personal_access_tokens table', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const cols = Object.keys(db.tables.get('channel_memberships')[0] || {});
  // Empty table → still registered; a row round-trips through the port later.
  assert.equal(db.tables.has('channel_memberships'), true);
  assert.equal(db.tables.has('personal_access_tokens'), true);
  await ensureSchema({ DB: db }); // idempotent
  await grant(db, { userId: 1, channel: 'private-x' });
  const row = db.tables.get('channel_memberships')[0];
  assert.equal(row.user_id, 1);
  assert.equal(row.channel, 'private-x');
});

test('echo: cold empty D1 provisions both tables and then authorizes a seeded member', async () => {
  const db = new FakeD1();
  assert.equal(db.tables.has('channel_memberships'), false);
  assert.equal(db.tables.has('personal_access_tokens'), false);

  // First request on the cold DB runs schema before auth resolution.
  const cold = await handle(ctx({ auth: null }), { ...ENV, DB: db });
  assert.equal(cold.status, 401);
  assert.equal(db.tables.has('channel_memberships'), true);
  assert.equal(db.tables.has('personal_access_tokens'), true);

  // Seed directly through the newly created tables (no ensureSchema helper).
  const plain = await insertToken(db, { id: 11, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-cold' });

  const socketId = '7.9';
  const res = await handle(ctx({ auth: plain, socketId, channelName: 'private-cold' }), { ...ENV, DB: db });
  assert.equal(res.status, 200);
  assert.equal(
    json(res).auth,
    'ek.' + createHmac('sha256', 'es').update(`${socketId}:private-cold`).digest('hex'),
  );
});

test('echo: handler runs schema DDL once per D1 binding, not per request', async () => {
  const db = new FakeD1();
  const ddl = recordDdl(db);

  const cold = await handle(ctx({ auth: null }), { ...ENV, DB: db });
  assert.equal(cold.status, 401);
  assert.equal(ddl.length, 2);
  assert.ok(ddl.some((s) => /CREATE TABLE IF NOT EXISTS channel_memberships/.test(s)));
  assert.ok(ddl.some((s) => /CREATE TABLE IF NOT EXISTS personal_access_tokens/.test(s)));

  ddl.length = 0;
  const plain = await insertToken(db, { id: 12, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-cached' });

  for (let i = 0; i < 3; i += 1) {
    const res = await handle(ctx({ auth: plain, channelName: 'private-cached' }), { ...ENV, DB: db });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(ddl, []);

  // A different D1 binding is keyed independently and provisions itself once.
  const db2 = new FakeD1();
  const ddl2 = recordDdl(db2);
  assert.equal((await handle(ctx({ auth: null }), { ...ENV, DB: db2 })).status, 401);
  assert.equal(ddl2.length, 2);
  assert.equal((await handle(ctx({ auth: null }), { ...ENV, DB: db2 })).status, 401);
  assert.equal(ddl2.length, 2);
});

test('echo: schema failure is a 500 JSON error', async () => {
  const db = { prepare() { throw new Error('D1 unavailable'); } };
  const res = await handle(ctx({ auth: null }), { ...ENV, DB: db });
  assert.equal(res.status, 500);
  assert.match(json(res).error, /D1 unavailable/);
});

// ---- auth succeeds -----------------------------------------------------------

test('echo: valid token + member private channel → 200 {auth} byte-parity with HMAC', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 1, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-room' });

  const socketId = '99.1';
  const res = await handle(ctx({ auth: plain, socketId }), { ...ENV, DB: db });

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json');
  const { auth } = json(res);
  const expected = 'ek.' + createHmac('sha256', 'es').update(`${socketId}:private-room`).digest('hex');
  assert.equal(auth, expected);
});

test('echo: valid token + member presence channel → 200 {auth, channel_data} embedding the user', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 2, userId: 7 });
  await grant(db, { userId: 7, channel: 'presence-room' });

  const res = await handle(ctx({ auth: plain, channelName: 'presence-room' }), { ...ENV, DB: db });

  assert.equal(res.status, 200);
  const body = json(res);
  assert.equal(body.auth, 'ek.' + createHmac('sha256', 'es').update(`1.1:presence-room`).digest('hex'));
  assert.deepEqual(JSON.parse(body.channel_data), { user_id: 7 });
});

test('echo: config falls back to REVERB_KEY/SECRET when BROADCAST_* absent', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 3, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-room' });

  const res = await handle(ctx({ auth: plain }), { REVERB_KEY: 'rk', REVERB_SECRET: 'rs', DB: db });
  assert.equal(res.status, 200);
  const expected = 'rk.' + createHmac('sha256', 'rs').update('1.1:private-room').digest('hex');
  assert.equal(json(res).auth, expected);
});

// ---- unauthorized channel ----------------------------------------------------

test('echo: valid token but no membership → 403', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 4, userId: 42 });
  // NOTE: no grant() — user 42 is NOT a member of private-secret.
  const res = await handle(ctx({ auth: plain, channelName: 'private-secret' }), { ...ENV, DB: db });
  assert.equal(res.status, 403);
  assert.equal(json(res).message, 'This action is unauthorized.');
});

test('echo: another user\'s membership does not grant this user → 403', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 5, userId: 99 });
  await grant(db, { userId: 42, channel: 'private-room' }); // someone else is a member
  const res = await handle(ctx({ auth: plain, channelName: 'private-room' }), { ...ENV, DB: db });
  assert.equal(res.status, 403);
});

test('echo: public channel never authed → 403', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 6, userId: 42 });
  await grant(db, { userId: 42, channel: 'public-news' }); // even if somehow granted
  const res = await handle(ctx({ auth: plain, channelName: 'public-news' }), { ...ENV, DB: db });
  assert.equal(res.status, 403);
  assert.equal(json(res).message, 'channel must be private- or presence-');
});

// ---- missing / invalid token -------------------------------------------------

test('echo: no Authorization header → 401', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const res = await handle(ctx({ auth: null }), { ...ENV, DB: db });
  assert.equal(res.status, 401);
  assert.equal(json(res).message, 'Unauthenticated.');
});

test('echo: malformed / unknown / wrong-token Bearer → 401', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  await seedToken(db, { id: 1, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-room' });

  const cases = [
    'garbage',          // no `id|random` shape
    '999|nope',         // unknown token id
    '1|WRONG',          // known id, sha256 mismatch
  ];
  for (const bad of cases) {
    const res = await handle(ctx({ auth: bad }), { ...ENV, DB: db });
    assert.equal(res.status, 401, `token ${bad} should be rejected`);
  }
});

test('echo: Bearer header with a non-Bearer scheme → 401', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  await seedToken(db, { id: 1, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-room' });
  const res = await handle(
    { body: new URLSearchParams({ socket_id: '1.1', channel_name: 'private-room' }), request: { headers: { authorization: 'Basic Zm9vOmJhcg==' } } },
    { ...ENV, DB: db },
  );
  assert.equal(res.status, 401);
});

// ---- validation / config guards ---------------------------------------------

test('echo: valid token but missing socket_id/channel_name → 422', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 7, userId: 42 });
  const res = await handle(ctx({ auth: plain, body: new URLSearchParams({ socket_id: '1.1' }) }), { ...ENV, DB: db });
  assert.equal(res.status, 422);
  assert.equal(json(res).message, 'socket_id and channel_name are required');
});

test('echo: unconfigured signing secret → 500', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 8, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-room' });
  const res = await handle(ctx({ auth: plain }), { DB: db });
  assert.equal(res.status, 500);
  assert.equal(res.headers['content-type'], 'application/json');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(json(res), {
    error: 'BROADCAST_KEY / BROADCAST_SECRET (or REVERB_* / PUSHER_*) not configured',
    code: 'configuration_error',
    missing: ['BROADCAST_KEY', 'BROADCAST_SECRET'],
  });
});

test('echo: unconfigured signing secret reports only the absent variable', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 10, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-room' });
  const res = await handle(ctx({ auth: plain }), { DB: db, BROADCAST_KEY: 'ek' });
  assert.equal(res.status, 500);
  const body = json(res);
  assert.equal(body.code, 'configuration_error');
  assert.deepEqual(body.missing, ['BROADCAST_SECRET']);
});

test('echo: presence membership is required too (member of private only → 403)', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const plain = await seedToken(db, { id: 9, userId: 42 });
  await grant(db, { userId: 42, channel: 'private-room' }); // only private granted
  const res = await handle(ctx({ auth: plain, channelName: 'presence-room' }), { ...ENV, DB: db });
  assert.equal(res.status, 403);
});
