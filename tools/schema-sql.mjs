// tools/schema-sql.mjs - the SQL text of `dist/schema.sql`, from the snapshot.
//
// `tools/schema-compile.php` dumps `dist/schema.json` (every table with its own
// CREATE statement, its columns, its indexes and its foreign keys); the build
// renders the D1 schema from that snapshot and `npx laravel-workers deploy`
// applies the result to D1 (`wrangler d1 execute DB --file=dist/schema.sql`).
//
// Laravel's schema builder writes `->unique()` / `->index()` as SEPARATE
// `CREATE [UNIQUE] INDEX` statements, not as constraints inside the table DDL,
// so a render that reads only `table.sql` applied a database whose unique
// indexes were silently MISSING (#738): `users.email` lost its UNIQUE on every
// deployed D1, and nothing said so - the dump, the READINESS footer and the
// deploy all counted tables only.
//
// Each index entry now carries its own `sql` (added to schema-compile.php). An
// auto-index - the one a UNIQUE or PRIMARY KEY declared INSIDE the table DDL
// creates - has no SQL of its own (`sqlite_master.sql` is NULL for it) and is
// deliberately left out: the table statement already recreates it, and emitting
// it again would abort the apply with `index ... already exists`.
//
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { stripPhpCommentsAndStrings } from './readiness.mjs';

// Tables come first, indexes after: `d1 execute` runs the file statement by
// statement, and an index on a table that does not exist yet is a hard error.

