<?php

// Shared app-root resolver for the build-time PHP tools.
// Works in both layouts:
//   - npm:    <app>/node_modules/laravel-workers/tools/
//   - legacy: <app>/edge/tools/
// Resolution order: LW_APP_ROOT env (set by build.mjs/bin) -> cwd -> walk-up -> legacy dirname.
//
// LW_VENDOR_DIR decouples "which app" from "which autoloader". A fresh clone has
// no vendor/ but is still a valid Laravel app; with LW_VENDOR_DIR pointing at a
// vendor-lite cache (tools/vendor-lite.mjs) the build can boot it without ever
// running `composer install` in the checkout.

/** Is this directory a Laravel app root? (artisan + bootstrap/app.php) */
function lw_is_app(string $d): bool
{
    return is_file($d . '/artisan') && is_file($d . '/bootstrap/app.php');
}

/** Is a vendor autoloader reachable here (own vendor/ or the override)? */
function lw_has_vendor(string $d): bool
{
    if (is_file($d . '/vendor/autoload.php')) {
        return true;
    }
    $v = getenv('LW_VENDOR_DIR');

    return is_string($v) && $v !== '';
}

function lw_app_root(): string
{
    $env = getenv('LW_APP_ROOT');
    if (is_string($env) && $env !== '') {
        $env = rtrim($env, "/\\");
        if (lw_is_app($env) && lw_has_vendor($env)) {
            return $env;
        }
    }

    $cwd = getcwd();
    if ($cwd !== false && lw_is_app($cwd) && lw_has_vendor($cwd)) {
        return $cwd;
    }

    $dir = __DIR__;
    for ($i = 0; $i < 8; $i++) {
        $dir = dirname($dir);
        if (lw_is_app($dir) && lw_has_vendor($dir)) {
            return $dir;
        }
    }

    $legacy = dirname(__DIR__, 2);
    if (is_file($legacy . '/vendor/autoload.php')) {
        return $legacy;
    }

    fwrite(STDERR, "laravel-workers: cannot locate the Laravel app root.\n");
    fwrite(STDERR, "  Looked for artisan + bootstrap/app.php (and an autoloader) from cwd upward.\n");
    fwrite(STDERR, "  Run this from your Laravel app root, or set LW_APP_ROOT=/path/to/laravel.\n");
    exit(2);
}

/**
 * The autoloader every tool requires.
 *
 * LW_VENDOR_DIR may point at a vendor directory (`<v>/autoload.php`) or at a
 * project directory that contains one (`<v>/vendor/autoload.php`) - both spellings
 * appear in the wild, and guessing wrong is a fatal require.
 */
function lw_vendor_autoload_for(string $appRoot): string
{
    $v = getenv('LW_VENDOR_DIR');
    if (is_string($v) && $v !== '') {
        $base = rtrim($v, "/\\");
        foreach ([$base . '/autoload.php', $base . '/vendor/autoload.php'] as $cand) {
            if (is_file($cand)) {
                return $cand;
            }
        }
        fwrite(STDERR, "laravel-workers: LW_VENDOR_DIR=\"{$v}\" has no autoload.php.\n");
        exit(2);
    }

    $own = rtrim($appRoot, "/\\") . '/vendor/autoload.php';
    if (!is_file($own)) {
        fwrite(STDERR, "laravel-workers: {$own} is missing - run `npx laravel-workers vendor:ensure` in {$appRoot}, or set LW_VENDOR_DIR.\n");
        exit(2);
    }

    return $own;
}

function lw_vendor_autoload(): string
{
    return lw_vendor_autoload_for(lw_app_root());
}

/**
 * Require the resolved autoloader, register the checkout's App\ namespace on it,
 * and boot the app. Used by every tool that needs the full Laravel app (it
 * replaces the previous two-liner: `require lw_vendor_autoload(); $app =
 * require .../bootstrap/app.php`).
 *
 * Why register App\ separately? An LW_VENDOR_DIR points at a vendor-lite cache
 * whose vendor/ only contains packages — the cache has no app/ directory, so the
 * composer-generated autoloader never maps App\* classes. Without this line every
 * `$app->make(...\Kernel::class)` fails. The cache stays pristine; the mapping is
 * registered at boot time from the checkout.
 */
