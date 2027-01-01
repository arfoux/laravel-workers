// compiler/src/controller.mjs — controller extraction + transpilation (build time).
//
// A controller route can become an async edge handler when the method body stays
// inside the supported subset (see README "controller transpilation"). Everything
// else fails loud here at build time and the route stays in the "needs a port"
// list — the build never silently degrades.
//
// Two phases (also exposed through compiler/bin/controller.mjs):
//   extractController(source, method) -> what the build needs to resolve
//     (params, model classes, view names) before it can emit code;
//   emitController(source, method, meta) -> the final handler module source.
import { camel, snake } from '../../kernel/str.mjs';
import { plural } from '../../tools/inflect.mjs';
import { transpileControllerMethod, uncompiledRuleOf, PORT_HINT, vname } from './transpiler.mjs';
import { classPropertyKeys } from './classes.mjs';
import { findPackageBinding } from '../package-bindings.mjs';

// `$this->property` reads and any other `$this` use in a route/helper body.
// A property-only method still needs the controller instance: emitting `__self`
// only when a helper is reachable left `rt.prop(__self, ...)` undeclared.
// A property on the left of an assignment (including the compound forms) is a
// WRITE, not a read; `isset`/`empty`/`??` are OPTIONAL reads — PHP answers
// false/null instead of throwing on an uninitialized typed property — so
// neither requires a declared default.
function collectThisRefs(
  node,
  properties = new Set(),
  state = { used: false },
  callee = false,
  write = false,
  optional = false
) {
  if (!node || typeof node !== 'object') return state.used;
  if (Array.isArray(node)) {
    for (const n of node) collectThisRefs(n, properties, state, callee, write, optional);
    return state.used;
  }
  if (node.kind === 'variable' && node.name === 'this') state.used = true;
  // `$this->x()` calls the METHOD x(); PHP keeps methods and properties in
  // separate namespaces. The callee must mark `$this` used but must not enter
  // readProperties: a typed `$x` without a default is never read by the call.
  // An assignment target is likewise a write, and an optional read does not
  // demand a default.
  if (
    !callee &&
    !write &&
    !optional &&
    (node.kind === 'propertylookup' ||
      node.kind === 'nullsafepropertylookup' ||
      node.kind === 'nullsafeproperty') &&
    node.what &&
    node.what.kind === 'variable' &&
    node.what.name === 'this'
  ) {
    const name = node.offset && node.offset.name;
    if (typeof name === 'string') properties.add(name);
  }
  const optionalBody =
    optional ||
    node.kind === 'isset' ||
    node.kind === 'empty' ||
    (node.kind === 'bin' && node.type === '??');
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'kind') continue;
    const v = node[key];
    if (v && typeof v === 'object') {
      // The flags describe the DIRECT child only: a method callee or an
      // assignment target (and its destructuring wrappers) is not inherited by
      // the grandchildren, while an optional context is.
      const childCallee = node.kind === 'call' && key === 'what';
      const childWrite =
        ((node.kind === 'assign' || node.kind === 'assignref') && key === 'left') ||
        (write && node.kind === 'list' && key === 'items') ||
        (write && node.kind === 'entry' && key === 'value');
      collectThisRefs(v, properties, state, childCallee, childWrite, optionalBody);
    }
  }
  return state.used;
}

// PHP gives an untyped property without a default the value null; a typed one
// stays uninitialized and reading it throws. Anything else the build cannot
// inline must fail loud rather than answer `undefined` silently.
function controllerPropertyDefaults(classNode) {
  const out = new Map();
  for (const member of (classNode && classNode.body) || []) {
    if (!member || member.kind !== 'propertystatement') continue;
    for (const prop of member.properties || []) {
      const name = nodeName(prop && prop.name);
      if (!name) continue;
      if (prop.value === undefined || prop.value === null) {
        out.set(name, prop.type ? { ok: false, typed: true } : { ok: true, value: null });
        continue;
      }
      const lit = literalOf(prop.value);
      out.set(name, lit.ok ? { ok: true, value: lit.value } : { ok: false });
    }
  }
  return out;
}
import { viewFileName } from './view-name.mjs';
// The number-literal canon (`017` is OCTAL, `1_000` ignores the underscore):
// the same reader the config/const folders use, so a signature default cannot
// bake a different number than PHP's.
import { phpNumberLiteral } from '../../tools/php-funcs.mjs';
import { nodeName, parsePhpAst } from '../../tools/static.mjs';

// A rule *object* (`Rule::unique('profiles','username')->ignore($id)`,
// `File::types([...])`, `Rules\Password::defaults()`) is a class: the compiled
// validator evaluates the string rules only, so the rule would be silently
// ignored and the validation would differ from Laravel's. The build stops and
// names what it would take to compile it.
//
// The reason names the ONE remedy that works today, not a todo: the same rule
// in a FormRequest is already normalized at build time (the dump reads the
// rules Laravel itself builds - `tools/formrequest-dump.php` - and a rule
// object becomes its string form, M62a). An inline `$request->validate([...])`
// cannot be normalized, because its arguments are runtime values the build
// never sees.
const RULE_OBJECT_REASON =
  'is a validation rule object — a class the build cannot evaluate inside an inline ' +
  "`$request->validate([...])` (its arguments are runtime values), so the compiled validator would ignore the " +
  "rule and the validation would differ from Laravel's. Move the rules into a FormRequest — the build normalizes " +
  'a rule object to the string form there (the dump reads the rules Laravel itself builds), which is also what ' +
  'Laravel hands the validator — or ';

// Is this class a validation rule (the factory or a rule object)?
function isValidationRuleClass(fqcn) {
  const f = String(fqcn || '').replace(/^\\/, '');
  return f === 'Illuminate\\Validation\\Rule' || f.startsWith('Illuminate\\Validation\\Rules\\');
}


// The facades of Laravel 13 (the vendored Illuminate/Support/Facades directory). A
// facade outside the compiled surface is not an Eloquent model: the reason must
// name the facade, or the operator chases the wrong thing.
const FACADE_NAMES = new Set([
  'App',
  'Artisan',
  'Auth',
  'Blade',
  'Broadcast',
  'Bus',
  'Cache',
  'Cloud',
  'Concurrency',
  'Config',
  'Context',
  'Cookie',
  'Crypt',
  'DB',
  'Date',
  'Event',
  'Exceptions',
  'Facade',
  'File',
  'Gate',
  'Hash',
  'Http',
  'Image',
  'Lang',
  'Log',
  'Mail',
  'MaintenanceMode',
  'Notification',
  'ParallelTesting',
  'Password',
  'Pipeline',
  'Process',
  'Queue',
  'RateLimiter',
  'Redirect',
  'Redis',
  'Request',
  'Response',
  'Route',
  'Schedule',
  'Schema',
  'Session',
  'Storage',
  'URL',
  'Validator',
  'View',
  'Vite',
]);

// A facade class (Laravel 13's Illuminate/Support/Facades) — the class name
// is the facade's short name.
function facadeName(fqcn) {
  const short = String(fqcn).split('\\').pop();
  return FACADE_NAMES.has(short) ? short : null;
}
function isFacadeClass(fqcn) {
  return facadeName(fqcn) !== null;
}

const TYPE_MAP = {
  string: 'string',
  int: 'int',
  integer: 'int',
  float: 'float',
  double: 'float',
  bool: 'bool',
  boolean: 'bool',
  mixed: 'raw',
};

// Static classes that are allowed even though they are not Eloquent models.
const NON_MODEL_STATICS = new Set([
  'Route',
  'self',
  'static',
  'parent',
  'Auth',
  'Illuminate\\Support\\Facades\\Auth',
  'ValidationException',
  'Illuminate\\Validation\\ValidationException',
  'Cache',
  'Illuminate\\Support\\Facades\\Cache',
  'Storage',
  'Illuminate\\Support\\Facades\\Storage',
  'Log',
  'Illuminate\\Support\\Facades\\Log',
  'Str',
  'Illuminate\\Support\\Str',
  'Hash',
  'Illuminate\\Support\\Facades\\Hash',
  'Gate',
  'Illuminate\\Support\\Facades\\Gate',
  'Event',
  'Illuminate\\Support\\Facades\\Event',
  'Mail',
  'Illuminate\\Support\\Facades\\Mail',
  'Queue',
  'Illuminate\\Support\\Facades\\Queue',
  // These facades compile: the transpiler maps each to its rt.* surface (the
  // same one the matching helper uses), so they must not be refused as "the X
  // facade is not compiled". Each still fails loud per-method via its handler's
  // allowlist. DB is deliberately NOT here (PR-B: it needs query-builder chain
  // handling, not a one-call mapping).
  'Session',
  'Illuminate\\Support\\Facades\\Session',
  'Config',
  'Illuminate\\Support\\Facades\\Config',
  'URL',
  'Illuminate\\Support\\Facades\\URL',
  'Redirect',
  'Illuminate\\Support\\Facades\\Redirect',
  'Cookie',
  'Illuminate\\Support\\Facades\\Cookie',
  'View',
  'Illuminate\\Support\\Facades\\View',
  // DB::table($name) compiles to the kernel query builder (rt.dbTable) and the
  // fluent chain is emitted by the transpiler's db-table chain walker. The
  // terminals (get/first/count/...) are async and awaited there.
  'DB',
  'Illuminate\\Support\\Facades\\DB',
]);

