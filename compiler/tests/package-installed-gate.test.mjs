// compiler/tests/package-installed-gate.test.mjs — M3 installed-package gate.
//
// A package-bound facade (`Sanctum`, `Socialite`, `Cashier`, `Stripe`,
// `Broadcast`, `Notification`) must only compile when the Composer package that
// owns it is installed. These tests cover:
// - installed-package resolution from installed.json (Composer 2 + legacy),
//   composer.lock (production only, replace/provide honored) and composer.json;
// - the missing-metadata diagnostic (no silent acceptance or crash);
// - controller route + helper and class-listener compilation paths;
// - the controller CLI child process the build spawns (`--installed`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE_BINDINGS,
  buildPackageBindingIndex,
  findPackageBinding,
  normalizeInstalledPackages,
  readInstalledPackages,
} from '../package-bindings.mjs';
import { extractController, emitController } from '../src/controller.mjs';
import { compileClasses } from '../src/classes.mjs';
import { compilePolicies } from '../src/policy.mjs';

const testsDir = dirname(fileURLToPath(import.meta.url));
const controllerBin = join(testsDir, '..', 'bin', 'controller.mjs');

function tempDir(t, prefix = 'lw-pkg-gate-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(dir, rel, value) {
  const file = join(dir, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
  return file;
}

function writeSource(dir, rel, source) {
  const file = join(dir, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source, 'utf8');
  return file;
}

const SANCTUM_CONTROLLER = `<?php
namespace App\\Http\\Controllers;

use Laravel\\Sanctum\\Sanctum;

class AuthController
{
    public function demo()
    {
        $token = Sanctum::create();
        return response()->json(['token' => $token]);
    }
}
`;

const HELPER_CONTROLLER = `<?php
namespace App\\Http\\Controllers;

use Laravel\\Sanctum\\Sanctum;

class AuthController
{
    public function demo()
    {
        return response()->json(['token' => $this->mint()]);
    }

    private function mint()
    {
        return Sanctum::create();
    }
}
`;

const ALIASED_SANCTUM_CONTROLLER = `<?php
namespace App\\Http\\Controllers;

use Laravel\\Sanctum\\Sanctum as S;

class TokenController
{
    public function demo()
    {
        $token = S::create();
        return response()->json(['token' => $token]);
    }
}
`;

function policyDump(file) {
  const param = (name, type) => ({
    name,
    type,
    builtin: false,
    allowsNull: false,
    hasDefault: false,
    default: null,
    defaultOk: true,
    variadic: false,
    byRef: false,
  });
  return {
    globals: { before: 0, after: 0, abilities: [] },
    models: [
      {
        model: 'App\\Models\\Post',
        policy: 'App\\Policies\\PostPolicy',
        file,
        error: null,
        hasMagicCall: false,
        before: null,
        methods: {
          update: {
            name: 'update',
            static: false,
            abstract: false,
            declaringClass: 'App\\Policies\\PostPolicy',
            file,
            guest: false,
            returnType: 'bool',
            returnBuiltin: true,
            returnAllowsNull: false,
            params: [param('user', 'App\\Models\\User'), param('post', 'App\\Models\\Post')],
          },
        },
      },
    ],
  };
}

function emitDemo(source, installed) {
  const meta = { routeParams: [], models: [], views: [] };
  if (installed !== undefined) meta.installedPackages = installed;
  return emitController(source, 'demo', meta);
}

test('binding table maps every facade to its owning Composer package', () => {
  const owner = {
    Sanctum: 'laravel/sanctum',
    Socialite: 'laravel/socialite',
    Cashier: 'laravel/cashier',
    Stripe: 'stripe/stripe-php',
    Broadcast: 'laravel/framework',
    Notification: 'laravel/framework',
  };
  assert.deepEqual(
    PACKAGE_BINDINGS.map((b) => [b.facade, b.package]),
    Object.entries(owner)
  );
});

test('buildPackageBindingIndex: omitted installed keeps legacy full table, explicit set filters', () => {
  const legacy = buildPackageBindingIndex();
  assert.ok(legacy.has('Sanctum'));
  assert.ok(legacy.has('Laravel\\Sanctum\\Sanctum'));
  assert.ok(legacy.has('Laravel\\Sanctum'));
  assert.ok(legacy.has('Broadcast'));

  const onlySanctum = buildPackageBindingIndex({ installed: new Set(['laravel/sanctum']) });
  assert.ok(onlySanctum.has('Sanctum'));
  assert.ok(onlySanctum.has('Laravel\\Sanctum\\Sanctum'));
  assert.ok(!onlySanctum.has('Socialite'));
  assert.ok(!onlySanctum.has('Broadcast'));
  assert.ok(!onlySanctum.has('Notification'));

  assert.equal(buildPackageBindingIndex({ installed: [] }).size, 0);
  assert.equal(buildPackageBindingIndex({ installed: { packages: [], metadata: false } }).size, 0);
  assert.equal(buildPackageBindingIndex({ installed: null }).size, 0);
  assert.ok(buildPackageBindingIndex({ installed: [{ name: 'laravel/sanctum' }] }).has('Sanctum'));
});

test('findPackageBinding honors PHP import aliases: non-bound namespace is not a facade binding', () => {
  assert.equal(findPackageBinding('Sanctum'), PACKAGE_BINDINGS[0]);
  assert.equal(findPackageBinding('\\Laravel\\Sanctum\\Sanctum'), PACKAGE_BINDINGS[0]);
  assert.equal(findPackageBinding('Laravel\\Sanctum'), PACKAGE_BINDINGS[0]);
  assert.equal(
    findPackageBinding('Sanctum', new Map([['Sanctum', 'Laravel\\Sanctum\\Sanctum']])),
    PACKAGE_BINDINGS[0]
  );
  assert.equal(findPackageBinding('Sanctum', new Map([['Sanctum', 'App\\Services\\Sanctum']])), null);
  assert.equal(findPackageBinding('Sanctum', { Sanctum: 'App\\Services\\Sanctum' }), null);
  assert.equal(
    findPackageBinding('Broadcast', { Broadcast: 'Illuminate\\Support\\Facades\\Broadcast' }).facade,
    'Broadcast'
  );
});

test('installed.json (Composer 2): dev packages excluded, replace/provide counted, lock declarations merged', (t) => {
  const app = tempDir(t);
  writeJson(app, 'vendor/composer/installed.json', {
    packages: [
      { name: 'laravel/framework', version: 'v12.0.0' },
      { name: 'acme/bridge', version: '1.0.0' },
      { name: 'laravel/cashier', version: 'v16.0.0' },
    ],
    dev: true,
    'dev-package-names': ['laravel/cashier'],
  });
  // The installed.json here has no replace declarations; the production lock
  // supplies them for the package that IS installed (acme/bridge).
  writeJson(app, 'composer.lock', {
    packages: [
      { name: 'laravel/framework', version: 'v12.0.0' },
      { name: 'acme/bridge', version: '1.0.0', replace: { 'laravel/sanctum': '*' }, provide: { 'laravel/socialite': '*' } },
    ],
    'packages-dev': [{ name: 'laravel/cashier', version: 'v16.0.0' }],
  });
  const resolved = readInstalledPackages({ appDir: app });
  assert.equal(resolved.source, 'installed.json');
  assert.equal(resolved.metadata, true);
  assert.ok(resolved.packages.has('laravel/framework'));
  assert.ok(resolved.packages.has('acme/bridge'));
  assert.ok(resolved.packages.has('laravel/sanctum'), 'replace declaration must satisfy the replaced package');
  assert.ok(resolved.packages.has('laravel/socialite'), 'provide declaration must satisfy the virtual package');
  assert.ok(!resolved.packages.has('laravel/cashier'), 'dev-package-names must exclude the dev package');
});

test('installed.json legacy array format is supported', (t) => {
  const app = tempDir(t);
  writeJson(app, 'vendor/composer/installed.json', [
    { name: 'laravel/sanctum', version: 'v4.0.0' },
    { name: 'laravel/framework', version: 'v12.0.0' },
  ]);
  const resolved = readInstalledPackages({ appDir: app });
  assert.equal(resolved.source, 'installed.json');
  assert.ok(resolved.packages.has('laravel/sanctum'));
  assert.ok(resolved.packages.has('laravel/framework'));
});

test('composer.lock: production packages/replace/provide only; packages-dev never satisfies a facade', (t) => {
  const app = tempDir(t);
  writeJson(app, 'composer.lock', {
    packages: [
      { name: 'laravel/framework', version: 'v12.0.0' },
      { name: 'acme/bridge', version: '1.0.0', replace: { 'laravel/sanctum': '*' } },
      { name: 'acme/provider', version: '1.0.0', provide: { 'laravel/socialite': '*' } },
    ],
    'packages-dev': [
      { name: 'laravel/cashier', version: 'v16.0.0' },
      { name: 'stripe/stripe-php', version: 'v17.0.0' },
      { name: 'acme/dev', version: '1.0.0', provide: { 'laravel/framework': '*' } },
    ],
  });
  const resolved = readInstalledPackages({ appDir: app });
  assert.equal(resolved.source, 'composer.lock');
  assert.ok(resolved.packages.has('laravel/framework'));
  assert.ok(resolved.packages.has('laravel/sanctum'));
  assert.ok(resolved.packages.has('laravel/socialite'));
  assert.ok(!resolved.packages.has('laravel/cashier'));
  assert.ok(!resolved.packages.has('stripe/stripe-php'));
  assert.ok(!resolved.packages.has('acme/dev'));

  const idx = buildPackageBindingIndex({ installed: resolved });
  assert.ok(idx.has('Sanctum'));
  assert.ok(idx.has('Socialite'));
  assert.ok(idx.has('Broadcast'));
  assert.ok(!idx.has('Cashier'));
  assert.ok(!idx.has('Stripe'));
});

test('composer.json fallback: production require only, platform requirements ignored', (t) => {
  const app = tempDir(t);
  writeJson(app, 'composer.json', {
    require: {
      php: '^8.3',
      'ext-json': '*',
      'laravel/framework': '^12.0',
      'laravel/sanctum': '^4.0',
    },
    'require-dev': {
      'stripe/stripe-php': '^17.0',
      'laravel/socialite': '^5.0',
    },
  });
  const resolved = readInstalledPackages({ appDir: app });
  assert.equal(resolved.source, 'composer.json');
  assert.equal(resolved.metadata, true);
  assert.ok(resolved.packages.has('laravel/framework'));
  assert.ok(resolved.packages.has('laravel/sanctum'));
  assert.ok(!resolved.packages.has('stripe/stripe-php'));
  assert.ok(!resolved.packages.has('laravel/socialite'));
  assert.ok(!resolved.packages.has('php'));
  assert.ok(!resolved.packages.has('ext-json'));
});

test('packages-dev in composer.lock does NOT satisfy Sanctum and the build refuses loudly', (t) => {
  const app = tempDir(t);
  writeJson(app, 'composer.lock', {
    packages: [{ name: 'laravel/framework', version: 'v12.0.0' }],
    'packages-dev': [{ name: 'laravel/sanctum', version: 'v4.0.0' }],
  });
  const resolved = readInstalledPackages({ appDir: app });
  assert.ok(!resolved.packages.has('laravel/sanctum'));
  const res = emitDemo(SANCTUM_CONTROLLER, resolved);
  assert.equal(res.code, null);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'LW002');
  assert.match(res.errors[0].message, /Sanctum::create\(\)/);
  assert.match(res.errors[0].message, /laravel\/sanctum/);
  assert.match(res.errors[0].message, /not installed/);
  assert.match(res.errors[0].message, /composer require laravel\/sanctum/);
});