// ---- the migrations a SNAPSHOT cannot replay (#737) ----
// `dist/schema.sql` is a plain `CREATE TABLE` snapshot: it is right for an EMPTY
// database and it cannot add a column to one that already has the table. A
// migration that mutates an existing table therefore has no path to an EXISTING
// deployed D1 through this tool - `deploy` skips the schema when the D1 already
// has tables, and `--schema=apply` re-runs the CREATEs, which fails on the first
// table that exists (tools/deploy.mjs says exactly that in its help). The build
// names the files so the operator hears it before the D1 is touched. A FRESH
// database needs nothing extra: the snapshot already carries the final shape.
//
// The snapshot itself cannot answer this - SQLite stores only the resulting
// DDL, so a later ALTER is indistinguishable from the original CREATE. The
// migration FILES are the only place the mutation is visible.
//
// Cover every spelling a migration can use to reach that mutation:
//   - Schema::table/drop/dropIfExists/rename and the other builder drops,
//     including the conditional `whenTable...` helpers;
//   - the same builder through `Schema::connection(...)`, `getConnection()`,
//     `getSchemaBuilder()`, `DB::getSchemaBuilder()`, or a variable holding
//     any of those;
//   - raw SQL through `DB::statement()` / `DB::unprepared()` (directly, via a
//     connection, or through PDO's `exec()`), with or without a facade alias.
// `Schema::create()` stays out on purpose: a fresh D1 gets the final CREATE
// from the snapshot, and an existing D1 skips the schema without losing shape.
const MUTATING_SCHEMA_METHODS = new Set([
  'table',
  'drop',
  'dropifexists',
  'dropcolumn',
  'dropcolumns',
  'rename',
  'renamecolumn',
  'dropalltables',
  'dropallviews',
  'dropalltypes',
  'whentablehascolumn',
  'whentabledoesnthavecolumn',
  'whentablehasindex',
  'whentabledoesnthaveindex',
]);
const RAW_SQL_METHODS = new Set(['statement', 'unprepared']);
const PDO_GETTERS = new Set([
  'getpdo',
  'getreadpdo',
  'getrawpdo',
  'getrawreadpdo',
  'getdirectpdo',
  'getrawdirectpdo',
]);
const PDO_EXEC_METHODS = new Set(['exec']);

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Facade names (base name + `use ... as <alias>` aliases) for `Schema`/`DB`. */
function facadeAliases(code, facade) {
  const aliases = new Set([facade]);
  const useRe = /(?:^|\n)[ \t]*use\s+([^;]+);/g;
  for (const m of code.matchAll(useRe)) {
    const clause = m[1].trim();
    if (!/Illuminate\\Support\\Facades(?:\\|\s*\{)/i.test(clause)) continue;
    let parts;
    const brace = clause.indexOf('{');
    if (brace !== -1) {
      const close = clause.indexOf('}', brace);
      if (close === -1) continue;
      const prefix = clause.slice(0, brace).replace(/\s+/g, '').replace(/\\+$/, '');
      parts = clause
        .slice(brace + 1, close)
        .split(',')
        .map((s) => `${prefix}\\${s.trim().replace(/\s+/g, ' ')}`);
    } else {
      parts = clause.split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    }
    for (const part of parts) {
      const name = part.replace(/^\\/, '');
      const hit = new RegExp(
        `^Illuminate\\\\Support\\\\Facades\\\\${facade}(?:\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*))?$`,
        'i',
      ).exec(name);
      if (hit && hit[1]) aliases.add(hit[1]);
    }
  }
  return [...aliases];
}

/** Positions of `Schema::` / `DB::` (aliases and fully-qualified names included). */
function facadeRoots(code, facade) {
  const names = facadeAliases(code, facade)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
  const fqn = String.raw`\\?Illuminate\\Support\\Facades\\${facade}`;
  const re = new RegExp(`(?<![A-Za-z0-9_$])(?:${fqn}|${names})\\s*::`, 'gi');
  const out = [];
  for (const m of code.matchAll(re)) out.push({ index: m.index, end: m.index + m[0].length });
  return out;
}

function skipWs(code, i) {
  while (i < code.length && /\s/.test(code[i])) i++;
  return i;
}

/** Index just past the `)` matching the `(` at `i`. Strings are already blanked. */
function skipParens(code, i) {
  let depth = 0;
  for (; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return code.length;
}

/**
 * The next chain state after calling `method`, or `{ mutates: true }` when the
 * call itself changes an existing table. States:
 * `facade-schema` / `facade-db` (just after `::`), `builder` (Schema builder),
 * `connection` (DB connection), `pdo`, `manager` (DB manager).
 */
function stepMethod(state, method) {
  if (state === 'facade-schema') {
    if (MUTATING_SCHEMA_METHODS.has(method)) return { mutates: true };
    if (RAW_SQL_METHODS.has(method)) return { mutates: true };
    if (method === 'connection' || method === 'getfacaderoot') return { state: 'builder' };
    if (method === 'getconnection') return { state: 'connection' };
    return {};
  }
  if (state === 'facade-db') {
    if (RAW_SQL_METHODS.has(method)) return { mutates: true };
    if (method === 'connection') return { state: 'connection' };
    if (method === 'getschemabuilder') return { state: 'builder' };
    if (PDO_GETTERS.has(method)) return { state: 'pdo' };
    if (method === 'getfacaderoot') return { state: 'manager' };
    // DB::table() is the query builder, not Schema::table().
    return {};
  }
  if (state === 'builder') {
    if (MUTATING_SCHEMA_METHODS.has(method)) return { mutates: true };
    if (method === 'getconnection') return { state: 'connection' };
    if (method === 'getfacaderoot') return { state: 'builder' };
    return {};
  }
  if (state === 'connection') {
    if (RAW_SQL_METHODS.has(method)) return { mutates: true };
    if (method === 'getschemabuilder') return { state: 'builder' };
    if (PDO_GETTERS.has(method)) return { state: 'pdo' };
    // Connection::table() is the query builder, not the schema builder.
    return {};
  }
  if (state === 'pdo') {
    if (PDO_EXEC_METHODS.has(method)) return { mutates: true };
    return {};
  }
  if (state === 'manager') {
    if (method === 'connection') return { state: 'connection' };
    if (method === 'getschemabuilder') return { state: 'builder' };
    if (PDO_GETTERS.has(method)) return { state: 'pdo' };
    if (RAW_SQL_METHODS.has(method)) return { mutates: true };
    return {};
  }
  return {};
}

/**
 * Walk one method chain starting just after `::` or `->`. Returns whether any
 * call mutates an existing table and the chain's final state (for assignments).
 */
function parseChain(code, start, initial) {
  let i = start;
  let state = initial;
  for (;;) {
    i = skipWs(code, i);
    const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(i));
    if (!ident) return { mutates: false, state: null };
    const method = ident[0].toLowerCase();
    i += ident[0].length;
    i = skipWs(code, i);
    if (code[i] !== '(') return { mutates: false, state: null };
    const next = stepMethod(state, method);
    if (next.mutates) return { mutates: true, state: null };
    if (!next.state) return { mutates: false, state: null };
    state = next.state;
    i = skipParens(code, i);
    const arrow = /^\s*(?:\?->|->)\s*/.exec(code.slice(i));
    if (!arrow) return { mutates: false, state };
    i += arrow[0].length;
  }
}

/** True when stripped migration code (outside `down()`) mutates an existing table. */
function migrationMutates(code) {
  const roots = [
    ...facadeRoots(code, 'Schema').map((r) => ({ ...r, facade: 'schema' })),
    ...facadeRoots(code, 'DB').map((r) => ({ ...r, facade: 'db' })),
  ].sort((a, b) => a.index - b.index);
  const variableStates = new Map();
  for (const root of roots) {
    const result = parseChain(code, root.end, root.facade === 'schema' ? 'facade-schema' : 'facade-db');
    if (result.mutates) return true;
    if (!result.state) continue;
    // `$schema = Schema::connection(...)` / `$builder = DB::getSchemaBuilder()`
    // carries the builder state to later `$schema->table(...)` calls.
    const assign = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\(?\s*$/.exec(code.slice(0, root.index));
    if (!assign) continue;
    const states = variableStates.get(assign[1]) || new Set();
    states.add(result.state);
    variableStates.set(assign[1], states);
  }
  for (const [name, states] of variableStates) {
    const re = new RegExp(`(?<![A-Za-z0-9_$])\\$${name}(?![A-Za-z0-9_])\\s*(?:\\?->|->)\\s*`, 'g');
    for (const m of code.matchAll(re)) {
      const start = m.index + m[0].length;
      for (const state of states) {
        if (parseChain(code, start, state).mutates) return true;
      }
    }
  }
  // `app('db')->getSchemaBuilder()->table(...)`, `resolve('db')->...`, etc.
  const builder = /\bgetSchemaBuilder\s*\(\s*\)\s*(?:\?->|->)\s*/gi;
  for (const m of code.matchAll(builder)) {
    if (parseChain(code, m.index + m[0].length, 'builder').mutates) return true;
  }
  return false;
}

/**
 * Remove every `function down()` body (brace-counted) before matching.
 *
 * A migration's `down()` is where the framework's own defaults drop and rename
 * (`0001_01_01_000000_create_users_table` drops its three tables), and `up()`
 * is the only method a deploy runs - so a mutation that lives only in `down()`
 * cannot leave the deployed D1 behind. Reporting it would bury the real one in
 * noise, which is how an operator learns to skip the list.
 */
function withoutDownBodies(code) {
  let out = '';
  let i = 0;
  const re = /\bfunction\s+&?\s*down\s*\(/gi;
  for (;;) {
    re.lastIndex = i;
    const at = re.exec(code);
    if (!at) return out + code.slice(i);
    out += code.slice(i, at.index);
    const open = code.indexOf('{', at.index + at[0].length);
    if (open === -1) return out + code.slice(at.index);
    let depth = 0;
    let k = open;
    for (; k < code.length; k++) {
      if (code[k] === '{') depth++;
      else if (code[k] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    i = k + 1;
  }
}

/** The migration filenames that mutate an existing table (sorted, [] if none). */
export function mutatingMigrations(appDir) {
  const dir = join(appDir, 'database', 'migrations');
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of entries) {
    if (!name.endsWith('.php')) continue;
    let source;
    try {
      source = readFileSync(join(dir, name), 'utf8');
    } catch {
      continue;
    }
    // A comment is not a call: `Schema::table` named in a doc block must not
    // report a migration that only creates. The repo already strips PHP
    // comments and strings (tools/readiness.mjs) - reuse it, do not add a
    // second convention.
    const code = withoutDownBodies(stripPhpCommentsAndStrings(source));
    if (migrationMutates(code)) out.push(name);
  }
  return out.sort();
}

/** Split the snapshot into the table statements and the index statements. */
export function schemaSqlParts(snapshot) {
  const tablesRaw = snapshot && Array.isArray(snapshot.tables) ? snapshot.tables : [];
  const tables = tablesRaw
    .map((t) => String((t && t.sql) || '').trim().replace(/;+$/, ''))
    .filter(Boolean);
  const indexes = tablesRaw
    .flatMap((t) => (t && Array.isArray(t.indexes) ? t.indexes : []))
    .map((i) => String((i && i.sql) || '').trim().replace(/;+$/, ''))
    .filter(Boolean);
  return { tables, indexes };
}

/** The whole `dist/schema.sql` text plus the counts the build reports. */
export function renderSchemaSql(snapshot, { head = '', blob = '' } = {}) {
  const { tables, indexes } = schemaSqlParts(snapshot);
  const body =
    (tables.length ? tables.join(';\n') + ';\n' : '') +
    (indexes.length
      ? '\n-- indexes (unique/partial): a table statement alone does not carry them\n' +
        indexes.join(';\n') +
        ';\n'
      : '');
  return { sql: head + body + blob, tableCount: tables.length, indexCount: indexes.length };
}

export default { mutatingMigrations, schemaSqlParts, renderSchemaSql };