function lwErr(code, message, loc, hint) {
  return {
    code,
    message,
    line: loc?.start?.line ?? 0,
    column: loc?.start?.column ?? 0,
    hint: hint || '',
  };
}

function parseSource(source) {
  const parsed = parsePhpAst(source);
  // The build's own error channel: the parser's wording, carrying LW004.
  if (parsed.error) return { error: lwErr('LW004', parsed.error, parsed.loc) };
  return { ast: parsed.ast };
}


// Program -> namespaces (files without a namespace get a virtual '' namespace).
function collectNamespaces(ast) {
  const out = [];
  for (const node of (ast && ast.children) || []) {
    if (node.kind === 'namespace') {
      out.push({ name: nodeName(node.name), children: node.children || [] });
    } else {
      out.push({ name: '', children: [node] });
    }
  }
  return out;
}

function findClass(ast) {
  for (const ns of collectNamespaces(ast)) {
    for (const node of ns.children) {
      if (node.kind === 'class') return { nsName: ns.name, classNode: node, children: ns.children };
    }
  }
  return null;
}

function collectUses(children) {
  const uses = {};
  for (const n of children) {
    if (n.kind === 'usegroup') {
      // A grouped import (`use App\Models\{Post, Comment};`): php-parser puts
      // the group prefix on the usegroup node and the UNQUALIFIED name on each
      // item - PHP resolves the prefix, so the compiler does too.
      const prefix = nodeName(n.name);
      for (const item of n.items || []) {
        const full = nodeName(item.name);
        if (!full) continue;
        const alias = item.alias ? nodeName(item.alias) : full.split('\\').pop();
        uses[alias] = prefix ? prefix + '\\' + full : full;
      }
    } else if (n.kind === 'use') {
      const full = nodeName(n.name);
      if (!full) continue;
      uses[full.split('\\').pop()] = full;
    }
  }
  return uses;
}

// The names a body calls on itself (`$this->name(...)`, `$this?->name(...)`).
// The helpers the route method reaches are the only ones this handler can
// compile - the closure of these calls over the class's own methods.
function collectThisCalls(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) collectThisCalls(n, out);
    return out;
  }
  if (
    node.kind === 'call' &&
    node.what &&
    // php-parser uses `nullsafepropertylookup` for `$this?->m()` (and the older
    // `nullsafeproperty` spelling appears in other parsers/versions). Without
    // these the helper was never marked reachable and the emitted `__self`
    // called a method it never carried.
    (node.what.kind === 'propertylookup' ||
      node.what.kind === 'nullsafepropertylookup' ||
      node.what.kind === 'nullsafeproperty') &&
    node.what.what &&
    node.what.what.kind === 'variable' &&
    node.what.what.name === 'this'
  ) {
    const nm = nodeName(node.what.offset);
    if (nm) out.add(nm);
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'kind') continue;
    const v = node[key];
    if (v && typeof v === 'object') collectThisCalls(v, out);
  }
  return out;
}

function typeName(t) {
  if (!t) return null;
  if (typeof t === 'string') return t;
  if (t.kind === 'nullabletype') return typeName(t.what);
  if (t.kind === 'uniontype') return null; // unions are rejected (fail loud)
  if (t.kind === 'intersectiontype') return null;
  const n = t.name !== undefined ? t.name : null;
  if (typeof n === 'string') return n;
  if (n && typeof n.name === 'string') return n.name;
  if (typeof t.value === 'string') return t.value;
  return null;
}

function literalOf(node) {
  if (!node) return { ok: false };
  if (node.kind === 'number') {
    // php-parser keeps the RAW literal text: `Number()` answered 17 for the
    // octal `017` (PHP 15) and NaN for `1_000` (PHP 1000) — and a NaN default
    // was emitted as JSON `null` (JSON.stringify(NaN)), so a compiled route
    // parameter read a different default than Laravel's (#798's canon).
    // `phpNumberLiteral()` answers null for an integer outside JSON safety,
    // which stays "not a literal here" (the route keeps failing loud).
    const n = phpNumberLiteral(node.value);
    return n === null ? { ok: false } : { ok: true, value: n };
  }
  if (node.kind === 'string') return { ok: true, value: String(node.value) };
  if (node.kind === 'boolean') return { ok: true, value: !!node.value };
  if (node.kind === 'nullkeyword' || node.kind === 'null') return { ok: true, value: null };
  if (node.kind === 'unary' && (node.type === '-' || node.type === '+')) {
    const inner = literalOf(node.what || node.expr || node.operand);
    if (inner.ok && typeof inner.value === 'number') {
      return { ok: true, value: node.type === '-' ? -inner.value : inner.value };
    }
  }
  return { ok: false };
}

// The only class type a compiled controller can be handed is the HTTP Request;
// anything else is a service and must ride through a port.
const REQUEST_FQCN = 'Illuminate\\Http\\Request';

// Resolve a type hint name the way PHP would in this file (use aliases first,
// then the controller's own namespace).
function resolveTypeFqcn(tn, uses, nsName) {
  if (!tn) return null;
  if (uses && Object.prototype.hasOwnProperty.call(uses, tn)) return uses[tn];
  if (tn.indexOf('\\') !== -1) return tn.replace(/^\\/, '');
  return nsName ? nsName + '\\' + tn : tn;
}

function analyzeParams(method, uses = null, nsName = null) {
  const params = [];
  for (const p of method.arguments || []) {
    const entry = {
      name: nodeName(p.name),
      type: 'raw',
      typeOk: true,
      typeHint: null,
      inject: null,
      hasDefault: p.value != null,
      default: null,
      defaultOk: true,
      variadic: !!p.variadic,
      byRef: !!p.byref,
    };
    const tn = typeName(p.type);
    if (p.type) {
      const lowered = tn == null ? null : tn.toLowerCase();
      if (lowered && TYPE_MAP[lowered]) {
        entry.type = TYPE_MAP[lowered];
        entry.typeHint = tn;
      } else if (resolveTypeFqcn(tn, uses, nsName) === REQUEST_FQCN) {
        // Request $request — injected from the HTTP context, not a route segment.
        entry.inject = 'request';
        entry.typeHint = tn;
        entry.typeFqcn = REQUEST_FQCN;
        entry.typeOk = true;
      } else {
        // Any other class type (a FormRequest, a service, ...). The build dumps
        // the candidate classes at build time; a FormRequest is injected, every
        // other service type fails loud.
        entry.typeOk = false;
        entry.typeHint = tn || 'complex (union/intersection)';
        entry.typeFqcn = tn ? resolveTypeFqcn(tn, uses, nsName) : null;
      }
    }
    if (entry.hasDefault) {
      const dv = literalOf(p.value);
      if (dv.ok) entry.default = dv.value;
      else entry.defaultOk = false;
    }
    params.push(entry);
  }
  return params;
}

// Walk the method body for static class references and literal view() names.
function scanBody(node, classes, views, constants, newClasses) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) scanBody(n, classes, views, constants, newClasses);
    return;
  }
  // A call whose target is a static lookup (`Post::where(...)`) — the class is a
  // model/facade reference, not a constant read, so the target is not revisited.
  let skipTarget = false;
  if (node.kind === 'call') {
    const what = node.what;
    if (what && what.kind === 'staticlookup') {
      const alias = what.what && what.what.name;
      if (typeof alias === 'string') classes.add(alias);
      skipTarget = true;
      // The Gate check names its subject: `Gate::allows('update', Post::class)`.
      // That subject is a model the build must dump (its policy lives there).
      const meth = what.offset && what.offset.name;
      const cls = String(alias || '').replace(/^\\/, '');
      if (
        (meth === 'allows' || meth === 'denies') &&
        (cls === 'Gate' || cls === 'Illuminate\\Support\\Facades\\Gate')
      ) {
        const subject = (node.arguments || [])[1];
        if (
          subject &&
          subject.kind === 'staticlookup' &&
          subject.offset &&
          subject.offset.name === 'class'
        ) {
          const subjectAlias = subject.what && subject.what.name;
          if (typeof subjectAlias === 'string') classes.add(subjectAlias);
        }
      }
    }
    if (what && what.kind === 'name' && what.name === 'view') {
      const a0 = (node.arguments || [])[0];
      if (a0 && a0.kind === 'string') views.add(String(a0.value));
    }
  } else if (node.kind === 'new') {
    // `new OrderMail()` - the class the body instantiates. The build needs it:
    // a class that does not compile (a mailable with Laravel 13's modern API)
    // makes the route fail at request time.
    const what = node.what;
    const alias = what && typeof what.name === 'string' ? what.name : null;
    if (alias && newClasses) newClasses.add(alias);
  } else if (node.kind === 'staticlookup') {
    // `Model::class` — the class name as a string. It is not a constant read;
    // the compiler resolves it (the Gate subject) or fails loud.
    if (node.offset && node.offset.name === 'class') return;
    // A class *constant* read (e.g. RouteServiceProvider::HOME) — the value is
    // dumped at build time. (A static call is handled by the `call` branch.)
    const alias = node.what && node.what.name;
    if (typeof alias === 'string' && constants) constants.add(alias);
  }
  for (const k of Object.keys(node)) {
    if (k === 'loc') continue;
    if (k === 'what' && skipTarget) continue;
    scanBody(node[k], classes, views, constants, newClasses);
  }
}

