// tools/port-catalog.mjs reads the D1 tables and the env vars out of the two
// trees' own string literals, and the documents it generates are gated
// (`tools/gate.mjs` check 6). What it replaced was a hand grep, which also
// counted a `CREATE TABLE` sketched in a module's header comment — that is how
// `docs/D1-SCHEMA.md` claimed 42 tables while the code ran 48, and attributed
// `lw_webhook_events` to three ports that only insert into it.
//
// These tests pin the two halves that decide what the documents say: which
// literals are statements, and how many distinct shapes one table name has.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  catalogOrder,
  checkCuratedEnvRows,
  dynamicEnvReadsIn,
  envNames,
  envReadsIn,
  scanTrees,
  statementsIn,
  summaryTable,
  tables,
} from '../port-catalog.mjs';

test('port-catalog: comments are prose, every kind of literal is code', () => {
  const src = [
    '// ports/packages/example.mjs — the edge seam.',
    '//',
    '//   CREATE TABLE IF NOT EXISTS users (',
    '//     id INTEGER PRIMARY KEY AUTOINCREMENT,',
    '//     email TEXT NOT NULL',
    '//   );',
    'export async function port(ctx, env) {',
    '  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS roles (',
    '    id INTEGER PRIMARY KEY AUTOINCREMENT',
    '  )`).run();',
    '  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS roles_name_idx ON roles (name)`).run();',
    '  const re = /CREATE TABLE IF NOT EXISTS nope/;',
    '  await env.DB.prepare("CREATE TABLE IF NOT EXISTS quoted (id INTEGER)").run();',
    '  return re.test(String(quoted));',
    '}',
  ].join('\n');
  // The comment sketch is what the old grep counted; a regex literal is not SQL;
  // a plain string IS - `prepare('INSERT INTO ...')` is how half the ports hold
  // their SQL, so only comments are dropped.
  assert.deepEqual(
    statementsIn(src).map((s) => [s.kind, s.name]),
    [
      ['table', 'roles'],
      ['index', 'roles_name_idx'],
      ['table', 'quoted'],
    ]
  );
});

test('port-catalog: optional chaining and unique indexes are catalogued', () => {
  const src = [
    'const db = env?.DB;',
    "const legacy = env?.['LEGACY_FLAG'];",
    '// const hidden = env?.COMMENTED;',
    "const text = 'env?.[\\'STRING_ONLY\\']';",
    "await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (email)').run();",
  ].join('\n');
  assert.deepEqual(envReadsIn(src), ['DB', 'LEGACY_FLAG']);
  assert.deepEqual(
    statementsIn(src).map((s) => [s.kind, s.name]),
    [['index', 'users_email_unique']]
  );
});

test('port-catalog: computed env reads resolve to concrete names', () => {
  // `env[p.envKey]` names come from the provider table in code; a commented
  // decoy must not enter the inventory.
  const aiSource = [
    "// envKey: 'COMMENTED_KEY'",
    "export const PROVIDERS = { openai: { envKey: 'OPENAI_API_KEY' }, custom: { envKey: 'CUSTOM_KEY' } };",
    'export const pick = (env, p) => env[p.envKey];',
  ].join('\n');
  assert.deepEqual(dynamicEnvReadsIn('kernel/packages/ai.mjs', aiSource), ['OPENAI_API_KEY', 'CUSTOM_KEY']);
  assert.deepEqual(dynamicEnvReadsIn('ports/packages/unrelated.mjs', aiSource), []);
  assert.throws(
    () => dynamicEnvReadsIn('kernel/packages/ai.mjs', 'export const pick = (env) => env;'),
    /dynamic env anchor/
  );

  const modules = scanTrees();
  const names = envNames(modules);
  const readers = (name) => [...(names.get(name) || [])].sort();
  for (const name of [
    'GITHUB_CLIENT_ID',
    'GITHUB_CLIENT_SECRET',
    'GITHUB_REDIRECT_URI',
    'GITHUB_SCOPES',
    'GOOGLE_CLIENT_ID',
    'FACEBOOK_CLIENT_SECRET',
    'AZURE_CLIENT_ID',
    'AZURE_CLIENT_SECRET',
    'AZURE_REDIRECT_URI',
    'AZURE_SCOPES',
    'KEYCLOAK_BASE',
    'KEYCLOAK_REALM',
    'COGNITO_DOMAIN',
    'COGNITO_REGION',
    'OKTA_ORG',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GROQ_API_KEY',
    'GA4_SERVICE_ACCOUNT_JSON',
    'FCM_SERVICE_ACCOUNT_JSON',
    'DB',
  ]) {
    assert.ok(names.has(name), `the inventory must include ${name}`);
  }
  assert.deepEqual(readers('GITHUB_CLIENT_ID'), ['kernel `socialite`']);
  assert.deepEqual(readers('AZURE_CLIENT_ID'), ['kernel `socialite-providers`']);
  assert.deepEqual(readers('AZURE_TENANT'), ['kernel `socialite-providers`']);
  assert.deepEqual(readers('OPENAI_API_KEY'), ['kernel `ai`']);
  assert.deepEqual(readers('GA4_SERVICE_ACCOUNT_JSON'), ['`analytics`', 'kernel `google-oauth`']);
  assert.ok(readers('FCM_SERVICE_ACCOUNT_JSON').includes('kernel `fcm-oauth`'));
  assert.ok(readers('FCM_SERVICE_ACCOUNT_JSON').includes('kernel `google-oauth`'));
  assert.ok(readers('DB').includes('kernel `port-schema`'));
});

