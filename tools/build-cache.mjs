// tools/build-cache.mjs — content hash for the "nothing changed" fast path.
//
// The build's OUTPUT is a pure function of the app's source, the build tools,
// the registry, the PHP version and a small set of build-affecting environment
// values. Hashing mtimes is not enough: a checkout, a branch switch or a
// formatter can rewrite a file without changing its content, and a copied tree
// can carry old mtimes over new content. Every input below contributes its
// bytes.
//
// Deliberately NOT hashed:
//   - vendor/ wholesale: composer.lock + installed.php are the identity of the
//     dependency graph; hashing thousands of vendor files on every build costs
//     more than the build itself.
//   - node_modules/: package-lock.json + package.json identify it.
//   - storage/, tests/, .cache/, dist/: not inputs to the emitted worker.
//
// The cache is a LOCAL convenience, not a deployment artifact. `--no-cache`
// (or LW_NO_BUILD_CACHE=1) is the escape hatch when an operator changes
// something the key does not model.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { hashFor as vendorLiteHashFor, vendorLiteDir } from './vendor-lite.mjs';

// `public` is copied wholesale into the worker's Static Assets (except
// symlinks), so its bytes are an input too. It also contains the snapshots the
// build writes; those are deterministic for unchanged inputs and the stamp is
// taken after the build, so they do not make the cache self-invalidating.
// `ports/` holds the app's own JS the build imports verbatim (route ports and
// guard ports): its CONTENT is part of the cache key, so editing a port file
// rebuilds instead of serving the previous revision's port.
const APP_DIRS = ['app', 'bootstrap', 'config', 'database', 'routes', 'lang', 'resources/views', 'resources/lang', 'public', 'ports', 'src/ports', 'edge/src/ports'];
const APP_FILES = [
  'composer.json',
  'composer.lock',
  '.env',
  '.env.example',
  'artisan',
  'src/worker.mjs',
  'package.json',
  'vite.config.js',
  'vite.config.ts',
  'vite.config.mjs',
  'vite.config.cjs',
  'tailwind.config.js',
  'tailwind.config.ts',
  'tailwind.config.cjs',
  'postcss.config.js',
  'postcss.config.cjs',
  'public/build/manifest.json',
  'public/build/.vite/manifest.json',
  'public/build/fonts-manifest.json',
  'public/mix-manifest.json',
  // The bindings live here and the readiness verdict reads them (D1/R2/QUEUE
  // notes), so a changed binding must rebuild instead of replaying a stale
  // verdict from the cache.
  'wrangler.jsonc',
  'wrangler.toml',
];
// The worker's own source (`src/worker.mjs`) ships into every artifact; it is
// as much a compiler input as tools/.
const TOOL_DIRS = ['tools', 'compiler', 'kernel', 'bin', 'src'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.cache', '.wrangler', 'coverage', 'tests', 'test', '__tests__']);
// Vite's dev marker is created/restored around a build (build.mjs renames it to
// `hot.edge-build-aside` during prerender and back at the end). Its presence is
// dev-server state, never a build input: hashing it made the stamp written while
// it was aside miss on the very next build once restored. Excluded at every
// depth/public-tree view, including the aside name.
const CACHE_IGNORED_APP_FILES = new Set(['public/hot', 'public/hot.edge-build-aside']);
const ENV_KEYS = [
  'APP_ENV',
  'APP_URL',
  'APP_KEY',
  'APP_DEBUG',
  'DB_CONNECTION',
  'DB_DATABASE',
  'DB_HOST',
  'DB_PORT',
  'DB_USERNAME',
  'CACHE_STORE',
  'CACHE_DRIVER',
  'SESSION_DRIVER',
  'QUEUE_CONNECTION',
  'FILESYSTEM_DISK',
  'MAIL_MAILER',
  'LOG_CHANNEL',
  'LW_APP_ROOT',
  'LW_VENDOR_DIR',
  'LW_CONFIG',
  'LW_PORTS_DIR',
  'LW_ALLOW_SECRET_CONFIG_KEYS',
  'LW_BLADE_JS',
  'LW_CRON_SECRET',
  'NODE_ENV',
];

function makeHasher() {
  const hash = createHash('sha256');
  const stats = { files: 0, bytes: 0 };
  const add = (label, value) => {
    hash.update(String(label));
    hash.update('\0');
    hash.update(value);
    hash.update('\0');
  };
  const isIgnoredAppFile = (_root, file) =>
    CACHE_IGNORED_APP_FILES.has(String(file).replace(/\\/g, '/'));
  const addFile = (root, file) => {
    if (isIgnoredAppFile(root, file)) return;
    const abs = join(root, file);
    if (!existsSync(abs)) return;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    const rel = relative(root, abs).split('\\').join('/');
    add('file:' + rel, readFileSync(abs));
    stats.files++;
    stats.bytes += st.size;
  };
  const addTree = (root, dir) => {
    const abs = join(root, dir);
    if (!existsSync(abs)) return;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;
    const walk = (current) => {
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const rel = relative(root, join(current, ent.name)).split('\\').join('/');
        if (isIgnoredAppFile(root, rel)) continue;
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name)) continue;
          walk(join(current, ent.name));
          continue;
        }
        if (ent.isSymbolicLink()) {
          try {
            add('link:' + rel, readlinkSync(join(current, ent.name)));
          } catch {
            /* unreadable link: ignore */
          }
          continue;
        }
        if (!ent.isFile()) continue;
        addFile(root, rel);
      }
    };
    walk(abs);
  };
  return { add, addFile, addTree, stats, digest: () => hash.digest('hex') };
}