test('Sanctum compiles only when laravel/sanctum is installed', () => {
  const installed = emitDemo(SANCTUM_CONTROLLER, ['laravel/sanctum', 'laravel/framework']);
  assert.deepEqual(installed.errors, []);
  assert.match(installed.code, /rt\.token\.createPersonalAccessToken\(\)/);

  const missing = emitDemo(SANCTUM_CONTROLLER, ['laravel/framework']);
  assert.equal(missing.code, null);
  assert.equal(missing.errors[0].code, 'LW002');
  assert.match(missing.errors[0].message, /Sanctum::create\(\)/);
  assert.match(missing.errors[0].message, /laravel\/sanctum/);
  assert.match(missing.errors[0].message, /composer require laravel\/sanctum/);
  assert.match(missing.errors[0].message, /port handler/);

  // A provided/replaced package satisfies the binding the same way.
  const replaced = emitDemo(SANCTUM_CONTROLLER, { packages: ['acme/bridge', 'laravel/sanctum'], source: 'composer.lock', metadata: true });
  assert.deepEqual(replaced.errors, []);
});

test('fully-qualified Sanctum facade and legacy alias also honor the installed gate', () => {
  const fqcnSource = `<?php
namespace App\\Http\\Controllers;
class AuthController {
    public function demo() {
        return \\Laravel\\Sanctum\\Sanctum::create();
    }
}`;
  assert.deepEqual(emitDemo(fqcnSource, ['laravel/sanctum']).errors, []);
  const missing = emitDemo(fqcnSource, ['laravel/framework']);
  assert.match(missing.errors[0].message, /Sanctum::create\(\)/);
  assert.match(missing.errors[0].message, /laravel\/sanctum/);

  const legacySource = `<?php
namespace App\\Http\\Controllers;
class AuthController {
    public function demo() {
        return \\Laravel\\Sanctum::create();
    }
}`;
  assert.deepEqual(emitDemo(legacySource, ['laravel/sanctum']).errors, []);
});

