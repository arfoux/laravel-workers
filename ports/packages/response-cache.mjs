// ports/packages/response-cache.mjs — full-page response cache middleware, the
// edge port of spatie/laravel-responsecache.
//
// Parity target: `Spatie\ResponseCache\Commands\Clear` / the package's
// `CacheResponse` + `DispatchCacheClearCommands` middleware pair. In Laravel the
// middleware caches the rendered response for a GET (keyed by the full URI) and
// serves it on the next identical GET; a mutating request to the same path
// triggers a cache clear so stale pages never outlive the change that made them
// stale.
//
// Workers shape of that contract, given the port returns to a router that
// dispatches to the real controller when the port passes:
//   - GET       -> serve the cached page on a hit; return `null` on a miss so
//                  the origin (the compiled controller) renders. The router
//                  then calls `afterResponse(ctx, env, response)` (attached
//                  below) after the handler returns, which stores the rendered
//                  response when it is safe to cache.
//   - POST/PUT/ -> purge the cached entry for this path (every query variant)
//   - PATCH/       and pass through to the origin (`null`). The write goes to
//     DELETE       the database; the next GET re-caches the fresh page.
// Other verbs (HEAD/OPTIONS) are left alone — pass-through.
//
// Safety policy:
//   - Only anonymous requests take part in the cache: a request carrying an
//     `authorization` / `proxy-authorization` / `cookie` header (or an identity
//     written to ctx.user_id / ctx.user) never reads or writes the cache.
//   - A response carrying `set-cookie` (header or `setCookie` array) or
//     `cache-control: private` / `no-store` is never stored, and only 2xx
//     responses with a string body (not a stream/bytes) are stored.
//   - The cache key includes the request host when the ctx exposes one, so
//     two domains sharing the same path do not collide. Hostless unit-test
//     ctxs keep the legacy path+query key for compatibility.
//   - Auto-wiring TTL: `RESPONSE_CACHE_TTL` env variable, in seconds; when
//     unset/invalid/non-positive it defaults to DEFAULT_TTL_SECONDS (300s,
//     five minutes). The kernel storage `put(path, query, response, db,
//     ttlSeconds)` keeps its explicit argument/default unchanged.
//
// Like every port, `ctx` is normalised first: on the real kernel Request the
// accessors are METHODS (`method()`, `pathInfo()`, `getQueryString()`, `host()`),
// while a unit test hands us a plain object. `normalizePortCtx` flattens both
// into the same shape.
import { normalizePortCtx } from '../../kernel/packages/port-ctx.mjs';
import { ensurePortSchema } from '../../kernel/packages/port-schema.mjs';
import {
  get as cacheGet,
  put as cachePut,
  purge as cachePurge,
  init as ensureCacheSchema,
  isCacheableResponse,
} from '../../kernel/packages/response-cache.mjs';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PRIVATE_REQUEST_HEADERS = ['authorization', 'proxy-authorization', 'cookie'];

export const DEFAULT_TTL_SECONDS = 300;

// Read one header case-insensitively from a plain object, a `Headers` object or
// the normaliser's `{ get() }` wrapper.
function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const target = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    try {
      const v = headers.get(name);
      if (v !== undefined && v !== null) return String(v);
    } catch {
      /* fall through to the object scan */
    }
  }
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() !== target) continue;
    const v = headers[k];
    if (v === undefined || v === null) return null;
    return Array.isArray(v) ? v.join(', ') : String(v);
  }
  return null;
}

function requestHeader(ctx, name) {
  const req = ctx && ctx.request;
  if (!req) return null;
  if (typeof req.header === 'function') {
    try {
      const v = req.header(name);
      if (v !== undefined && v !== null) return String(v);
    } catch {
      /* fall through */
    }
  }
  if (typeof req.headersAll === 'function') {
    try {
      const v = headerValue(req.headersAll(), name);
      if (v !== null) return v;
    } catch {
      /* fall through */
    }
  }
  return headerValue(req.headers, name);
}

function responseHeader(headers, name) {
  return headerValue(headers, name);
}