// ---------------------------------------------------------------------------
// extract
// ---------------------------------------------------------------------------

export function extractController(source, methodName, opts = {}) {
  // Package facade bindings are gated by the installed Composer package set
  // (compiler/package-bindings.mjs). When the caller supplies metadata, drop
  // the bound facade classes from the model/class list: their calls are
  // handled by the transpiler's binding guard (which either compiles the thin
  // call when the owning package is installed or refuses with the missing
  // package name), instead of being rejected here as an unknown class/model.
  // Without metadata (legacy/direct tooling and the construct audit) the
  // historical controller facade/class refusal stays in force.
  const installedOpt = opts.installed !== undefined ? opts.installed : opts.installedPackages;
  const packageGateActive = installedOpt !== undefined;
  const parsed = parseSource(source);
  if (parsed.error) return { ok: false, errors: [parsed.error] };
  const found = findClass(parsed.ast);
  if (!found) return { ok: false, errors: [lwErr('LW004', 'no class found in controller file', null, PORT_HINT)] };

  const { nsName, classNode, children } = found;
  const className = nodeName(classNode.name);
  if (!className) return { ok: false, errors: [lwErr('LW004', 'controller class has no name', classNode.loc, PORT_HINT)] };
  const fqcn = nsName ? nsName + '\\' + className : className;

  const uses = collectUses(children);
  const method = (classNode.body || []).find((n) => n.kind === 'method' && nodeName(n.name) === methodName);
  if (!method) {
    const body = classNode.body || [];
    const hasMethod = (n) => body.some((m) => m && m.kind === 'method' && nodeName(m.name) === n);
    const livewireHint = hasMethod('render') || hasMethod('mount')
      ? ' - this class looks like a Livewire component: its edge entry is render() / mount() / the lifecycle hooks, not ' + methodName + '(); serve it through a port handler'
      : '';
    return { ok: false, errors: [lwErr('LW004', `method ${methodName}() not found in ${fqcn}${livewireHint}`, classNode.loc, PORT_HINT)] };
  }

  const params = analyzeParams(method, uses, nsName);
  const classSet = new Set();
  const viewSet = new Set();
  const constantSet = new Set();
  const newClassSet = new Set();
  scanBody(method.body, classSet, viewSet, constantSet, newClassSet);

  // Resolve a written alias to its FQCN: the `use` map wins; a name that
  // already carries a namespace is left whole (PHP resolved it); otherwise the
  // controller's namespace is prefixed. Three mappers below (classes,
  // newClasses, constantClasses) must agree — #693 was this rule drifting.
  const resolveAliasFqcn = (rawAlias) => {
    const alias = String(rawAlias).replace(/^\\/, '');
    const fqcn = uses[alias] || (alias.includes('\\') ? alias : nsName ? nsName + '\\' + alias : alias);
    return { alias, fqcn };
  };
  const classes = [...classSet]
    .filter((alias) => !NON_MODEL_STATICS.has(alias.replace(/^\\/, '')))
    .filter((alias) => !(packageGateActive && findPackageBinding(alias, uses)))
    .map(resolveAliasFqcn);
  classes.sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0));

  // The classes the body instantiates (`new OrderMail()`): the build stops
  // the route when one of them does not compile.
  const newClasses = [...newClassSet]
    .map(resolveAliasFqcn)
    .sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0));

  // Classes read for a *constant* (e.g. RouteServiceProvider::HOME).
  const constantClasses = [...constantSet]
    // Same two rules as the `classes`/`newClasses` mappers above: strip the
    // leading `\` before the NON_MODEL_STATICS lookup, and never prefix a
    // namespace onto an alias that already carries one (#693: `\App\Enums\Status::ACTIVE`
    // used to resolve to `App\Http\Controllers\\App\Enums\Status`).
    .filter((alias) => !NON_MODEL_STATICS.has(String(alias).replace(/^\\/, '')))
    .map(resolveAliasFqcn)
    .sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0));

  // The kinds of the data the views receive: a Blade view carries no type
  // information, so the build tells the compiler (the pagination view receives
  // a paginator: `$paginator->links()`).
  const paginatorVars = new Set();
  const viewDataKinds = {};
  const initialModelVars = new Map();
  for (const p of params) {
    if (p && p.typeFqcn && p.typeFqcn !== REQUEST_FQCN) {
      initialModelVars.set(String(p.name), p.typeFqcn);
    }
  }
  const resolveTypeName = (raw) => {
    if (!raw) return null;
    return resolveAliasFqcn(String(raw).replace(/^\\/, '')).fqcn || null;
  };
  collectViewDataKinds(method.body, paginatorVars, viewDataKinds, {
    resolveTypeName,
    modelVars: initialModelVars,
  });

  // The class's OWN methods. Laravel calls a helper through `$this->helper()`,
  // and the compiled rung has to do the same: a helper that is dropped is a
  // helper that does not exist at the edge, so the compiled body would call it
  // and die with a TypeError at request time while the build stays green. The
  // class compiler already does this for the app's classes
  // (classes.mjs: every non-static method is compiled); a controller is the
  // same shape, so the same rule applies here.
  const classMethods = new Set();
  const helperMethods = [];
  for (const m of classNode.body || []) {
    if (!m || m.kind !== 'method') continue;
    const nm = nodeName(m.name);
    if (!nm || nm === '__construct' || nm === '__destruct') continue;
    classMethods.add(nm);
    helperMethods.push(m);
  }

  return {
    ok: true,
    fqcn,
    namespace: nsName,
    className,
    method: methodName,
    uses,
    params,
    classes,
    newClasses,
    constants: constantClasses,
    views: [...viewSet].sort(),
    // `$this->helper()` needs the class's own surface: the helper names, every
    // helper's node (compiled the same way the route method is), and whether
    // the class declares a constructor (the edge has no container to resolve
    // it, so the build refuses rather than answer a degraded object).
    classMethods,
    helperMethods,
    hasConstructor: (classNode.body || []).some((n) => n && n.kind === 'method' && nodeName(n.name) === '__construct'),
    // A paginator in the method (Model::paginate()): the handler then renders
    // the pagination view (the compiled `pagination::tailwind`).
    usesPaginator: bodyHasCall(method.body, 'paginate'),
    // A mail in the method (`Mail::to($u)->send($mailable)`): the handler then
    // renders the mailable's view (a mailable's view is not reached from a
    // route, so the build compiles it and hands it to the runtime).
    usesMail: bodyHasMail(method.body, uses),
    viewDataKinds,
    methodNode: method,
    classNode,
  };
}

// Does the body send a mail? (`Mail::to($u)->send($mailable)`) — a static call
// on the Mail facade. #357: the test used to accept ANY name ending in `\Mail`,
// so an app class `App\Support\Mail` (or `App\Mail\Mail`) counted as the facade.
// The alias is RESOLVED against the file's imports now: `Mail`/`Mailer` counts
// when it maps to `Illuminate\Support\Facades\Mail` (or has no import at all,
// i.e. the global alias), and a fully qualified name must BE the facade.
const MAIL_FACADE = 'Illuminate\\Support\\Facades\\Mail';
function isMailFacade(name, uses) {
  if (name === MAIL_FACADE) return true;
  if (name.includes('\\')) return false;
  // `uses` is the file's import map (alias -> FQCN); an alias it does not name
  // is Laravel's own global alias.
  const mapped = uses ? uses[name] : undefined;
  return mapped === undefined ? name === 'Mail' : mapped === MAIL_FACADE;
}
function bodyHasMail(node, uses = null) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    for (const n of node) if (bodyHasMail(n, uses)) return true;
    return false;
  }
  if (node.kind === 'staticlookup') {
    const w = node.what;
    const name = String((w && typeof w === 'object' ? w.name : w) || '').replace(/^\\/, '');
    if (isMailFacade(name, uses)) return true;
  }
  for (const k of Object.keys(node)) {
    if (k === 'loc') continue;
    if (bodyHasMail(node[k], uses)) return true;
  }
  return false;
}

// Does the body call the named method? (`Post::paginate()`, `$q->paginate()`)
function bodyHasCall(node, name) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    for (const n of node) if (bodyHasCall(n, name)) return true;
    return false;
  }
  if (node.kind === 'call') {
    const w = node.what;
    if (w && (w.kind === 'propertylookup' || w.kind === 'staticlookup')) {
      if (w.offset && w.offset.name === name) return true;
    }
  }
  for (const k of Object.keys(node)) {
    if (k === 'loc') continue;
    if (bodyHasCall(node[k], name)) return true;
  }
  return false;
}

