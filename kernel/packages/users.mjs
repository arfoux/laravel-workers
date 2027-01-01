// kernel/packages/users.mjs — ONE users table for every auth port.
//
// Several ports provisioned `users` with `CREATE TABLE IF NOT EXISTS` and
// different columns/constraints. The first port to run decided the schema for
// every later one: a DB provisioned by Socialite had `provider`/`provider_id`
// but no `password`, while a DB provisioned by Sanctum had `password NOT NULL`
// and no provider columns. The fleet now calls this helper, which creates the
// union schema, adds missing columns, and rebuilds a legacy table whose NOT
// NULL constraints would reject another port's rows.
//
// The unified schema is nullable wherever a single feature does not own the
// column (a Socialite login has no password; an email login has no provider;
// a demo CSV export only needs id/name/email). UNIQUE constraints are explicit
// indexes so an ALTER-added column still enforces them.

export const USERS_COLUMNS = [
  ['name', 'TEXT'],
  ['email', 'TEXT'],
  ['password', 'TEXT'],
  ['provider', 'TEXT'],
  ['provider_id', 'TEXT'],
  ['avatar', 'TEXT'],
  ['email_verified_at', 'TEXT'],
  ['password_confirmed_at', 'TEXT'],
  ['two_factor_secret', 'TEXT'],
  ['two_factor_recovery_codes', 'TEXT'],
  ['two_factor_confirmed_at', 'TEXT'],
];

const USERS_COLUMN_NAMES = new Set(USERS_COLUMNS.map(([name]) => name));

const quoteIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';

// Column types come from the existing schema; only plain declarations are kept
// when an unrelated extra column is carried across the rebuild.
const safeType = (type) => {
  const text = String(type || '').trim();
  return /^[A-Za-z][A-Za-z0-9_ ()]*$/.test(text) ? text : 'TEXT';
};

export async function ensureUsersTable(env) {
  const db = env && env.DB;
  if (!db) throw new Error('ensureUsersTable requires a D1 binding (env.DB)');

  await db.prepare(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    email TEXT,
    password TEXT,
    provider TEXT,
    provider_id TEXT,
    avatar TEXT,
    email_verified_at TEXT,
    password_confirmed_at TEXT,
    two_factor_secret TEXT,
    two_factor_recovery_codes TEXT,
    two_factor_confirmed_at TEXT
  )`).run();

  const info = await db.prepare("PRAGMA table_info('users')").all();
  const columns = (info.results || []).map((row) => ({
    name: String(row.name),
    type: String(row.type || ''),
    notnull: Number(row.notnull) === 1,
  }));
  const byName = new Map(columns.map((col) => [col.name.toLowerCase(), col]));

  // A table created by an older auth port has NOT NULL on columns that belong
  // to another port (email login requires password; a Socialite login has no
  // password; the demo CSV export has no provider). SQLite cannot drop NOT
  // NULL with ALTER TABLE, so migrate the table in one transaction: copy every
  // row (preserving ids and any extra app columns), then swap it in.
  const legacyNotNull = USERS_COLUMNS.some(([name]) => byName.get(name)?.notnull === true);
  if (legacyNotNull) {
    const nextColumns = [
      { name: 'id', def: 'id INTEGER PRIMARY KEY AUTOINCREMENT' },
      ...USERS_COLUMNS.map(([name, type]) => ({ name, def: `${name} ${type}` })),
    ];
    for (const col of columns) {
      const lower = col.name.toLowerCase();
      if (lower === 'id' || USERS_COLUMN_NAMES.has(lower)) continue;
      nextColumns.push({ name: col.name, def: `${quoteIdent(col.name)} ${safeType(col.type)}` });
    }
    const nextNames = new Set(nextColumns.map((col) => col.name.toLowerCase()));
    const copyColumns = columns
      .map((col) => col.name)
      .filter((name) => nextNames.has(name.toLowerCase()));
    const temp = 'users__lw_migrate';
    const statements = [
      db.prepare(`DROP TABLE IF EXISTS ${quoteIdent(temp)}`),
      db.prepare(`CREATE TABLE ${quoteIdent(temp)} (${nextColumns.map((col) => col.def).join(', ')})`),
      ...(copyColumns.length
        ? [
            db.prepare(
              `INSERT INTO ${quoteIdent(temp)} (${copyColumns.map(quoteIdent).join(', ')}) ` +
                `SELECT ${copyColumns.map(quoteIdent).join(', ')} FROM users`
            ),
          ]
        : []),
      db.prepare('DROP TABLE users'),
      db.prepare(`ALTER TABLE ${quoteIdent(temp)} RENAME TO users`),
    ];
    if (typeof db.batch === 'function') {
      await db.batch(statements);
    } else {
      for (const stmt of statements) await stmt.run();
    }
  } else {
    for (const [name, type] of USERS_COLUMNS) {
      if (!byName.has(name)) {
        await db.prepare(`ALTER TABLE users ADD COLUMN ${name} ${type}`).run();
      }
    }
  }

  // SQLite treats NULLs as distinct in a UNIQUE index, so an email login and a
  // Socialite login (which may have no email) coexist while duplicate emails
  // and duplicate (provider, provider_id) pairs are refused.
  await db.prepare(
    'CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (email)'
  ).run();
  await db.prepare(
    'CREATE UNIQUE INDEX IF NOT EXISTS users_provider_provider_id_unique ON users (provider, provider_id)'
  ).run();
}