/** The APP_DIRS entry for the app's own code (replaced by the psr-4 walk). */
const CONVENTIONAL_APP_DIR = 'app';

/**
 * The directories `App\` is mapped to in the app's composer.json (PSR-4), as
 * absolute paths. An unreadable/absent composer.json - or a mapping that only
 * names the convention - yields nothing, and the literal `app/` in APP_DIRS
 * stands in.
 */
function appPsr4DeclaredDirs(appDir) {
  const out = [];
  try {
    const composer = JSON.parse(readFileSync(join(appDir, 'composer.json'), 'utf8'));
    const map = (composer.autoload && composer.autoload['psr-4']) || {};
    for (const prefix of ['App\\', 'App']) {
      if (!Object.prototype.hasOwnProperty.call(map, prefix)) continue;
      const val = map[prefix];
      for (const entry of Array.isArray(val) ? val : [val]) {
        if (typeof entry !== 'string' || entry.trim() === '') continue;
        const abs = join(appDir, entry.replace(/[\\/]+$/, ''));
        if (abs !== join(appDir, CONVENTIONAL_APP_DIR) && !out.includes(abs)) out.push(abs);
      }
      if (out.length) break;
    }
  } catch {
    /* no/unreadable composer.json: the conventional `app/` in APP_DIRS stands */
  }
  return out;
}

/**
 * The deterministic vendor-lite identity for an app, or null when the composer
 * metadata cannot be hashed deterministically. `hashFor` itself catches a
 * malformed lockless composer.json with a Date.now() fallback; a cache key must
 * never embed wall-clock state, so validate that input before calling it.
 */
function vendorLiteIdentityHash(appDir) {
  const lockPath = join(appDir, 'composer.lock');
  const jsonPath = join(appDir, 'composer.json');
  if (!existsSync(lockPath) && existsSync(jsonPath)) {
    try {
      JSON.parse(readFileSync(jsonPath, 'utf8'));
    } catch {
      return null;
    }
  }
  return vendorLiteHashFor(appDir);
}