test('Broadcast and Notification are owned by laravel/framework', () => {
  const broadcastSource = `<?php
namespace App\\Http\\Controllers;
use Illuminate\\Support\\Facades\\Broadcast;
class BroadcastController {
    public function demo() {
        return response()->json(['private' => Broadcast::isPrivateChannel('private-orders')]);
    }
}`;
  assert.deepEqual(emitDemo(broadcastSource, ['laravel/framework']).errors, []);
  const missingBroadcast = emitDemo(broadcastSource, ['laravel/sanctum']);
  assert.equal(missingBroadcast.errors[0].code, 'LW002');
  assert.match(missingBroadcast.errors[0].message, /Broadcast::isPrivateChannel\(\)/);
  assert.match(missingBroadcast.errors[0].message, /laravel\/framework/);

  const notificationSource = `<?php
namespace App\\Http\\Controllers;
use Illuminate\\Support\\Facades\\Notification;
class NotificationController {
    public function demo() {
        return response()->json(Notification::normalisePayload(['title' => 'hi']));
    }
}`;
  assert.deepEqual(emitDemo(notificationSource, ['laravel/framework']).errors, []);
  const missingNotification = emitDemo(notificationSource, ['laravel/sanctum']);
  assert.equal(missingNotification.errors[0].code, 'LW002');
  assert.match(missingNotification.errors[0].message, /Notification::normalisePayload\(\)/);
  assert.match(missingNotification.errors[0].message, /laravel\/framework/);
});

