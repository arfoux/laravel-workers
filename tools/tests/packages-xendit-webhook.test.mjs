// tools/tests/packages-xendit-webhook.test.mjs — xendit/xendit-php webhook port.
//
// The handler authenticates with a STATIC `x-callback-token` header compared
// constant-time against `env.XENDIT_CALLBACK_TOKEN`, then stores the callback in
// the D1 `invoices` table. Exercised with a fake `env.DB` backed by real SQLite
// (`tools/tests/_fake-d1.mjs`). We assert:
//   - a VALID token → 200 {received:true} and the row (id, external_id, status,
//     created_at) is stored;
//   - a WRONG / MISSING token → 401 and NOTHING is stored;
//   - no XENDIT_CALLBACK_TOKEN configured → 500 before any read/write;
//   - a payload WITHOUT `id` → 422 and NOTHING is stored.
// No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import handle, { ensureSchema } from '../../ports/packages/xendit-webhook.mjs';

import { FakeD1 } from './_fake-d1.mjs';

// ---- helpers ----------------------------------------------------------------

// The rows the handler stored, straight out of SQLite ([] before ensureSchema).
const storedRows = (db) => db.tables.get('invoices') || [];

async function columnsOf(db, table) {
  const res = await db.prepare(`PRAGMA table_info('${table}')`).all();
  return res.results;
}

// Build a port ctx: token comes from a header accessor, payload from `body`.
function makeCtx(token, body) {
  return {
    request: {
      header: (n) => {
        if (n.toLowerCase() !== 'x-callback-token') return null;
        return token === undefined || token === null ? null : String(token);
      },
    },
    body,
    query: {},
    params: {},
  };
}

const TOKEN = 'cbk_tok_0123456789';
const PAYLOAD = { id: 'inv_abc', external_id: 'order-42', status: 'PAID' };

// ---- valid token ------------------------------------------------------------

test('xendit: valid token is accepted (200), stored, and ACKed', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx(TOKEN, PAYLOAD), { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });

  assert.equal(res.status, 200);
  const out = JSON.parse(res.body);
  assert.equal(out.received, true);
  assert.equal(out.id, 'inv_abc');
  assert.equal(storedRows(db).length, 1);
});

test('xendit: stored row carries (id, external_id, status, created_at)', async () => {
  // Freeze the clock so the handler's `new Date().toISOString()` has one exact
  // answer; `doesNotThrow(new Date(...).toISOString())` only proved Date works.
  const FIXED_ISO = '2026-11-16T12:34:56.789Z';
  const RealDate = globalThis.Date;
  class FrozenDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(FIXED_ISO);
      else super(...args);
    }
    static now() { return RealDate.parse(FIXED_ISO); }
  }
  const db = new FakeD1();
  globalThis.Date = FrozenDate;
  try {
    await handle(makeCtx(TOKEN, PAYLOAD), { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });
  } finally {
    globalThis.Date = RealDate;
  }

  const stored = storedRows(db);
  assert.equal(stored.length, 1);
  // exactly the four declared columns were stored
  assert.deepEqual(Object.keys(stored[0]).sort(), ['created_at', 'external_id', 'id', 'status']);
  assert.deepEqual([stored[0].id, stored[0].external_id, stored[0].status], ['inv_abc', 'order-42', 'PAID']);
  // created_at is the exact ISO instant the handler wrote, in ISO-8601 UTC form.
  assert.equal(stored[0].created_at, FIXED_ISO, 'created_at is the handler\'s exact ISO timestamp');
  assert.match(stored[0].created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'ISO-8601 UTC with milliseconds');
});

test('xendit: status is stored verbatim (any invoice state, not just PAID)', async () => {
  const db = new FakeD1();
  await handle(makeCtx(TOKEN, { id: 'inv_1', external_id: 'ord-1', status: 'EXPIRED' }),
    { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });
  await handle(makeCtx(TOKEN, { id: 'inv_2', external_id: 'ord-2', status: 'SETTLED' }),
    { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });

  const stored = storedRows(db);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].status, 'EXPIRED');
  assert.equal(stored[1].status, 'SETTLED');
});

test('xendit: missing external_id/status are stored as NULL', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx(TOKEN, { id: 'inv_min' }), { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });

  assert.equal(res.status, 200);
  const stored = storedRows(db);
  assert.equal(stored.length, 1);
  assert.deepEqual([stored[0].id, stored[0].external_id, stored[0].status], ['inv_min', null, null]);
});

test('xendit: header token is trimmed before comparison', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx(`  ${TOKEN}  `, PAYLOAD), { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });
  assert.equal(res.status, 200);
  assert.equal(storedRows(db).length, 1);
});

// ---- invalid token ----------------------------------------------------------

test('xendit: wrong token is a 401 and nothing is stored', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx('wrong-token', PAYLOAD), { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });

  assert.equal(res.status, 401);
  assert.equal(JSON.parse(res.body).error, 'invalid x-callback-token');
  assert.equal(storedRows(db).length, 0);
});

