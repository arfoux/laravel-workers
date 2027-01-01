// compiler/src/policy.mjs — the policy compiler (build time).
//
// A Laravel policy is a class: `App\Policies\PostPolicy` with the ability
// methods (`viewAny`, `create`, `update`, ...) and an optional `before()` hook.
// The compiled rung compiles the policy methods into plain async functions and
// ships them in `dist/src/policies.generated.mjs`; the Gate check at request
// time calls them with Laravel's own rules (the guest rules, the before() hook,
// the missing-ability denial).
//
// The metadata comes from tools/policy-dump.php (the real Gate of the booted
// app): which policy answers for a model, which abilities it has, whether a
// guest may call them, and whether the app registers global Gate callbacks.
//
// Anything the compiled rung cannot answer exactly fails loud here — the
// policy is not compiled, and the routes that check it stay blocked.
import { transpileControllerMethod, vname, shortName } from './transpiler.mjs';
import { nodeName, readPhpAst } from '../../tools/static.mjs';



const normPath = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();

// ---------------------------------------------------------------------------
// the AST of the policy file
// ---------------------------------------------------------------------------

// File-level `use` imports (alias -> FQCN), the same resolution the
// controller/class compilers apply: `use Laravel\Sanctum\Sanctum as S;` maps
// S -> Laravel\Sanctum\Sanctum so a policy body's S::... resolves.
function collectPolicyUses(nodes) {
  const uses = {};
  const add = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'usegroup') {
      const prefix = nodeName(node.name).replace(/\\+$/, '');
      for (const item of node.items || []) {
        const tail = nodeName(item.name).replace(/^\\+/, '');
        if (!tail) continue;
        const full = prefix ? prefix + '\\' + tail : tail;
        const alias = item.alias ? nodeName(item.alias) : full.split('\\').pop();
        uses[alias] = full;
      }
    } else if (node.kind === 'use') {
      const full = nodeName(node.name);
      if (!full) return;
      const alias = node.alias ? nodeName(node.alias) : full.split('\\').pop();
      uses[alias] = full;
    }
  };
  for (const n of nodes || []) {
    if (!n || typeof n !== 'object') continue;
    add(n);
    if (n.kind === 'namespace') {
      for (const c of n.children || []) add(c);
    }
  }
  return uses;
}

function parsePolicyFile(file, policyFqcn) {
  const parsed = readPhpAst(file, 'policy');
  if (parsed.error) return { error: parsed.error };
  const ast = parsed.ast;
  // The dump names the policy by FQCN; a file may legally declare other classes
  // FIRST (autoloading only needs the FQCN to exist somewhere in it), so taking
  // the first `class` node compiled whatever class came first - the abilities
  // then ran another class's methods (audit #835). Match the SHORT name; an
  // anonymous class has none.
  const wanted = policyFqcn ? String(policyFqcn).split('\\').pop() : null;
  let classNode = null;
  let sawClass = false;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    if (node.kind === 'class') {
      sawClass = true;
      if (!classNode && (!wanted || nodeName(node.name) === wanted)) classNode = node;
      return;
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc') continue;
      walk(node[k]);
    }
  };
  walk(ast.children || []);
  if (!classNode) {
    return {
      error: sawClass && wanted
        ? `the policy file declares no class named ${wanted} (the dump points at ${policyFqcn})`
        : 'the policy file has no class',
    };
  }
  return { classNode, imports: collectPolicyUses(ast.children || []) };
}

function findMethod(classNode, name) {
  for (const n of classNode.body || []) {
    if (n.kind === 'method' && nodeName(n.name) === name) return n;
  }
  return null;
}

// ---------------------------------------------------------------------------
// one policy method
// ---------------------------------------------------------------------------

// The parameters of a policy method: the user, then (for an ability) the
// subject; for `before()`: the user, the ability, then the subject.
function planParams(entry, methodMeta, isBefore, opts) {
  const params = methodMeta.params || [];
  const seeds = [];
  params.forEach((p, i) => {
    const isUser = i === 0;
    const isSubject = isBefore ? i >= 2 : i === 1;
    if (isSubject) {
      const fqcn =
        p.type && !p.builtin && opts.models.has(p.type) ? p.type : entry.model;
      seeds.push({ var: vname(p.name), kind: 'model', alias: shortName(fqcn), fqcn });
      return;
    }
    if (!isUser) return;
    // the user: its declared type when it is a model the build knows, else the
    // app's auth provider model (an untyped `$user` is still that user).
    let fqcn = null;
    if (p.type && !p.builtin && opts.models.has(p.type)) fqcn = p.type;
    else if (!p.type && opts.userModel && opts.models.has(opts.userModel)) fqcn = opts.userModel;
    if (fqcn) seeds.push({ var: vname(p.name), kind: 'model', alias: shortName(fqcn), fqcn });
  });
  return seeds;
}