function lw_boot_app(?string $root = null)
{
    $root = $root ?? lw_app_root();
    // Generate and inject APP_KEY if missing. The app cannot boot without a valid
    // key. Setting it in $_ENV / $_SERVER makes `config('app.key')` pick it up
    // at boot time — no need to write the .env file, which keeps the checkout clean.
    // FIXED: putenv('APP_KEY') with no '=' UNSETS the variable and returns true,
    // so `! putenv('APP_KEY')` was never true and no key was ever injected — a
    // checkout without .env then died with MissingAppKeyException. getenv()
    // returns false exactly when the variable is absent.
    if (getenv('APP_KEY') === false || getenv('APP_KEY') === '') {
        $key = 'base64:' . base64_encode(random_bytes(32));
        $_ENV['APP_KEY'] = $key;
        $_SERVER['APP_KEY'] = $key;
        putenv('APP_KEY=' . $key);
    }

    // Vendor-lite provisions a cache OUTSIDE the checkout and Laravel's package
    // auto-discovery reads exactly `<composer vendor dir>/composer/installed.json`
    // (`Illuminate\Foundation\PackageManifest`: `Env::get('COMPOSER_VENDOR_DIR')
    // ?: base_path('vendor')`). Without this line the manifest is built from the
    // app's own absent vendor/ — empty — so EVERY auto-discovered package
    // provider (and its aliases/config/migrations/routes) stays unregistered and
    // the build boots a different application than `php artisan` does: measured
    // 5-37 providers per pilot app. vendor-lite writes that file itself
    // (installedJsonOf() in tools/vendor-lite.mjs); here we point Laravel at it.
    // Only set when LW_VENDOR_DIR is in play, so an app with its own vendor/ is untouched.
    if (!getenv('COMPOSER_VENDOR_DIR')) {
        $lwVendor = getenv('LW_VENDOR_DIR');
        if (is_string($lwVendor) && $lwVendor !== '') {
            $base = rtrim($lwVendor, "/\\");
            if (is_file($base . '/autoload.php')) {
                $base = dirname($base); // LW_VENDOR_DIR pointed straight at vendor/
            }
            $cand = $base . '/vendor';
            if (is_dir($cand)) {
                $_ENV['COMPOSER_VENDOR_DIR'] = $cand;
                $_SERVER['COMPOSER_VENDOR_DIR'] = $cand;
                putenv('COMPOSER_VENDOR_DIR=' . $cand);
            }
        }
    }

    lw_register_app_autoload($root);

    return require $root . '/bootstrap/app.php';
}

/**
 * Require the app's autoloader and map `App\` onto the APP ROOT's own tree.
 *
 * The composer-generated autoloader bakes ABSOLUTE paths at install time, so it
 * maps `App\` to the tree the vendor dir was installed from. That is wrong for
 * two supported layouts: a vendor-lite cache (which has no `app/` at all) and a
 * fixture that symlinks/junctions `vendor/` into a copy of the app. In both, the
 * app root on disk is authoritative and the composer mapping points elsewhere —
 * the class file exists under the root and Composer cannot see it.
 *
 * PSR-4 order makes this safe: composer's loader is registered first and only
 * falls through when its own path has no file, so an app with a matching
 * `vendor/` is untouched.
 */
function lw_register_app_autoload(string $root): void
{
    require_once lw_vendor_autoload_for($root);
    spl_autoload_register(function (string $class) use ($root): void {
        $prefix = 'App\\';
        if (strpos($class, $prefix) !== 0) { return; }
        $rel = str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
        // Read the mapping from composer.json instead of assuming `app/`: a
        // project may map `App\` elsewhere (`"psr-4": {"App\\": "src/"}`), or to
        // several directories (an array, tried in order - composer's behaviour).
        foreach (lw_app_psr4_dirs($root) as $dir) {
            $file = $dir . '/' . $rel;
            if (is_file($file)) { require $file; return; }
        }
    });
}

/**
 * The directories composer maps the `App\` prefix to, as absolute paths, in the
 * order composer declares them. Falls back to `<root>/app` (the skeleton's
 * mapping) when composer.json is absent, unreadable, or declares no `App\`
 * prefix under psr-4.
 */
function lw_app_psr4_dirs(string $root): array
{
    static $cache = [];
    $key = rtrim($root, '/\\');
    if (isset($cache[$key])) { return $cache[$key]; }

    $dirs = [];
    $composerJson = $key . '/composer.json';
    if (is_file($composerJson)) {
        $decoded = json_decode((string) file_get_contents($composerJson), true);
        $map = is_array($decoded) && isset($decoded['autoload']['psr-4']) && is_array($decoded['autoload']['psr-4'])
            ? $decoded['autoload']['psr-4']
            : [];
        // The prefix is spelled "App\\" in JSON (a trailing backslash is escaped);
        // accept the unescaped spelling too for a hand-written file.
        foreach (['App\\', 'App'] as $prefix) {
            if (!array_key_exists($prefix, $map)) { continue; }
            foreach ((array) $map[$prefix] as $dir) {
                if (!is_string($dir) || $dir === '') { continue; }
                $abs = rtrim($key . '/' . trim(str_replace('\\', '/', $dir), '/'), '/');
                if (!in_array($abs, $dirs, true)) { $dirs[] = $abs; }
            }
        }
    }

    if (!$dirs) { $dirs[] = $key . '/app'; }
    return $cache[$key] = $dirs;
}

