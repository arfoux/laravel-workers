import { normalizePortCtx, guardUserId, unauthorized } from '../../kernel/packages/port-ctx.mjs';
import { ensurePortSchema } from '../../kernel/packages/port-schema.mjs';
import { missingConfig } from '../../kernel/packages/port-errors.mjs';
import { resolveFetch, mapProviderResponse, jsonPort } from '../../kernel/packages/notify-http.mjs';
import { hmacSha256Base64 as signPayload } from '../../kernel/hmac.mjs';

// Exported for app code: the helper signs a raw body with the shared webhook
// secret, matching the provider-side HMAC-SHA256/base64 check.
export { signPayload };

// ports/packages/webhook-server.mjs — port of spatie/laravel-webhook-server
// (the CLIENT side: signing + sending a webhook to a third-party endpoint).
//
// Parity target: the package's `WebhookCall` job signs the payload with
// `hash_hmac('sha256', payload, secret)` and sends it with a signature header;
// the receiving side (`VerifySignature` middleware) recomputes it. The package
// also stamps a timestamp header so receivers can reject stale calls.
// This port reproduces that outbound call on the edge:
//   signature = base64( HMAC-SHA256( secret, rawJsonBody ) )
//   headers   = { webhook-signature, webhook-timestamp, content-type }
//
// Edge notes:
//   - Laravel's default HTTP transport is a blocking Guzzle request; here it is
//     a Workers `fetch` subrequest (the only way out from the edge).
//   - Each call is recorded in a D1 `webhook_server_calls` table (url, payload,
//     signature, response status/body, error) so the package's "latest calls"
//     debugging surface stays available. Distinct from the client port's table.
//   - Caller-supplied headers are lowercased and the signed headers
//     (`content-type`, `webhook-signature`, `webhook-timestamp`) are reserved so
//     a caller can neither override nor duplicate them with mixed-case names.
//   - `redirect: 'manual'` — a 3xx from the target is returned/logged as the
//     target response instead of being followed (a redirect could otherwise
//     bounce the signed subrequest to a non-https/internal host past the URL
//     scheme check).
//
// Route wiring: no default route — this module is a helper for app code
// (import `signPayload()` / `handle` directly). Exposing an anonymous route
// would be both an arbitrary-https egress and a signing oracle over
// WEBHOOK_SERVER_SECRET, so it is never mounted by the example registry.
//
// Handler contract (called by app code, or mounted only with an auth guard):
//   body { url, payload?, headers?, tags? }
//   → 201 { ok, call: { id, url, signature, response_status, response_body, ... } }
//   → 422 when `url` is missing/invalid (no subrequest spent)
//   → 500 when WEBHOOK_SERVER_SECRET is unset or the call throws

export async function ensureSchema(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS webhook_server_calls (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       uuid TEXT,
       url TEXT NOT NULL,
       payload TEXT,
       signature TEXT,
       headers TEXT,
       tags TEXT,
       response_status INTEGER,
       response_body TEXT,
       error TEXT,
       created_at TEXT NOT NULL
     )`
  ).run();
}

function nowIso() {
  return new Date().toISOString();
}

// The three headers that make up the signed wire contract. Reserved case-
// insensitively: a caller may add other headers, never replace these.
const RESERVED_HEADERS = new Set(['content-type', 'webhook-signature', 'webhook-timestamp']);

// Normalise caller headers to lowercase (so `Webhook-Signature` and
// `webhook-signature` cannot coexist as duplicates) and drop the reserved ones
// before the canonical signed headers are written last.
function buildHeaders(extra, signed) {
  const headers = {};
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [rawName, rawValue] of Object.entries(extra)) {
      if (rawValue == null) continue;
      const name = String(rawName).trim().toLowerCase();
      if (!name || RESERVED_HEADERS.has(name)) continue;
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
      headers[name] = String(rawValue);
    }
  }
  return Object.assign(headers, signed);
}

export default async function handle(ctx, env) {
  ctx = normalizePortCtx(ctx);
  try {
    // The route IS the seam: Laravel's WebhookClient/Server send from app code
    // (`WebhookCall::dispatch()` in a job) using the app's signing secret. Exposed
    // anonymously, this URL is both an arbitrary-URL egress (SSRF-ish: any https
    // host) and a signing oracle over a secret the caller cannot read. App code
    // calls `signPayload()`/the module directly; the HTTP route needs a caller.
    if ((await guardUserId(ctx)) == null) return unauthorized();
    const body = ctx.body || {};
    const url = body.url;

    if (!url || typeof url !== 'string' || !/^https:\/\//i.test(url)) {
      return jsonPort({ error: 'body.url (https) required' }, 422);
    }

    const secret = env && env.WEBHOOK_SERVER_SECRET;
    if (!secret) {
      return missingConfig(['WEBHOOK_SERVER_SECRET']);
    }

    // Canonical JSON body — signed and sent verbatim so a receiver's
    // HMAC over the raw body matches byte-for-byte.
    const payload = body.payload == null ? {} : body.payload;
    const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);

    const signature = await signPayload(secret, rawBody);
    const timestamp = String(Math.floor(Date.now() / 1000));

    const extraHeaders = body.headers && typeof body.headers === 'object' ? body.headers : {};
    const requestInit = {
      method: 'POST',
      headers: buildHeaders(extraHeaders, {
        'content-type': 'application/json',
        'webhook-signature': signature,
        'webhook-timestamp': timestamp,
      }),
      body: rawBody,
      // Never follow a redirect: the https-only check below must apply to the
      // final request target, not just the caller-provided URL.
      redirect: 'manual',
    };

    const fetchImpl = resolveFetch(env);
    let resp;
    let error = null;
    try {
      resp = await fetchImpl(url, requestInit);
    } catch (err) {
      error = String((err && err.message) || err);
    }

    const mapped = resp ? await mapProviderResponse(resp) : { status: 0, headers: {}, body: '' };

    // Record the call (best-effort: a logging failure must not mask the result).
    let callId = null;
    try {
      await ensurePortSchema(env, 'webhook-server', ensureSchema);
      const uuid = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
      const tags = body.tags == null ? null : typeof body.tags === 'string' ? body.tags : JSON.stringify(body.tags);
      const res = await env.DB
        .prepare(
          `INSERT INTO webhook_server_calls
             (uuid, url, payload, signature, headers, tags, response_status, response_body, error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          uuid,
          url,
          rawBody,
          signature,
          JSON.stringify(requestInit.headers),
          tags,
          mapped.status,
          mapped.body,
          error,
          nowIso()
        )
        .run();
      callId = res.last_row_id ?? res.meta?.last_row_id ?? null;
    } catch {
      /* logging is best-effort */
    }

    if (error) {
      return jsonPort(
        { ok: false, error, call: { id: callId, url, signature, response_status: 0 } },
        502
      );
    }

    return jsonPort(
      {
        ok: mapped.status >= 200 && mapped.status < 300,
        call: {
          id: callId,
          url,
          signature,
          response_status: mapped.status,
          response_body: mapped.body,
        },
      },
      mapped.status >= 200 && mapped.status < 300 ? 201 : 200
    );
  } catch (err) {
    return jsonPort({ error: String((err && err.message) || err) }, 500);
  }
}
