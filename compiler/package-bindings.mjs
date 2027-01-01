// compiler/package-bindings.mjs — M3: package facade → kernel primitive table.
//
// The Laravel packages whose surface is genuinely a thin HTTP/DB call (a token
// mint, an OAuth exchange, a webhook signature check, a broadcast channel
// auth, an outbound notification POST) map onto the kernel/package primitives
// that already ship (kernel/packages/*.mjs). This table is the single source
// of truth the compiler guard reads: for each facade FQCN it names the rt
// primitive (`rt.<primitive>`), the methods that ARE ported (facade method → the
// primitive's function name), and which of those compile to an `await`-ed call.
//
// Anything a facade method needs that is NOT a thin call (the Cashier billing
// portal, the Socialite driver matrix, Stripe's full SDK, a Notification's mail
// channel) is deliberately ABSENT here, so it still hits the catch-all LW003
// "unknown class/static" and refuses loudly — the same honesty rule the
// STORAGE/SESSION facade guards follow. This is a substitution, not Laravel's
// own implementation; the disclosure lives in the per-package docs.
//
// A binding entry:
//   facade    — the short name as written in source (`Sanctum::...`)
//   fqcn      — the Composer-autoloaded class (`Laravel\Sanctum\Sanctum`), also matched
//   aliases   — historical/alternative FQCN spellings kept for compatibility
//   package   — the Composer package that owns the facade class. A binding is
//               only compiled when that package is installed (or is provided /
//               replaced by an installed package — see readInstalledPackages).
//   primitive — the rt member (`rt.token`) the call compiles to
//   methods   — an OBJECT map: the facade method as written in source -> the
//               primitive function the call compiles to (`rt.token.<fn>(...)`)
//   async     — the primitive function NAMES (the values above) that are async
//               at the edge and must be awaited.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PACKAGE_BINDINGS = [
  {
    facade: 'Sanctum',
    fqcn: 'Laravel\\Sanctum\\Sanctum',
    aliases: ['Laravel\\Sanctum'],
    package: 'laravel/sanctum',
    primitive: 'token',
    methods: {
      create: 'createPersonalAccessToken',
      verify: 'verifyPersonalAccessToken',
      bearer: 'bearerToken',
      random: 'randomString',
    },
    async: ['createPersonalAccessToken', 'verifyPersonalAccessToken'],
  },
  {
    facade: 'Socialite',
    fqcn: 'Laravel\\Socialite\\Facades\\Socialite',
    package: 'laravel/socialite',
    primitive: 'oauth',
    methods: {
      authorizeUrl: 'authorizeUrl',
      verifyState: 'verifyState',
      exchangeCode: 'exchangeCode',
      fetchUser: 'fetchUser',
    },
    async: ['exchangeCode', 'fetchUser'],
  },
  {
    facade: 'Cashier',
    fqcn: 'Laravel\\Cashier\\Cashier',
    package: 'laravel/cashier',
    primitive: 'webhook',
    methods: {
      verifyStripe: 'verifyStripeSignature',
      verifyPaddle: 'verifyPaddleSignature',
      verifyLemon: 'verifyLemonSignature',
      timingSafeEqual: 'timingSafeEqual',
    },
    async: ['verifyStripeSignature', 'verifyPaddleSignature', 'verifyLemonSignature'],
  },
  {
    facade: 'Stripe',
    fqcn: 'Stripe\\Stripe',
    package: 'stripe/stripe-php',
    primitive: 'webhook',
    methods: {
      verifyStripe: 'verifyStripeSignature',
      verifyPaddle: 'verifyPaddleSignature',
      verifyLemon: 'verifyLemonSignature',
      timingSafeEqual: 'timingSafeEqual',
    },
    async: ['verifyStripeSignature', 'verifyPaddleSignature', 'verifyLemonSignature'],
  },
  {
    // Broadcast is part of laravel/framework (the framework package ships the
    // facades and require's illuminate/support); an app without the framework
    // has no Laravel facades at all.
    facade: 'Broadcast',
    fqcn: 'Illuminate\\Support\\Facades\\Broadcast',
    package: 'laravel/framework',
    primitive: 'broadcast',
    methods: {
      isPrivateChannel: 'isPrivateChannel',
      signChannelAuth: 'signChannelAuth',
      presenceAuth: 'presenceAuth',
      buildAuthQueryString: 'buildAuthQueryString',
      verifyChannelAuth: 'verifyChannelAuth',
    },
    async: ['signChannelAuth', 'presenceAuth', 'buildAuthQueryString', 'verifyChannelAuth'],
  },
  {
    // Notification is also a framework facade (the Notification facade lives in
    // illuminate/support, shipped by laravel/framework).
    facade: 'Notification',
    fqcn: 'Illuminate\\Support\\Facades\\Notification',
    package: 'laravel/framework',
    primitive: 'notify',
    methods: {
      normalisePayload: 'normalisePayload',
      jsonPort: 'jsonPort',
      basicAuthHeader: 'basicAuthHeader',
      bearerAuthHeader: 'bearerAuthHeader',
      formUrlEncoded: 'formUrlEncoded',
      multipartForm: 'multipartForm',
      mapProviderResponse: 'mapProviderResponse',
      resolveFetch: 'resolveFetch',
    },
    async: ['mapProviderResponse'],
  },
];