// The kinds of the data each view receives: the variables that hold a
// paginator (the method calls `paginate()`) or a model (a query result), by
// view name. A model kind lets the view transpiler refuse a property read the
// controller would refuse at build time (an uncompiled relation/accessor)
// instead of compiling it into a runtime 500.
function collectViewDataKinds(node, paginatorVars, out, ctx = {}) {
  const { resolveTypeName = () => null, modelVars = new Map() } = ctx;
  const modelFqcnOf = (expr) => {
    if (!expr || typeof expr !== 'object') return null;
    if (expr.kind === 'variable') return modelVars.get(String(expr.name || '')) || null;
    if (expr.kind === 'call') {
      const what = expr.what;
      if (what && what.kind === 'staticlookup' && what.what && what.what.kind === 'name') {
        return resolveTypeName(what.what.name);
      }
    }
    return null;
  };
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) collectViewDataKinds(n, paginatorVars, out, ctx);
    return;
  }
  if (node.kind === 'assign' && node.left && node.left.kind === 'variable') {
    const name = String(node.left.name || '');
    if (name && isPaginateCall(node.right)) paginatorVars.add(name);
    if (name) {
      const fqcn = modelFqcnOf(node.right);
      if (fqcn) modelVars.set(name, fqcn);
      else modelVars.delete(name);
    }
  }
  if (node.kind === 'call' && node.what && node.what.kind === 'name' && node.what.name === 'view') {
    const args = node.arguments || [];
    const viewName = args[0] && args[0].kind === 'string' ? args[0].value : null;
    const data = args[1];
    if (viewName && data && data.kind === 'array') {
      const kinds = {};
      for (const it of data.items || []) {
        if (!it.key || it.key.kind !== 'string') continue;
        const value = it.value;
        if (value && value.kind === 'variable' && paginatorVars.has(String(value.name || ''))) {
          kinds[it.key.value] = 'paginator';
          continue;
        }
        const fqcn = modelFqcnOf(value);
        if (fqcn) kinds[it.key.value] = { kind: 'model', fqcn };
      }
      if (Object.keys(kinds).length) out[viewName] = { ...(out[viewName] || {}), ...kinds };
    }
  }
  for (const k of Object.keys(node)) {
    if (k === 'loc') continue;
    collectViewDataKinds(node[k], paginatorVars, out, ctx);
  }
}

// Is the expression a `paginate()` call? (`Post::paginate()`, `$q->paginate()`)
function isPaginateCall(node) {
  if (!node || node.kind !== 'call') return false;
  const w = node.what;
  if (!w) return false;
  if (w.kind === 'propertylookup' || w.kind === 'staticlookup') {
    return !!(w.offset && w.offset.name === 'paginate');
  }
  return false;
}

// ---------------------------------------------------------------------------
// emit
// ---------------------------------------------------------------------------


// The methods Laravel resolves a route-model binding through (an app that
// overrides one of them binds a different row than the compiled lookup).
const BINDING_METHODS = [
  'resolveRouteBinding',
  'resolveChildRouteBinding',
  'resolveSoftDeletableRouteBinding',
  'resolveSoftDeletableChildRouteBinding',
];

