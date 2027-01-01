// kernel/packages/response-cache.mjs — full-page response cache on D1, the
// edge equivalent of spatie/laravel-responsecache. The Laravel package caches
// the rendered response for a GET request (keyed by the full URI) in the
// configured store and serves it on the next GET, purging entries when the
// underlying data changes. On Workers there is no shared filesystem and no
// APCu; D1 is the durable key/value store we already carry for auth/billing,
// so the cached page lives in one table:
//
//   cache_response (
//     id           INTEGER PRIMARY KEY AUTOINCREMENT,
//     cache_key    TEXT    NOT NULL UNIQUE,
//     status       INTEGER NOT NULL DEFAULT 200,
//     body         TEXT    NOT NULL,
//     headers_json TEXT    NOT NULL,   -- JSON object, lowercase header names
//     expires_at   INTEGER NOT NULL    -- unix seconds; 0 = no expiry
//   )
//
// Split of concerns:
//   - THIS module is pure storage: key derivation, get, put, purge. It never
//     looks at the HTTP method.
//   - ports/packages/response-cache.mjs is the middleware handler: GET reads
//     (hit -> serve, miss -> pass-through to the origin), mutating verbs purge
//     the cached entry for the same path, and its `afterResponse` hook stores a
//     cacheable GET response after the route handler rendered it.
//
// The cache key folds in the query string (like Laravel's `fullUrl`-based key)
// so `/items?page=2` and `/items?page=3` are distinct entries; the mutating
// purge clears every entry for the path regardless of query, which matches the
// package's "forget the page the form posted to" behaviour.
//
// Host isolation: `cacheKey(path, query, host)` prefixes the key with the
// normalised host (`example.com|/items?page=2`) when a host is supplied, so a
// multi-domain app cannot serve domain A's cached page on domain B. Omitting the
// host keeps the legacy path-only key (`/items?page=2`) so existing direct
// callers stay compatible. Purging a path clears both bare and host-prefixed
// variants for that path.
//
// Safety: `put()` refuses responses that carry `set-cookie` or
// `cache-control: private` / `no-store` (case-insensitive) and never stores
// credential headers; `get()` sanitises loaded headers and drops legacy rows
// that still contain an unsafe cookie/cache-control header. Header names are
// normalised to lowercase on write so replay/dedupe is case-insensitive.

// D1 schema, applied lazily by `init()`. Kept in one place so the migration and
// the runtime agree.
export const CACHE_RESPONSE_SCHEMA = `
CREATE TABLE IF NOT EXISTS cache_response (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cache_key TEXT NOT NULL UNIQUE,
  status INTEGER NOT NULL DEFAULT 200,
  body TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);`;

// Response headers never persisted nor replayed: cookies and auth challenges
// are per-request/per-user state, not part of a shared cached page.
const SENSITIVE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'cookie',
  'authorization',
  'proxy-authorization',
  'www-authenticate',
  'proxy-authenticate',
]);

// Hostnames are case-insensitive and a port does not identify a different app
// (the router's host matcher strips it too). Encoding keeps the `|` delimiter
// unambiguous even for an IPv6 host.
function normalizeHost(host) {
  if (host === undefined || host === null) return '';
  let h = String(host).trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end !== -1) h = h.slice(0, end + 1);
  } else {
    const colon = h.indexOf(':');
    if (colon !== -1) h = h.slice(0, colon);
  }
  if (!h) return '';
  return encodeURIComponent(h);
}