const normalizePackageName = (name) => String(name || '').trim().toLowerCase();

// Platform requirements (`php`, `ext-json`, `lib-icu`, `composer-plugin-api`)
// are not Composer packages: they must never satisfy a package-bound facade.
function isPlatformRequirement(name) {
  const n = normalizePackageName(name);
  return n === 'php' || n === 'composer' || /^php-/.test(n) || /^ext-/.test(n) || /^lib-/.test(n) || /^composer-/.test(n) || n === 'hhvm';
}

/**
 * Normalize any caller-supplied installed-package representation to a Set of
 * lowercase Composer package names (including `replace`/`provide` names).
 *
 * Accepted shapes: a Set/array of names (or `{name}` objects), a Map keyed by
 * name, a plain object map `{ "vendor/pkg": "version" }`, a string, or a
 * descriptor object from readInstalledPackages() `{ packages, source, metadata }`.
 * Returns null when `installed` is undefined (meaning "not supplied").
 */
export function installedPackageSet(installed) {
  if (installed === undefined) return null;
  const out = new Set();
  const addName = (v) => {
    const name = normalizePackageName(v);
    if (name) out.add(name);
  };
  const collect = (value) => {
    if (value === null || value === undefined || value === false) return;
    if (typeof value === 'string') {
      addName(value);
      return;
    }
    if (value instanceof Set) {
      for (const v of value) collect(v);
      return;
    }
    if (Array.isArray(value)) {
      for (const v of value) {
        if (typeof v === 'string') addName(v);
        else if (v && typeof v === 'object') addName(v.name || v.package);
      }
      return;
    }
    if (value instanceof Map) {
      for (const k of value.keys()) {
        if (typeof k === 'string') addName(k);
        else if (k && typeof k === 'object') addName(k.name || k.package);
      }
      return;
    }
    if (typeof value === 'object') {
      if ('packages' in value) {
        collect(value.packages);
        return;
      }
      if ('installed' in value) {
        collect(value.installed);
        return;
      }
      if ('names' in value) {
        collect(value.names);
        return;
      }
      if (typeof value.name === 'string') {
        addName(value.name);
        return;
      }
      if (typeof value.package === 'string') {
        addName(value.package);
        return;
      }
      for (const [k, v] of Object.entries(value)) {
        if (['source', 'metadata', 'path', 'files', 'lockPath'].includes(k)) continue;
        if (v === false || v === null || v === undefined) continue;
        addName(k);
      }
    }
  };
  collect(installed);
  return out;
}