// ---------------------------------------------------------------------------
// The prelude every PHP oracle in tools/ shares.
//
// Each `php-*-oracle.php` reads one JSON request on stdin, resolves the Laravel
// app root it must boot, and (when the request asks for it) freezes the clock.
// Those three steps were copy-pasted into every oracle and had drifted: the same
// malformed-JSON condition answered "invalid JSON input" with exit 2 in one file
// and "bad input json" with exit 1 in another. One spelling each.
// ---------------------------------------------------------------------------

/** The JSON request on stdin, or a loud exit naming the tool. */
function lw_oracle_input(string $tool): array
{
    $decoded = json_decode((string) stream_get_contents(STDIN), true);
    if (!is_array($decoded)) {
        fwrite(STDERR, "{$tool}: invalid JSON input\n");
        exit(2);
    }

    return $decoded;
}

/**
 * The Laravel app root an oracle must boot: `app_root` from the request, else
 * LW_LARAVEL_APP. Validated, because every oracle boots the real framework and a
 * wrong root would otherwise fail somewhere deep inside Laravel.
 */
function lw_oracle_root(string $tool, array $input): string
{
    $root = $input['app_root'] ?? (getenv('LW_LARAVEL_APP') ?: null);
    $root = is_string($root) ? rtrim($root, "/\\") : '';
    if ($root === '' || !is_file($root . '/bootstrap/app.php') || !lw_has_vendor($root)) {
        fwrite(STDERR, "{$tool}: pass \"app_root\" or set LW_LARAVEL_APP to a Laravel app (a Laravel app root with an autoloader - set LW_VENDOR_DIR to reuse one)\n");
        exit(2);
    }

    return $root;
}

/**
 * Carbon::setTestNow() for a request carrying `freeze_ms`, so a parity run can
 * assert exact expiries. A no-op when the request carries no freeze.
 */
function lw_oracle_freeze(array $input): void
{
    if (isset($input['freeze_ms'])) {
        \Carbon\Carbon::setTestNow(\Carbon\Carbon::createFromTimestamp(((int) $input['freeze_ms']) / 1000));
    }
}

/**
 * The Laravel boot, clock freeze and dedicated sqlite connection shared by the
 * HTTP parity oracles. Keeping the order of the config sets here means one
 * oracle cannot silently boot a differently configured app than the other.
 *
 * @return array{0: mixed, 1: mixed, 2: mixed, 3: string} [$app, $config, $kernel, $dbPath]
 */
function lw_oracle_boot(string $tool, array $input, string $appRoot): array
{
    // Same rule as lw_boot_app: the app root on disk decides where `App\` lives.
    // The oracle's caller already required the autoloader; this adds the
    // root-scoped `App\` mapping, which is what makes an app whose `vendor/` is
    // a junction (the login-flow fixture) boot its OWN controllers.
    lw_register_app_autoload($appRoot);

    $app = require $appRoot . '/bootstrap/app.php';

    lw_oracle_freeze($input);

    $kernel = $app->make(\Illuminate\Contracts\Http\Kernel::class);
    $kernel->bootstrap();

    $config = $app['config'];

    $dbPath = $input['db_path'] ?? ($appRoot . '/' . $tool . '.sqlite');
    if (file_exists($dbPath)) @unlink($dbPath);
    @mkdir(dirname($dbPath), 0777, true);
    touch($dbPath);

    $config->set('database.default', 'lw_http');
    $config->set('database.connections.lw_http', [
        'driver' => 'sqlite',
        'database' => $dbPath,
        'prefix' => '',
        'foreign_key_constraints' => true,
    ]);
    \Illuminate\Support\Facades\DB::purge('lw_http');

    return [$app, $config, $kernel, $dbPath];
}

// ---------------------------------------------------------------------------
// The oracle schema + seed prelude.
//
// Every oracle that boots a session store, an Eloquent user provider or the
// database cache store creates the same tables and seeds the same user row.
// Those blocks were copy-pasted per oracle and had drifted: one built
// `sessions` without the `user_id` index, one seeded a `remember_token` the
// others left null, and one declared `LWOracleUser` with `$timestamps = true`
// (the Eloquent default) while its twin omitted it. The tables below are
// Laravel's stock migrations verbatim; the seed is one row shape with the
// request's overrides on top.
// ---------------------------------------------------------------------------

