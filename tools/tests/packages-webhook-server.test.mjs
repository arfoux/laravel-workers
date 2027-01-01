// tools/tests/packages-webhook-server.test.mjs — spatie/laravel-webhook-server
// port (CLIENT side: sign + send an outgoing webhook, log the call to D1).
//
// Exercised with a FAKE `env.fetchImpl` that captures the outgoing request
// (url/method/headers/body) and a FAKE `env.DB` backed by real SQLite
// (`tools/tests/_fake-d1.mjs`), so we can assert the call was logged. Assertions cover:
//   - the target URL + POST + signature/timestamp headers the handler builds,
//   - the signature is a valid base64 HMAC-SHA256 over the sent raw body,
//   - the call is persisted to `webhook_server_calls` (distinct from the client port's `webhook_calls`),
//   - validation guards (missing `url` → 422; missing secret → 500) short-circuit
//     before any fetch.
// No network — the target "endpoint" is the stubbed fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import handler, { ensureSchema, signPayload } from '../../ports/packages/webhook-server.mjs';
import { makeFetch } from './_helpers.mjs';
import { FakeD1 } from './_fake-d1.mjs';

// `user_id` is what a `middlewarePorts` guard writes onto ctx for an
// authenticated caller (the route requires one; app code calls signPayload()
// directly instead of this HTTP seam).
const okCtx = (body) => ({ body, query: {}, params: {}, user_id: 1 });

// The rows the handler logged, straight out of SQLite ([] before ensureSchema).
const storedRows = (db) => db.tables.get('webhook_server_calls') || [];

const makeDb = async () => {
  const db = new FakeD1();
  await ensureSchema({ DB: db });
  return db;
};

// Expected signature: base64(HMAC-SHA256(secret, rawBody)).
function expectedSig(secret, rawBody) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

const SECRET = 'top-secret-shared-key';

// ---- Happy path ------------------------------------------------------------

test('webhook-server: POSTs signed JSON payload to the target url', async () => {
  const fetchImpl = makeFetch(200, { received: true });
  const db = await makeDb();
  const payload = { event: 'user.created', user: { id: 7 } };
  const res = await handler(okCtx({ url: 'https://example.com/hook', payload }), {
    fetchImpl,
    DB: db,
    WEBHOOK_SERVER_SECRET: SECRET,
  });

  assert.equal(res.status, 201);
  assert.equal(JSON.parse(res.body).ok, true);
  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'https://example.com/hook');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['content-type'], 'application/json');
  const sent = JSON.parse(call.init.body);
  assert.equal(sent.event, 'user.created');
  assert.equal(sent.user.id, 7);
});

test('webhook-server: signPayload is exported for app code and matches the signed header format', async () => {
  assert.equal(typeof signPayload, 'function');
  const rawBody = JSON.stringify({ event: 'user.created', user: { id: 7 } });
  const direct = await signPayload(SECRET, rawBody);
  assert.equal(direct, expectedSig(SECRET, rawBody));

  const fetchImpl = makeFetch(200, { ok: true });
  await handler(okCtx({ url: 'https://example.com/hook', payload: JSON.parse(rawBody) }), {
    fetchImpl,
    WEBHOOK_SERVER_SECRET: SECRET,
  });
  assert.equal(fetchImpl.calls[0].init.headers['webhook-signature'], direct,
    'the exported helper signs the exact body the handler sends');
});

test('webhook-server: signature header is valid base64 HMAC-SHA256 of the body', async () => {
  const fetchImpl = makeFetch(200, { ok: true });
  const db = await makeDb();
  const payload = { hello: 'world' };
  await handler(okCtx({ url: 'https://example.com/hook', payload }), {
    fetchImpl,
    DB: db,
    WEBHOOK_SERVER_SECRET: SECRET,
  });

  const call = fetchImpl.calls[0];
  const sig = call.init.headers['webhook-signature'];
  assert.equal(typeof sig, 'string');
  assert.ok(sig.length > 0);
  // Byte-for-byte match against an independent HMAC over the exact sent body.
  assert.equal(sig, expectedSig(SECRET, call.init.body));
  // A tampered payload must not match.
  assert.notEqual(sig, expectedSig(SECRET, call.init.body + 'x'));
  // Timestamp header present and numeric.
  assert.match(call.init.headers['webhook-timestamp'], /^\d+$/);
});