/**
 * Normalize the installed-package option for the compiler gate.
 * - `provided: false` — the caller did not supply metadata (legacy/direct API
 *   use: package bindings keep the historical all-bindings behavior).
 * - `provided: true, known: true` — an explicit set of installed packages
 *   (including replace/provide names); a binding is allowed only when its
 *   owning package is in `packages`.
 * - `provided: true, known: false` — the app has no readable Composer metadata
 *   (installed.json / composer.lock / composer.json); a bound facade reference
 *   is refused with a diagnostic instead of being guessed.
 */
export function normalizeInstalledPackages(installed) {
  if (installed === undefined) {
    return { provided: false, known: true, packages: null, source: null };
  }
  const isDescriptor =
    installed !== null &&
    typeof installed === 'object' &&
    !(installed instanceof Set) &&
    !(installed instanceof Map) &&
    !Array.isArray(installed) &&
    'metadata' in installed;
  if (isDescriptor && installed.metadata === false) {
    return { provided: true, known: false, packages: new Set(), source: installed.source || 'none' };
  }
  return {
    provided: true,
    known: true,
    packages: installedPackageSet(installed) || new Set(),
    source: (isDescriptor && installed.source) || 'provided',
  };
}

/**
 * Build the lookup the transpiler guard uses: both the short facade name and
 * the FQCN key to the same binding, so `Sanctum::create()` and
 * `\Laravel\Sanctum\Sanctum::create()` land on the same primitive. Each entry
 * carries the facade-method → primitive-function map (for the emitted call)
 * and the async set (for the `await`), and the facade-method names that the
 * 'allowed: ...' refusal message lists.
 *
 * `installed` is optional for compatibility with direct/unit callers that do
 * not have Composer metadata: when OMITTED the full table is returned. Every
 * build path and transpile call supplies it explicitly (`{ installed }`), in
 * which case only bindings whose owning Composer package is installed (or
 * provided/replaced by an installed package) are indexed. A descriptor with
 * `metadata: false` yields an empty index.
 */
export function buildPackageBindingIndex(opts = {}) {
  let installed;
  if (opts instanceof Set || Array.isArray(opts) || opts instanceof Map) {
    installed = opts;
  } else if (opts && typeof opts === 'object') {
    if (Object.prototype.hasOwnProperty.call(opts, 'installed')) installed = opts.installed;
    else if ('packages' in opts || 'metadata' in opts) installed = opts;
  }
  const filter = installed !== undefined ? installedPackageSet(installed) || new Set() : null;
  const index = new Map();
  for (const binding of PACKAGE_BINDINGS) {
    if (filter && !filter.has(normalizePackageName(binding.package))) continue;
    const entry = {
      facade: binding.facade,
      fqcn: binding.fqcn,
      package: binding.package,
      primitive: binding.primitive,
      methods: new Map(Object.entries(binding.methods)),
      async: new Set(binding.async),
      allowed: Object.keys(binding.methods),
    };
    index.set(binding.facade, entry);
    index.set(binding.fqcn, entry);
    for (const alias of binding.aliases || []) index.set(alias, entry);
  }
  return index;
}

/**
 * Find the package binding a static class reference names, honoring PHP's
 * `use` resolution:
 * - if `imports` maps the written alias (`Sanctum`, `S`) to another class
 *   (`App\Services\Sanctum`), ONLY that target is matched;
 * - otherwise the written name itself is matched (short facade alias, FQCN with
 *   or without its leading backslash, or a legacy binding FQCN).
 *
 * `imports` may be a plain object (controller.mjs `uses`) or a Map
 * (transpiler/classes/policy imports). Returns the PACKAGE_BINDINGS entry or
 * null. This is the single alias-resolution rule shared by the transpiler
 * guard and controller class filtering.
 */
