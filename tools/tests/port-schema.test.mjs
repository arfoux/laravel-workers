// tools/tests/port-schema.test.mjs — kernel/packages/port-schema.mjs.
// Ports provision their tables once per D1 binding on the first request: cold
// databases still work, later requests skip DDL, concurrent first calls share
// one attempt, separate bindings initialise independently, and a failed attempt
// is evicted so the next request can retry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

import { ensurePortSchema } from '../../kernel/packages/port-schema.mjs';
import { USERS_COLUMNS } from '../../kernel/packages/users.mjs';
import { FakeD1 } from './_fake-d1.mjs';
import { handleEnable as fortifyEnable } from '../../ports/packages/fortify-two-factor.mjs';
import { handleLogin as jwtLogin } from '../../ports/packages/jwt-auth.mjs';
import maatExcel from '../../ports/packages/maatwebsite-excel.mjs';

test('port-schema: caches success per binding + key and returns the ensureFn result', async () => {
  const db = {};
  const env = { DB: db };
  let calls = 0;
  const ensure = async () => {
    calls += 1;
    return { ready: calls };
  };

  assert.deepEqual(await ensurePortSchema(env, 'alpha', ensure), { ready: 1 });
  // A different env object wrapping the SAME binding shares the cache entry.
  assert.deepEqual(await ensurePortSchema({ DB: db }, 'alpha', ensure), { ready: 1 });
  assert.equal(calls, 1);

  // Another key on the same binding initialises independently.
  let otherCalls = 0;
  const ensureOther = async () => { otherCalls += 1; };
  await ensurePortSchema(env, 'beta', ensureOther);
  await ensurePortSchema(env, 'beta', ensureOther);
  assert.equal(otherCalls, 1);
  assert.equal(calls, 1);
});

test('port-schema: different D1 bindings initialise independently', async () => {
  const dbA = {};
  const dbB = {};
  const counts = { a: 0, b: 0 };
  const ensureA = async () => { counts.a += 1; };
  const ensureB = async () => { counts.b += 1; };

  await ensurePortSchema({ DB: dbA }, 'echo', ensureA);
  await ensurePortSchema({ DB: dbA }, 'echo', ensureA);
  assert.equal(counts.a, 1);
  assert.equal(counts.b, 0);

  await ensurePortSchema({ DB: dbB }, 'echo', ensureB);
  await ensurePortSchema({ DB: dbB }, 'echo', ensureB);
  assert.equal(counts.a, 1);
  assert.equal(counts.b, 1);
});

test('port-schema: concurrent first calls share one in-flight attempt', async () => {
  const env = { DB: {} };
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ensure = async () => {
    calls += 1;
    await gate;
    return 'ready';
  };

  const first = ensurePortSchema(env, 'port', ensure);
  const second = ensurePortSchema(env, 'port', ensure);
  const third = ensurePortSchema(env, 'port', ensure);
  assert.equal(first, second);
  assert.equal(second, third);
  assert.equal(calls, 1);

  release();
  assert.deepEqual(await Promise.all([first, second, third]), ['ready', 'ready', 'ready']);
  assert.equal(calls, 1);

  // Once resolved, later calls keep hitting the cache.
  assert.equal(await ensurePortSchema(env, 'port', ensure), 'ready');
  assert.equal(calls, 1);
});

test('port-schema: a failed attempt is evicted so the next call retries', async () => {
  const env = { DB: {} };
  let calls = 0;
  const ensure = async () => {
    calls += 1;
    if (calls === 1) throw new Error('transient D1 error');
    return 'ready';
  };

  await assert.rejects(() => ensurePortSchema(env, 'port', ensure), /transient D1 error/);
  assert.equal(await ensurePortSchema(env, 'port', ensure), 'ready');
  assert.equal(calls, 2);

  // The successful retry is cached.
  assert.equal(await ensurePortSchema(env, 'port', ensure), 'ready');
  assert.equal(calls, 2);
});

test('port-schema: a synchronous throw is a rejected attempt and is not cached', async () => {
  const env = { DB: {} };
  let calls = 0;
  const boom = () => {
    calls += 1;
    throw new Error('sync schema failure');
  };

  await assert.rejects(() => ensurePortSchema(env, 'sync', boom), /sync schema failure/);
  assert.equal(await ensurePortSchema(env, 'sync', async () => 'ok'), 'ok');
  assert.equal(calls, 1);
});

test('port-schema: without a DB binding ensureFn runs uncached', async () => {
  let calls = 0;
  const ensure = async (env) => {
    calls += 1;
    return env;
  };
  const env = { notADbBinding: true };

  assert.equal(await ensurePortSchema(env, 'port', ensure), env);
  assert.equal(await ensurePortSchema(env, 'port', ensure), env);
  assert.equal(calls, 2);
});

// ---- Shared auth users table migration (both port orders) ------------------