test('webhook-server: records the call in D1 webhook_server_calls', async () => {
  const fetchImpl = makeFetch(200, { ok: true, id: 'rc_1' });
  const db = await makeDb();
  const payload = { n: 1 };
  const res = await handler(okCtx({ url: 'https://example.com/hook', payload, tags: 'deploy' }), {
    fetchImpl,
    DB: db,
    WEBHOOK_SERVER_SECRET: SECRET,
  });

  assert.equal(storedRows(db).length, 1);
  const row = storedRows(db)[0];
  assert.equal(row.url, 'https://example.com/hook');
  assert.equal(JSON.parse(row.payload).n, 1);
  assert.equal(row.signature, expectedSig(SECRET, row.payload));
  assert.equal(row.response_status, 200);
  assert.equal(JSON.parse(row.response_body).id, 'rc_1');
  assert.equal(row.tags, 'deploy');
  assert.equal(row.error, null);
  assert.ok(row.created_at);
  // Handler surfaces the logged call id.
  assert.equal(JSON.parse(res.body).call.response_status, 200);
});

// ---- Guards ----------------------------------------------------------------

test('webhook-server: missing url is a 422 and never fetches', async () => {
  const fetchImpl = makeFetch(200, { ok: true });
  const db = await makeDb();
  const res = await handler(okCtx({ payload: { a: 1 } }), {
    fetchImpl,
    DB: db,
    WEBHOOK_SERVER_SECRET: SECRET,
  });
  assert.equal(res.status, 422);
  assert.equal(JSON.parse(res.body).error, 'body.url (https) required');
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(storedRows(db).length, 0);
});

test('webhook-server: non-http url is a 422 and never fetches', async () => {
  const fetchImpl = makeFetch(200, { ok: true });
  const res = await handler(okCtx({ url: 'ftp://example.com/hook', payload: {} }), {
    fetchImpl,
    DB: await makeDb(),
    WEBHOOK_SERVER_SECRET: SECRET,
  });
  assert.equal(res.status, 422);
  assert.equal(fetchImpl.calls.length, 0);
});

test('webhook-server: missing secret is a 500 and never fetches', async () => {
  const fetchImpl = makeFetch(200, { ok: true });
  const db = await makeDb();
  const res = await handler(okCtx({ url: 'https://example.com/hook', payload: {} }), {
    fetchImpl,
    DB: db,
  });
  assert.equal(res.status, 500);
  assert.equal(JSON.parse(res.body).error, 'WEBHOOK_SERVER_SECRET not configured');
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(storedRows(db).length, 0);
});

// ---- Response mapping ------------------------------------------------------

test('webhook-server: non-2xx target status is surfaced (ok:false) but still logged', async () => {
  const fetchImpl = makeFetch(500, { boom: true });
  const db = await makeDb();
  const res = await handler(okCtx({ url: 'https://example.com/hook', payload: {} }), {
    fetchImpl,
    DB: db,
    WEBHOOK_SERVER_SECRET: SECRET,
  });
  const parsed = JSON.parse(res.body);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.call.response_status, 500);
  assert.equal(storedRows(db)[0].response_status, 500);
});

test('webhook-server: a thrown fetch becomes a 502, logged with an error', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    throw new Error('network down');
  };
  const db = await makeDb();
  const res = await handler(okCtx({ url: 'https://example.com/hook', payload: {} }), {
    fetchImpl,
    DB: db,
    WEBHOOK_SERVER_SECRET: SECRET,
  });
  assert.equal(res.status, 502);
  assert.equal(JSON.parse(res.body).error, 'network down');
  assert.equal(calls.length, 1);
  assert.equal(storedRows(db).length, 1);
  assert.equal(storedRows(db)[0].error, 'network down');
});