function compileMethod(entry, methodMeta, isBefore, opts, classNode) {
  const name = methodMeta.name;
  const label = (entry.policy || 'the policy') + '::' + name + '()';
  if (methodMeta.static) {
    return { error: 'the policy method ' + label + ' is static — Laravel calls the policy as an instance method' };
  }
  if (methodMeta.abstract) {
    return { error: 'the policy method ' + label + ' is abstract' };
  }
  if (methodMeta.file && entry.file && normPath(methodMeta.file) !== normPath(entry.file)) {
    return {
      error:
        'the policy method ' + label + ' is declared in ' + methodMeta.file + ' (a trait or a base class) — the compiled rung compiles the policy file only',
    };
  }
  if (methodMeta.returnType && !methodMeta.returnBuiltin && methodMeta.returnType !== 'mixed') {
    return {
      error:
        'the policy method ' + label + ' returns ' + methodMeta.returnType + ' — the compiled rung compiles the boolean policies only (an authorization Response carries a message the edge does not render)',
    };
  }
  const params = methodMeta.params || [];
  if (isBefore && params.length > 3) {
    return { error: 'the policy before() may take the user, the ability and one subject — ' + params.length + ' parameters are declared' };
  }
  if (!isBefore && params.length > 2) {
    return {
      error:
        'the policy method ' + label + ' may take the user and one subject — Laravel hands the policy the Gate arguments',
    };
  }
  for (const p of params) {
    if (p.variadic) {
      return { error: 'the policy method ' + label + ' has a variadic parameter — the compiled rung does not compile variadics' };
    }
    if (p.byRef) {
      return { error: 'the policy method ' + label + ' has a by-reference parameter' };
    }
  }
  const methodNode = findMethod(classNode, name);
  if (!methodNode) {
    return { error: 'the policy method ' + label + ' is not in the policy file' };
  }
  const seeds = planParams(entry, methodMeta, isBefore, opts);
  const paramVars = new Set(params.map((p) => vname(p.name)));
  const emitted = transpileControllerMethod((methodNode.body && methodNode.body.children) || [], {
    installed: opts.installed,
    models: opts.modelAliases,
    modelNotCompiled: opts.modelNotCompiled,
    modelClassFqcns: opts.modelClassFqcns,
    views: new Set(),
    indent: '',
    paramVars,
    requestVars: new Set(),
    // The policy file's own `use` statements (alias -> FQCN): an aliased
    // bound facade (`use Laravel\Sanctum\Sanctum as S;`) resolves through them.
    imports: opts.imports || {},
    // The class constants the app declares (`Post::PUBLISHED`): dumped at
    // build time, so a policy body that reads one compiles instead of
    // stopping on an unavailable constant.
    constants: opts.constants || {},
    formRequests: new Map(),
    modelVarSeeds: seeds,
  });
  if (emitted.errors.length) {
    return { error: 'the policy method ' + label + ' did not compile: ' + emitted.errors[0].message };
  }
  return {
    fn: emitted.code,
    params: params.map((p) => vname(p.name)),
    body: emitted.code,
  };
}

// ---------------------------------------------------------------------------
// the whole registry
// ---------------------------------------------------------------------------