test('a non-bound class imported under a facade short name preserves current refusal', () => {
  const source = `<?php
namespace App\\Http\\Controllers;
use App\\Services\\Sanctum;
class C {
    public function demo() {
        return Sanctum::create();
    }
}`;
  const res = emitDemo(source, ['laravel/sanctum', 'laravel/framework']);
  assert.equal(res.code, null);
  assert.equal(res.errors[0].code, 'LW003');
  assert.match(res.errors[0].message, /App\\Services\\Sanctum is not compiled for this route/);
  assert.doesNotMatch(res.errors[0].message, /laravel\/sanctum/);
  assert.doesNotMatch(res.errors[0].message, /Composer package/);
});

test('helper methods honor the installed gate and name the missing package', () => {
  const installed = emitDemo(HELPER_CONTROLLER, ['laravel/sanctum']);
  assert.deepEqual(installed.errors, []);
  assert.match(installed.code, /rt\.token\.createPersonalAccessToken\(\)/);

  const missing = emitDemo(HELPER_CONTROLLER, ['laravel/framework']);
  assert.equal(missing.code, null);
  assert.match(missing.errors[0].message, /helper mint\(\)/);
  assert.match(missing.errors[0].message, /Sanctum::create\(\)/);
  assert.match(missing.errors[0].message, /laravel\/sanctum/);
});