test('webhook-server: no identity → 401, never signs and never fetches', async () => {
  const fetchImpl = makeFetch(200, { ok: true });
  const db = await makeDb();
  const res = await handler({ body: { url: 'https://example.com/hook', payload: {} }, query: {}, params: {} }, {
    fetchImpl,
    DB: db,
    WEBHOOK_SERVER_SECRET: SECRET,
  });
  assert.equal(res.status, 401);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(storedRows(db).length, 0);
});

test('webhook-server: caller headers cannot replace the signed headers', async () => {
  const fetchImpl = makeFetch(200, { ok: true });
  const res = await handler(
    okCtx({
      url: 'https://example.com/hook',
      payload: { a: 1 },
      headers: { 'webhook-signature': 'forged', 'webhook-timestamp': '1', 'content-type': 'text/plain' },
    }),
    { fetchImpl, WEBHOOK_SERVER_SECRET: SECRET },
  );
  assert.equal(res.status, 201);
  const sent = fetchImpl.calls[0].init.headers;
  assert.notEqual(sent['webhook-signature'], 'forged');
  assert.notEqual(sent['webhook-timestamp'], '1');
  const expected = crypto.createHmac('sha256', SECRET).update(fetchImpl.calls[0].init.body).digest('base64');
  assert.equal(sent['webhook-signature'], expected);
});

test('webhook-server: mixed-case caller headers cannot override or duplicate the signed headers', async () => {
  const fetchImpl = makeFetch(200, { ok: true });
  const res = await handler(
    okCtx({
      url: 'https://example.com/hook',
      payload: { a: 1 },
      headers: {
        'Webhook-Signature': 'forged',
        'WEBHOOK-TIMESTAMP': '1',
        'Content-Type': 'text/plain',
        'X-Custom': 'kept',
      },
    }),
    { fetchImpl, WEBHOOK_SERVER_SECRET: SECRET },
  );
  assert.equal(res.status, 201);
  const sent = fetchImpl.calls[0].init.headers;
  const expected = crypto.createHmac('sha256', SECRET).update(fetchImpl.calls[0].init.body).digest('base64');
  assert.equal(sent['webhook-signature'], expected, 'signed signature wins over case variants');
  assert.match(sent['webhook-timestamp'], /^\d+$/);
  assert.notEqual(sent['webhook-timestamp'], '1');
  assert.equal(sent['content-type'], 'application/json');
  assert.equal(sent['x-custom'], 'kept', 'non-reserved caller headers are kept, lowercased');
  const keys = Object.keys(sent);
  assert.ok(keys.every((k) => k === k.toLowerCase()), 'no mixed-case header keys survive');
  assert.equal(keys.filter((k) => k === 'webhook-signature').length, 1, 'no duplicate signature header');
  assert.equal(keys.filter((k) => k === 'webhook-timestamp').length, 1, 'no duplicate timestamp header');
  assert.equal(keys.filter((k) => k === 'content-type').length, 1, 'no duplicate content-type header');
});

test('webhook-server: redirects are not followed (redirect: manual)', async () => {
  const fetchImpl = makeFetch(302, '');
  const db = await makeDb();
  const res = await handler(okCtx({ url: 'https://example.com/hook', payload: {} }), {
    fetchImpl,
    DB: db,
    WEBHOOK_SERVER_SECRET: SECRET,
  });

  assert.equal(fetchImpl.calls[0].init.redirect, 'manual', 'fetch must not follow a redirect past the https check');
  assert.equal(res.status, 200);
  const parsed = JSON.parse(res.body);
  assert.equal(parsed.ok, false, 'a 3xx target response is not a successful delivery');
  assert.equal(parsed.call.response_status, 302);
  assert.equal(storedRows(db)[0].response_status, 302);
});