export function compilePolicies(dump, opts = {}) {
  const globals = (dump && dump.globals) || { before: 0, after: 0, abilities: [] };
  const models = (dump && dump.models) || [];
  const modelSet = opts.models instanceof Set ? opts.models : new Set(opts.models || []);
  const modelClassFqcns = opts.modelClassFqcns || {};
  // The class names the policy body may use (the aliases the app writes +
  // the FQCNs): a model chain inside a policy (`Post::where(...)`) resolves
  // against them.
  const modelAliases =
    opts.modelAliases instanceof Set ? opts.modelAliases : new Set(Object.keys(modelClassFqcns));
  const options = {
    // The installed Composer package set (compiler/package-bindings.mjs): a
    // package-bound facade call compiles only when its owning package is
    // installed, and refuses loudly otherwise.
    installed: opts.installed !== undefined ? opts.installed : opts.installedPackages,
    models: modelSet,
    modelSet,
    modelAliases,
    modelNotCompiled: opts.modelNotCompiled || new Map(),
    modelClassFqcns,
    userModel: opts.userModel || null,
    // The dumped class constants, by alias and by FQCN.
    constants: opts.constants || {},
  };

  const meta = {};
  const entries = [];
  const errors = [];
  // The GLOBAL Gate::define() abilities, under a reserved key: a subject-less
  // `Gate::allows('x')` resolves here (the policy map is per model).
  meta.__global__ = {
    definitions: Object.fromEntries(
      Object.entries((globals && globals.definitions) || {}).filter(
        ([, d]) => d && d.kind === 'string' && d.callback
      )
    ),
    definedAbilities: Array.isArray(globals.abilities) ? globals.abilities : [],
    globalBefore: Number(globals.before) || 0,
    globalAfter: Number(globals.after) || 0,
  };

  for (const entry of models) {
    const modelMeta = {
      policy: entry.policy || null,
      error: entry.error || null,
      hasMagicCall: !!entry.hasMagicCall,
      globalBefore: Number(globals.before) || 0,
      globalAfter: Number(globals.after) || 0,
      definedAbilities: Array.isArray(globals.abilities) ? globals.abilities : [],
      before: null,
      methods: {},
      compileError: null,
    };
    meta[entry.model] = modelMeta;

    if (entry.error && entry.error !== 'no policy') {
      // The policy could not be resolved (an exception, a missing class): the
      // Gate check cannot be answered -> the route stays blocked.
      errors.push({ model: entry.model, message: 'the policy for ' + entry.model + ' could not be read: ' + entry.error });
      entries.push({ model: entry.model, policy: null, before: null, methods: {} });
      continue;
    }
    if (!entry.policy) {
      // No policy: Laravel denies every ability (the build fails loud on a
      // global Gate::define() that would answer instead).
      entries.push({ model: entry.model, policy: null, before: null, methods: {} });
      continue;
    }

    const parsed = parsePolicyFile(entry.file, entry.policy);
    if (parsed.error) {
      modelMeta.compileError = parsed.error;
      errors.push({ model: entry.model, message: parsed.error });
      entries.push({ model: entry.model, policy: entry.policy, before: null, methods: {} });
      continue;
    }

    const compiled = { before: null, methods: {} };
    let failed = null;
    const policyOptions = { ...options, imports: parsed.imports };

    if (entry.before) {
      const r = compileMethod(entry, entry.before, true, policyOptions, parsed.classNode);
      if (r.error) failed = r.error;
      else {
        compiled.before = { guest: !!entry.before.guest, fn: r.fn, params: r.params };
        modelMeta.before = { guest: !!entry.before.guest, params: (entry.before.params || []).length };
      }
    }

    if (!failed) {
      for (const [name, methodMeta] of Object.entries(entry.methods || {})) {
        const r = compileMethod(entry, methodMeta, false, policyOptions, parsed.classNode);
        if (r.error) {
          failed = r.error;
          break;
        }
        compiled.methods[name] = { guest: !!methodMeta.guest, fn: r.fn, params: r.params };
        modelMeta.methods[name] = {
          guest: !!methodMeta.guest,
          params: (methodMeta.params || []).map((p) => ({ name: p.name, type: p.type })),
        };
      }
    }

    if (failed) {
      modelMeta.compileError = failed;
      errors.push({ model: entry.model, message: failed });
      entries.push({ model: entry.model, policy: entry.policy, before: null, methods: {} });
      continue;
    }

    entries.push({ model: entry.model, policy: entry.policy, before: compiled.before, methods: compiled.methods });
  }

  return { code: emitRegistry(entries, meta.__global__ ? meta.__global__.definitions : {}), errors, meta };
}

// The generated module: the compiled policies, keyed by the model FQCN.
function emitRegistry(entries, globals) {
  const lines = [];
  lines.push('// generated by laravel-workers — the compiled policies (do not edit)');
  lines.push('// The Gate checks the edge answers: the abilities, the guest rules, before().');
  lines.push('');
  lines.push('export const policies = {');
  for (const e of entries) {
    lines.push('  ' + JSON.stringify(e.model) + ': {');
    lines.push('    policy: ' + JSON.stringify(e.policy) + ',');
    if (e.before) {
      lines.push('    before: {');
      lines.push('      guest: ' + (e.before.guest ? 'true' : 'false') + ',');
      lines.push('      fn: async (' + ['rt'].concat(e.before.params).join(', ') + ') => {');
      for (const l of String(e.before.fn || '').split('\n')) lines.push(l ? '        ' + l : l);
      lines.push('      },');
      lines.push('    },');
    } else {
      lines.push('    before: null,');
    }
    lines.push('    methods: {');
    for (const [name, m] of Object.entries(e.methods)) {
      lines.push('      ' + JSON.stringify(name) + ': {');
      lines.push('        guest: ' + (m.guest ? 'true' : 'false') + ',');
      lines.push('        fn: async (' + ['rt'].concat(m.params).join(', ') + ') => {');
      for (const l of String(m.fn || '').split('\n')) lines.push(l ? '          ' + l : l);
      lines.push('        },');
      lines.push('      },');
    }
    lines.push('    },');
    lines.push('  },');
  }
  lines.push('};');
  lines.push('');
  // The GLOBAL Gate::define() abilities (`Gate::allows('x')` with no subject):
  // the kernel's `rt.gateGlobal` reads this map, and only the compilable ones
  // (a 'Class@method' string callback) are here - a closure never reaches it.
  const globalsMap = globals || {};
  lines.push('export const gateDefinitions = ' + JSON.stringify(globalsMap, null, 2) + ';');
  lines.push('');
  lines.push('export default policies;');
  lines.push('');
  return lines.join('\n');
}

export default { compilePolicies };
