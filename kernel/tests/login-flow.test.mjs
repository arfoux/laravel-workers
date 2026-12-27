// kernel/tests/login-flow.test.mjs
//
// 7c "compiled rung" end-to-end: a real Breeze-shape login flow, diffed 1:1
// against a PHP 8.3 oracle running the *same* application.
//
// Unlike http.test.mjs (hand-built routes + hand-written handlers driving the
// kernel), this file:
//   1. builds the target Laravel app with the project's own `build.mjs --strict`,
//   2. loads the *generated* artifacts (route table, compiled controllers,
//      flattened config, model registry) out of the app's `dist/`,
//   3. replays GET /login -> POST /login (bad) -> POST /login (good) ->
//      GET /dashboard -> POST /logout through `handleHttp`, and
//   4. asserts byte parity with `tools/php-login-flow-oracle.php`.
//
// Steps exercised: session bootstrap on a guest redirect (url.intended),
// `$request->validate()` + `ValidationException::withMessages()` (HTML redirect
// back with flashed errors + old input, and the JSON 422), `Auth::attempt()`
// (session id + CSRF token regeneration, login_/password_hash_ session keys),
// `redirect()->intended()` and `Auth::logout()` + session invalidate.
//
// It runs against a Breeze-SHAPED app that this file provisions itself (see §0):
// the source app (`LW_LARAVEL_APP`, else the conventional `parity-app`/`e2e-app`)
// supplies `vendor/`, the config tree and the stock migrations, while the four
// routes, their controllers and their views are written into a temp copy. A
// stock Laravel app declares no /login at all, so requiring one here left this
// E2E unrunnable in the oracle job - it skipped, and a skip is a gate that
// proved nothing.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { oracleAppRoot, oracleDbPath, oracleSkip } from './oracle-app.mjs';
import { d1, parseSetCookie, normHeaders } from './_helpers.mjs';
import { envString } from '../../tools/env-file.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Older Node without node:sqlite: this E2E skips.
}
const noSqlite = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22)';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testsDir, '..', '..');
const BUILD = path.join(repoRoot, 'build.mjs');
const ORACLE = path.join(repoRoot, 'tools', 'php-login-flow-oracle.php');
const PHP = process.env.PHP_BIN || 'php';
const SOURCE_APP = oracleAppRoot();
// The PHP oracle parity tests need a real Laravel app (PHP 8.3 + vendor/).
// Without one they SKIP (the CI `test` job has no app; the `e2e` job points
// LW_LARAVEL_APP at the app it creates and runs them for real).
const noApp = SOURCE_APP ? false : oracleSkip('login-flow.test.mjs');
// The temp app §0 provisions; `requireApp()` fills it in when the test runs.
let APP_ROOT = null;

const FREEZE_MS = 1792336827000;
const FREEZE_S = Math.floor(FREEZE_MS / 1000);
const BASE = 'http://localhost';
const CLIENT_IP = '127.0.0.1';
const USER_AGENT = 'Symfony';
const TOKEN = '\u00abTOKEN\u00bb';
const LOGIN_EMAIL = 'u@example.com';
const LOGIN_PASSWORD = 'secret';

function requireApp() {
  if (!SOURCE_APP || !existsSync(path.join(SOURCE_APP, 'vendor', 'autoload.php'))) {
    throw new Error(oracleSkip('login-flow.test.mjs'));
  }
  if (!APP_ROOT) APP_ROOT = provisionBreezeApp();
}

