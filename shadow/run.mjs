#!/usr/bin/env node
// shadow/run.mjs — the shadow harness: the proof machine.
//
// Boots the *real* Laravel app (PHP 8.3 + sqlite) and the *compiled* worker
// (the dist artifact) and replays the same scenario against both, diffing
// status / headers / body byte-wise.
//
// Usage:
//   node shadow/run.mjs --app <app-root> [--scenarios <file.mjs>] [--build] [--json]
//
//   --app         the Laravel app to compare (must have vendor/ installed)
//   --scenarios   the scenario file (default: shadow/scenarios/<app-name>.mjs)
//   --build       run `build.mjs --strict` in the app first (fail loud)
//   --json        print the machine-readable report (to stderr — see below)
//
//   PHP_BIN                 the PHP binary (default: `php`)
//   LW_SHADOW_MIN_COVERAGE  the byte-identical floor, 0..1 (default: 1). A
//                           non-numeric value is refused rather than silently
//                           disabling the gate; `0` disables it on purpose.
//   LW_SHADOW_MIN_DIVERGENCE_STATUS_COVERAGE
//                           floor for documented divergences whose status is
//                           validated on BOTH sides, 0..1 (default: 0 = off).
//                           Refuses a non-numeric value like the floor above.
//   LW_DBG / LW_DBG_BODY    debug dumps to stderr
//
// A scenario file exports { name, steps, fixtures?, user? }:
//   steps[]    { label, method, uri, jar?, headers?, form?, json?, query?,
//                multipart?, expect?: 'match' | 'diverges', why?,
//                shape?, expectStatus?, expectPhpStatus?, expectJsStatus?,
//                expectHeader?, expectBody? }
//   fixtures[] { sql } — rows inserted before the steps (both sides see them)
//   user       { id, email, password, password_hash? } — the seeded auth user
//   env        { NAME: value } — bindings the WORKER sees (a port that reads a
//              secret, e.g. SEAL_KEY, gets the same value the deployed worker
//              would; PHP reads its own .env). Never commit a real secret here.
//
// A step may carry:
//   shape        true — compare the JSON STRUCTURE (key sets), not the bytes
//   expectStatus the status the step must answer (both sides)
//   expectPhpStatus / expectJsStatus
//                the status EACH side must answer — use both together to
//                prove a documented divergence (PHP 200, worker 422). One
//                alone is enforced but is not a "status-validated" divergence.
//   expectHeader { name: value } headers the step must answer
//   expectBody   a substring the body must contain
//
// Machine-readable output goes to STDERR: the harness's own progress lines and
// the child `build.mjs` share stdout, so `--json` on stdout could never be
// concatenated into a single JSON document (#655).
//
// A step may carry a multipart body:
//   multipart  { fields?: { name: value }, files?: [{ name, filename?, type?, content?, contentBase64? }] }
//   (`content` is the file's bytes as a UTF-8 string; a BINARY file passes its
//   bytes as `contentBase64` instead - a JS string would re-encode every byte
//   >= 0x80. `type` defaults to application/octet-stream, `filename` to the
//   field's name.)
//
// Exit code 0 = every step that is expected to match, matched. A step marked
// `expect: 'diverges'` is reported as a known divergence (it shrinks the
// uncovered list, it does not fail the run).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, copyFileSync, writeFileSync, mkdirSync, statSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { statusExpectations, divergenceStatusCoverage, verdictGates } from './status-expectations.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ORACLE = path.join(ROOT, 'tools', 'php-shadow-oracle.php');
const PHP = process.env.PHP_BIN || 'php';

// #401: Git-Bash/MSYS hands over POSIX-style paths ("/c/Users/..."), which
// `path.resolve` on Windows turns into "<cwd-drive>:\c\Users\..." — the app
// then looks like it "has no vendor/", a misleading error for a valid path.
function toNativePath(p) {
  if (process.platform !== 'win32' || typeof p !== 'string') return p;
  const s0 = p.replace(/\\/g, '/');
  const m = s0.match(/^\/([a-zA-Z])(?:\/|$)/);
  if (m) return path.resolve(`${m[1].toUpperCase()}:/${s0.slice(3)}`);
  return p;
}

const BASE = 'http://localhost';
const FREEZE_S = 1767225600; // 2026-01-01T00:00:00Z
const USER_AGENT = 'laravel-workers-shadow/1.0';
const CLIENT_IP = '127.0.0.1';
// The multipart boundary: a fixed string, never random — the harness must be
// reproducible (the same request, byte for byte, on every run).
const MULTIPART_BOUNDARY = '----lwShadowBoundary';

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { app: null, scenarios: null, build: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') out.app = argv[++i];
    else if (a === '--scenarios') out.scenarios = argv[++i];
    else if (a === '--build') out.build = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error('unknown argument ' + a);
  }
  out.app = out.app || process.env.LW_SHADOW_APP || null;
  return out;
}

// ---------------------------------------------------------------------------
// The D1 shim: node:sqlite (the same binding shape Cloudflare D1 exposes).
// ---------------------------------------------------------------------------

