import { normalizePortCtx, jsonResponse } from '../../kernel/packages/port-ctx.mjs';
import { ensurePortSchema } from '../../kernel/packages/port-schema.mjs';

// Port of spatie/laravel-settings v3.10.1 — grouped settings persisted to a
// table. In Laravel each `Settings` subclass maps to a row (`settings` table,
// `group` column); `get()->group->key` / `save()` go through `spatie`'s
// repository. Here a `{group, key, json}` row replaces that: JSON payload per
// group/key, `lw_settings` in D1.
//
// D1 schema (this cluster owns the table):
//   CREATE TABLE IF NOT EXISTS lw_settings (
//     id    INTEGER PRIMARY KEY AUTOINCREMENT,
//     group TEXT NOT NULL,
//     key   TEXT NOT NULL,
//     json  TEXT NOT NULL,           -- arbitrary JSON value for that key
//     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
//     UNIQUE (group, key)
//   );
//   NOTE: `group` is a SQL keyword in some engines — fine in D1/SQLite as an
//   identifier, but quoted here to be explicit.
//   Call ensureSchema(env) from wrangler init/migration (or lazily here).

export function ensureSchema(env) {
  return env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS lw_settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      "group" TEXT NOT NULL,
      key TEXT NOT NULL,
      json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE ("group", key)
    )`
  ).run();
}

// GET /settings/{group} — return every key in the group as `{ key: parsedJson }`
// (Laravel's `Settings::group()->toArray()`-equivalent). Missing group -> `{}`.
export default async function handle(ctx, env) {
  ctx = normalizePortCtx(ctx);
  const method = (ctx.request && ctx.request.method) || ctx.method || 'GET';
  const group = String(ctx.params && ctx.params.group);

  try {
    await ensurePortSchema(env, 'spatie-settings', ensureSchema);

    if (method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT key, json FROM lw_settings WHERE "group" = ?1 ORDER BY key'
      ).bind(group).all();
      const settings = {};
      for (const r of (rows.results || [])) {
        settings[r.key] = JSON.parse(r.json);
      }
      return jsonResponse(200, { group, settings });
    }

    if (method === 'PUT') {
      const payload = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
      // Upsert each key (mirrors Settings::save(), which diffs+writes changed
      // keys). A D1 UNIQUE(group,key) constraint backs the upsert.
      const keys = Object.keys(payload);
      for (const key of keys) {
        await env.DB.prepare(
          `INSERT INTO lw_settings ("group", key, json) VALUES (?1, ?2, ?3)
           ON CONFLICT("group", key) DO UPDATE SET json = excluded.json,
             updated_at = datetime('now')`
        ).bind(group, key, JSON.stringify(payload[key])).run();
      }
      return jsonResponse(200, { group, updated: keys }, { noStore: false });
    }

    return jsonResponse(405, { error: 'method not allowed' }, { noStore: false });
  } catch (err) {
    return jsonResponse(500, { error: String((err && err.message) || err) }, { noStore: false });
  }
}
