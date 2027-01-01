// Port of laravel/sanctum v4.3.3 — personal-access-token endpoints at the edge.
//
// Route seam: registry.json → "ports": {
//   "/sanctum/token": "sanctum-token",
//   "/sanctum/tokens": "sanctum-list",
//   "/sanctum/verify": "sanctum-verify",
//   "/sanctum/tokens/:id": "sanctum-revoke",
// }
//
// What runs at the edge (1:1 with Sanctum 4.x):
//   • plaintext token shape  = `${id}|${random40}`  (Str::random alphabet)
//   • stored value           = sha256(plaintext), hex lowercase — never the plaintext
//   • Bearer verify          = sha256 + constant-time compare (kernel/packages/token.mjs)
//   • abilities              = JSON column, checked / returned verbatim
//   • last_used_at           = touched on every successful verify
//   • expires_at             = an expired token verifies as 401
//   • tokenable_type         = resolve/list/revoke are scoped to App\Models\User
//
// Substitution (disclosed): Sanctum's PHP `PersonalAccessToken` model + the
// `HasApiTokens` trait are vendor code the compiled rung cannot load (LW002), so
// the D1 `personal_access_tokens` table IS the token store and this module is the
// controller. Guard resolution (`auth()->guard('sanctum')`) is out of scope —
// the routes here ARE the guard's token endpoints, not a drop-in middleware.
//
// Password check: Laravel emits `$2y$` bcrypt; `bcryptjs` (already a repo dep,
// used by kernel/auth.mjs) verifies `$2a$`/`$2y$` identically — same algorithm.
//
// Free tier: ≤1 D1 read/verify, ≤1 read + 1 write per token create, CPU negligible.
// D1 100k rows/day is the binding limit for a token-issuing endpoint.

import {
  bearerToken,
  createPersonalAccessToken,
  verifyPersonalAccessToken,
  ensurePersonalAccessTokens,
} from '../../kernel/packages/token.mjs';
import { timingSafeEqual } from '../../kernel/packages/webhook.mjs';
import bcrypt from 'bcryptjs';
import { normalizePortCtx, jsonResponse as json, unauthorized } from '../../kernel/packages/port-ctx.mjs';
import { ensurePortSchema } from '../../kernel/packages/port-schema.mjs';
import { ensureUsersTable } from '../../kernel/packages/users.mjs';
import { dateToSqlite } from '../../kernel/db.mjs';

// ---------------------------------------------------------------------------
// Schema (mirrors Sanctum's migration verbatim; users = Laravel's default)
// ---------------------------------------------------------------------------
export async function ensureSchema(env) {
  // The token table's statement lives once, in kernel/packages/token.mjs: this
  // port and `laravel-socialite-callback` share the table, and `CREATE TABLE IF
  // NOT EXISTS` means the first provisioner decides its columns for both.
  await ensurePersonalAccessTokens(env);
  await ensureUsersTable(env);
}

const now = () => dateToSqlite(new Date());
const TOKENABLE_TYPE = 'App\\Models\\User';

// `/sanctum/tokens/{id}` — the route parameter normally arrives as
// `ctx.params.id`; a path-only caller (no route table) still gets the id.
function tokenIdFromPath(path) {
  const m = /\/sanctum\/tokens\/([^/]+)\/?$/.exec(String(path || '').split('?')[0]);
  return m ? m[1] : undefined;
}

function isExpired(row) {
  if (!row || !row.expires_at) return false;
  return new Date(row.expires_at).getTime() < Date.now();
}


