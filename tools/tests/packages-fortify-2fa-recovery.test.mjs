// tools/tests/packages-fortify-2fa-recovery.test.mjs — atomic consumption of a
// Fortify recovery code under concurrent requests.
//
// The old update was read-modify-write (`UPDATE ... WHERE id = ?`): two
// requests reading the same code list both succeeded. The port now uses a
// compare-and-swap on the stored JSON. The gate below makes both handlers read
// the same stale row before either writes, so the race is deterministic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { FakeD1 } from './_fake-d1.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

import fortifyTwoFactor, { ensureSchema } from '../../ports/packages/fortify-two-factor.mjs';

function gateFirstUserRead(db) {
  const prepare = db.prepare.bind(db);
  let arrivals = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  db.prepare = (sql) => {
    const stmt = prepare(sql);
    if (!/^SELECT \* FROM users WHERE id = \?1$/.test(String(sql).trim())) return stmt;
    const first = stmt.first.bind(stmt);
    stmt.first = async () => {
      const read = first(); // starts the read immediately, capturing stale state
      arrivals += 1;
      if (arrivals >= 2) release();
      await gate;
      return read;
    };
    return stmt;
  };
}

test('fortify-2fa: two concurrent consumptions of one recovery code -> exactly one succeeds', async () => {
  const env = { DB: new FakeD1() };
  await ensureSchema(env);
  const codes = ['AAAA1111-BBBB2222', 'CCCC3333-DDDD4444', 'EEEE5555-FFFF6666'];
  await env.DB.prepare(
    'INSERT INTO users (email, name, password, two_factor_secret, two_factor_recovery_codes, two_factor_confirmed_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(
    'ada@example.com',
    'Ada',
    'hashed',
    'SECRETSECRETSECRETSECRETSECRETSE',
    JSON.stringify(codes),
    '2026-01-01 00:00:00'
  ).run();
  const user = await env.DB.prepare('SELECT * FROM users WHERE email = ?1').bind('ada@example.com').first();
  const identity = async () => ({ id: user.id, email: 'ada@example.com', name: 'Ada' });

  gateFirstUserRead(env.DB);
  const ctx = () => ({
    params: { action: 'recovery' },
    body: { code: codes[0] },
    query: {},
    user: identity,
  });
  const [a, b] = await Promise.all([fortifyTwoFactor(ctx(), env), fortifyTwoFactor(ctx(), env)]);

  assert.deepEqual([a.status, b.status].sort((x, y) => x - y), [200, 422]);
  const winner = a.status === 200 ? a : b;
  const loser = a.status === 200 ? b : a;
  assert.equal(JSON.parse(winner.body).authenticated, true);
  assert.equal(JSON.parse(winner.body).remaining, codes.length - 1);
  assert.equal(JSON.parse(loser.body).errors.code[0], 'The provided recovery code was invalid.');

  // The code was consumed exactly once, and the row still has the unused codes.
  const stored = await env.DB.prepare(
    'SELECT two_factor_recovery_codes FROM users WHERE id = ?1'
  ).bind(user.id).first();
  assert.deepEqual(JSON.parse(stored.two_factor_recovery_codes), codes.slice(1));
});