// Derive the cache key for a path + query (+ optional host). Query is
// normalised through URLSearchParams so `a=1&b=2` and `b=2&a=1` share an entry.
// An empty/absent query yields the bare path; an absent host keeps the legacy
// path-only key.
export function cacheKey(path, query, host) {
  const p = String(path || '/');
  let qs = '';
  if (typeof query === 'string') {
    qs = query;
  } else if (query && typeof query === 'object') {
    qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, v == null ? '' : String(v)])).toString();
  } else {
    qs = '';
  }
  let base = p;
  if (qs) {
    // Sort so key order in the incoming object doesn't fragment the cache.
    const sp = new URLSearchParams(qs);
    const sorted = new URLSearchParams([...sp.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    base = `${p}?${sorted.toString()}`;
  }
  const h = normalizeHost(host);
  return h ? `${h}|${base}` : base;
}

function headerEntries(headers) {
  if (!headers || typeof headers !== 'object') return [];
  if (typeof headers.entries === 'function') {
    try {
      return [...headers.entries()];
    } catch {
      /* fall through to Object.entries */
    }
  }
  return Object.entries(headers);
}

function headerName(name) {
  return String(name).trim().toLowerCase();
}

function valuePresent(value) {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.some((v) => v !== undefined && v !== null && String(v).length > 0);
  return String(value).length > 0;
}

function hasSetCookie(response) {
  if (!response) return false;
  const sc = response.setCookie;
  if (Array.isArray(sc) && sc.length > 0) return true;
  if (typeof sc === 'string' && sc.trim() !== '') return true;
  for (const [k, v] of headerEntries(response.headers)) {
    const name = headerName(k);
    if ((name === 'set-cookie' || name === 'set-cookie2') && valuePresent(v)) return true;
  }
  return false;
}

function cacheControlForbidsCaching(value) {
  const text = Array.isArray(value) ? value.join(',') : String(value == null ? '' : value);
  for (const part of text.split(',')) {
    const directive = part.trim().toLowerCase();
    if (/^(private|no-store)(?:\s*=|$)/.test(directive)) return true;
  }
  return false;
}

function hasUnsafeCacheControl(headers) {
  for (const [k, v] of headerEntries(headers)) {
    if (headerName(k) === 'cache-control' && cacheControlForbidsCaching(v)) return true;
  }
  return false;
}

function storedHeadersUnsafe(headers) {
  for (const [k, v] of headerEntries(headers)) {
    const name = headerName(k);
    if (name === 'set-cookie' || name === 'set-cookie2') return true;
    if (name === 'cache-control' && cacheControlForbidsCaching(v)) return true;
  }
  return false;
}

// Lowercase header names and drop credential/cookie headers before a response
// is persisted or replayed. Exported so the port can share one rule if needed.
export function sanitizeHeaders(headers) {
  const out = {};
  for (const [k, v] of headerEntries(headers)) {
    const name = headerName(k);
    if (!name || SENSITIVE_HEADERS.has(name)) continue;
    out[name] = v;
  }
  return out;
}

// Whether a response may enter the shared cache at all: 2xx, a string body
// (null/undefined are stored as ''), and no Set-Cookie or private/no-store
// cache directive. Header matching is case-insensitive.
export function isCacheableResponse(response) {
  if (!response) return false;
  const status = Number(response.status == null ? 200 : response.status);
  if (!Number.isInteger(status) || status < 200 || status >= 300) return false;
  if (response.body !== undefined && response.body !== null && typeof response.body !== 'string') return false;
  if (hasSetCookie(response)) return false;
  if (hasUnsafeCacheControl(response.headers)) return false;
  return true;
}

// Ensure the backing table exists and has the `status` column. Idempotent;
// safe to call on every miss. Existing deployments created the table before
// `status` was persisted, so add the column in place (SQLite has no
// `ADD COLUMN IF NOT EXISTS`; tolerating only the duplicate-column error makes
// the migration safe to re-run on every cold isolate).
export async function init(db) {
  if (!db) return false;
  await db.prepare(CACHE_RESPONSE_SCHEMA).run();
  try {
    await db.prepare('ALTER TABLE cache_response ADD COLUMN status INTEGER NOT NULL DEFAULT 200').run();
  } catch (err) {
    const message = String((err && (err.message || err)) || '');
    if (!/duplicate column name/i.test(message) && !/already exists/i.test(message)) throw err;
  }
  return true;
}

// Look up a cached response. Returns `{ status, headers, body }` on a live hit,
// or `null` on a miss / expired entry (an expired row is deleted on read so the
// table self-cleans). A legacy row carrying Set-Cookie or a private/no-store
// directive is also dropped instead of replayed.
export async function get(path, query, db, host) {
  if (!db) return null;
  const key = cacheKey(path, query, host);
  const row = await db
    .prepare('SELECT status, body, headers_json, expires_at FROM cache_response WHERE cache_key = ?')
    .bind(key)
    .first();
  if (!row) return null;
  const expiresAt = Number(row.expires_at || 0);
  if (expiresAt > 0 && expiresAt <= Math.floor(Date.now() / 1000)) {
    await db.prepare('DELETE FROM cache_response WHERE cache_key = ?').bind(key).run();
    return null;
  }
  let rawHeaders = {};
  try {
    rawHeaders = row.headers_json ? JSON.parse(row.headers_json) : {};
  } catch {
    rawHeaders = {};
  }
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) rawHeaders = {};
  if (storedHeadersUnsafe(rawHeaders)) {
    await db.prepare('DELETE FROM cache_response WHERE cache_key = ?').bind(key).run();
    return null;
  }
  const rawStatus = Number(row.status);
  const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : 200;
  return {
    status,
    headers: sanitizeHeaders(rawHeaders),
    body: String(row.body == null ? '' : row.body),
  };
}