after(() => {
  if (!APP_ROOT) return;
  // Unlink the package junctions BEFORE the recursive remove: on Windows a
  // recursive delete that walks through a directory junction would reach into
  // the source app's vendor tree. Every entry `provisionVendor()` created is
  // removed as a LINK (rmdir), never followed.
  unlinkVendorLinks(APP_ROOT);
  rmSync(APP_ROOT, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 0. The app under test: a Breeze-SHAPED copy of the oracle app.
// ---------------------------------------------------------------------------
// A stock Laravel skeleton declares no `/login`: the four routes, the three
// controllers and the two views are Breeze's, not the framework's. Requiring
// them from the oracle app made this E2E skip in the CI oracle job (its
// `parity-app` is `composer create-project`'s untouched output), and a skip is
// a gate that proved nothing. So the test writes that surface itself, into a
// TEMP COPY of the oracle app:
//
//   - `vendor/` is rebuilt: `vendor/composer/` + `autoload.php` are real COPIES
//     and only the package directories are junctions to the source app. A
//     whole-vendor junction looks equivalent and is not: the autoloader derives
//     the app base directory from the REAL path of `vendor/composer`
//     (`autoload_real.php`: `new ClassLoader(dirname(__DIR__))`), so every
//     `App\` class resolved back into the source app — the PHP rung ran ITS
//     `LoginController` while the compiled rung ran the fixture's (measured: a
//     `form_error` session key appeared on the PHP side only). Copying the small
//     `composer/` dir keeps `$baseDir` inside the fixture; the packages are code
//     the fixture never overrides, so they stay junctions,
//   - `routes/web.php` is replaced by the Breeze route set, and the three
//     controllers + two views are written in,
//   - everything else (`config/`, `composer.json`, `artisan`, `database/` with
//     the migrated sqlite the build's prerender needs) comes from the source
//     app, so the copy boots exactly like a real one.
//
// `bootstrap/app.php` is rewritten without `health: '/up'` on purpose: that
// route is a framework closure (the edge build cannot see it), and its presence
// is not part of what this test pins.
const BREEZE_ROUTES = String.raw`<?php

use App\Http\Controllers\Auth\LoginController;
use App\Http\Controllers\DashboardController;
use Illuminate\Support\Facades\Route;

Route::middleware('guest')->group(function () {
    Route::get('/login', [LoginController::class, 'create'])->name('login');
    Route::post('/login', [LoginController::class, 'store'])->middleware('throttle:5,1')->name('login.store');
});

Route::post('/logout', [LoginController::class, 'destroy'])->middleware('auth')->name('logout');
Route::get('/dashboard', [DashboardController::class, 'index'])->middleware('auth')->name('dashboard');
`;

const BREEZE_BOOTSTRAP = String.raw`<?php

use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Request;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        commands: __DIR__.'/../routes/console.php',
    )
    ->withMiddleware(function (Middleware $middleware): void {
        //
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        $exceptions->shouldRenderJsonWhen(
            fn (Request $request) => $request->is('api/*') || $request->expectsJson(),
        );
    })->create();
`;

const BREEZE_FILES = {
  'routes/web.php': BREEZE_ROUTES,
  'bootstrap/app.php': BREEZE_BOOTSTRAP,
  'app/Http/Controllers/Auth/LoginController.php': String.raw`<?php

namespace App\Http\Controllers\Auth;

use App\Http\Controllers\Controller;
use App\Providers\RouteServiceProvider;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Illuminate\Validation\ValidationException;

class LoginController extends Controller
{
    public function create()
    {
        return view('auth.login');
    }

    public function store(Request $request)
    {
        $credentials = $request->validate([
            'email' => ['required', 'string', 'email'],
            'password' => ['required', 'string'],
        ]);

        if (! Auth::attempt($credentials, $request->boolean('remember'))) {
            throw ValidationException::withMessages([
                'email' => 'These credentials do not match our records.',
            ]);
        }

        $request->session()->regenerate();

        return redirect()->intended(RouteServiceProvider::HOME);
    }

    public function destroy(Request $request)
    {
        Auth::logout();
        $request->session()->invalidate();
        $request->session()->regenerateToken();

        return redirect('/');
    }
}
`,
  'app/Http/Controllers/DashboardController.php': String.raw`<?php

namespace App\Http\Controllers;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;

class DashboardController extends Controller
{
    public function index(Request $request)
    {
        return view('auth.dashboard', ['user' => Auth::user()]);
    }
}
`,
  'app/Providers/RouteServiceProvider.php': String.raw`<?php

namespace App\Providers;

use Illuminate\Support\ServiceProvider;

class RouteServiceProvider extends ServiceProvider
{
    public const HOME = '/dashboard';
}
`,
  'resources/views/welcome.blade.php': '<h1>Welcome</h1>\n',
  'resources/views/auth/login.blade.php': String.raw`<!DOCTYPE html>
<html>
<head><title>Log in</title></head>
<body>
<h1>Log in</h1>
<form method="POST" action="/login">
    @csrf
    <label>Email <input type="email" name="email" value="{{ old('email') }}"></label>
    <label>Password <input type="password" name="password"></label>
    <button type="submit">Log in</button>
</form>
</body>
</html>
`,
  'resources/views/auth/dashboard.blade.php': String.raw`<!DOCTYPE html>
<html>
<head><title>Dashboard</title></head>
<body>
<h1>Dashboard</h1>
<p>Signed in as {{ $user->name }} ({{ $user->email }}).</p>
<form method="POST" action="/logout">
    @csrf
    <button type="submit">Log out</button>
</form>
</body>
</html>
`,
};

// Directories that are not copied into the fixture: `vendor` is symlinked, the
// rest are build/dev artifacts of the source app (a stale `dist/` would let the
// parity test read a previous build instead of the one it runs).
const COPY_SKIP = new Set(['vendor', 'node_modules', 'dist', '.cache', '.git', '.wrangler']);

// The source app's ROUTE POLICY names the routes this copy replaces; an entry
// for a route the copy never declares makes `--strict` fail on a route the test
// did not write. The fixture's route set is the subject, so the route policy
// (static/ports/ignore/views/tiers) goes. The `config` declaration does NOT go
// with it: the copied `app/` still holds the source app's classes, and the
// build's config gate fails when a compiled class reads a group the dump lacks
// (measured: lw-showcase's `MailController` reads `app.mail_transport`, so
// dropping `"config": ["app"]` turned this E2E red for a reason unrelated to
// login). Keep `config`, write everything else as defaults.
const COPY_SKIP_FILES = new Set(['registry.json']);

/** The source app's `config` declaration, without its route policy. */
function fixtureRegistry() {
  const file = path.join(SOURCE_APP, 'registry.json');
  if (!existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`the source app's registry.json is not valid JSON (${file}): ${e.message}`);
  }
  const config = Array.isArray(parsed.config) ? parsed.config.map(String) : [];
  return config.length ? { config } : null;
}

/** A directory link (junction on Windows, a plain dir symlink elsewhere). */
function linkDir(target, at) {
  symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * Rebuild `vendor/` inside the fixture: `autoload.php` and `composer/` are real
 * COPIES, every package directory is a junction to the source app.
 *
 * A single junction at `<fixture>/vendor` is NOT equivalent, and the difference
 * is the whole point of this function: Composer's generated loader derives its
 * `$vendorDir`/`$baseDir` from `__DIR__` of `vendor/composer`, which — through a
 * junction — resolves to the SOURCE app. Every `App\...` class then loads from
 * the source tree, so the PHP oracle runs the source app's controllers while the
 * compiled rung runs the fixture's: an E2E that compares two different apps and
 * still passes on some steps. Copying the small `composer/` directory (and
 * `autoload.php`) keeps `$baseDir` inside the fixture; the packages are code the
 * fixture never overrides, so their directories stay links (the copy stays small
 * and the source checkout is never modified).
 */
function provisionVendor(dir) {
  const src = path.join(SOURCE_APP, 'vendor');
  const dst = path.join(dir, 'vendor');
  mkdirSync(dst, { recursive: true });
  for (const name of ['autoload.php']) {
    cpSync(path.join(src, name), path.join(dst, name));
  }
  cpSync(path.join(src, 'composer'), path.join(dst, 'composer'), { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'composer' || entry.name === 'autoload.php') continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) linkDir(from, to);
    else cpSync(from, to);
  }
}

/** Remove every LINK in the fixture's `vendor/` without following it. */
function unlinkVendorLinks(dir) {
  const vendor = path.join(dir, 'vendor');
  let entries;
  try {
    entries = readdirSync(vendor, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const p = path.join(vendor, entry.name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isSymbolicLink()) continue;
    try {
      rmdirSync(p); // a directory link: removes the link itself, never the target
    } catch {
      try {
        rmSync(p, { force: true });
      } catch {
        /* best effort: the recursive remove below still runs */
      }
    }
  }
}

function provisionBreezeApp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lw-breeze-app-'));
  cpSync(SOURCE_APP, dir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(SOURCE_APP, src);
      if (!rel) return true;
      if (COPY_SKIP.has(rel.split(path.sep)[0])) return false;
      return !COPY_SKIP_FILES.has(path.basename(src));
    },
  });
  provisionVendor(dir);
  for (const [rel, body] of Object.entries(BREEZE_FILES)) {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  const registry = fixtureRegistry();
  if (registry) writeFileSync(path.join(dir, 'registry.json'), JSON.stringify(registry, null, 2) + '\n');
  return dir;
}

// ---------------------------------------------------------------------------
// Step script (shared by the JS replay and the PHP oracle).
// ---------------------------------------------------------------------------

// NOTE: GET /login is deliberately absent. The app's `LoginController@create()`
// only returns `view('auth.login')`, so the build auto-snapshots it into a
// static asset that the Worker serves *before* the HTTP kernel ever runs
// (documented gap: snapshot routes bypass the session middleware). The CSRF
// token therefore bootstraps from the guest redirect in step 1, whose
// `XSRF-TOKEN` cookie the pipeline sets.
const STEPS = [
  { label: '1 GET /dashboard (guest)', method: 'GET', uri: '/dashboard' },
  {
    label: '2 POST /login (wrong password)',
    method: 'POST',
    uri: '/login',
    jar: true,
    form: { _token: '@token', email: LOGIN_EMAIL, password: 'wrong' },
  },
  {
    label: '3 POST /login (authenticates)',
    method: 'POST',
    uri: '/login',
    jar: true,
    form: { _token: '@token', email: LOGIN_EMAIL, password: LOGIN_PASSWORD },
  },
  { label: '4 GET /dashboard (authenticated)', method: 'GET', uri: '/dashboard', jar: true },
  { label: '5 POST /logout', method: 'POST', uri: '/logout', jar: true, form: { _token: '@token' } },
  { label: '6 GET /dashboard (after logout)', method: 'GET', uri: '/dashboard', jar: true },
  {
    label: '7 POST /login (wrong password, JSON)',
    method: 'POST',
    uri: '/login',
    jar: true,
    headers: { Accept: 'application/json' },
    form: { _token: '@token', email: LOGIN_EMAIL, password: 'wrong' },
  },
];

// ---------------------------------------------------------------------------
// 1. Build the app itself (fail loud) and load the generated artifacts.
// ---------------------------------------------------------------------------

function buildFixture() {
  const res = spawnSync(process.execPath, [BUILD, '--strict'], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // The assertions below read the build's LOG. A warm build cache prints only
    // "build cache: hit ... dist/ is current" (build.mjs), so the compile lines
    // the test looks for are missing and the test would fail on the second run
    // in the same checkout. The cache is a local convenience, not an input of
    // this test: force the real build every time.
    env: { ...process.env, LW_NO_BUILD_CACHE: '1' },
  });
  if (res.error) throw new Error(`fixture build failed to start: ${res.error.message}`);
  const log = `${res.stdout || ''}${res.stderr || ''}`;
  assert.equal(res.status, 0, `fixture build --strict must exit 0:\n${log}`);
  assert.match(
    log,
    /controller POST \/login -> .*login--post\.mjs/,
    'the multi-verb pass must compile POST /login (extra verb on an otherwise GET-only uri)'
  );
}