export function emitController(source, methodName, meta = {}) {
  const installedOpt = meta.installedPackages !== undefined ? meta.installedPackages : meta.installed;
  const extractOpts = installedOpt !== undefined ? { installed: installedOpt } : undefined;
  const info = extractController(source, methodName, extractOpts);
  if (!info.ok) return { code: null, errors: info.errors };

  // @lw-precompute: the PHP oracle's exact response bytes are baked into the
  // handler at build time (build.mjs stale-checks the fixture). This path never
  // transpiles the method body, builds a runtime or touches the hash facade —
  // the emitted handler is a literal response and performs zero bcrypt work.
  if (meta.precomputed) {
    const pre = meta.precomputed;
    const status = Number(pre.status);
    if (
      !Number.isInteger(status) || status < 100 || status > 599 ||
      typeof pre.body !== 'string' ||
      !pre.headers || typeof pre.headers !== 'object' || Array.isArray(pre.headers)
    ) {
      return {
        code: null,
        errors: [lwErr('LW004', 'invalid precomputed response metadata', null, PORT_HINT)],
      };
    }
    if ((info.params || []).length) {
      return {
        code: null,
        errors: [lwErr('LW002', '@lw-precompute requires a zero-argument controller method', null, PORT_HINT)],
      };
    }
    const lines = [
      `// generated by laravel-workers — ${info.fqcn}@${methodName} (precomputed response; do not edit)`,
    ];
    if (pre.fixture) lines.push(`// fixture: ${pre.fixture} (verified against the PHP oracle at build time)`);
    lines.push(
      'export default async function handle(ctx, env) {',
      '  return {',
      `    status: ${status},`,
      `    headers: ${JSON.stringify(pre.headers)},`,
      `    body: ${JSON.stringify(pre.body)},`,
      '  };',
      '}',
      ''
    );
    return { code: lines.join('\n'), errors: [], usedQueue: false };
  }

  const errors = [];
  // FormRequest classes (verified at build time by tools/formrequest-dump.php)
  // are injected like a Request; every other class type fails loud.
  const formRequestMap = meta.formRequests && typeof meta.formRequests === 'object' ? meta.formRequests : {};
  // The model-bound parameters (Laravel's implicit route-model binding):
  // `show(Post $post)` — the model comes from the route segment, not from the
  // raw string.
  const modelByFqcn = new Map();
  for (const m of meta.models || []) if (m.fqcn) modelByFqcn.set(m.fqcn, m);
  // Model features the compiled rung does not execute (a global scope, model
  // event listeners, custom event classes, an uncompiled mutator) are refused
  // BELOW, once transpilation knows which model classes this route actually
  // reads/writes: refusing every model in meta.models (including the auth
  // provider model and its relation targets) blocked unrelated routes such as
  // login when some other model carried a global scope.
  const params = info.params.map((p) => {
    if (p.inject === 'request') return p;
    if (p.typeFqcn && formRequestMap[p.typeFqcn]) {
      return { ...p, inject: 'request', typeOk: true };
    }
    if (p.typeFqcn && modelByFqcn.has(p.typeFqcn)) {
      return { ...p, typeOk: true, modelBound: modelByFqcn.get(p.typeFqcn) };
    }
    return p;
  });
  const routeParams = (Array.isArray(meta.routeParams) ? meta.routeParams : []).map((s) =>
    String(s).replace(/[?*]$/, '')
  );

  let segIndex = 0;
  // #356: PHP treats a parameter that carries a default as REQUIRED when a
  // later parameter has none ("optional parameter before required"). Laravel's
  // route matching then 404s a request the compiled rung would answer with the
  // default (`/w/{a?}/{b}` with `/w/B`: PHP 404, a naive port answers a='x').
  // The faithful behaviour is subtle enough that the build refuses rather than
  // guesses — fail loud, like every other unsupported shape.
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (!p.hasDefault) continue;
    const laterRequired = params.slice(i + 1).find((q) => !q.hasDefault && !q.variadic);
    if (laterRequired) {
      errors.push(
        lwErr(
          'LW002',
          `parameter $${p.name} has a default value but $${laterRequired.name} after it is required — PHP treats $${p.name} as required, and Laravel then 404s a request the compiled rung would answer with the default — ` +
            PORT_HINT,
          null,
          PORT_HINT
        )
      );
      break;
    }
  }
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p.variadic) errors.push(lwErr('LW002', `parameter $${p.name} is variadic — ` + PORT_HINT, null, PORT_HINT));
    if (p.byRef) errors.push(lwErr('LW002', `parameter $${p.name} is by-reference — ` + PORT_HINT, null, PORT_HINT));
    if (!p.typeOk) {
      errors.push(
        lwErr(
          'LW002',
          `parameter $${p.name} has unsupported type "${p.typeHint}" — only scalar parameters (string/int/float/bool) and Illuminate\\Http\\Request are supported here; ` +
            'other services need a port — ' +
            PORT_HINT,
          null,
          PORT_HINT
        )
      );
    }
    if (p.inject) {
      // Injected params are never filled from the URL, so they do not consume a
      // route segment and cannot carry a default.
      if (p.hasDefault) {
        errors.push(
          lwErr('LW002', `injected parameter $${p.name} cannot have a default value — ` + PORT_HINT, null, PORT_HINT)
        );
      }
      continue;
    }
    if (p.modelBound) {
      // Laravel's implicit binding binds by NAME: the route parameter must
      // carry the same name as the method's parameter - or its snake_case form
      // (ImplicitRouteBinding::getParameterName(): the exact name, else
      // Str::snake($name) - 'blogPost' matches the route's 'blog_post').
      let routeParamName = routeParams.includes(p.name) ? p.name : null;
      if (!routeParamName) {
        const wanted = snake(p.name);
        for (const r of routeParams) {
          if (snake(r) === wanted) { routeParamName = r; break; }
        }
      }
      p.routeParamName = routeParamName;
      if (!routeParamName) {
        errors.push(
          lwErr(
            'LW004',
            `the model-bound parameter $${p.name} has no matching route parameter (the route has: ${
              routeParams.join(', ') || 'none'
            }) — Laravel's implicit binding binds by name (or its snake_case form) — ` + PORT_HINT,
            null,
            PORT_HINT
          )
        );
      }
      // Laravel resolves the binding through the MODEL's own method
      // (`resolveRouteBinding`, ImplicitRouteBinding.php:57): an app that
      // overrides it can scope the lookup (a tenant, a soft delete), so the
      // compiled primary-key lookup would bind a DIFFERENT row.
      const overridden = (p.modelBound.notCompiled || []).filter((m) =>
        BINDING_METHODS.includes(m)
      );
      if (overridden.length) {
        errors.push(
          lwErr(
            'LW003',
            `the model ${p.modelBound.fqcn} overrides ${overridden[0]}() — Laravel binds the model through that method (the app can scope the lookup), the compiled binding fetches the model by its key — ` +
              PORT_HINT,
            null,
            PORT_HINT
          )
        );
      }
      const fields =
        meta.bindingFields && typeof meta.bindingFields === 'object' ? meta.bindingFields : {};
      const bindingField = routeParamName
        ? fields[routeParamName] || p.modelBound.routeKey || 'id'
        : null;
      let binding = {
        field: bindingField,
        scoped: false,
        withTrashed: meta.withTrashed === true && p.modelBound.softDeletes === true,
      };
      const wantsScoped =
        routeParamName &&
        meta.preventsScopedBindings !== true &&
        (meta.scopeBindings === true ||
          Object.prototype.hasOwnProperty.call(fields, routeParamName));
      if (wantsScoped) {
        const rpIndex = routeParams.indexOf(routeParamName);
        const previousRouteParam = rpIndex > 0 ? routeParams[rpIndex - 1] : null;
        const parentParam = previousRouteParam
          ? params.find(
              (q, qi) => qi < i && q.modelBound && q.routeParamName === previousRouteParam
            )
          : null;
        if (parentParam) {
          const relationName = plural(camel(routeParamName));
          const relation = (parentParam.modelBound.relations || []).find(
            (r) => r && r.name === relationName
          );
          if (!relation) {
            errors.push(
              lwErr(
                'LW003',
                `the route enforces scoped bindings for "$${p.name}", but the parent model ${parentParam.modelBound.fqcn} ` +
                  `does not declare the relation "${relationName}" — Laravel's scoped binding calls that relation and would fail — ` +
                  PORT_HINT,
                null,
                PORT_HINT
              )
            );
          } else if (relation.related && relation.related !== p.modelBound.fqcn) {
            errors.push(
              lwErr(
                'LW003',
                `the route enforces scoped bindings for "$${p.name}" (${p.modelBound.fqcn}), but ` +
                  `${parentParam.modelBound.fqcn}::${relationName}() returns ${relation.related} — ` +
                  PORT_HINT,
                null,
                PORT_HINT
              )
            );
          } else {
            binding = {
              ...binding,
              scoped: true,
              parentVar: vname(parentParam.name),
              relation: relation.name,
            };
          }
        }
      }
      p.binding = binding;
    }
    if (!p.defaultOk) {
      errors.push(lwErr('LW002', `parameter $${p.name} has a non-literal default value — ` + PORT_HINT, null, PORT_HINT));
    }
    if (segIndex >= routeParams.length && !p.hasDefault) {
      errors.push(
        lwErr(
          'LW002',
          `parameter $${p.name} has no matching route segment and no default — Laravel would fail at request time; ` +
            PORT_HINT,
          null,
          PORT_HINT
        )
      );
    }
    segIndex++;
  }

  // A model may be called by its alias (`Post::find()`) or fully qualified
  // (`\App\Models\Post::find()`); the runtime map knows both keys.
  const modelAliases = new Set();
  // alias -> FQCN (and FQCN -> FQCN): the compiler needs the FQCN to find the
  // policy of a Gate subject and to resolve `Model::class`.
  const modelClassFqcns = {};
  // The model methods the app declares (the relations, the accessors): a
  // read of one is not compiled (it used to answer null - silently wrong).
  const modelNotCompiled = new Map();
  // alias -> { relationName: { type, related } }: a relation the model
  // DECLARES (dumped from its own return type). Reading it as a property is a
  // lazy load the kernel can run, so the compiler emits that instead of the
  // LW003 refusal.
  const modelRelations = new Map();
  for (const m of meta.models || []) {
    modelAliases.add(m.alias);
    if (m.fqcn) {
      modelAliases.add(m.fqcn);
      modelClassFqcns[m.alias] = m.fqcn;
      modelClassFqcns[m.fqcn] = m.fqcn;
    }
    if (Array.isArray(m.notCompiled) && m.notCompiled.length) {
      modelNotCompiled.set(m.alias, m.notCompiled);
      if (m.fqcn) modelNotCompiled.set(m.fqcn, m.notCompiled);
    }
    // The DECLARED relations: a property read of one is a lazy load the
    // kernel answers (`Model::getRelationValue()` queries when the relation is
    // not loaded), so it is compiled - not refused like the other app methods.
    if (Array.isArray(m.relations) && m.relations.length) {
      const byName = {};
      for (const rel of m.relations) {
        byName[rel.name] = { type: rel.type, related: rel.related, foreignKey: rel.foreignKey };
      }
      modelRelations.set(m.alias, byName);
      if (m.fqcn) modelRelations.set(m.fqcn, byName);
    }
  }
  // `$request->user()->relation()` may use an auth provider the route never
  // names. Fall back to the conventional User model when direct callers
  // (tests/tools) do not pass the build's authUser metadata.
  const authUserFqcn =
    meta.authUser ||
    (meta.models || []).find(
      (m) => m && (m.alias === 'User' || /(^|\\)User$/.test(String(m.fqcn || '')))
    )?.fqcn ||
    null;
  for (const c of info.classes) {
    // A rule object (`Rule::file()->max(2048)`) is a class: the compiled
    // validator evaluates the string rules only, so the rule would be silently
    // ignored and the validation would differ. The build stops and says what
    // it would take to compile it.
    if (isValidationRuleClass(c.fqcn)) {
      errors.push(lwErr('LW002', `${c.fqcn} ${RULE_OBJECT_REASON}${PORT_HINT}`, null, PORT_HINT));
      continue;
    }
    // A JOB class (`App\Jobs\X`): `X::dispatch()` is a queue push, not a
    // model query - the transpiler compiles it (rt.queuePush).
    const isJobClass =
      meta.classes && Array.isArray(meta.classes.jobs) && meta.classes.jobs.includes(c.fqcn);
    // `Collection::make([...])` / `Collection::wrap(...)`: the facade-free
    // spelling of `collect()`, compiled to the kernel Collection (the
    // transpiler maps it). It is not a model, so it must not be refused here.
    const isCollectionClass = c.fqcn === 'Collection' || c.fqcn === 'Illuminate\\Support\\Collection';
    if (!modelAliases.has(c.alias) && !isJobClass && !isCollectionClass) {
      if (isFacadeClass(c.fqcn)) {
        errors.push(
          lwErr(
            'LW002',
            `the ${facadeName(c.fqcn)} facade is not compiled at the edge — the compiled rung has no ${facadeName(c.fqcn)} ` +
              `surface; write a port handler for this route — ` + PORT_HINT,
            null,
            PORT_HINT
          )
        );
        continue;
      }
      errors.push(
        lwErr(
          'LW003',
          `${c.fqcn} is not compiled for this route — the compiled rung implements the Eloquent model queries ` +
            `(find/findOrFail/all/where/whereIn/create) and Route::has, and this class matches neither. A model the ` +
            `build did not dump lands here too; everything else (an app service, a helper class) has no edge ` +
            `surface at all: ` +
            PORT_HINT,
          null,
          PORT_HINT
        )
      );
    }
  }

  // A FormRequest parameter must have a dumped rule set, otherwise the route
  // would validate nothing at the edge (Laravel validates before the method).
  const formRequests = new Map();
  for (const p of params) {
    if (p.inject !== 'request') continue;
    if (!p.typeFqcn || p.typeFqcn === REQUEST_FQCN) continue;
    const dumped = formRequestMap[p.typeFqcn];
    if (!dumped) {
      errors.push(
        lwErr(
          'LW003',
          `${p.typeFqcn} is not a registered FormRequest — its rules could not be dumped; ` + PORT_HINT,
          null,
          PORT_HINT
        )
      );
      continue;
    }
    // The dumped rules: a rule the compiled validator cannot answer (an
    // unimplemented Laravel rule, a DNS/finfo rule) stops the build and is
    // named, instead of reaching the request and throwing. A rule set the dump
    // wrote as an ARRAY is one string per rule (the pipe is not a separator
    // there), so each element is verified on its own; a string rule set keeps
    // Laravel's explode semantics.
    for (const [field, rules] of Object.entries(dumped.rules || {})) {
      // The dump writes the rules exactly as `rules()` returned them: a string
      // (pipe-separated, Laravel explodes it) or a list (each element whole),
      // so the verdict reads the same shape the runtime will.
      const bad = uncompiledRuleOf(rules);
      if (!bad) continue;
      errors.push(lwErr('LW002', bad.message + ' (on "' + field + '")', null, PORT_HINT));
    }
    formRequests.set(vname(p.name), dumped);
  }

  if (errors.length) return { code: null, errors };

  // `$this->helper()` needs the class's own methods compiled into the instance.
  // Only the helpers the route method actually REACHES are compiled (directly
  // or through another helper): compiling every method of the class would
  // demand the views and the route params of the OTHER routes, which this
  // handler does not have. The closure is what the entry method can call.
  const helperByName = new Map();
  for (const hm of info.helperMethods || []) helperByName.set(nodeName(hm.name), hm);
  const reachable = new Set();
  {
    const queue = [info.methodNode];
    while (queue.length) {
      const node = queue.shift();
      for (const nm of collectThisCalls(node)) {
        if (nm === methodName || reachable.has(nm)) continue;
        const hm = helperByName.get(nm);
        // A method the class does not declare is NOT compiled: `$this->foo()`
        // then reaches the transpiler's own gate and refuses loudly (PHP would
        // fail the same call at runtime).
        if (!hm) continue;
        reachable.add(nm);
        queue.push(hm);
      }
    }
  }
  // The compiled instance carries the class's declared properties. The same
  // private-key map the class compiler uses keeps a property/method collision
  // in PHP's two namespaces from colliding on the generated object.
  const propertyKeys = classPropertyKeys(info.classNode, {});
  const propertyDefaults = controllerPropertyDefaults(info.classNode);
  const thisBodies = [info.methodNode, ...[...reachable].map((nm) => helperByName.get(nm))];
  const readProperties = new Set();
  let usesThis = false;
  for (const body of thisBodies) {
    usesThis = collectThisRefs(body, readProperties, { used: usesThis }) || usesThis;
  }
  for (const name of readProperties) {
    const def = propertyDefaults.get(name);
    if (!def || def.ok) continue;
    return {
      code: null,
      errors: [
        lwErr(
          'LW002',
          'the controller property $' + name + ' of ' + info.fqcn + ' has ' +
            (def.typed
              ? 'no default (PHP leaves a typed property uninitialized and reading it throws)'
              : 'a default the compiled rung cannot inline') +
            ' — declare a literal default or ' + PORT_HINT,
          null,
          PORT_HINT
        ),
      ],
    };
  }
  // A constructor is the container's job (it resolves the parameters): the edge
  // has no container, and a controller whose method reads a property the
  // constructor set would answer a degraded object. Refuse rather than degrade.
  if (info.hasConstructor && usesThis) {
    return {
      code: null,
      errors: [
        lwErr(
          'LW002',
          `${info.fqcn} declares a constructor — the edge has no container to resolve it, so every ` +
            `$this in the compiled method would run on an object the constructor never finished building; move the ` +
            `constructor's work into the helper (or ` + PORT_HINT + ')',
          null,
          PORT_HINT
        ),
      ],
    };
  }
  // The views of the helpers the route reaches: the handler has to import them
  // too (a helper may render its own view), exactly like the route method's.
  const helperViewSet = new Set();
  for (const nm of reachable) {
    scanBody(helperByName.get(nm).body, new Set(), helperViewSet, new Set(), new Set());
  }
  const allViews = [...new Set([...(info.views || []), ...helperViewSet])].sort();

  // The helpers: compiled exactly like the route method (same ctx, same gate),
  // so a helper that leaves the supported subset fails the build instead of
  // throwing at request time.
  const helperCode = [];
  // The capability flags a HELPER can raise on its own. The module's imports and
  // the runtime wiring were decided from the entry method's flags only, so a
  // helper that is the only thing using the Gate (`Gate::allows('update',
  // Post::class)`), dispatching an event, building a compiled class or
  // paginating emitted the call with NO wiring: the build stayed green and the
  // request answered 500 (`gate: no compiled policy for App\Models\Post`, or the
  // class/view missing) where Laravel answers 200/403.
  const helperFlags = { usedGate: false, usedQueue: false, usedClasses: false, usedPaginator: false, usedEvents: false };
  const helperUsedModels = new Set();
  const helperViewModels = new Set();
  for (const nm of reachable) {
    const hm = helperByName.get(nm);
    const hname = nm;
    // The helper's OWN parameters: the wrapper takes them (after `rt`), they
    // are the function's arguments (not re-declared), and a class-typed one
    // that is an Eloquent model is seeded as a model - so a property read or
    // an instance method on it compiles instead of refusing.
    const hparams = analyzeParams(hm, info.uses, info.namespace);
    const hparamTypes = new Map();
    const hseeds = [];
    for (const hp of hparams) {
      if (hp.typeFqcn) hparamTypes.set(vname(hp.name), hp.typeFqcn);
      const modelSeed =
        hp.typeFqcn && (modelAliases.has(hp.typeFqcn) || (info.uses && Object.values(info.uses).includes(hp.typeFqcn)));
      if (modelSeed && modelClassFqcns[hp.typeFqcn]) {
        hseeds.push({ var: vname(hp.name), kind: 'model', alias: hp.typeFqcn, fqcn: hp.typeFqcn });
      }
    }
    const hEmitted = transpileControllerMethod((hm.body && hm.body.children) || [], {
      classMethods: reachable,
      thisVar: '__self',
      classSurface: true,
      propertyKeys,
      models: modelAliases,
      modelNotCompiled,
      modelRelations,
      modelClassFqcns,
      authUser: authUserFqcn,
      policies: meta.policies && typeof meta.policies === 'object' ? meta.policies : {},
      classes: (meta.classes && meta.classes.fqcns) || [],
      jobs: (meta.classes && meta.classes.jobs) || [],
      classFqcns: (meta.classes && meta.classes.aliases) || {},
      classBlocked: (meta.classes && meta.classes.blocked) || {},
      classRegistry: (meta.classes && meta.classes.registry) || {},
      storage: meta.storage && typeof meta.storage === 'object' ? meta.storage : {},
      modelVarSeeds: hseeds,
      views: new Set(allViews),
      indent: '      ',
      paramVars: new Set(hparams.map((p) => vname(p.name))),
      // A helper's `Request $request` (or FormRequest) parameter is a REQUEST
      // variable: `$request->user()`/`input()` compile only when the gate knows
      // the receiver is one (the entry method's own requestVars never covered a
      // helper's parameter, so the helper refused `$request->user()`).
      requestVars: new Set(
        hparams
          .filter(
            (p) =>
              p.inject === 'request' ||
              p.typeFqcn === REQUEST_FQCN ||
              // A FormRequest IS a Request (Laravel's base extends it), so its
              // surface (`validated()`, `user()`, `input()`) compiles too.
              (p.typeFqcn && formRequestMap[p.typeFqcn])
          )
          .map((p) => vname(p.name))
      ),
      paramTypes: hparamTypes,
      imports: info.uses,
      constants: meta.constants && typeof meta.constants === 'object' ? meta.constants : {},
      formRequests,
      installed: installedOpt,
    });
    if (hEmitted.errors.length) {
      return {
        code: null,
        errors: hEmitted.errors.map((e) => ({
          ...e,
          message: `the helper ${hname}() of ${info.fqcn}: ${e.message}`,
        })),
      };
    }
    helperCode.push({ name: hname, code: hEmitted.code, params: hparams.map((p) => p.name) });
    // Every flag the helper raised joins the module's wiring (see `helperFlags`).
    for (const k of Object.keys(helperFlags)) helperFlags[k] = helperFlags[k] || !!hEmitted[k];
    for (const f of hEmitted.usedModels || []) helperUsedModels.add(f);
    for (const f of hEmitted.viewModels || []) helperViewModels.add(f);
  }

  const paramVars = new Set(params.map((p) => vname(p.name)));
  const requestVars = new Set(params.filter((p) => p.inject === 'request').map((p) => vname(p.name)));
  const emitted = transpileControllerMethod((info.methodNode.body && info.methodNode.body.children) || [], {
    // The class's own methods: `$this->helper()` compiles to `__self.helper(rt, ...)`.
    classMethods: reachable,
    // `$this` in the route method is the controller instance.
    thisVar: '__self',
    classSurface: true,
    propertyKeys,
    models: modelAliases,
    modelNotCompiled,
    modelRelations,
    modelClassFqcns,
    authUser: authUserFqcn,
    // The dumped policies (the Gate check reads them: the abilities, the guest
    // rules, the global Gate callbacks).
    policies: meta.policies && typeof meta.policies === 'object' ? meta.policies : {},
    // The compiled classes (the event classes + their listeners): `new X(...)`
    // and the event dispatch.
    classes: (meta.classes && meta.classes.fqcns) || [],
    // The job classes: `Job::dispatch()` is a queue push, not a static call.
    jobs: (meta.classes && meta.classes.jobs) || [],
    classFqcns: (meta.classes && meta.classes.aliases) || {},
    // The event classes that did not compile, with the reason: a dispatch of
    // one of them would be a silent no-op, so the build stops and names it.
    classBlocked: (meta.classes && meta.classes.blocked) || {},
    // The compiled classes' own methods (FQCN -> { methods, base }): a call
    // on an inline instance (`(new OrderService())->doIt($o)`) must hand the
    // runtime over as the first argument.
    classRegistry: (meta.classes && meta.classes.registry) || {},
    // The app's object store (the default disk's name + the configured disks):
    // only the default disk compiles.
    storage: meta.storage && typeof meta.storage === 'object' ? meta.storage : {},
    // The model-bound parameters are models: a relation read on one must fail
    // loud (it used to answer null - a wrong answer, silently).
    modelVarSeeds: params
      .filter((p) => p.modelBound)
      .map((p) => ({ var: vname(p.name), kind: 'model', alias: p.modelBound.fqcn, fqcn: p.modelBound.fqcn })),
    views: new Set(allViews),
    indent: '    ',
    paramVars,
    requestVars,
    constants: meta.constants && typeof meta.constants === 'object' ? meta.constants : {},
    formRequests,
    // The file's own `use` statements (alias -> FQCN): an aliased bound
    // facade (`use Laravel\Sanctum\Sanctum as S;`) resolves through them.
    imports: info.uses,
    installed: installedOpt,
  });
  if (emitted.errors.length) return { code: null, errors: emitted.errors };

  // Refuse model features the compiled rung does not execute only for models
  // this route touches (the method, its reachable helpers, a model-bound
  // parameter, a relation target read along the way, and the auth provider
  // model when the route's middleware resolves a user).
  const usedModels = new Set(emitted.usedModels || []);
  for (const f of helperUsedModels) usedModels.add(f);
  for (const p of params) if (p.modelBound && p.modelBound.fqcn) usedModels.add(p.modelBound.fqcn);
  // A model passed to a view may lazy-load any declared relation while the
  // template renders: add those relation targets to the used set (transitively)
  // so a global scope / event listener on a related model is refused there too.
  const viewModels = new Set([...(emitted.viewModels || []), ...helperViewModels]);
  const pendingModels = [...viewModels];
  for (const f of pendingModels) usedModels.add(f);
  const seenRelations = new Set(pendingModels);
  while (pendingModels.length) {
    const owner = modelByFqcn.get(pendingModels.shift());
    for (const rel of (owner && Array.isArray(owner.relations) ? owner.relations : [])) {
      const related = rel && rel.related;
      if (!related) continue;
      usedModels.add(related);
      if (!seenRelations.has(related)) {
        seenRelations.add(related);
        pendingModels.push(related);
      }
    }
  }
  const routeMiddleware = Array.isArray(meta.middleware) ? meta.middleware.map(String) : [];
  const resolvesAuthUser =
    !!authUserFqcn &&
    routeMiddleware.some(
      (m) =>
        m === 'auth' ||
        m.startsWith('auth:') ||
        m === 'auth.basic' ||
        m.startsWith('auth.basic:') ||
        m === 'auth.session' ||
        m === 'guest' ||
        m === 'throttle' ||
        m.startsWith('throttle:')
    );
  if (resolvesAuthUser) usedModels.add(authUserFqcn);
  for (const m of meta.models || []) {
    if (!m.fqcn || !usedModels.has(m.fqcn)) continue;
    const why = [];
    if (Array.isArray(m.globalScopes) && m.globalScopes.length) {
      why.push(
        'registers global scope(s) ' +
          m.globalScopes.map((s) => JSON.stringify(String(s && s.name ? s.name : s))).join(', ')
      );
    }
    if (Array.isArray(m.modelEvents) && m.modelEvents.length) {
      why.push(
        'registers model event listener(s) ' +
          m.modelEvents.map((e) => String(e && e.event ? e.event : e)).join(', ')
      );
    }
    if (Array.isArray(m.dispatchesEvents) && m.dispatchesEvents.length) {
      why.push(
        'dispatches custom model event class(es) ' +
          m.dispatchesEvents.map((e) => String(e && e.event ? e.event : e)).join(', ')
      );
    }
    if (Array.isArray(m.attributeMethods) && m.attributeMethods.length) {
      why.push(
        'uses Attribute accessor/mutator method(s) ' +
          m.attributeMethods
            .map((a) => String(a && a.name ? a.name + '()' : a))
            .join(', ')
      );
    }
    if (Array.isArray(m.unsupportedCasts) && m.unsupportedCasts.length) {
      why.push(
        'uses cast(s) the compiled model does not execute (' +
          m.unsupportedCasts
            .map((c) => String(c && c.column ? c.column + ' => ' + c.cast : c))
            .join(', ') +
          ')'
      );
    }
    if (Array.isArray(m.mutatorErrors) && m.mutatorErrors.length) {
      why.push('has a mutator the build could not compile (' + m.mutatorErrors.join('; ') + ')');
    }
    if (why.length) {
      return {
        code: null,
        errors: [
          lwErr(
            'LW003',
            `the model ${m.fqcn} ${why.join('; ')} — the compiled model does not run these; ` +
              'move the logic out of the model or ' +
              PORT_HINT,
            null,
            PORT_HINT
          ),
        ],
      };
    }
  }

  // The module's capability flags: the entry method's OR every reachable
  // helper's (a helper is part of this handler, so its Gate/event/class/
  // paginator/queue use has to be wired exactly like the method's own).
  const usesGate =
    emitted.usedGate ||
    helperFlags.usedGate ||
    !!(meta.classes && meta.classes.gateUsed);
  const usesEvents = emitted.usedEvents || helperFlags.usedEvents;
  const usesClasses = emitted.usedClasses || helperFlags.usedClasses;
  const usesPaginator = emitted.usedPaginator || helperFlags.usedPaginator;
  const usesQueue = emitted.usedQueue || helperFlags.usedQueue;

  const importLines = [];
  const viewEntries = [];
  // The views the handler imports: the ones the method renders + the ones
  // they depend on (a layout: `@extends('layouts.app')`) + the pagination view
  // (when the method uses a paginator: `$paginator->links()` renders it).
  // The views the handler imports: the route method's own, every reachable
  // helper's, plus anything a meta override names.
  const viewNames = [...new Set([...(Array.isArray(meta.views) && meta.views.length ? meta.views : info.views), ...allViews])];
  if (usesPaginator && meta.paginationView && !viewNames.includes(meta.paginationView)) {
    viewNames.push(meta.paginationView);
  }
  viewNames.forEach((v, i) => {
    importLines.push(`import V${i} from '../views/${viewFileName(v)}.mjs';`);
    importLines.push(`import VC${i} from '../contexts/${viewFileName(v)}.mjs';`);
    viewEntries.push(`  ${JSON.stringify(v)}: { main: V${i}, context: VC${i} }`);
  });

  let seg = 0;
  const paramLines = params.map((p) => {
    if (p.inject === 'request') {
      // Request $request — handed down by the HTTP kernel through the handler ctx.
      return `    let ${vname(p.name)} = rt.request();`;
    }
    if (p.modelBound) {
      // The implicit route-model binding: the segment is the model's key, and
      // a missing model is a 404 (Laravel's ModelNotFoundException).
      //
      // The OPTIONAL case: when the route's segment is absent, nothing is bound
      // and Laravel's container builds a FRESH, EMPTY model instead
      // (RouteDependencyResolverTrait::transformDependency -> make($className))
      // - or the signature's default when it has one. The compiled rung used to
      // run findOrFail(null), which answered 404 where Laravel answers 200
      // (probed: `/p/{post?}` + `mb(?Post $post)` and `/q/{post?}` +
      // `mb2(Post $post)`, both 200 `{"isNull":false,"id":null}`).
      seg++;
      const keyName = p.routeParamName || p.name;
      const absent =
        p.hasDefault
          ? JSON.stringify(p.default === undefined ? null : p.default)
          : `rt.newModel(${JSON.stringify(p.modelBound.fqcn)})`;
      const bindingOpts = p.binding
        ? {
            field: p.binding.field,
            withTrashed: !!p.binding.withTrashed,
            ...(p.binding.scoped
              ? { parentVar: p.binding.parentVar, relation: p.binding.relation }
              : {}),
          }
        : {};
      const optsJs =
        p.binding && p.binding.scoped
          ? `{ field: ${JSON.stringify(bindingOpts.field)}, withTrashed: ${bindingOpts.withTrashed}, parent: ${p.binding.parentVar}, relation: ${JSON.stringify(p.binding.relation)} }`
          : JSON.stringify(bindingOpts);
      return (
        `    let ${vname(p.name)} = (ctx.params[${JSON.stringify(keyName)}] === undefined)\n` +
        `      ? ${absent}\n` +
        `      : (await rt.model(${JSON.stringify(p.modelBound.fqcn)}).findOrFail(` +
        `rt.param(ctx.params, ${JSON.stringify(keyName)}, "raw", false, null), ${optsJs}));`
      );
    }
    const segName = seg < routeParams.length ? routeParams[seg] : p.name;
    seg++;
    const def = p.hasDefault ? JSON.stringify(p.default === undefined ? null : p.default) : 'null';
    // A nullable type (`?int $n`) does NOT change argument resolution: Laravel
    // 13's dispatch has no `allowsNull()` branch and drops null route params, so
    // a parameter with no segment takes its default or the call has too few
    // arguments (auditor note #51).
    return (
      `    let ${vname(p.name)} = rt.param(ctx.params, ${JSON.stringify(segName)}, ` +
      `${JSON.stringify(p.type)}, ${p.hasDefault ? 'true' : 'false'}, ${def});`
    );
  });

  // A FormRequest validates *before* the controller method runs (the container
  // resolves the FormRequest, which validates and authorizes it). The compiled
  // handler does the same: the runtime runs Laravel's lifecycle
  // (ValidatesWhenResolvedTrait::validateResolved ->
  // FormRequest::getValidatorInstance) and the method body runs after it.
  // Signature POSITION of each FormRequest param -> its validation lines.
  // Laravel resolves the controller signature IN ORDER (the container resolves
  // one parameter at a time), so a FormRequest validates at the moment the
  // container reaches it - NOT before or after every other parameter. The
  // compiled handler must interleave the same way, or it answers the wrong
  // status when a FormRequest and a model binding are both present (see the
  // emit site below).
  const formRequestAt = new Map();
  // The FormRequest's hooks need the compiled class: the handler imports the
  // classes module (the class registry) and hands it to the runtime.
  let usesFormRequestClass = false;
  params.forEach((p, pi) => {
    if (p.inject !== 'request') return;
    if (!p.typeFqcn || p.typeFqcn === REQUEST_FQCN) return;
    const dumped = formRequestMap[p.typeFqcn];
    if (!dumped) return;
    // The whole lifecycle runs on the compiled class's hooks, in Laravel's
    // order: prepareForValidation -> authorize (the 403) -> the validator over
    // validationData() -> withValidator -> after -> the rules (the 422) ->
    // passedValidation. The hooks are the class's own methods, so the instance
    // is always built.
    usesFormRequestClass = true;
    formRequestAt.set(pi, [
      `    const v_validatedData = await rt.formRequest(${JSON.stringify(p.typeFqcn)}, {` +
        ` rules: ${JSON.stringify(dumped.rules || {})},` +
        ` messages: ${JSON.stringify(dumped.messages || {})},` +
        ` attributes: ${JSON.stringify(dumped.attributes || {})},` +
        ` hooks: ${JSON.stringify(Array.isArray(dumped.hooks) ? dumped.hooks : [])} });`,
      // `$request->validated()` reads the data the rules passed
      // (Illuminate\Http\Request::validated via the FormRequest): the kernel's
      // request keeps it in `_validatedData` (kernel/validation.mjs:95).
      `    rt.request()._validatedData = v_validatedData;`,
    ]);
  });

  const lines = [];
  lines.push(`// generated by laravel-workers — ${info.fqcn}@${methodName} (do not edit)`);
  lines.push("import { buildRt } from '../runtime/rt-from-context.mjs';");
  for (const l of importLines) lines.push(l);
  lines.push("import { models as LW_MODELS, routeMap as LW_ROUTE_MAP } from '../models.generated.mjs';");
  // The Gate check reads the compiled policies (the abilities, the guest rules).
  if (usesGate) {
    lines.push(
      "import { policies as LW_POLICIES, gateDefinitions as LW_GATE_DEFINITIONS } from '../policies.generated.mjs';"
    );
  }
  // The compiled classes (the listeners, the services, the mailables): the
  // runtime builds the instances.
  if (usesEvents || usesClasses || usesFormRequestClass) {
    lines.push(
      "import { classes as LW_CLASSES, eventListeners as LW_EVENT_LISTENERS } from '../classes.generated.mjs';"
    );
  }
  lines.push('');
  lines.push('const VIEWS = {');
  for (const e of viewEntries) lines.push(e + ',');
  lines.push('};');
  lines.push('');
  lines.push('export default async function handle(ctx, env) {');
  lines.push('  const rt = buildRt(null, {');
  lines.push('    strict: true,');
  lines.push('    runtime: true,');
  lines.push('    db: env && env.DB ? env.DB : null,');
  lines.push('    models: LW_MODELS,');
  lines.push('    views: VIEWS,');
  if (usesGate) {
    lines.push('    policies: LW_POLICIES,');
    lines.push('    gateDefinitions: LW_GATE_DEFINITIONS,');
  }
  if (usesEvents || usesClasses || usesFormRequestClass) {
    lines.push('    classes: LW_CLASSES,');
  }
  if (usesEvents) {
    lines.push('    eventListeners: LW_EVENT_LISTENERS,');
  }
  lines.push("    origin: (function () { var r = ctx && ctx.request; if (!r) return null; var h = (typeof r.host === 'function') ? r.host() : r.host; if (!h) return null; if (typeof r.schemeAndHttpHost === 'function') return r.schemeAndHttpHost(); var s = (typeof r.scheme === 'function') ? r.scheme() : 'https'; return s + '://' + h; })(),");
  lines.push('    routeMap: LW_ROUTE_MAP,');
  // The app's bcrypt rounds (hashing.bcrypt.rounds) — Hash::make() parity.
  const hashRounds = Number(meta.hashRounds);
  lines.push('    hashRounds: ' + (Number.isFinite(hashRounds) ? hashRounds : 12) + ',');
  lines.push('    // Live HTTP wiring from the compiled kernel: session()/old()/csrf_*()/auth().');
  lines.push('    http: ctx,');
  lines.push('  });');
  lines.push('  try {');
  // Laravel resolves the signature IN ORDER, one parameter at a time, so a
  // FormRequest validates at the moment the container reaches it. Emit every
  // param line in signature order, inserting the FormRequest validation right
  // after its own position: `store(StorePostRequest $r, Post $post)` validates
  // (422) BEFORE the model binding 404s, while `store(Post $post,
  // StorePostRequest $r)` 404s first. Emitting every param line before every
  // FormRequest line forced the model-binding 404 ahead of validation for the
  // FormRequest-first signature - the wrong status code.
  params.forEach((p, pi) => {
    lines.push(paramLines[pi]);
    const fr = formRequestAt.get(pi);
    if (fr) for (const l of fr) lines.push(l);
  });
  // The controller instance: the route method and its helpers are the class's
  // own methods, and they call each other through `$this` (`__self`). Every
  // compiled method has the shape `function (rt, ...args)`, so the instance
  // binds them and the caller hands the runtime over (the class compiler's
  // contract — the class registry's methods are `(rt, ...args)`).
  const helperNames = helperCode.map((h) => h.name);
  const selfFields = [...propertyDefaults.entries()]
    .filter(([, def]) => def.ok)
    .map(([name, def]) => {
      const key = propertyKeys.has(name) ? propertyKeys.get(name) : name;
      return JSON.stringify(key) + ': ' + JSON.stringify(def.value);
    })
    .join(', ');
  if (helperNames.length || usesThis) {
    // The controller instance: the route method and its helpers are the class's
    // own methods, and they call each other through `$this` (`__self`). Declared
    // properties ride on the same object; a property/method collision already
    // moved to its private key in `propertyKeys`.
    lines.push('    const __self = { ' + selfFields + ' };');
    // The route method is compiled with the runtime handed over: the entry
    // point wraps it so `load()`/`related()` and a helper's `(rt, ...)` shape
    // are the same here and in the class registry.
    lines.push('    __self[' + JSON.stringify(methodName) + '] = async function (rt, ...args) {');
    lines.push('      const __args = args || [];');
    for (const l of (emitted.code || '').split('\n')) {
      if (l.trim()) lines.push('  ' + l);
    }
    lines.push('    };');
    for (const h of helperCode) {
      const sig = ['rt', ...h.params.map((p) => vname(p))];
      lines.push('    __self[' + JSON.stringify(h.name) + '] = async function (' + sig.join(', ') + ') {');
      for (const l of (h.code || '').split('\n')) {
        if (l.trim()) lines.push('  ' + l);
      }
      lines.push('    };');
    }
    lines.push('    const __lwResult = await __self[' + JSON.stringify(methodName) + '](rt);');
    lines.push('    return rt.toResponse(__lwResult);');
  } else {
    // The body runs in its own function: the value it returns is converted the
    // way Laravel's Router::toResponse converts it (a string is the body, an
    // array is JSON, null is an empty 200). A method that returns nothing
    // answers an empty 200 - Laravel does not fail there.
    lines.push('    const __lwResult = await (async () => {');
    if (emitted.code) lines.push(emitted.code);
    lines.push('    })();');
    lines.push('    return rt.toResponse(__lwResult);');
  }
  lines.push('  } catch (e) {');
  lines.push('    if (e && e.lwKernel) throw e;');
  // An expectsJson request gets Laravel's JSON body (Handler::prepareJsonResponse),
  // NOT the HTML error page - the kernel's renderer makes the same choice. It is
  // computed ONCE, before the status branch: the 500 fallback below needs it too
  // (a `const` inside the branch would be a TDZ error there).
  lines.push('    const wantsJson = !!(ctx && ctx.request && typeof ctx.request.expectsJson === "function" && ctx.request.expectsJson());');
  lines.push('    if (e && e.status) {');
  lines.push('      const rendered = (!wantsJson && ctx && typeof ctx.renderErrorView === "function")');
  lines.push('        ? await ctx.renderErrorView(e.status, ctx.request, ctx, e)');
  lines.push('        : null;');
  lines.push('      if (rendered != null) {');
  lines.push('        return { status: Number(e.status) || 500, headers: { "content-type": "text/html; charset=utf-8" }, body: String(rendered) };');
  lines.push('      }');
  lines.push('      return rt.errorResponse(e);');
  lines.push('    }');
  // An error WITHOUT a status is a 500 in Laravel (the exception handler
  // renders `errors::500`). The compiled rung renders the same page instead of
  // rethrowing into the platform's plain-text fallback. An expectsJson request
  // gets prepareJsonResponse's body instead: convertExceptionToArray() answers
  // the literal 'Server Error' outside debug (never the exception's own message,
  // which would leak the internals), pretty-printed with JSON_UNESCAPED_SLASHES.
  lines.push('    if (wantsJson) {');
  lines.push('      return { status: 500, headers: { "content-type": "application/json" }, body: \'{\\n    "message": "Server Error"\\n}\' };');
  lines.push('    }');
  lines.push('    const rendered500 = (!wantsJson && ctx && typeof ctx.renderErrorView === "function")');
  lines.push('      ? await ctx.renderErrorView(500, ctx.request, ctx, e)');
  lines.push('      : null;');
  lines.push('    if (rendered500 != null) {');
  lines.push('      return { status: 500, headers: { "content-type": "text/html; charset=utf-8" }, body: String(rendered500) };');
  lines.push('    }');
  lines.push('    throw e;');
  lines.push('  }');
  lines.push('}');
  lines.push('');

  return { code: lines.join('\n'), errors: [], usedQueue: usesQueue };
}

export default { extractController, emitController };
