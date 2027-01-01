#!/usr/bin/env node
// tools/tests/facade-parity.test.mjs — the facade census, its refusals, and the
// runtime behavior of every facade the registry says compiles.
//
// Row 38 of docs/CLAIM-COVERAGE.md noted that the 47/47 facade coverage was a
// count, not behavioral proof. This suite adds the behavioral layer:
//   1. tools/facade-count-check.mjs compares the shipped facade NAME SET (not
//      only the count), so swapping/renaming a facade cannot pass;
//   2. every facade_ row in tools/constructs.json is probed through the real
//      controller compiler: `ok` compiles, `fail` refuses with LW002 and its
//      recorded reason;
//   3. every `ok` facade executes a compiled controller against the kernel
//      runtime (real Cache/Storage/Mail/Session/Cookie/SQLite where available),
//      proving the compiled surface behaves instead of merely emitting code.
// The runtime table must cover exactly the `ok` rows: a facade that becomes
// supported fails here until its behavior has a test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { emitController } from '../../compiler/src/controller.mjs';
import { createCache } from '../../kernel/cache.mjs';
import { createMailer } from '../../kernel/mail.mjs';
import { CookieJar, PhpSessionStore } from '../../kernel/session.mjs';
import { createStorage } from '../../kernel/storage.mjs';
import { d1 } from '../../kernel/tests/_helpers.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = JSON.parse(readFileSync(join(ROOT, 'tools', 'constructs.json'), 'utf8'));
const FACADE_ROWS = (DATA.constructs || []).filter((c) => String(c.id || '').startsWith('facade_'));
const ROW_BY_ID = new Map(FACADE_ROWS.map((row) => [row.id, row]));
const FACADE_NS = 'Illuminate\\Support\\Facades\\';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Older Node without node:sqlite: the DB behavior case is skipped, all the
  // other facade cases still run.
}

const TMP = mkdtempSync(join(tmpdir(), 'lw-facade-parity-'));
const SRC = join(TMP, 'src');
const RUNTIME_URL = pathToFileURL(join(ROOT, 'compiler', 'runtime', 'rt-from-context.mjs')).href;
mkdirSync(join(SRC, 'controllers'), { recursive: true });
mkdirSync(join(SRC, 'views'), { recursive: true });
mkdirSync(join(SRC, 'contexts'), { recursive: true });
writeFileSync(join(SRC, 'models.generated.mjs'), 'export const models = {};\nexport const routeMap = {};\n');
writeFileSync(
  join(SRC, 'views', 'x.mjs'),
  "export default function main(rt) {\n  rt.echo('a=' + rt.var('a'));\n}\n",
);
writeFileSync(join(SRC, 'contexts', 'x.mjs'), 'export default {};\n');
after(() => rmSync(TMP, { recursive: true, force: true }));

// --- the census tool's name checks + every registry probe ------------------
test('facade census: each row names one unique facade and one probe verdict', () => {
  assert.ok(FACADE_ROWS.length > 0, 'constructs.json has no facade_ rows');
  assert.equal(
    FACADE_ROWS.length,
    Number(DATA.meta && DATA.meta.facade_total),
    'meta.facade_total must equal the number of facade_ rows',
  );
  const names = new Set();
  for (const row of FACADE_ROWS) {
    assert.ok(row.id.startsWith('facade_'), `${row.id}: facade row id`);
    assert.ok(Array.isArray(row.uses) && row.uses.length === 1, `${row.id}: one use`);
    const fq = row.uses[0];
    assert.ok(fq.startsWith(FACADE_NS), `${row.id}: uses must be an Illuminate facade (got ${fq})`);
    const name = fq.slice(FACADE_NS.length);
    assert.ok(name && !name.includes('\\'), `${row.id}: invalid facade class ${fq}`);
    assert.ok(!names.has(name), `${row.id}: duplicate facade row for ${name}`);
    names.add(name);
    assert.ok(row.expect === 'ok' || row.expect === 'fail', `${row.id}: expect must be ok|fail`);
    assert.ok(row.php, `${row.id}: probe has no php`);
    if (row.expect === 'fail') {
      assert.equal(row.code, 'LW002', `${row.id}: fail row must declare LW002`);
      assert.ok(row.reason, `${row.id}: fail row must record its reason`);
    }
  }
});