async function loadDist() {
  const u = (p) => pathToFileURL(path.join(APP_ROOT, 'dist', p)).href;
  const { handleHttp } = await import(u('kernel/http.mjs'));
  const { createDatabaseCache } = await import(u('kernel/cache.mjs'));
  const { createCookieEncryptor } = await import(u('kernel/cookies.mjs'));
  const { normalizeTable } = await import(u('kernel/router.mjs'));
  const { routeTable, handlers } = await import(u('src/routes.generated.mjs'));
  const { default: config } = await import(u('src/config.generated.mjs'));
  const { models } = await import(u('src/models.generated.mjs'));
  return { handleHttp, createDatabaseCache, createCookieEncryptor, normalizeTable, routeTable, handlers, config, models };
}

// ---------------------------------------------------------------------------
// 2. The PHP oracle.
// ---------------------------------------------------------------------------

function runOracle() {
  const steps = STEPS.map((s) => ({
    label: s.label,
    method: s.method,
    uri: s.uri,
    jar: Boolean(s.jar),
    ...(s.headers ? { headers: s.headers } : {}),
    ...(s.form ? { form: s.form } : {}),
  }));
  const res = spawnSync(PHP, [ORACLE], {
    input: JSON.stringify({
      app_root: APP_ROOT,
      db_path: oracleDbPath('login-flow'),
      freeze_ms: FREEZE_MS,
      steps,
    }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`PHP oracle failed to start (${res.error.message}). Install PHP 8.3 or set PHP_BIN.`);
  }
  if (res.status !== 0) {
    throw new Error(`PHP oracle exited ${res.status}:\n${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

// ---------------------------------------------------------------------------
// 3. Minimal D1 shim + the app's storage schema.
// ---------------------------------------------------------------------------
// `sessions` (Laravel default), `users` (the app's User model table) + the
// `cache` tables the database cache store backs `throttle:5,1` with. The user
// row is seeded with the *oracle's* bcrypt hash so both sides check the same
// digest.
//
// Beyond those four, the app's OWN schema is applied first (`dist/schema.sql`,
// which `build.mjs` emits): a real app's login-adjacent routes may query its own
// tables (a dashboard that lists the user's posts). Without the schema BOTH
// rungs answer "no such table" for such a route, and the step comparison turns
// into a 500-vs-Laravel-debug-page red that names nothing. The app tables are
// created `IF NOT EXISTS` so the four fixture tables below keep their shape, and
// the seed lands on the app's own `users` table when the app has one.
function makeDb(passwordHash) {
  const sqlite = new DatabaseSync(':memory:');
  const schemaPath = path.join(APP_ROOT, 'dist', 'schema.sql');
  if (existsSync(schemaPath)) {
    const schema = readFileSync(schemaPath, 'utf8')
      // Idempotent: `dist/schema.sql` already guards some statements itself
      // (the edge runtime's `lw_blobs`), so never double the clause.
      .replace(/\bCREATE TABLE\b(?! IF NOT EXISTS)/g, 'CREATE TABLE IF NOT EXISTS')
      .replace(/\bCREATE (UNIQUE INDEX|INDEX)\b(?! IF NOT EXISTS)/g, 'CREATE $1 IF NOT EXISTS');
    sqlite.exec(schema);
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NULL,
      ip_address TEXT NULL,
      user_agent TEXT NULL,
      payload TEXT NOT NULL,
      last_activity INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      name TEXT NULL,
      email TEXT UNIQUE,
      email_verified_at TEXT NULL,
      password TEXT NOT NULL,
      remember_token TEXT NULL,
      created_at TEXT NULL,
      updated_at TEXT NULL
    );
    CREATE TABLE IF NOT EXISTS cache ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL, "expiration" INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS cache_locks ("key" TEXT PRIMARY KEY, "owner" TEXT NOT NULL, "expiration" INTEGER NOT NULL);
  `);
  sqlite
    .prepare(
      `INSERT INTO users
         (id, name, email, email_verified_at, password, remember_token, created_at, updated_at)
       VALUES (1, 'Test User', ?, NULL, ?, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`
    )
    .run(LOGIN_EMAIL, passwordHash);
  return { sqlite, db: d1(sqlite) };
}

// ---------------------------------------------------------------------------
// 4. Replay the same steps through the compiled kernel.
// ---------------------------------------------------------------------------

function decodePayload(b64) {
  return Buffer.from(String(b64), 'base64').toString('utf8');
}

function rowToken(row) {
  if (!row) return null;
  try {
    const p = JSON.parse(decodePayload(row.payload));
    return typeof p._token === 'string' ? p._token : null;
  } catch {
    return null;
  }
}

async function runJs(loaded, passwordHash, appKey) {
  const { handleHttp, createDatabaseCache, createCookieEncryptor, normalizeTable, routeTable, handlers, config, models } =
    loaded;
  const { sqlite, db } = makeDb(passwordHash);
  const table = normalizeTable(routeTable);
  const cache = createDatabaseCache({ db, config, clock: () => FREEZE_S });
  const encryptor = createCookieEncryptor({
    keyBase64: String(appKey ?? '').replace(/^base64:/, ''),
    except: config['cookies.except'] ?? [],
  });

  const jar = new Map();
  let lastToken = null;
  let randSeq = 0;
  // Distinct 40-char value per call, so the session id actually rotates on
  // SessionGuard::login / regenerate() (both sides then differ by *value*, and
  // the assertions compare structure + normalised payload bytes).
  const rand = (n) => String.fromCharCode(65 + (randSeq++ % 26)).repeat(n);
  const out = [];

  for (const step of STEPS) {
    const headers = { host: 'localhost', 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' };
    if (step.headers?.Accept) headers.accept = step.headers.Accept;
    if (jar.size) headers.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

    let body = '';
    if (step.form) {
      const form = {};
      for (const [k, v] of Object.entries(step.form)) form[k] = v === '@token' ? lastToken : v;
      body = new URLSearchParams(form).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }

    const res = await handleHttp(
      { method: step.method, url: BASE + step.uri, headers, body },
      {
        table,
        handlers,
        config,
        env: { DB: db },
        db,
        cache,
        models,
        clock: () => FREEZE_S,
        randomString: rand,
        strRandom: rand,
        clientIp: CLIENT_IP,
      }
    );
    if (!res) throw new Error(`compiled rung returned null for ${step.label} (no handler matched)`);

    for (const sc of res.setCookie) {
      const c = parseSetCookie(sc);
      if (c.value === '' && /expires=/i.test(sc) && /max-age=0/i.test(sc)) jar.delete(c.name);
      else jar.set(c.name, c.value);
    }

    let parsed = null;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      parsed = null;
    }

    const rows = sqlite
      .prepare('SELECT * FROM sessions ORDER BY id')
      .all()
      .map((r) => ({ ...r }));

    // Resolve the next step's `@token` from the current session row (mirrors the
    // oracle). Decrypt the session cookie to find which row the jar points at.
    const sid = await jarPlain(encryptor, jar, config['session.cookie']);
    if (sid != null) {
      const row = sqlite.prepare('SELECT payload FROM sessions WHERE id = ?').get(sid);
      lastToken = rowToken(row) ?? lastToken;
    }
    if (process.env.LW_DBG) {
      console.error(`[dbg] ${step.label} -> ${res.status} sid=${String(sid).slice(0, 4)} token=${String(lastToken).slice(0, 4)} rows=${rows.length} keys=${JSON.stringify(rows.map((r) => Object.keys(JSON.parse(decodePayload(r.payload)))))}`);
    }

    out.push({ label: step.label, status: res.status, headers: res.headers, setCookie: res.setCookie, body: res.body, parsed, rows, jar: new Map(jar), sessionPlain: sid });
  }
  return { out, encryptor };
}

async function jarPlain(encryptor, jar, name) {
  const raw = jar.get(name);
  if (raw === undefined) return null;
  const out = await encryptor.decryptRequestCookies({ [name]: raw });
  return out[name];
}

// --------------------------------------------------------------- comparisons

function normJsonBody(parsed) {
  if (parsed === null || typeof parsed !== 'object') return parsed;
  const out = { ...parsed };
  if (typeof out.token === 'string') out.token = TOKEN;
  return out;
}

// Replace a side's own random CSRF token inside an HTML body with the shared
// placeholder, so the markup compare ignores only the value that is random per
// session (every other byte must match).
function normBodyTokens(body, token) {
  if (!token) return String(body);
  return String(body).split(token).join(TOKEN);
}

function normCookies(list) {
  return list.map(parseSetCookie).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// Only the CSRF token is random inside the payload; everything else — attribute
// order, `/`-escaping, flash shape, login_* / password_hash_* keys — must be
// byte-identical once each side's own token is replaced.
function normPayloadText(text, token) {
  if (!token) return text;
  return text.split(token).join(TOKEN);
}

function normRow(row, token) {
  const payload = decodePayload(row.payload);
  let keys = null;
  try {
    keys = Object.keys(JSON.parse(payload)).sort();
  } catch {
    keys = null;
  }
  return {
    id_length: String(row.id).length,
    user_id: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
    ip_address: row.ip_address,
    user_agent: row.user_agent,
    last_activity: Number(row.last_activity),
    keys,
    payload: normPayloadText(payload, token),
  };
}

function normPhpStep(step) {
  const rows = (step.session_rows || []).map((r) => ({
    id: r.id,
    user_id: r.user_id,
    ip_address: r.ip_address,
    user_agent: r.user_agent,
    payload: r.payload,
    last_activity: r.last_activity,
  }));
  return {
    label: step.label,
    status: step.status,
    headers: step.headers || {},
    setCookie: step.set_cookie || [],
    body: String(step.body ?? ''),
    parsed: (() => {
      try {
        return JSON.parse(String(step.body ?? ''));
      } catch {
        return null;
      }
    })(),
    rows,
    sessionPlain: step.session_plain ?? null,
    xsrfPlain: step.xsrf_plain ?? null,
    jar: Object.keys(step.jar_after || {}).sort(),
  };
}

// ---------------------------------------------------------------------------
// 5. The parity test.
// ---------------------------------------------------------------------------

test('Breeze login flow matches the PHP 8.3 oracle (compiled rung, E2E)', { skip: noSqlite || noApp }, async () => {
  requireApp();
  buildFixture();
  const loaded = await loadDist();

  const oracle = runOracle();
  assert.equal(oracle.config['session.driver'], 'database', 'oracle must run the database session driver');
  assert.equal(oracle.config['session.serialization'], 'json', 'oracle must use json session serialization');
  // The default build emits no APP_KEY (the Worker reads the secret binding),
  // so the build still needs the app's key to boot PHP/prerender: read the one
  // it used from the fixture's .env, and hand it to the compiled kernel the way
  // the Worker's runtimeConfig() would.
  const appKey = envString(APP_ROOT, 'APP_KEY', '', {});
  assert.match(appKey, /^base64:[A-Za-z0-9+/]{43}=$/, 'the fixture build must leave a Laravel APP_KEY in .env');
  assert.equal(String(appKey), String(oracle.config['app.key']), 'app key must match (cookie encryption)');
  const config = { ...loaded.config, 'app.key': appKey, 'auth.hash_key': appKey };
  assert.equal(String(config['session.cookie']), String(oracle.config['session.cookie']), 'session cookie name must match');

  const { out: js, encryptor } = await runJs({ ...loaded, config }, oracle.user.password_hash, appKey);
  assert.equal(js.length, STEPS.length);
  assert.equal(oracle.steps.length, STEPS.length);

  const seenSid = new Set();

  for (let i = 0; i < STEPS.length; i += 1) {
    const mine = js[i];
    const php = normPhpStep(oracle.steps[i]);
    const where = `step ${php.label}`;

    // status — on a mismatch the PHP body is the only place the reason lives
    // (a Laravel error page names the exception; the compiled rung carries its
    // own message), so both are printed rather than guessed at.
    assert.equal(
      mine.status,
      php.status,
      `${where}: status\n--- compiled: ${String(mine.body).slice(0, 1200)}\n--- php: ${String(php.body).slice(0, 1200)}`
    );

    // headers (minus date/set-cookie)
    assert.deepEqual(normHeaders(mine.headers), normHeaders(php.headers), `${where}: headers`);
    assert.equal(String(normHeaders(mine.headers)['cache-control']), 'no-cache, private', `${where}: cache-control`);

    // Set-Cookie name + attributes (order preserved)
    assert.deepEqual(
      normCookies(mine.setCookie).map((c) => ({ name: c.name, attrs: c.attrs })),
      normCookies(php.setCookie).map((c) => ({ name: c.name, attrs: c.attrs })),
      `${where}: Set-Cookie name+attributes`
    );

    // session id / CSRF token: random on both sides, 40 chars, same shape.
    // Read them before the body compare so the HTML body can be normalized.
    assert.ok(php.sessionPlain, `${where}: oracle must report session_plain`);
    assert.equal(String(php.sessionPlain).length, 40, `${where}: oracle session id length`);
    assert.equal(String(php.xsrfPlain).length, 40, `${where}: oracle CSRF token length`);
    const jsSid = await jarPlain(encryptor, mine.jar, config['session.cookie']);
    const jsXsrf = await jarPlain(encryptor, mine.jar, 'XSRF-TOKEN');
    assert.equal(String(jsSid).length, 40, `${where}: compiled session id length`);
    assert.equal(String(jsXsrf).length, 40, `${where}: compiled CSRF token length`);
    seenSid.add(jsSid);

    // body — the CSRF token is random on both sides, so compare with each
    // side's OWN token replaced by a placeholder (every other byte must match).
    const ct = String(normHeaders(php.headers)['content-type'] || '');
    if (ct.startsWith('application/json')) {
      assert.deepEqual(normJsonBody(mine.parsed), normJsonBody(php.parsed), `${where}: JSON body`);
    } else {
      assert.equal(normBodyTokens(mine.body, jsXsrf), normBodyTokens(php.body, php.xsrfPlain), `${where}: body`);
    }

    // session row + payload bytes
    const mineRows = mine.rows.map((r) => normRow(r, jsXsrf));
    const phpRows = php.rows.map((r) => normRow(r, php.xsrfPlain));
    assert.equal(mineRows.length, phpRows.length, `${where}: session row count`);
    assert.deepEqual(mineRows, phpRows, `${where}: session rows (payload bytes + columns)`);

    // cookie jar names
    assert.deepEqual([...mine.jar.keys()].sort(), php.jar, `${where}: cookie jar names`);
  }

  // Both sides rotate the session id at least once (login) — guard against the
  // replay silently reusing one id for every step.
  assert.ok(seenSid.size >= 2, 'the compiled session id must rotate during the flow (login/regenerate)');
});
