// tools/tests/port-errors.test.mjs — the missing-configuration taxonomy.
//
// A port whose required env var is unset answers 500 (static server
// misconfiguration: 501 is a stub, 502 a bad upstream, 503 invites retries a
// retry cannot fix) through `missingConfig()` in
// `kernel/packages/port-errors.mjs`:
//
//   { error: "<NAME> not configured", code: "configuration_error", missing: ["<NAME>"] }
//
// These tests pin the helper itself, then every one of the 13 explicit
// missing-config response sites across the 12 port files that route through it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  missingConfig,
  ConfigurationError,
  CONFIGURATION_ERROR_CODE,
} from '../../kernel/packages/port-errors.mjs';
import appleSignin from '../../ports/packages/apple-signin.mjs';
import cashierPaddle from '../../ports/packages/cashier-paddle.mjs';
import cashierStripe from '../../ports/packages/cashier-stripe.mjs';
import dompdf from '../../ports/packages/dompdf.mjs';
import firebaseVerify from '../../ports/packages/firebase-php-jwt.mjs';
import glide from '../../ports/packages/glide.mjs';
import lemonsqueezy from '../../ports/packages/lemonsqueezy.mjs';
import midtrans from '../../ports/packages/midtrans-webhook.mjs';
import mollie from '../../ports/packages/mollie-webhook.mjs';
import webhookClient from '../../ports/packages/webhook-client.mjs';
import webhookServer from '../../ports/packages/webhook-server.mjs';
import xendit from '../../ports/packages/xendit-webhook.mjs';

// A fetch spy proving the missing-config guard short-circuits before egress.
function portEnv(extra = {}) {
  const calls = [];
  const fetchImpl = async (...args) => {
    calls.push(args);
    throw new Error('missing configuration must not reach an upstream fetch');
  };
  return { env: { fetchImpl, ...extra }, calls };
}

function assertMissingConfig(res, { missing, extra } = {}) {
  assert.equal(res.status, 500);
  assert.equal(res.headers['content-type'], 'application/json');
  assert.equal(res.headers['cache-control'], 'no-store');
  const body = JSON.parse(res.body);
  assert.equal(body.code, CONFIGURATION_ERROR_CODE);
  assert.deepEqual(body.missing, missing);
  assert.equal(typeof body.error, 'string');
  assert.match(body.error, /not configured/);
  for (const name of missing) {
    assert.ok(body.error.includes(name), `error must name ${name}: ${body.error}`);
  }
  const expectedKeys = ['code', 'error', 'missing', ...Object.keys(extra || {})].sort();
  assert.deepEqual(Object.keys(body).sort(), expectedKeys, 'only taxonomy keys (+ declared extra)');
  for (const [key, value] of Object.entries(extra || {})) assert.deepEqual(body[key], value);
  return body;
}

// ---- Helper: unit contract -------------------------------------------------

test('port-errors: missingConfig returns 500 with the configuration_error taxonomy', () => {
  const res = missingConfig(['MOLLIE_API_KEY']);
  assert.deepEqual(JSON.parse(res.body), {
    error: 'MOLLIE_API_KEY not configured',
    code: 'configuration_error',
    missing: ['MOLLIE_API_KEY'],
  });
  assertMissingConfig(res, { missing: ['MOLLIE_API_KEY'] });
});

test('port-errors: a string or an array names every missing env var in order', () => {
  assertDeepMissing(missingConfig('PDF_API_KEY'), ['PDF_API_KEY']);
  const res = missingConfig(['PDF_API_KEY', 'CF_ACCOUNT_ID', 'PDF_API_KEY']);
  const body = assertMissingConfig(res, { missing: ['PDF_API_KEY', 'CF_ACCOUNT_ID'] });
  assert.match(body.error, /PDF_API_KEY/);
  assert.match(body.error, /CF_ACCOUNT_ID/);
});

function assertDeepMissing(res, missing) {
  const body = assertMissingConfig(res, { missing });
  assert.deepEqual(body, {
    error: `${missing.join(', ')} not configured`,
    code: 'configuration_error',
    missing,
  });
}

test('port-errors: custom message and extra fields cannot overwrite the taxonomy', () => {
  const res = missingConfig('APPLE_TEAM_ID', {
    message: 'Sign in with Apple is not configured (APPLE_TEAM_ID)',
    extra: {
      ok: false,
      code: 'not_the_taxonomy',
      missing: ['WRONG'],
      error: 'overwritten',
    },
  });
  assertMissingConfig(res, {
    missing: ['APPLE_TEAM_ID'],
    extra: { ok: false },
  });
  const body = JSON.parse(res.body);
  assert.equal(body.error, 'Sign in with Apple is not configured (APPLE_TEAM_ID)');
  assert.equal(body.code, 'configuration_error');
  assert.deepEqual(body.missing, ['APPLE_TEAM_ID']);
});

test('port-errors: the payload carries only names, never a value/secret field', () => {
  const res = missingConfig(['MOLLIE_API_KEY', 'MOLLIE_WEBHOOK_SECRET']);
  const body = JSON.parse(res.body);
  assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'missing']);
  assert.deepEqual(body.missing, ['MOLLIE_API_KEY', 'MOLLIE_WEBHOOK_SECRET']);
});

test('port-errors: ConfigurationError carries the same taxonomy for throw sites', () => {
  const err = new ConfigurationError(['APP_KEY', 'SESSION_SECRET']);
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'ConfigurationError');
  assert.equal(err.code, 'configuration_error');
  assert.deepEqual(err.missing, ['APP_KEY', 'SESSION_SECRET']);
  assert.match(err.message, /APP_KEY/);
  assert.match(err.message, /SESSION_SECRET/);
  assert.match(err.message, /not configured/);

  // A catch that maps the thrown error answers through the shared helper.
  const res = missingConfig(err.missing, { message: err.message });
  const body = assertMissingConfig(res, { missing: ['APP_KEY', 'SESSION_SECRET'] });
  assert.equal(body.error, err.message);
});

