// tools/snapshot-dynamic.mjs — what a PHP action reads at request/build time.
//
// A prerendered snapshot (explicit registry `static` or autoSnapshot) must not
// freeze request/session/auth/DB/header/current-time values into a public
// asset. `routes-dump.mjs` scans the action AST with `scanDynamicAst`; the
// build refuses explicit `static` entries whose action touches those sources.
// Auth/session state is NEVER overridable; a known dynamic source can only
// ship when registry.json explicitly acknowledges it under `staticUnsafe`.

export const DYNAMIC_SOURCES = ['time', 'request', 'headers', 'session', 'auth', 'db'];

const HARD_DENY = new Set(['auth', 'session']);

const TIME_FUNCS = new Set([
  'now', 'today', 'microtime', 'time', 'hrtime', 'date', 'gmdate', 'strtotime',
  'getdate', 'localtime', 'mktime', 'gmmktime', 'timezone_identifiers_list',
]);
const HEADER_FUNCS = new Set(['header', 'headers_list', 'getallheaders', 'apache_request_headers']);
const AUTH_FUNCS = new Set(['auth']);
const SESSION_FUNCS = new Set(['session', 'csrf_token', 'csrf_field', 'method_field', 'old']);
const REQUEST_FUNCS = new Set(['request', 'cookie']);

const QUERY_METHODS = new Set([
  'query', 'count', 'all', 'first', 'firstorFail', 'get', 'find', 'findorfail', 'where',
  'create', 'exists', 'pluck', 'paginate', 'latest', 'oldest', 'orderby', 'updateorcreate',
  'sole', 'value', 'sum', 'avg', 'min', 'max', 'insert', 'update', 'delete', 'destroy',
  'with', 'select', 'wherein', 'wherehas',
]);
const QUERY_METHODS_LOWER = new Set([...QUERY_METHODS].map((m) => m.toLowerCase()));

function normalizeClass(name, imports) {
  let raw = String(name || '').replace(/^\\+/, '');
  if (!raw) return '';
  if (imports && Object.prototype.hasOwnProperty.call(imports, raw.split('\\')[0])) {
    const root = raw.split('\\')[0];
    const mapped = String(imports[root]).replace(/^\\+/, '');
    raw = mapped + raw.slice(root.length);
  }
  return raw;
}

function shortClass(name) {
  return String(name || '').split('\\').pop().toLowerCase();
}

function classCategory(rawName, imports, method, node) {
  const fqcn = normalizeClass(rawName, imports);
  const lower = fqcn.toLowerCase();
  const short = shortClass(fqcn);
  const methodLower = String(method || '').toLowerCase();
  // Eloquent models: resolved/imported namespace under Models, or an
  // unresolved model-shaped class calling a query method.
  if (lower.includes('\\models\\') || /(^|\\)models\\/.test(lower)) return 'db';
  if (lower.startsWith('illuminate\\support\\facades\\db') || short === 'db') return 'db';
  if (lower.startsWith('illuminate\\support\\facades\\cache') || short === 'cache') return 'db';
  if (
    QUERY_METHODS_LOWER.has(methodLower) &&
    node &&
    node.kind === 'staticlookup'
  ) {
    // A bare `Post::count()` with no use import cannot be proven non-model;
    // fail closed as a DB read (Str::random/Response::json are not in the list).
    const knownSafe = new Set(['str', 'response', 'redirect', 'route', 'url', 'view', 'config', 'app', 'lang', 'validator', 'gate', 'policy']);
    if (!knownSafe.has(short)) return 'db';
  }
  if (lower.startsWith('illuminate\\support\\facades\\auth') || short === 'auth') return 'auth';
  if (lower.startsWith('illuminate\\support\\facades\\session') || lower.startsWith('illuminate\\session\\') || short === 'session') return 'session';
  if (lower.startsWith('illuminate\\support\\facades\\request') || lower.startsWith('illuminate\\http\\request') || short === 'request') {
    return methodLower === 'header' || methodLower === 'headers' ? 'headers' : 'request';
  }
  if (
    short === 'carbon' || short === 'carbonimmutable' || short === 'date' ||
    lower.startsWith('carbon\\') || lower.startsWith('illuminate\\support\\carbon') ||
    lower.startsWith('datetime') || short === 'datetime' || short === 'datetimeimmutable'
  ) {
    return 'time';
  }
  return null;
}