test('missing Composer metadata refuses a bound facade with a clear diagnostic (not a crash)', (t) => {
  const app = tempDir(t);
  const resolved = readInstalledPackages({ appDir: app });
  assert.equal(resolved.metadata, false);
  assert.equal(resolved.source, 'none');
  assert.equal(resolved.packages.size, 0);

  const res = emitDemo(SANCTUM_CONTROLLER, resolved);
  assert.equal(res.code, null);
  assert.equal(res.errors[0].code, 'LW002');
  assert.match(res.errors[0].message, /Sanctum::create\(\)/);
  assert.match(res.errors[0].message, /laravel\/sanctum/);
  assert.match(res.errors[0].message, /installed package metadata could not be read/);
  assert.match(res.errors[0].message, /composer require laravel\/sanctum/);

  // Apps that never reference a bound facade are unaffected by missing metadata.
  const plain = emitDemo(
    `<?php
namespace App\\Http\\Controllers;
class PlainController {
    public function demo() {
        return response()->json(['ok' => true]);
    }
}`,
    resolved
  );
  assert.deepEqual(plain.errors, []);

  assert.deepEqual(normalizeInstalledPackages(resolved), {
    provided: true,
    known: false,
    packages: new Set(),
    source: 'none',
  });
});

test('legacy callers without installed metadata keep the historical binding behavior', () => {
  const res = emitDemo(SANCTUM_CONTROLLER, undefined);
  assert.equal(res.code, null);
  assert.equal(res.errors[0].code, 'LW003');
  assert.match(res.errors[0].message, /Laravel\\Sanctum\\Sanctum is not compiled for this route/);
});

test('class-listener path threads the installed set into transpilation', (t) => {
  const dir = tempDir(t);
  const file = writeSource(
    dir,
    'IssueToken.php',
    `<?php
namespace App\\Listeners;

use Laravel\\Sanctum\\Sanctum;

class IssueToken
{
    public function handle(): void
    {
        Sanctum::create();
    }
}
`
  );
  const dump = { events: {}, classes: { 'App\\Listeners\\IssueToken': { file } } };
  const opts = { classes: new Set(['App\\Listeners\\IssueToken']) };

  const installed = compileClasses(dump, { ...opts, installed: ['laravel/sanctum'] });
  assert.deepEqual(installed.errors, []);
  assert.match(installed.code, /rt\.token\.createPersonalAccessToken\(\)/);

  const missing = compileClasses(dump, { ...opts, installed: ['laravel/framework'] });
  assert.equal(missing.errors.length, 1);
  assert.match(missing.errors[0].message, /App\\Listeners\\IssueToken::handle\(\)/);
  assert.match(missing.errors[0].message, /Sanctum::create\(\)/);
  assert.match(missing.errors[0].message, /laravel\/sanctum/);
});