// ---- Every explicit missing-config response site ---------------------------

const SITE_CASES = [
  {
    name: 'apple-signin (all three Apple variables)',
    missing: ['APPLE_TEAM_ID', 'APPLE_CLIENT_ID', 'APPLE_P8_PRIVATE_KEY'],
    run: (env) => appleSignin({ body: {}, query: {}, params: {} }, env),
  },
  {
    name: 'cashier-paddle',
    missing: ['PADDLE_WEBHOOK_SECRET'],
    run: (env) => cashierPaddle({ body: {}, query: {}, params: {} }, env),
  },
  {
    name: 'cashier-stripe',
    missing: ['STRIPE_WEBHOOK_SECRET'],
    run: (env) => cashierStripe({ body: {}, query: {}, params: {} }, env),
  },
  {
    name: 'dompdf docraptor (PDF_API_KEY only)',
    missing: ['PDF_API_KEY'],
    extra: { ok: false },
    run: (env) => dompdf({ body: { html: '<p>x</p>' }, query: {}, params: {}, user_id: 1 }, env),
  },
  {
    name: 'dompdf cf-browser-rendering (PDF_API_KEY + CF_ACCOUNT_ID)',
    env: { PDF_PROVIDER: 'cf-browser-rendering' },
    missing: ['PDF_API_KEY', 'CF_ACCOUNT_ID'],
    extra: { ok: false },
    run: (env) => dompdf({ body: { html: '<p>x</p>' }, query: {}, params: {}, user_id: 1 }, env),
  },
  {
    name: 'firebase-php-jwt',
    missing: ['FIREBASE_PROJECT_ID'],
    run: (env) => firebaseVerify({ method: 'POST', body: {}, query: {}, params: {} }, env),
  },
  {
    name: 'glide',
    missing: ['CF_IMAGE_RESIZING_ZONE'],
    extra: { ok: false },
    run: (env) => glide({ query: { w: '200' }, params: { path: 'x.jpg' }, user_id: 1 }, env),
  },
  {
    name: 'lemonsqueezy',
    missing: ['LEMON_SQUEEZY_WEBHOOK_SECRET'],
    run: (env) => lemonsqueezy({ body: {}, query: {}, params: {} }, env),
  },
  {
    name: 'midtrans-webhook',
    missing: ['MIDTRANS_SERVER_KEY'],
    run: (env) => midtrans({ body: { order_id: 'ORD-1' }, query: {}, params: {} }, env),
  },
  {
    name: 'mollie-webhook',
    missing: ['MOLLIE_API_KEY'],
    run: (env) => mollie({ body: { id: 'tr_x' }, query: {}, params: {} }, env),
  },
  {
    name: 'webhook-client',
    missing: ['WEBHOOK_CLIENT_SECRET'],
    run: (env) => webhookClient({ body: {}, query: {}, params: {} }, env),
  },
  {
    name: 'webhook-server',
    missing: ['WEBHOOK_SERVER_SECRET'],
    run: (env) =>
      webhookServer(
        { body: { url: 'https://example.com/hook' }, query: {}, params: {}, user_id: 1 },
        env
      ),
  },
  {
    name: 'xendit-webhook',
    missing: ['XENDIT_CALLBACK_TOKEN'],
    run: (env) => xendit({ body: {}, query: {}, params: {} }, env),
  },
];

for (const site of SITE_CASES) {
  test(`port-errors: ${site.name} answers 500 with the missing-config taxonomy`, async () => {
    const { env, calls } = portEnv(site.env || {});
    const res = await site.run(env);
    assertMissingConfig(res, { missing: site.missing, extra: site.extra });
    assert.equal(calls.length, 0, 'missing config must short-circuit before any fetch');
  });
}

// ---- Partial configuration: report only what is absent, never the values ---

test('port-errors: dompdf reports a missing CF_ACCOUNT_ID without echoing PDF_API_KEY', async () => {
  const secret = 'cf-token-super-secret-canary';
  const { env, calls } = portEnv({ PDF_PROVIDER: 'cf-browser-rendering', PDF_API_KEY: secret });
  const res = await dompdf({ body: { html: '<p>x</p>' }, query: {}, params: {}, user_id: 1 }, env);
  assertMissingConfig(res, { missing: ['CF_ACCOUNT_ID'], extra: { ok: false } });
  assert.ok(!res.body.includes(secret), 'PDF_API_KEY value must never appear in the response');
  assert.equal(calls.length, 0);
});

test('port-errors: apple-signin reports only the missing vars and never echoes the .p8 key', async () => {
  const secret = 'p8-private-key-super-secret-canary';
  const first = portEnv({ APPLE_P8_PRIVATE_KEY: secret });
  const res = await appleSignin({ body: {}, query: {}, params: {} }, first.env);
  assertMissingConfig(res, { missing: ['APPLE_TEAM_ID', 'APPLE_CLIENT_ID'] });
  assert.ok(!res.body.includes(secret), '.p8 private key must never appear in the response');
  assert.equal(first.calls.length, 0);

  const second = portEnv({ APPLE_TEAM_ID: 'TEAM123456', APPLE_CLIENT_ID: 'com.example.app' });
  const res2 = await appleSignin({ body: {}, query: {}, params: {} }, second.env);
  assertMissingConfig(res2, { missing: ['APPLE_P8_PRIVATE_KEY'] });
  assert.equal(second.calls.length, 0);
});