/**
 * Laravel's stock `sessions` migration on an oracle connection.
 *
 * `$mode`: 'create' (the connection is fresh), 'replace' (drop first — the
 * dedicated sqlite file survives between runs), 'if-missing' (the app's own
 * migrations may already have created it).
 */
function lw_oracle_schema_sessions(string $connection, string $mode = 'create'): void
{
    $schema = \Illuminate\Support\Facades\Schema::connection($connection);
    if ($mode === 'replace') {
        $schema->dropIfExists('sessions');
    } elseif ($mode === 'if-missing' && $schema->hasTable('sessions')) {
        return;
    }

    $schema->create('sessions', function ($table) {
        $table->string('id')->primary();
        $table->foreignId('user_id')->nullable()->index();
        $table->string('ip_address', 45)->nullable();
        $table->text('user_agent')->nullable();
        $table->longText('payload');
        $table->integer('last_activity')->index();
    });
}

/** Laravel's stock `cache` + `cache_locks` migrations (the database store). */
function lw_oracle_schema_cache(string $connection, string $mode = 'create'): void
{
    $schema = \Illuminate\Support\Facades\Schema::connection($connection);
    if ($mode === 'replace') {
        $schema->dropIfExists('cache');
        $schema->dropIfExists('cache_locks');
    }
    if (!($mode === 'if-missing' && $schema->hasTable('cache'))) {
        $schema->create('cache', function ($table) {
            $table->string('key')->primary();
            $table->mediumText('value');
            $table->integer('expiration');
        });
    }
    if (!($mode === 'if-missing' && $schema->hasTable('cache_locks'))) {
        $schema->create('cache_locks', function ($table) {
            $table->string('key')->primary();
            $table->string('owner');
            $table->integer('expiration');
        });
    }
}

/**
 * The `lw_users` table the oracles' own user model reads: the framework's
 * `users` columns, so a real Breeze user model and this one answer the same
 * queries. `$mode` uses the same vocabulary as lw_oracle_schema_sessions().
 */
function lw_oracle_schema_lw_users(string $connection, string $mode = 'create'): void
{
    $schema = \Illuminate\Support\Facades\Schema::connection($connection);
    if ($mode === 'replace') {
        $schema->dropIfExists('lw_users');
    } elseif ($mode === 'if-missing' && $schema->hasTable('lw_users')) {
        return;
    }

    $schema->create('lw_users', function ($table) {
        $table->id();
        $table->string('name')->nullable();
        $table->string('email')->unique();
        $table->timestamp('email_verified_at')->nullable();
        $table->string('password');
        $table->string('remember_token', 100)->nullable();
        $table->timestamps();
    });
}

/**
 * The one user row every oracle seeds: the request's `user` overrides on a
 * fixed shape. `$overrides` wins over the request (the shadow oracle seeds the
 * same identity with a different hash into the app's own `users` table).
 *
 * The password is the request's `password_hash` when it carries one, else a
 * bcrypt of its `password`, else a bcrypt of "secret" — three oracles had
 * spelled that three different ways.
 */
function lw_oracle_user_row(array $input, array $overrides = []): array
{
    $user = $input['user'] ?? [];
    $hash = $user['password_hash']
        ?? password_hash($user['password'] ?? 'secret', PASSWORD_BCRYPT, ['cost' => 12]);

    return array_merge([
        'id' => $user['id'] ?? 1,
        'name' => $user['name'] ?? 'Test User',
        'email' => $user['email'] ?? 'u@example.com',
        'email_verified_at' => null,
        'password' => $hash,
        'remember_token' => $user['remember_token'] ?? null,
        'created_at' => '2026-01-01 00:00:00',
        'updated_at' => '2026-01-01 00:00:00',
    ], $overrides);
}

/** Insert lw_oracle_user_row() into `lw_users` on an oracle connection. */
function lw_oracle_seed_lw_user(string $connection, array $input, array $overrides = []): void
{
    \Illuminate\Support\Facades\DB::connection($connection)
        ->table('lw_users')
        ->insert([lw_oracle_user_row($input, $overrides)]);
}

/**
 * The user model the oracles swap into the auth provider: the framework's own
 * Authenticatable base pointed at the oracle's `lw_users` table.
 *
 * No `$connection` property on purpose — every oracle points
 * `database.default` at its own connection (`lw_auth` or `lw_http`) before this
 * runs, and the model resolves the default, exactly like an app's own User
 * model does. Declared once per process (a conditional declaration inside a
 * function is legal PHP; the guard keeps a second oracle in the same process
 * from re-declaring it).
 */
function lw_oracle_user_model(): void
{
    if (class_exists('LWOracleUser', false)) {
        return;
    }

    class LWOracleUser extends \Illuminate\Foundation\Auth\User
    {
        protected $table = 'lw_users';

        protected $guarded = [];
    }
}
