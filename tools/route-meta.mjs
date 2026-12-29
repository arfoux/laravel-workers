// tools/route-meta.mjs — turn the authoritative PHP route metadata
// (tools/route-meta.php) into the middleware tokens kernel/http.mjs runs.
//
// The static route scan reads route files; it cannot see middleware added by a
// service provider, controller HasMiddleware / #[Middleware] attributes, or the
// real router's group/alias tables. The PHP dump sees all of that. This module
// keeps the normalization pure so it can be pinned by fast unit tests.

/**
 * Route parameter names in a Laravel URI (`{post}`, `{post:slug}`, `{post?}`).
 * Explicit Route::bind() keys use Laravel's snake_case convention.
 * @param {string} uri
 * @returns {string[]}
 */
export function routeParamNames(uri) {
  const out = [];
  const re = /\{!?([^}:?]+)(?::[^}?]+)?\??\}/g;
  let m;
  while ((m = re.exec(String(uri || '')))) {
    const name = String(m[1]).trim();
    if (name) out.push(name);
  }
  return out;
}

/**
 * Explicit Route::bind() binders a route parameter would hit. The compiled
 * edge only implements implicit id/model binding, so any overlap must fail
 * closed (the build names the parameter + route) instead of falling back to
 * implicit binding and answering a different record/404 than PHP.
 *
 * @param {Array<{uri:string}|string>} routes
 * @param {string[]} binders
 * @param {(route: {uri:string}) => boolean} [isExempt]
 * @returns {Array<{route:string,param:string,binder:string}>}
 */
export function explicitBindingConflicts(routes, binders, isExempt = () => false) {
  const binderList = (Array.isArray(binders) ? binders : [])
    .map((b) => String(b || '').trim().replace(/-/g, '_'))
    .filter(Boolean);
  if (!binderList.length) return [];
  const binderSet = new Set(binderList);
  const out = [];
  for (const entry of Array.isArray(routes) ? routes : []) {
    const route = typeof entry === 'string' ? { uri: entry } : entry;
    if (!route || !route.uri || isExempt(route)) continue;
    for (const param of [...routeParamNames(route.uri), ...routeParamNames(route.domain)]) {
      const key = param.replace(/-/g, '_');
      if (binderSet.has(key)) out.push({ route: String(route.uri), param, binder: key });
    }
  }
  return out;
}

export const WEB_STOCK = [
  'Illuminate\\Cookie\\Middleware\\EncryptCookies',
  'Illuminate\\Cookie\\Middleware\\AddQueuedCookiesToResponse',
  'Illuminate\\Session\\Middleware\\StartSession',
  'Illuminate\\View\\Middleware\\ShareErrorsFromSession',
  '__csrf__',
  'Illuminate\\Routing\\Middleware\\SubstituteBindings',
];

const CSRF_CLASSES = new Set([
  'Illuminate\\Foundation\\Http\\Middleware\\PreventRequestForgery',
  'Illuminate\\Foundation\\Http\\Middleware\\ValidateCsrfToken',
  'Illuminate\\Foundation\\Http\\Middleware\\VerifyCsrfToken',
]);

const CLASS_TOKENS = new Map([
  ['Illuminate\\Auth\\Middleware\\Authenticate', 'auth'],
  ['Illuminate\\Auth\\Middleware\\AuthenticateWithBasicAuth', 'auth.basic'],
  ['Illuminate\\Auth\\Middleware\\RedirectIfAuthenticated', 'guest'],
  ['Illuminate\\Routing\\Middleware\\ThrottleRequests', 'throttle'],
  ['Illuminate\\Routing\\Middleware\\SubstituteBindings', 'substitute_bindings'],
  ['Illuminate\\Routing\\Middleware\\ValidateSignature', 'signed'],
  ['Illuminate\\Auth\\Middleware\\EnsureEmailIsVerified', 'verified'],
  ['Illuminate\\Auth\\Middleware\\RequirePassword', 'password.confirm'],
  ['Illuminate\\Auth\\Middleware\\Authorize', 'can'],
  ['Illuminate\\Http\\Middleware\\SetCacheHeaders', 'cache.headers'],
  ['Illuminate\\Session\\Middleware\\AuthenticateSession', 'auth.session'],
  ['Illuminate\\Foundation\\Http\\Middleware\\HandlePrecognitiveRequests', 'precognitive'],
  ['Illuminate\\Http\\Middleware\\HandlePrecognitiveRequests', 'precognitive'],
]);

const SUBSTITUTE_BINDINGS = 'Illuminate\\Routing\\Middleware\\SubstituteBindings';
const WEB_GROUP_SENTINEL = 'web-group-partial';
const API_GROUP_SENTINEL = 'api-group-partial';

function splitLeaf(leaf) {
  const s = String(leaf);
  const i = s.indexOf(':');
  return i === -1 ? { base: s, params: '' } : { base: s.slice(0, i), params: s.slice(i) };
}