test('port-catalog: a quote inside a regex does not desync the lexer', () => {
  const src = [
    'const quote = /["\']/;',
    '//   CREATE TABLE IF NOT EXISTS ghost (id INTEGER)',
    'await env.DB.prepare(`CREATE TABLE IF NOT EXISTS quotes (',
    "  id INTEGER PRIMARY KEY,",
    "  body TEXT NOT NULL DEFAULT ('x')",
    ')`).run();',
  ].join('\n');
  const found = statementsIn(src);
  assert.deepEqual(
    found.map((s) => s.name),
    ['quotes']
  );
  assert.match(found[0].text, /DEFAULT \('x'\)/);
});

// The shape of a module, as `scanTrees()` builds it - enough for `tables()`.
const mod = (slug, text) => ({
  tree: { dir: 'ports/packages', label: '' },
  slug,
  statements: [{ kind: 'table', name: /CREATE TABLE IF NOT EXISTS ([A-Za-z_][A-Za-z0-9_]*)/.exec(text)[1], text }],
  env: [],
});

test('port-catalog: one name, two identical statements is ONE variant', () => {
  const body = 'CREATE TABLE IF NOT EXISTS users (\n  id INTEGER PRIMARY KEY\n)';
  const same = [mod('sanctum', body), mod('jwt-auth', 'CREATE TABLE IF NOT EXISTS users (\n    id INTEGER PRIMARY KEY\n  )')];
  const rows = summaryTable(same, ['users']).split('\n').slice(2);
  assert.match(rows[0], /^\| 1 \| `users` \| `jwt-auth`, `sanctum` \| — \|$/, 'indentation-only difference is one variant');

  const differing = [mod('sanctum', body), mod('socialite', 'CREATE TABLE IF NOT EXISTS users (\n  id INTEGER PRIMARY KEY,\n  provider TEXT\n)')];
  const rows2 = summaryTable(differing, ['users']).split('\n').slice(2);
  assert.match(rows2[0], /^\| 1 \| `users` \(2 variants\) \|/, 'a real column difference is two');
});

test('port-catalog: the summary follows the catalog, not the alphabet', () => {
  const mods = [mod('zebra', 'CREATE TABLE IF NOT EXISTS zebra (id INTEGER)'), mod('alpha', 'CREATE TABLE IF NOT EXISTS alpha (id INTEGER)')];
  const rows = summaryTable(mods, ['zebra', 'alpha']).split('\n').slice(2);
  assert.match(rows[0], /^\| 1 \| `zebra` /);
  assert.match(rows[1], /^\| 2 \| `alpha` /);

  // The order comes from the document's own `### N. \`table\`` headings; a name
  // the code does not create is dropped, and a table nobody described lands at
  // the end rather than silently replacing one.
  const doc = '## Catalog\n\n### 1. `zebra`\ndescription\n\n### 2. `alpha`\ndescription\n\n### 3. `ghost`\ndescription\n';
  assert.deepEqual(catalogOrder(doc, mods), ['zebra', 'alpha']);
  assert.deepEqual(catalogOrder(doc, [...mods, mod('mango', 'CREATE TABLE IF NOT EXISTS mango (id INTEGER)')]), ['zebra', 'alpha', 'mango']);
});

test('port-catalog: a `${...}` in a template does not desync the lexer', () => {
  // The interpolation frame has to close on its own `}`, or the template's
  // CLOSING backtick reads as an opening one and every read behind it is
  // swallowed as string content - that is how the Inventory came to list 97 of
  // the 112 names the two trees read.
  const src = [
    'export default async function handle(ctx, env = {}) {',
    '  const cf = new URL(`https://${zone}/cdn-cgi/image`);',
    '  const zone2 = env.CF_IMAGE_RESIZING_ZONE;',
    '  const tpl = `x${env.APP_KEY}y`;',
    '  //   env.GHOST_IN_A_COMMENT',
    "  const url = env['APP_URL'];",
    '  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS glide_cache (',
    '    key TEXT NOT NULL',
    '  )`).run();',
    '}',
  ].join('\n');
  assert.deepEqual(envReadsIn(src), ['CF_IMAGE_RESIZING_ZONE', 'APP_KEY', 'DB', 'APP_URL']);
  const found = statementsIn(src);
  assert.deepEqual(
    found.map((s) => [s.kind, s.name]),
    [['table', 'glide_cache']]
  );
  // `statementsIn` slices the last statement up to the closing delimiter; the
  // point is that the span is this ONE template - no `cdn-cgi` junk from a
  // neighbouring literal merged into it.
  assert.equal(found[0].text, 'CREATE TABLE IF NOT EXISTS glide_cache (\n    key TEXT NOT NULL\n  )');
});

test('port-catalog: a curated row that outlives its read fails the check', () => {
  const modules = [{ tree: { dir: 'ports/packages', label: '' }, slug: 'real', env: ['REAL_VAR'] }];
  const marker = (name, kind) => `<!-- port-catalog:${name}:${kind} -->`;
  const doc = [
    'front matter names `REAL_VAR`',
    marker('counts', 'start'),
    '**97**',
    marker('counts', 'end'),
    marker('inventory', 'start'),
    '| `GENERATED_ONLY` | `port` |',
    marker('inventory', 'end'),
    '## Wajib',
    '| `REAL_VAR` | yes |',
    '| `DEAD_VAR` | yes |',
  ].join('\n');
  const failures = [];
  checkCuratedEnvRows(doc, modules, (m) => failures.push(m));
  // The curated tables sit BELOW the generated regions, so a check that reads
  // only the front matter is a no-op; the generated Inventory cannot rot.
  assert.deepEqual(failures, ['docs/ENV-SECRETS.md: the curated row `DEAD_VAR` names an env var neither tree reads']);
});