test('controller CLI child process receives --installed for extract and emit (the build path)', (t) => {
  const app = tempDir(t);
  const controllerFile = writeSource(app, 'app/Http/Controllers/AuthController.php', SANCTUM_CONTROLLER);
  const installedPath = writeJson(app, 'installed.json', {
    packages: ['laravel/framework'],
    source: 'composer.lock',
    metadata: true,
  });
  assert.ok(existsSync(installedPath));

  // extract --batch --installed filters the bound facade out of the class list
  const jobsPath = writeJson(app, 'jobs.json', [{ file: controllerFile, method: 'demo' }]);
  const extractRun = spawnSync(
    process.execPath,
    [controllerBin, 'extract', '--batch', jobsPath, '--installed', installedPath],
    { cwd: app, encoding: 'utf8' }
  );
  assert.equal(extractRun.status, 0, extractRun.stderr);
  const extracted = JSON.parse(extractRun.stdout);
  assert.equal(extracted[0].ok, true);
  assert.ok(!extracted[0].classes.some((c) => /Sanctum/.test(c.fqcn)));

  // emit with the package missing -> non-zero and a JSON error naming both
  const metaPath = writeJson(app, 'meta.json', { routeParams: [], models: [], views: [] });
  const outMissing = join(app, 'out-missing.mjs');
  const missingRun = spawnSync(
    process.execPath,
    [controllerBin, 'emit', '--file', controllerFile, '--method', 'demo', '--meta', metaPath, '--out', outMissing, '--installed', installedPath],
    { cwd: app, encoding: 'utf8' }
  );
  assert.equal(missingRun.status, 1);
  const missingErrors = JSON.parse(missingRun.stderr);
  assert.equal(missingErrors[0].code, 'LW002');
  assert.match(missingErrors[0].message, /Sanctum::create\(\)/);
  assert.match(missingErrors[0].message, /laravel\/sanctum/);
  assert.equal(existsSync(outMissing), false);

  // emit with laravel/sanctum installed -> success and the compiled call
  const installedWithSanctum = writeJson(app, 'installed-sanctum.json', {
    packages: ['laravel/framework', 'laravel/sanctum'],
    source: 'installed.json',
    metadata: true,
  });
  const outOk = join(app, 'out-ok.mjs');
  const okRun = spawnSync(
    process.execPath,
    [controllerBin, 'emit', '--file', controllerFile, '--method', 'demo', '--meta', metaPath, '--out', outOk, '--installed', installedWithSanctum],
    { cwd: app, encoding: 'utf8' }
  );
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.match(readFileSync(outOk, 'utf8'), /rt\.token\.createPersonalAccessToken\(\)/);
});