export function findPackageBinding(name, imports = null) {
  const raw = String(name || '').replace(/^\\/, '');
  if (!raw) return null;
  let mapped = null;
  if (imports instanceof Map) mapped = imports.get(raw);
  else if (imports && typeof imports === 'object') {
    if (Object.prototype.hasOwnProperty.call(imports, raw)) mapped = imports[raw];
  }
  const keys = [mapped ? String(mapped).replace(/^\\/, '') : raw];
  for (const binding of PACKAGE_BINDINGS) {
    const names = [binding.facade, binding.fqcn, ...(binding.aliases || [])];
    if (keys.some((k) => names.includes(k))) return binding;
  }
  return null;
}

// ---- installed package resolution ----------------------------------------

function readJsonFile(path) {
  if (!existsSync(path)) return { ok: false, missing: true, path };
  try {
    return { ok: true, path, value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch (e) {
    return { ok: false, missing: false, path, error: e };
  }
}

function addPackageDeclarations(pkg, out) {
  if (!pkg || typeof pkg !== 'object') return;
  for (const field of ['replace', 'provide']) {
    const decl = pkg[field];
    if (!decl || typeof decl !== 'object' || Array.isArray(decl)) continue;
    for (const key of Object.keys(decl)) {
      const name = normalizePackageName(key);
      if (name) out.add(name);
    }
  }
}

// Composer 2 installed.json: `{ packages: [...], dev: bool, 'dev-package-names': [...] }`.
// Legacy installed.json: a top-level array of package entries. The packages
// listed in `dev-package-names` are NOT production dependencies even when
// they appear in the array (Composer writes all packages there in dev mode).
function packagesFromInstalledJson(data) {
  let entries;
  let devNames = new Set();
  if (Array.isArray(data)) {
    entries = data;
  } else if (data && typeof data === 'object' && Array.isArray(data.packages)) {
    entries = data.packages;
    if (Array.isArray(data['dev-package-names'])) {
      devNames = new Set(data['dev-package-names'].map(normalizePackageName).filter(Boolean));
    }
  } else {
    return null;
  }
  const out = new Set();
  const installedEntries = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.dev === true) continue;
    const name = normalizePackageName(entry.name);
    if (!name || devNames.has(name)) continue;
    out.add(name);
    installedEntries.push(entry);
  }
  for (const entry of installedEntries) addPackageDeclarations(entry, out);
  return out;
}

// composer.lock: ONLY the production `packages` list satisfies a facade.
// `packages-dev` entries (and their replace/provide declarations) never do.
function packagesFromLock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!Array.isArray(data.packages) && !Array.isArray(data['packages-dev'])) return null;
  const out = new Set();
  for (const entry of Array.isArray(data.packages) ? data.packages : []) {
    if (!entry || typeof entry !== 'object') continue;
    const name = normalizePackageName(entry.name);
    if (!name) continue;
    out.add(name);
    addPackageDeclarations(entry, out);
  }
  return out;
}

// If installed.json (the actual installed set) lost the lock's replace/provide
// declarations (some vendor caches keep only names), recover declarations for
// the packages that ARE installed from the production lock entries.
function applyLockDeclarations(packages, lock) {
  if (!lock || typeof lock !== 'object' || !Array.isArray(lock.packages)) return;
  const byName = new Map();
  for (const entry of lock.packages) {
    if (!entry || typeof entry !== 'object') continue;
    const name = normalizePackageName(entry.name);
    if (name && !byName.has(name)) byName.set(name, entry);
  }
  for (const name of [...packages]) {
    const entry = byName.get(name);
    if (entry) addPackageDeclarations(entry, packages);
  }
}

// composer.json fallback: the production `require` set only (`require-dev`
// never satisfies a facade). Root `replace`/`provide` declarations also count
// (the root package is installed by definition).
function packagesFromComposerJson(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const out = new Set();
  const req = data.require && typeof data.require === 'object' ? data.require : {};
  for (const key of Object.keys(req)) {
    if (isPlatformRequirement(key)) continue;
    const name = normalizePackageName(key);
    if (name) out.add(name);
  }
  addPackageDeclarations(data, out);
  return out;
}