function calleeName(what) {
  if (!what || typeof what !== 'object') return null;
  if (what.kind === 'name') return { kind: 'func', name: String(what.name || '').replace(/^\\+/, '') };
  if (what.kind === 'staticlookup' && what.what) {
    const cls = what.what.kind === 'name' ? what.what.name : null;
    const member = what.offset && what.offset.name;
    if (cls) return { kind: 'static', cls: String(cls), member: String(member || '') };
  }
  if (what.kind === 'propertylookup' && what.offset) {
    return { kind: 'method', member: String(what.offset.name || '') };
  }
  return null;
}

function exprText(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.kind === 'name') return String(node.name || '');
  if (node.kind === 'variable') return '$' + String(node.name || '');
  if (node.kind === 'propertylookup') return exprText(node.what) + '->' + String(node.offset?.name || '');
  if (node.kind === 'call') return exprText(node.what) + '()';
  if (node.kind === 'staticlookup') return exprText(node.what) + '::' + String(node.offset?.name || '');
  return '';
}

/**
 * Scan a php-parser AST node (closure body or controller method) and return
 * the sorted unique dynamic source categories it touches.
 *
 * @param {object} node
 * @param {{ imports?: Record<string,string> }} [parsed]
 * @returns {string[]}
 */
export function scanDynamicAst(node, parsed = {}) {
  const imports = parsed && typeof parsed.imports === 'object' ? parsed.imports : {};
  const found = new Set();
  const add = (category) => {
    if (category && DYNAMIC_SOURCES.includes(category)) found.add(category);
  };
  const seen = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) {
      for (const x of n) walk(x);
      return;
    }
    if (n.kind === 'call') {
      const callee = calleeName(n.what);
      if (callee) {
        if (callee.kind === 'func') {
          const name = callee.name.split('\\').pop().toLowerCase();
          if (TIME_FUNCS.has(name)) add('time');
          if (HEADER_FUNCS.has(name)) add('headers');
          if (REQUEST_FUNCS.has(name)) add('request');
          if (SESSION_FUNCS.has(name)) add('session');
          if (AUTH_FUNCS.has(name)) add('auth');
        } else if (callee.kind === 'static') {
          add(classCategory(callee.cls, imports, callee.member, n.what));
          const base = normalizeClass(callee.cls, imports).toLowerCase();
          if (base.includes('carbon') || base === 'date' || base.includes('\\date')) {
            if (String(callee.member).toLowerCase() === 'now' || String(callee.member).toLowerCase() === 'today') add('time');
          }
        } else if (callee.kind === 'method') {
          const member = callee.member.toLowerCase();
          const baseText = exprText(n.what?.what);
          const baseCats = scanDynamicAst(n.what?.what, parsed);
          for (const c of baseCats) add(c);
          if (member === 'header' || member === 'headers') add('headers');
          if (baseText.includes('$request')) add('request');
          if (baseText.includes('$session')) add('session');
          if (baseText.includes('$auth')) add('auth');
          if (member === 'user' || member === 'check' || member === 'guest') {
            if (baseText.includes('$request') || baseText.includes('auth') || baseText.includes('$auth')) add('auth');
          }
          if (member === 'session' && baseText.includes('$request')) add('session');
          if (['query', 'input', 'post', 'cookie', 'ip', 'useragent', 'url', 'path', 'method'].includes(member)) {
            if (baseText.includes('$request') || baseText.includes('request')) add('request');
          }
          if (member === 'get' || member === 'put' || member === 'has' || member === 'forget' || member === 'flash') {
            if (baseText.includes('$session') || baseText.includes('session')) add('session');
          }
        }
      }
    } else if (n.kind === 'variable') {
      const name = String(n.name || '').toLowerCase();
      if (name === 'request') add('request');
      if (name === 'session') add('session');
      if (name === 'auth') add('auth');
    } else if (n.kind === 'new') {
      const cls = normalizeClass(n.what?.name || '', imports).toLowerCase();
      if (cls.includes('carbon') || cls.startsWith('datetime') || cls.includes('\\datetime')) add('time');
    } else if (n.kind === 'propertylookup') {
      const member = String(n.offset?.name || '').toLowerCase();
      if (member === 'header' || member === 'headers') add('headers');
    }
    for (const k of Object.keys(n)) {
      if (
        k === 'loc' || k === 'locend' || k === 'locstart' || k === 'parent' ||
        k === 'leadingComments' || k === 'trailingComments' || k === 'comments' ||
        k === 'raw' || k === 'error'
      ) continue;
      walk(n[k]);
    }
  };
  walk(node);
  return DYNAMIC_SOURCES.filter((c) => found.has(c));
}