function d1(sqlite) {
  // node:sqlite accepts `?N` numbered placeholders only through a keyed object
  // (`{1: v}`), while raw D1 binds them positionally (`params[N-1]`). Mirror the
  // D1 shim so numbered SQL binds by key instead of throwing "column index out
  // of range".
  const bindArgs = (text, p) => (/\?\d/.test(text)
    ? [Object.fromEntries(p.map((v, i) => [String(i + 1), v]))]
    : p);
  return {
    prepare(sql) {
      let params = [];
      return {
        bind(...p) {
          params = p;
          return this;
        },
        async all() {
          const st = sqlite.prepare(sql);
          const bound = bindArgs(sql, params);
          const rows = params.length ? st.all(...bound) : st.all();
          return { results: rows.map((r) => ({ ...r })) };
        },
        async first() {
          const st = sqlite.prepare(sql);
          const bound = bindArgs(sql, params);
          const row = params.length ? st.get(...bound) : st.get();
          return row ? { ...row } : null;
        },
        async run() {
          const st = sqlite.prepare(sql);
          const bound = bindArgs(sql, params);
          const info = params.length ? st.run(...bound) : st.run();
          return {
            success: true,
            meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid ?? 0) },
          };
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

function parseSetCookie(sc) {
  const [pair, ...attrs] = String(sc).split(';');
  const eq = pair.indexOf('=');
  const rawName = eq === -1 ? pair.trim() : pair.slice(0, eq).trim();
  const rawValue = eq === -1 ? '' : pair.slice(eq + 1).trim();
  // The cookie value is URL-encoded (the base64 padding arrives as %3D).
  const name = safeDecode(rawName);
  const value = safeDecode(rawValue);
  const map = { name, value };
  for (const a of attrs) {
    const i = a.indexOf('=');
    if (i === -1) continue;
    map[a.slice(0, i).trim().toLowerCase()] = a.slice(i + 1).trim();
  }
  return map;
}

function safeDecode(v) {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

// ---------------------------------------------------------------------------
// Comparison helpers
// ---------------------------------------------------------------------------

// Volatile values that can never match between two independent runs.
const VOLATILE_HEADERS = new Set(['date', 'set-cookie']);

function normHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const key = String(name).toLowerCase();
    if (VOLATILE_HEADERS.has(key)) continue;
    out[key] = Array.isArray(value) ? String(value[0]) : String(value);
  }
  return out;
}

// A body is "equal" when the bytes match, or when both sides are JSON with the
// same structure (the volatile values — session ids, CSRF tokens, timestamps —
// are normalised away first). #412: the caller must be able to tell a BYTE
// match from a structural one, so `byte` records which happened.
function bodiesEqual(phpBody, jsBody) {
  if (phpBody === jsBody) return { equal: true, byte: true };
  const a = tryJson(phpBody);
  const b = tryJson(jsBody);
  if (a === null || b === null) return { equal: false, byte: false };
  const na = normaliseVolatile(a);
  const nb = normaliseVolatile(b);
  if (JSON.stringify(na) === JSON.stringify(nb)) return { equal: true, byte: false };
  return { equal: false, byte: false, php: na, js: nb };
}

function tryJson(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return null;
  try {
    const v = JSON.parse(t);
    return typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

// 40-char random-looking strings (session ids, CSRF tokens) and ISO timestamps
// differ between the two runs by construction.
const RANDOMISH = /^[A-Za-z0-9]{32,64}$/;
const TIMESTAMPISH = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;

function normaliseVolatile(value) {
  if (Array.isArray(value)) return value.map(normaliseVolatile);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = normaliseVolatile(value[k]);
    return out;
  }
  if (typeof value === 'string') {
    if (RANDOMISH.test(value)) return '<random>';
    if (TIMESTAMPISH.test(value)) return '<timestamp>';
  }
  return value;
}

// ---------------------------------------------------------------------------
// The PHP side
// ---------------------------------------------------------------------------

function runOracle(appRoot, scenario, dbPath, seedPath) {
  const steps = scenario.steps.map((s) => ({
    label: s.label,
    method: s.method,
    uri: s.uri,
    jar: Boolean(s.jar),
    ...(s.headers ? { headers: s.headers } : {}),
    ...(s.form ? { form: s.form } : {}),
    ...(s.json !== undefined ? { json: s.json } : {}),
    ...(s.query ? { query: s.query } : {}),
    ...(s.multipart ? { multipart: s.multipart } : {}),
  }));
  // The app's own .env is what PHP reads: a dev app leaves APP_ENV=local +
  // APP_DEBUG=true there, and Laravel Boost then injects its browser-logger
  // <script> into every web response (dev tooling no production request sees).
  // The compiled worker boots prod-like, so the oracle runs in production env.
  // The Vite hot file (public/hot) makes @vite emit dev-server URLs a deployed
  // worker never carries: hide it for the render.
  const hotPath = path.join(appRoot, 'public', 'hot');
  const hotBak = hotPath + '.lw-shadow-bak';
  let hotMoved = false;
  if (existsSync(hotPath)) {
    renameSync(hotPath, hotBak);
    hotMoved = true;
  }
  let res;
  try {
    res = spawnSync(PHP, [ORACLE], {
      input: JSON.stringify({
        app_root: appRoot,
        db_path: dbPath,
        seed_path: seedPath,
        freeze_ms: FREEZE_S * 1000,
        migrate: scenario.migrate !== false,
        user: scenario.user || {},
        fixtures: scenario.fixtures || [],
        steps,
      }),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, APP_ENV: 'production', APP_DEBUG: 'false' },
    });
  } finally {
    if (hotMoved) renameSync(hotBak, hotPath);
  }
  if (res.error) {
    throw new Error(`PHP oracle failed to start (${res.error.message}). Install PHP 8.3 or set PHP_BIN.`);
  }
  if (res.status !== 0) {
    throw new Error(`PHP oracle exited ${res.status}:\n${res.stderr}`);
  }
  // The oracle prints its JSON behind a marker: the error renderer (the
  // Symfony error page) writes to the output stream while it renders.
  const marker = '__LW_JSON__';
  const at = res.stdout.lastIndexOf(marker);
  const payload = at === -1 ? res.stdout : res.stdout.slice(at + marker.length);
  return JSON.parse(payload);
}

// ---------------------------------------------------------------------------
// The multipart body
// ---------------------------------------------------------------------------

// A multipart/form-data body, as raw bytes: the kernel parses a multipart
// body only when the body is bytes. The layout is the browser's — CRLF line
// endings, the plain fields first, then the files.
function buildMultipartBody(multipart) {
  const enc = new TextEncoder();
  const chunks = [];
  const push = (text) => chunks.push(enc.encode(text));
  const fields = (multipart && multipart.fields) || {};
  const files = (multipart && multipart.files) || [];
  // The plain form fields.
  for (const [name, value] of Object.entries(fields)) {
    push(`--${MULTIPART_BOUNDARY}\r\n`);
    push(`Content-Disposition: form-data; name="${name}"\r\n\r\n`);
    push(String(value ?? ''));
    push('\r\n');
  }
  // The uploaded files: the content is the file's bytes, as they are.
  for (const file of files) {
    const name = String(file?.name ?? '');
    const filename = String(file?.filename ?? name);
    const type = String(file?.type || 'application/octet-stream');
    push(`--${MULTIPART_BOUNDARY}\r\n`);
    push(`Content-Disposition: form-data; name="${name}"; filename="${filename}"\r\n`);
    push(`Content-Type: ${type}\r\n\r\n`);
    // A binary upload carries its bytes as base64: a JS string cannot hold
    // them unchanged (TextEncoder would re-encode every byte >= 0x80).
    if (file && file.contentBase64 !== undefined) {
      chunks.push(Uint8Array.from(Buffer.from(String(file.contentBase64), 'base64')));
    } else {
      push(String(file?.content ?? ''));
    }
    push('\r\n');
  }
  push(`--${MULTIPART_BOUNDARY}--\r\n`);
  // One buffer: the body the worker receives.
  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  const body = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}

// ---------------------------------------------------------------------------
// The compiled side
// ---------------------------------------------------------------------------

// The default build (`build.mjs --strict`) does NOT embed APP_KEY: the emitted
// config carries `app.key: null` + `requiresAppKeyBinding`, and the deployed
// Worker reads the secret from its `env.APP_KEY` binding. The harness mirrors
// that binding locally: the process environment first, then the app's `.env`
// (which `php artisan key:generate` writes). The raw value keeps any `base64:`
// prefix for config/storage signing; only the cookie encryptor strips it.
class ShadowAppKeyError extends Error {}

function parseDotEnvValue(raw) {
  let v = String(raw ?? '').trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'")) {
    const end = v.indexOf(v[0], 1);
    if (end !== -1) return v.slice(1, end).trim();
  }
  const comment = v.search(/\s#/);
  if (comment !== -1) v = v.slice(0, comment).trim();
  return v;
}

function readDotEnvAppKey(appRoot) {
  const envFile = path.join(appRoot, '.env');
  if (!existsSync(envFile)) return '';
  let key = '';
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = /^(?:export\s+)?APP_KEY\s*=\s*(.*)$/.exec(trimmed);
    if (!m) continue;
    key = parseDotEnvValue(m[1]);
  }
  return key;
}

// A build with `--inline-app-key` carries its own key; a runtime-key build (or
// any config whose app.key is empty) must resolve the same binding the Worker
// requires, with the Worker's own base64: key shape enforced.
function withShadowRuntimeAppKey(appRoot, config, requiresAppKeyBinding) {
  if (!requiresAppKeyBinding && config['app.key']) return config;
  const envFile = path.join(appRoot, '.env');
  const fromEnv = process.env.APP_KEY !== undefined ? String(process.env.APP_KEY).trim() : '';
  const key = fromEnv || readDotEnvAppKey(appRoot);
  const source = fromEnv ? 'process.env.APP_KEY' : envFile;
  if (!key) {
    throw new ShadowAppKeyError(
      `the compiled Worker requires APP_KEY (the runtime secret binding), but none was found: ` +
      `set APP_KEY in the environment or in ${envFile} (php artisan key:generate writes it)`
    );
  }
  if (!/^base64:[A-Za-z0-9+/]{43}=$/.test(key)) {
    throw new ShadowAppKeyError(
      `the compiled Worker requires a valid Laravel AES-256 APP_KEY secret binding ` +
      `(base64: + 44 base64 characters), but ${source} does not hold one; ` +
      `regenerate it with php artisan key:generate and set APP_KEY in the environment or .env`
    );
  }
  return { ...config, 'app.key': key, 'auth.hash_key': key };
}

async function loadDist(appRoot) {
  const u = (p) => pathToFileURL(path.join(appRoot, 'dist', p)).href;
  const { handleHttp } = await import(u('kernel/http.mjs'));
  // The compiled error views, exactly as src/worker.mjs imports them: without
  // this the harness would answer a status-only page where the deployed worker
  // renders Laravel's own error page.
  const { renderErrorView } = await import(u('src/error-renderer.mjs'));
  const { createDatabaseCache } = await import(u('kernel/cache.mjs'));
  const { createCookieEncryptor } = await import(u('kernel/cookies.mjs'));
  const { normalizeTable } = await import(u('kernel/router.mjs'));
  const { createStorage } = await import(u('kernel/storage.mjs'));
  const { createMailer } = await import(u('kernel/mail.mjs'));
  const { routeTable, handlers } = await import(u('src/routes.generated.mjs'));
  const configModule = await import(u('src/config.generated.mjs'));
  const config = withShadowRuntimeAppKey(appRoot, configModule.default, configModule.requiresAppKeyBinding === true);
  const { models } = await import(u('src/models.generated.mjs'));
  // registry.json → "guards": an app driver (Auth::extend) is answered by the
  // app's guard port, exactly as src/worker.mjs passes it. A build without one
  // generated no module — an app with no guard port keeps the plain rung.
  let guardPorts = {};
  try {
    ({ guardPorts } = await import(u('src/guard-ports.generated.mjs')));
  } catch (e) {
    if (e && e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  }
  return { handleHttp, renderErrorView, createDatabaseCache, createCookieEncryptor, normalizeTable, routeTable, handlers, config, models, createMailer, createStorage, guardPorts };
}

// The deploy-time ASSETS binding: `dist/public` served by path. A port that
// renders a prerendered page (`serveStatic(env, '/masuk/index.html')`) reads it
// through `env.ASSETS.fetch(...)`, exactly like the deployed worker.
function assetsBinding(appRoot) {
  const root = path.join(appRoot, 'dist', 'public');
  return {
    async fetch(request) {
      let rel;
      try {
        rel = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response('Not Found', { status: 404 });
      }
      const file = path.join(root, rel);
      if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(readFileSync(file), { status: 200 });
    },
  };
}

function decodePayload(b64) {
  return Buffer.from(String(b64), 'base64').toString('utf8');
}

// The build writes a snapshot to dist/public/<route>/index.html and rewrites
// the absolute URLs to relative ones. The harness applies the same rewrite to
// the live PHP body so the two are comparable.
const ORIGIN_RE = /(?:https?:)?\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//g;

function snapshotFile(appRoot, uri) {
  const clean = String(uri).split('?')[0].replace(/\/+$/, '') || '/';
  const rel = clean === '/' ? 'index.html' : clean.slice(1) + '/index.html';
  const p = path.join(appRoot, 'dist', 'public', rel);
  if (!existsSync(p)) return null;
  return readFileSync(p, 'utf8');
}

function relativise(body) {
  return String(body ?? '').replace(ORIGIN_RE, '/');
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

async function runCompiled(loaded, appRoot, scenario, dbPath) {
  const { handleHttp, renderErrorView, createDatabaseCache, createCookieEncryptor, normalizeTable, routeTable, handlers, config, models, createStorage, createMailer, guardPorts } =
    loaded;
  const { DatabaseSync } = await import('node:sqlite');
  const sqlite = new DatabaseSync(dbPath);
  const db = d1(sqlite);
  if (process.env.LW_DBG) {
    for (const t of ['posts', 'users', 'sessions']) {
      try {
        console.error(`[dbg] js db ${t}: ${JSON.stringify(sqlite.prepare(`SELECT * FROM ${t}`).all()).slice(0, 300)}`);
      } catch (e) {
        console.error(`[dbg] js db ${t}: ${e.message}`);
      }
    }
  }
  const table = normalizeTable(routeTable);
  const cache = createDatabaseCache({ db, config, clock: () => FREEZE_S });
  const encryptor = createCookieEncryptor({
    keyBase64: String(config['app.key'] ?? '').replace(/^base64:/, ''),
    except: config['cookies.except'] ?? [],
  });
  // The object store (the padanan for the app's local disk): no R2 binding here,
  // so the worker would use the D1 blob store - one row per object.
  const storage = createStorage({ d1: db, secret: config['app.key'] });

  const logs = [];
  const jar = new Map();
  let lastToken = null;
  let randSeq = 0;
  const rand = (n) => String.fromCharCode(65 + (randSeq++ % 26)).repeat(n);
  const out = [];

  for (const step of scenario.steps) {
    const headers = { host: 'localhost', 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' };
    for (const [k, v] of Object.entries(step.headers || {})) {
      headers[String(k).toLowerCase()] = v;
    }
    // Only a step that *uses* the jar sends it (a step without it is a separate
    // visitor) — the same rule the PHP oracle follows.
    if (step.jar && jar.size) headers.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

    let body = '';
    if (step.form) {
      const form = {};
      for (const [k, v] of Object.entries(step.form)) form[k] = v === '@token' ? lastToken : v;
      body = new URLSearchParams(form).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    if (step.json !== undefined) {
      body = typeof step.json === 'string' ? step.json : JSON.stringify(step.json);
      headers['content-type'] = 'application/json';
      headers.accept = 'application/json';
    }
    if (step.multipart) {
      // A multipart body: the raw bytes (the kernel parses a multipart body
      // only when the body is bytes) and the boundary that goes with them.
      const fields = {};
      for (const [k, v] of Object.entries(step.multipart.fields || {})) {
        fields[k] = v === '@token' ? lastToken : v;
      }
      body = buildMultipartBody({ ...step.multipart, fields });
      headers['content-type'] = `multipart/form-data; boundary=${MULTIPART_BOUNDARY}`;
    }

    // The query string is part of the request (the oracle sets it on the
    // request, the compiled side gets it in the URL - the same request).
    const stepQuery = step.query ? new URLSearchParams(step.query).toString() : '';
    const url = BASE + (step.uri || '/') + (stepQuery ? '?' + stepQuery : '');
    let res;
    // The mailer (the log transport): the mails this step sent are compared
    // with the mails the real app sent (the fields, not the log line).
    const mail = createMailer({
      transport: (config && config['mail.driver']) || 'log',
      from: (config && config['mail.from.address']) || undefined,
    });
    try {
      res = await handleHttp(
      { method: step.method || 'GET', url, headers, body },
      {
        table,
        handlers,
        config,
        env: { DB: db, ASSETS: assetsBinding(appRoot), ...(scenario.env || {}) },
        db,
        cache,
        storage,
        // The worker hands the mailer down as a service (the kernel puts it in
        // the context the handler gets).
        mail,
        log: (level, message, context) => {
          logs.push({ level, message, context: context ?? null });
          // LW_DBG: the kernel's own log (a 500's exception lands here) is
          // otherwise captured and dropped — the stack is exactly what a
          // mismatch needs.
          if (process.env.LW_DBG) {
            console.error('[dbg] log ' + level + ': ' + message + (context ? ' ' + JSON.stringify(context) : ''));
          }
          return null;
        },
        models,
        guardPorts,
        renderErrorView,
        clock: () => FREEZE_S,
        randomString: rand,
        strRandom: rand,
        clientIp: CLIENT_IP,
      }
      );
    } catch (e) {
      // The worker does not catch an uncaught error either: the platform
      // answers the 500 (workerd's default response). LW_DBG surfaces it so
      // the audit can see the real exception instead of a bare 500.
      if (process.env.LW_DBG) {
        console.error(`[dbg] ${step.label} threw: ${e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n    ') : e}`);
      }
      res = {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: 'Internal Server Error',
        setCookie: [],
        cookies: [],
      };
    }

    // The deployed worker answers HEAD with headers only — the generated
    // template's `toResponse(res, method)` builds `new Response(method === 'HEAD'
    // ? null : res.body, ...)`. handleHttp is the kernel rung BELOW that
    // template, so mirror the rule here rather than compare a body the edge
    // never sends (and PHP never prints).
    if (res && String(step.method || 'GET').toUpperCase() === 'HEAD') res.body = '';
    if (!res) {
      // No compiled handler: the route is served from the *static bundle* (a
      // build-time snapshot). Compare the prerendered file with the live render
      // (the build rewrites absolute URLs to relative ones).
      const snap = snapshotFile(appRoot, step.uri || '/');
      if (snap) {
        out.push({
          label: step.label,
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: snap,
          source: 'snapshot',
        });
        continue;
      }
      // No snapshot for the path: the deployed worker falls through to the
      // ASSETS binding (`src/worker.mjs`: handleHttp -> null, then
      // `env.ASSETS.fetch(request)`), and a path the bundle does not hold
      // answers the PLATFORM's 404 — not the app's `errors/404` view, which PHP
      // renders. Mirroring that here is what makes the divergence provable
      // instead of reported as "no answer": the status is Laravel's 404 and the
      // body is the platform's.
      const asset = assetsBinding(appRoot);
      const assetRes = await asset.fetch(new Request(url));
      const assetBody = await assetRes.text();
      out.push({
        label: step.label,
        status: assetRes.status,
        headers: Object.fromEntries(assetRes.headers),
        body: assetBody,
        // The platform's response, not the app's: compare the body, not headers.
        source: 'asset',
      });
      continue;
    }
    for (const sc of res.setCookie) {
      // Only a step that used the jar may update it (a step without it is a
      // separate visitor) — the same rule the PHP oracle follows.
      if (!step.jar) continue;
      const c = parseSetCookie(sc);
      if (c.value === '' && /expires=/i.test(sc) && /max-age=0/i.test(sc)) jar.delete(c.name);
      else jar.set(c.name, c.value);
    }

    // Resolve the next step's `@token` from the session row the jar points at.
    const sid = await jarPlain(encryptor, jar, config['session.cookie']);
    if (sid != null) {
      const row = sqlite.prepare('SELECT payload FROM sessions WHERE id = ?').get(sid);
      lastToken = rowToken(row) ?? lastToken;
    }
    if (process.env.LW_DBG) {
      console.error(
        `[dbg] ${step.label} -> ${res.status} jar=[${[...jar.keys()].join(',')}] ` +
          `sid=${String(sid).slice(0, 8)} token=${String(lastToken).slice(0, 8)}`
      );
    }

    out.push({
      label: step.label,
      status: res.status,
      headers: res.headers,
      body: res.body,
      // The mails this step sent (the fields, byte for byte - not the log
      // line).
      mails: mail.outbox.map((m) => ({
        from: m.from ?? null,
        to: m.to ?? null,
        cc: m.cc ?? [],
        bcc: m.bcc ?? [],
        replyTo: m.replyTo ?? [],
        subject: m.subject ?? null,
        html: m.html ?? null,
        text: m.text ?? null,
      })),
    });
  }

  sqlite.close();
  return out;
}

async function jarPlain(encryptor, jar, name) {
  const raw = jar.get(name);
  if (raw === undefined) return null;
  const out = await encryptor.decryptRequestCookies({ [name]: raw });
  return out[name];
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.app) {
    console.log(
      'usage: node shadow/run.mjs --app <app-root> [--scenarios <file.mjs>] [--build] [--json]\n' +
        '       (or set LW_SHADOW_APP=<app-root>)'
    );
    process.exit(args.help ? 0 : 2);
  }
  const appRoot = path.resolve(toNativePath(args.app));
  if (!existsSync(path.join(appRoot, 'vendor', 'autoload.php'))) {
  console.error(`shadow: ${appRoot} has no vendor/ - run 'npx laravel-workers vendor:ensure' first (no composer install needed)`);
    process.exit(2);
  }

  const scenarioFile = args.scenarios
    ? path.resolve(args.scenarios)
    : path.join(ROOT, 'shadow', 'scenarios', `${path.basename(appRoot)}.mjs`);
  if (!existsSync(scenarioFile)) {
    console.error(`shadow: no scenario file at ${scenarioFile} — pass --scenarios <file.mjs>`);
    process.exit(2);
  }
  const scenario = (await import(pathToFileURL(scenarioFile).href)).default;

  // Progress lines go to STDERR and are SILENCED under `--json`: the report is
  // then the only thing on either stream, so `node shadow/run.mjs --json 2>&1 | jq .`
  // parses (#655). The child build shares stdout, which is why the report is
  // not on stdout to begin with.
  const progress = (line) => { if (!args.json) process.stderr.write(line + '\n'); };
  if (args.build) {
    progress(`• building ${appRoot} (--strict)`);
    const res = spawnSync(process.execPath, [path.join(ROOT, 'build.mjs'), '--strict'], {
      cwd: appRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (res.status !== 0) {
      console.error(`shadow: the build failed — the compiled side cannot be compared:\n${res.stdout}\n${res.stderr}`);
      process.exit(3);
    }
  }

  // Resolve the compiled side's APP_KEY before the oracle runs: a missing or
  // malformed key is a harness configuration error (naming APP_KEY/.env), not
  // a PHP boot failure or a deep CookieError from createCookieEncryptor.
  let loaded;
  try {
    loaded = await loadDist(appRoot);
  } catch (e) {
    if (e instanceof ShadowAppKeyError) {
      console.error(`shadow: ${e.message}`);
      process.exit(2);
    }
    throw e;
  }

  const work = mkdtempSync(path.join(os.tmpdir(), 'lw-shadow-'));
  const phpDb = path.join(work, 'php.sqlite');
  const seedDb = path.join(work, 'seed.sqlite');
  const jsDb = path.join(work, 'js.sqlite');
  try {
    progress(`• php oracle  (${path.basename(scenarioFile)})`);
    const php = runOracle(appRoot, scenario, phpDb, seedDb);
    // The compiled side starts from the *seed* state (schema + fixtures, before
    // any step ran) — the same rows the oracle saw.
    copyFileSync(seedDb, jsDb);

    progress('• compiled worker');
    const js = await runCompiled(loaded, appRoot, scenario, jsDb);

    const results = [];
    let matched = 0;
    let shaped = 0;
    let structural = 0;
    let diverged = 0;
    let failed = 0;
    for (let i = 0; i < scenario.steps.length; i++) {
      const step = scenario.steps[i];
      const p = php.steps[i] || { status: null, headers: {}, body: '' };
      const j = js[i] || { status: null, headers: {}, body: '' };
      const ph = normHeaders(p.headers);
      const jh = normHeaders(j.headers);
      // A snapshot route is served from the static bundle by the platform, and
      // so is an asset (`/nope` at the edge): the headers are the platform's,
      // not the app's. Only the body is comparable.
      const isSnapshot = j.source === 'snapshot' || j.source === 'asset';
      const headerDiff = isSnapshot
        ? []
        : Object.keys({ ...ph, ...jh }).filter((k) => ph[k] !== jh[k]);
      // A snapshot route is compared against the live render with the origin
      // rewritten to relative URLs (the build does the same).
      const phpBody = j.source === 'snapshot' ? relativise(p.body) : p.body;
      // A step may declare a `shape` (a regex) instead of byte equality — for a
      // body that is random by construction (a bcrypt digest, a session id).
      // Both sides must match the shape; the verdict is then "shape", not
      // "identical".
      // CSRF tokens are random per session by construction: two independent
      // boots can never render the same 40-char token, so a live page with a
      // form would "mismatch" on the token alone. Normalise the hidden
      // `_token` field (and the meta tag) on BOTH sides; any other difference
      // still fails the step. A token-only difference is reported as such and
      // counted as a match (the token is not app output).
      const TOKEN_FIELD = /(name="_token"[^>]*?value=")[A-Za-z0-9]{40}(")/g;
      const TOKEN_META = /(<meta name="csrf-token" content=")[A-Za-z0-9]{40}(")/g;
      const normToken = (v) =>
        String(v ?? '')
          .replace(TOKEN_FIELD, '$1<csrf-token>$2')
          .replace(TOKEN_META, '$1<csrf-token>$2');
      const tokenPresent =
        normToken(phpBody) !== String(phpBody ?? '') || normToken(j.body) !== String(j.body ?? '');
      let body = bodiesEqual(phpBody, j.body);
      let csrfNormalised = false;
      let originRelativised = false;
      // Two deployment artefacts are normalised together, because a prerendered
      // page served through a PORT carries BOTH:
      //   - RELATIVE asset URLs (the built file), where a live PHP render builds
      //     absolute ones from APP_URL;
      //   - the build-time CSRF token, where PHP mints a live one.
      // Neither is app output. Compare the fully normalised pair and report
      // which normalisation was needed; any other byte still fails the step.
      if (!body.equal && j.source !== 'snapshot') {
        const phpRel = relativise(phpBody);
        const normalised = bodiesEqual(normToken(phpRel), normToken(j.body));
        if (normalised.equal) {
          body = normalised;
          originRelativised = phpRel !== String(phpBody ?? '');
          csrfNormalised = tokenPresent;
        }
      }
      if (!body.equal && tokenPresent) {
        const normalised = bodiesEqual(normToken(phpBody), normToken(j.body));
        if (normalised.equal) {
          body = normalised;
          csrfNormalised = true;
        }
      }
      let shapeOk = false;
      if (!body.equal && step.shape) {
        const re = new RegExp(step.shape);
        shapeOk = re.test(String(phpBody ?? '')) && re.test(String(j.body ?? ''));
      }
      const statusOk = p.status === j.status;
      // A step may declare the status both sides must answer (`expectStatus`)
      // or a status PER SIDE (`expectPhpStatus` / `expectJsStatus`). This is
      // what makes a documented divergence *provable*: the bodies of the
      // error pages differ, but the statuses must be the ones the step names.
      const { ok: expectStatusOk, validated: expectStatusValidated } =
        statusExpectations(step, p.status, j.status);
      // A step may declare the headers both sides must carry (`expectHeader`:
      // { name: value }). The 405 carries the Allow header (the methods the URI
      // accepts) - the same list Laravel's router answers.
      let expectHeaderOk = true;
      for (const [name, value] of Object.entries(step.expectHeader || {})) {
        const key = String(name).toLowerCase();
        if (ph[key] !== value || jh[key] !== value) {
          expectHeaderOk = false;
          break;
        }
      }
      // A step may declare the body it expects (`expectBody`: a string the body
      // must contain). It catches the vacuous match: if both sides are broken in
      // the same way (a route that does not exist answers 404 on both), the
      // bodies agree and the step would pass without proving anything.
      const expectBodyOk =
        step.expectBody === undefined ||
        (String(phpBody ?? '').includes(String(step.expectBody)) &&
          String(j.body ?? '').includes(String(step.expectBody)));
      // The mails this step sent: the fields, byte for byte (the log line is
      // NOT compared). A step may declare the mails it expects (expectMails).
      const phpMails = Array.isArray(p.mails) ? p.mails : [];
      const jsMails = Array.isArray(j.mails) ? j.mails : [];
      const mailFields = ['from', 'to', 'cc', 'bcc', 'replyTo', 'subject', 'html', 'text'];
      const mailsEqual =
        phpMails.length === jsMails.length &&
        phpMails.every((m, k) => mailFields.every((f) => String(m[f] ?? '') === String(jsMails[k][f] ?? '')));
      const expectMailsOk =
        step.expectMails === undefined ||
        (phpMails.length === step.expectMails && jsMails.length === step.expectMails);
      const ok =
        statusOk && headerDiff.length === 0 && body.equal && expectBodyOk && expectStatusOk && expectHeaderOk &&
        mailsEqual && expectMailsOk;
      const expected = step.expect || 'match';
      const gates = verdictGates({
        expected, shapeOk, statusOk, headerDiff,
        expectBodyOk, expectStatusOk, expectHeaderOk, expectMailsOk,
      });
      let verdict;
      if (ok) {
        // #412: `body.equal` is true for a BYTE match AND for a JSON-structural
        // one (volatile values normalised away) — but "byte-identical" must
        // only count the former.
        if (body.byte) {
          verdict = expected === 'diverges' ? 'MATCHED (expected a divergence)' : 'match';
        } else {
          verdict = expected === 'diverges' ? 'MATCHED (expected a divergence)' : 'match (json-equivalent)';
          structural++;
        }
        matched++;
      } else if (gates.shapeVerified) {
        // The body is random by construction (a bcrypt digest): both sides match
        // the declared shape AND every declared status/header/mail expectation,
        // so the step is verified — but not byte-identical.
        verdict = 'shape';
        shaped++;
        matched++;
      } else if (gates.knownDivergence) {
        // A known divergence: the bodies differ (a Laravel framework asset),
        // but the status and the declared headers are the ones Laravel answers,
        // and any declared body/mail expectations still hold.
        verdict = 'diverges (known)';
        diverged++;
      } else {
        verdict = 'MISMATCH';
        failed++;
      }
      results.push({
        label: step.label,
        csrfNormalised,
        originRelativised,
        method: step.method || 'GET',
        uri: step.uri || '/',
        phpStatus: p.status,
        jsStatus: j.status,
        statusOk,
        expectStatus: step.expectStatus,
        expectPhpStatus: step.expectPhpStatus,
        expectJsStatus: step.expectJsStatus,
        expectStatusValidated,
        expectBodyOk,
        expectBody: step.expectBody ?? null,
        headerDiff: headerDiff.map((k) => ({ name: k, php: ph[k], js: jh[k] })),
        bodyOk: body.equal,
        mailsEqual,
        mailsPhp: phpMails,
        mailsJs: jsMails,
        bodyPhp: body.equal ? undefined : preview(p.body),
        bodyJs: body.equal ? undefined : preview(j.body),
        bodyPhpRaw: phpBody,
        bodyJsRaw: j.body,
        verdict,
        why: step.why || '',
      });
    }

    const statusCoverage = divergenceStatusCoverage(results);
    const report = {
      app: appRoot,
      scenario: scenarioFile,
      total: scenario.steps.length,
      matched,
      shaped,
      structural,
      diverged,
      failed,
      // The byte-identical rate — a shape- or json-structural-verified step is
      // *not* byte-identical.
      //
      // This is STEP coverage of the scenario (the ratio below is taken over
      // `scenario.steps.length`), never CODE coverage: a scenario can report
      // 100% while whole kernel modules never execute. The code-coverage
      // instrument is `node --experimental-test-coverage` (CI: the `coverage`
      // step), not this number.
      coverage: scenario.steps.length ? (matched - shaped - structural) / scenario.steps.length : 1,
      // Every step is accounted for: identical, shape-verified, documented, or
      // unexplained.
      accounted: scenario.steps.length ? (matched + diverged) / scenario.steps.length : 1,
      // Documented divergences whose status is proven on BOTH sides, over all
      // documented divergences. 0/0 is reported as a 0 ratio, not 1.
      divergenceStatusCoverage: statusCoverage,
      results,
    };

    if (args.json) {
      // stderr keeps the report separate from the child build's stdout.
      process.stderr.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      for (const r of results) {
        const mark = r.verdict === 'MISMATCH' ? 'x' : r.verdict.startsWith('diverges') ? '~' : '+';
        console.log(
          `${mark} ${String(r.phpStatus)}/${String(r.jsStatus)} ${r.method} ${r.uri} — ${r.verdict}${
            r.why ? ` (${r.why})` : ''
          }`
        );
        if (r.mailsPhp && r.mailsPhp.length) {
          // The mail proof: the fields the real app sent vs the fields the edge
          // sent (byte for byte - the log line is not compared).
          for (const m of r.mailsPhp) {
            console.log(`    mail: ${JSON.stringify(m)}`);
          }
          console.log(`    mail (edge): ${JSON.stringify(r.mailsJs[0])}`);
        }
        if (r.originRelativised) {
          console.log(`  ~ ${r.label}: absolute asset URLs relativised (a prerendered page served through a port)`);
        }
        if (r.csrfNormalised) {
          console.log(`  ~ ${r.label}: CSRF token normalised (both sides answer a live 40-char token, everything else byte-identical)`);
        }
        if (r.verdict === 'MISMATCH') {
          for (const h of r.headerDiff) console.log(`    header ${h.name}: php=${h.php} js=${h.js}`);
          if (r.expectBody !== null && !r.expectBodyOk) {
            console.log(`    expected the body to contain: ${r.expectBody}`);
          }
          if (!r.bodyOk) {
            if (process.env.LW_DBG_BODY) {
              console.log('    php raw: ' + JSON.stringify(String(r.bodyPhpRaw).slice(0, 200)));
              console.log('    js  raw: ' + JSON.stringify(String(r.bodyJsRaw).slice(0, 200)));
            }
            const d = firstDiffLine(r.bodyPhpRaw, r.bodyJsRaw);
            if (d) {
              console.log(`    body line ${d.line} php: ${d.php}`);
              console.log(`    body line ${d.line}  js: ${d.js}`);
            } else {
              console.log(`    body php: ${r.bodyPhp}`);
              console.log(`    body  js: ${r.bodyJs}`);
            }
          }
        }
      }
      console.log(
        `\nshadow: ${matched - shaped - structural}/${scenario.steps.length} byte-identical, ${shaped} shape-verified, ` +
          `${structural} json-equivalent, ` +
          `${diverged} documented divergence(s), ${failed} unexplained — byte-identical ` +
          `step coverage ${(report.coverage * 100).toFixed(0)}% (accounted ${(report.accounted * 100).toFixed(0)}%) ` +
          `[scenario steps, not code lines]; divergence status validated ` +
          `${statusCoverage.validated}/${statusCoverage.total}`
      );
    }
    // The gate: a run that is "green" only because steps were silently
    // reclassified must fail. `failed === 0` already covers an unexplained
    // step; this adds the coverage floor, so a scenario that stops exercising
    // its app (a route removed, a step made unreachable) cannot pass as
    // "100% accounted". Both rates are ratios of scenario.steps.length, so a
    // floor below 1 is only reachable when steps are shaped/structural or
    // documented divergences; the release gate keeps byte-identical at 100%
    // unless a scenario declares otherwise. LW_SHADOW_MIN_COVERAGE overrides.
    // `Number('typo')` is NaN, and `!Number.isFinite(NaN)` used to DISABLE the
    // floor in silence — a mistyped variable turned the release gate off (#653).
    // An unset variable keeps the default (1); anything else must be a finite
    // number in 0..1.
    const rawFloor = process.env.LW_SHADOW_MIN_COVERAGE;
    let minCoverage = 1;
    if (rawFloor !== undefined && rawFloor !== '') {
      minCoverage = Number(rawFloor);
      if (!Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 1) {
        process.stderr.write(
          `shadow FAILED: LW_SHADOW_MIN_COVERAGE must be a number in 0..1 (got ${JSON.stringify(rawFloor)})\n`
        );
        process.exit(2);
      }
    }
    const coverageOk = report.coverage >= minCoverage;
    if (!coverageOk) {
      process.stderr.write(
        `shadow FAILED: byte-identical step coverage ${(report.coverage * 100).toFixed(0)}% (scenario steps, not code lines) is below the floor ` +
          `${(minCoverage * 100).toFixed(0)}% — ${shaped} shape-verified, ${structural} json-equivalent, ` +
          `${diverged} documented divergence(s)\n`,
      );
    }
    // A documented divergence with no status expectation is only "explained",
    // not proven: the bodies differ and nothing pins the statuses. This
    // SEPARATE floor is off by default (0); a typo is refused rather than
    // silently disabling it, exactly like LW_SHADOW_MIN_COVERAGE above.
    const rawStatusFloor = process.env.LW_SHADOW_MIN_DIVERGENCE_STATUS_COVERAGE;
    let minStatusCoverage = 0;
    if (rawStatusFloor !== undefined && rawStatusFloor !== '') {
      minStatusCoverage = Number(rawStatusFloor);
      if (!Number.isFinite(minStatusCoverage) || minStatusCoverage < 0 || minStatusCoverage > 1) {
        process.stderr.write(
          `shadow FAILED: LW_SHADOW_MIN_DIVERGENCE_STATUS_COVERAGE must be a number in 0..1 (got ${JSON.stringify(rawStatusFloor)})\n`
        );
        process.exit(2);
      }
    }
    const statusCoverageOk = statusCoverage.ratio >= minStatusCoverage;
    if (!statusCoverageOk) {
      process.stderr.write(
        `shadow FAILED: divergence status coverage ${statusCoverage.validated}/${statusCoverage.total} ` +
          `(${(statusCoverage.ratio * 100).toFixed(0)}%) is below the floor ${(minStatusCoverage * 100).toFixed(0)}% ` +
          `(LW_SHADOW_MIN_DIVERGENCE_STATUS_COVERAGE) — a divergence needs expectStatus or BOTH ` +
          `expectPhpStatus/expectJsStatus\n`
      );
    }
    process.exit(failed || !coverageOk || !statusCoverageOk ? 1 : 0);
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* best effort on Windows */
    }
  }
}

function preview(body) {
  const s = String(body ?? '');
  return s.length > 300 ? `${s.slice(0, 300)}… (${s.length} bytes)` : s;
}

// The first line that differs — the useful bit when two HTML pages differ.
function firstDiffLine(a, b) {
  const la = String(a ?? '').split('\n');
  const lb = String(b ?? '').split('\n');
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] !== lb[i]) return { line: i + 1, php: la[i], js: lb[i] };
  }
  return null;
}

await main();