function probeFacade(row) {
  const src =
    '<?php\nnamespace App\\Http\\Controllers;\n' +
    (row.uses || []).map((u) => 'use ' + u + ';\n').join('') +
    'class C {\n    public function demo' +
    (row.sig || '()') +
    '\n    {\n' +
    (row.pre ? row.pre + '\n' : '') +
    row.php +
    '\n        return response("ok");\n    }\n}\n';
  return emitController(src, 'demo', {
    routeUri: '/x',
    routeParams: row.routeParams || [],
    authUser: row.authUser || null,
    models: row.models || [],
    views: [],
    policies: row.policies || {},
    classes: row.classes || {},
    storage: row.storage || { defaultDisk: 'local', disks: ['local', 'public'] },
  });
}

test('facade probes: every ok compiles and every fail refuses with LW002 and its reason', () => {
  for (const row of FACADE_ROWS) {
    const name = row.uses[0].slice(FACADE_NS.length);
    assert.ok(
      String(row.php).includes(name + '::'),
      `${row.id}: probe must call the ${name} facade it classifies`,
    );
    const res = probeFacade(row);
    if (row.expect === 'ok') {
      assert.deepEqual(res.errors, [], `${row.id}: expected to compile`);
    } else {
      assert.ok(res.errors.length > 0, `${row.id}: expected a refusal`);
      assert.equal(res.errors[0].code, row.code, `${row.id}: refusal code`);
      assert.ok(
        String(res.errors[0].message).includes(row.reason),
        `${row.id}: refusal message must contain ${JSON.stringify(row.reason)} (got ${res.errors[0].message})`,
      );
    }
  }
});

// --- strengthened facade-count-check gate ----------------------------------
function runFacadeCount(env = {}) {
  return spawnSync(process.execPath, [join(ROOT, 'tools', 'facade-count-check.mjs'), '--require'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      LW_APP_ROOT: '',
      LW_FACADE_REQUIRE: '',
      ...env,
    },
  });
}

test('facade-count-check: --require fails when no Laravel app is present', () => {
  const r = runFacadeCount();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /facade-count: FAIL - no Laravel app/);
});

test('facade-count-check: compares facade names, not only the file count', () => {
  const app = join(TMP, 'fake-app');
  const dir = join(app, 'vendor', 'laravel', 'framework', 'src', 'Illuminate', 'Support', 'Facades');
  mkdirSync(dir, { recursive: true });
  const names = FACADE_ROWS.map((row) => row.uses[0].slice(FACADE_NS.length));
  for (const name of names) writeFileSync(join(dir, `${name}.php`), '<?php\n');

  let r = runFacadeCount({ LW_APP_ROOT: app });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(
    r.stdout,
    new RegExp(`facade-count OK: ${names.length} facades, ${names.length} rows, meta\\.facade_total=${names.length}`),
  );

  // Keep the file count identical, swap one facade for an unknown one: a
  // count-only gate passed this; the name set must fail it.
  const victim = names.includes('Auth') ? 'Auth' : names[0];
  rmSync(join(dir, `${victim}.php`));
  writeFileSync(join(dir, 'NotAFacade.php'), '<?php\n');
  r = runFacadeCount({ LW_APP_ROOT: app });
  assert.equal(r.status, 1, 'a renamed facade must fail even when the count still matches');
  assert.match(
    r.stderr,
    /the app ships NotAFacade\.php but constructs\.json has no facade row for it/,
  );
  assert.match(
    r.stderr,
    new RegExp(`constructs\\.json row [^ ]+ names facade ${victim}, but the app ships no ${victim}\\.php`),
  );
});