function sameNativePath(a, b) {
  const left = resolve(a).replace(/\\/g, '/');
  const right = resolve(b).replace(/\\/g, '/');
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Which vendor tree the build will boot.
 *
 * `build.mjs` runs the read-time cache check BEFORE `ensureVendorLite`, so an
 * app with no local `vendor/` has `vendorDir === null` at read time and the
 * provisioned cache directory at write time. Resolving the vendor-lite path
 * deterministically (its hash covers the app path, composer metadata and Node
 * version) makes both sides the same identity even when the cache entry does
 * not exist yet. `LW_VENDOR_DIR` accepts either a vendor directory or a project
 * directory containing `vendor/`; both spellings normalise to one vendor root.
 */
function vendorIdentity(appDir, vendorDir) {
  const localVendor = join(appDir, 'vendor');
  const liteHash = vendorLiteIdentityHash(appDir);
  const liteRoot = liteHash ? vendorLiteDir(liteHash) : null;
  if (vendorDir) {
    const dir = resolve(vendorDir);
    if (liteRoot && (sameNativePath(dir, liteRoot) || sameNativePath(dir, join(liteRoot, 'vendor')))) {
      return { kind: 'vendor-lite', liteHash };
    }
    if (!existsSync(join(dir, 'autoload.php')) && existsSync(join(dir, 'vendor', 'autoload.php'))) {
      return { kind: 'vendor', root: join(dir, 'vendor') };
    }
    return { kind: 'vendor', root: dir };
  }
  if (existsSync(join(localVendor, 'autoload.php'))) return { kind: 'vendor', root: localVendor };
  if (liteHash) return { kind: 'vendor-lite', liteHash };
  return { kind: 'vendor', root: localVendor };
}

export function computeBuildCacheKey({
  appDir,
  pkgDir,
  registryPath,
  vendorDir,
  php,
  flags,
  env,
  extraDirs = [],
}) {
  const h = makeHasher();

  h.add('schema', 'laravel-workers/build-cache/v1');
  h.add('php', String((php && php.version) || ''));
  h.add('flags', JSON.stringify(flags || {}));
  const envSlice = {};
  for (const key of ENV_KEYS) {
    if (env && Object.prototype.hasOwnProperty.call(env, key) && env[key] != null) {
      envSlice[key] = String(env[key]);
    }
  }
  h.add('env', JSON.stringify(envSlice));

  if (registryPath && existsSync(registryPath)) {
    h.add('registry', readFileSync(registryPath));
    h.stats.files++;
    try {
      h.stats.bytes += statSync(registryPath).size;
    } catch {
      /* ignore */
    }
  }

  for (const file of APP_FILES) h.addFile(appDir, file);
  for (const dir of APP_DIRS) h.addTree(appDir, dir);
  // `LW_PORTS_DIR` may point the ports OUTSIDE the app (the same env the build
  // reads); those files are still imported verbatim, so hash them too.
  for (const dir of extraDirs || []) {
    if (dir && existsSync(dir)) h.addTree(dir, '.');
  }
  // The app's OWN source tree comes from composer.json's `App\` PSR-4 mapping,
  // not from the literal `app/`: an app that maps `App\` to `src/` (a supported
  // layout) would otherwise never hash its controllers/models, and the fast path
  // would serve a worker built from the previous revision. `appPsr4Dirs()` is the
  // same source of truth the class resolver uses, so the key and the compiler
  // agree on where the app's code lives. `app/` stays in APP_DIRS as the
  // conventional default (also covering an app with no composer.json).
  for (const abs of appPsr4DeclaredDirs(appDir)) {
    const rel = relative(appDir, abs).split('\\').join('/');
    if (!rel || rel.startsWith('..')) continue;
    h.addTree(appDir, rel);
  }

  // Composer's own identity, not the whole vendor tree. Vendor-lite's identity
  // is its content-addressed hash (the entry is written after the read-time
  // check, so its files do not exist yet then); a local/explicit vendor tree
  // hashes its installed metadata + autoloader.
  const vendor = vendorIdentity(appDir, vendorDir);
  if (vendor.kind === 'vendor-lite') {
    h.add('vendor-lite', vendor.liteHash);
  } else {
    for (const file of ['composer/installed.php', 'composer/installed.json', 'autoload.php']) {
      h.addFile(vendor.root, file);
    }
  }

  for (const file of ['build.mjs', 'package.json', 'package-lock.json']) h.addFile(pkgDir, file);
  for (const dir of TOOL_DIRS) h.addTree(pkgDir, dir);

  return { key: h.digest(), files: h.stats.files, bytes: h.stats.bytes };
}

/** Record emitted files so a cache hit can detect an incomplete dist. */
export function listBuildArtifacts(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

export function missingBuildArtifacts(root, files) {
  return files.filter((file) => {
    try {
      return !statSync(join(root, file), { throwIfNoEntry: false })?.isFile();
    } catch {
      return true;
    }
  });
}

/**
 * Content digest of a whole emitted artifact tree. Paths and bytes are hashed
 * in sorted order so the cache hit check can detect tampering/stale files, not
 * just a missing count.
 */
export function hashBuildArtifacts(root, files = listBuildArtifacts(root)) {
  const h = createHash('sha256');
  for (const file of [...files].sort()) {
    const abs = join(root, file);
    let st;
    try {
      st = statSync(abs, { throwIfNoEntry: false });
    } catch {
      return null;
    }
    if (!st || !st.isFile()) return null;
    const bytes = readFileSync(abs);
    h.update(file);
    h.update('\0');
    h.update(String(bytes.length));
    h.update('\0');
    h.update(bytes);
    h.update('\0');
  }
  return h.digest('hex');
}

/**
 * Validate an emitted dist tree against a persisted build stamp.
 * Returns `{ ok, reason?, missing?, extra? }`; any content difference from the
 * recorded digest is a mismatch and forces a rebuild.
 */
export function verifyBuildArtifacts(root, stamp) {
  const expected = Array.isArray(stamp?.artifacts) ? [...stamp.artifacts].map(String) : null;
  if (!expected || expected.length === 0) return { ok: false, reason: 'stamp carries no artifact list' };
  let actual;
  try {
    actual = listBuildArtifacts(root);
  } catch (e) {
    return { ok: false, reason: `dist is unreadable (${e.message || e})` };
  }
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missing = expected.filter((f) => !actualSet.has(f));
  const extra = actual.filter((f) => !expectedSet.has(f));
  if (missing.length || extra.length) {
    return {
      ok: false,
      reason:
        (missing.length ? `missing ${missing.length} artifact(s): ${missing.slice(0, 5).join(', ')}` : '') +
        (missing.length && extra.length ? '; ' : '') +
        (extra.length ? `unexpected ${extra.length} artifact(s): ${extra.slice(0, 5).join(', ')}` : ''),
      missing,
      extra,
    };
  }
  if (typeof stamp.artifactDigest !== 'string' || !stamp.artifactDigest) {
    return { ok: false, reason: 'stamp has no artifact content digest' };
  }
  const digest = hashBuildArtifacts(root, actual);
  if (digest !== stamp.artifactDigest) {
    return { ok: false, reason: 'artifact content changed since the stamp (stale or tampered dist)' };
  }
  return { ok: true, files: actual.length, digest };
}
