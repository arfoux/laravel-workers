// kernel/packages/port-schema.mjs — run a port's `ensureSchema(env)` once per
// D1 binding.
//
// Ports provision their tables lazily on the first request that needs them, so
// a cold D1 (no pre-applied migration) still answers instead of failing with
// `no such table`. Running the idempotent DDL on EVERY request is the obvious
// way to do that, but it is a D1 write per request and burns the free-tier
// budget. This cache keeps one Promise per (binding, key) in a WeakMap:
// concurrent first calls share the in-flight attempt, later calls skip DDL,
// and a failed attempt is evicted so a transient D1 error retries next request.
// Keying by the binding means a different database initialises independently,
// and an unreferenced binding is not retained by the cache.

const ready = new WeakMap();

// Run inside an async wrapper so a synchronous throw rejects the shared
// promise (like an async ensureSchema already does) instead of escaping before
// the cache entry exists.
const start = (ensureFn, env) => (async () => ensureFn(env))();

export function ensurePortSchema(env, key, ensureFn) {
  const db = env?.DB;
  // No binding to key the cache on: defer to ensureFn, which decides whether a
  // missing DB is a no-op (webpush-notification) or an error (echo).
  if (!db) return start(ensureFn, env);

  let byKey = ready.get(db);
  if (!byKey) {
    byKey = new Map();
    ready.set(db, byKey);
  }
  let pending = byKey.get(key);
  if (!pending) {
    const attempt = start(ensureFn, env);
    byKey.set(key, attempt);
    pending = attempt;
    // A failed attempt must not poison the cache: evict it so the next request
    // retries (and never evict a newer attempt for the same key).
    attempt.catch(() => {
      if (byKey.get(key) === attempt) byKey.delete(key);
    });
  }
  return pending;
}
