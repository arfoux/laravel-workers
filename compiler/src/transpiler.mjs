// compiler/src/transpiler.mjs
import { Collection } from '../../kernel/collections.mjs';
import { STR_METHODS, phpDecodeBytes } from '../../kernel/str.mjs';
import { ARR_METHODS } from '../../kernel/arr.mjs';
import { ADAPTER_ASYNC, ADAPTER_REFUSED } from '../../kernel/service-adapters.mjs';
import { KNOWN_RULES, SNIFFED_EXTENSIONS, SNIFFED_MIME_TYPES } from '../../kernel/validator.mjs';
// The number-literal canon (`0777` is OCTAL, `1_000` ignores the underscore):
// the SAME reader the class/controller/view-name compilers use, so one literal
// reads the same way everywhere.
import { phpNumberLiteral } from '../../tools/php-funcs.mjs';
// The shared php-parser instance (tools/static.mjs): one options object for the
// whole toolchain, so a `withPositions` drift cannot silently move the `loc`
// this file reports on a refusal.
import { phpParser } from '../../tools/static.mjs';
// The package facade → primitive table (M3): the facades that ARE a thin
// HTTP/DB call map onto the kernel/package primitives on rt; everything else
// still falls through to the catch-all LW003 and refuses loudly. The table is
// filtered by the installed Composer package set (compiler/package-bindings.mjs):
// a facade whose owning package is NOT installed is refused loudly instead of
// compiling a call that has no package behind it.
import { buildPackageBindingIndex, findPackageBinding, normalizeInstalledPackages } from '../package-bindings.mjs';

