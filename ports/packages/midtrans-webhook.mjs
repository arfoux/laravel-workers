import { normalizePortCtx } from '../../kernel/packages/port-ctx.mjs';
import { ensurePortSchema } from '../../kernel/packages/port-schema.mjs';
import { missingConfig } from '../../kernel/packages/port-errors.mjs';
import { jsonPort } from '../../kernel/packages/notify-http.mjs';
import { bytesToHex } from '../../kernel/digest.mjs';

// ports/packages/midtrans-webhook.mjs — port of midtrans/midtrans-php inbound
// notification handling (Snap/VT-Web "HTTP notification").
//
// Parity target: package's `Notification` verifies the incoming webhook before
// trusting it, computing
//   signature_key = SHA512(order_id . status_code . gross_amount . serverKey)
// (PHP `hash('sha512', $orderId.$statusCode.$grossAmount.$serverKey)`, lowercase
// hex) and rejecting the notification when it does not match. Receipts are
// upserted in a D1 `transactions` table keyed by `order_id`, so a re-delivered
// webhook (Midtrans retries on failure) is idempotent and a later notification
// advances the stored status.
//
// Two edge guards beyond the provider signature:
//   - `transaction_status` is NOT part of Midtrans's signature tuple
//     (order_id + status_code + gross_amount), so it is validated against the
//     signed `status_code` before it is persisted; an inconsistent/tampered
//     status is rejected 400 and nothing is stored.
//   - the upsert is monotonic: a delayed/out-of-order notification cannot
//     downgrade a paid state (capture/settlement/refund/chargeback) or overwrite
//     a terminal failure (deny/cancel/expire/failure). Stale notifications are
//     still ACKed 200 so Midtrans stops retrying.

//
// Edge notes:
//   - The signature is a plain SHA-512 hash (not an HMAC), computed here with
//     WebCrypto and compared constant-time over the full digest length.
//   - Midtrans sends the signature as a `signature_key` JSON *body* field (no
//     signature header), alongside the notification fields.
//
// Route wiring: registry.json → "ports": { "/midtrans/webhook": "midtrans-webhook" }
//
// POST /midtrans/webhook
//   { order_id, status_code, gross_amount, transaction_status, payment_type, signature_key }
//   → 200 { ok, order_id } and a `transactions` row (idempotent on order_id)
//   → 400 when order_id is missing or signature_key does not match
//   → 500 when MIDTRANS_SERVER_KEY is unset or the write throws

// SHA-512 in lowercase hex (WebCrypto digest; matches PHP `hash('sha512', …)`).
async function sha512Hex(input) {
  const digest = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(String(input)));
  return bytesToHex(new Uint8Array(digest));
}

// Compare two (hex) strings without short-circuiting on the first mismatch, so
// an attacker probing the digest cannot time how much of it matches. Uses a
// running XOR over the full longer length; length difference is folded in.
function constantTimeEqual(a, b) {
  const aStr = String(a);
  const bStr = String(b);
  const len = Math.max(aStr.length, bStr.length);
  let diff = aStr.length ^ bStr.length;
  for (let i = 0; i < len; i += 1) {
    const ca = i < aStr.length ? aStr.charCodeAt(i) : 0;
    const cb = i < bStr.length ? bStr.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

export async function ensureSchema(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS transactions (
       order_id TEXT PRIMARY KEY,
       status TEXT NOT NULL,
       gross_amount TEXT NOT NULL,
       payment_type TEXT,
       updated_at TEXT NOT NULL
     )`
  ).run();
}

function nowIso() {
  return new Date().toISOString();
}

// `transaction_status` is not covered by `signature_key`; only accept values
// consistent with the signed `status_code`. Midtrans's documented notification
// codes: 200 = success (capture/settlement and later refund/chargeback states),
// 201 = pending/authorize, 202 = denied, 203 = expired, 407 = failed. Unknown
// status codes keep the previous pass-through behaviour (provider semantics not
// asserted here).
const ALLOWED_STATUS_BY_CODE = {
  '200': new Set(['capture', 'settlement', 'authorize', 'refund', 'partial_refund', 'chargeback', 'partial_chargeback', 'cancel']),
  '201': new Set(['pending', 'authorize']),
  '202': new Set(['deny', 'cancel']),
  '203': new Set(['expire']),
  '407': new Set(['failure']),
};

// Paid lifecycle ranks for the monotonic upsert guard. Terminal failure states
// (deny/cancel/expire/failure) are handled separately: they never transition
// out of themselves except an identical redelivery.
const paidRankSql = (col) => `CASE ${col}
  WHEN 'capture' THEN 1
  WHEN 'settlement' THEN 2
  WHEN 'partial_refund' THEN 3
  WHEN 'refund' THEN 4
  WHEN 'partial_chargeback' THEN 5
  WHEN 'chargeback' THEN 6
  ELSE 0 END`;

export default async function handle(ctx, env) {
  ctx = normalizePortCtx(ctx);
  try {
    const body = ctx.body || {};
    const { order_id, status_code, gross_amount, transaction_status, payment_type, signature_key } = body;

    if (!order_id || typeof order_id !== 'string') {
      return jsonPort({ error: 'order_id required' }, 400);
    }

    const serverKey = env && env.MIDTRANS_SERVER_KEY;
    if (!serverKey) {
      return missingConfig(['MIDTRANS_SERVER_KEY']);
    }

    // Midtrans signs over the exact field strings as received.
    const expected = await sha512Hex(
      String(order_id) + String(status_code) + String(gross_amount) + String(serverKey)
    );
    if (!signature_key || !constantTimeEqual(expected, signature_key)) {
      return jsonPort({ error: 'invalid signature' }, 400);
    }

    const statusCode = status_code == null ? '' : String(status_code);
    const rawStatus = typeof transaction_status === 'string' && transaction_status !== '' ? transaction_status : null;
    const status = rawStatus ?? statusCode;
    const allowed = ALLOWED_STATUS_BY_CODE[statusCode];
    if (rawStatus && allowed && !allowed.has(rawStatus)) {
      // A valid signature over status_code 201/pending can be replayed with a
      // tampered transaction_status; never persist a state the signed status
      // code contradicts.
      return jsonPort({ error: 'inconsistent transaction_status' }, 400);
    }

    await ensurePortSchema(env, 'midtrans-webhook', ensureSchema);
    await env.DB
      .prepare(
        `INSERT INTO transactions (order_id, status, gross_amount, payment_type, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(order_id) DO UPDATE SET
           status=excluded.status, gross_amount=excluded.gross_amount,
           payment_type=excluded.payment_type, updated_at=excluded.updated_at
         WHERE status = excluded.status
            OR (
              COALESCE(status, '') NOT IN ('deny', 'cancel', 'expire', 'failure')
              AND (
                ${paidRankSql('status')} = 0
                OR ${paidRankSql('excluded.status')} >= ${paidRankSql('status')}
              )
            )`
      )
      .bind(
        order_id,
        status,
        String(gross_amount == null ? '' : gross_amount),
        payment_type == null ? null : String(payment_type),
        nowIso()
      )
      .run();

    // The guarded upsert absorbs duplicate order_id (Midtrans retries), advances
    // a paid state along the paid lifecycle, and ignores a stale out-of-order
    // notification while still ACKing 200 so the provider stops retrying.
    return jsonPort({ ok: true, order_id });

  } catch (err) {
    return jsonPort({ error: String((err && err.message) || err) }, 500);
  }
}