// --- runtime behavior of every compiled facade -----------------------------
let seq = 0;
async function compileHandler(id, { body, meta = {} }) {
  const row = ROW_BY_ID.get(id);
  assert.ok(row, `${id}: no facade row`);
  assert.equal(row.expect, 'ok', `${id}: runtime case registered for a non-compiling facade`);
  const indented = String(body)
    .trim()
    .split('\n')
    .map((line) => '        ' + line)
    .join('\n');
  const src = `<?php
namespace App\\Http\\Controllers;
use ${row.uses[0]};
class C {
    public function demo()
    {
${indented}
    }
}
`;
  const res = emitController(src, 'demo', {
    routeUri: '/x',
    routeParams: [],
    models: [],
    views: [],
    policies: {},
    classes: {},
    storage: { defaultDisk: 'local', disks: ['local', 'public'] },
    ...meta,
  });
  assert.deepEqual(res.errors, [], `${id}: compile errors ${JSON.stringify(res.errors)}`);
  const code = res.code.replace(
    "from '../runtime/rt-from-context.mjs'",
    `from '${RUNTIME_URL}'`,
  );
  const file = join(SRC, 'controllers', `${id}-${++seq}.mjs`);
  writeFileSync(file, code);
  const mod = await import(pathToFileURL(file).href);
  return mod.default;
}

function baseCtx(extra = {}) {
  return {
    request: {
      method: 'GET',
      path: '/',
      headers: {},
      host: 'example.com',
      expectsJson: () => false,
    },
    ...extra,
  };
}