// Store a response. `response` is the port return shape `{status, headers,
// body}`; only 2xx responses are worth caching (a 4xx/5xx page is not a hit we
// want to serve later), and the caller can override with `ttlSeconds`.
// `ttlSeconds <= 0` means "no expiry" (stored as expires_at = 0) — direct
// callers keep that default; the auto-wiring port passes a finite TTL.
export async function put(path, query, response, db, ttlSeconds = 0, host) {
  if (!db || !isCacheableResponse(response)) return false;
  const status = Number(response.status == null ? 200 : response.status);
  const key = cacheKey(path, query, host);
  const body = String(response.body == null ? '' : response.body);
  const headers = sanitizeHeaders(response.headers);
  const ttl = Number(ttlSeconds);
  const expiresAt = Number.isFinite(ttl) && ttl > 0 ? Math.floor(Date.now() / 1000) + Math.floor(ttl) : 0;
  // DELETE-then-INSERT is the portable upsert across D1 and the test fake
  // (avoids relying on `ON CONFLICT` support).
  await db.prepare('DELETE FROM cache_response WHERE cache_key = ?').bind(key).run();
  await db
    .prepare(
      'INSERT INTO cache_response (cache_key, status, body, headers_json, expires_at) VALUES (?, ?, ?, ?, ?)'
    )
    .bind(key, status, body, JSON.stringify(headers), expiresAt)
    .run();
  return true;
}

// Purge cached entries. Called with a path, it clears that path for every query
// variant (what a mutating request wants) and for every host variant; called
// with no path it flushes the whole cache. Returns the number of rows removed.
export async function purge(path, db) {
  if (!db) return 0;
  if (path === undefined || path === null || path === '') {
    const res = await db.prepare('DELETE FROM cache_response').run();
    return Number((res && (res.changes ?? (res.meta && res.meta.changes))) || 0);
  }
  // Purge by path PREFIX so every query variant of the page is dropped (Laravel
  // clears "the page the form posted to", not one query string of it). We match
  // on the bare path and on `path?...`; host-prefixed keys (`host|path...`) are
  // compared on the part after the first delimiter. The LIKE arg is escaped for
  // LIKE use so paths containing `%`/`_` behave.
  const base = String(path);
  const escaped = base.replace(/[\\%_]/g, (c) => '\\' + c);
  const res = await db
    .prepare(
      `DELETE FROM cache_response
        WHERE cache_key = ?
           OR cache_key LIKE ? ESCAPE ?
           OR (
             cache_key NOT LIKE '/%'
             AND instr(cache_key, '|') > 0
             AND (
               substr(cache_key, instr(cache_key, '|') + 1) = ?
               OR substr(cache_key, instr(cache_key, '|') + 1) LIKE ? ESCAPE ?
             )
           )`
    )
    .bind(base, escaped + '?%', '\\', base, escaped + '?%', '\\')
    .run();
  return Number((res && (res.changes ?? (res.meta && res.meta.changes))) || 0);
}