function normalizeUnsafeFlag(registry) {
  const raw = registry && (registry.staticUnsafe ?? registry.unsafeStatic);
  if (!raw) return null;
  if (raw === true) return { all: true, reason: 'registry staticUnsafe=true' };
  if (Array.isArray(raw)) {
    const set = new Set(raw.map(String));
    return { routes: set, reason: 'registry staticUnsafe list' };
  }
  if (typeof raw === 'object') {
    const map = new Map();
    for (const [route, value] of Object.entries(raw)) {
      if (value === false || value == null) continue;
      map.set(String(route), typeof value === 'string' ? value : 'acknowledged');
    }
    return { routes: map, reason: 'registry staticUnsafe map' };
  }
  return null;
}

/**
 * Validate explicit `registry.static` entries against the dynamic-source rule.
 *
 * @param {{ entries: Array<[string,string]>, routeInfo: Map<string,{action?:string,dynamicSources?:string[],closureRuntime?:string}>, registry?: object }} opts
 * @returns {{ ok: boolean, problems: Array<{route:string,file:string,sources:string[],hard:boolean,message:string}>, acknowledged: Array<{route:string,file:string,sources:string[],reason:string}> }}
 */
const normalizeSnapshotRoute = (route) => {
  let s = String(route ?? '').trim();
  if (!s) return '';
  if (!s.startsWith('/')) s = '/' + s;
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
};

export function validateStaticSnapshots({ entries, routeInfo, registry = {} }) {
  const problems = [];
  const acknowledged = [];
  const unsafe = normalizeUnsafeFlag(registry);
  const isUnsafe = (route) => {
    if (!unsafe) return null;
    const key = normalizeSnapshotRoute(route);
    if (unsafe.all) return unsafe.reason;
    if (unsafe.routes instanceof Set) {
      return [...unsafe.routes].some((r) => normalizeSnapshotRoute(r) === key) ? 'registry staticUnsafe' : null;
    }
    if (unsafe.routes instanceof Map) {
      for (const [r, reason] of unsafe.routes) {
        if (normalizeSnapshotRoute(r) === key) return reason;
      }
      return null;
    }
    return null;
  };
  for (const pair of entries || []) {
    const route = Array.isArray(pair) ? pair[0] : pair?.route;
    const file = Array.isArray(pair) ? pair[1] : pair?.file;
    if (!route) continue;
    const key = normalizeSnapshotRoute(route);
    let info = null;
    if (routeInfo instanceof Map) {
      info = routeInfo.get(key);
      if (!info) {
        for (const [r, v] of routeInfo) {
          if (normalizeSnapshotRoute(r) === key) {
            info = v;
            break;
          }
        }
      }
    } else if (routeInfo) {
      info = routeInfo[key] || routeInfo[route];
    }
    const sources = new Set(Array.isArray(info?.dynamicSources) ? info.dynamicSources : []);
    // A closure the compiler could not read is refused too: it may hide any
    // request-time source, so it is treated like an unanalyzable dynamic route.
    const unreadable = !sources.size && info?.closureRuntime ? info.closureRuntime : null;
    if (!sources.size && !unreadable) continue;
    const list = [...DYNAMIC_SOURCES.filter((s) => sources.has(s))];
    if (unreadable) list.push('unanalyzable');
    const hard = list.some((s) => HARD_DENY.has(s) || s === 'unanalyzable');
    const ack = isUnsafe(route);
    if (hard) {
      problems.push({
        route,
        file,
        sources: list,
        hard: true,
        message:
          `explicit static entry "${route}" -> "${file}" reads ${list.join(', ')} at request time` +
          (unreadable ? ` (${unreadable})` : '') +
          ' — auth/session/unanalyzable state must never be frozen into a public snapshot' +
          ' (registry staticUnsafe cannot override this)',
      });
      continue;
    }
    if (ack) {
      acknowledged.push({ route, file, sources: list, reason: String(ack) });
      continue;
    }
    problems.push({
      route,
      file,
      sources: list,
      hard: false,
      message:
        `explicit static entry "${route}" -> "${file}" reads ${list.join(', ')} at request/build time;` +
        ' a prerendered snapshot would freeze one build-time value for every visitor' +
        ` — remove "${route}" from registry.json "static" (serve it dynamically with a compiled controller/port),` +
        ' or acknowledge the frozen values explicitly with registry.json "staticUnsafe": { "' + route + '": "<reason>" }',
    });
  }
  return { ok: problems.length === 0, problems, acknowledged };
}

export default { DYNAMIC_SOURCES, scanDynamicAst, validateStaticSnapshots };
