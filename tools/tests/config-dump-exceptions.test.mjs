// tools/tests/config-dump-exceptions.test.mjs — bootstrap/app.php
// shouldRenderJsonWhen() predicate compilation and build refusal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dumpMjs = resolve(here, '..', 'config-dump.mjs');

function appWithExceptions(body) {
  const app = mkdtempSync(join(tmpdir(), 'lw-cfg-exceptions-'));
  mkdirSync(join(app, 'config'), { recursive: true });
  mkdirSync(join(app, 'bootstrap'), { recursive: true });
  writeFileSync(join(app, 'artisan'), '');
  writeFileSync(join(app, 'config', 'app.php'), '<?php return ["key" => "base64:AAAA"];');
  writeFileSync(
    join(app, 'bootstrap', 'app.php'),
    `<?php
use Illuminate\\Foundation\\Application;
use Illuminate\\Http\\Request;
return Application::configure(basePath: dirname(__DIR__))
    ->withExceptions(function ($exceptions): void {
        ${body}
    })->create();
`
  );
  return app;
}

function run(app) {
  return spawnSync(process.execPath, [dumpMjs], {
    encoding: 'utf8',
    env: {
      ...process.env,
      LW_APP_ROOT: app,
      LW_VENDOR_DIR: '',
      LW_ALLOW_SECRET_CONFIG_KEYS: 'app.key,auth.hash_key',
    },
  });
}

test('config-dump compiles standard shouldRenderJsonWhen OR predicate', () => {
  const app = appWithExceptions(
    "$exceptions->shouldRenderJsonWhen(fn (Request $request) => $request->is('api/*') || $request->expectsJson());"
  );
  try {
    const r = run(app);
    assert.equal(r.status, 0, r.stderr);
    const dump = JSON.parse(r.stdout);
    assert.deepEqual(dump['exceptions.should_render_json'], {
      is: ['api/*'],
      expects_json: true,
      wants_json: false,
    });
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test('config-dump compiles array is() patterns and wantsJson() in a closure body', () => {
  const app = appWithExceptions(
    "$exceptions->shouldRenderJsonWhen(function (Request $r): bool { return $r->is(['api/*', 'admin/*']) || $r->wantsJson(); });"
  );
  try {
    const r = run(app);
    assert.equal(r.status, 0, r.stderr);
    const dump = JSON.parse(r.stdout);
    assert.deepEqual(dump['exceptions.should_render_json'], {
      is: ['api/*', 'admin/*'],
      expects_json: false,
      wants_json: true,
    });
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test('config-dump refuses an unsupported shouldRenderJsonWhen predicate', () => {
  const app = appWithExceptions(
    "$exceptions->shouldRenderJsonWhen(fn (Request $request) => $request->is('api/*') && $request->expectsJson());"
  );
  try {
    const r = run(app);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /shouldRenderJsonWhen/);
    assert.match(r.stderr, /not statically supported/);
    assert.equal(r.stdout, '');
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});