test('xendit: missing x-callback-token header is a 401 and nothing is stored', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx(undefined, PAYLOAD), { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });

  assert.equal(res.status, 401);
  assert.equal(storedRows(db).length, 0);
});

test('xendit: a longer prefix token never matches (length leaks nothing)', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx(`${TOKEN}-extra`, PAYLOAD), { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });
  assert.equal(res.status, 401);
  assert.equal(storedRows(db).length, 0);
});

// ---- validation -------------------------------------------------------------

test('xendit: valid token but missing id is a 422 and nothing is stored', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx(TOKEN, { external_id: 'order-42', status: 'PAID' }),
    { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });

  assert.equal(res.status, 422);
  assert.equal(JSON.parse(res.body).error, 'body.id required');
  assert.equal(storedRows(db).length, 0);
});

test('xendit: valid token but empty body is a 422 and nothing is stored', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx(TOKEN, {}), { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });

  assert.equal(res.status, 422);
  assert.equal(storedRows(db).length, 0);
});

// ---- configuration ----------------------------------------------------------

test('xendit: no XENDIT_CALLBACK_TOKEN is a 500 before any read/write', async () => {
  const db = new FakeD1();
  const res = await handle(makeCtx(TOKEN, PAYLOAD), { DB: db });

  assert.equal(res.status, 500);
  assert.match(JSON.parse(res.body).error, /XENDIT_CALLBACK_TOKEN not configured/);
  assert.equal(storedRows(db).length, 0);
});

test('xendit: a repeated callback for the same invoice updates status in place', async () => {
  const db = new FakeD1();
  const env = { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db };
  await handle(makeCtx(TOKEN, PAYLOAD), env);
  await handle(makeCtx(TOKEN, { ...PAYLOAD, status: 'SETTLED' }), env);

  const stored = storedRows(db);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, PAYLOAD.id);
  assert.equal(stored[0].status, 'SETTLED');
});

test('xendit: out-of-order callbacks cannot downgrade PAID/SETTLED/EXPIRED', async () => {
  const db = new FakeD1();
  const env = { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db };
  const send = (id, status) => handle(makeCtx(TOKEN, { id, external_id: `ord-${id}`, status }), env);

  assert.equal((await send('inv_paid', 'PAID')).status, 200);
  assert.equal((await send('inv_paid', 'PENDING')).status, 200);
  assert.equal(storedRows(db).find((r) => r.id === 'inv_paid').status, 'PAID', 'late PENDING is ignored');
  assert.equal((await send('inv_paid', 'EXPIRED')).status, 200);
  assert.equal(storedRows(db).find((r) => r.id === 'inv_paid').status, 'PAID', 'late EXPIRED cannot clobber PAID');
  assert.equal((await send('inv_paid', 'SETTLED')).status, 200);
  assert.equal(storedRows(db).find((r) => r.id === 'inv_paid').status, 'SETTLED', 'PAID → SETTLED still advances');
  assert.equal((await send('inv_paid', 'PAID')).status, 200);
  assert.equal(storedRows(db).find((r) => r.id === 'inv_paid').status, 'SETTLED', 'late PAID cannot downgrade SETTLED');

  assert.equal((await send('inv_exp', 'PENDING')).status, 200);
  assert.equal((await send('inv_exp', 'EXPIRED')).status, 200);
  assert.equal(storedRows(db).find((r) => r.id === 'inv_exp').status, 'EXPIRED', 'PENDING → EXPIRED advances');
  assert.equal((await send('inv_exp', 'PAID')).status, 200);
  assert.equal(storedRows(db).find((r) => r.id === 'inv_exp').status, 'EXPIRED', 'late PAID cannot clobber EXPIRED');
  assert.equal(storedRows(db).length, 2);
});

// ---- schema -----------------------------------------------------------------


test('xendit: schema creates invoices with the expected columns', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  assert.ok(db.tables.has('invoices'));
});

test('xendit: schema columns are (id PK, external_id, status, created_at)', async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  const cols = await columnsOf(db, 'invoices');
  assert.deepEqual(cols.map((c) => c.name), ['id', 'external_id', 'status', 'created_at']);
  const id = cols.find((c) => c.name === 'id');
  assert.equal(id.type, 'TEXT');
  assert.equal(id.pk, 1);
});

// ---- repeated calls ---------------------------------------------------------

test('xendit: two callbacks with the same token store two rows', async () => {
  const db = new FakeD1();
  await handle(makeCtx(TOKEN, { id: 'inv_a', external_id: 'a', status: 'PAID' }),
    { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });
  await handle(makeCtx(TOKEN, { id: 'inv_b', external_id: 'b', status: 'PAID' }),
    { XENDIT_CALLBACK_TOKEN: TOKEN, DB: db });

  const stored = storedRows(db);
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.map((r) => r.id), ['inv_a', 'inv_b']);
});