function webSlot(base) {
  if (CSRF_CLASSES.has(base)) return 4;
  if (base === SUBSTITUTE_BINDINGS) return 5;
  const i = WEB_STOCK.indexOf(base);
  return i === -1 || i === 5 ? -1 : i;
}

function mapLeaf(leaf) {
  if (leaf === '__closure__') return '__closure__';
  const { base, params } = splitLeaf(leaf);
  const token = CLASS_TOKENS.get(base);
  if (token) return token + params;
  // A short name that is not a class was not resolved by the router's alias
  // table. Prefix it so it cannot accidentally match an honoured token on the
  // compiled side (PHP would fail to instantiate the class).
  if (!base.includes('\\')) return 'unknown:' + leaf;
  return leaf;
}

/**
 * @param {{ raw?: string[], resolved?: string[], excluded?: string[], excludedExpanded?: string[] }} meta
 * @returns {string[]} middleware tokens in Laravel's resolved order, with group
 * markers restored for web/api and unknown/partial middleware left visible so
 * the build can refuse it instead of silently skipping it.
 */
export function normalizeRouteMiddleware(meta) {
  const raw = Array.isArray(meta?.raw) ? meta.raw.map(String) : [];
  const resolved = Array.isArray(meta?.resolved) ? meta.resolved.map(String) : [];
  const excluded = Array.isArray(meta?.excluded) ? meta.excluded.map(String) : [];
  const excludedExpanded = Array.isArray(meta?.excludedExpanded) ? meta.excludedExpanded.map(String) : [];
  const hasRawWeb = raw.includes('web');
  const hasRawApi = raw.includes('api');
  const excludedApiBindings =
    excluded.includes('api') || excluded.includes(SUBSTITUTE_BINDINGS) || excludedExpanded.includes(SUBSTITUTE_BINDINGS);
  const consumed = new Set();
  const labelsAt = new Map();
  const pending = [];
  const addLabel = (index, token) => {
    const list = labelsAt.get(index) || [];
    if (!list.includes(token)) list.push(token);
    labelsAt.set(index, list);
  };

  let substituteIndex = -1;
  const webIndexes = [];
  const webPresent = new Set();
  for (let i = 0; i < resolved.length; i++) {
    const { base } = splitLeaf(resolved[i]);
    if (base === SUBSTITUTE_BINDINGS) substituteIndex = i;
    const slot = webSlot(base);
    if (slot !== -1) {
      webIndexes.push(i);
      webPresent.add(slot);
    }
  }

  // A custom middleware group that contains 'web' (or the stock web classes)
  // resolves to the six stock leaves even when the route's raw list names only
  // the custom group. Detect that from the resolved leaves, not just raw.
  const allStockPresent = WEB_STOCK.every((_, i) => webPresent.has(i));
  if (hasRawWeb || allStockPresent) {
    if (allStockPresent && webIndexes.length > 0) {
      addLabel(webIndexes[0], 'web');
      for (const i of webIndexes) consumed.add(i);
    } else if (hasRawWeb && webIndexes.length > 0) {
      // Missing stock members (removed from the group, or individually
      // withoutMiddleware'd) cannot be represented by the single `web` token:
      // kernel/http.mjs always runs the full stack for `web`. Leave the
      // present stock classes visible (they map to unknown FQCNs below) and
      // add the sentinel so the build names the refusal.
      pending.push(WEB_GROUP_SENTINEL);
    }
    // No stock web leaves remain: the group is empty or wholly excluded, so
    // neither PHP nor the edge runs any web middleware and no `web` token is
    // emitted. Any custom classes left in the group are still in `resolved`
    // and reach the unknown-middleware refusal below.
  }

  if (hasRawApi) {
    if (substituteIndex !== -1 && !excluded.includes('api')) {
      addLabel(substituteIndex, 'api');
      consumed.add(substituteIndex);
    } else if (substituteIndex === -1 && !excludedApiBindings) {
      pending.push(API_GROUP_SENTINEL);
    }
  }

  const tokens = [];
  for (let i = 0; i < resolved.length; i++) {
    const labels = labelsAt.get(i);
    if (labels) {
      // Preserve the raw group order when both markers land on one leaf
      // (web+api share SubstituteBindings in Laravel's uniqueMiddleware).
      if (labels.length > 1) {
        const order = ['web', 'api'];
        labels.sort((a, b) => order.indexOf(a) - order.indexOf(b));
      }
      for (const label of labels) tokens.push(label);
    }
    if (consumed.has(i)) continue;
    // A partial web group must not be silently reduced to the individual
    // middleware that happen to remain; keep the stock leaves visible too.
    if ((hasRawWeb || allStockPresent) && webSlot(splitLeaf(resolved[i]).base) !== -1) {
      tokens.push('unknown:' + resolved[i]);
      continue;
    }
    tokens.push(mapLeaf(resolved[i]));
  }
  for (const sentinel of pending) tokens.push(sentinel);
  return tokens;
}