// PHP variable names are mangled to JS identifiers so reserved words ($null, $new, ...) are safe.
const vname = (name) => 'v_' + String(name).replace(/[^A-Za-z0-9_]/g, '_');
const shortName = (fqcn) => String(fqcn).split('\\').pop();
const fname = (name) => 'fn_' + String(name).replace(/[^A-Za-z0-9_]/g, '_');
// The global helpers whose runtime name differs from the Laravel one.
const RENAME_FUNCS = new Map([
  ['abort_if', 'abortIf'],
  ['abort_unless', 'abortUnless'],
  ['data_get', 'dataGet'],
  ['throw_if', 'throwIf'],
  ['throw_unless', 'throwUnless'],
]);
// The PHP built-in exceptions: the only classes a compiled controller may
// instantiate. An app class (`new App\\Exceptions\\Mine`) is not compiled
// - it fails loud, it never becomes a silent stub.
const NEW_CLASSES = new Set([
  'Exception',
  'Error',
  'ErrorException',
  'RuntimeException',
  'LogicException',
  'InvalidArgumentException',
  'OutOfRangeException',
  'OutOfBoundsException',
  'LengthException',
  'DomainException',
  'RangeException',
  'OverflowException',
  'UnderflowException',
  'UnexpectedValueException',
  'TypeError',
  'ValueError',
  'ArithmeticError',
  'DivisionByZeroError',
  'ArgumentCountError',
  'AssertionError',
  'UnhandledMatchError',
  'JsonException',
]);
// The compound-assignment operators the compiled rung supports, and the rt
// helper each one maps to. The expression form (txAssignExpr) and the statement
// form (txAssignStatement) both read this — one copy, so the two cannot drift.
const ASSIGN_HELPER = { '+': 'rt.add', '-': 'rt.sub', '.': 'rt.concat', '*': 'rt.mul', '/': 'rt.div', '%': 'rt.mod', '**': 'rt.pow' };
// The Log facade levels that compile (the padanan is the platform log).
const LOG_LEVELS = new Set(['info', 'warning', 'error', 'debug', 'notice']);
// The Mail facade methods that compile (the padanan is the mailer: log/noop/resend).
// The methods that deliver are async at the edge — the compiled code awaits them.
// The mailer's surface: the kernel's PendingMail implements to/cc/bcc/replyTo/
// subject and send(). The rest (raw, html, queue, later) is refused by BOTH
// guards below and by the kernel itself (`ADAPTER_REFUSED`,
// kernel/service-adapters.mjs) — a mail without its body, or one that never
// leaves, is a wrong answer.
const MAIL_SYNC = new Set(['to', 'cc', 'bcc', 'replyTo', 'subject']);
// The Mailable's fluent surface (Laravel's Illuminate\Mail\Mailable): the
// compiled mailable extends the kernel's base, so these methods exist there.
const MAILABLE_METHODS = new Set([
  'subject', 'view', 'with', 'from', 'to', 'cc', 'bcc', 'replyTo', 'text', 'html', 'build', 'envelope', 'content',
]);
const MAIL_ASYNC = new Set(['send', 'sendNow']);
// Why a Mail method the edge does not implement is refused. ONE wording, used
// by the facade guard and the injected-service guard, so the two can never tell
// the operator different stories (and so neither claims the kernel "does not
// implement" what it refuses on purpose).
function mailRefusedWhy(meth) {
  return (
    'Laravel builds that message itself (raw/html) or hands it to a queue consumer the worker does not have ' +
    '(queue/later), so at the edge the mail would leave without its body — or never leave at all. The compiled ' +
    'mailer sends a compiled mailable (Mail::to($user)->send(new OrderMail())) or a payload { to, subject, html|text };'
  );
}
// Laravel's Mailer::send()/sendNow() accept a Mailable instance or a view
// name. The edge only carries the first shape; a view name throws at request
// time ("mail(): the message is not a payload") and answers 500 where Laravel
// renders and sends. Refuse both the literal view shape and any dynamic first
// argument the build cannot prove is a statically constructed Mailable. One
// helper so the facade and constructor-injected mailer tell the same story.
function assertStaticMailableArg(callee, node) {
  const first = (node.arguments || [])[0];
  if (first && first.kind === 'string') {
    throw mkErr(
      'LW002',
      callee + '("' + first.value + '") is not supported — a view name is not a payload at the edge: the compiled ' +
        'mailer only carries a compiled Mailable (or an object with to/subject/html), so the view name throws at ' +
        'request time ("mail(): the message is not a payload") and the route answers 500. In Laravel the view is ' +
        'rendered with the data and the mail is sent, so the route answers 200 — send a mailable instead: ' +
        callee + '(new OrderMail()) — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  if (!first || first.kind !== 'new' || !first.what || first.what.kind !== 'name') {
    throw mkErr(
      'LW002',
      callee + '() needs a statically constructed Mailable — the first argument cannot be proven to be one at the ' +
        'build (it may be a view name, which the compiled mailer cannot render: the route would answer 500 at ' +
        'request time with "mail(): the message is not a payload" instead of sending the mail). Pass the mailable ' +
        'directly: ' + callee + '(new OrderMail()) — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
}
// The FormRequest's surface (Laravel's Illuminate\Foundation\Http\FormRequest
// IS a request): the compiled FormRequest extends the kernel's base, so these
// methods exist there. The rest of the request surface is NOT compiled - it
// fails loud.
const FORM_REQUEST_METHODS = new Set(['merge', 'input', 'all', 'user']);
function mkErr(code, message, loc, hint) {
  const e = new Error(message);
  e.lw = { code, message, line: loc?.start?.line ?? 0, column: loc?.start?.column ?? 0, hint: hint || '' };
  return e;
}

// A PHP numeric literal is a float iff its source text has '.' or an exponent.
function floatish(node) {
  if (node && node.kind === 'number') {
    return /[.eE]/.test(String(node.value));
  }
  if (node && node.kind === 'unary') {
    return floatish(node.what || node.expr || node.operand);
  }
  return false;
}

function txOffsetKey(node) {
  if (!node) return 'null';
  if (node.kind === 'identifier' || node.kind === 'name') return JSON.stringify(String(node.name));
  if (node.kind === 'string') return JSON.stringify(node.value);
  return tx(node);
}

// ---- PHP 8 precedence fix for mixed '.' / '+' / '-' chains (php-parser = PHP 7) ----
const ADDSUB = new Set(['+', '-', '.']);
function flattenMix(node, out) {
  if (node.kind === 'bin' && ADDSUB.has(node.type)) {
    flattenMix(node.left, out);
    out.push(node.type);
    flattenMix(node.right, out);
  } else {
    out.push(node);
  }
}
function txMix(node) {
  const flat = [];
  flattenMix(node, flat);
  const outStack = [];
  const opStack = [];
  const prec = { '.': 1, '+': 2, '-': 2 };
  const apply = () => {
    const op = opStack.pop();
    const b = outStack.pop();
    const a = outStack.pop();
    const fn = op === '.' ? 'rt.concat' : (op === '+' ? 'rt.add' : 'rt.sub');
    outStack.push(fn + '(' + a + ', ' + b + ')');
  };
  for (const it of flat) {
    if (typeof it === 'string') {
      while (opStack.length && prec[opStack[opStack.length - 1]] >= prec[it]) apply();
      opStack.push(it);
    } else {
      outStack.push(tx(it));
    }
  }
  while (opStack.length) apply();
  return outStack[0];
}

// ---- expression translation ----
// PHP's global `json_encode()`/`json_decode()` option constants
// (php.net/json.constants, read off the PHP 8.3 oracle). Their values are
// fixed integers, so the transpiler emits the number: the app writes
// `json_encode($v, JSON_UNESCAPED_SLASHES)` and the compiled side must see 64.
const JSON_FLAG_CONSTANTS = new Map([
  ['JSON_HEX_TAG', 1],
  ['JSON_HEX_AMP', 2],
  ['JSON_HEX_APOS', 4],
  ['JSON_HEX_QUOT', 8],
  ['JSON_FORCE_OBJECT', 16],
  ['JSON_NUMERIC_CHECK', 32],
  ['JSON_UNESCAPED_SLASHES', 64],
  ['JSON_PRETTY_PRINT', 128],
  ['JSON_UNESCAPED_UNICODE', 256],
  ['JSON_PARTIAL_OUTPUT_ON_ERROR', 512],
  ['JSON_PRESERVE_ZERO_FRACTION', 1024],
  ['JSON_INVALID_UTF8_IGNORE', 1048576],
  ['JSON_INVALID_UTF8_SUBSTITUTE', 2097152],
  ['JSON_THROW_ON_ERROR', 4194304],
]);
// Decode a PHP string literal from its source text: \xNN/\NNN/\u{...}/\n
// escapes produce raw bytes, and phpDecodeBytes maps invalid byte sequences to
// the runtime's byte markers instead of replacing or mangling them.
function pushUtf8(out, cp) {
  if (cp < 0x80) out.push(cp);
  else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
  else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
}
function phpLiteralString(node) {
  const raw = typeof node.raw === 'string' ? node.raw : '';
  let r = raw;
  if (/^[bB]['"]/.test(r)) r = r.slice(1);
  const q = r[0];
  if ((q !== "'" && q !== '"') || r[r.length - 1] !== q || r.length < 2) return node.value;
  const body = r.slice(1, -1);
  const out = [];
  for (let i = 0; i < body.length; i++) {
    let ch = body[i];
    if (ch === '\\' && i + 1 < body.length) {
      const next = body[++i];
      if (q === "'") {
        if (next === '\\' || next === "'") out.push(next.charCodeAt(0));
        else { out.push(0x5c); pushUtf8(out, next.codePointAt(0)); }
        continue;
      }
      if (next === 'n') { out.push(10); continue; }
      if (next === 'r') { out.push(13); continue; }
      if (next === 't') { out.push(9); continue; }
      if (next === 'v') { out.push(11); continue; }
      if (next === 'e') { out.push(27); continue; }
      if (next === 'f') { out.push(12); continue; }
      if (next === '\\' || next === '"' || next === '$') { out.push(next.charCodeAt(0)); continue; }
      if (next === 'x' || next === 'X') {
        const m = body.slice(i + 1).match(/^[0-9a-fA-F]{1,2}/);
        if (m) { out.push(parseInt(m[0], 16)); i += m[0].length; continue; }
        out.push(0x5c); pushUtf8(out, next.codePointAt(0)); continue;
      }
      if (next >= '0' && next <= '7') {
        const m = body.slice(i).match(/^[0-7]{1,3}/);
        out.push(parseInt(m[0], 8) & 0xff);
        i += m[0].length - 1;
        continue;
      }
      if (next === 'u' && body[i + 1] === '{') {
        const close = body.indexOf('}', i + 2);
        if (close !== -1 && /^[0-9a-fA-F]+$/.test(body.slice(i + 2, close))) {
          pushUtf8(out, parseInt(body.slice(i + 2, close), 16));
          i = close;
          continue;
        }
      }
      out.push(0x5c);
      pushUtf8(out, next.codePointAt(0));
      continue;
    }
    const cp = body.codePointAt(i);
    if (cp > 0xffff) i++;
    pushUtf8(out, cp);
  }
  return phpDecodeBytes(Uint8Array.from(out));
}
// A view's property read on a model the build typed: refuse an uncompiled
// relation/accessor the controller path would refuse (LW003), instead of
// emitting a runtime property read that answers 500 on every request.
function refuseUnsupportedViewModelProp(what, name, node) {
  if (!VIEW_MODE || CLOSURE_DEPTH !== 0 || !VIEW_DATA_KINDS) return;
  if (!what || what.kind !== 'variable') return;
  const phpVar = String(what.name || '').replace(/^v_/, '');
  const kind = VIEW_DATA_KINDS.get(phpVar);
  if (!kind || typeof kind !== 'object' || kind.kind !== 'model') return;
  const rels = Array.isArray(kind.relations) ? kind.relations : [];
  const unsupported = Array.isArray(kind.unsupportedRelations) ? kind.unsupportedRelations : [];
  if (!rels.includes(name) && unsupported.includes(name)) {
    throw mkErr(
      'LW003',
      'the model attribute "' + name + '" is not compiled (a relation or an accessor?) - the compiled rung supports declared hasMany/hasOne/belongsTo relations only; ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
}

function tx(node) {
  if (!node) throw mkErr('LW002', 'missing expression', null);
  switch (node.kind) {
    case 'string':
      return JSON.stringify(phpLiteralString(node));
    case 'number': {
      // The int/float distinction matters (PHP's `===` and `match`): 1 and 1.0
      // are different values, so a float literal must stay a float literal.
      const raw = String(node.value);
      if (/[.eE]/.test(raw)) return raw;
      // An INTEGER literal is read with PHP's own reader: php-parser keeps the
      // RAW text, so `Number()` answered 777 for the OCTAL `0777` (PHP: 511),
      // 17 for `017` (PHP: 15) and NaN (emitted as the JS `NaN`) for `1_000`
      // (PHP: 1000) — a silently wrong value at request time with a green build.
      // `phpNumberLiteral()` is the canon (hex/bin/oct/underscore); an integer
      // outside JSON number safety stays "cannot inline" (loud, LW002) instead
      // of a silently rounded double.
      const n = phpNumberLiteral(raw);
      if (n === null) {
        throw mkErr('LW002', 'the integer literal ' + raw + ' is outside the integer-safe range the edge can hold', node.loc);
      }
      return String(n);
    }
    case 'boolean':
      return node.value ? 'true' : 'false';
    case 'null':
    case 'nullkeyword':
      return 'null';
    case 'name':
      // PHP's global array_filter() flags: their values are fixed, and the
      // transpiler emits them numerically so the eager argument pass (which
      // runs before array_filter()'s own handler) does not die on them.
      if (node.name === 'ARRAY_FILTER_USE_KEY') return '2';
      if (node.name === 'ARRAY_FILTER_USE_BOTH') return '1';
      // PHP's global json_encode() flags (php.net/json.constants): fixed
      // integers, emitted numerically. Without them the app's most ordinary
      // option - `collect($x)->toJson(JSON_UNESCAPED_UNICODE)` or
      // `json_encode($v, JSON_UNESCAPED_SLASHES)` - failed the BUILD with
      // "bare identifier not allowed" (PHP answers a JSON string).
      if (JSON_FLAG_CONSTANTS.has(node.name)) return String(JSON_FLAG_CONSTANTS.get(node.name));
      throw mkErr('LW002', 'bare identifier not allowed: ' + node.name, node.loc);
    case 'identifier':
      return JSON.stringify(String(node.name));
    case 'variable':
      if (node.name === 'this' && CTX) {
        // Inside a compiled class method, `$this` is the instance (the method
        // is a plain function, so `this` is the object it is called on). A
        // constructor compiles into a factory, so it names its own object.
        if (CTX.classMethod) return CTX.thisVar || 'this';
        // A CONTROLLER's own methods are compiled the same way (the class
        // surface): `$this` is the instance object built in the handler
        // (`__self`). It is a const in the enclosing scope, so a closure
        // captures it lexically - that is why this flag is NOT classMethod
        // (which would also switch the FormRequest hook gate and the closure
        // `this`-binding, both of which belong to the class compiler).
        if (CTX.classSurface) return CTX.thisVar || '__self';
        throw mkErr(
          'LW002',
          '$this is not supported in transpiled controllers — a controller\'s own methods (its private helpers) are not ' +
            'compiled: inline the helper into the route method, or ' +
            PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return vname(node.name);
    case 'encapsed': {
      const parts = node.parts || node.value || [];
      if (!parts.length) return "''";
      let acc = null;
      for (const p of parts) {
        const piece = p.expression ? tx(p.expression) : JSON.stringify(p.value ?? '');
        acc = acc === null ? piece : 'rt.concat(' + acc + ', ' + piece + ')';
      }
      return acc;
    }
    case 'offsetlookup': {
      // `$arr[]` (a read without an offset) is a PHP warning + null; the
      // compiled side must not read a "null" key.
      if (!node.offset) {
        throw mkErr('LW002', 'an array read without an offset ($arr[]) is not compiled', node.loc, PORT_HINT);
      }
      // A NEGATIVE offset (`$s[-1]`): PHP 7.1+ returns the character from the
      // end of the string; a plain JS index would be undefined (an empty
      // answer where Laravel answers a character).
      const offsetNode = node.offset;
      if (offsetNode && offsetNode.kind === 'unary' && offsetNode.type === '-') {
        return 'rt.strOffset(' + tx(node.what) + ', ' + tx(offsetNode.what) + ')';
      }
      return tx(node.what) + '[' + txOffsetKey(node.offset) + ']';
    }
    case 'staticlookup': {
      // `SomeClass::CONSTANT` — a class constant read (e.g. RouteServiceProvider::HOME).
      // The value is dumped at build time (tools/constants-dump.php) and baked into
      // the handler, so the edge never has to know the class.
      const cls = node.what && node.what.name;
      const name = node.offset && node.offset.name;
      if (typeof cls !== 'string' || typeof name !== 'string') {
        throw mkErr('LW002', 'unsupported class constant access', node.loc);
      }
      // `Model::class` — the class name as a string. Only a model the build knows
      // can be named at the edge (the Gate check uses it as its subject).
      if (name === 'class') {
        const alias = String(cls).replace(/^\\/, '');
        const fqcn = CTX && CTX.modelClassFqcns ? CTX.modelClassFqcns.get(alias) : null;
        if (!fqcn) {
          throw mkErr(
            'LW002',
            'the class name ' + alias + '::class is not available at the edge — only a registered Eloquent model can be named — ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        return JSON.stringify(fqcn);
      }
      const constants = CTX && CTX.constants ? CTX.constants : null;
      const value = constants ? constants[cls] : null;
      if (value && Object.prototype.hasOwnProperty.call(value, name)) {
        return JSON.stringify(value[name]);
      }
      throw mkErr(
        'LW002',
        'class constant ' + cls + '::' + name + ' is not available at the edge — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    case 'propertylookup': {
      const name = node.offset && node.offset.name;
      if (typeof name !== 'string') {
        throw mkErr('LW002', 'unsupported property access', node.loc);
      }
      // `$request->files` read as a PROPERTY. The method-call form
      // (`$request->files()`) is refused in txRequestCall via REQUEST_DENY, but
      // the property form reached the generic rt.prop() below and answered null
      // where Laravel hands Symfony's FileBag — a silent divergence. In Laravel
      // `files` is a property, not a method, so neither spelling has a compiled
      // equivalent: refuse loudly and point at the compiled upload surface. The
      // receiver test keeps this to a request variable, so every other
      // property read still goes through rt.prop() unchanged.
      if (
        CTX && CTX.requestVars && node.what && node.what.kind === 'variable' &&
        CTX.requestVars.has(vname(node.what.name)) && name === 'files'
      ) {
        throw mkErr(
          'LW002',
          "$request->files is not compiled — in Laravel it is Symfony's FileBag (a property, not a method): " +
            "use $request->file('x') (the uploaded file) or $request->allFiles() (every file); " + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      // In a view any property read may be an Eloquent relation: the runtime
      // resolves attributes first and lazy-loads declared relations (awaiting
      // the D1 query). Closures stay sync, so a property inside one keeps the
      // plain read; a relation there is a build-time/request-time failure.
      if (VIEW_MODE && CLOSURE_DEPTH === 0) {
        refuseUnsupportedViewModelProp(node.what, name, node);
        return txAwait('rt.viewProp(' + tx(node.what) + ', ' + JSON.stringify(name) + ')', node, 'view property ->' + name);
      }
      if (isThisAttributes(node.what, name)) return tx(node.what) + '.attributes';
      if (CTX && node.what && node.what.kind === 'call') refuseNoChain(node.what, node.loc);
      // A relation / an accessor read as a property (`$post->comments`,
      // `$request->user()->posts`, `Post::find(1)->user`). Any model-valued
      // receiver is resolved, not only a plain variable: the build knows the
      // model's declared relations and its uncompiled app methods.
      if (CTX && CTX.controller) {
        const ownerFqcn = modelExprFqcn(node.what);
        if (ownerFqcn) {
          markModelUsed(ownerFqcn);
          // A DECLARED relation (`$post->comments`): Eloquent loads it lazily
          // when it is read as a property (Model::getRelationValue() hits the
          // database when the relation is not loaded), so the compiled read is
          // the awaited runtime load - the same query, the same Collection.
          const declared = CTX.modelRelations ? CTX.modelRelations.get(ownerFqcn) : null;
          if (declared && Object.prototype.hasOwnProperty.call(declared, name)) {
            const rel = declared[name];
            if (rel && rel.related) markModelUsed(rel.related);
            // The PARENTHESES are load-bearing: `await rt.modelRelation(x).m()`
            // awaits the method call on the un-awaited promise (`.m` is
            // undefined -> a TypeError at request time), while
            // `(await rt.modelRelation(x)).m()` awaits the load first. txAwait
            // also refuses a relation read inside a closure (the closure is
            // sync, so the await would be a syntax error).
            return txAwait(
              'rt.modelRelation(' + tx(node.what) + ', ' + JSON.stringify(name) + ')',
              node,
              'the relation ' + name
            );
          }
          const names = CTX.modelNotCompiled ? CTX.modelNotCompiled.get(ownerFqcn) : null;
          if (names && names.includes(name)) {
            throw mkErr(
              'LW003',
              'the model attribute "' + name + '" is not compiled (a relation or an accessor?) - the compiled rung supports declared hasMany/hasOne/belongsTo relations only; ' + PORT_HINT,
              node.loc,
              PORT_HINT
            );
          }
        }
      }
      return 'rt.prop(' + tx(node.what) + ', ' + JSON.stringify(thisPropKey(name, node.what)) + ')';
    }
    // `$a?->b` — PHP's nullsafe property access. The receiver is evaluated
    // once; a null/undefined receiver short-circuits the WHOLE chain to null
    // (PHP: `$a?->b->c` is null when $a is null), which falls out of the
    // null-propagating rt.prop() for the later `->` links. php-parser's node
    // kind is `nullsafepropertylookup` (the older `nullsafeproperty` spelling
    // is kept for safety).
    case 'nullsafeproperty':
    case 'nullsafepropertylookup': {
      const name = node.offset && node.offset.name;
      if (typeof name !== 'string') throw mkErr('LW002', 'unsupported property access', node.loc);
      if (VIEW_MODE && CLOSURE_DEPTH === 0) {
        refuseUnsupportedViewModelProp(node.what, name, node);
        return txAwait('rt.nsviewProp(' + tx(node.what) + ', ' + JSON.stringify(name) + ')', node, 'view property ->' + name);
      }
      if (isThisAttributes(node.what, name)) return tx(node.what) + '.attributes';
      return 'rt.nsprop(' + tx(node.what) + ', ' + JSON.stringify(thisPropKey(name, node.what)) + ')';
    }
    case 'bin':
      return txBin(node);
    case 'unary': {
      const t = node.type;
      const expr = node.what || node.expr || node.argument || node.operand;
      if (t === '!') return 'rt.not(' + tx(expr) + ')';
      if (t === '-') return 'rt.neg(' + tx(expr) + (floatish(expr) ? ', true' : '') + ')';
      if (t === '+') return 'rt.plus(' + tx(expr) + ')';
      throw mkErr('LW002', 'unsupported unary ' + t, node.loc);
    }
    case 'post':
    case 'pre': {
      const op = node.type === '+' ? '++' : '--';
      // An increment on a property (`$post->views++`) is not a valid JS
      // assignment target - it would throw a ReferenceError at request time
      // (the build stays green, the route 500s).
      if (node.what && node.what.kind === 'propertylookup') {
        throw mkErr(
          'LW002',
          'an increment on a property (' + tx(node.what) + ') is not compiled — PHP increments the attribute, and the ' +
            'compiled side would throw at request time — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return node.kind === 'post' ? tx(node.what) + op : op + tx(node.what);
    }
    case 'retif': {
      // The elvis operator (`$a ?: $b`): the test is evaluated ONCE (PHP
      // evaluates it once - emitting it twice would run a side effect twice).
      if (!node.trueExpr) {
        // The elvis operator (`$a ?: $b`): the test is evaluated ONCE (PHP
        // evaluates it once - emitting it twice would run a side effect
        // twice), and the else branch runs only when the test is falsy (PHP
        // is lazy here too).
        return 'rt.elvis(() => (' + tx(node.test) + '), () => (' + tx(node.falseExpr) + '))';
      }
      const test = tx(node.test);
      return '(rt.truthy(' + test + ') ? ' + tx(node.trueExpr) + ' : ' + tx(node.falseExpr) + ')';
    }
    case 'match': {
      const arms = (node.arms || []).map((a) => {
        const conds = a.conds && a.conds.length ? '[' + a.conds.map(tx).join(', ') + ']' : 'null';
        return '[' + conds + ', () => (' + tx(a.body) + ')]';
      });
      return 'rt.match(' + tx(node.cond) + ', ' + arms.join(', ') + ')';
    }
    case 'isset': {
      const vars = (node.variables || []).map(tx);
      return 'rt.isset(' + vars.join(', ') + ')';
    }
    case 'empty':
      return 'rt.empty(' + tx(node.expression) + ')';
    case 'assign':
      return txAssignExpr(node);
    case 'array': {
      const items = node.items || [];
      // The spread (`[...$a, ...$b]`): the values of the array, in order (the
      // keys are dropped - PHP's spread builds a list).
      const spread = items.filter((it) => it.unpack);
      if (spread.length) {
        if (items.some((it) => it.key != null)) {
          throw mkErr(
            'LW002',
            'an array literal that mixes an explicit key with a spread is not compiled - PHP appends the spread parts after ' +
              'the keyed elements and only INTEGER keys may be spread (a string key is a fatal error); ' +
              PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        return '[' + items.map((it) => (it.unpack ? '...rt.spread(' + tx(it.value) + ')' : tx(it.value))).join(', ') + ']';
      }
      const isAssoc = items.some((it) => it.key != null);
      // A keyless element carries PHP's implicit integer key (the highest
      // integer key seen so far, plus one). It is knowable at build time only
      // when every key is a literal; a computed key before a keyless element
      // cannot be classified, so the build stops instead of guessing. The
      // implicit keys are materialized as an rt.assoc() pair list: its encoder
      // emits a JSON array when they form a 0..n-1 list and an object
      // otherwise, exactly like PHP. (Without this, `['a' => 1, 'b']` emitted
      // a bogus `"null"` key and `['a' => 1, 0 => 2, 'z']` crashed on
      // `it.key.value`.)
      if (isAssoc && items.some((it) => it.key == null)) {
        const pairs = [];
        let nextIndex = 0;
        for (const it of items) {
          let key;
          if (it.key == null) {
            key = String(nextIndex);
            nextIndex += 1;
          } else if (
            it.key.kind === 'number' ||
            (it.key.kind === 'string' && /^\d+$/.test(String(it.key.value)))
          ) {
            const n = Number(it.key.value);
            key = String(n);
            if (n >= nextIndex) nextIndex = n + 1;
          } else if (it.key.kind === 'string') {
            key = String(it.key.value);
          } else {
            throw mkErr(
              'LW002',
              'an array literal mixes a keyless element with a computed key - PHP\'s implicit index cannot be known at build time; write the index explicitly — ' +
                PORT_HINT,
              node.loc,
              PORT_HINT
            );
          }
          pairs.push('[' + JSON.stringify(key) + ', ' + tx(it.value) + ']');
        }
        return 'rt.assoc([' + pairs.join(', ') + '])';
      }
      if (isAssoc) {
        // PHP preserves the INSERTION order of the keys, and a JS object does
        // not: an integer-like key ("0", "12") is enumerated BEFORE the string
        // keys, so `['id' => 1, 0 => 'z']` would encode as
        // `{"0":"z","id":1}` where PHP answers `{"id":1,"0":"z"}` (a probe).
        // A literal that mixes both kinds is therefore built through
        // `rt.assoc()`, which records the order (a non-enumerable marker) for
        // the encoder and the iterators. A dynamic key cannot be classified at
        // build time, so it keeps the plain object.
        const literalKeys = items.filter((it) => it.key != null).map((it) => it.key);
        const isIntKey = (k) =>
          (k.kind === 'number' && Number.isInteger(Number(k.value))) ||
          (k.kind === 'string' && /^\d+$/.test(String(k.value)));
        const allLiteral = literalKeys.every((k) => k.kind === 'number' || k.kind === 'string');
        const mixed =
          allLiteral &&
          literalKeys.some(isIntKey) &&
          literalKeys.some((k) => !isIntKey(k));
        if (mixed) {
          const pairs = items.map(
            (it) => '[' + JSON.stringify(String(it.key.value)) + ', ' + tx(it.value) + ']'
          );
          return 'rt.assoc([' + pairs.join(', ') + '])';
        }
        const pairs = items.map((it) => txOffsetKey(it.key) + ': ' + tx(it.value));
        return '{' + pairs.join(', ') + '}';
      }
      return '[' + items.map((it) => tx(it.value)).join(', ') + ']';
    }
    case 'new':
      // `new SomeException('msg')` - the PHP built-in exceptions only. The
      // class name is resolved by PHP already (an unqualified name falls
      // back to the global namespace), so it is matched as written.
      if (!node.what || node.what.kind !== 'name') {
        throw mkErr(
          'LW002',
          'new <expression> is not supported - only the PHP built-in exceptions compile; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      const cls = String(node.what.name).replace(/^\\/, '');
      const ctorArgs = (node.arguments || []).map(tx).join(', ');
      // The app classes the build compiled (the event classes and their
      // listeners): `new PostPublished($id)` -> the compiled constructor.
      if (CTX && CTX.classFqcns) {
        const fqcn = CTX.classFqcns.get(cls) || (CTX.classes && CTX.classes.has(cls) ? cls : null);
        if (fqcn) {
          // The compiled class (a listener, a service, a mailable): the handler
          // needs the class registry (the runtime builds the instance).
          CTX.usedClasses = true;
          // The class this method instantiates: the build needs the graph (a
          // route that reaches a class that sends a mailable needs that
          // mailable's view). The RESOLVED name is recorded - the same one
          // the compiled code instantiates, so the graph and the code agree.
          if (CTX.instantiated) CTX.instantiated.add(fqcn);
          return 'rt.newClass(' + JSON.stringify(fqcn) + (ctorArgs ? ', [' + ctorArgs + ']' : ', []') + ')';
        }
      }
      // A MODEL: the edge has no Eloquent instance (the compiled rung has the
      // query builder, not the model), so the reason must name the model -
      // "only the PHP built-in exceptions compile" is true but misleading (the
      // app asked for its own model), and so is "the app classes are not
      // compiled" (the model is not an app CLASS the compiler could take).
      const modelFqcn = CTX && CTX.modelClassFqcns ? CTX.modelClassFqcns.get(cls) : null;
      if (modelFqcn) {
        throw mkErr(
          'LW002',
          'new ' + cls + '() is not supported — the model ' + modelFqcn +
            ' is not compiled at the edge (the compiled rung has the query builder, not the Eloquent instance); ' +
            PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      if (cls.includes('\\')) {
        // A mailable (the app's Mail namespace): it renders its own Blade
        // view, so the compiled rung could not prove the payload. The build
        // stops with that reason, not with "the class is unknown".
        if (/\\Mail\\/.test(cls)) {
          throw mkErr(
            'LW002',
            'new ' + cls + '() is not supported — ' + MAILABLE_REASON + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        throw mkErr(
          'LW002',
          'new ' + cls + '() is not supported - the app classes are not compiled (the class compiler compiles the ' +
            'event classes and their listeners); ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      if (!NEW_CLASSES.has(cls)) {
        throw mkErr(
          'LW002',
          'new ' + cls + '() is not supported - only the PHP built-in exceptions compile (' +
            [...NEW_CLASSES].join(', ') + '); ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return 'rt.newError(' + JSON.stringify(cls) + (ctorArgs ? ', ' + ctorArgs : '') + ')';
    case 'call':
      return txCall(node);
    case 'closure':
      return txClosure(node);
    case 'arrowfunc':
      return txArrowFunc(node);
    case 'cast': {
      // `(string) $x`, `(int) $x`, `(bool) $x`, `(float) $x` — the PHP casts.
      const type = String(node.type || '').toLowerCase();
      const value = node.expr ? tx(node.expr) : 'null';
      if (type === 'string') return 'rt.str(' + value + ')';
      if (type === 'int' || type === 'integer') return 'rt.intval(' + value + ')';
      if (type === 'bool' || type === 'boolean') return 'rt.truthy(' + value + ')';
      if (type === 'float' || type === 'double' || type === 'real') {
        return 'rt.floatval(' + value + ')';
      }
      // `(object) $x` — PHP's cast to stdClass. A list becomes an object with
      // the stringified numeric keys; an object (a model, a stdClass, an assoc
      // array) is answered as-is (PHP's identity for an object); null becomes
      // the empty object, a scalar wraps under the `scalar` property. See
      // rt.objectCast() for the oracle-checked semantics.
      if (type === 'object') return 'rt.objectCast(' + value + ')';
      throw mkErr(
        'LW002',
        'the (' + type + ') cast is not compiled (string, int, bool, float and object are) - ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    // `foo(name: $v)` — PHP 8 named arguments. The kernel compiles positionally;
    // name them so the refusal does not read as an unknown construct.
    case 'namedargument':
      // Reachable only outside a call's argument list (txCall refuses the
      // keyword arguments itself); keep the specific wording either way.
      throw mkErr(
        'LW002',
        'named arguments (' + (node.name || '?') + ': ...) are not compiled - pass the arguments positionally; ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    default:
      throw mkErr('LW002', 'unsupported expression kind ' + node.kind, node.loc);
  }
}

// PHP's `??` tolerates null anywhere in an offset chain: `$a['b']['c'] ?? 'd'`
// answers 'd' when $a (or $a['b']) is null. Native JS throws a TypeError on
// `null['b']`. Under `??` the offset links become optional-chained reads, so a
// null/undefined base yields undefined and the native `??` takes the fallback.
// Leaving the right arm as a native `??` operand preserves PHP's short-circuit
// (the fallback is never evaluated when the left side is set) and evaluates
// the base once. Outside `??` the plain `[...]` read is unchanged - a normal
// read over null keeps PHP's warning-on-null surface instead of being silently
// null-safe.
function txCoalesceLeft(node) {
  if (!node) return tx(node);
  if (node.kind === 'offsetlookup' && node.offset) {
    const off = node.offset;
    // A negative string offset already routes through the null-safe rt.strOffset().
    if (off.kind === 'unary' && off.type === '-') return tx(node);
    return '(' + txCoalesceLeft(node.what) + ')?.[' + txOffsetKey(off) + ']';
  }
  return tx(node);
}

function txBin(node) {
  const t = node.type;
  const L = () => tx(node.left);
  const R = () => tx(node.right);
  // php-parser uses PHP 7 precedence where '.' sits at the same level as '+'/'-'.
  // PHP 8 lowered '.' below '+'/'-'; re-associate mixed chains to match PHP 8 bytes.
  if (t === '.' || t === '+' || t === '-') return txMix(node);
  switch (t) {
    case '??':
      // PHP's `??` short-circuits: the right side runs only when the left is
      // null. The native JS `??` does the same (and the left side is
      // evaluated once). An offset read on a null base must become an
      // optional-chained read first (PHP tolerates it, JS throws).
      return '(' + txCoalesceLeft(node.left) + ' ?? ' + R() + ')';
    case '||':
      return '(' + L() + ' || ' + R() + ')';
    case '&&':
      return '(' + L() + ' && ' + R() + ')';
    case 'or':
      return 'rt.or(() => (' + L() + '), () => (' + R() + '))';
    case 'and':
      return 'rt.and(() => (' + L() + '), () => (' + R() + '))';
    case '==':
      return 'rt.looseEq(' + L() + ', ' + R() + ')';
    case '!=':
      return 'rt.looseNe(' + L() + ', ' + R() + ')';
    case '===':
      return 'rt.strictEq(' + L() + ', ' + R() + ', ' + floatish(node.left) + ', ' + floatish(node.right) + ')';
    case '!==':
      return 'rt.strictNe(' + L() + ', ' + R() + ', ' + floatish(node.left) + ', ' + floatish(node.right) + ')';
    case '<':
      return 'rt.lt(' + L() + ', ' + R() + ')';
    case '>':
      return 'rt.gt(' + L() + ', ' + R() + ')';
    case '<=':
      return 'rt.lte(' + L() + ', ' + R() + ')';
    case '>=':
      return 'rt.gte(' + L() + ', ' + R() + ')';
    case '+':
      return 'rt.add(' + L() + ', ' + R() + ')';
    case '-':
      return 'rt.sub(' + L() + ', ' + R() + ')';
    case '*':
      return 'rt.mul(' + L() + ', ' + R() + ')';
    case '/':
      return 'rt.div(' + L() + ', ' + R() + ')';
    case '%':
      return 'rt.mod(' + L() + ', ' + R() + ')';
    case '**':
      return 'rt.pow(' + L() + ', ' + R() + ')';
    case 'instanceof':
      // NOT compiled: the runtime has no general class identity/inheritance
      // (`__lwClass` marks a compiled class instance, but a Blade component
      // class like ComponentAttributeBag has no kernel counterpart at all), so
      // mapping it to a helper would move a BUILD-TIME refusal into a
      // request-time 500 - the opposite of the promise. The message names the
      // real cause instead: Laravel's Blade compiler emits this operator for
      // every `<x-...>` component (CompilesComponents::compileClassComponentOpening),
      // and COMPILED.md lists components as port-required.
      throw mkErr(
        'LW002',
        'the `instanceof` operator is not compiled (the compiled rung has no general class inheritance). ' +
          "Laravel's Blade compiler emits it for every <x-...> component, which is a documented gap: " +
          PORT_HINT,
        node.loc,
        PORT_HINT
      );
    default:
      throw mkErr('LW002', 'unsupported operator ' + t, node.loc);
  }
}

// function table is injected by `transpile` (module-level, per-parse)
let FUNCS = new Set();

// The variables the compiled code sets itself (PHP's get_defined_vars()): the
// data the view/controller was given is not in here — only the locals.
let LOCAL_VARS = [];

// ---- controller transpilation state (injected by `transpileControllerMethod`) ----
// CTX is null when compiling Blade views; set to {models, views} when compiling a
// controller method body. It enables: model query chains, redirect()/response()->json(),
// view()/abort()/compact(), and await-based async codegen for D1 queries.
let CTX = null;
// PHP keeps properties and methods in separate namespaces; the compiled class
// object has one. When the class compiler renames a colliding property onto a
// private key, `$this->name` must read/write that key - not the prototype
// method that rt.newClass() binds under the public name.
function thisPropKey(name, what) {
  if (CTX && CTX.propertyKeys && what && what.kind === 'variable' && what.name === 'this') {
    const mapped = CTX.propertyKeys.get(name);
    if (mapped) return mapped;
  }
  return name;
}
// Eloquent's compiled accessors/mutators read and write the raw attributes bag
// (`$this->attributes['title']`). The generated model class exposes that bag as
// the JS property `attributes`; `rt.prop()`/`rt.propSet()` would route through
// Model.get()/set() (and a mutator would recurse into itself), so `$this`'s
// `attributes` in a compiled class method is emitted as the direct property.
function isThisAttributes(what, name) {
  return (
    !!CTX &&
    !!CTX.classMethod &&
    name === 'attributes' &&
    what &&
    what.kind === 'variable' &&
    what.name === 'this'
  );
}

// The VIEW compile context: a view IS a compile context (Laravel's views call the
// HTTP helpers - `@csrf` compiles to `echo csrf_field();`, forms read
// `old('x')`), so the CTX-gated helpers resolve to rt.* there instead of being
// refused as "no compile context". Kept separate from CTX so the controller
// branches (which read CTX.models/jobs/classes) never see a half-built map.
let VIEW_MODE = false;
// A view that awaits a model property / auth call / nested render is emitted
// as an async function; rt.view() adopts the returned Promise.
let VIEW_ASYNC = false;
let CLOSURE_DEPTH = 0;
// The kinds of the view data: a Blade view carries no type information, so the
// build tells the compiler what the view receives ({ paginator: 'paginator' }
// for the pagination view).
let VIEW_DATA_KINDS = null;

// Static model calls that START a chain (return a query builder, no await).
const MODEL_STATIC_START = new Set(['where', 'whereIn']);
// Static model calls that are terminal (return a Promise, must be awaited).
// `create` writes a row (Eloquent::create) — it needs the D1 binding.
const MODEL_STATIC_TERMINAL = new Set(['find', 'findOrFail', 'all', 'create', 'paginate']);
// Chainable builder methods (kernel db.mjs API). Keep in sync with kernel/db.mjs.
const MODEL_CHAIN_BUILDER = new Set([
  'where', 'orWhere', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull',
  'orderBy', 'orderByDesc', 'latest', 'oldest', 'limit', 'offset', 'select',
]);
// Terminal builder methods (return a Promise). They are the builder's own
// promise-returning methods: Laravel's Eloquent\Builder::get() answers a
// Collection (Illuminate/Database/Eloquent/Builder.php:926), so the call must
// be awaited — in the chain form AND in the variable form ($q = Post::where();
// $q->get()).
const MODEL_CHAIN_TERMINAL = new Set(['first', 'firstOrFail', 'findOrFail', 'get', 'count', 'pluck', 'value', 'paginate']);
// The paginator's surface (kernel/paginator.mjs - the LengthAwarePaginator).
// `links()` renders the pagination view (the compiled `pagination::tailwind`).
// The Carbon surface the runtime implements (`rt.now()`/date attributes). A view
// may call these on a date value; nothing else is opened up.
const DATE_VIEW_METHODS = new Set([
  'copy', 'clone', 'format', 'translatedFormat', 'locale',
  'toDateString', 'toDateTimeString', 'toTimeString', 'toIso8601String',
  'getTimestamp', 'timestamp',
]);

const PAGINATOR_METHODS = new Set([
  'items', 'getCollection', 'count', 'isEmpty', 'isNotEmpty', 'total', 'perPage',
  'currentPage', 'lastPage', 'getPageName', 'onEachSide', 'firstItem', 'lastItem',
  'hasPages', 'hasMorePages', 'onFirstPage', 'onLastPage', 'path', 'query',
  'fragment', 'appends', 'withQueryString', 'url', 'previousPageUrl',
  'nextPageUrl', 'getUrlRange', 'elements', 'links',
]);
// The methods of the compiled model instance (kernel/model.mjs) - keep in
// sync. A method that is not here (a relation, for example) is not compiled:
// the build stops instead of answering a 500 at the edge.
const MODEL_INSTANCE_METHODS = new Set([
  'get', 'set', 'fill', 'forceFill', 'toJson', 'toArray', 'trashed', 'increment',
  'getKey', 'getKeyName', 'isDirty', 'getDirty', 'syncOriginal',
  'save', 'delete', 'forceDelete', 'restore', 'refresh',
  'load', 'loadCount', 'loadAggregate',
  'setRelation', 'getRelation', 'relationLoaded',
]);
// The model-instance methods that hit the database: they are async, so the
// compiled side awaits them and hands them the D1 binding (the kernel's Model
// takes the connection as its first argument — like save()).
// Laravel: Model::increment() (Illuminate/Database/Eloquent/Model.php:1107),
// Model::load() (…/Model.php:880), loadCount() (…/Model.php:947) and
// loadAggregate() (…/Model.php:934).
const MODEL_INSTANCE_ASYNC = new Set(['increment', 'load', 'loadCount', 'loadAggregate']);
// PHP method names are CASE-INSENSITIVE (`$post->toJSON()` IS `$post->toJson()`,
// `$post->SAVE()` IS `$post->save()` - php.net/manual/en/functions.user-defined.php).
// The allowlists hold the canonical spelling, so a call resolves through them
// ignoring case and the build emits the canonical name: the compiled call then
// reaches the method Laravel would run. Without it `->toJSON()` matched the
// kernel's JS-protocol `toJSON()` (which answers an OBJECT) while Laravel
// answers the JSON STRING - a green build with a wrong body.
function canonicalModelMethod(meth) {
  if (MODEL_INSTANCE_METHODS.has(meth) || MODEL_INSTANCE_ASYNC.has(meth) || INSTANCE_DB_METHODS.has(meth)) {
    return meth;
  }
  const lower = String(meth).toLowerCase();
  for (const name of MODEL_INSTANCE_METHODS) if (name.toLowerCase() === lower) return name;
  for (const name of MODEL_INSTANCE_ASYNC) if (name.toLowerCase() === lower) return name;
  for (const name of INSTANCE_DB_METHODS) if (name.toLowerCase() === lower) return name;
  return null;
}
// The model methods Laravel does NOT have. Laravel's Model::__call forwards an
// unknown method to the query builder
// (Illuminate/Database/Eloquent/Model.php:2902 → :2917) and the builder
// throws a BadMethodCallException
// (Illuminate/Database/Query/Builder.php:5015) — so the call is a 500 in
// Laravel. The build refuses it: the compiled rung would answer something
// else.
const MODEL_LACKS = {
  related:
    "Laravel's Model has no related() method — Model::__call forwards an unknown method to the query builder " +
    '(Illuminate\\Database\\Eloquent\\Model.php:2902) and the builder throws a BadMethodCallException (a 500 in Laravel) — ',
};

// The one hint every "this route is outside the compiled subset" refusal ends
// with. controller.mjs imports it (it emits the same hint from its own
// refusals) — one copy, so the two files cannot tell the operator different
// stories.
export const PORT_HINT = 'write a port handler for this route (build --scaffold) instead';

// The methods an ERROR view may call on `$exception`: Laravel's framework error
// views use `getMessage()` (the 403/500 pages), and the kernel's error object
// answers the same.
const EXCEPTION_VIEW_METHODS = new Set(['getMessage', 'getStatusCode', 'getCode']);

// ---------------------------------------------------------------------------
// HTTP helpers available inside a compiled controller (7b)
// ---------------------------------------------------------------------------
// `session()`, `old()`, `csrf_token()`, `csrf_field()`, `method_field()`,
// `request()` map straight onto rt.* (which reads the live session/request
// handed down by the kernel).
// `auth()` / `Auth::*` need the request context too and the guard resolves the
// user asynchronously (Timebox), so in controller mode those calls are awaited.
const HTTP_HELPERS = new Set(['session', 'old', 'csrf_token', 'csrf_field', 'method_field', 'request', 'cache', 'cookie']);
// The Laravel helpers that only compile inside a controller/view context (the
// build sets CTX). `transpile()` without CTX (a standalone snippet or a tool
// run) used to answer the generic LW001 "unknown function" for these — false,
// the function IS known, it just has no compile context. Name the real reason.
export const CTX_GATED_HELPERS = new Set(['view', 'abort', 'compact', 'redirect', ...HTTP_HELPERS]);
// The global functions that may be named as a STRING callback to array_map() /
// array_filter() (`array_map('strval', ...)`): a subset of the builtins whose
// runtime name is the same as PHP's.
const BUILTIN_CALLBACK_FNS = new Set(['strval', 'intval', 'floatval', 'count', 'trim', 'strlen']);
// Recaller/guard methods that return a promise at the edge.
const AUTH_ASYNC = new Set(['check', 'guest', 'user', 'id', 'attempt', 'once', 'login', 'logout']);
// The methods that resolve a user through the configured provider model: the
// build marks that model used so an uncompiled model feature (a global scope)
// is refused exactly on the routes that would touch it.
const AUTH_USER_LOOKUP = new Set(['check', 'guest', 'user', 'id', 'attempt', 'once']);
const AUTH_FACADE_RE = /^rt\.auth\((?:[^()]*)\)(?:\.guard\((?:[^()]*)\))?$/;
// Cache facade methods that hit the D1-backed store (async at the edge).
// The Cache facade methods that hit the D1-backed store (async at the edge).
// `putMany` is not in the list: the store's putMany has another signature
// than the Repository's, so it would write the wrong thing - it fails loud.
const CACHE_ASYNC = new Set([
  'get', 'has', 'put', 'add', 'forever', 'forget', 'remember', 'pull',
  'increment', 'decrement', 'touch', 'flush', 'many',
]);
// Hash facade methods (bcrypt).
const HASH_FACADE = new Set(['make', 'check', 'needsRehash', 'isHashed']);
// The Session facade: the live session store's surface (rt.session(), the same
// Store the session() helper reads). Synchronous on these methods.
const SESSION_FACADE = new Set([
  'get', 'put', 'has', 'forget', 'pull', 'flash', 'flush', 'keep', 'reflash',
  'increment', 'decrement', 'push', 'exists', 'missing',
]);
// The Config facade: rt.config(key, default) is a GET only - there is no set.
const CONFIG_FACADE = new Set(['get']);
// The URL facade: rt.url(path) answers to()/asset(); rt.route(name, ...args)
// answers route() (a URL string, not a redirect).
const URL_FACADE = new Set(['to', 'asset']);
// The Redirect facade: to/away -> rt.redirect(location[, status]);
// back -> rt.back(); route -> rt.redirect(rt.route(...));
// intended -> rt.redirect(the session's url.intended pull).
const REDIRECT_FACADE = new Set(['to', 'away']);
// The View facade: rt.view(name, data) - only make().
const VIEW_FACADE = new Set(['make']);
// The Cookie facade: rt.cookie(name, value, minutes, ...) - the make form.
const COOKIE_FACADE = new Set(['make']);
// The Storage facade: the compiled store's surface (the same methods, the same
// return values as Laravel's FilesystemAdapter).
const STORAGE_ASYNC = { put: 'put', get: 'getText', exists: 'exists', delete: 'delete' };
// `Storage::disk('x')` compiles to the store itself — the fluent form.
const STORAGE_FACADE_RE = /^rt\.storage\(\)$/;
// The fluent mail form: `Mail::to($u)->send($m)` compiles to
// `rt.mail().to($u).send($m)` — the send is async at the edge.
const MAIL_FACADE_RE = /^rt\.mail\(\)/;
// Eloquent instance writes — they need the D1 binding and are async.
// The instance methods whose compiled call takes the database binding. `push`
// is NOT here: Laravel 13's Model::push() saves a single-model relation but
// NOT a loaded Collection (measured: `setRelation('comments', collect([...]))`
// then `push()` leaves the child unsaved, while a plain-model relation is
// saved). The edge would have to reproduce that inconsistency byte for byte,
// and a "push" that silently drops a Collection's writes is exactly the
// wrong-answer class this repo refuses - so the call fails loud instead.
const INSTANCE_DB_METHODS = new Set(['save', 'delete', 'forceDelete', 'restore', 'refresh']);
// Session store mutation methods that touch the handler and are therefore async
// on the compiled Store (kernel/session.mjs). regenerateToken() stays sync.
const SESSION_STORE_RE = /(?:^|\.)session\(\)$/;
const SESSION_ASYNC = new Set(['regenerate', 'invalidate', 'migrate']);

// $request->method() allowlist (sync unless listed in REQUEST_ASYNC). Anything
// else fails loud at build time so the route falls back to a port instead of
// silently returning wrong data at the edge.
const REQUEST_CALL = new Set([
  'input', 'all', 'query', 'post', 'has', 'hasAny', 'filled', 'isNotFilled', 'missing',
  'only', 'except', 'string', 'str', 'integer', 'float', 'boolean', 'isMethod', 'method',
  'path', 'url', 'fullUrl', 'ajax', 'pjax', 'expectsJson', 'wantsJson', 'acceptsAnyContentType',
  'prefetch', 'header', 'headers', 'hasHeader', 'bearerToken', 'cookie', 'hasCookie', 'ip',
  'userAgent', 'route', 'session', 'json',
  // InteractsWithInput::keys() — `array_merge(array_keys($this->input()), $this->files->keys())`;
  // the kernel answers it (an array of int|string keys, files appended).
  'keys',
  // The upload: the file object of a multipart body.
  'file', 'hasFile', 'allFiles',
]);
const REQUEST_ASYNC = new Set(['user']);
// Request methods whose result is a primitive/Stringable value that must NOT be
// chained (Laravel's Stringable chains are not modelled by the compiled rung).
const REQUEST_NO_CHAIN = new Set(['input','all','query','post','has','hasAny','filled','isNotFilled','missing','only','except','string','str','integer','float','boolean','isMethod','method','path','url','fullUrl','ajax','pjax','expectsJson','wantsJson','acceptsAnyContentType','prefetch','header','headers','hasHeader','bearerToken','cookie','hasCookie','ip','userAgent','json','keys','hasFile','allFiles']);
const REQUEST_DENY = new Set([
  // `$request->files` is a *property* in Laravel (Symfony's FileBag), not a
  // method: the compiled side has no FileBag, so it fails loud.
  'files',
]);
// The methods of an uploaded file the compiled rung has. The file object is
// what `$request->file('x')` returns (the kernel's Illuminate\Http\UploadedFile).
const FILE_METHODS = new Set([
  'getClientOriginalName', 'getClientOriginalExtension', 'getClientMimeType',
  'getSize', 'isValid', 'store', 'storeAs',
  // Illuminate\Http\File::dimensions(): `@getimagesize($path)` - a HEADER
  // read, which the edge reproduces byte-for-byte (kernel/image.mjs). It
  // answers [width, height], or false when the bytes are not an image.
  'dimensions',
]);
// The file methods that write to the object store (async at the edge).
const FILE_ASYNC = new Set(['store', 'storeAs']);
// The validation rules the compiled validator cannot answer like PHP: the
// build stops and names the rule instead of compiling a validation whose
// verdict differs at the edge. (The kernel's own KNOWN_RULES decides what IS
// compiled, so the two can never disagree.)
const UNCOMPILED_RULE_REASONS = new Map([
  ['mimes', "it reads the file's *content* type through finfo, and the edge sniffs image HEADERS only - this parameter names a format the edge cannot answer (jpg, jpeg, png, gif, webp, avif, heic and heif can be answered)"],
  ['mimetypes', "it reads the file's *content* type through finfo, and the edge sniffs image HEADERS only - this MIME is outside the answerable image set (image/jpeg, image/png, image/gif, image/webp, image/avif, image/heic, image/heif)"],
  ['active_url', 'it resolves the host over DNS, which a Worker cannot do'],
  ['mx_record', 'it resolves the domain over DNS, which a Worker cannot do'],
  ['encoding', "it needs mb_check_encoding over the file's content"],
  ['current_password', "it hashes against the authenticated user's password, which the compiled validator does not load"],
]);

// The RULE SETS of a `validate($rules, ...)` argument, in the shape Laravel
// reads (ValidationRuleParser::explodeRules):
//   `['email' => 'required|email']`           -> the string is pipe-split
//   `['items.1.id' => 'required']`            -> a top-level entry, same thing
//   `['items' => ['id' => 'required']]`       -> a nested FIELD MAP: recurse
//   `['b' => ['regex:/^(a|b)$/']]`            -> a LIST of rule strings, each
//                                                one KEPT WHOLE (never split)
// The KEY of the nested entry decides: a key means a field name, no key means a
// list element. Keys and attribute names are never read, so a message sentence
// that happens to name a rule cannot fail the build.
//
// A non-string rule value (a closure, a `Rule::*` object, a variable, a call,
// an expression) is refused: the compiled validator evaluates STRING rules
// only, so it would silently drop the rule or throw at request time (Laravel
// keeps the object and calls passes()/validate()). Plain scalar literals keep
// their previous pass-through (strings are checked; numbers/booleans/null
// carry no string rule to check).
function ruleFieldLabel(key) {
  if (!key || typeof key !== 'object') return null;
  if (key.kind === 'string' || key.kind === 'number') return String(key.value);
  return null;
}

function isPlainRuleLiteral(node) {
  return !!node && (node.kind === 'number' || node.kind === 'boolean' || node.kind === 'null' || node.kind === 'nullkeyword');
}

function describeRuleCall(node) {
  const what = node && node.what;
  if (!what) return null;
  if (what.kind === 'name') return String(what.name) + '()';
  if (what.kind === 'staticlookup') {
    const cls = what.what && what.what.kind === 'name' ? String(what.what.name).replace(/^\\/, '') : '?';
    const meth = what.offset && what.offset.name ? String(what.offset.name) : '?';
    return cls + '::' + meth + '()';
  }
  if (what.kind === 'propertylookup') {
    const meth = what.offset && what.offset.name ? String(what.offset.name) : '?';
    const base = what.what && what.what.kind === 'call' ? describeRuleCall(what.what) : describeRuleNode(what.what);
    return base + '->' + meth + '()';
  }
  return null;
}

function describeRuleNode(node) {
  if (!node || typeof node !== 'object') return 'an expression';
  switch (node.kind) {
    case 'closure':
      return 'a closure';
    case 'arrowfunc':
      return 'a closure (arrow function)';
    case 'new': {
      const cls = node.what && node.what.kind === 'name' ? String(node.what.name).replace(/^\\/, '') : null;
      return cls ? 'a new ' + cls + ' object' : 'a new object';
    }
    case 'call': {
      const name = describeRuleCall(node);
      return name ? 'the call ' + name : 'a function call';
    }
    case 'staticlookup': {
      const cls = node.what && node.what.kind === 'name' ? String(node.what.name).replace(/^\\/, '') : '?';
      const name = node.offset && node.offset.name ? String(node.offset.name) : '?';
      return 'the class reference ' + cls + '::' + name;
    }
    case 'variable':
      return 'the variable $' + String(node.name);
    case 'propertylookup': {
      const name = node.offset && node.offset.name ? String(node.offset.name) : '?';
      return describeRuleNode(node.what) + '->' + name;
    }
    case 'array':
      return 'a nested array';
    default:
      return 'a ' + String(node.kind || 'unknown') + ' expression';
  }
}

function unsupportedRuleValue(node, field) {
  const where = field ? ' for field "' + field + '"' : '';
  return {
    name: 'unsupported-rule-value',
    message:
      'the validation rules' + where + ' use ' + describeRuleNode(node) +
      ' - the compiled validator evaluates string validation rules only, so this rule would not run; write it as ' +
      'a validation rule string or ' + PORT_HINT,
  };
}

function markRuleBad(state, bad) {
  if (bad && !state.bad) state.bad = bad;
}

// One element of a rule LIST: the element is one rule, KEPT WHOLE.
function scanRuleListElement(node, field, state) {
  if (state.bad || !node || typeof node !== 'object') return;
  if (node.kind === 'string') {
    markRuleBad(state, uncompiledRuleOf([node.value]));
    return;
  }
  if (isPlainRuleLiteral(node)) return;
  markRuleBad(state, unsupportedRuleValue(node, field));
}

// One field's rule value: a string, an array (list or nested field map), or an
// unsupported construct.
function scanRuleValue(node, field, state) {
  if (state.bad || !node || typeof node !== 'object') return;
  if (node.kind === 'string') {
    markRuleBad(state, uncompiledRuleOf(node.value));
    return;
  }
  if (node.kind === 'array') {
    const items = node.items || [];
    if (!items.length) return;
    // Every element keyless -> a LIST of rules (`['required', 'max:10']`): any
    // element (even a closure/object) belongs to the list and is scanned as a
    // rule - never reclassified as a nested field map.
    const allKeyless = items.every((item) => item && !item.key);
    if (allKeyless) {
      for (const item of items) {
        scanRuleListElement(item.value, field, state);
        if (state.bad) return;
      }
      return;
    }
    // A nested FIELD MAP (`['items' => ['id' => 'required']]`): recurse into
    // each field's rule value, extending the field label for the message.
    for (const item of items) {
      if (!item) continue;
      const key = ruleFieldLabel(item.key);
      const childField = key != null ? (field ? field + '.' + key : key) : field;
      scanRuleValue(item.value, childField, state);
      if (state.bad) return;
    }
    return;
  }
  if (isPlainRuleLiteral(node)) return;
  markRuleBad(state, unsupportedRuleValue(node, field));
}

function unknownRuleMessage(name) {
  return (
    'the ' + name + ' validation rule is unknown to the compiled validator (illuminate/validation has no such ' +
    'rule, and a rule registered with Validator::extend() is not compiled) - remove it, implement it in the ' +
    'kernel, or ' + PORT_HINT
  );
}

// The first rule in a rule set (`$request->validate([...])` or a dumped
// FormRequest rule map) the compiled validator cannot answer, or null. The
// split is the RUNTIME's own splitRuleString, so the build verdict matches
// what the kernel does with the same string:
export function uncompiledRuleOf(value) {
  // An ARRAY is Laravel's list form: validation's parser keeps every element
  // whole (ValidationRuleParser::explodeExplicitRule), so no element is split.
  // A STRING is exploded exactly as Laravel does (:92-96).
  if (Array.isArray(value)) {
    for (const raw of value) {
      if (typeof raw !== 'string') continue;
      const bad = uncompiledRuleTokens([raw]);
      if (bad) return bad;
    }
    return null;
  }
  if (typeof value !== 'string') return null;
  return uncompiledRuleTokens(String(value).split('|'));
}

// The verdict for one rule set already split into tokens (the string form is
// split by the caller; the ARRAY form's elements are passed whole).
// `mimes`/`mimetypes` ARE compiled when every parameter names an image format
// the edge's header read can answer (kernel/image.mjs -> SNIFFED_*): the rule
// then answers exactly what finfo + guessExtension() would. Any other
// parameter (pdf, svg, docx, bmp, ...) keeps the build loud and is NAMED.
function mimesUnanswerableParam(name, token) {
  const idx = String(token).indexOf(':');
  if (idx === -1) return null; // no parameter: every file fails, exactly like PHP
  const params = String(token)
    .slice(idx + 1)
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const allowed = name === 'mimetypes' ? SNIFFED_MIME_TYPES : SNIFFED_EXTENSIONS;
  return params.find((p) => !allowed.has(p.toLowerCase())) ?? null;
}

function uncompiledRuleTokens(tokens) {
  for (const token of tokens) {
    const name = String(token).split(':')[0].trim().toLowerCase();
    if (!name) continue;
    if (name === 'mimes' || name === 'mimetypes') {
      const unanswerable = mimesUnanswerableParam(name, token);
      if (unanswerable === null) continue;
      return {
        name,
        message:
          'the ' + name + ' validation rule is not compiled for "' + unanswerable + '" - ' +
          UNCOMPILED_RULE_REASONS.get(name) + '; ' +
          PORT_HINT,
      };
    }
    if (UNCOMPILED_RULE_REASONS.has(name)) {
      return {
        name,
        message: 'the ' + name + ' validation rule is not compiled - ' + UNCOMPILED_RULE_REASONS.get(name) + '; ' + PORT_HINT,
      };
    }
    if (!KNOWN_RULES.has(name)) {
      // NOTE: the split token may carry a regex TAIL (`b)$/`); the verdict is
      // still "unknown", exactly what Laravel answers (BadMethodCallException).
      return { name, message: unknownRuleMessage(name) };
    }
  }
  return null;
}
// The same check over an inline rules ARGUMENT (`$request->validate([...])`).
// `$request->validateWithBag($bag, $rules)` carries the bag first, so the scan
// takes the argument the caller selected - never a call's other arguments.
function uncompiledRuleInAst(node) {
  if (!node || typeof node !== 'object') return null;
  // The rule strings of the argument, in Laravel's shape: a top-level entry
  // value (`['a' => 'required|regex:/x|y/']`, pipe-split) and the elements of a
  // nested LIST (`['b' => ['regex:/x|y/']]`, each kept whole). The scanner also
  // refuses any non-string rule construct (closure, rule object, variable,
  // call, expression) so such a rule can never compile green and be dropped.
  if (node.kind !== 'array') {
    // A scalar literal keeps the previous no-op; any other expression (a
    // variable, a call, `array_merge(...)`) could hold closures/rule objects.
    if (node.kind === 'string' || isPlainRuleLiteral(node)) return null;
    return unsupportedRuleValue(node, null);
  }
  const state = { bad: null };
  for (const item of node.items || []) {
    if (!item) continue;
    const field = ruleFieldLabel(item.key);
    scanRuleValue(item.value, field, state);
    if (state.bad) return state.bad;
  }
  return null;
}

function requestMethodOfCall(callNode) {
  if (!callNode || callNode.kind !== 'call') return null;
  const w = callNode.what;
  if (!w || w.kind !== 'propertylookup') return null;
  const inner = w.what;
  if (!inner || inner.kind !== 'variable') return null;
  if (!CTX || !CTX.requestVars || !CTX.requestVars.has(vname(inner.name))) return null;
  return (typeof w.offset?.name === 'string') ? w.offset.name : null;
}

// A request method whose result cannot be chained (`$request->input('x')->y`):
// the compiled surface returns a plain value, so a chain on it is refused. Two
// property-read paths reach this (the generic property lookup and the inline
// class chain) — one copy, so the refusal cannot drift between them.
function refuseNoChain(callNode, loc) {
  const m = requestMethodOfCall(callNode);
  if (m && REQUEST_NO_CHAIN.has(m)) {
    throw mkErr('LW002', '$request->' + m + '() result cannot be chained - ' + PORT_HINT, loc, PORT_HINT);
  }
}

// The kind of an uploaded-file expression: `$request->file('x')` is a file,
// `$request->allFiles()` is a map of them.
function fileExprKind(node) {
  const m = requestMethodOfCall(node);
  if (m === 'file') return 'file';
  if (m === 'allFiles') return 'files';
  return null;
}

// A method call on an uploaded file: only the compiled surface is allowed and
// the ones that write to the object store are awaited.
const FILE_METHOD_REASONS = {
  storePublicly: 'it needs the public disk (the edge has one object store - the app\'s default disk)',
  move: 'it moves the file on a filesystem (the edge has no filesystem)',
  get: 'it returns the file\'s bytes (a JS string would re-encode them)',
  getMimeType: 'it reads the file\'s content type (finfo)',
  guessExtension: 'it reads the file\'s content type (finfo)',
  extension: 'it reads the file\'s content type (finfo)',
  hashName: 'it reads the file\'s content type (finfo)',
};
function txFileMethod(obj, meth, args, node) {
  if (!FILE_METHODS.has(meth)) {
    const reason = FILE_METHOD_REASONS[meth];
    throw mkErr(
      'LW003',
      'the uploaded file method ->' + meth + '() is not compiled' + (reason ? ' — ' + reason : '') +
        ' — allowed: ' + [...FILE_METHODS].join(', ') + '; ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  const expr = obj + '.' + meth + '(' + args + ')';
  return FILE_ASYNC.has(meth) ? txAwait(expr, node, 'the uploaded file->' + meth + '()') : expr;
}

// The rule-refusal verdict for a `$request->validate()`/`validateWithBag()`
// call, or null. Run BEFORE the call's arguments are translated so an
// unsupported rule construct (a function call, `new`, a Rule object) is
// refused with this rule-specific LW002, not the generic argument-translation
// error (e.g. "unknown function make_rule") first.
function requestValidateBadRule(node) {
  if (!CTX || !CTX.requestVars || !node || !node.what || node.what.kind !== 'propertylookup') return null;
  const inner = node.what.what;
  const meth = node.what.offset && node.what.offset.name;
  if (!inner || inner.kind !== 'variable' || !CTX.requestVars.has(vname(inner.name))) return null;
  if (meth !== 'validate' && meth !== 'validateWithBag') return null;
  const rulesArg = node.arguments && node.arguments[meth === 'validateWithBag' ? 1 : 0];
  return uncompiledRuleInAst(rulesArg);
}

function txRequestCall(node, args) {
  const what = node.what;
  if (!what || what.kind !== 'propertylookup') return null;
  const inner = what.what;
  if (!inner || inner.kind !== 'variable') return null;
  if (!CTX || !CTX.requestVars || !CTX.requestVars.has(vname(inner.name))) return null;
  const meth = what.offset && what.offset.name;
  if (typeof meth !== 'string') {
    throw mkErr('LW002', 'unsupported $request property access', node.loc, PORT_HINT);
  }
  if (REQUEST_DENY.has(meth)) {
    // `$request->files` is Symfony's FileBag (a property, not a method): the
    // compiled side has no FileBag. The upload itself is compiled: the file
    // comes from `$request->file('x')`.
    throw mkErr(
      'LW002',
      '$request->' + meth + '() is not compiled — in Laravel it is a property (Symfony\'s FileBag), not a method: ' +
        'use $request->file(\'x\') (the uploaded file) or $request->allFiles() (every file); ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  // $request->validate($rules, $messages?, $attributes?) — runs kernel/validator
  // over the request input; a failure throws ValidationException, which the HTTP
  // kernel renders as redirect-back + flashed errors/old input (or 422 JSON).
  if (meth === 'validate' || meth === 'validateWithBag') {
    // The rules were scanned in `requestValidateBadRule()` before the call's
    // arguments were translated (validateWithBag() takes the bag name FIRST:
    // `$request->validateWithBag('login', [...])`).
    const expr = vname(inner.name) + '.' + meth + '(' + args + ')';
    return txAwait(expr, node, '$request->' + meth + '()');
  }
  // FormRequest::validated() — the input restricted to the ruled attributes.
  // The kernel request keeps the validator's validated data (the same value
  // FormRequest::validated() returns); the rules are dumped at build time.
  if (meth === 'validated' || meth === 'safe') {
    const fr = CTX && CTX.formRequests ? CTX.formRequests.get(vname(inner.name)) : null;
    if (!fr) {
      throw mkErr(
        'LW002',
        '$request->' + meth + '() is only available on a FormRequest parameter — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    if (meth === 'safe') {
      throw mkErr('LW002', 'FormRequest::safe() is not supported — ' + PORT_HINT, node.loc, PORT_HINT);
    }
    return vname(inner.name) + '.validated()';
  }
  // `user()` is ASYNC at the edge (the guard reads D1), so it lives in
  // REQUEST_ASYNC - and the gate below only consulted REQUEST_CALL, which
  // refused the one method every authenticated page calls.
  if (!REQUEST_CALL.has(meth) && !REQUEST_ASYNC.has(meth)) {
    throw mkErr(
      'LW002',
      'unsupported $request->' + meth + '() — allowed: ' + [...REQUEST_CALL, ...REQUEST_ASYNC].join(', ') + '; ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  const expr = vname(inner.name) + '.' + meth + '(' + args + ')';
  if (meth === 'user' && CTX && CTX.controller) markModelUsed(CTX.authUserFqcn);
  return REQUEST_ASYNC.has(meth) ? txAwait(expr, node, '$request->' + meth + '()') : expr;
}

function txAwait(expr, node, label = 'database query') {
  if (CLOSURE_DEPTH > 0) {
    throw mkErr('LW002', label + ' inside a closure is not supported — move the query outside the closure', node.loc, PORT_HINT);
  }
  if (VIEW_MODE) VIEW_ASYNC = true;
  return '(await ' + expr + ')';
}

// The FQCN of an INLINE instance of a compiled class: the receiver of
// `(new OrderService())->doIt($o)`. It is resolved the way the `new` itself
// is resolved (the alias map, then the compiled class set), so the call site
// and the instantiation always name the same class.
function inlineNewFqcn(node) {
  if (!node || node.kind !== 'new' || !node.what || node.what.kind !== 'name') return null;
  if (!CTX || !CTX.classFqcns) return null;
  const cls = String(node.what.name).replace(/^\\/, '');
  return CTX.classFqcns.get(cls) || (CTX.classes && CTX.classes.has(cls) ? cls : null);
}

// The FQCN of a model class as it is written in the source ('Post' ->
// 'App\Models\Post'): the build knows both keys.
function modelFqcnOf(root) {
  if (!CTX || !CTX.modelClassFqcns) return null;
  const key = String(root).replace(/^\\/, '');
  return CTX.modelClassFqcns.get(key) || null;
}

// Detects a model query chain starting at a model class static call.
// Returns { root, segments } or null. segments[0] is the static call; the rest are ->method() calls.
function modelChain(node) {
  if (!CTX || !CTX.models) return null;
  const segs = [];
  let root = null;
  let cur = node;
  while (cur && cur.kind === 'call') {
    const what = cur.what;
    if (!what) return null;
    if (what.kind === 'propertylookup') {
      const name = what.offset && what.offset.name;
      if (typeof name !== 'string') return null;
      segs.unshift({ name, node: cur });
      cur = what.what;
    } else if (what.kind === 'staticlookup') {
      // The leading backslash of a fully-qualified name is stripped (PHP has
      // already resolved it — the namespace must not be prefixed again).
      const cls = what.what && what.what.name ? String(what.what.name).replace(/^\\/, '') : null;
      const name = what.offset && what.offset.name;
      if (typeof cls !== 'string' || typeof name !== 'string') return null;
      if (!CTX.models.has(cls)) return null;
      segs.unshift({ name, node: cur });
      root = cls;
      break;
    } else {
      return null;
    }
  }
  if (!root) return null;
  return { root, segments: segs };
}

// A call that returns the authenticated user: `auth()->user()` or `Auth::user()`.
function isAuthUserCall(node) {
  if (!node || node.kind !== 'call') return false;
  const w = node.what;
  if (!w) return false;
  if (w.kind === 'propertylookup' && w.offset && w.offset.name === 'user') {
    const inner = w.what;
    return !!(
      inner &&
      inner.kind === 'call' &&
      inner.what &&
      inner.what.kind === 'name' &&
      inner.what.name === 'auth'
    );
  }
  if (w.kind === 'staticlookup' && w.offset && w.offset.name === 'user') {
    const cls = w.what && w.what.name ? String(w.what.name).replace(/^\\/, '') : '';
    return cls === 'Auth' || cls === 'Illuminate\\Support\\Facades\\Auth';
  }
  return false;
}

// `$request->user()` or `request()->user()`: the guard resolves the auth
// provider model, so it is a model-valued expression like auth()->user().
function isRequestUserCall(node) {
  if (!node || node.kind !== 'call') return false;
  const w = node.what;
  if (!w || w.kind !== 'propertylookup' || !w.offset || w.offset.name !== 'user') return false;
  if (requestMethodOfCall(node) === 'user') return true;
  const inner = w.what;
  return !!(
    inner &&
    inner.kind === 'call' &&
    inner.what &&
    inner.what.kind === 'name' &&
    inner.what.name === 'request' &&
    !(inner.arguments || []).length
  );
}

// Detect a declared Eloquent relation CALL chain: `$user->posts()->create($data)`,
// `$request->user()->posts()->where(...)->get()`, `Auth::user()->posts()->...`.
// The root is a relation method on a model variable, the request user, or the
// authenticated user. Returns { root, base, segments } or null.
function relationCallChain(node) {
  if (!CTX || !CTX.controller) return null;
  const segs = [];
  let cur = node;
  let root = null;
  const relationNamed = (ownerFqcn, name) => {
    const declared = ownerFqcn && CTX.modelRelations ? CTX.modelRelations.get(ownerFqcn) : null;
    return declared && Object.prototype.hasOwnProperty.call(declared, name) ? declared[name] : null;
  };
  while (cur && cur.kind === 'call') {
    const what = cur.what;
    if (!what || what.kind !== 'propertylookup') return null;
    const name = what.offset && what.offset.name;
    if (typeof name !== 'string') return null;
    const receiver = what.what;
    const ownerFqcn = modelExprFqcn(receiver);
    if (ownerFqcn) {
      const rel = relationNamed(ownerFqcn, name);
      if (rel) {
        root = { name, relation: rel, base: receiver, node: cur, ownerFqcn };
        break;
      }
    }
    segs.unshift({ name, node: cur });
    cur = receiver;
  }
  if (!root || !segs.length) return null;
  return { root, segments: segs };
}

const RELATION_CREATE_METHODS = new Set(['create', 'createMany', 'save']);

function txRelationCallChain(chain, node) {
  const { root, segments } = chain;
  if (root.ownerFqcn) markModelUsed(root.ownerFqcn);
  if (root.relation && root.relation.related) markModelUsed(root.relation.related);
  const baseExpr = tx(root.base);
  let expr = 'rt.relationQuery(' + baseExpr + ', ' + JSON.stringify(root.name) + ')';
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const at = (seg.node.arguments || []).map(tx).join(', ');
    if (RELATION_CREATE_METHODS.has(seg.name)) {
      if (root.relation.type !== 'hasMany') {
        throw mkErr(
          'LW003',
          'the relation ->' + seg.name + '() is not compiled for a ' + root.relation.type +
            ' relation (only hasMany relations create related rows) — ' + PORT_HINT,
          seg.node.loc,
          PORT_HINT
        );
      }
      if (i !== segments.length - 1) {
        throw mkErr('LW003', 'cannot chain past ->' + seg.name + '() — ' + PORT_HINT, seg.node.loc, PORT_HINT);
      }
      return txAwait(expr + '.' + seg.name + '(' + at + ')', seg.node, 'the relation');
    }
    if (MODEL_CHAIN_BUILDER.has(seg.name)) {
      expr += '.' + seg.name + '(' + at + ')';
    } else if (MODEL_CHAIN_TERMINAL.has(seg.name)) {
      if (i !== segments.length - 1) {
        throw mkErr('LW003', 'cannot chain past ->' + seg.name + '() — ' + PORT_HINT, seg.node.loc, PORT_HINT);
      }
      if (seg.name === 'paginate') {
        return txAwait('rt.paginate(' + expr + (at ? ', ' + at : '') + ')', seg.node, 'the relation');
      }
      return txAwait(expr + '.' + seg.name + '(' + at + ')', seg.node, 'the relation');
    } else {
      throw mkErr('LW003', 'unsupported relation query method ->' + seg.name + '() — ' + PORT_HINT, seg.node.loc, PORT_HINT);
    }
  }
  return expr;
}

function txModelChain(chain, node) {
  const { root, segments } = chain;
  markModelUsed(modelFqcnOf(root));
  const first = segments[0];
  const firstArgs = (first.node.arguments || []).map(tx).join(', ');
  const clsLit = JSON.stringify(root);
  let expr;
  if (MODEL_STATIC_START.has(first.name)) {
    expr = 'rt.model(' + clsLit + ').' + first.name + '(' + firstArgs + ')';
  } else if (MODEL_STATIC_TERMINAL.has(first.name)) {
    // `Post::paginate(2)->links()` is legal Laravel: paginate() answers the
    // LengthAwarePaginator, whose own methods render the pagination view. Any
    // other terminal answers a model or a scalar and cannot be chained.
    const paginatorChain = first.name === 'paginate';
    if (segments.length > 1 && !paginatorChain) {
      throw mkErr('LW003', root + '::' + first.name + '() cannot be chained — ' + PORT_HINT, node.loc, PORT_HINT);
    }
    expr = txAwait('rt.model(' + clsLit + ').' + first.name + '(' + firstArgs + ')', first.node);
    if (paginatorChain) {
      // The handler renders the pagination view, so the build must compile
      // it: the flag was set for the ASSIGNMENT form only, and the inline form
      // compiled green then threw "view not compiled" at request time.
      if (CTX) CTX.usedPaginator = true;
      for (let i = 1; i < segments.length; i++) {
        const seg = segments[i];
        if (!PAGINATOR_METHODS.has(seg.name)) {
          throw mkErr(
            'LW003',
            'the paginator method ->' + seg.name + '() is not compiled (links() needs the pagination view) - ' + PORT_HINT,
            seg.node.loc,
            PORT_HINT
          );
        }
        expr += '.' + seg.name + '(' + (seg.node.arguments || []).map(tx).join(', ') + ')';
      }
      if (segments[segments.length - 1] && segments[segments.length - 1].name === 'links') {
        return txAwait(expr, node, 'the paginator links()');
      }
      return expr;
    }
  } else {
    throw mkErr('LW003', 'unsupported static call ' + root + '::' + first.name + '() — only find, findOrFail, all, where, whereIn, create transpile at the edge', node.loc, PORT_HINT);
  }
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const at = (seg.node.arguments || []).map(tx).join(', ');
    if (MODEL_CHAIN_BUILDER.has(seg.name)) {
      expr += '.' + seg.name + '(' + at + ')';
    } else if (MODEL_CHAIN_TERMINAL.has(seg.name)) {
      if (i !== segments.length - 1) {
        throw mkErr('LW003', 'cannot chain past ->' + seg.name + '() — ' + PORT_HINT, seg.node.loc, PORT_HINT);
      }
      if (seg.name === 'paginate') {
        // The paginator needs the request (the page, the path, the query).
        expr = txAwait('rt.paginate(' + expr + (at ? ', ' + at : '') + ')', seg.node);
      } else {
        expr = txAwait(expr + '.' + seg.name + '(' + at + ')', seg.node);
      }
    } else {
      throw mkErr('LW003', 'unsupported query method ->' + seg.name + '() — ' + PORT_HINT, seg.node.loc, PORT_HINT);
    }
  }
  return expr;
}

// ---- DB::table($name)->...->get() — the query-builder chain ----
// The kernel QueryBuilder surface the compiled rung models. The fluent methods
// are synchronous; the terminals hit D1 and are async (awaited below).
const DB_TABLE_BUILDER = new Set([
  'where', 'orWhere', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull',
  'whereBetween', 'whereNotBetween', 'whereColumn', 'whereExists', 'whereNotExists',
  'orderBy', 'orderByDesc', 'latest', 'oldest', 'limit', 'offset', 'select',
  'distinct', 'groupBy', 'having', 'join', 'leftJoin', 'rightJoin', 'innerJoin',
]);
const DB_TABLE_TERMINAL = new Set(['get', 'first', 'firstOrFail', 'count', 'pluck', 'value', 'exists']);

/**
 * Detect `DB::table($name)->...` — the root is the DB facade's table() call and
 * the rest are builder methods ending in a terminal. Returns
 * { tableArgs, segments } or null when the chain is not a DB::table chain.
 */
function dbTableChain(node) {
  if (!CTX || !CTX.controller) return null;
  const segs = [];
  let tableArgs = null;
  let cur = node;
  while (cur && cur.kind === 'call') {
    const what = cur.what;
    if (!what) return null;
    if (what.kind === 'propertylookup') {
      const name = what.offset && what.offset.name;
      if (typeof name !== 'string') return null;
      segs.unshift({ name, node: cur });
      cur = what.what;
    } else if (what.kind === 'staticlookup') {
      const cls = what.what && what.what.name ? String(what.what.name).replace(/^\\/, '') : null;
      const name = what.offset && what.offset.name;
      if (typeof cls !== 'string' || typeof name !== 'string') return null;
      if ((cls !== 'DB' && cls !== 'Illuminate\\Support\\Facades\\DB') || name !== 'table') return null;
      tableArgs = (cur.arguments || []).map(tx).join(', ');
      break;
    } else {
      return null;
    }
  }
  if (tableArgs === null) return null;
  return { tableArgs, segments: segs };
}

function txDbTableChain(chain, node) {
  const { tableArgs, segments } = chain;
  let expr = 'rt.dbTable(' + tableArgs + ')';
  for (const seg of segments) {
    const segArgs = (seg.node.arguments || []).map(tx).join(', ');
    if (DB_TABLE_TERMINAL.has(seg.name)) {
      expr = txAwait(expr + '.' + seg.name + '(' + segArgs + ')', seg.node);
    } else if (DB_TABLE_BUILDER.has(seg.name)) {
      expr = expr + '.' + seg.name + '(' + segArgs + ')';
    } else {
      throw mkErr(
        'LW002',
        'DB::table()->' + seg.name + '() is not compiled — the query-builder method is not modelled; allowed: ' +
          [...DB_TABLE_BUILDER].join(', ') + ' (builders) and ' + [...DB_TABLE_TERMINAL].join(', ') + ' (terminals) — ' + PORT_HINT,
        seg.node.loc,
        PORT_HINT
      );
    }
  }
  return expr;
}

// redirect(...), redirect()->route(...), redirect()->to(...), response()->json(...)
function txRedirectChain(node) {
  const what = node.what;
  if (!what) return null;
  if (what.kind === 'name' && what.name === 'redirect') {
    const argNodes = node.arguments || [];
    if (argNodes.length === 0) {
      throw mkErr('LW002', "redirect() with no target is not supported — use redirect('/path') or redirect()->route('name')", node.loc, PORT_HINT);
    }
    if (argNodes.length > 2) throw mkErr('LW002', 'redirect() supports at most 2 arguments', node.loc, PORT_HINT);
    return 'rt.redirect(' + argNodes.map(tx).join(', ') + ')';
  }
  if (what.kind === 'propertylookup') {
    const inner = what.what;
    const m = what.offset && what.offset.name;
    if (!inner || inner.kind !== 'call' || !inner.what || inner.what.kind !== 'name') return null;
    const base = inner.what.name;
    const innerArgs = inner.arguments || [];
    if (base === 'redirect') {
      // The flash modifiers: redirect('/x')->with('k','v')->withInput()->withErrors(...)
      // ->onlyInput(...)->exceptInput(...). The runtime applies the flash to the
      // session (Laravel's flash lives there for the next request) and returns
      // the same redirect.
      if (
        m === 'with' ||
        m === 'withInput' ||
        m === 'withErrors' ||
        m === 'withCookie' ||
        m === 'onlyInput' ||
        m === 'exceptInput'
      ) {
        const a = node.arguments || [];
        if (m === 'withCookie' && a.length !== 1) {
          throw mkErr('LW002', 'redirect()->withCookie() needs one cookie (build it with cookie(...))', node.loc, PORT_HINT);
        }
        if (m === 'with' && a.length === 0) {
          throw mkErr(
            'LW002',
            'redirect()->with() needs a key (or an array of key/value pairs)',
            node.loc,
            PORT_HINT
          );
        }
        return (
          'rt.redirect(' + innerArgs.map(tx).join(', ') + ').' + m + '(' + a.map(tx).join(', ') + ')'
        );
      }
      if (innerArgs.length !== 0) throw mkErr('LW002', 'unsupported redirect(...) usage', node.loc, PORT_HINT);
      if (m === 'away') {
        const a = node.arguments || [];
        if (a.length !== 1) {
          throw mkErr('LW002', 'redirect()->away() needs one URL', node.loc, PORT_HINT);
        }
        return 'rt.redirect(' + a.map(tx).join(', ') + ')';
      }
      if (m === 'route') {
        const a = node.arguments || [];
        if (!a.length) throw mkErr('LW002', 'redirect()->route() needs a route name', node.loc, PORT_HINT);
        if (a[0].kind !== 'string') throw mkErr('LW002', 'redirect()->route() name must be a string literal', node.loc, PORT_HINT);
        return 'rt.redirect(rt.route(' + a.map(tx).join(', ') + '))';
      }
      if (m === 'to') {
        const a = node.arguments || [];
        if (!a.length) throw mkErr('LW002', 'redirect()->to() needs a location', node.loc, PORT_HINT);
        return 'rt.redirect(' + a.map(tx).join(', ') + ')';
      }
      // Redirector::intended($default = '/') -> pull('url.intended', $default).
      if (m === 'intended') {
        const a = node.arguments || [];
        if (a.length > 1) throw mkErr('LW002', 'redirect()->intended() supports at most 1 argument', node.loc, PORT_HINT);
        const def = a.length ? tx(a[0]) : '"/"';
        return 'rt.redirect(rt.session().pull("url.intended", ' + def + '))';
      }
      // Redirector::back() -> the same as the bare back() helper (the session's
      // url.previous, else the Referer, else the fallback '/'). rt.back is the
      // runtime the bare helper already compiles to, so refusing the
      // `redirect()->back()` spelling was a false refusal with no reason -
      // `back()` worked and `redirect()->back()` did not, for the same operation.
      // Only the ZERO-argument form is emitted: Redirector::back($status = 302,
      // $headers = []) takes the HTTP STATUS as its first argument, while
      // rt.back(fallback) treats its first argument as a PATH — so forwarding
      // `redirect()->back(302)` would build rt.back(302) and use "302" as a URL.
      // Refuse the argument form rather than answer the wrong thing.
      // NOTE: read arguments into a local `a` here — `args` is NOT in scope
      // inside this method-call walk (the to/intended/away siblings each declare
      // their own `a`); referencing `args` threw an internal LW999.
      if (m === 'back') {
        const a = node.arguments || [];
        if (a.length) {
          throw mkErr(
            'LW002',
            'redirect()->back(...) with arguments is not compiled — Redirector::back() takes an HTTP status, which the ' +
              "compiled rung's rt.back(fallback) would read as a path; use redirect()->back() (no arguments) or " +
              'the bare back() helper — ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        return 'rt.back()';
      }
      throw mkErr('LW002', 'unsupported redirect()->' + m + '() — ' + PORT_HINT, node.loc, PORT_HINT);
    }
    if (base === 'cache') {
      // cache()->put(...) - the same async D1 surface as the Cache facade.
      if (!CACHE_ASYNC.has(m)) {
        throw mkErr(
          'LW002',
          'Cache::' + m + '() is not supported - allowed: ' + [...CACHE_ASYNC].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      const cacheArgs = (node.arguments || []).map(tx).join(', ');
      return txAwait('rt.cache().' + m + '(' + cacheArgs + ')', node, 'Cache::' + m + '()');
    }
    if (base === 'response') {
      if (innerArgs.length !== 0) throw mkErr('LW002', 'unsupported response(...) usage', node.loc, PORT_HINT);
      if (m === 'json') {
        const a = node.arguments || [];
        if (a.length > 2) throw mkErr('LW002', 'response()->json() takes at most 2 arguments (the data and the status)', node.loc, PORT_HINT);
        return 'rt.json(' + a.map(tx).join(', ') + ')';
      }
      throw mkErr('LW002', 'unsupported response()->' + m + '() — ' + PORT_HINT, node.loc, PORT_HINT);
    }
  }
  return null;
}

// A mailable renders its own Blade view. The compiled rung would have to
// compile the mailable, render that view and produce the very same payload —
// and the shadow harness would have to compare the mail payload byte for byte
// (it cannot today: the log format differs). So the payload could not be
// proven, and the build stops with that reason.
// The mailable that the build did not compile (the dump takes the app's Mail
// classes, so a mailable outside app/Mail is not in the compiled set).
const MAILABLE_REASON =
  'the mailable class is not in the compiled set - the build compiles the app\'s Mail classes (app/Mail), so this ' +
  'mailable is not one of them - ';

// The Queue facade: the call is refused, so the compiled route cannot push
// at all. The wording is the runtime's own (compiler/runtime/rt-from-context.mjs
// throws the same when a route reaches rt.queue()): the job would never run
// at the edge - the worker has no queue handler, nothing consumes the queue
// binding, and the binding carries a JSON body, not a PHP job.
const queueRefusal = (m) =>
  'Queue::' + m + '() is not supported — the job would never run at the edge: the worker has no queue handler, so ' +
  'nothing consumes the queue binding, and the binding carries a JSON body, not a PHP job. The paths that work: a ' +
  'Cloudflare Queues binding with a consumer you write (a limited version is on the Workers free plan; the paid ' +
  'plan charges per operation), or a D1 table the cron trigger reads (a compiled ' +
  'job class writes the row through `Job::dispatch()` — M63 — or a port handler does) — ' + PORT_HINT;
// The facades whose work the edge cannot do with the same result. The message
// says WHY (the structural reason), not "unknown class".
const UNSUPPORTED_FACADES = {
  Event: (m) =>
    'Event::' + m + '() is not supported — the compiled rung dispatches the event objects it compiled (the listeners ' +
    'are compiled too); a registration like this has no compiled counterpart, so it would be a silent no-op — ' + PORT_HINT,
  'Illuminate\\Support\\Facades\\Event': (m) =>
    'Event::' + m + '() is not supported — the compiled rung dispatches the event objects it compiled (the listeners ' +
    'are compiled too); a registration like this has no compiled counterpart, so it would be a silent no-op — ' + PORT_HINT,
  Queue: (m) => queueRefusal(m),
  'Illuminate\\Support\\Facades\\Queue': (m) => queueRefusal(m),
};

// The Gate checks the compiled rung answers: Gate::allows() / Gate::denies().
// The ability must be a literal and the subject must be a model (or Model::class).
const GATE_CALLS = new Set(['allows', 'denies']);

// The kernel's validator public surface - the methods the app can call on the
// validator it receives in a FormRequest hook (`withValidator($validator)`,
// `after()`). The value: true when the method is ASYNC at the edge (the
// compiled body must await it, or a promise leaks into the answer).
//
// Illuminate\Validation\Validator: after() (Validator.php:447), errors()
// (:1145), messages()/getMessages() (MessageBag), fails()/passes()
// (:1408/:1416), validated() (:1429).
const VALIDATOR_METHODS = new Map([
  ['after', false],
  ['errors', false],
  // Validator::messages() (Validator.php:1145-1152) is the message container
  // that errors() shortcuts - the kernel Validator answers it.
  ['messages', false],
  ['fails', true],
  ['passes', true],
  ['validated', false],
]);
// NOT here: `getMessages`, `toArray`, `isEmpty`, `isNotEmpty` - those are
// MessageBag methods (MessageBag.php:303-370), never Validator methods
// (Validator.php has no such methods, so PHP throws BadMethodCallException
// too). They used to be allowlisted on a Validator receiver, which compiled
// green and then answered "is not a function" at request time; the bag's own
// surface is reached through the CHAIN instead - `$validator->errors()->isEmpty()`
// - and the kernel bag carries all four (kernel/validator.mjs messageBag()).

// The Validator type as the app writes it (Illuminate\Validation\Validator or
// Illuminate\Contracts\Validation\Validator - the contract is what the
// framework type-hints).
// The methods the kernel's Collection answers: a relation read (`$post->comments`)
// IS a Collection at the edge (Eloquent's HasMany::getResults() answers one), so
// those calls are plain synchronous method calls on it. The set comes from the
// kernel class itself - a method it does not have stays a build error.
const COLLECTION_METHODS = new Set(
  Object.getOwnPropertyNames(Collection.prototype).filter((n) => n !== 'constructor')
);

const VALIDATOR_TYPES = new Set([
  'Illuminate\\Validation\\Validator',
  'Illuminate\\Contracts\\Validation\\Validator',
]);
// The REQUEST type a JsonResource's toArray()/with() take (Laravel's own
// signature: `toArray($request)`). The runtime hands the request in.
const RESOURCE_REQUEST_TYPES = new Set([
  'Illuminate\\Http\\Request',
  'Illuminate\\Http\\Request\\Request',
]);
// The RESPONSE type a JsonResource's `withResponse()` takes - Laravel's own
// signature is `withResponse(Request $request, JsonResponse $response)`
// (JsonResource.php:251) and the hook receives the response the runtime built
// (kernel/resources.mjs). The base declares the parameter UNTYPED, so an app
// override may too; classes.mjs names the variable for that case.
const JSON_RESPONSE_TYPES = new Set(['Illuminate\\Http\\JsonResponse']);
// The `JsonResponse` surface the kernel's resource response implements:
// `header()`/`withHeaders()`/`setStatusCode()`/`getStatusCode()`/`setContent()`/
// `getContent()`/`getData()`/`setData()`. A method outside the set stays a build
// error instead of a runtime TypeError.
const JSON_RESPONSE_METHODS = new Set([
  'header',
  'withHeaders',
  'setStatusCode',
  'getStatusCode',
  'setContent',
  'getContent',
  'getData',
  'setData',
]);

function txGate(node, meth) {
  const argNodes = node.arguments || [];
  if (!GATE_CALLS.has(meth)) {
    if (meth === 'authorize') {
      throw mkErr(
        'LW002',
        'Gate::authorize() is not supported — it throws an AuthorizationException (a 403); use Gate::allows() and abort(403) — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    if (meth === 'define' || meth === 'before' || meth === 'after' || meth === 'policy' || meth === 'resource') {
      throw mkErr(
        'LW002',
        'Gate::' + meth + '() is not supported — the global Gate registrations are not compiled (the policies are) — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    throw mkErr(
      'LW002',
      'Gate::' + meth + '() is not supported — allowed: allows, denies — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  // `Gate::allows('x')` (one argument) is a GLOBAL ability check: Laravel's
  // second argument defaults to `[]`, so there is no subject at all. A policy
  // check needs the subject, and the branch below requires it.
  const globalOnly = argNodes.length === 1;
  if (argNodes.length !== 2 && !globalOnly) {
    throw mkErr(
      'LW002',
      'Gate::' + meth + '() takes an ability and a subject — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  const abilityNode = argNodes[0];
  if (!abilityNode || abilityNode.kind !== 'string') {
    throw mkErr(
      'LW002',
      'the Gate ability must be a string literal so it can be compiled — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  const ability = String(abilityNode.value);
  // A POLICY ability is camelized into a method name (Str::camel), so a dashed
  // name cannot be compiled. A GLOBAL Gate::define() key is used VERBATIM
  // (`can-publish` stays `can-publish`), so the dash is fine there.
  if (ability.indexOf('-') !== -1 && !globalOnly) {
    throw mkErr(
      'LW002',
      'the Gate ability "' + ability + '" is not supported — Laravel camelizes a dashed ability (Str::camel); use the camel name — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  // A subject-less check is a GLOBAL ability: answer it before the subject
  // resolution (Laravel's second argument defaults to `[]`).
  if (globalOnly) {
    const globals = (CTX && CTX.policies && CTX.policies.get('__global__')) || null;
    const def = globals && globals.definitions ? globals.definitions[ability] : null;
    if (!globals || (globals.definedAbilities || []).indexOf(ability) === -1) {
      throw mkErr(
        'LW002',
        'the Gate ability "' + ability + '" is not defined — Laravel answers false for an undefined ability, ' +
          'which at the edge would hide the missing Gate::define() — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    if (globals.globalBefore || globals.globalAfter) {
      throw mkErr(
        'LW002',
        'the app registers a global Gate::before()/after() callback — the compiled rung cannot run it — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    if (!def || def.kind !== 'string' || !def.callback) {
      throw mkErr(
        'LW002',
        'the ability "' + ability + '" is defined with Gate::define() and a CLOSURE — the edge cannot run a ' +
          'closure that lives in a service provider; register the ability as a string callback ' +
          "('App\\Policies\\X@method') or write a port handler for this route instead",
        node.loc,
        PORT_HINT
      );
    }
    const cls = String(def.callback).split('@')[0];
    if (!(CTX.classes && CTX.classes.has(cls))) {
      throw mkErr(
        'LW002',
        'the ability "' + ability + '" is registered to ' + def.callback + ', but the class ' + cls +
          ' is not compiled (the build compiles the app classes it reaches) — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    CTX.usedGate = true;
    // The kernel builds the callback CLASS (the compiled registry), so the
    // handler must import it: without this the emitted module has no
    // LW_CLASSES and `rt.gateGlobal` answers "the class is not compiled".
    CTX.usedClasses = true;
    const globalCall = 'rt.gateGlobal(' + JSON.stringify(ability) + ', null)';
    // `txAwait` wraps the WHOLE expression as `(await <expr>)`, so the
    // negation must sit INSIDE the await: `(await !promise)` would negate the
    // promise (always false) and then await a boolean.
    return meth === 'denies'
      ? txAwait('!(await ' + globalCall + ')', node, 'Gate::denies()')
      : txAwait(globalCall, node, 'Gate::allows()');
  }

  // The subject: a model instance (a variable that holds one) or Model::class.
  const subjectNode = argNodes[1];
  let subjectExpr = null;
  let subjectFqcn = null;
  if (subjectNode && subjectNode.kind === 'variable') {
    const v = vname(subjectNode.name);
    const kind = CTX && CTX.modelVars ? CTX.modelVars.get(v) : null;
    if (kind !== 'model') {
      throw mkErr(
        'LW002',
        'the Gate subject must be a model — $' + subjectNode.name + ' does not hold one — ' + PORT_HINT,
        subjectNode.loc,
        PORT_HINT
      );
    }
    subjectFqcn = CTX && CTX.modelVarFqcns ? CTX.modelVarFqcns.get(v) : null;
    if (!subjectFqcn) {
      throw mkErr(
        'LW002',
        'the model of the Gate subject ($' + subjectNode.name + ') is not known at build time — ' + PORT_HINT,
        subjectNode.loc,
        PORT_HINT
      );
    }
    subjectExpr = v;
  } else if (
    subjectNode &&
    subjectNode.kind === 'staticlookup' &&
    subjectNode.offset &&
    subjectNode.offset.name === 'class'
  ) {
    const alias = String((subjectNode.what && subjectNode.what.name) || '').replace(/^\\/, '');
    subjectFqcn = CTX && CTX.modelClassFqcns ? CTX.modelClassFqcns.get(alias) : null;
    if (!subjectFqcn) {
      throw mkErr(
        'LW002',
        'the Gate subject ' + alias + '::class is not a registered Eloquent model — ' + PORT_HINT,
        subjectNode.loc,
        PORT_HINT
      );
    }
  } else {
    throw mkErr(
      'LW002',
      'the Gate subject must be a model or Model::class — ' + PORT_HINT,
      subjectNode ? subjectNode.loc : node.loc,
      PORT_HINT
    );
  }
  // The policy metadata (the build dumped it: the policy, its abilities, the
  // guest rules, the global Gate callbacks).
  const policies = CTX && CTX.policies ? CTX.policies : new Map();
  // A one-argument check has no subject: the ability must be a global
  // Gate::define() one. The policy metadata still carries the global lists
  // (`definedAbilities`/`definitions`), so the same lookup answers it.
  const pol = policies.get(subjectFqcn || '__global__') || (globalOnly ? policies.get('__global__') : null);
  // A SUBJECT check resolves against the subject's policy, but a GLOBAL
  // Gate::define() ability is dumped under the reserved `__global__` key (the
  // per-model meta carries only the global ability NAMES). Consult both so a
  // two-arg check of a global ability answers exactly like the one-arg path.
  const globals = policies.get('__global__') || (pol && pol.__global__) || null;
  if (!pol && globalOnly) {
    throw mkErr(
      'LW003',
      'Gate::' + meth + '("' + ability + '") has no subject, so it must be a global Gate::define() ability - ' +
        'the build did not dump one - ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  if (!pol) {
    throw mkErr(
      'LW003',
      'the policy for ' + subjectFqcn + ' was not dumped at build time — the Gate check cannot be answered at the edge — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  if (pol.compileError) {
    throw mkErr(
      'LW003',
      'the policy for ' + subjectFqcn + ' did not compile: ' + pol.compileError + ' — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  if (pol.error && pol.error !== 'no policy') {
    throw mkErr(
      'LW003',
      'the policy for ' + subjectFqcn + ' could not be read (' + pol.error + ') — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  if (pol.globalBefore) {
    throw mkErr(
      'LW002',
      'the app registers a global Gate::before() callback — the compiled rung cannot run it — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  if (pol.globalAfter) {
    throw mkErr(
      'LW002',
      'the app registers a global Gate::after() callback — the compiled rung cannot run it — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  // The ability may be global even when the check has a subject: the subject
  // policy's metadata lists the global ability NAMES, but the callback lives
  // under `__global__`. Accept either list; take the definition from the
  // globals first (that is where the build dumps string callbacks).
  if (
    (pol.definedAbilities || []).indexOf(ability) !== -1 ||
    (globals && (globals.definedAbilities || []).indexOf(ability) !== -1)
  ) {
    // A GLOBAL Gate::define() ability. A `'Class@method'` string callback is
    // compiled (the kernel's gate calls it); a CLOSURE is app code the build
    // cannot take, so the route stays blocked with a reason that says so.
    const def =
      (globals && globals.definitions && globals.definitions[ability]) ||
      (pol.definitions || {})[ability] ||
      null;
    if (!def || def.kind !== 'string' || !def.callback) {
      throw mkErr(
        'LW002',
        'the ability "' + ability + '" is defined with Gate::define() and a CLOSURE — the edge cannot run a ' +
          'closure that lives in a service provider; register the ability as a string callback ' +
          "('App\\Policies\\X@method') or write a port handler for this route instead",
        node.loc,
        PORT_HINT
      );
    }
    // The compiled class must be one the build has: the kernel needs its
    // method, and the class must be in the compiled set.
    const cls = String(def.callback).split('@')[0];
    if (!(CTX.classes && CTX.classes.has(cls))) {
      throw mkErr(
        'LW002',
        'the ability "' + ability + '" is registered to ' + def.callback + ', but the class ' + cls +
          ' is not compiled (the build compiles the app classes it reaches) — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    CTX.usedGate = true;
    // As in the one-argument path: `rt.gateGlobal` builds the callback CLASS
    // from the compiled registry, so the emitted handler needs LW_CLASSES.
    CTX.usedClasses = true;
    // The kernel's gate answers a GLOBAL ability through `rt.gateGlobal`: the
    // callback is a compiled class method, so the runtime needs the class
    // registry (`classes`) and the ability's definition. It is ASYNC (it
    // resolves the user and builds the class), so the call is awaited exactly
    // like the policy path below - an un-awaited promise is always truthy and
    // would allow every check.
    const globalCall =
      'rt.gateGlobal(' + JSON.stringify(ability) + ', ' + (subjectExpr || 'null') + ')';
    // NOTE: `meth === 'denies'` is spelled out here on purpose. `deny` is
    // declared later in this function; reading it from inside this block would
    // hit its temporal dead zone and throw a ReferenceError.
    // `txAwait` wraps the WHOLE expression as `(await <expr>)`, so the negation
    // must sit INSIDE its own await: `(await !promise)` negates the promise
    // (always false) and then awaits a boolean.
    return meth === 'denies'
      ? txAwait('!(await ' + globalCall + ')', node, 'Gate::denies()')
      : txAwait(globalCall, node, 'Gate::allows()');
  }
  if (pol.hasMagicCall) {
    throw mkErr(
      'LW002',
      'the policy ' + (pol.policy || subjectFqcn) + ' has a __call() — the compiled rung cannot know which ability it answers — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  const m = (pol.methods || {})[ability];
  if (m && subjectExpr === null && (m.params || []).length > 1) {
    throw mkErr(
      'LW003',
      'the ability "' + ability + '" needs a subject — a class-level check (' + subjectFqcn + '::class) cannot call it — ' + PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  CTX.usedGate = true;
  const deny = meth === 'denies';
  const args =
    JSON.stringify(ability) +
    ', ' +
    (subjectExpr === null ? 'null' : subjectExpr) +
    ', ' +
    JSON.stringify(subjectFqcn) +
    ', ' +
    (deny ? 'true' : 'false');
  return txAwait('rt.gate(' + args + ')', node, 'Gate::' + meth + '()');
}

function txCall(node) {
  const what = node.what;
  // A facade that needs a class the build cannot compile fails loud with its
  // own reason — before the arguments are translated (an argument may be a
  // class name the edge does not know).
  if (what && what.kind === 'staticlookup' && CTX && CTX.controller) {
    const cls0 = what.what && what.what.name ? String(what.what.name).replace(/^\\/, '') : '';
    const meth0 = what.offset && what.offset.name;
    // The event dispatch: the compiled listeners (the classes the build
    // compiled). Laravel dispatches synchronously, so the edge does too.
    if (
      (cls0 === 'Event' || cls0 === 'Illuminate\\Support\\Facades\\Event') &&
      meth0 === 'dispatchUntil'
    ) {
      // Laravel's dispatchUntil() is the halt variant: it stops at the first
      // non-null answer and returns it. The compiled dispatch runs EVERY
      // listener and answers the array of the responses, so the compiled rung
      // cannot answer Laravel's value here.
      throw mkErr(
        'LW002',
        'Event::dispatchUntil() is not supported — it stops the chain at the first non-null answer and returns it ' +
          '(the halt semantics); the compiled dispatch runs every listener and answers the array of the responses, so ' +
          'it cannot answer Laravel\'s value — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    if (
      (cls0 === 'Event' || cls0 === 'Illuminate\\Support\\Facades\\Event') &&
      meth0 === 'dispatch'
    ) {
      const args = node.arguments || [];
      if (args.length !== 1) {
        throw mkErr(
          'LW002',
          'Event::dispatch() takes the event only (the payload and the halt flag are not compiled) — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      const arg = args[0];
      const eventClass =
        arg && (arg.kind === 'new' || arg.kind === 'call') && arg.what && arg.what.kind === 'name'
          ? String(arg.what.name).replace(/^\\/, '')
          : null;
      const fqcn =
        eventClass && CTX.classFqcns
          ? CTX.classFqcns.get(eventClass) || (CTX.classes && CTX.classes.has(eventClass) ? eventClass : null)
          : null;
      // The event (or one of its listeners) did not compile: the build knows
      // WHY (the listener is queued, the listener injects a service, ...). The
      // dispatch would be a silent no-op, so the build stops and names it.
      const blockedKey = eventClass ? CTX.classFqcns.get(eventClass) || eventClass : null;
      const blockedWhy = blockedKey ? CTX.classBlocked.get(blockedKey) : null;
      if (blockedWhy) {
        throw mkErr(
          'LW002',
          'Event::dispatch() cannot compile the event ' + eventClass + ' — ' + blockedWhy + ' — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      if (!fqcn) {
        throw mkErr(
          'LW002',
          'Event::dispatch() needs an instance of a compiled event class — the edge dispatches the compiled listeners, so a ' +
            'dispatch of an event the build did not compile would be a silent no-op — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      CTX.usedEvents = true;
      return txAwait('rt.event.dispatch(' + tx(arg) + ')', node, 'Event::dispatch()');
    }
    // `Job::dispatch(...)` on a compiled JOB class (app/Jobs): Laravel queues
    // it - the `database` driver writes a `jobs` row and a worker consumes it;
    // the `sync` driver runs it inline. The edge writes the D1 row
    // (`rt.queuePush`) and the cron trigger drains it, so the job runs AFTER
    // the response (Laravel's `database`/`redis` behaviour, not `sync`'s).
    if (meth0 === 'dispatch') {
      const jobFqcn = CTX.jobs && CTX.jobs.has(cls0)
        ? cls0
        : CTX.classFqcns && CTX.classFqcns.get(cls0) && CTX.jobs && CTX.jobs.has(CTX.classFqcns.get(cls0))
          ? CTX.classFqcns.get(cls0)
          : null;
      if (jobFqcn) {
        CTX.usedQueue = true;
        // The constructor arguments become the row's payload: the consumer
        // builds the class with them and calls handle().
        const argNodes0 = node.arguments || [];
        const argsJs = argNodes0.map((a) => tx(a)).join(', ');
        return txAwait(
          'rt.queuePush(' + JSON.stringify(jobFqcn) + ', [' + argsJs + '])',
          node,
          'Job::dispatch()'
        );
      }
    }
    // Laravel's Mailer::send() has TWO shapes: a Mailable INSTANCE (it is sent
    // as it is - Mailer::send() sends the mailable) and a VIEW NAME (Laravel
    // renders the view with the data and sends THAT - Mailer::send() parses
    // the view and adds the rendered content to the message). The edge has
    // only the first shape: the compiled mailer carries a PAYLOAD (a compiled
    // Mailable, or an object with to/subject/html), so a view name throws at
    // request time ("mail(): the message is not a payload") and the route
    // answers 500 where Laravel answers 200 and sends the mail. The build
    // refuses the view shape, before the arguments are translated (an
    // argument may be a class name the edge does not know).
    // A DYNAMIC first argument is refused too: it can hold a Mailable (a legal
    // send) or a view name (not a payload), and the build cannot prove which.
    // Refusing it avoids shipping a route that answers 500 where Laravel sends
    // the mail; the working path passes a statically constructed mailable.
    if ((cls0 === 'Mail' || cls0 === 'Illuminate\\Support\\Facades\\Mail') && (meth0 === 'send' || meth0 === 'sendNow')) {
      assertStaticMailableArg('Mail::' + meth0, node);
    }
    const tailor = UNSUPPORTED_FACADES[cls0];
    if (tailor && typeof meth0 === 'string') {
      throw mkErr('LW002', tailor(meth0), node.loc, PORT_HINT);
    }
  }
  const argNodes2 = node.arguments || [];
  const namedArgs = argNodes2.filter((a) => a && a.kind === 'namedargument');
  if (namedArgs.length) {
    // PHP 8 named arguments. The compiled rung passes arguments POSITIONALLY
    // and the build does not know the callable's parameter order, so binding
    // `f(b: 2, a: 1)` by position would quietly swap the values. The refusal
    // names the keyword(s) instead of the generic "unsupported expression".
    throw mkErr(
      'LW002',
      'named argument' +
        (namedArgs.length > 1 ? 's' : '') +
        ' (' +
        namedArgs.map((a) => a.name + ': ...').join(', ') +
        ') are not compiled - pass the arguments in positional order; ' +
        PORT_HINT,
      node.loc,
      PORT_HINT
    );
  }
  // `Validator::after($callback)` hands the callback THE VALIDATOR
  // (`call_user_func($callback, $this)` - Validator.php:447), and Laravel's own
  // FormRequest stub writes that callback's parameter untyped
  // (`function ($validator) { ... }`). The type is seeded by POSITION and only
  // when the receiver is a validator the compiled body already knows - the same
  // idea as `withResponse`'s `$response`. Seeded BEFORE the arguments are
  // translated, because the closure is translated there.
  const badRequestRule = requestValidateBadRule(node);
  if (badRequestRule) {
    throw mkErr('LW002', badRequestRule.message, node.loc, PORT_HINT);
  }
  const savedClosureSeed = CTX ? CTX.closureParamSeed : undefined;
  if (
    CTX &&
    CTX.paramTypes &&
    what.what &&
    what.what.kind === 'variable' &&
    what.offset &&
    what.offset.name === 'after'
  ) {
    const receiverType = CTX.paramTypes.get(vname(what.what.name));
    if (receiverType && VALIDATOR_TYPES.has(receiverType)) CTX.closureParamSeed = receiverType;
  }
  const args = (node.arguments || []).map(tx).join(', ');
  if (CTX) CTX.closureParamSeed = savedClosureSeed;
  if (CTX) {
    const redir = txRedirectChain(node);
    if (redir) return redir;
    // A relation query rooted on a static model chain (`Post::find(1)->comments()->get()`)
    // is walked by relationCallChain; modelChain only knows query-builder
    // chains and would reject the relation method as an illegal chain.
    const relationChain = relationCallChain(node);
    if (relationChain) return txRelationCallChain(relationChain, node);
    const chain = modelChain(node);
    if (chain) return txModelChain(chain, node);
    // DB::table($name)->...->get() — the query-builder chain (the DB facade's
    // table() is the chain root, not a model, so modelChain() skips it).
    const dbChain = dbTableChain(node);
    if (dbChain) return txDbTableChain(dbChain, node);
    const reqCall = txRequestCall(node, args);
    if (reqCall) return reqCall;
  }
  if (what.kind === 'name') {
    const name = what.name;
    if (name === 'response') {
      // Illuminate\Routing\ResponseFactory::make() — a text/html response by
      // default (the compiled kernel serves the body as-is).
      const a = node.arguments || [];
      const headers = "{ 'content-type': 'text/html; charset=utf-8' }";
      if (a.length === 0) return '{ status: 200, headers: ' + headers + ', body: "" }';
      if (a.length === 1) return '{ status: 200, headers: ' + headers + ', body: ' + tx(a[0]) + ' }';
      if (a.length === 2) {
        return '{ status: ' + tx(a[1]) + ', headers: ' + headers + ', body: ' + tx(a[0]) + ' }';
      }
      return (
        '{ status: ' + tx(a[1]) + ', headers: Object.assign(' + headers + ', ' + tx(a[2]) + '), body: ' + tx(a[0]) + ' }'
      );
    }
    if (name === 'app') {
      if ((node.arguments || []).length === 0) return 'rt.app()';
      return 'rt.app(' + args + ')';
    }
    if (name === '__') {
      // The translation helper: __($key, $replace = []). The strings are
      // dumped at build time (the app's lang/ + the framework's fallback), so
      // the key must be a literal. It is used in a view too (the pagination
      // view), so it is handled outside the controller-only block.
      const a = node.arguments || [];
      if (a.length > 2) throw mkErr('LW002', '__() takes at most 2 arguments', node.loc, PORT_HINT);
      // A DYNAMIC key is fine: `rt.__` looks it up in the dumped translations
      // and answers the key itself when the line is missing - exactly Laravel's
      // `makeReplacements($line ?: $key, $replace)`. Laravel's own 403 error
      // view does this: `__($exception->getMessage() ?: 'Forbidden')`.
      if (!a.length) {
        throw mkErr('LW002', '__() needs a key', node.loc, PORT_HINT);
      }
      return 'rt.__(' + args + ')';
    }
    const argNodes = node.arguments || [];
    // PHP's ARRAY_FILTER_USE_KEY / ARRAY_FILTER_USE_BOTH are flags into
    // array_filter()'s callback; the runtime needs them as a mode. A bare
    // constant would die as "bare identifier" (the dump does not cover these).
    const arrayFilterFlag = (n) => {
      if (!n) return 0;
      const nm = n.kind === 'name' || n.kind === 'identifier' ? n.name : null;
      if (nm === 'ARRAY_FILTER_USE_KEY') return 2;
      if (nm === 'ARRAY_FILTER_USE_BOTH') return 1;
      throw mkErr(
        'LW002',
        'array_filter() third argument must be ARRAY_FILTER_USE_KEY or ARRAY_FILTER_USE_BOTH — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    };
    // The callback argument (a named function, a closure/arrow fn) or the
    // literal `null` (array_map's zip form / array_filter's "drop falsy").
    // Any other callable (a `[$obj, 'm']` array, a variable holding one) is
    // refused rather than guessed.
    // A string naming a global function: an app function (`FUNCS`) compiles to
    // its edge name; a builtin the runtime carries compiles to its own name.
    const stringFn = (n) => {
      if (!n || n.kind !== 'string') return null;
      if (FUNCS.has(n.value)) return fname(n.value);
      if (BUILTIN_CALLBACK_FNS.has(n.value)) return 'rt.' + n.value;
      return null;
    };
    // The closure/arrow/`null` forms, and any string form above.
    const cbOrNull = (n) => {
      if (n && n.kind === 'nullkeyword') return 'null';
      if (n && (n.kind === 'closure' || n.kind === 'arrowfunc')) return '(' + tx(n) + ')';
      return stringFn(n);
    };
    if (name === 'array_map') {
      if (!argNodes.length) throw mkErr('LW002', 'array_map() requires a callback', node.loc, PORT_HINT);
      const cb = cbOrNull(argNodes[0]);
      if (!cb) {
        throw mkErr(
          'LW001',
          'array_map() needs a named function, a closure, an arrow function or null (got ' +
            (argNodes[0] && argNodes[0].kind) +
            ') — ' +
            PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      if (argNodes.length < 2) {
        throw mkErr('LW002', 'array_map() requires at least one array', node.loc, PORT_HINT);
      }
      return 'rt.array_map(' + cb + ', ' + argNodes.slice(1).map(tx).join(', ') + ')';
    }
    if (name === 'array_filter') {
      if (!argNodes.length) throw mkErr('LW002', 'array_filter() requires an array', node.loc, PORT_HINT);
      if (argNodes.length > 3) throw mkErr('LW002', 'array_filter() takes at most 3 arguments', node.loc, PORT_HINT);
      // No callback (or an explicit null) -> drop the falsy values (PHP's
      // truthiness, hence rt.truthy in the runtime - JS `!!` would keep "0").
      const cb = argNodes.length > 1 ? cbOrNull(argNodes[1]) : 'null';
      if (cb === null) {
        throw mkErr(
          'LW001',
          'array_filter() needs a named function, a closure, an arrow function or null (got ' +
            (argNodes[1] && argNodes[1].kind) +
            ') — ' +
            PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      const mode = argNodes.length > 2 ? arrayFilterFlag(argNodes[2]) : 0;
      return 'rt.array_filter(' + tx(argNodes[0]) + ', ' + cb + ', ' + mode + ')';
    }
    if (CTX && CTX.controller && HTTP_HELPERS.has(name)) {
      const a = node.arguments || [];
      if (name === 'cookie') {
        // `cookie($name = null, $value = null, $minutes = 0, $path = null,
        // $domain = null, $secure = null, $httpOnly = true, $raw = false,
        // $sameSite = null)` (Foundation/helpers.php:372-381). The runtime
        // builds the cookie through the request's CookieJar (audit #722); the
        // `cookie()` ROOT form (no arguments) returns the factory - refused,
        // because there is no app container to hand out.
        if (a.length === 0) {
          throw mkErr('LW002', 'cookie() without arguments returns the CookieFactory — pass a name (audit #722)', node.loc, PORT_HINT);
        }
        if (a.length > 9) throw mkErr('LW002', 'cookie() takes at most 9 arguments', node.loc, PORT_HINT);
        return 'rt.cookie(' + a.map(tx).join(', ') + ')';
      }
      if (name === 'session') {
        if (a.length === 0) return 'rt.session()';
        if (a.length > 2) throw mkErr('LW002', 'session() supports at most 2 arguments', node.loc, PORT_HINT);
        if (a[0].kind === 'array') {
  // Laravel's session([...]) writes many keys: session()->put([...]).
  return 'rt.session().put(' + a.map(tx).join(', ') + ')';
        }
        return 'rt.session().get(' + a.map(tx).join(', ') + ')';
      }
      if (name === 'cache') {
        const a = node.arguments || [];
        if (a.length === 0) return 'rt.cache()';
        if (a[0].kind === 'closure' || a[0].kind === 'arrowfunc') {
          throw mkErr(
            'LW002',
            'cache($callback, $key) is not supported - use Cache::remember($callback, $key)',
            node.loc,
            PORT_HINT
          );
        }
        if (a[0].kind === 'array') {
          throw mkErr(
            'LW002',
            'cache([...]) is not supported - use cache()->put($key, $value)',
            node.loc,
            PORT_HINT
          );
        }
        // cache('k') / cache('k', $default) - a GET (the second argument is the
        // default, NOT a value to store).
        return txAwait('rt.cache().get(' + a.map(tx).join(', ') + ')', node, 'cache()');
      }
      if (name === 'env') {
        const a = node.arguments || [];
        if (a.length !== 1 || a[0].kind !== 'string') {
          throw mkErr(
            'LW002',
            'env() needs a literal key at the edge (the build-time config dump is the padanan)',
            node.loc,
            PORT_HINT
          );
        }
        return 'rt.env(' + args + ')';
      }
      if (name === 'old') {
        if (a.length === 0 || a.length > 2) throw mkErr('LW002', 'old() needs 1-2 arguments', node.loc, PORT_HINT);
        return 'rt.old(' + args + ')';
      }
      if (name === 'csrf_token' || name === 'csrf_field') {
        if (a.length) throw mkErr('LW002', name + '() takes no arguments', node.loc, PORT_HINT);
        return 'rt.' + name + '()';
      }
      if (name === 'method_field') {
        if (a.length !== 1) throw mkErr('LW002', 'method_field() takes one argument', node.loc, PORT_HINT);
        return 'rt.method_field(' + args + ')';
      }
      if (name === 'request') {
        if (a.length) throw mkErr('LW002', 'request(...) with arguments is not supported', node.loc, PORT_HINT);
        return 'rt.request()';
      }
    }
    if (CTX) {
      if (name === 'view') {
        const vn = argNodes[0];
        if (!vn || vn.kind !== 'string') {
          throw mkErr('LW002', 'view() name must be a string literal so it can be compiled at build time', node.loc, PORT_HINT);
        }
        if (CTX.views && !CTX.views.has(vn.value)) {
          throw mkErr('LW002', 'view "' + vn.value + '" was not compiled for this controller — ' + PORT_HINT, node.loc, PORT_HINT);
        }
        noteViewData(argNodes[1]);
        return 'rt.view(' + args + ')';
      }
      if (name === 'abort') return 'rt.abort(' + args + ')';
      if (name === 'compact') {
        const keys = [];
        for (const a of argNodes) {
          if (a.kind !== 'string') throw mkErr('LW001', 'compact() requires string literal variable names', node.loc, PORT_HINT);
          keys.push(a.value);
        }
        return '{ ' + keys.map((k) => JSON.stringify(k) + ': ' + vname(k)).join(', ') + ' }';
      }
    }
    // The helper is known to Laravel, but this compile context has no CTX:
    // say so instead of the misleading "unknown function".
    if (VIEW_MODE && HTTP_HELPERS.has(name)) {
      // The `cookie()` ROOT form returns the CookieFactory (no container at the
      // edge), and the factory surface is not modelled — refuse it loudly at
      // build time instead of answering `undefined` at render time (audit #722).
      if (name === 'cookie' && (!node.arguments || node.arguments.length === 0)) {
        throw mkErr('LW002', 'cookie() without arguments returns the CookieFactory — pass a name (audit #722)', node.loc, PORT_HINT);
      }
      // session('k') is `session()->get('k', null)` — Laravel's helper takes the
      // KEY. Emitting `rt.session("k")` handed the view the store OBJECT (every
      // `@if (session('status'))` was truthy and `{{ session('status') }}`
      // printed "Object"). The bare form stays the store, like PHP's.
      if (name === 'session' && node.arguments && node.arguments.length > 0) {
        return 'rt.session().get(' + args + ')';
      }
      return 'rt.' + name + '(' + args + ')';
    }
    if (CTX_GATED_HELPERS.has(name)) {
      throw mkErr(
        'LW002',
        name + '() is only available inside a compiled controller or view (no compile context here) — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    const whitelisted = new Set(['e', 'str_replace', 'config', 'public_path', 'file_exists', 'url', 'route', 'auth']);
    const builtins = new Set([
      'isset', 'empty', 'count', 'in_array', 'implode', 'explode',
      'sprintf', 'strtolower', 'strtoupper', 'trim', 'number_format', 'nl2br',
      'strlen', 'substr', 'str_repeat', 'str_contains', 'str_starts_with', 'str_ends_with',
      'ucfirst', 'lcfirst', 'str_pad', 'array_key_exists', 'array_keys', 'array_values', 'array_merge',
      'mb_strlen', 'mb_substr', 'mb_strtoupper', 'mb_strtolower',
      'array_diff_key',
      'ltrim', 'rtrim', 'ucwords', 'strrev', 'strpos', 'strrpos', 'substr_count', 'strip_tags', 'htmlspecialchars',
      'is_null', 'is_bool', 'is_boolean', 'is_int', 'is_integer', 'is_long', 'is_float', 'is_double', 'is_real',
      'is_string', 'is_array', 'is_object', 'is_numeric', 'is_callable', 'is_countable',
      'abs', 'round', 'floor', 'ceil', 'intval', 'floatval', 'strval', 'max', 'min',
      'json_encode', 'json_decode', 'optional',
      'array_sum', 'array_slice', 'array_reverse', 'array_unique', 'array_count_values', 'array_flip',
      'now',
      'today',
      'back',
      'tap',
      'report',
      'env',
      'collect',
    ]);
    // get_defined_vars() — the variables the compiled code sees (the data it
    // was given + the locals it set itself). A layout is rendered with them.
    if (name === 'get_defined_vars') {
      if (node.arguments && node.arguments.length) {
        throw mkErr('LW002', 'get_defined_vars() takes no arguments', node.loc, PORT_HINT);
      }
      const locals = LOCAL_VARS.map((v) => JSON.stringify(String(v).replace(/^v_/, '')) + ': ' + v).join(', ');
      return 'rt.vars({' + locals + '})';
    }
    if (whitelisted.has(name) || builtins.has(name)) return 'rt.' + name + '(' + args + ')';
    if (RENAME_FUNCS.has(name)) return 'rt.' + RENAME_FUNCS.get(name) + '(' + args + ')';
    if (FUNCS.has(name)) return fname(name) + '(' + args + ')';
    throw mkErr('LW001', 'unknown function ' + name, node.loc);
  }
  if (what.kind === 'staticlookup') {
    // A fully-qualified static call keeps its leading backslash in the AST
    // (`\Illuminate\Support\Facades\Cache::get()`) — strip it before matching.
    const cls = what.what && what.what.name ? String(what.what.name).replace(/^\\/, '') : undefined;
    const meth = what.offset && what.offset.name;
    if (cls === 'Route' && meth === 'has') return 'rt.Route.has(' + args + ')';
    if (cls === 'ValidationException' || cls === 'Illuminate\\Validation\\ValidationException') {
      if (meth !== 'withMessages') {
        throw mkErr(
          'LW002',
          'ValidationException::' + meth + '() is not supported — only withMessages(); ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return 'rt.validationExceptionWithMessages(' + args + ')';
    }
    // Illuminate\Support\Facades\Log — the platform log (the Workers console).
    if ((cls === 'Log' || cls === 'Illuminate\\Support\\Facades\\Log') && CTX && CTX.controller) {
      if (!LOG_LEVELS.has(meth)) {
        throw mkErr(
          'LW002',
          'Log::' + meth + '() is not supported — allowed: ' + [...LOG_LEVELS].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return 'rt.log(' + JSON.stringify(meth) + (args ? ', ' + args : '') + ')';
    }
    // Illuminate\Support\Facades\Mail — the mailer (log/noop/resend). The
    // fluent form (Mail::to($u)->send($m)) compiles too: the pending's send
    // is async at the edge, so the compiled code awaits it.
    if ((cls === 'Mail' || cls === 'Illuminate\\Support\\Facades\\Mail') && CTX && CTX.controller) {
      if (MAIL_SYNC.has(meth)) {
        return 'rt.mail().' + meth + '(' + args + ')';
      }
      if (MAIL_ASYNC.has(meth)) {
        return txAwait('rt.mail().' + meth + '(' + args + ')', node, 'Mail::' + meth + '()');
      }
      throw mkErr(
        'LW002',
        'Mail::' + meth + '() is not supported — ' + mailRefusedWhy(meth) +
          ' allowed: ' + [...MAIL_SYNC, ...MAIL_ASYNC].join(', ') + '; ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    // Illuminate\Support\Arr — the array helpers. Blade's OWN compiled output
    // uses it: the view-data filter of @include/@extends on Laravel 11.0–11.42
    // is Arr::except(get_defined_vars(), [...]), so views (not only
    // controllers) must transpile it — hence no CTX.controller gate.
    if (cls === 'Arr' || cls === 'Illuminate\\Support\\Arr') {
      if (!ARR_METHODS.has(meth)) {
        throw mkErr(
          'LW002',
          'Arr::' + meth + '() is not supported - allowed: ' + [...ARR_METHODS].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return 'rt.Arr.' + meth + '(' + args + ')';
    }
    // Illuminate\Support\Str - the string helpers (the PHP-exact subset).
    // NOT gated on CTX.controller, like Arr above: a view's own code calls
    // `Str::slug()`/`Str::limit()`/... just as it calls `Arr::get()`, and the
    // runtime answers them (rt.Str), so gating on the controller context made
    // every view that used a Str helper fall through to the catch-all LW003
    // "unknown class" - a false refusal with a wrong message (the method exists
    // at runtime). The STR_METHODS allowlist still gates WHICH methods, exactly
    // as it does in a controller, so de-gating does not widen the surface.
    if (cls === 'Str' || cls === 'Illuminate\\Support\\Str') {
      if (!STR_METHODS.has(meth)) {
        throw mkErr(
          'LW002',
          'Str::' + meth + '() is not supported - allowed: ' + [...STR_METHODS].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      // `is` is a JS reserved-ish name; the runtime keeps it as rt.str_is().
      if (meth === 'is') return 'rt.str_is(' + args + ')';
      return 'rt.Str.' + meth + '(' + args + ')';
    }
    // Illuminate\Support\Facades\Cache — the D1-backed `database` cache store.
    if ((cls === 'Cache' || cls === 'Illuminate\\Support\\Facades\\Cache') && CTX && CTX.controller) {
      if (meth === 'tags') {
        throw mkErr(
          'LW002',
          'Cache::tags() is not supported — the compiled cache store is the D1 `database` store, which has no tags: ' +
            'in Laravel this route 500s with BadMethodCallException("This cache store does not support tagging."); ' +
            'the build refuses the route before it ships (stricter than Laravel, not a parity), and a taggable ' +
            'store (redis/memcached) is not compiled — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      if (!CACHE_ASYNC.has(meth)) {
        throw mkErr(
          'LW002',
          'Cache::' + meth + '() is not supported — allowed: ' + [...CACHE_ASYNC].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return txAwait('rt.cache().' + meth + '(' + args + ')', node, 'Cache::' + meth + '()');
    }
    // Illuminate\Support\Facades\Storage — the R2-backed store (the padanan for
    // the app's default disk). The flat static calls and the fluent disk form
    // of the DEFAULT disk compile; a named disk needs a bucket of its own and
    // fails loud.
    if ((cls === 'Storage' || cls === 'Illuminate\\Support\\Facades\\Storage') && CTX && CTX.controller) {
      if (meth === 'disk') {
        const diskArgs = node.arguments || [];
        if (diskArgs.length !== 1 || !diskArgs[0] || diskArgs[0].kind !== 'string') {
          throw mkErr(
            'LW002',
            'the disk name must be a string literal so the build can check it (the compiled rung has one object store: the app\'s default disk) — ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        const name = String(diskArgs[0].value);
        const storage = CTX.storage || {};
        const def = storage.defaultDisk;
        if (!def) {
          throw mkErr(
            'LW002',
            'the build does not know the app\'s default disk (config/filesystems.php) — the compiled rung has ONE object store, so the disk name cannot be resolved — ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        if (name !== def) {
          const known = Array.isArray(storage.disks) ? storage.disks : [];
          if (known.length && known.indexOf(name) === -1) {
            throw mkErr(
              'LW002',
              'the disk \'' + name + '\' is not configured (the app\'s disks are: ' + known.join(', ') + ') — ' + PORT_HINT,
              node.loc,
              PORT_HINT
            );
          }
          const where = known.length
            ? "the app's disks are: " + known.join(', ') + " (the default is '" + def + "')"
            : "the app's default disk is '" + def + "'";
          throw mkErr(
            'LW002',
            'Storage::disk(\'' + name + '\') is not supported — the compiled rung has ONE object store (the padanan for the app\'s default disk); a named disk needs a bucket of its own (R2 asks for a credit card) — ' +
              where + ' — ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        return 'rt.storage()';
      }
      if (!STORAGE_ASYNC[meth]) {
        throw mkErr(
          'LW002',
          'Storage::' + meth + '() is not supported — allowed: ' + Object.keys(STORAGE_ASYNC).join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return txAwait('rt.storage().' + STORAGE_ASYNC[meth] + '(' + args + ')', node, 'Storage::' + meth + '()');
    }
    // Illuminate\Support\Facades\Session — the live session store (rt.session(),
    // the same Store the session() helper reads). Synchronous on these methods.
    if ((cls === 'Session' || cls === 'Illuminate\\Support\\Facades\\Session') && CTX && CTX.controller) {
      if (!SESSION_FACADE.has(meth)) {
        throw mkErr(
          'LW002',
          'Session::' + meth + '() is not supported — allowed: ' + [...SESSION_FACADE].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return 'rt.session().' + meth + '(' + args + ')';
    }
    // Illuminate\Support\Facades\Config — rt.config(key, default). GET only
    // (rt.config reads; there is no set).
    if ((cls === 'Config' || cls === 'Illuminate\\Support\\Facades\\Config') && CTX && CTX.controller) {
      if (!CONFIG_FACADE.has(meth)) {
        throw mkErr(
          'LW002',
          'Config::' + meth + '() is not supported — rt.config() reads the config; allowed: get — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      // Config::get($key) answers null for a missing key (Laravel), so pass an
      // explicit null default when the app gave none — rt.config throws without one.
      const cargs = node.arguments || [];
      const cargsTx = cargs.map(tx).join(', ');
      return cargs.length >= 2 ? 'rt.config(' + cargsTx + ')' : 'rt.config(' + cargsTx + ', null)';
    }
    // Illuminate\Support\Facades\URL — rt.url(path) answers to()/asset();
    // rt.route(name, ...args) answers route() (a URL string, not a redirect).
    if ((cls === 'URL' || cls === 'Illuminate\\Support\\Facades\\URL') && CTX && CTX.controller) {
      if (meth === 'route') return 'rt.route(' + args + ')';
      if (URL_FACADE.has(meth)) return 'rt.url(' + args + ')';
      throw mkErr(
        'LW002',
        'URL::' + meth + '() is not supported — allowed: ' + [...URL_FACADE].join(', ') + ', route — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    // Illuminate\Support\Facades\Redirect — to/away -> rt.redirect(location[, status]);
    // back -> rt.back(); route -> rt.redirect(rt.route(...)); intended -> the session
    // url.intended pull (the same shape the redirect()->intended() helper compiles to).
    if ((cls === 'Redirect' || cls === 'Illuminate\\Support\\Facades\\Redirect') && CTX && CTX.controller) {
      if (meth === 'back') return 'rt.back()';
      if (meth === 'route') return 'rt.redirect(rt.route(' + args + '))';
      if (meth === 'intended') {
        const rargs = node.arguments || [];
        const def = rargs.length ? tx(rargs[0]) : '"/"';
        return 'rt.redirect(rt.session().pull("url.intended", ' + def + '))';
      }
      if (REDIRECT_FACADE.has(meth)) return 'rt.redirect(' + args + ')';
      throw mkErr(
        'LW002',
        'Redirect::' + meth + '() is not supported — allowed: to, away, back, route, intended — ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    // Illuminate\Support\Facades\View — rt.view(name, data). Only make().
    if ((cls === 'View' || cls === 'Illuminate\\Support\\Facades\\View') && CTX && CTX.controller) {
      if (!VIEW_FACADE.has(meth)) {
        throw mkErr(
          'LW002',
          'View::' + meth + '() is not supported — allowed: make — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
        noteViewData((node.arguments || [])[1]);
        return 'rt.view(' + args + ')';
      }
      // Illuminate\Support\Facades\Cookie — rt.cookie(name, value, minutes, ...). make().
    if ((cls === 'Cookie' || cls === 'Illuminate\\Support\\Facades\\Cookie') && CTX && CTX.controller) {
      if (!COOKIE_FACADE.has(meth)) {
        throw mkErr(
          'LW002',
          'Cookie::' + meth + '() is not supported — allowed: make — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return 'rt.cookie(' + args + ')';
    }
    // Illuminate\Support\Facades\Hash — bcrypt, with the app's configured rounds.
    if ((cls === 'Hash' || cls === 'Illuminate\\Support\\Facades\\Hash') && CTX && CTX.controller) {
      if (!HASH_FACADE.has(meth)) {
        throw mkErr(
          'LW002',
          'Hash::' + meth + '() is not supported — allowed: ' + [...HASH_FACADE].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      if (meth === 'isHashed') return 'rt.hash.isHashed(' + args + ')';
      return txAwait('rt.hash.' + meth + '(' + args + ')', node, 'Hash::' + meth + '()');
    }
    if ((cls === 'Auth' || cls === 'Illuminate\\Support\\Facades\\Auth') && ((CTX && CTX.controller) || VIEW_MODE)) {
      if (!AUTH_ASYNC.has(meth)) {
        throw mkErr(
          'LW002',
          'Auth::' + meth + '() is not supported — allowed: ' + [...AUTH_ASYNC].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      if (CTX && CTX.controller && AUTH_USER_LOOKUP.has(meth)) markModelUsed(CTX.authUserFqcn);
      return txAwait('rt.auth().' + meth + '(' + args + ')', node, 'Auth::' + meth + '()');
    }
    // Illuminate\\Support\\Facades\\Gate — the policy check (the policies are
    // compiled at build time; the global Gate callbacks are not).
    if ((cls === 'Gate' || cls === 'Illuminate\\Support\\Facades\\Gate') && CTX && CTX.controller) {
      return txGate(node, meth);
    }
    // `Collection::make([...])` is the facade-free spelling of `collect()`:
    // Laravel's helper builds the same object (Illuminate/Foundation/
    // helpers.php), and the runtime answers the kernel Collection.
    //
    // `Collection::wrap()` is NOT the same call: it runs Arr::wrap
    // (EnumeratesValues.php:134 + Arr.php:1336) - null becomes [], an array
    // stays as it is, and ANYTHING ELSE becomes a ONE-ELEMENT array, where
    // collect() runs getArrayableItems() (an Arrayable turns into its
    // attributes). `Collection::wrap($post)->count()` is 1 while
    // `collect($post)->count()` is the attribute count, so the two spellings
    // must not share an emission.
    if (cls === 'Collection' || cls === 'Illuminate\\Support\\Collection') {
      if (meth === 'make') return 'rt.collect(' + args + ')';
      if (meth === 'wrap') return 'rt.collectionWrap(' + args + ')';
      throw mkErr(
        'LW003',
        'Collection::' + meth + '() is not compiled (only make()/wrap() answer the kernel Collection) - ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    // The package facades that ARE a thin call (M3): `Sanctum::create(...)`,
    // `Socialite::exchangeCode(...)`, a webhook signature check, a broadcast
    // channel auth, an outbound notification POST each map onto the kernel
    // primitive on rt (`rt.token.*`, `rt.oauth.*`, ...). The method allowlist is
    // the binding's own: an un-ported method is refused by name with the
    // 'allowed: ...' message (the same shape the SESSION/STORAGE guards use),
    // and a facade that is NOT in the table falls through to the catch-all
    // LW003 below, so the substitution never silently swallows a real call.
    const pkgBinding = findPackageBinding(cls, CTX && CTX.imports);
    if (pkgBinding && CTX && CTX.controller) {
      const indexed =
        CTX.packageBindingIndex &&
        (CTX.packageBindingIndex.get(pkgBinding.fqcn) || CTX.packageBindingIndex.get(pkgBinding.facade));
      if (!indexed) {
        const installed = CTX.installed || { provided: false, known: true };
        if (installed.provided && !installed.known) {
          throw mkErr(
            'LW002',
            pkgBinding.facade +
              '::' +
              meth +
              '() requires the Composer package ' +
              pkgBinding.package +
              ', but the installed package metadata could not be read ' +
              '(no vendor/composer/installed.json, composer.lock, or composer.json require was found) — restore the ' +
              'Composer metadata, install ' +
              pkgBinding.package +
              ' (composer require ' +
              pkgBinding.package +
              '), or ' +
              PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        // A false `provided` builds the full unfiltered index above and
        // findPackageBinding only returns entries from it, so reaching here
        // means metadata was supplied and the owning package is absent.
        throw mkErr(
          'LW002',
          pkgBinding.facade +
            '::' +
            meth +
            '() requires the Composer package ' +
            pkgBinding.package +
            ', which is not installed — install it (composer require ' +
            pkgBinding.package +
            ') or ' +
            PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      const primitiveFn = indexed.methods.get(meth);
      if (primitiveFn === undefined) {
        throw mkErr(
          'LW002',
          cls + '::' + meth + '() is not supported — allowed: ' + indexed.allowed.join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      const call = 'rt.' + indexed.primitive + '.' + primitiveFn + '(' + args + ')';
      return indexed.async.has(primitiveFn) ? txAwait(call, node, cls + '::' + meth + '()') : call;
    }
    // The facades whose work is a class the build cannot compile: the message
    // says why (the listeners / the mailable / the job), not "unknown class".
    throw mkErr('LW003', 'unknown class/static ' + cls + '::' + meth, node.loc);
  }
  // `$a?->m(args)` — the nullsafe METHOD call. The receiver is evaluated once;
  // a null/undefined receiver answers null (and, like the property form, the
  // null then propagates through any later `->` links). The generic method
  // dispatch keeps the receiver's own method table, so a model/Collection
  // method still lands on the kernel instance.
  if (what.kind === 'nullsafepropertylookup' || what.kind === 'nullsafeproperty') {
    const nmeth = what.offset && what.offset.name;
    if (typeof nmeth !== 'string') throw mkErr('LW002', 'property access without method', node.loc);
    const nargsJs = (node.arguments || []).map((a) => tx(a)).join(', ');
    return 'rt.nsmethod(' + tx(what.what) + ', ' + JSON.stringify(nmeth) + ', [' + nargsJs + '])';
  }
  if (what.kind === 'propertylookup') {
    const obj = tx(what.what);
    // The INLINE form of a compiled class: `(new OrderService())->doIt($o)`.
    // The compiled methods are `async function (rt, ...)` (compiler/src/
    // classes.mjs), so the call must hand the runtime over as its FIRST
    // argument and must be awaited. Without the runtime the app's first
    // argument landed in the `rt` slot (the body then called `rt.model(...)`
    // on the app's argument) - a 500 at request time where Laravel answers
    // 200. The variable form (`$s = new OrderService(); $s->doIt($o);`) is
    // refused (the build cannot know what a variable holds).
    const inlineFqcn = inlineNewFqcn(what.what);
    if (inlineFqcn) {
      const inlineMeth = what.offset && what.offset.name;
      const entry = CTX && CTX.classRegistry ? CTX.classRegistry.get(inlineFqcn) : null;
      const names = entry && entry.methods ? entry.methods : [];
      if (names.includes(inlineMeth)) {
        return txAwait(
          obj + '.' + inlineMeth + '(rt' + (args ? ', ' + args : '') + ')',
          node,
          '(new ' + inlineFqcn + '())->' + inlineMeth + '()'
        );
      }
      // The kernel's base surfaces take only their own arguments: a
      // mailable's fluent surface (subject(), view(), with(), ...) and a
      // FormRequest's request surface (merge(), input(), all()).
      if (entry && entry.base === 'mailable' && MAILABLE_METHODS.has(inlineMeth)) {
        return obj + '.' + inlineMeth + '(' + args + ')';
      }
      if (entry && entry.base === 'formRequest' && FORM_REQUEST_METHODS.has(inlineMeth)) {
        return obj + '.' + inlineMeth + '(' + args + ')';
      }
      throw mkErr(
        'LW002',
        'the method ' + inlineMeth + '() of the class ' + inlineFqcn + ' is not compiled' +
          (names.length ? ' (the compiled methods: ' + names.join(', ') + ')' : ' (the class did not compile)') +
          ' - ' + PORT_HINT,
        node.loc,
        PORT_HINT
      );
    }
    if (CTX && what.what && what.what.kind === 'call') refuseNoChain(what.what, node.loc);
    const meth = what.offset && what.offset.name;
    if (!meth) throw mkErr('LW002', 'property access without method', node.loc);
    const helperRequestCall =
      what.what &&
      what.what.kind === 'call' &&
      what.what.what &&
      what.what.what.kind === 'name' &&
      what.what.what.name === 'request' &&
      !(what.what.arguments || []).length;
    // An INLINE chain whose receiver is a Collection the runtime builds
    // (`collect([...])->sole()`, `$p->getCollection()->mapWithKeys(...)`): the
    // receiver is a call, so it has no declared kind - without this check the
    // call fell through to the generic emit and a method the kernel Collection
    // LACKS compiled green and threw "is not a function" at request time.
    if (collectionProducerOf(what.what)) {
      if (!COLLECTION_METHODS.has(meth)) {
        throw mkErr(
          'LW003',
          'the collection method ->' + meth + '() is not compiled (the kernel Collection has no such method) - ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return obj + '.' + meth + '(' + args + ')';
    }
    // An INLINE paginator chain (`return Post::paginate(2)->links();`): the
    // handler renders the pagination view, and that view is only compiled when
    // the build knows the route uses a paginator. The flag used to be set for
    // the ASSIGNMENT form only, so the inline form compiled green and threw
    // "view not compiled" at request time (a 500 where Laravel answers 200).
    if (CTX && modelExprKind(what.what) === 'paginator') {
      CTX.usedPaginator = true;
      if (!PAGINATOR_METHODS.has(meth)) {
        throw mkErr(
          'LW003',
          'the paginator method ->' + meth + '() is not compiled (links() needs the pagination view) - ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return meth === 'links'
        ? txAwait(obj + '.' + meth + '(' + args + ')', node, 'the paginator links()')
        : obj + '.' + meth + '(' + args + ')';
    }
    // A chained facade call (`Mail::to($u)->send($m)`): the terminal method is
    // async at the edge, so the call must be awaited - a floating promise
    // means the mail can leave after the response (and a rejection is
    // swallowed).
    if (what.what && what.what.kind === 'call' && what.what.what && what.what.what.kind === 'staticlookup') {
      const chainCls = String((what.what.what.what && what.what.what.what.name) || '').replace(/^\\/, '');
      if ((chainCls === 'Mail' || chainCls === 'Illuminate\\Support\\Facades\\Mail') && MAIL_ASYNC.has(meth)) {
        return txAwait(obj + '.' + meth + '(' + args + ')', node, 'Mail::' + meth + '()');
      }
    }
    // The service the constructor injected (`$this->mailer->send(...)`): its
    // methods are async in the compiled world, so the call is awaited (a
    // promise must never leak into the response — the mail would never be
    // sent, and a rejection would be swallowed).
    if (CTX && CTX.injectedDeps instanceof Map && CTX.injectedDeps.size) {
      const inner = what.what;
      const prop =
        inner && inner.kind === 'propertylookup' && inner.what && inner.what.kind === 'variable' && inner.what.name === 'this'
          ? inner.offset && inner.offset.name
          : null;
      const dep = prop ? CTX.injectedDeps.get(prop) : null;
      // A method the edge does not implement (`$this->mailer->raw(...)`): the
      // build refuses it here, so the operator gets one clear error instead of
      // a 500 at request time.
      if (dep && dep.adapter && ADAPTER_REFUSED[dep.adapter] && ADAPTER_REFUSED[dep.adapter].has(meth)) {
        throw mkErr(
          'LW002',
          '$this->' + prop + '->' + meth + '() is not supported — ' + mailRefusedWhy(meth) +
            ' allowed: ' + [...MAIL_SYNC, ...MAIL_ASYNC].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      // The injected mailer has the same send()/sendNow() shapes as the
      // facade: a view name or a dynamic first argument would answer 500 at
      // request time, so the build refuses it before translating arguments.
      if (dep && dep.adapter === 'mail' && (meth === 'send' || meth === 'sendNow')) {
        assertStaticMailableArg('$this->' + prop + '->' + meth, node);
      }
      const isAsync = dep
        ? dep.kind === 'class' || (dep.adapter && ADAPTER_ASYNC[dep.adapter] && ADAPTER_ASYNC[dep.adapter].has(meth))
        : false;
      if (isAsync) {
        // A compiled class takes the runtime as its first argument (the
        // compiled methods are `async function (rt, ...)`); a framework
        // service takes only its own arguments.
        const callArgs = dep.kind === 'class' ? (args ? 'rt, ' + args : 'rt') : args;
        return txAwait(obj + '.' + meth + '(' + callArgs + ')', node, '$this->' + prop + '->' + meth + '()');
      }
    }
    if (!meth) throw mkErr('LW002', 'property access without method', node.loc);
    // `$__env->make('layouts.app', ...)->render()` (Blade @extends/@include):
    // a layout might await model/auth reads. The view's render() returns the
    // body directly for a sync view and a Promise for an async one; awaiting
    // both is harmless and keeps the layout output ordered.
    if (
      VIEW_MODE &&
      CLOSURE_DEPTH === 0 &&
      meth === 'render' &&
      what.what &&
      what.what.kind === 'call' &&
      what.what.what &&
      what.what.what.kind === 'propertylookup' &&
      what.what.what.offset &&
      what.what.what.offset.name === 'make' &&
      what.what.what.what &&
      what.what.what.what.kind === 'variable' &&
      vname(what.what.what.what.name) === 'v___env'
    ) {
      return txAwait(obj + '.render(' + args + ')', node, 'view render');
    }
    // The uploaded file: `$request->file('x')->store('avatars')` (the chained
    // form) and `$file->store('avatars')` (the variable holds a file). The
    // methods that write to the object store are awaited.
    if (CTX && CTX.controller) {
      const chainedFile = what.what.kind === 'call' && requestMethodOfCall(what.what) === 'file';
      const varFile = what.what.kind === 'variable' && CTX.fileVars && CTX.fileVars.has(vname(what.what.name));
      if (chainedFile || varFile) return txFileMethod(obj, meth, args, node);
    }
    // `Storage::disk('x')->put(...)` — the fluent disk form. The compiled store
    // has the same surface (and the same return values) as the flat facade
    // calls; a method outside it fails loud (a promise must never leak into a
    // response).
    if (CTX && CTX.controller && STORAGE_FACADE_RE.test(obj)) {
      if (!STORAGE_ASYNC[meth]) {
        throw mkErr(
          'LW002',
          'Storage::disk()->' + meth + '() is not supported — allowed: ' + Object.keys(STORAGE_ASYNC).join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return txAwait(obj + '.' + STORAGE_ASYNC[meth] + '(' + args + ')', node, 'Storage::disk()->' + meth + '()');
    }
    // `Mail::to($u)->cc($c)->send($m)` — the fluent form. The recipients and
    // the envelope are sync; the send is async at the edge, so the compiled
    // code awaits it (a promise must never leak).
    if (CTX && CTX.controller && MAIL_FACADE_RE.test(obj)) {
      if (MAIL_SYNC.has(meth)) {
        return obj + '.' + meth + '(' + args + ')';
      }
      if (!MAIL_ASYNC.has(meth)) {
        throw mkErr(
          'LW002',
          'the pending mail method ' + meth + '() is not supported — ' + mailRefusedWhy(meth) +
            ' allowed: ' + [...MAIL_SYNC, ...MAIL_ASYNC].join(', ') + '; ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return txAwait(obj + '.' + meth + '(' + args + ')', node, 'Mail::' + meth + '()');
    }
    // Eloquent instance writes ($model->save(), ->delete(), ...) need the D1
    // binding and are async at the edge.
    if (CTX && CTX.controller && INSTANCE_DB_METHODS.has(canonicalModelMethod(meth) || '')) {
      const canon = canonicalModelMethod(meth);
      const dbRecvFqcn = modelExprFqcn(what.what);
      if (dbRecvFqcn) markModelUsed(dbRecvFqcn);
      return txAwait(obj + '.' + canon + '(rt.db()' + (args ? ', ' + args : '') + ')', node, 'model->' + canon + '()');
    }
    const expr = obj + '.' + meth + '(' + args + ')';
    // `request()->user()` resolves the guard through D1: await it like
    // $request->user() so a view never reads a Promise as the user.
    if (helperRequestCall && REQUEST_ASYNC.has(meth)) {
      if (CTX && CTX.controller && meth === 'user') markModelUsed(CTX.authUserFqcn);
      return txAwait(expr, node, 'request()->' + meth + '()');
    }
    // auth()->user() / auth()->guard()->attempt() resolve the user async (Timebox).
    // Views read auth()->check()/guest()/user() too (@auth/@guest compile to
    // guard()->check()/guest()), so those calls must be awaited there as well.
    if (((CTX && CTX.controller) || VIEW_MODE) && AUTH_FACADE_RE.test(obj) && AUTH_ASYNC.has(meth)) {
      if (CTX && CTX.controller && AUTH_USER_LOOKUP.has(meth)) markModelUsed(CTX.authUserFqcn);
      return txAwait(expr, node, 'an authenticated call');
    }
    // session()->regenerate()/invalidate()/migrate() touch the handler (async).
    if (CTX && CTX.controller && SESSION_STORE_RE.test(obj) && SESSION_ASYNC.has(meth)) {
      return txAwait(expr, node, 'session()->' + meth + '()');
    }
    // A model instance: the build knows the model-valued expressions (variables,
    // static chains, request()/auth() users and belongsTo properties), so the
    // Model's own surface is checked here (Laravel's Model).
    const modelRecvFqcn = CTX && CTX.controller ? modelExprFqcn(what.what) : null;
    if (CTX && CTX.controller && (modelRecvFqcn || modelReceiverKind(what.what) === 'model')) {
      if (modelRecvFqcn) markModelUsed(modelRecvFqcn);
      const canon = canonicalModelMethod(meth) || meth;
      if (MODEL_INSTANCE_ASYNC.has(canon)) {
        if (modelRecvFqcn && (canon === 'load' || canon === 'loadCount' || canon === 'loadAggregate')) {
          markLoadedRelationTargets(modelRecvFqcn, node.arguments || []);
        }
        // Laravel's Model::increment()/load()/loadCount()/loadAggregate() hit
        // the database: the compiled side awaits them and hands them the D1
        // binding (the kernel's Model takes the connection as its first
        // argument — like save()). Without it the first PHP argument landed
        // in the db slot (increment('views') -> db = 'views'), so the counter
        // was never written.
        return txAwait(obj + '.' + canon + '(rt.db()' + (args ? ', ' + args : '') + ')', node, 'model->' + canon + '()');
      }
      if (MODEL_LACKS[canon]) {
        // Laravel has no such Model method (a BadMethodCallException there).
        throw mkErr('LW003', MODEL_LACKS[canon] + PORT_HINT, node.loc, PORT_HINT);
      }
      if (!MODEL_INSTANCE_METHODS.has(canon)) {
        throw mkErr(
          'LW003',
          'the model method ' + meth + '() is not compiled (an Eloquent relation?) - the compiled rung has the instance writes only (save, delete, ...); ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      return obj + '.' + canon + '(' + args + ')';
    }
    // A method call on a variable the compiled rung does not know. It used to
    // compile and answer a 500 at the edge (a silent gap); the build stops.
    if (what.what && what.what.kind === 'variable') {
      const v = vname(what.what.name);
      const phpVar = String(what.what.name || '').replace(/^v_/, '');
      const inController = !!(CTX && CTX.controller);
      // The VALIDATOR a FormRequest hook receives (`withValidator(Validator
      // $validator)` - Illuminate/Foundation/Http/FormRequest.php:110). The
      // edge's validator is the kernel's, so the call is a plain call on it.
      const paramType = CTX && CTX.paramTypes ? CTX.paramTypes.get(v) : null;
      if (paramType && VALIDATOR_TYPES.has(paramType)) {
        const isAsync = VALIDATOR_METHODS.get(meth);
        if (isAsync === undefined) {
          throw mkErr(
            'LW002',
            'the validator method ' + meth + '() is not compiled - the compiled validator has: ' +
              [...VALIDATOR_METHODS.keys()].join(', ') + '; ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        return isAsync ? txAwait(obj + '.' + meth + '(' + args + ')', node, '$validator->' + meth + '()') : expr;
      }
      // The RESPONSE a resource's `withResponse(Request $request, JsonResponse
      // $response)` receives (JsonResource.php:251; the runtime hands it in -
      // kernel/resources.mjs). The kernel's response object carries the
      // `JsonResponse` subset, so a call outside it stays a build error.
      if (paramType && JSON_RESPONSE_TYPES.has(paramType)) {
        if (!JSON_RESPONSE_METHODS.has(meth)) {
          throw mkErr(
            'LW002',
            'the response method ' + meth + '() is not compiled - the compiled response has: ' +
              [...JSON_RESPONSE_METHODS].join(', ') + '; ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        return expr;
      }
      // A FormRequest's request surface (the kernel's base): merge(), input(),
      // all(), user() - the hooks read the request and write into the input
      // bag. It is the class's OWN base (the compiled class extends the
      // kernel's FormRequest), so it works in a class method too.
      //
      // `user()` is ASYNC at the edge (the guard reads D1 - kernel/http.mjs
      // resolves the user through the resolver), so the call is awaited: a
      // promise would answer TRUTHY where Laravel answers the user (or
      // null) - the `authorize()` hook would then always pass.
      if (CTX && CTX.formRequest && FORM_REQUEST_METHODS.has(meth) && CTX.classMethod) {
        if (meth === 'user') {
          return txAwait(obj + '.user()', node, '$this->user()');
        }
        return expr;
      }
      if (!inController) {
        // A view: the ViewErrorBag and the paginator (the pagination view)
        // are the only objects with methods there.
        const viewKind = VIEW_DATA_KINDS ? VIEW_DATA_KINDS.get(phpVar) : null;
        if (viewKind === 'paginator' && PAGINATOR_METHODS.has(meth)) {
          return meth === 'links' ? txAwait(expr, node, 'the paginator links()') : expr;
        }
        // The EXCEPTION the error views receive (Laravel's framework views call
        // `$exception->getMessage()`); the runtime's error object carries the
        // methods the framework views use.
        if (phpVar === 'exception' && EXCEPTION_VIEW_METHODS.has(meth)) {
          return expr;
        }
        // A DATE the view received (a model's date attribute is a Carbon value
        // in the runtime): the date surface below is IMPLEMENTED at the edge, so
        // refusing it was a false refusal - and it is the one thing every
        // dashboard needs (`$post->created_at->format('j M Y')`,
        // `->translatedFormat()`). Only the Carbon methods are named here; a
        // model's own method still has to go through a controller.
        if (DATE_VIEW_METHODS.has(meth)) {
          return expr;
        }
        if (phpVar !== 'errors' && !phpVar.startsWith('__')) {
          throw mkErr(
            'LW002',
            'the method call $' + phpVar + '->' + meth + '() is not compiled in a view (the error bag and the exception are the only ones with methods) - ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        return expr;
      }
      const kind = CTX.modelVars ? CTX.modelVars.get(v) : null;
      if (kind === 'builder') {
        if (!MODEL_CHAIN_BUILDER.has(meth) && !MODEL_CHAIN_TERMINAL.has(meth)) {
          throw mkErr(
            'LW003',
            'the query method ->' + meth + '() is not supported - ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        if (MODEL_CHAIN_TERMINAL.has(meth)) {
          // The terminal builder methods answer with a promise (Laravel's
          // Eloquent\Builder::get() answers a Collection —
          // Illuminate/Database/Eloquent/Builder.php:926), so the variable
          // form awaits them exactly like the chain does: a floating promise
          // answers before the rows arrive, and a rejection is swallowed.
          if (meth === 'paginate') {
            // The paginator is Laravel's LengthAwarePaginator (the request
            // carries the page and the path) — not the builder's own
            // paginate(), which answers a plain array.
            return txAwait('rt.paginate(' + obj + (args ? ', ' + args : '') + ')', node, 'the paginator');
          }
          return txAwait(obj + '.' + meth + '(' + args + ')', node, 'the query');
        }
      } else if (kind === 'paginator') {
        if (!PAGINATOR_METHODS.has(meth)) {
          throw mkErr(
            'LW003',
            'the paginator method ->' + meth + '() is not compiled (links() needs the pagination view) - ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        if (meth === 'links') return txAwait(obj + '.links(' + args + ')', node, 'the paginator links()');
      } else if (kind === 'collection') {
        // A relation read is the kernel's Collection: its own methods are plain
        // synchronous calls (Eloquent answers a Collection there too). A method
        // the kernel Collection does not have stays a build error - never a
        // silent `undefined is not a function` at request time.
        if (!COLLECTION_METHODS.has(meth)) {
          throw mkErr(
            'LW003',
            'the collection method ->' + meth + '() is not compiled - ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
      } else if (kind === 'list' || kind === 'scalar') {
        throw mkErr(
          'LW003',
          'the method ->' + meth + '() on a query result is not compiled (a collection method?) - ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      } else if (CTX && CTX.classMethods && CTX.classMethods.has(meth)) {
        // A method of the class being compiled (its own methods). The compiled
        // methods are `async function (rt, ...)` (compiler/src/classes.mjs), so
        // the call takes the runtime as its first argument and is awaited: a
        // promise must never leak into the answer (the helper's answer would
        // be a promise — "Order [object Promise]").
        const callArgs = args ? 'rt, ' + args : 'rt';
        return txAwait(obj + '.' + meth + '(' + callArgs + ')', node, '$this->' + meth + '()');
      } else if (CTX && CTX.formRequest && FORM_REQUEST_METHODS.has(meth)) {
        // A FormRequest's request surface (the kernel's base): merge(), input(),
        // all() - the hooks write into the request's input bag.
        return expr;
      } else if (CTX && CTX.mailable && MAILABLE_METHODS.has(meth)) {
        // A mailable's fluent surface (Laravel's Mailable): subject(), view(),
        // with(), from(), to(), cc(), bcc(), replyTo(), text(), html().
        return expr;
      } else {
        throw mkErr(
          'LW002',
          'the method call $' + phpVar + '->' + meth + '() is not compiled - ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
    }
    // A method call on a PROPERTY chain (`$post->comments->sum('id')`,
    // `$request->user()->posts->count()`): the receiver is a declared relation
    // read, so the call lands on the kernel's Collection (hasMany) or on a
    // model (belongsTo). Without this the chain skipped the allowlist and a
    // method the kernel lacks compiled and then threw "is not a function" at
    // request time - a silent 500.
    if (CTX && CTX.controller && what.what && what.what.kind === 'propertylookup') {
      const ownerFqcn = modelExprFqcn(what.what.what);
      const declared = ownerFqcn && CTX.modelRelations ? CTX.modelRelations.get(ownerFqcn) : null;
      const relName = what.what.offset && what.what.offset.name;
      const rel = declared && typeof relName === 'string' ? declared[relName] : null;
      if (rel) {
        if (ownerFqcn) markModelUsed(ownerFqcn);
        if (rel.related) markModelUsed(rel.related);
        if (rel.type === 'belongsTo' || rel.type === 'hasOne') {
          const canon = canonicalModelMethod(meth) || meth;
          if (!MODEL_INSTANCE_METHODS.has(canon)) {
            throw mkErr(
              'LW003',
              'the model method ->' + meth + '() is not compiled on $' + String(what.what.what.name).replace(/^v_/, '') +
                '->' + relName + ' - ' + PORT_HINT,
              node.loc,
              PORT_HINT
            );
          }
          return obj + '.' + canon + '(' + args + ')';
        } else if (!COLLECTION_METHODS.has(meth)) {
          throw mkErr(
            'LW003',
            'the collection method ->' + meth + '() is not compiled (the relation "' + relName +
              '" is a Collection at the edge) - ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
      }
    }
    return expr;
  }
  if (what.kind === 'variable') {
    return tx(what) + '(' + args + ')';
  }
  if (what.kind === 'closure' || what.kind === 'arrowfunc') {
    return tx(what) + '(' + args + ')';
  }
  if (what.kind === 'call') {
    return tx(what) + '(' + args + ')';
  }
  throw mkErr('LW002', 'unsupported call target', node.loc);
}

function getUseInfo(u){
  if(!u) return null;
  // direct variable with byref flag (php-parser read_byref sets byref:true on variable)
  if(u.kind==='variable') return { name: u.name, byref: !!u.byref };
  // wrapped byref node? (some versions)
  if(u.byref && u.what && u.what.kind==='variable') return { name: u.what.name, byref: true };
  // fallback for reference kind
  if(u.kind==='byref' && u.what) return { name: u.what.name || u.what, byref: true };
  return null;
}

function txClosure(node){
  const params=(node.arguments||[]).map(p=>{
    const pn=vname(p.name && p.name.name ? p.name.name : p.name);
    return p.value ? pn+' = '+tx(p.value) : pn;
  });
  const uses=node.uses||[];
  const byVal=[];
  const byRef=[];
  for(const u of uses){
    const info=getUseInfo(u);
    if(!info) continue;
    if(info.byref) byRef.push(info.name);
    else byVal.push(info.name);
  }
  // The type of each closure parameter (the variable -> the FQCN of the
  // type). Laravel's `after()` hook returns a closure whose parameter IS the
  // validator (`function (Validator $validator) { ... }` -
  // Illuminate/Foundation/Http/FormRequest.php:114), so the compiled body
  // must know the variable holds the kernel's validator.
  const closureParamTypes = new Map();
  for(const p of (node.arguments||[])){
    const pn = p.name && p.name.name ? p.name.name : p.name;
    const t = closureParamType(p);
    if (pn && t) closureParamTypes.set(vname(pn), t);
  }
  // A seed from the RECEIVER's signature (`Validator::after($callback)` - see
  // txCall): the first parameter the app left UNTYPED is the validator Laravel
  // hands the callback. Written types win, and only one parameter is seeded.
  if (CTX && CTX.closureParamSeed) {
    for (const p of (node.arguments||[])) {
      const pn = p.name && p.name.name ? p.name.name : p.name;
      const pv = pn ? vname(pn) : null;
      if (pv && !closureParamTypes.has(pv)) {
        closureParamTypes.set(pv, CTX.closureParamSeed);
        break;
      }
    }
  }
  // build body JS: need to render block children via inline walk? reuse tx for statements by emitting JS function body string
  // Instead generate JS code for body by simulating walkChildren into string buffer via helper emitClosureBody
  const bodyCode=emitClosureBody(node.body, byVal, byRef, node.arguments||[], closureParamTypes);
  // Inside a compiled CLASS method, `$this` is the JS `this` (the runtime
  // binds the method to the instance) - and a PHP closure defined in a method
  // is BOUND to that instance. A plain `function(){}` loses `this` when the
  // caller calls it as a value (the validator calls `callback(this)`), so the
  // closure is an ARROW function: it captures `this` (and the `use`d
  // variables, which live in the enclosing scope with the same names)
  // lexically - exactly like PHP's binding.
  if (CTX && CTX.classMethod) {
    return '(('+params.join(', ')+')=>{'+bodyCode+'})';
  }
  const fn='function('+params.join(', ')+'){'+bodyCode+'}';
  if(byVal.length===0){
    return '('+fn+')';
  }
  const caps=byVal.map(n=>vname(n));
  const capParams=byVal.map(n=>'__cap_'+n);
  const lets=byVal.map((n,i)=>'let '+caps[i]+'='+capParams[i]+';').join('');
  const fnWithLets='function('+params.join(', ')+'){'+lets+bodyCode+'}';
  return '(('+capParams.join(', ')+')=>('+fnWithLets+'))('+caps.join(', ')+')';
}

// The type of a closure parameter, as the file writes it (`Validator` ->
// `Illuminate\Contracts\Validation\Validator` through the file's own `use`
// statements; a leading backslash is PHP's own syntax).
function closureParamType(p) {
  const t = p && p.type;
  if (!t) return null;
  let name = null;
  if (typeof t === 'string') name = t;
  else if (t.name && typeof t.name === 'string') name = t.name;
  else if (t.name && t.name.name) name = t.name.name;
  if (!name) return null;
  const written = String(name).replace(/^\\/, '');
  const resolved =
    (CTX && CTX.imports instanceof Map && CTX.imports.get(written)) || written;
  return resolved;
}

function emitClosureBody(body, byVal, byRef, params, closureParamTypes){
  if(!body) return '';
  if(body.kind==='block'){
    const paramSet=new Set((params||[]).map(p=> String(p.name && p.name.name ? p.name.name : p.name)));
    const byValSet=new Set(byVal||[]);
    const byRefSet=new Set(byRef||[]);
    const scan=(n, set)=>{
      if(!n||typeof n!=='object') return;
      if(Array.isArray(n)){ for(const x of n) scan(x,set); return; }
      if(n.kind==='closure' || n.kind==='arrowfunc') return;
      if(n.kind==='variable' && n.name) set.add(String(n.name));
      for(const k of Object.keys(n)){ if(k==='loc') continue; scan(n[k], set); }
    };
    const all=new Set();
    scan(body, all);
    const locals=[...all].filter(n=> !paramSet.has(n) && !byValSet.has(n) && !byRefSet.has(n));
    const lines=[];
    if(locals.length) lines.push('let '+locals.map(vname).join(', ')+';');
    // The closure's own parameters (the validator in Laravel's `after()`
    // hook) are typed for the body: the calls on them must resolve to the
    // kernel's surface.
    const savedParamTypes = CTX && CTX.paramTypes ? new Map(CTX.paramTypes) : null;
    if (CTX && CTX.paramTypes && closureParamTypes) {
      for (const [k, v] of closureParamTypes) CTX.paramTypes.set(k, v);
    }
    CLOSURE_DEPTH++;
    try{
      walkChildren(body.children||[], lines, '', {});
    }finally{
      CLOSURE_DEPTH--;
      if (savedParamTypes && CTX && CTX.paramTypes) {
        CTX.paramTypes.clear();
        for (const [k, v] of savedParamTypes) CTX.paramTypes.set(k, v);
      }
    }
    return lines.join(' ');
  }
  CLOSURE_DEPTH++;
  try {
    return 'return '+tx(body)+';';
  } finally {
    CLOSURE_DEPTH--;
  }
}

function txArrowFunc(node){
  const params=(node.arguments||[]).map(p=>{
    const pn=vname(p.name && p.name.name ? p.name.name : p.name);
    return p.value ? pn+' = '+tx(p.value) : pn;
  });
  // The type of each arrow-function parameter (Laravel's `after()` hook often
  // returns `fn (Validator $validator) => ...`).
  const arrowParamTypes = new Map();
  for(const p of (node.arguments||[])){
    const pn = p.name && p.name.name ? p.name.name : p.name;
    const t = closureParamType(p);
    if (pn && t) arrowParamTypes.set(vname(pn), t);
  }
  // The receiver's seed covers the arrow form too (`fn ($validator) => ...`).
  if (CTX && CTX.closureParamSeed) {
    for (const p of (node.arguments||[])) {
      const pn = p.name && p.name.name ? p.name.name : p.name;
      const pv = pn ? vname(pn) : null;
      if (pv && !arrowParamTypes.has(pv)) {
        arrowParamTypes.set(pv, CTX.closureParamSeed);
        break;
      }
    }
  }
  const savedParamTypes = CTX && CTX.paramTypes ? new Map(CTX.paramTypes) : null;
  if (CTX && CTX.paramTypes) {
    for (const [k, v] of arrowParamTypes) CTX.paramTypes.set(k, v);
  }
  CLOSURE_DEPTH++;
  let expr;
  try {
    expr=tx(node.body);
  } finally {
    CLOSURE_DEPTH--;
    if (savedParamTypes && CTX && CTX.paramTypes) {
      CTX.paramTypes.clear();
      for (const [k, v] of savedParamTypes) CTX.paramTypes.set(k, v);
    }
  }
  if(params.length===1) return '('+params[0]+'=>('+expr+'))';
  return '(('+params.join(', ')+')=>('+expr+'))';
}


// The kind of the receiver of a method call: the build knows the kinds of the
// model variables (a model instance, a list of models, a builder, ...), so it
// knows what a method is called ON. `$posts[0]` is a model of a list of
// models.
function modelReceiverKind(node) {
  if (!CTX || !CTX.modelVars || !node) return null;
  if (node.kind === 'variable') return CTX.modelVars.get(vname(node.name)) || null;
  if (node.kind === 'offsetlookup' && node.what && node.what.kind === 'variable') {
    const kind = CTX.modelVars.get(vname(node.what.name));
    return kind === 'list' ? 'model' : null;
  }
  return null;
}

// Mark a model class as touched by this controller method (the controller
// emitter refuses an uncompiled model feature only for models the route
// actually reads/writes).
function markModelUsed(fqcn) {
  if (!CTX || !CTX.usedModels || !fqcn) return;
  CTX.usedModels.add(fqcn);
}

// A model passed to view() can lazy-load any declared relation while the
// template renders. Record which models the route hands to the view so the
// controller emitter can include their relation closure in the model-feature
// guard (the view itself is compiled without per-route model types).
function noteViewData(node) {
  if (!CTX || !CTX.controller || !CTX.viewModels || !node) return;
  const addAllScopedModels = () => {
    if (!CTX.modelVarFqcns) return;
    for (const fq of CTX.modelVarFqcns.values()) if (fq) CTX.viewModels.add(fq);
  };
  const addVar = (name) => {
    const v = vname(name);
    const fq = CTX.modelVarFqcns ? CTX.modelVarFqcns.get(v) : null;
    if (fq) {
      CTX.viewModels.add(fq);
      return;
    }
    // An untyped data variable can hold an array carrying any model of the
    // method: stay conservative rather than miss a relation read in the view.
    const kind = CTX.modelVars ? CTX.modelVars.get(v) : null;
    if (!kind) addAllScopedModels();
  };
  const visit = (n) => {
    if (!n) return;
    if (n.kind === 'string' || n.kind === 'number' || n.kind === 'boolean' || n.kind === 'nullkeyword') return;
    if (n.kind === 'variable') {
      addVar(n.name);
      return;
    }
    if (
      n.kind === 'call' &&
      n.what &&
      n.what.kind === 'name' &&
      n.what.name === 'compact'
    ) {
      for (const a of n.arguments || []) if (a && a.kind === 'string') addVar(a.value);
      return;
    }
    if (n.kind === 'array') {
      for (const it of n.items || []) {
        if (!it) continue;
        if (it.key) visit(it.key);
        visit(it.value);
      }
      return;
    }
    const fq = modelExprFqcn(n);
    if (fq) {
      CTX.viewModels.add(fq);
      return;
    }
    addAllScopedModels();
  };
  visit(node);
}

// Mark the model(s) behind relations loaded by `$model->load()/loadCount()/
// loadAggregate()`: those queries run against the RELATED model, so its own
// uncompiled feature (a global scope, an event listener, ...) must be refused
// exactly like a direct query on it. Unknown/dynamic relation names widen to
// the receiver's whole declared relation closure.
function markLoadedRelationTargets(ownerFqcn, argNodes) {
  if (!CTX || !CTX.controller || !ownerFqcn) return;
  const declaredFor = (fq) => (fq && CTX.modelRelations ? CTX.modelRelations.get(fq) : null);
  const markAll = () => {
    const seen = new Set([ownerFqcn]);
    const queue = [ownerFqcn];
    while (queue.length) {
      const owner = queue.shift();
      const declared = declaredFor(owner);
      if (!declared) continue;
      for (const rel of Object.values(declared)) {
        if (!rel || !rel.related) continue;
        markModelUsed(rel.related);
        if (!seen.has(rel.related)) {
          seen.add(rel.related);
          queue.push(rel.related);
        }
      }
    }
  };
  const names = [];
  let dynamic = false;
  const collect = (n, nested = false) => {
    if (!n) return;
    if (n.kind === 'string') {
      names.push(n.value);
      return;
    }
    if (n.kind === 'number' || n.kind === 'boolean' || n.kind === 'nullkeyword') return;
    if (n.kind === 'array') {
      for (const it of n.items || []) {
        if (!it) continue;
        if (it.key) collect(it.key, true);
        collect(it.value, true);
      }
      return;
    }
    if (nested && (n.kind === 'closure' || n.kind === 'arrowfunc')) return;
    dynamic = true;
  };
  for (const arg of argNodes || []) {
    if (arg && arg.kind === 'array') {
      for (const it of arg.items || []) {
        if (!it) continue;
        if (it.key) collect(it.key, true);
        const constraint = it.key && it.key.kind === 'string' && it.value &&
          (it.value.kind === 'closure' || it.value.kind === 'arrowfunc');
        if (!constraint) collect(it.value, true);
      }
    } else {
      collect(arg);
    }
  }
  if (dynamic) {
    markAll();
    return;
  }
  for (const raw of names) {
    let owner = ownerFqcn;
    for (const part of raw.split('.')) {
      const declared = declaredFor(owner);
      const rel = declared && Object.prototype.hasOwnProperty.call(declared, part) ? declared[part] : null;
      if (!rel) break;
      if (rel.related) {
        markModelUsed(rel.related);
        owner = rel.related;
      } else {
        break;
      }
    }
  }
}

// The kind of a static model chain (the modelExprKind mapping).
function modelChainKind(chain) {
  if (!chain || !chain.segments || !chain.segments.length) return null;
  const first = chain.segments[0].name;
  const last = chain.segments[chain.segments.length - 1].name;
  if (first === 'all') return 'list';
  if (first === 'paginate') return 'paginator';
  if (MODEL_STATIC_START.has(first)) {
    if (chain.segments.length > 1 && MODEL_CHAIN_TERMINAL.has(last)) {
      if (last === 'get') return 'list';
      if (last === 'count' || last === 'pluck' || last === 'value') return 'scalar';
      if (last === 'paginate') return 'paginator';
      return 'model';
    }
    return 'builder';
  }
  return 'model';
}

// The FQCN of an expression that evaluates to one model instance: a variable,
// a list element, a belongsTo property, an auth/request user, a static chain
// terminal or a relation chain terminal. Null when the expression is not a
// single model (a builder, collection, scalar, or unknown).
function modelExprFqcn(node) {
  if (!CTX || !node) return null;
  if (node.kind === 'variable') {
    const v = vname(node.name);
    if (!CTX.modelVars || CTX.modelVars.get(v) !== 'model') return null;
    const fq = CTX.modelVarFqcns ? CTX.modelVarFqcns.get(v) : null;
    if (fq) return fq;
    const alias = CTX.modelAlias ? CTX.modelAlias.get(v) : null;
    if (!alias) return null;
    return (CTX.modelClassFqcns && CTX.modelClassFqcns.get(String(alias).replace(/^\\/, ''))) || alias;
  }
  if (node.kind === 'offsetlookup' && node.what && node.what.kind === 'variable') {
    const v = vname(node.what.name);
    if (!CTX.modelVars || CTX.modelVars.get(v) !== 'list') return null;
    const fq = CTX.modelVarFqcns ? CTX.modelVarFqcns.get(v) : null;
    if (fq) return fq;
    const alias = CTX.modelAlias ? CTX.modelAlias.get(v) : null;
    if (!alias) return null;
    return (CTX.modelClassFqcns && CTX.modelClassFqcns.get(String(alias).replace(/^\\/, ''))) || alias;
  }
  if (node.kind === 'propertylookup') {
    const ownerFqcn = modelExprFqcn(node.what);
    if (!ownerFqcn) return null;
    const name = node.offset && node.offset.name;
    const declared = CTX.modelRelations ? CTX.modelRelations.get(ownerFqcn) : null;
    const rel = declared && typeof name === 'string' ? declared[name] : null;
    return rel && (rel.type === 'belongsTo' || rel.type === 'hasOne') ? rel.related || null : null;
  }
  if (node.kind === 'call') {
    if (isAuthUserCall(node) || isRequestUserCall(node)) return CTX.authUserFqcn || null;
    if (CTX.models) {
      const chain = modelChain(node);
      // `Post::find(1)->...` with more segments is NOT a model unless the
      // chain is a declared relation query (handled by relationCallChain
      // below): find()/findOrFail()/create() are terminal, so `->comments()`
      // is the relation method on the returned model.
      const terminalWithTail =
        chain &&
        chain.segments.length > 1 &&
        MODEL_STATIC_TERMINAL.has(chain.segments[0].name);
      if (chain && modelChainKind(chain) === 'model' && !terminalWithTail) {
        return modelFqcnOf(chain.root) || chain.root;
      }
    }
    const relChain = relationCallChain(node);
    if (relChain) {
      const last = relChain.segments[relChain.segments.length - 1].name;
      if (last === 'first' || last === 'firstOrFail' || last === 'findOrFail' || last === 'create' || last === 'save') {
        return relChain.root.relation.related || null;
      }
    }
    return null;
  }
  return null;
}

// Record the variable kind/fqcn of a model assignment ($x = <model expr>).
function recordAssignedModelVar(v, right) {
  if (!CTX || !CTX.modelVars) return;
  const kind = modelExprKind(right);
  if (!kind) return;
  CTX.modelVars.set(v, kind);
  if (kind === 'paginator') CTX.usedPaginator = true;
  let fqcn = modelExprFqcn(right);
  if (!fqcn) {
    const chain = modelChain(right);
    if (chain && chain.root) fqcn = modelFqcnOf(chain.root) || chain.root;
  }
  if (!fqcn && right && right.kind === 'propertylookup') {
    const ownerFqcn = modelExprFqcn(right.what);
    const declared = ownerFqcn && CTX.modelRelations ? CTX.modelRelations.get(ownerFqcn) : null;
    const name = right.offset && right.offset.name;
    const rel = declared && typeof name === 'string' ? declared[name] : null;
    if (rel && rel.related) fqcn = rel.related;
  }
  if (fqcn) {
    CTX.modelVarFqcns.set(v, fqcn);
    CTX.modelAlias.set(v, fqcn);
  }
}

// A call that answers a kernel Collection: `collect([...])`,
// `Collection::make([...])`, `$x->collect()` (a list) and
// `$paginator->getCollection()`. The runtime answers the kernel Collection, so
// the method surface is COLLECTION_METHODS - the same allowlist the relation
// read uses. Without this the receiver had no kind, so the call fell through
// to the unknown-variable branch and a method the kernel HAS (`sole()`,
// `mapWithKeys()`) was refused with LW002 - a false refusal, not a real gap.
function collectionProducerOf(node) {
  if (!node || node.kind !== 'call') return false;
  const what = node.what;
  if (!what) return false;
  if (what.kind === 'name' && what.name === 'collect') return true;
  if (what.kind === 'staticlookup') {
    const cls = String((what.what && what.what.name) || '').replace(/^\\/, '');
    const m = what.offset && what.offset.name;
    // `make()` and `wrap()` both answer the kernel Collection (the runtime
    // emits rt.collect / rt.collectionWrap for them), so a chain on either
    // resolves against COLLECTION_METHODS.
    if ((cls === 'Collection' || cls === 'Illuminate\\Support\\Collection') && (m === 'make' || m === 'wrap')) {
      return true;
    }
    return false;
  }
  if (what.kind === 'propertylookup') {
    const m = what.offset && what.offset.name;
    return m === 'collect' || m === 'getCollection';
  }
  return false;
}
// The kind of a model expression:
//   builder - Post::where(...)          (the query builder)
//   model   - Post::find(...)/first()   (a model instance)
//   list    - Post::all()/get()         (a list of models)
//   scalar  - count()/pluck()/value()   (a value)
function modelExprKind(node) {
  // A Collection expression: the runtime answers the kernel Collection, so its
  // methods resolve against COLLECTION_METHODS (never the unknown-variable
  // refusal).
  if (collectionProducerOf(node)) return 'collection';
  // A DECLARED relation read as a property (`$post->comments`,
  // `$request->user()->posts`): a hasMany is a Collection of models, a
  // belongsTo is one model. The compiled read is the awaited runtime load, and
  // the variable it lands in must be typed so the next call resolves against
  // the right surface.
  if (CTX && CTX.modelVars && node && node.kind === 'propertylookup') {
    const ownerFqcn = modelExprFqcn(node.what);
    if (ownerFqcn) {
      const declared = CTX.modelRelations ? CTX.modelRelations.get(ownerFqcn) : null;
      const name = node.offset && node.offset.name;
      const rel = declared && typeof name === 'string' ? declared[name] : null;
      if (rel) return rel.type === 'belongsTo' || rel.type === 'hasOne' ? 'model' : 'collection';
    }
  }
  const exprFqcn = modelExprFqcn(node);
  if (exprFqcn) return 'model';
  if (!CTX || !CTX.models) return null;
  const chain = modelChain(node);
  if (!chain) return null;
  return modelChainKind(chain);
}

function txAssignExpr(node) {
  const op = node.operator || '=';
  const left = node.left;
  const right = tx(node.right);
  // A model assignment: the variable holds a model (or a query builder).
  // An uploaded file: the variable holds a file (`$file = $request->file('x')`).
  if (left.kind === 'variable' && CTX && CTX.fileVars) {
    const fileKind = fileExprKind(node.right);
    if (fileKind) CTX.fileVars.set(vname(left.name), fileKind);
  }
  if (left.kind === 'variable' && CTX && CTX.modelVars) {
    recordAssignedModelVar(vname(left.name), node.right);
  }
  if (left.kind === 'variable') {
    const v = vname(left.name);
    if (op === '=') return '(' + v + ' = ' + right + ')';
    if (op === '??=') return 'rt.coalesceAssign(() => (' + v + '), (x) => { ' + v + ' = x; }, ' + right + ')';
    const base = op.slice(0, -1);
    const helper = ASSIGN_HELPER[base];
    if (helper) return '(' + v + ' = ' + helper + '(' + v + ', ' + right + '))';
    throw mkErr('LW002', 'unsupported assignment operator ' + op, node.loc);
  }
  if (left.kind === 'offsetlookup') {
    // `$arr[] = $x` — the PHP append (the next free integer key). It used to
    // compile to `$arr[null] = $x` — a *silent* wrong answer.
    if (!left.offset) {
      if (op !== '=') {
        throw mkErr('LW002', 'unsupported assignment operator ' + op + ' on an array append', node.loc, PORT_HINT);
      }
      return '(rt.arrayPush(' + tx(left.what) + ', ' + right + '))';
    }
    const target = tx(left.what) + '[' + txOffsetKey(left.offset) + ']';
    if (op === '=') return '(' + target + ' = ' + right + ')';
    if (op === '??=') return 'rt.coalesceAssign(() => (' + target + '), (x) => { ' + target + ' = x; }, ' + right + ')';
    throw mkErr('LW002', 'unsupported assignment operator ' + op, node.loc);
  }
  if (left.kind === 'propertylookup') {
    // PHP `$model->attribute = $value` — Eloquent::setAttribute (casts included).
    const name = left.offset && left.offset.name;
    if (typeof name !== 'string') throw mkErr('LW002', 'unsupported property assignment', node.loc);
    if (op !== '=') throw mkErr('LW002', 'unsupported assignment operator ' + op, node.loc);
    if (isThisAttributes(left.what, name)) return '(' + tx(left.what) + '.attributes = ' + right + ')';
    return '(rt.propSet(' + tx(left.what) + ', ' + JSON.stringify(thisPropKey(name, left.what)) + ', ' + right + '))';
  }
  throw mkErr('LW002', 'unsupported assignment target', node.loc);
}

function txAssignStatement(node) {
  const op = node.operator || '=';
  const left = node.left;
  const right = tx(node.right);
  // A model assignment: the variable holds a model (or a query builder).
  // An uploaded file: the variable holds a file (`$file = $request->file('x')`).
  if (left.kind === 'variable' && CTX && CTX.fileVars) {
    const fileKind = fileExprKind(node.right);
    if (fileKind) CTX.fileVars.set(vname(left.name), fileKind);
  }
  if (left.kind === 'variable' && CTX && CTX.modelVars) {
    recordAssignedModelVar(vname(left.name), node.right);
  }
  if (left.kind === 'variable' && op === '=') {
    const v = vname(left.name);
    if (!LOCAL_VARS.includes(v)) LOCAL_VARS.push(v);
  }
  if (left.kind === 'variable') {
    const v = vname(left.name);
    if (op === '=') return v + ' = ' + right + ';';
    if (op === '??=') return 'if (' + v + ' === null || ' + v + ' === undefined) { ' + v + ' = ' + right + '; }';
    const base = op.slice(0, -1);
    const helper = ASSIGN_HELPER[base];
    if (helper) return v + ' = ' + helper + '(' + v + ', ' + right + ');';
    throw mkErr('LW002', 'unsupported assignment operator ' + op, node.loc);
  }
  if (left.kind === 'offsetlookup') {
    // `$arr[] = $x` — the PHP append (the next free integer key).
    if (!left.offset) {
      if (op !== '=') {
        throw mkErr('LW002', 'unsupported assignment operator ' + op + ' on an array append', node.loc, PORT_HINT);
      }
      return 'rt.arrayPush(' + tx(left.what) + ', ' + right + ');';
    }
    const target = tx(left.what) + '[' + txOffsetKey(left.offset) + ']';
    if (op === '=') return target + ' = ' + right + ';';
    if (op === '??=') return 'if (' + target + ' === null || ' + target + ' === undefined) { ' + target + ' = ' + right + '; }';
    throw mkErr('LW002', 'unsupported assignment operator ' + op, node.loc);
  }
  if (left.kind === 'propertylookup') {
    // PHP `$model->attribute = $value` — Eloquent::setAttribute (casts included).
    const name = left.offset && left.offset.name;
    if (typeof name !== 'string') throw mkErr('LW002', 'unsupported property assignment', node.loc);
    if (op !== '=') throw mkErr('LW002', 'unsupported assignment operator ' + op, node.loc);
    if (isThisAttributes(left.what, name)) return tx(left.what) + '.attributes = ' + right + ';';
    return 'rt.propSet(' + tx(left.what) + ', ' + JSON.stringify(thisPropKey(name, left.what)) + ', ' + right + ');';
  }
  throw mkErr('LW002', 'unsupported assignment target', node.loc);
}

// ---- statement translation ----
function childStatements(node) {
  if (!node) return [];
  if (node.kind === 'block') return node.children || [];
  return [node];
}

function walkChildren(children, lines, indent, ctx) {
  for (const node of (children || [])) {
    walkStatement(node, lines, indent, ctx);
  }
}

function walkStatement(node, lines, indent, ctx) {
  switch (node.kind) {
    case 'inline':
      lines.push(indent + 'rt.echo(' + JSON.stringify(node.value) + ');');
      break;
    case 'echo':
      for (const expr of (node.expressions || [])) lines.push(indent + 'rt.echo(' + tx(expr) + ');');
      break;
    case 'block':
      walkChildren(node.children || [], lines, indent, ctx);
      break;
    case 'expressionstatement': {
      const expr = node.expression || node;
      // The increment as a statement: PHP's `++` on a string bumps the last
      // byte ("a" -> "b", "z" -> "aa") - a plain JS `++` would answer NaN.
      if (expr && (expr.kind === 'post' || expr.kind === 'pre') && expr.what && expr.what.kind === 'variable') {
        const target = tx(expr.what);
        const helper = expr.type === '+' ? 'rt.inc' : 'rt.dec';
        lines.push(indent + target + ' = ' + helper + '(' + target + ');');
        break;
      }
      if (expr && expr.kind === 'assign') lines.push(indent + txAssignStatement(expr));
      else lines.push(indent + tx(expr) + ';');
      break;
    }
    case 'if':
      lines.push(indent + 'if (rt.truthy(' + tx(node.test) + ')) {');
      walkChildren(childStatements(node.body), lines, indent + '  ', ctx);
      if (node.alternate || node.shortForm) {
        const alt = node.alternate;
        if (alt && alt.kind === 'if') {
          lines.push(indent + '} else if (rt.truthy(' + tx(alt.test) + ')) {');
          walkChildren(childStatements(alt.body), lines, indent + '  ', ctx);
          let cur = alt;
          while (cur.alternate) {
            const a = cur.alternate;
            if (a.kind === 'if') {
              lines.push(indent + '} else if (rt.truthy(' + tx(a.test) + ')) {');
              walkChildren(childStatements(a.body), lines, indent + '  ', ctx);
              cur = a;
            } else {
              lines.push(indent + '} else {');
              walkChildren(childStatements(a), lines, indent + '  ', ctx);
              cur = a;
              break;
            }
          }
        } else if (alt && (alt.kind === 'block' || alt.children)) {
          lines.push(indent + '} else {');
          walkChildren(childStatements(alt), lines, indent + '  ', ctx);
        } else if (alt) {
          lines.push(indent + '} else {');
          walkChildren(childStatements(alt), lines, indent + '  ', ctx);
        }
      }
      lines.push(indent + '}');
      break;
    case 'while': {
      // The loop has its own break label: a `break` inside it breaks the
      // LOOP (PHP), not an enclosing switch.
      const lb = '__l' + (walkStatement._lb = (walkStatement._lb || 0) + 1);
      lines.push(indent + lb + ': while (rt.truthy(' + tx(node.test) + ')) {');
      walkChildren(childStatements(node.body), lines, indent + '  ', { ...(ctx || {}), breakLabel: lb });
      lines.push(indent + '}');
      break;
    }
    case 'do': {
      const lb = '__l' + (walkStatement._lb = (walkStatement._lb || 0) + 1);
      lines.push(indent + lb + ': do {');
      walkChildren(childStatements(node.body), lines, indent + '  ', { ...(ctx || {}), breakLabel: lb });
      lines.push(indent + '} while (rt.truthy(' + tx(node.test) + '));');
      break;
    }
    case 'for': {
      const lb = '__l' + (walkStatement._lb = (walkStatement._lb || 0) + 1);
      const ctx2 = { ...(ctx || {}), breakLabel: lb };
      const init = (node.init || []).map(tx).join(', ');
      const test = (node.test || []).length ? 'rt.truthy(' + tx(node.test[0]) + ')' : 'true';
      const incr = (node.increment || []).map(tx).join(', ');
      lines.push(indent + lb + ': for (' + init + '; ' + test + '; ' + incr + ') {');
      walkChildren(childStatements(node.body), lines, indent + '  ', ctx2);
      lines.push(indent + '}');
      break;
    }
    case 'foreach': {
      const tmp = '__e' + (walkStatement._n = (walkStatement._n || 0) + 1);
      // An uploaded file in a loop (`foreach ($request->file('photos') as $f)`):
      // the loop variable holds a file, so its methods are gated like the ones
      // of a `$file = $request->file('x')` variable.
      if (CTX && CTX.fileVars && node.value && node.value.kind === 'variable' && node.source) {
        let srcKind = fileExprKind(node.source);
        // The source may be a variable that holds the files
        // (`$files = $request->file('photos'); foreach ($files as $f)`).
        if (!srcKind && node.source.kind === 'variable') {
          srcKind = CTX.fileVars.get(vname(node.source.name)) || null;
        }
        if (srcKind) CTX.fileVars.set(vname(node.value.name), srcKind);
      }
      // A by-reference foreach (`foreach ($a as &$v)`): PHP writes the
      // changes back into the source array - a by-value loop would lose them
      // and the compiled side would answer a different array.
      if (node.value && node.value.byref) {
        throw mkErr(
          'LW002',
          'a foreach by reference (foreach ($a as &$v)) is not compiled — PHP writes the changes back into the source ' +
            'array, so a by-value loop would answer a different result — ' + PORT_HINT,
          node.loc,
          PORT_HINT
        );
      }
      const lb = '__l' + (walkStatement._lb = (walkStatement._lb || 0) + 1);
      lines.push(indent + lb + ': for (const ' + tmp + ' of rt.entries(' + tx(node.source) + ')) {');
      if (node.key) lines.push(indent + '  ' + tx(node.key) + ' = ' + tmp + '[0];');
      lines.push(indent + '  ' + tx(node.value) + ' = ' + tmp + '[1];');
      walkChildren(childStatements(node.body), lines, indent + '  ', { ...(ctx || {}), breakLabel: lb });
      lines.push(indent + '}');
      break;
    }
    case 'switch': {
      const label = '__sw' + (walkStatement._sw = (walkStatement._sw || 0) + 1);
      const cases = childStatements(node.body);
      lines.push(indent + label + ': {');
      lines.push(indent + '  const ' + label + '_v = ' + tx(node.test) + ';');
      const realCases = cases.filter((c) => c.kind === 'case' && c.test);
      const defaults = cases.filter((c) => c.kind === 'case' && !c.test);
      lines.push(indent + '  let ' + label + '_run = false;');
      lines.push(indent + '  let ' + label + '_hit = false;');
      for (const c of realCases) {
        lines.push(indent + '  if (rt.looseEq(' + label + '_v, ' + tx(c.test) + ')) ' + label + '_hit = true;');
      }
      const inner = { ...(ctx || {}), breakLabel: label, switchLabel: label };
      for (const c of cases) {
        if (c.kind !== 'case') continue;
        const cond = c.test ? 'rt.looseEq(' + label + '_v, ' + tx(c.test) + ')' : ('!' + label + '_hit');
        lines.push(indent + '  if (' + label + '_run || ' + cond + ') {');
        lines.push(indent + '    ' + label + '_run = true;');
        walkChildren(childStatements(c.body), lines, indent + '    ', inner);
        lines.push(indent + '  }');
      }
      lines.push(indent + '}');
      break;
    }
    case 'break':
      if (ctx && ctx.breakLabel) lines.push(indent + 'break ' + ctx.breakLabel + ';');
      else lines.push(indent + 'break;');
      break;
    case 'continue':
      // PHP 8: a `continue` inside a switch is a warning and behaves like a
      // `break` (it leaves the switch, the loop continues) - a bare JS
      // `continue` would continue the LOOP and skip the rest of the switch.
      if (ctx && ctx.switchLabel) {
        lines.push(indent + 'break ' + ctx.switchLabel + ';');
        break;
      }
      lines.push(indent + 'continue;');
      break;
    case 'return':
      lines.push(indent + 'return ' + (node.expr ? tx(node.expr) : '') + ';');
      break;
    case 'throw':
      lines.push(indent + 'throw ' + tx(node.what || node.expr) + ';');
      break;
    case 'function': {
      const nm = fname(node.name && node.name.name ? node.name.name : node.name);
      const params = (node.arguments || []).map((p) => {
        const pn = vname(p.name && p.name.name ? p.name.name : p.name);
        return p.value ? pn + ' = ' + tx(p.value) : pn;
      });
      lines.push(indent + 'function ' + nm + '(' + params.join(', ') + ') {');
      walkChildren(childStatements(node.body), lines, indent + '  ', {});
      lines.push(indent + '}');
      break;
    }
    case 'unset': {
      // `unset($a, $b)` — the compiled @error block ends with
      // `unset($__errorArgs, $__bag)` (CompilesErrors.php:52), so every view
      // with @error needs this. A plain variable becomes undefined: isset()
      // answers false and `??` takes the default, exactly like PHP's post-unset
      // value. An element/property unset is a real mutation (PHP keeps the
      // later keys of an array), so it stays a refusal.
      for (const v of node.variables || node.vars || []) {
        if (!v || v.kind !== 'variable') {
          throw mkErr(
            'LW002',
            'unset() of an array element or a property is not compiled — it mutates the value and PHP keeps the ' +
              'later keys of an array — ' + PORT_HINT,
            node.loc,
            PORT_HINT
          );
        }
        lines.push(indent + tx(v) + ' = undefined;');
      }
      break;
    }
    case 'nop':
      break;
    default:
      throw mkErr('LW002', 'unsupported construct: ' + node.kind, node.loc);
  }
}

// ---- pre-scan: collect user functions and variables ----
function collect(node, funcs, vars) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const n of node) collect(n, funcs, vars); return; }
  // `$this` is not a local: in a compiled controller it is the instance object
  // (`__self`), bound by the handler, so hoisting `let v_this;` would shadow it
  // with undefined and every helper call would die at request time.
  if (node.kind === 'variable' && node.name === 'this') return;
  if (node.kind === 'function' && node.name) {
    const nm = node.name.name || node.name;
    if (nm) funcs.add(String(nm));
  }
  if (node.kind === 'call' && node.what && node.what.kind === 'name' && node.what.name === 'compact') {
    // compact('post') reads $post — count it as a variable so it is declared/hoisted.
    for (const a of node.arguments || []) {
      if (a && a.kind === 'string') vars.add(vname(a.value));
    }
  }
  if (node.kind === 'closure' || node.kind === 'arrowfunc') {
    // do not hoist closure locals/params/uses to top-level; collect only variables outside closure scope
    // Still recurse into uses (they refer to outer vars, so collect them as outer vars if they are by-ref? Actually uses are outer vars)
    // For correctness, collect uses variables as outer vars, but not params or body locals
    const uses=node.uses||[];
    for(const u of uses){ if(u && u.kind==='variable' && u.name) vars.add(vname(u.name)); else if(u && u.what && u.what.name) vars.add(vname(u.what.name)); }
    // do not recurse into arguments or body (scoped)
    for(const k of Object.keys(node)){
      if(k==='loc'||k==='arguments'||k==='body'||k==='uses') continue;
      collect(node[k], funcs, vars);
    }
    return;
  }
  if (node.kind === 'variable' && node.name) vars.add(vname(node.name));
  for (const k of Object.keys(node)) {
    if (k === 'loc') continue;
    collect(node[k], funcs, vars);
  }
}

export function transpile(compiledSource, opts = {}) {
  VIEW_MODE = !!opts.view;
  VIEW_ASYNC = false;
  let ast;
  try {
    ast = phpParser.parseCode(compiledSource);
  } catch (e) {
    return { code: null, errors: [{ code: 'LW004', message: 'parse error: ' + (e.message || e), line: 0, column: 0, hint: '' }] };
  }
  if (ast.errors && ast.errors.length) {
    const errors = ast.errors.map((er) => ({
      code: 'LW004',
      message: String(er.msg || er.message || er),
      line: er.loc?.start?.line ?? 0,
      column: er.loc?.start?.column ?? 0,
      hint: '',
    }));
    return { code: null, errors };
  }

  const funcs = new Set();
  const vars = new Set();
  collect(ast.children || [], funcs, vars);
  FUNCS = funcs;
  LOCAL_VARS = [];
  // The kinds of the view data (the build knows them: the pagination view
  // receives a paginator).
  VIEW_DATA_KINDS = opts.viewDataKinds
    ? new Map(Object.entries(opts.viewDataKinds))
    : null;

  const lines = [];
  lines.push('export default function main(rt) {');
  if (vars.size) {
    lines.push('  let ' + Array.from(vars).join(', ') + ';');
    // Runtime view data injection: v_x = rt.var('x'). For static snapshots the rt has
    // no data → rt.var returns undefined → identical semantics to the pre-data era.
    for (const v of vars) {
      lines.push('  ' + v + ' = rt.var(' + JSON.stringify(String(v).replace(/^v_/, '')) + ');');
    }
  }
  try {
    walkChildren(ast.children || [], lines, '  ', {});
  } catch (e) {
    if (e && e.lw) return { code: null, errors: [e.lw] };
    // An error without a `lw` payload is an internal compiler bug, not an
    // intended refusal. Dressing it up as LW002 would make a regression look
    // like a build rule (that is how the txGate TDZ bug hid); name it as a bug.
    return {
      code: null,
      errors: [
        {
          code: 'LW999',
          message: 'internal compiler error: ' + (e && e.message ? e.message : String(e)),
          line: 0,
          column: 0,
          hint: 'this looks like a compiler bug - please report it with the source that triggered it',
        },
      ],
    };
  }
  lines.push('}');
  if (VIEW_MODE && VIEW_ASYNC) {
    lines[0] = 'export default async function main(rt) {';
  }

  const code = lines.join('\n') + '\n';
  return { code, errors: [] };
}

// ---- controller method transpilation (used by compiler/src/controller.mjs) ----
// Returns { code, errors }; code is the JS body of an async request handler
// (no wrapper function — the caller generates the handler skeleton).
export function transpileControllerMethod(bodyChildren, opts = {}) {
  VIEW_MODE = false;
  const funcs = new Set();
  const vars = new Set();
  collect(bodyChildren || [], funcs, vars);
  FUNCS = funcs;
  LOCAL_VARS = [];
  // The installed Composer package set (M3): every compile path supplied by
  // the build passes `installed`; direct callers that omit it keep the
  // historical all-bindings table. `metadata: false` (no readable Composer
  // metadata) is kept distinct so a bound facade refuses with a diagnostic.
  const installedOpt = opts.installed !== undefined ? opts.installed : opts.installedPackages;
  const installedState = normalizeInstalledPackages(installedOpt);
  const packageBindingIndex = installedState.provided
    ? buildPackageBindingIndex({ installed: installedState.known ? installedState.packages : new Set() })
    : buildPackageBindingIndex();
  CTX = {
    installed: installedState,
    packageBindingIndex,
    models: opts.models || new Set(),
    views: opts.views || new Set(),
    controller: true,
    requestVars: opts.requestVars || new Set(),
    // The variables that hold a model (or a query builder): a method call on
    // them is gated, so the build stops instead of answering a 500 at the edge.
    modelVars: new Map(),
    // The variables that hold an uploaded file (`$request->file('x')`): the
    // file methods are gated the same way.
    fileVars: new Map(),
    // The app classes the build compiled (the event classes + the listeners):
    // `new X(...)` and the event dispatch.
    classes: opts.classes instanceof Set ? opts.classes : new Set(opts.classes || []),
    // The JOB classes (app/Jobs): `Job::dispatch()` writes a queue row.
    jobs: opts.jobs instanceof Set ? opts.jobs : new Set(opts.jobs || []),
    // The alias of each compiled class (the FQCN): `new PostPublished($id)`.
    classFqcns: opts.classFqcns instanceof Map ? opts.classFqcns : new Map(Object.entries(opts.classFqcns || {})),
    // The services the constructor injected (`$this->mailer`): their async
    // methods are awaited in the compiled body.
    injectedDeps: opts.injectedDeps instanceof Map ? opts.injectedDeps : new Map(),
    // The event classes that did NOT compile, with the reason (the listener is
    // queued, the listener injects a service, ...): a dispatch of one of them
    // would be a silent no-op, so the build stops and names the reason.
    classBlocked: opts.classBlocked instanceof Map ? opts.classBlocked : new Map(Object.entries(opts.classBlocked || {})),
    // The app classes this method instantiates (`new X()`), resolved to their
    // FQCN: the build needs the class graph (which route reaches which class -
    // and through it, which mailable's view the route needs).
    instantiated: new Set(),
    // Inside a compiled class method, `$this` is the instance.
    classMethod: !!opts.classMethod,
    // A controller whose own methods are compiled into an instance object
    // (`__self`): `$this` resolves to that object, but the class-method
    // machinery (the FormRequest gate, the closure `this` binding) stays off.
    classSurface: !!opts.classSurface,
    // The class's own methods (a method call on $this is one of them).
    classMethods: opts.classMethods instanceof Set ? opts.classMethods : new Set(),
    // The type of each parameter of the method being compiled (the variable
    // name -> the FQCN of the type). The FormRequest hooks take the validator
    // (`withValidator(Validator $validator)`), so the compiled body must know
    // that the variable holds the kernel's validator.
    paramTypes: opts.paramTypes instanceof Map ? opts.paramTypes : new Map(Object.entries(opts.paramTypes || {})),
    // The file's own `use` statements (the alias -> the FQCN): a type written
    // short (`Validator`) resolves through them.
    imports: opts.imports instanceof Map ? opts.imports : new Map(Object.entries(opts.imports || {})),
    // The compiled classes (FQCN -> { methods, base }): the registry of the
    // class compiler. A call on an INLINE instance (`(new OrderService())
    // ->doIt($o)`) must know the receiver's own methods - they take the
    // runtime as their first argument - and the receiver's base (a mailable's
    // fluent surface takes only its own arguments).
    classRegistry: opts.classRegistry instanceof Map ? opts.classRegistry : new Map(Object.entries(opts.classRegistry || {})),
    // A mailable: the fluent surface of Laravel's Mailable.
    mailable: !!opts.mailable,
    // A FormRequest: the request surface of the kernel's base.
    formRequest: !!opts.formRequest,
    // The name `$this` compiles to (a constructor builds its own object).
    thisVar: opts.thisVar || null,
    // PHP property names that collided with a compiled method (or a base-class
    // field) and the private key they were moved to.
    propertyKeys: opts.propertyKeys instanceof Map ? opts.propertyKeys : new Map(),
    // The model alias of each model variable (var -> alias/fqcn).
    modelAlias: new Map(),
    // The FQCN of each model variable (var -> FQCN): the Gate check needs it
    // to find the policy of the subject.
    modelVarFqcns: new Map(),
    // The model classes the build knows: alias -> FQCN (and FQCN -> FQCN).
    modelClassFqcns: new Map(Object.entries(opts.modelClassFqcns || {})),
    // The auth provider model (FQCN): `$request->user()->relation()` needs its
    // declared relation metadata even when the controller never names User.
    authUserFqcn: opts.authUser || null,
    // The dumped policies: FQCN -> { policy, methods, before, globalBefore, ... }
    policies: new Map(Object.entries(opts.policies || {})),
    // The app's object store: the default disk's name + the configured disks
    // (the Storage facade: only the default disk compiles).
    storage: opts.storage || {},
    // The model methods the app declares (alias -> [names]): a relation or an
    // accessor read as a property is not compiled.
    modelNotCompiled: opts.modelNotCompiled || new Map(),
    // alias -> { relationName: { type, related } }: the DECLARED relations (a
    // property read of one is a lazy load, not a refusal).
    modelRelations: opts.modelRelations || new Map(),
    // class constants dumped at build time: { FQCN: { NAME: value } }
    constants: opts.constants || {},
    // FormRequest rules per request variable: Map<varName, { rules, messages, attributes }>
    formRequests: opts.formRequests || new Map(),
    // Did this method use the Gate? (the handler then imports the policies)
    usedGate: false,
    usedQueue: false,
    usedClasses: false,
    // Did this method use a paginator? (the handler then imports the
    // pagination view).
    usedPaginator: false,
    // Did this method dispatch an event? (the handler then imports the
    // compiled classes).
    usedEvents: false,
    // The model FQCNs this method reads/writes (scopes the model-feature
    // refusals in the controller emitter).
    usedModels: new Set(),
    // Model FQCNs handed to view()/View::make() by this method: their declared
    // relations may be lazy-loaded while the template renders.
    viewModels: new Set(),
  };
  // The seeded model variables (a policy parameter: the user, the subject).
  for (const seed of opts.modelVarSeeds || []) {
    if (!seed || !seed.var) continue;
    CTX.modelVars.set(seed.var, seed.kind || 'model');
    if (seed.alias) CTX.modelAlias.set(seed.var, seed.alias);
    if (seed.fqcn) {
      CTX.modelVarFqcns.set(seed.var, seed.fqcn);
      CTX.usedModels.add(seed.fqcn);
    }
  }
  CLOSURE_DEPTH = 0;
  const indent = opts.indent || '';
  const paramVars = opts.paramVars || new Set();
  const declared = Array.from(vars).filter((v) => !paramVars.has(v));
  const lines = [];
  if (declared.length) lines.push(indent + 'let ' + declared.join(', ') + ';');
  let usedGate = false;
  let usedQueue = false;
  let usedClasses = false;
  let usedPaginator = false;
  let usedEvents = false;
  let instantiated = [];
  let usedModels = [];
  let viewModels = [];
  try {
    walkChildren(bodyChildren || [], lines, indent, {});
      usedGate = !!CTX.usedGate;
      usedQueue = !!CTX.usedQueue;
    usedClasses = !!CTX.usedClasses;
    usedPaginator = !!CTX.usedPaginator;
    usedEvents = !!CTX.usedEvents;
    usedModels = [...CTX.usedModels];
    viewModels = [...CTX.viewModels];
    instantiated = [...CTX.instantiated];
  } catch (e) {
    if (e && e.lw) return { code: null, errors: [e.lw] };
    // An error without a `lw` payload is an internal compiler bug, not an
    // intended refusal. Dressing it up as LW002 would make a regression look
    // like a build rule (that is how the txGate TDZ bug hid); name it as a bug.
    return {
      code: null,
      errors: [
        {
          code: 'LW999',
          message: 'internal compiler error: ' + (e && e.message ? e.message : String(e)),
          line: 0,
          column: 0,
          hint: 'this looks like a compiler bug - please report it with the source that triggered it',
        },
      ],
    };
  } finally {
    CTX = null;
    CLOSURE_DEPTH = 0;
  }
  return { code: lines.join('\n'), errors: [], usedGate, usedPaginator, usedEvents, usedClasses, usedQueue, instantiated, usedModels, viewModels };
}

export default transpile;

export {
  REQUEST_CALL,
  REQUEST_NO_CHAIN,
  REQUEST_ASYNC,
  REQUEST_DENY,
  VALIDATOR_TYPES,
  RESOURCE_REQUEST_TYPES,
  JSON_RESPONSE_TYPES,
  JSON_RESPONSE_METHODS,
  // The allowlists a compiled method call is checked against: each name
  // MUST exist on the kernel object it is compiled to call (a name the
  // kernel lacks compiles green and throws "is not a function" at request
  // time - the silent 500 this repo treats as the worst answer).
  MODEL_INSTANCE_METHODS,
  INSTANCE_DB_METHODS,
  PAGINATOR_METHODS,
  COLLECTION_METHODS,
  VALIDATOR_METHODS,
  FILE_METHODS,
  // The identifier manglers the compiler shares: `vname` (a PHP variable name ->
  // a JS identifier) and `shortName` (a FQCN -> its class name). One reader for
  // transpiler/classes/controller/policy — the copies drifted silently (#697).
  vname,
  shortName,
};