const RUNTIME_CASES = {
  facade_auth: {
    body: "return response(Auth::check() ? 'in' : 'out');",
    async run(handle) {
      let calls = 0;
      const res = await handle(
        baseCtx({ auth: { check: async () => (++calls, true) } }),
        {},
      );
      assert.equal(res.status, 200);
      assert.equal(res.body, 'in');
      assert.equal(calls, 1, 'Auth::check() must reach the request auth manager');
    },
  },
  facade_cache: {
    body: "Cache::put('k', 'cached', 60);\nreturn response(Cache::get('k'));",
    async run(handle) {
      const cache = createCache({});
      const res = await handle(baseCtx({ cache }), {});
      assert.equal(res.status, 200);
      assert.equal(res.body, 'cached');
      assert.equal(await cache.get('k'), 'cached');
    },
  },
  facade_config: {
    body: "return response()->json(['name' => Config::get('app.name'), 'missing' => Config::get('missing')]);",
    async run(handle) {
      const res = await handle(baseCtx({ config: { 'app.name': 'Edge App' } }), {});
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), { name: 'Edge App', missing: null });
    },
  },
  facade_cookie: {
    body: "return redirect('/x')->withCookie(Cookie::make('c', 'v', 60));",
    async run(handle) {
      const jar = new CookieJar({ clock: () => 1000 });
      const res = await handle(baseCtx({ cookieJar: jar }), {});
      assert.equal(res.status, 302);
      assert.equal(res.headers.location, '/x');
      const queued = jar.getQueuedCookies();
      assert.equal(queued.length, 1);
      assert.equal(queued[0].name, 'c');
      assert.equal(queued[0].value, 'v');
      assert.equal(queued[0].expires, 1000 + 3600);
    },
  },
  facade_db: {
    skip: DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22)',
    body: "$rows = DB::table('users')->where('a', 1)->get();\nreturn response()->json($rows);",
    async run(handle) {
      const sqlite = new DatabaseSync(':memory:');
      try {
        sqlite.exec(
          "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, a INTEGER); " +
            "INSERT INTO users (id, name, a) VALUES (1, 'Ada', 1), (2, 'Bob', 2);",
        );
        const res = await handle(baseCtx(), { DB: d1(sqlite) });
        assert.equal(res.status, 200);
        assert.deepEqual(JSON.parse(res.body), [{ id: 1, name: 'Ada', a: 1 }]);
      } finally {
        if (typeof sqlite.close === 'function') sqlite.close();
      }
    },
  },
  facade_hash: {
    meta: { hashRounds: 4 },
    body:
      "$h = Hash::make('secret');\n" +
      "return response()->json(['check' => Hash::check('secret', $h), 'wrong' => Hash::check('nope', $h), 'isHashed' => Hash::isHashed($h), 'hash' => $h]);",
    async run(handle) {
      const res = await handle(baseCtx(), {});
      assert.equal(res.status, 200);
      const data = JSON.parse(res.body);
      assert.equal(data.check, true);
      assert.equal(data.wrong, false);
      assert.equal(data.isHashed, true);
      assert.match(data.hash, /^\$2[aby]\$04\$/);
    },
  },
  facade_log: {
    body: "Log::info('hello');\nreturn response('ok');",
    async run(handle) {
      const logs = [];
      const res = await handle(baseCtx({ log: (level, message) => logs.push([level, message]) }), {});
      assert.equal(res.status, 200);
      assert.equal(res.body, 'ok');
      assert.deepEqual(logs, [['info', 'hello']]);
    },
  },
  facade_mail: {
    body: "return Mail::to('a@b.co')->cc('copy@example.com')->replyTo('reply@example.com')->subject('Hi')->send(['html' => '<p>Hi</p>']);",
    async run(handle) {
      const mailer = createMailer({ transport: 'log' });
      const res = await handle(baseCtx({ mail: mailer }), {});
      assert.equal(res.status, 200);
      assert.equal(mailer.outbox.length, 1);
      const sent = mailer.outbox[0];
      assert.equal(sent.to, 'a@b.co');
      assert.deepEqual(sent.cc, ['copy@example.com']);
      assert.deepEqual(sent.replyTo, ['reply@example.com']);
      assert.equal(sent.subject, 'Hi');
      assert.equal(sent.html, '<p>Hi</p>');
    },
  },
  facade_redirect: {
    body: "return Redirect::to('/target');",
    async run(handle) {
      const res = await handle(baseCtx(), {});
      assert.equal(res.status, 302);
      assert.equal(res.headers.location, '/target');
    },
  },
  facade_session: {
    body: "Session::put('k', 'routed');\nreturn response(Session::get('k'));",
    async run(handle) {
      const store = new PhpSessionStore({
        handler: { read: async () => '', write: async () => {} },
        clock: () => 1000,
      });
      await store.start();
      const res = await handle(baseCtx({ session: store }), {});
      assert.equal(res.status, 200);
      assert.equal(res.body, 'routed');
      assert.equal(store.get('k'), 'routed');
    },
  },
  facade_storage: {
    body: "return response(Storage::get('x'));",
    async run(handle) {
      const storage = createStorage({ secret: 'test-secret' });
      await storage.put('x', 'hello');
      const res = await handle(baseCtx({ storage }), {});
      assert.equal(res.status, 200);
      assert.equal(res.body, 'hello');
    },
  },
  facade_url: {
    body: "return response(URL::to('/home'));",
    async run(handle) {
      const res = await handle(baseCtx(), {});
      assert.equal(res.status, 200);
      assert.equal(res.body, 'https://example.com/home');
    },
  },
  facade_view: {
    meta: { views: ['x'] },
    body: "return View::make('x', ['a' => 1]);",
    async run(handle) {
      const res = await handle(baseCtx(), {});
      assert.equal(res.status, 200);
      assert.equal(res.body, 'a=1');
    },
  },
};

test('facade runtime cases match exactly the expect:"ok" rows', () => {
  const ok = FACADE_ROWS.filter((row) => row.expect === 'ok')
    .map((row) => row.id)
    .sort();
  assert.deepEqual(Object.keys(RUNTIME_CASES).sort(), ok, 'every ok facade needs a runtime case');
});

for (const [id, def] of Object.entries(RUNTIME_CASES)) {
  test(
    `facade runtime: ${id.slice('facade_'.length)} compiles and runs`,
    { skip: def.skip || false },
    async () => {
      const handle = await compileHandler(id, { body: def.body, meta: def.meta });
      await def.run(handle);
    },
  );
}