test('users-schema: an old email/password users table migrates for 2FA, Socialite and export ports', async () => {
  const db = new FakeD1();
  await db.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL
  )`);
  const hash = bcrypt.hashSync('secret', 4);
  await db.prepare('INSERT INTO users (name, email, password) VALUES (?, ?, ?)')
    .bind('Ada', 'ada@example.com', hash).run();

  // Fortify 2FA runs first against the legacy table (two_factor_* were absent).
  const enableRes = await fortifyEnable(
    { body: {}, query: {}, user: async () => ({ id: 1, email: 'ada@example.com' }) },
    { DB: db }
  );
  assert.equal(enableRes.status, 200);
  const enabled = JSON.parse(enableRes.body);
  assert.match(enabled.secret, /^[A-Z2-7]{32}$/);

  const columns = new Set(
    (await db.prepare("PRAGMA table_info('users')").all()).results.map((row) => row.name)
  );
  for (const [name] of USERS_COLUMNS) assert.ok(columns.has(name), `missing migrated users.${name}`);

  // Existing data (and its id/password) survives the migration.
  const ada = await db.prepare('SELECT * FROM users WHERE id = ?1').bind(1).first();
  assert.equal(ada.email, 'ada@example.com');
  assert.equal(ada.password, hash);
  assert.equal(ada.two_factor_secret, enabled.secret);

  // The old NOT NULL password is relaxed: Socialite-shaped rows have no password.
  await db.prepare('INSERT INTO users (provider, provider_id, name, email) VALUES (?, ?, ?, ?)')
    .bind('github', 'gh-1', 'Grace', null).run();
  await db.prepare('INSERT INTO users (provider, provider_id, name, email) VALUES (?, ?, ?, ?)')
    .bind('google', 'g-1', 'Null Email', null).run();
  // Provider columns are nullable too: an email/password-shaped row works.
  await db.prepare('INSERT INTO users (name, email, password) VALUES (?, ?, ?)')
    .bind('Linus', 'linus@example.com', hash).run();
  await assert.rejects(
    () => db.prepare('INSERT INTO users (name, email, password) VALUES (?, ?, ?)')
      .bind('Dup', 'ada@example.com', 'pw').run(),
    /UNIQUE/
  );
  await assert.rejects(
    () => db.prepare('INSERT INTO users (provider, provider_id, name) VALUES (?, ?, ?)')
      .bind('github', 'gh-1', 'Dup').run(),
    /UNIQUE/
  );

  // Later auth/export ports run against the same migrated table without
  // `no such column` errors.
  const login = await jwtLogin(
    { params: {}, query: {}, request: {}, body: { email: 'ada@example.com', password: 'secret' } },
    { DB: db, JWT_SECRET: 'test-secret' }
  );
  assert.equal(login.status, 200);
  assert.ok(JSON.parse(login.body).token);

  const csv = await maatExcel(
    { params: {}, query: { format: 'csv' }, request: { method: 'GET', url: 'http://worker.test/export', headers: { get: () => null } }, user_id: 1 },
    { DB: db }
  );
  assert.equal(csv.status, 200);
  assert.match(csv.body, /ada@example\.com/);
  assert.match(csv.body, /Grace/);
});

test('users-schema: an old provider-only users table migrates for 2FA, JWT and export ports', async () => {
  const db = new FakeD1();
  await db.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    name TEXT,
    email TEXT,
    avatar TEXT,
    UNIQUE (provider, provider_id)
  )`);
  await db.prepare('INSERT INTO users (provider, provider_id, name, email, avatar) VALUES (?, ?, ?, ?, ?)')
    .bind('github', 'gh-7', 'Social User', 'old@example.com', null).run();

  // Fortify 2FA runs first against the provider-only table.
  const enableRes = await fortifyEnable(
    { body: {}, query: {}, user: async () => ({ id: 1, email: 'old@example.com' }) },
    { DB: db }
  );
  assert.equal(enableRes.status, 200);
  const enabled = JSON.parse(enableRes.body);

  const old = await db.prepare(
    'SELECT id, provider, provider_id, name, email, password, two_factor_secret FROM users WHERE id = ?1'
  ).bind(1).first();
  assert.equal(old.provider, 'github');
  assert.equal(old.provider_id, 'gh-7');
  assert.equal(old.email, 'old@example.com');
  assert.equal(old.password, null);
  assert.equal(old.two_factor_secret, enabled.secret);

  // The old NOT NULL provider columns are relaxed: email/password rows work.
  const hash = bcrypt.hashSync('secret', 4);
  await db.prepare('INSERT INTO users (name, email, password) VALUES (?, ?, ?)')
    .bind('Linus', 'linus@example.com', hash).run();

  const login = await jwtLogin(
    { params: {}, query: {}, request: {}, body: { email: 'linus@example.com', password: 'secret' } },
    { DB: db, JWT_SECRET: 'test-secret' }
  );
  assert.equal(login.status, 200);

  const csv = await maatExcel(
    { params: {}, query: { format: 'csv' }, request: { method: 'GET', url: 'http://worker.test/export', headers: { get: () => null } }, user_id: 1 },
    { DB: db }
  );
  assert.equal(csv.status, 200);
  assert.match(csv.body, /Social User/);
  assert.match(csv.body, /linus@example\.com/);
});