test('controller CLI --installed accepts inline JSON too', (t) => {
  const app = tempDir(t);
  const controllerFile = writeSource(app, 'app/Http/Controllers/AuthController.php', SANCTUM_CONTROLLER);
  const metaPath = writeJson(app, 'meta.json', {});
  const outPath = join(app, 'out.mjs');
  const run = spawnSync(
    process.execPath,
    [
      controllerBin,
      'emit',
      '--file', controllerFile,
      '--method', 'demo',
      '--meta', metaPath,
      '--out', outPath,
      '--installed', JSON.stringify(['laravel/sanctum']),
    ],
    { cwd: app, encoding: 'utf8' }
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(readFileSync(outPath, 'utf8'), /rt\.token\.createPersonalAccessToken\(\)/);
});

test('aliased bound facade compiles through emitController and the controller CLI', (t) => {
  const installed = { packages: ['laravel/sanctum', 'laravel/framework'], source: 'installed.json', metadata: true };
  const direct = emitDemo(ALIASED_SANCTUM_CONTROLLER, installed);
  assert.deepEqual(direct.errors, []);
  assert.match(direct.code, /rt\.token\.createPersonalAccessToken\(\)/);

  const missing = emitDemo(ALIASED_SANCTUM_CONTROLLER, ['laravel/framework']);
  assert.equal(missing.code, null);
  assert.equal(missing.errors[0].code, 'LW002');
  assert.match(missing.errors[0].message, /Sanctum::create\(\)/);
  assert.match(missing.errors[0].message, /laravel\/sanctum/);
  assert.match(missing.errors[0].message, /not installed/);

  const app = tempDir(t);
  const controllerFile = writeSource(app, 'app/Http/Controllers/TokenController.php', ALIASED_SANCTUM_CONTROLLER);
  const installedFile = writeJson(app, 'installed.json', installed);

  const extractRun = spawnSync(
    process.execPath,
    [controllerBin, 'extract', '--file', controllerFile, '--method', 'demo', '--installed', installedFile],
    { cwd: app, encoding: 'utf8' }
  );
  assert.equal(extractRun.status, 0, extractRun.stderr);
  const extracted = JSON.parse(extractRun.stdout);
  assert.equal(extracted.ok, true);
  assert.ok(!extracted.classes.some((c) => /Sanctum/.test(c.fqcn)));

  const metaPath = writeJson(app, 'meta.json', { routeParams: [], models: [], views: [] });
  const outPath = join(app, 'out.mjs');
  const run = spawnSync(
    process.execPath,
    [
      controllerBin,
      'emit',
      '--file', controllerFile,
      '--method', 'demo',
      '--meta', metaPath,
      '--out', outPath,
      '--installed', installedFile,
    ],
    { cwd: app, encoding: 'utf8' }
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(readFileSync(outPath, 'utf8'), /rt\.token\.createPersonalAccessToken\(\)/);
});

test('constructor path threads imports and installed metadata for aliased facade calls', (t) => {
  const dir = tempDir(t);
  const file = writeSource(
    dir,
    'TokenThing.php',
    `<?php
namespace App\\Services;

use Laravel\\Sanctum\\Sanctum as S;

class TokenThing
{
    public $token;

    public function __construct()
    {
        $this->token = S::random();
    }

    public function handle(): void
    {
    }
}
`
  );
  const dump = { events: {}, classes: { 'App\\Services\\TokenThing': { file } } };
  const opts = { classes: new Set(['App\\Services\\TokenThing']) };

  const installed = compileClasses(dump, { ...opts, installed: ['laravel/sanctum'] });
  assert.deepEqual(installed.errors, []);
  assert.match(installed.code, /rt\.token\.randomString\(/);

  const missing = compileClasses(dump, { ...opts, installed: ['laravel/framework'] });
  assert.equal(missing.errors.length, 1);
  assert.match(missing.errors[0].message, /constructor of App\\Services\\TokenThing/);
  assert.match(missing.errors[0].message, /Sanctum::random\(\)/);
  assert.match(missing.errors[0].message, /laravel\/sanctum/);
  assert.match(missing.errors[0].message, /not installed/);
});

test('policy compile resolves aliased bound facades and reports the missing package', (t) => {
  const dir = tempDir(t);
  const file = writeSource(
    dir,
    'PostPolicy.php',
    `<?php
namespace App\\Policies;

use App\\Models\\Post;
use App\\Models\\User;
use Laravel\\Sanctum\\Sanctum as S;

class PostPolicy
{
    public function update(User $user, Post $post): bool
    {
        return S::random() !== '';
    }
}
`
  );
  const dump = policyDump(file);
  const baseOpts = {
    models: new Set(['App\\Models\\Post', 'App\\Models\\User']),
    modelAliases: new Set(['Post', 'App\\Models\\Post', 'User', 'App\\Models\\User']),
    modelClassFqcns: {
      Post: 'App\\Models\\Post',
      'App\\Models\\Post': 'App\\Models\\Post',
      User: 'App\\Models\\User',
      'App\\Models\\User': 'App\\Models\\User',
    },
    modelNotCompiled: new Map(),
    userModel: 'App\\Models\\User',
  };

  const installed = compilePolicies(dump, {
    ...baseOpts,
    installed: { packages: ['laravel/sanctum'], source: 'installed.json', metadata: true },
  });
  assert.deepEqual(installed.errors, []);
  assert.match(installed.code, /rt\.token\.randomString\(/);

  const missing = compilePolicies(dump, {
    ...baseOpts,
    installed: { packages: ['laravel/framework'], source: 'installed.json', metadata: true },
  });
  assert.equal(missing.errors.length, 1);
  assert.match(missing.errors[0].message, /App\\Policies\\PostPolicy::update\(\)/);
  assert.match(missing.errors[0].message, /Sanctum::random\(\)/);
  assert.match(missing.errors[0].message, /laravel\/sanctum/);
  assert.match(missing.errors[0].message, /not installed/);
});
