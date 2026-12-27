// tools/tests/runtime-app-key.test.mjs — the default runtime APP_KEY build path.
//
// A runtime key is a security boundary, not an optional flag: the build must
// (1) null the key in every spelling it emits, (2) keep the key out of ALL dist
// artifacts, and (3) produce a Worker that refuses a request until the
// deployment supplies APP_KEY as a secret binding. `--inline-app-key` is the
// explicit opt-out. The unit tests can prove the helpers; only a real build
// proves the wiring, the emitted config and the secret scan.
//
// The app under test is a TEMP COPY of the oracle app with its route policy and
// routes replaced by an empty route file: /health is answered before any route,
// and no app-specific controller can turn this into a build-parity test. The
// copy's vendor/ is a junction/symlink, so the source app is never modified.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { oracleAppRoot, oracleSkip } from '../../kernel/tests/oracle-app.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILD = path.join(repoRoot, 'build.mjs');
const PHP = process.env.PHP_BIN || 'php';

const APP_ROOT = oracleAppRoot();
const noApp = APP_ROOT ? false : oracleSkip('runtime-app-key.test.mjs');

// A valid Laravel AES-256 key. The raw form (without `base64:`) is the spelling
// people accidentally paste into templates, so both are asserted absent.
const KEY = 'base64:' + randomBytes(32).toString('base64');
const RAW_KEY = KEY.slice('base64:'.length);

const SKIP_DIRS = new Set(['vendor', 'node_modules', 'dist', '.cache', '.git']);
const ROUTES = `<?php

use Illuminate\\Support\\Facades\\Route;

// Empty on purpose: the test exercises the Worker boundary, not a route.
`;

function makeApp() {
  const dir = mkdtempSync(path.join(tmpdir(), 'lw-runtime-key-'));
  cpSync(APP_ROOT, dir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(APP_ROOT, src);
      if (!rel) return true;
      if (SKIP_DIRS.has(rel.split(path.sep)[0])) return false;
      // The source app's route policy names routes this copy does not have.
      return path.basename(src) !== 'registry.json';
    },
  });
  symlinkSync(path.join(APP_ROOT, 'vendor'), path.join(dir, 'vendor'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const routeFile of ['web.php', 'api.php']) {
    if (existsSync(path.join(dir, 'routes', routeFile))) writeFileSync(path.join(dir, 'routes', routeFile), ROUTES);
  }
  // Keep the source app's declared config groups: the copy still compiles the
  // app's classes even with no routes, and a class that reads a group the build
  // was not told to dump fails --strict on an unrelated route. Only the route
  // policy (static/ports/ignore) goes with the replaced route set.
  const registryPath = path.join(APP_ROOT, 'registry.json');
  if (existsSync(registryPath)) {
    const source = JSON.parse(readFileSync(registryPath, 'utf8'));
    writeFileSync(path.join(dir, 'registry.json'), JSON.stringify(source.config ? { config: source.config } : {}, null, 2) + '\n');
  }
  return dir;
}

function build(dir) {
  return spawnSync(process.execPath, [BUILD, '--strict', '--no-cache'], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, APP_KEY: KEY, LW_NO_BUILD_CACHE: '1', PHP_BIN: PHP },
  });
}

function everyDistFile(dir, visit, rel = '') {
  for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const next = path.join(rel, entry.name);
    if (entry.isDirectory()) everyDistFile(dir, visit, next);
    else if (statSync(path.join(dir, next)).isFile()) visit(next);
  }
}

let built;
after(() => {
  if (built) rmSync(built.dir, { recursive: true, force: true });
});

test('the default build emits no key, scans the artifact and requires the binding at runtime', { skip: noApp }, async () => {
  const dir = makeApp();
  built = { dir };

  const first = build(dir);
  const firstLog = `${first.stdout || ''}${first.stderr || ''}`;
  assert.equal(first.status, 0, `the runtime-key build must succeed:\n${firstLog}`);

  const configPath = path.join(dir, 'dist', 'src', 'config.generated.mjs');
  assert.ok(existsSync(configPath), 'the build must emit config.generated.mjs');
  const config = readFileSync(configPath, 'utf8');
  assert.match(config, /requiresAppKeyBinding = true/);
  assert.match(config, /"app\.key":null/);
  assert.match(config, /"auth\.hash_key":null/);
  assert.ok(!config.includes(KEY), 'the emitted config must not contain the key');
  assert.ok(!config.includes(RAW_KEY), 'the emitted config must not contain the raw key');

  // The nested `app` group carries the key too; flattening both dotted keys is
  // not enough. Scan every artifact, including files whose names could carry it.
  everyDistFile(path.join(dir, 'dist'), (file) => {
    const bytes = readFileSync(path.join(dir, 'dist', file));
    const name = path.basename(file);
    assert.ok(!name.includes(KEY) && !name.includes(RAW_KEY), `${file}: secret in filename`);
    assert.ok(!bytes.includes(KEY) && !bytes.includes(RAW_KEY), `${file}: secret in artifact`);
  });

  const worker = await import(pathToFileURL(path.join(dir, 'dist', 'src', 'worker.mjs')).href + `?t=${Date.now()}`);
  const missing = await worker.default.fetch(new Request('https://worker.test/health'), {});
  assert.equal(missing.status, 503, 'without the binding the Worker must refuse the request');
  const present = await worker.default.fetch(new Request('https://worker.test/health'), { APP_KEY: KEY });
  assert.equal(present.status, 200, 'with the binding /health must answer');

  // A file that lands in the artifact with a URL-encoded key must fail the
  // build, not publish the secret. This also proves the scan runs after the
  // copy and checks more than the literal Laravel spelling.
  writeFileSync(path.join(dir, 'public', 'lw-key-leak.txt'), encodeURIComponent(KEY));
  const second = build(dir);
  const secondLog = `${second.stdout || ''}${second.stderr || ''}`;
  assert.notEqual(second.status, 0, 'a build with a leaked key must fail');
  assert.match(secondLog, /APP_KEY/, 'the refusal must name APP_KEY');
  assert.match(secondLog, /lw-key-leak\.txt/, 'the refusal must name the leaking artifact');
});