// The host of the request as the ctx actually exposes it. The kernel Request
// has `host()`; plain dispatch ctxs carry `host` as a string; a fetch Request
// carries it in headers/url. A unit-test ctx with none of these stays hostless
// (legacy path+query key) instead of picking up the normaliser's placeholder.
function rawRequestHost(ctx) {
  const req = ctx && ctx.request;
  if (!req) return null;
  try {
    if (typeof req.host === 'function') {
      const h = req.host();
      if (h !== undefined && h !== null && String(h).trim() !== '') return String(h);
    }
  } catch {
    /* fall through */
  }
  if (typeof req.host === 'string' && req.host.trim() !== '') return req.host;
  if (typeof req.hostname === 'string' && req.hostname.trim() !== '') return req.hostname;
  if (typeof req.headersAll === 'function') {
    try {
      const h = headerValue(req.headersAll(), 'host');
      if (h && h.trim() !== '') return h;
    } catch {
      /* fall through */
    }
  }
  const fromHeaders = headerValue(req.headers, 'host');
  if (fromHeaders && fromHeaders.trim() !== '') return fromHeaders;
  if (typeof req.url === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(req.url)) {
    try {
      return new URL(req.url).host;
    } catch {
      return null;
    }
  }
  if (ctx && typeof ctx.host === 'string' && ctx.host.trim() !== '') return ctx.host;
  if (ctx && typeof ctx.hostname === 'string' && ctx.hostname.trim() !== '') return ctx.hostname;
  return null;
}

function requestIsCacheable(ctx) {
  if (!ctx) return true;
  for (const name of PRIVATE_REQUEST_HEADERS) {
    const v = requestHeader(ctx, name);
    if (v !== null && String(v).trim() !== '') return false;
  }
  if (ctx.user_id !== undefined && ctx.user_id !== null && ctx.user_id !== '') return false;
  if (ctx.user && typeof ctx.user !== 'function') return false;
  return true;
}

// Auto-wiring TTL: `RESPONSE_CACHE_TTL` seconds; a non-positive or invalid value
// falls back to the conservative 300-second default instead of "never expires".
export function resolveTtlSeconds(env) {
  const raw = env && env.RESPONSE_CACHE_TTL;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_TTL_SECONDS;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_TTL_SECONDS;
  return Math.max(1, Math.floor(seconds));
}

export default async function handle(ctx, env) {
  const raw = ctx || {};
  const host = rawRequestHost(raw);
  ctx = normalizePortCtx(ctx);
  const method = String(ctx.method || 'GET').toUpperCase();
  const db = ctx.db || (env && env.DB) || null;
  // No D1 binding -> the cache is inert; pass through either way so the origin
  // always sees the request. This keeps the port safe to wire unconditionally.
  if (!db) return null;

  // Provision lazily before the first read/purge: without this a cold D1 had no
  // `cache_response` table and the port threw `no such table`. Wrap the db in a
  // binding object because `ensureCacheSchema(db)` takes the binding itself,
  // while `ensurePortSchema(env, key, fn)` calls `fn(env)` keyed by `env.DB`.
  await ensurePortSchema({ DB: db }, 'response-cache', () => ensureCacheSchema(db));

  const path = String(ctx.request.path || '/');

  if (method === 'GET') {
    // Credentialed/session requests never read the shared cache (a public
    // entry must not bypass per-user rendering).
    if (!requestIsCacheable(raw)) return null;
    const hit = await cacheGet(path, ctx.request.getQueryString(), db, host);
    // Miss (or expired): hand the request to the origin. `afterResponse`
    // stores the rendered response once the router has it.
    if (!hit) return null;
    return {
      status: hit.status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        ...(hit.headers && typeof hit.headers === 'object' ? hit.headers : {}),
        'x-response-cache': 'HIT',
      },
      body: hit.body,
    };
  }

  if (MUTATING.has(method)) {
    // Invalidate every cached variant of this path, then pass through so the
    // origin performs the write. `null` = "not served from cache".
    await cachePurge(path, db);
    return null;
  }

  return null;
}

// Router post-response hook (`kernel/router.mjs runRoute`): runs after the
// route handler rendered a response and stores it when it is safe for the
// shared page cache. Returns true when a row was stored.
export async function afterResponse(ctx, env, response) {
  if (!ctx || !response) return false;
  const raw = ctx;
  if (!requestIsCacheable(raw)) return false;
  if (typeof response.body !== 'string') return false;
  if (!isCacheableResponse(response)) return false;
  if (String(responseHeader(response.headers, 'x-response-cache') || '').toUpperCase() === 'HIT') return false;

  const norm = normalizePortCtx(raw);
  const method = String(norm.method || 'GET').toUpperCase();
  if (method !== 'GET') return false;

  const db = norm.db || (env && env.DB) || null;
  if (!db) return false;

  await ensurePortSchema({ DB: db }, 'response-cache', () => ensureCacheSchema(db));
  const path = String(norm.request.path || '/');
  const query = norm.request.getQueryString();
  const host = rawRequestHost(raw);
  const ttlSeconds = resolveTtlSeconds(env);
  return cachePut(path, query, response, db, ttlSeconds, host);
}

// The router invokes `port.afterResponse` after the handler returns; the
// default export carries the hook so the build's `import port from ...`
// handler map keeps it.
handle.afterResponse = afterResponse;