// Resolve the caller: an existing Bearer token (re-auth) OR email+password.
// Returns `{ user }` on success, `{ error }` (a Response) on failure.
async function resolveUser(ctx, env) {
  const plain = bearerToken(ctx.request.headers.get('authorization'));
  if (plain) {
    const id = Number.parseInt(plain.split('|')[0], 10);
    if (!Number.isFinite(id)) return { error: unauthorized() };
    const row = await env.DB.prepare(
      'SELECT t.token AS token_hash, t.tokenable_id AS uid, t.tokenable_type AS tokenable_type, t.expires_at AS expires_at FROM personal_access_tokens t WHERE t.id = ?'
    ).bind(id).first();
    if (
      row &&
      (await verifyPersonalAccessToken(plain, row.token_hash)) &&
      row.tokenable_type === TOKENABLE_TYPE &&
      !isExpired(row)
    ) {
      const user = await env.DB.prepare('SELECT id, name, email FROM users WHERE id = ?').bind(row.uid).first();
      if (user) return { user };
    }
    return { error: unauthorized() };
  }
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  const { email, password } = body;
  if (typeof email !== 'string' || typeof password !== 'string') {
    return { error: json(422, { message: 'The email and password fields are required.' }) };
  }
  const user = await env.DB.prepare('SELECT id, name, email, password FROM users WHERE email = ?').bind(email).first();
  if (!user || !(await bcrypt.compare(password, user.password))) {
    return { error: json(422, { message: 'These credentials do not match our records.' }) };
  }
  return { user };
}

async function touch(env, id) {
  await env.DB.prepare('UPDATE personal_access_tokens SET last_used_at = ? WHERE id = ?').bind(now(), id).run();
}