/**
 * Read the installed Composer package set for an app, with this precedence:
 *
 *   1. vendor/composer/installed.json — the actual installed set (Composer 2
 *      object or legacy array). Dev packages listed in `dev-package-names` are
 *      excluded. `replace`/`provide` declarations on installed entries are
 *      honored; if the installed.json omits them, production composer.lock
 *      entries for those installed packages fill them in.
 *   2. composer.lock — production `packages` only, never `packages-dev`,
 *      including each entry's `replace`/`provide` declarations.
 *   3. composer.json — production `require` only, never `require-dev`, plus
 *      root `replace`/`provide`; platform requirements (`php`, `ext-*`, ...)
 *      are ignored.
 *   4. none — `{ packages: empty Set, source: 'none', metadata: false }`.
 *      Callers must NOT guess all packages installed: a reference to a
 *      package-bound facade is refused with a diagnostic naming the missing
 *      metadata (while apps that never use a bound facade are unaffected).
 *
 * `vendorDir` is the resolver's vendor root (LW_VENDOR_DIR or `<app>/vendor`);
 * vendor-lite stores its installed set at `<vendorDir>/vendor/composer/...`,
 * so both layouts are checked. Unreadable/malformed metadata is skipped (never
 * crashes the build) and falls through to the next reliable source.
 *
 * Returns `{ packages: Set<string>, source, metadata, path? }`, with package
 * names normalized lowercase and including `replace`/`provide` names as
 * satisfied packages.
 */
export function readInstalledPackages({ appDir, vendorDir } = {}) {
  const installedPaths = [];
  const pushUnique = (list, p) => {
    if (p && !list.includes(p)) list.push(p);
  };
  if (vendorDir) {
    pushUnique(installedPaths, join(vendorDir, 'composer', 'installed.json'));
    pushUnique(installedPaths, join(vendorDir, 'vendor', 'composer', 'installed.json'));
  }
  if (appDir) pushUnique(installedPaths, join(appDir, 'vendor', 'composer', 'installed.json'));

  const lockPaths = [];
  if (appDir) pushUnique(lockPaths, join(appDir, 'composer.lock'));
  if (vendorDir) pushUnique(lockPaths, join(vendorDir, 'composer.lock'));

  const composerJsonPaths = [];
  if (appDir) pushUnique(composerJsonPaths, join(appDir, 'composer.json'));
  if (vendorDir) pushUnique(composerJsonPaths, join(vendorDir, 'composer.json'));

  // 1. installed.json (the real installed set; vendorDir first, then app).
  for (const p of installedPaths) {
    const r = readJsonFile(p);
    if (!r.ok) continue;
    const packages = packagesFromInstalledJson(r.value);
    if (!packages) continue;
    for (const lp of lockPaths) {
      const lr = readJsonFile(lp);
      if (!lr.ok) continue;
      applyLockDeclarations(packages, lr.value);
      break;
    }
    return { packages, source: 'installed.json', metadata: true, path: p };
  }

  // 2. composer.lock (production packages only).
  for (const p of lockPaths) {
    const r = readJsonFile(p);
    if (!r.ok) continue;
    const packages = packagesFromLock(r.value);
    if (!packages) continue;
    return { packages, source: 'composer.lock', metadata: true, path: p };
  }

  // 3. composer.json require fallback.
  for (const p of composerJsonPaths) {
    const r = readJsonFile(p);
    if (!r.ok) continue;
    const packages = packagesFromComposerJson(r.value);
    if (!packages) continue;
    return { packages, source: 'composer.json', metadata: true, path: p };
  }

  // 4. no readable metadata.
  return { packages: new Set(), source: 'none', metadata: false, path: null };
}

export default PACKAGE_BINDINGS;