// POST /sanctum/token — issue a PAT. Auth via Bearer (already-authed user) or
// email+password body. Optional `abilities: string[]` in the body.
export async function handleCreate(ctx, env) {
  try {
    await ensurePortSchema(env, 'sanctum', ensureSchema);
    const { user, error } = await resolveUser(ctx, env);
    if (error) return error;

    const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const name = typeof body.name === 'string' && body.name !== '' ? body.name : 'default';
    const abilities = Array.isArray(body.abilities) ? body.abilities.map(String) : [];

    // Reserve the autoincrement id first so the plaintext embeds it (Sanctum parity).
    const reserved = await env.DB.prepare(
      'INSERT INTO personal_access_tokens (tokenable_type, tokenable_id, name, token, abilities, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(TOKENABLE_TYPE, user.id, name, `__reserved__${Date.now()}-${Math.random()}`, JSON.stringify(abilities), now(), now()).run();
    const tokenId = reserved.last_row_id ?? reserved.meta?.last_row_id;

    const { plain, row } = await createPersonalAccessToken(user.id, name, abilities, { id: tokenId });
    await env.DB.prepare(
      'UPDATE personal_access_tokens SET token = ?, abilities = ?, updated_at = ? WHERE id = ?'
    ).bind(row.token, row.abilities, now(), tokenId).run();

    // Shape mirrors Sanctum's `NewAccessToken` (JsonResource): id + plainText token.
    return json(201, { token: plain, id: tokenId, name, abilities });
  } catch (err) {
    return json(500, { error: String((err && err.message) || err) });
  }
}

// GET /sanctum/verify — middleware-ish: is this Bearer token valid, and what can it do?
export async function handleVerify(ctx, env) {
  try {
    await ensurePortSchema(env, 'sanctum', ensureSchema);
    const plain = bearerToken(ctx.request.headers.get('authorization'));
    if (!plain) return unauthorized();
    const id = Number.parseInt(plain.split('|')[0], 10);
    if (!Number.isFinite(id)) return unauthorized();

    const row = await env.DB.prepare('SELECT * FROM personal_access_tokens WHERE id = ?').bind(id).first();
    if (!row || row.tokenable_type !== TOKENABLE_TYPE) return unauthorized();

    const abilities = row.abilities ? JSON.parse(row.abilities) : [];
    if (isExpired(row)) {
      return json(401, { message: 'Token expired.' });
    }
    if (!(await verifyPersonalAccessToken(plain, row.token))) {
      return unauthorized();
    }
    await touch(env, row.id);
    return json(200, {
      valid: true,
      token_id: row.id,
      token_name: row.name,
      abilities,
      tokenable_type: row.tokenable_type,
      tokenable_id: row.tokenable_id,
    });
  } catch (err) {
    return json(500, { error: String((err && err.message) || err) });
  }
}

// GET /sanctum/tokens — list the caller's tokens (id + name + meta, never the hash).
export async function handleList(ctx, env) {
  try {
    await ensurePortSchema(env, 'sanctum', ensureSchema);
    const { user, error } = await resolveUser(ctx, env);
    if (error) return error;
    const rows = await env.DB.prepare(
      'SELECT id, name, abilities, last_used_at, expires_at, created_at FROM personal_access_tokens WHERE tokenable_id = ? AND tokenable_type = ? ORDER BY id DESC'
    ).bind(user.id, TOKENABLE_TYPE).all();
    return json(200, {
      tokens: (rows.results || []).map((r) => ({
        id: r.id,
        name: r.name,
        abilities: r.abilities ? JSON.parse(r.abilities) : [],
        last_used_at: r.last_used_at,
        expires_at: r.expires_at,
        created_at: r.created_at,
      })),
    });
  } catch (err) {
    return json(500, { error: String((err && err.message) || err) });
  }
}

// DELETE /sanctum/tokens/:id — revoke one token owned by the caller.
export async function handleRevoke(ctx, env) {
  try {
    await ensurePortSchema(env, 'sanctum', ensureSchema);
    const { user, error } = await resolveUser(ctx, env);
    if (error) return error;
    const rawId =
      ctx.params?.id !== undefined && ctx.params?.id !== null && ctx.params?.id !== ''
        ? ctx.params.id
        : tokenIdFromPath(ctx.request?.path || ctx.request?.url);
    const id = Number.parseInt(rawId, 10);
    if (!Number.isFinite(id)) return json(400, { message: 'Invalid token id.' });
    const res = await env.DB.prepare('DELETE FROM personal_access_tokens WHERE id = ? AND tokenable_id = ? AND tokenable_type = ?')
      .bind(id, user.id, TOKENABLE_TYPE).run();
    const n = res.meta?.changes ?? res.changes ?? 0;
    if (n === 0) return json(404, { message: 'Token not found.' });
    return json(200, { revoked: id });
  } catch (err) {
    return json(500, { error: String((err && err.message) || err) });
  }
}

// DELETE /sanctum/tokens — revoke every token owned by the caller.
export async function handleRevokeAll(ctx, env) {
  try {
    await ensurePortSchema(env, 'sanctum', ensureSchema);
    const { user, error } = await resolveUser(ctx, env);
    if (error) return error;
    await env.DB.prepare('DELETE FROM personal_access_tokens WHERE tokenable_id = ? AND tokenable_type = ?').bind(user.id, TOKENABLE_TYPE).run();
    return json(200, { revoked: 'all' });
  } catch (err) {
    return json(500, { error: String((err && err.message) || err) });
  }
}

// Default dispatch — one port file, several Sanctum endpoints. `ctx.params.method`
// (or the path suffix) selects; falls back to create on POST /sanctum/token.
export default async function handle(ctx, env) {
  ctx = normalizePortCtx(ctx);
  const path = ctx.request.path || ctx.request.url || '';
  const params = ctx.params || {};
  const explicitId =
    params.id !== undefined && params.id !== null && params.id !== '' ? params.id : undefined;
  const id = explicitId ?? tokenIdFromPath(path);
  const seg =
    params.method ||
    (path.includes('/sanctum/verify')
      ? 'verify'
      : path.includes('/sanctum/tokens')
        ? 'list'
        : '');
  const method = (ctx.request.method || 'POST').toUpperCase();
  if (seg === 'verify') return handleVerify(ctx, env);
  if (seg === 'revoke') return handleRevokeAll(ctx, env);
  // The id segment must win before the collection path: `/sanctum/tokens/123`
  // also includes `/sanctum/tokens`.
  if (id !== undefined && id !== null && id !== '') {
    return method === 'DELETE' ? handleRevoke(ctx, env) : handleList(ctx, env);
  }
  if (path.includes('/sanctum/tokens') || seg === 'list') {
    return method === 'DELETE' ? handleRevokeAll(ctx, env) : handleList(ctx, env);
  }
  if (method === 'GET') return handleList(ctx, env);
  return handleCreate(ctx, env);
}

// Attach route helpers to the default handler so a caller (and tests) reach the
// named endpoints through one module: `handler(ctx, env)` dispatches, while
// `handler.ensureSchema(env)` / `handler.handleCreate(...)` stay reachable.
handle.ensureSchema = ensureSchema;
handle.handleCreate = handleCreate;
handle.handleVerify = handleVerify;
handle.handleList = handleList;
handle.handleRevoke = handleRevoke;
handle.handleRevokeAll = handleRevokeAll;
