// compiler/runtime/rt-from-context.mjs — Runtime helpers (context → rt)
import { validationExceptionWithMessages, sessionErrorBag, DEFAULT_DONT_FLASH } from '../../kernel/validation.mjs';
import { Validator } from '../../kernel/validator.mjs';
import * as hashMod from '../../kernel/hash.mjs';
import { str as strHelpers, escapeHtml, phpEncodeBytes, phpDecodeBytes, phpByteLength } from '../../kernel/str.mjs';
import { arr as arrHelpers } from '../../kernel/arr.mjs';
import { ownSet } from '../../kernel/own-key.mjs';
import { LengthAwarePaginator } from '../../kernel/paginator.mjs';
import { table as kernelTable } from '../../kernel/db.mjs';
import {
  phpJsonEncode,
  phpJsonEncodeWithFlags,
  tagPhpObject,
  tagPhpObjectDeep,
  JSON_THROW_ON_ERROR,
} from '../../kernel/php-json.mjs';
import { phpJsonDecodeOrdered } from '../../kernel/php-json-ordered.mjs';
import { viewErrorBag } from '../../kernel/view-error-bag.mjs';
import { Mailable } from '../../kernel/mailable.mjs';
import { setModelRuntime, setModelTimezone, setModelLocale, setModelClock, phpDateString, applyRelationQuery } from '../../kernel/model.mjs';
import {
  formatPhpDate,
  translatedFormatPhpDate,
  isoUtcMicro,
  iso8601WithOffset,
  diffForHumansPhp,
  zonePartsIn,
  zoneOffsetSeconds,
  wallClockToUtcMs,
} from '../../kernel/date-format.mjs';
import { FormRequest } from '../../kernel/form-request.mjs';
import { JsonResource, ResourceCollection, resourceResponse, setResourceResolver } from '../../kernel/resources.mjs';
import { setRequestProvider } from '../../kernel/request-scope.mjs';
import { Collection } from '../../kernel/collections.mjs';
import { phpRound, PHP_ROUND_HALF_UP } from '../../kernel/php-math.mjs';
import {
  phpIntCastExact as phpIntCast,
  phpIntvalExact as phpIntval,
} from '../../kernel/php-int.mjs';
// The package primitives (M3): each Laravel facade the compiler binds maps to
// one of these kernel/package modules. They are exposed on rt under the SAME
// name the transpiler emits (`rt.token.*`, `rt.oauth.*`, ...), so a facade call
// the build cannot compile into a primitive still answers at the edge instead
// of leaking "unknown class" to the worker.
import * as pkgToken from '../../kernel/packages/token.mjs';
import * as pkgOauth from '../../kernel/packages/oauth.mjs';
import * as pkgWebhook from '../../kernel/packages/webhook.mjs';
import * as pkgBroadcast from '../../kernel/packages/broadcast.mjs';
import * as pkgNotifyHttp from '../../kernel/packages/notify-http.mjs';

// The Collection marker: the runtime's Collection class is created per rt (a
// view renders with its OWN rt - buildRt() runs again for it), so an
// `instanceof` check cannot see a Collection that came from another rt (the
// controller's). The marker travels with the instance.
// The registry symbol: the kernel's Collection (kernel/collections.mjs) marks
// its instances with the SAME symbol, so a collection built by the controller's
// rt is still recognised inside a view's own rt.
const IS_COLLECTION = Symbol.for('lw.collection');

// Exact PHP int64 values outside the JS safe-integer range travel as BigInt in
// the compiled runtime only (the kernel canon stays Number-returning). These
// helpers keep PHP's int arithmetic/formatting exact for those values.
const LW_INT64_MIN_BIG = -9223372036854775808n;
const LW_INT64_MAX_BIG = 9223372036854775807n;
const LW_SAFE_MAX_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const LW_SAFE_MIN_BIG = -LW_SAFE_MAX_BIG;

function lwNormalizeInt64(big) {
  return big >= LW_SAFE_MIN_BIG && big <= LW_SAFE_MAX_BIG ? Number(big) : big;
}

function lwInt64ArithResult(big) {
  if (big < LW_INT64_MIN_BIG || big > LW_INT64_MAX_BIG) return Number(big);
  return lwNormalizeInt64(big);
}

// ++/-- on an integer operand crosses the safe-integer boundary exactly:
// 9007199254740991++ is 9007199254740992, not a rounded Number.
function lwStepIntOperand(v, delta) {
  if (typeof v === 'bigint') return lwInt64ArithResult(v + BigInt(delta));
  if (typeof v === 'number' && Number.isSafeInteger(v)) {
    return lwNormalizeInt64(BigInt(v) + BigInt(delta));
  }
  return v + delta;
}

function lwIsIntegerOperand(v) {
  return (
    typeof v === 'bigint' ||
    (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v))
  );
}

function lwIntCastBig(v) {
  if (typeof v === 'bigint') {
    return v < LW_INT64_MIN_BIG ? LW_INT64_MIN_BIG : v > LW_INT64_MAX_BIG ? LW_INT64_MAX_BIG : v;
  }
  if (!Number.isFinite(v)) return 0n; // PHP casts INF/NAN to int 0
  const t = Math.trunc(v);
  if (t >= 2 ** 63) return LW_INT64_MAX_BIG;
  if (t <= -(2 ** 63)) return LW_INT64_MIN_BIG;
  return BigInt(t);
}

function lwNumericBinary(op, a, b) {
  const oneBig = typeof a === 'bigint' || typeof b === 'bigint';
  if (oneBig && lwIsIntegerOperand(a) && lwIsIntegerOperand(b)) {
    const ba = typeof a === 'bigint' ? a : BigInt(a);
    const bb = typeof b === 'bigint' ? b : BigInt(b);
    if (op === '+') return lwInt64ArithResult(ba + bb);
    if (op === '-') return lwInt64ArithResult(ba - bb);
    if (op === '*') return lwInt64ArithResult(ba * bb);
    if (op === '%') return lwInt64ArithResult(ba % bb);
    if (op === '/') {
      if (ba % bb === 0n) return lwInt64ArithResult(ba / bb);
      return Number(ba) / Number(bb);
    }
    if (op === '**') {
      if (bb >= 0n && bb <= 64n) return lwInt64ArithResult(ba ** bb);
      return Math.pow(Number(ba), Number(bb));
    }
  }
  // PHP's `%` truncates both operands to int before the remainder even when
  // one of them is a float next to a BigInt.
  if (op === '%' && oneBig) {
    return lwInt64ArithResult(lwIntCastBig(a) % lwIntCastBig(b));
  }
  if (oneBig) {
    const na = Number(a);
    const nb = Number(b);
    if (op === '+') return na + nb;
    if (op === '-') return na - nb;
    if (op === '*') return na * nb;
    if (op === '/') return na / nb;
    return Math.pow(na, nb);
  }
  if (op === '+') return a + b;
  if (op === '-') return a - b;
  if (op === '*') return a * b;
  if (op === '%') return Math.trunc(a) % Math.trunc(b);
  if (op === '/') return a / b;
  return Math.pow(a, b);
}

function lwNumericLooseEq(a, b) {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a === b;
  if (typeof a === 'bigint') {
    return (
      typeof b === 'number' &&
      Number.isFinite(b) &&
      Number.isInteger(b) &&
      BigInt(b) === a
    );
  }
  if (typeof b === 'bigint') return lwNumericLooseEq(b, a);
  return a === b;
}

// env() -> the config key: the build-time config dump is the padanan for env()
// at the edge (there is no .env there). Keep in sync with tools/config-dump.php.
const ENV_CONFIG_KEYS = {
  APP_ENV: 'app.env',
  APP_DEBUG: 'app.debug',
  APP_KEY: 'app.key',
  APP_URL: 'app.url',
};
// Illuminate\Translation\FileLoader merges its language paths with
// `array_replace_recursive` and Translator::get() falls back per KEY, so a
// locale file that redefines only part of `validation.custom` keeps the
// fallback's other keys. The same recursive merge as kernel/http.mjs
// (validationMessagesOf) - the runtime keeps its own copy so the worker bundle
// does not pull the whole HTTP kernel in.
function replaceRecursive(base, override) {
  if (base === null || typeof base !== 'object') return override;
  if (override === null || override === undefined) return base;
  if (typeof override !== 'object') return override;
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [key, value] of Object.entries(override)) {
    const current = out[key];
    out[key] =
      current !== null && typeof current === 'object' && value !== null && typeof value === 'object'
        ? replaceRecursive(current, value)
        : value;
  }
  return out;
}

export function buildRt(context, opts = {}) {
  const strict = !!(opts && opts.strict);
  const ctx = context || {};
  const warnings = [];

  const rt = { __warnings: warnings, __strict: strict, __output: '' };

  // ---- helpers for legacy/enriched compat ----
  const has = (k) => Object.prototype.hasOwnProperty.call(ctx, k) && ctx[k] != null;

  // app
  let appCtx = has('app') ? ctx.app : null;
  if (!appCtx && has('app_version')) {
    appCtx = { version: ctx.app_version, locale: 'en' };
    warnings.push('app: derived from app_version (legacy shape)');
  }
  if (!appCtx) {
    appCtx = { version: '', locale: 'en' };
    warnings.push('app: missing, using empty fallback');
  }

  // files / vfs
  let filesCtx = has('files') ? ctx.files : null;
  if (!filesCtx && has('vfs')) {
    filesCtx = ctx.vfs;
    warnings.push('files: derived from vfs (legacy shape)');
  }
  if (!filesCtx) {
    filesCtx = {};
    warnings.push('files: missing, using empty fallback');
  }

  // vite
  let viteCtx = has('vite') ? ctx.vite : null;
  if (!viteCtx) {
    viteCtx = { fonts: '', invoke: '' };
    warnings.push('vite: missing, fonts/invoke default to empty');
  }

  // auth
  let authCtx = has('auth') ? ctx.auth : null;
  if (!authCtx) {
    authCtx = { check: false };
    warnings.push('auth: missing, check defaults to false');
  }

  // urls
  let urlsCtx = has('urls') ? ctx.urls : null;
  if (!urlsCtx) {
    urlsCtx = {};
    warnings.push('urls: missing, url()/route() will throw when called');
  }

  // route_names
  let routeNames = has('route_names') ? ctx.route_names : null;
  if (!routeNames && Array.isArray(ctx.routes)) {
    routeNames = ctx.routes.map((r) => r && r.name).filter((n) => n != null);
    warnings.push('route_names: derived from routes (legacy shape)');
  }
  // A compiled controller calls buildRt(null, { routeMap }), so there is no
  // route_names in its context even though the map names every route. Fall
  // back to those keys before the empty guard; keep the warning when NEITHER
  // source exists (strict mode must not invent a route list).
  if (!Array.isArray(routeNames) || routeNames.length === 0) {
    const map = opts && opts.routeMap && typeof opts.routeMap === 'object' ? opts.routeMap : null;
    if (map && Object.keys(map).length) {
      routeNames = Object.keys(map);
      warnings.push('route_names: derived from routeMap');
    } else if (!Array.isArray(routeNames)) {
      routeNames = [];
      warnings.push('route_names: missing, using empty');
    }
  }

  // config
  // A compiled controller calls buildRt(null, { ... http: ctx }) - the config
  // lives on the HTTP context the kernel hands down (the flat dotted map).
  let configCtx = has('config') ? ctx.config : null;
  if (!configCtx && opts && opts.http && opts.http.config) configCtx = opts.http.config;
  // The parent runtime hands its config down (a view renders with the app's
  // config — the translations, the pagination view).
  if (opts && opts.config) configCtx = { ...(configCtx || {}), ...opts.config };
  if (!configCtx) configCtx = {};

  // ---- phpNumStr (PHP-style float formatting) ----
  const phpNumStr = (v) => {
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0)) return BigInt(v).toString();
    if (!Number.isFinite(v)) return String(v);
    // PHP's precision=14: scientific notation at 1e14 / 1e-5 and beyond, a
    // mantissa with AT LEAST one decimal digit (`1.0E+14`), and a signed,
    // unpadded exponent (`E-5`, not `E-05`). Below those thresholds the value
    // stays in fixed notation with 14 significant digits and trailing zeros
    // trimmed (1/3 -> '0.33333333333333').
    const [mant, exp] = v.toExponential(13).split('e');
    const power = Number(exp);
    const short = mant.replace(/0+$/, '').replace(/\.$/, '');
    if (power >= 14 || power <= -5) {
      return (short.includes('.') ? short : short + '.0') + 'E' + (power >= 0 ? '+' : '') + power;
    }
    let s = v.toPrecision(14);
    if (s.includes('e')) s = phpNumStr(Number(s));
    return s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  };

  // ---- rt.echo (PHP echo semantics) ----
  rt.echo = (v) => {
    if (v instanceof Promise) {
      throw new Error('unresolved promise rendered — await the query in a single chain (Post::where(...)->get())');
    }
    let s;
    if (v === null || v === undefined) s = '';
    else if (v === true) s = '1';
    else if (v === false) s = '';
    else if (typeof v === 'number') s = phpNumStr(v);
    else if (typeof v === 'bigint') s = v.toString();
    else s = String(v);
    // A view that is capturing a section (@section) sends its output into the
    // section, not into the page.
    if (bladeEnv.capturing()) {
      bladeEnv.capture(s);
      return s;
    }
    rt.__output += s;
    return s;
  };

  // ---- rt.e (htmlspecialchars) ----
  rt.e = (v) => {
    if (v instanceof Promise || Object.prototype.toString.call(v) === '[object Promise]') {
      throw new Error('rt.e(): unresolved promise — await the async call before echoing it');
    }
    let s;
    if (v === null || v === undefined) s = '';
    else if (v === true) s = '1';
    else if (v === false) s = '';
    else if (typeof v === 'number') s = phpNumStr(v);
    else if (typeof v === 'bigint') s = v.toString();
    else if (Array.isArray(v)) s = 'Array';
    else if (typeof v === 'object') {
      // `e($v)` is `htmlspecialchars((string) $v)`: a Collection stringifies
      // through its own __toString() first (a probe: `e(collect(['<b>']))` is
      // `[&quot;&lt;b&gt;&quot;]` - the cast escapes once, e() again).
      s = typeof v.toString === 'function' && typeof v.toJson === 'function' && typeof v.all === 'function'
        ? v.toString()
        : 'Object';
    } else s = String(v);
    // The escape chain is the shared `e()` rule (kernel/str.mjs); the coercion
    // above is PHP's `(string)` cast, which the helper deliberately does not do.
    return escapeHtml(s);
  };

  // ---- rt.str_replace ----
  rt.str_replace = (a, b, s) => {
    const needle = String(a);
    const subject = String(s);
    if (needle === '') return subject;
    return subject.split(needle).join(String(b));
  };

  // ---- rt.add (PHP arithmetic +) ----
  // PHP 8's arithmetic: a numeric string is a number; a string with a leading
  // numeric part is that part (PHP raises a warning); a non-numeric string (or
  // an array) in an arithmetic operation is a TypeError; a division by zero is
  // a DivisionByZeroError; the modulo truncates its operands to int. The
  // compiled side must not answer something else (a silent wrong answer).
  const parseNumericOperand = (text) => {
    const s = String(text).trim();
    if (/^[+-]?\d+$/.test(s)) {
      const big = BigInt(s);
      if (big >= LW_INT64_MIN_BIG && big <= LW_INT64_MAX_BIG) return lwNormalizeInt64(big);
    }
    return Number(s);
  };
  const phpNum = (v) => {
    if (v === null || v === undefined) return 0;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number') return v;
    if (typeof v === 'bigint') return v;
    if (typeof v === 'string') {
      if (isNumericStr(v)) return parseNumericOperand(v);
      const lead = /^\s*[+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?/.exec(v);
      return lead ? parseNumericOperand(lead[0]) : NaN;
    }
    return NaN;
  };
  // A PHP array: a list or a plain object (the compiled side represents an
  // array as an object literal; a model instance is not one). A value that
  // carries the stdClass marker ((object) cast, json_decode assoc=false) is a
  // PHP OBJECT, never an array.
  const isPhpArray = (v) => {
    if (Array.isArray(v)) return true;
    if (v === null || typeof v !== 'object') return false;
    if (v.__lwObject === true) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  };
  const isPlainObj = (v) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  };
  const isPhpObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !isPhpArray(v);
  const phpTypeName = (v) => {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean') return 'bool';
    if (typeof v === 'bigint') return 'int';
    if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
    if (typeof v === 'string') return 'string';
    if (isPhpArray(v)) return 'array';
    return 'object';
  };
  const arithOperands = (op, a, b) => {
    const na = phpNum(a);
    const nb = phpNum(b);
    if ((typeof na === 'number' && Number.isNaN(na)) || (typeof nb === 'number' && Number.isNaN(nb))) {
      throw new TypeError(
        'Unsupported operand types: ' + phpTypeName(a) + ' ' + op + ' ' + phpTypeName(b)
      );
    }
    return [na, nb];
  };
  rt.add = (a, b) => {
    // PHP 8: array + array is the union (the left keys win); every other
    // combination follows the arithmetic rules. A PHP array is a plain object
    // (the compiled side) or a list.
    if (isPhpArray(a) && isPhpArray(b)) {
      // The PHP key ORDER has to survive: `Object.keys` enumerates an
      // integer-like key first and the result needs the `__lwOrder` marker, or
      // `json_encode`/`foreach` answer a different order than PHP for a union
      // that mixes int and string keys.
      const out = {};
      const order = [];
      for (const k of rt.phpKeys(a)) {
        if (Object.prototype.hasOwnProperty.call(out, k)) continue;
        out[k] = a[k];
        order.push(k);
      }
      for (const k of rt.phpKeys(b)) {
        if (Object.prototype.hasOwnProperty.call(out, k)) continue;
        out[k] = b[k];
        order.push(k);
      }
      Object.defineProperty(out, '__lwOrder', { value: order, enumerable: false });
      return out;
    }
    const p = arithOperands('+', a, b);
    return lwNumericBinary('+', p[0], p[1]);
  };

  // ---- rt.concat (PHP string cast + concat) ----
  // The edge has TWO Carbon representations and PHP treats them as one kind
  // (DateTimeInterface): the kernel's date value (a model's `created_at`,
  // marked `__lwDateValue`, whose text is the app-timezone wall clock) and the
  // runtime's stub (`now()`/`today()`, carrying the `Date` in `_d`). Both
  // answer `format()`, `(string)` (the wall clock) and `getTimestamp()`.
  const isCarbonLike = (v) => !!v && typeof v === 'object' && (v.__lwDateValue === true || v._d instanceof Date);
  const carbonTs = (v) => (v.__lwDateValue === true ? v.getTimestamp() : Math.floor(v._d.getTime() / 1000));
  const phpToStr = (v) => {
    if (v === null || v === undefined) return '';
    if (v === true) return '1';
    if (v === false) return '';
    if (typeof v === 'number') return phpNumStr(v);
    if (typeof v === 'bigint') return v.toString();
    if (Array.isArray(v)) return 'Array';
    if (typeof v === 'object') {
      // A date attribute READ is a Carbon value (and `now()`/`today()` answer
      // the runtime's stub): PHP's `(string) $carbon` is
      // `format($dateFormat)` - 'Y-m-d H:i:s' in the app timezone.
      if (isCarbonLike(v)) return v.toString();
      // `(string)$collection` goes through Collection::__toString() = its
      // toJson() (escaped only when escapeWhenCastingToString() asked for it) -
      // a probe: `'x' . collect([1, 2])` answers `x[1,2]`.
      if (typeof v.toString === 'function' && typeof v.toJson === 'function' && typeof v.all === 'function') {
        return v.toString();
      }
      // A plain object is a PHP ARRAY: `'x' . ['a'=>1]` is `xArray` (PHP warns
      // "Array to string conversion"). phpToStr stays TOTAL for a stdClass
      // ('Object') - the explicit conversion sites (concat/strval/sprintf %s)
      // raise PHP's Error, while array_unique() compares objects without
      // raising (probed: array_unique([(object)[]]) answers the object).
      if (isPlainObj(v)) return 'Array';
      return 'Object';
    }
    return String(v);
  };
  // PHP's `(string)` of a stdClass raises
  // Error("Object of class stdClass could not be converted to string") - the
  // explicit conversion sites use this, phpToStr itself stays total.
  const phpStrCast = (v) => {
    if (v !== null && typeof v === 'object' && v.__lwObject === true) {
      const err = new Error('Object of class stdClass could not be converted to string');
      err.name = 'Error';
      err.phpClass = 'Error';
      throw err;
    }
    return phpToStr(v);
  };
  rt.concat = (a, b) => phpStrCast(a) + phpStrCast(b);

  // ---- rt.config ----
  rt.config = (k, d) => {
    if (Object.prototype.hasOwnProperty.call(configCtx, k)) return configCtx[k];
    if (arguments.length >= 2) return d;
    throw new Error('config: missing key ' + JSON.stringify(k) + ' with no default');
  };

  // ---- rt.app ----
  rt.app = (name) => {
    if (name === undefined) {
      return {
        version: () => appCtx.version,
        getLocale: () => appCtx.locale,
      };
    }
    const key = String(name);
    if (key.indexOf('Illuminate\\Foundation\\Vite') !== -1 || key.indexOf('Illuminate/Foundation/Vite') !== -1) {
      const invoke = absolutizeViteUrls(viteCtx.invoke);
      const fonts = absolutizeViteUrls(viteCtx.fonts);
      const shim = (entries) => invoke;
      shim.fonts = () => fonts;
      return shim;
    }
    throw new Error('app: unsupported service ' + JSON.stringify(name));
  };

  // ---- rt.public_path ----
  rt.public_path = (p) => p;

  // ---- rt.file_exists ----
  rt.file_exists = (p) => {
    const key = String(p);
    if (Object.prototype.hasOwnProperty.call(filesCtx, key)) return !!filesCtx[key];
    throw new Error('file_exists: unknown path ' + JSON.stringify(key));
  };

  // ---- rt.Route ----
  rt.Route = { has: (n) => routeNames.indexOf(n) !== -1 };

  // ---- rt.session / rt.request / rt.auth (compiled HTTP context) ----
  // `opts.http` is the request context handed down by the HTTP kernel
  // (`{ request, session, auth, user, route, routeParams }`). When it is
  // present these helpers read the live session/guard; when it is absent
  // (static snapshot or build-time evaluation) they fall back to the captured
  // context and the session/request helpers fail loud rather than invent state.
  const liveSession = (opts && opts.http && opts.http.session) ? opts.http.session : null;
  const liveRequest = (opts && opts.http && opts.http.request) ? opts.http.request : null;
  // The whole live context, forwarded to a compiled VIEW's own runtime: a view
  // that calls session()/old()/@csrf resolves the same live session as its
  // controller (see rt.view below).
  const liveHttp = (opts && opts.http) ? opts.http : null;
  // The D1 binding, captured WITHOUT throwing: `rt.db()` raises when it is
  // missing, and the FormRequest lifecycle must not raise for a request whose
  // rules never touch the database. `unique`/`exists` check it themselves
  // (kernel/validator.mjs).
  const liveDb = (opts && opts.db) || null;
  const liveAuth = (opts && opts.http && opts.http.auth) ? opts.http.auth : null;
  const liveCache = (opts && opts.http && opts.http.cache) ? opts.http.cache : null;
  // The request clock (integer seconds) — the model timestamps follow it.
  const requestClock =
    opts && opts.http && typeof opts.http.clock === 'function' ? opts.http.clock : null;
  // Fractional/ms wall clock for Carbon's microsecond output. The oracle
  // freezes an integer-second clock; live requests carry sub-millisecond
  // precision so now()->toJSON() is not a hard-coded .000000.
  const requestClockMs =
    opts && opts.http && typeof opts.http.clockMs === 'function' ? opts.http.clockMs : null;
  const clockNow = () => {
    let totalMs;
    if (requestClockMs) totalMs = Number(requestClockMs());
    else if (requestClock) totalMs = Number(requestClock()) * 1000;
    else totalMs = Date.now();
    if (!Number.isFinite(totalMs)) totalMs = Date.now();
    const ms = Math.floor(totalMs);
    let micro = Math.round((totalMs - ms) * 1000) + ((((ms % 1000) + 1000) % 1000) * 1000);
    micro = ((micro % 1000000) + 1000000) % 1000000;
    return { ms, micro };
  };
  const clockDate = () => new Date(clockNow().ms);
  // The service adapters the worker hands down (storage/mail/queue).
  const liveStorage = (opts && opts.http && opts.http.storage) ? opts.http.storage : null;
  // The log sink the platform hands down (the worker: the Workers console).
  const liveLog =
    (opts && opts.http && typeof opts.http.log === 'function') ? opts.http.log : null;
  const liveMail = (opts && opts.http && opts.http.mail) ? opts.http.mail : null;
  const liveQueue = (opts && opts.http && opts.http.queue) ? opts.http.queue : null;

  // ---- the service adapters: the framework services a class can inject ----
  // The edge hands the live service over (the worker: the platform log, the
  // mailer, the queue). The shape is Laravel's, so the compiled class calls
  // it the way the app does.
  const logAdapter = () => {
    if (!liveLog) return null;
    const write = (level) => (message, context) => liveLog(level, message, context);
    return {
      log: (level, message, context) => liveLog(level, message, context),
      debug: write('debug'),
      info: write('info'),
      notice: write('notice'),
      warning: write('warning'),
      warn: write('warning'),
      error: write('error'),
      critical: write('critical'),
      alert: write('alert'),
      emergency: write('emergency'),
    };
  };
  // The queue: Laravel's Queue facade. The edge has no consumer for the
  // binding (the worker exports no queue handler), and the binding carries a
  // JSON body, not a PHP job — so a queued job would never run. It fails loud
  // instead of vanishing.
  const queueAdapter = () => {
    if (!liveQueue) return null;
    const fail = (method) => {
      throw new Error(
        'Queue::' + method + '(): the job would never run at the edge — the worker has no queue handler, so ' +
          'nothing consumes the queue binding, and the binding carries a JSON body, not a PHP job. The paths that ' +
          'work: a Cloudflare Queues binding with a consumer you write (a limited version is on the Workers free plan; the paid plan charges per operation), or a D1 table the cron trigger reads.'
      );
    };
    return {
      push: () => fail('push'),
      pushOn: () => fail('pushOn'),
      later: () => fail('later'),
      bulk: () => fail('bulk'),
    };
  };
  // The service an injected dependency asks for.
  const liveAdapter = (kind) => {
    if (kind === 'mail') return liveMail || null;
    if (kind === 'log') return logAdapter();
    if (kind === 'queue') return queueAdapter();
    return null;
  };

  const noHttp = (fn) => {
    throw new Error(fn + '(): no HTTP context (static snapshot / build-time evaluation)');
  };
  rt.request = () => (liveRequest || noHttp('request'));
  rt.session = () => (liveSession || noHttp('session'));
  // Global fallback for resources constructed outside a runtime (kernel unit
  // tests). Compiled resources capture a per-runtime resolver instead, so an
  // awaited controller cannot inherit a later buildRt()'s request. Without an
  // HTTP context the fallback still fails loud, exactly like the container.
  setRequestProvider(() => (liveRequest || noHttp('request')));
  // The app's validation messages (the app's own lang file wins over the
  // framework's copy, exactly like Laravel's translator - the same helper the
  // request's validate() uses, kernel/http.mjs:validationMessagesOf). The
  // fallback locale is the app's own `app.fallback_locale` ('en' by default),
  // not a hardcoded en, and the two tables merge RECURSIVELY so a locale that
  // overrides one nested message keeps the fallback's siblings.
  const defaultValidationMessages = () => {
    const locale = String(configCtx['app.locale'] || 'en');
    const fallback = String(configCtx['app.fallback_locale'] || 'en');
    const base = translations[fallback] && translations[fallback].validation;
    const local = translations[locale] && translations[locale].validation;
    if (!base && !local) return null;
    return replaceRecursive(base || {}, local || {});
  };
  // The FormRequest lifecycle (Illuminate/Validation/ValidatesWhenResolvedTrait
  // ::validateResolved + Illuminate/Foundation/Http/FormRequest
  // ::getValidatorInstance). The order is Laravel's:
  //   1. prepareForValidation()  - the input it prepares is validated
  //   2. authorize()              - false raises the 403
  //      (failedAuthorization -> UnauthorizedException)
  //   3. the validator over validationData() with the app's rules
  //   4. withValidator($validator) - the app registers on the validator
  //   5. after()                 - the callback it RETURNS is registered
  //   6. the rules run; a failure raises the 422 (failedValidation)
  //   7. passedValidation()      - the work after the rules passed
  //
  // The hooks are the COMPILED class's own methods (the class compiler emits
  // them), so the lifecycle calls them on the instance. The validator is the
  // kernel's (the edge has one factory).
  rt.formRequest = async (fqcn, opts = {}) => {
    const hooks = Array.isArray(opts.hooks) ? opts.hooks : [];
    // The class is instantiated only when a hook runs: a rule-only FormRequest
    // (authorize() true, no prepare/with/after/passed) needs nothing but
    // `all()`, and Laravel's compiled rules arrived inline in `opts`. The
    // demand for a dumped class used to make `$request->validated()` impossible
    // for a FormRequest the build had already dumped as {rules, messages}.
    const instance = hooks.length
      ? rt.newClass(fqcn, [])
      : {
          // The FormRequest surface the lifecycle itself calls. This stub is
          // taken only when the dump listed NO hook (a rule-only FormRequest):
          // every hook the dump reports travels in `opts.hooks`, and a listed
          // hook forces the compiled class above — so there is no hook left
          // for this stub to answer.
          all: () => (liveRequest && typeof liveRequest.all === 'function' ? liveRequest.all() : {}),
          setValidator(v) {
            this._validator = v;
            return this;
          },
          getValidator() {
            return this._validator;
          },
          failedValidation() {
            throw rt.validationExceptionWithMessages(this._validator.errors(), {});
          },
        };
    if (hooks.includes('prepareForValidation')) {
      await instance.prepareForValidation(rt);
    }
    if (hooks.includes('authorize')) {
      const allowed = await instance.authorize(rt);
      if (!allowed) {
        // Illuminate\Validation\ValidatesWhenResolvedTrait::failedAuthorization
        // throws the UnauthorizedException, and Laravel's Handler turns it into
        // the 403 (AccessDeniedHttpException - "This action is unauthorized.").
        // The error carries the status, so the compiled handler renders it
        // (an expectsJson request gets Laravel's pretty JSON body).
        throw rt.statusErr(403, 'This action is unauthorized.');
      }
    }
    // The data the rules see: the app's validationData() hook, or the whole
    // request (Laravel's default - FormRequest.php:197).
    const data = hooks.includes('validationData')
      ? await instance.validationData(rt)
      : instance.all();
    // The connection is OPTIONAL: only `unique`/`exists` read it, and the
    // validator raises its own precise error for them when it is missing
    // (kernel/validator.mjs - "validation rule unique needs opts.db"). Calling
    // rt.db() here threw for EVERY FormRequest, so a route whose rules are all
    // `required`/`string`/`max` answered 500 on a worker without a D1 binding
    // where Laravel answers 200.
    const validator = new Validator(data, opts.rules || {}, opts.messages || {}, {
      db: liveDb,
      attributes: opts.attributes || {},
      defaultMessages: defaultValidationMessages(),
    });
    if (hooks.includes('withValidator')) {
      await instance.withValidator(rt, validator);
    }
    if (hooks.includes('after')) {
      // Laravel registers the hook's RETURN VALUE on the validator
      // (FormRequest.php:114): `$validator->after($this->after(...))`, and it
      // calls the hook through the container with `['validator' => $validator]`
      // (FormRequest.php:112-115) - so `after(Validator $v)` receives it.
      // Without the argument the compiled hook's `$v` was undefined and the
      // request died with a TypeError where Laravel answers 422.
      const callback = await instance.after(rt, validator);
      if (callback) validator.after(callback);
    }
    instance.setValidator(validator);
    // The rules run (and the after callbacks - the validator runs them at the
    // end of the pass, Validator.php:509-511).
    const ok = await validator.passes();
    if (!ok) {
      instance.failedValidation(validator);
    }
    if (hooks.includes('passedValidation')) {
      await instance.passedValidation(rt);
    }
    return validator.validated();
  };
  // Illuminate\Support\Str - the string helpers (PHP-exact, kernel/str.mjs).
  // (`rt.str` is the PHP (string) cast, so the facade goes to rt.Str.)
  rt.Str = strHelpers;
  // Arr::except() is what Blade's own view-data filter compiles to on Laravel
  // 11.0–11.42, so every view of an app on those versions needs rt.Arr.
  rt.Arr = arrHelpers;
  // back(): UrlGenerator::previous() prefers the request Referer, then the
  // session's url.previous, then the fallback (Laravel's default is '/').
  rt.back = (fallback = '/') => {
    const previous =
      liveSession && typeof liveSession.previousUrl === 'function' ? liveSession.previousUrl() : null;
    const referer =
      liveRequest && typeof liveRequest.header === 'function' ? liveRequest.header('referer') : null;
    return rt.redirect(referer || previous || fallback || '/');
  };
  // data_get(): the dot/array access (the `*` wildcard is not ported).
  rt.dataGet = (target, key, def = null) => {
    if (key === null || key === undefined) return target;
    const parts = String(key).split('.');
    let cur = target;
    for (const part of parts) {
      if (cur === null || cur === undefined) return def;
      if (Array.isArray(cur)) {
        const idx = Number(part);
        if (!Number.isInteger(idx)) return def;
        cur = cur[idx];
        continue;
      }
      if (typeof cur !== 'object') return def;
      if (!Object.prototype.hasOwnProperty.call(cur, part)) return def;
      cur = cur[part];
    }
    return cur === undefined ? def : cur;
  };
  // tap(): the value through a closure (Laravel returns the value).
  rt.tap = (value, callback) => {
    if (typeof callback === 'function') callback(value);
    return value;
  };
  // report(): the platform log (it does not answer the exception).
  rt.report = (error) => {
    const message = error && error.message ? String(error.message) : String(error);
    if (liveLog) liveLog('error', message);
    return null;
  };
  // env(): the build-time config dump is the padanan (there is no .env at the edge).
  rt.env = (key, def = null) => {
    const name = String(key);
    // A Worker BINDING is the edge's environment (SEAL_KEY, NEARFIND_AUTH_*):
    // a port reads it, and compiled code that needs a deployment secret reads
    // the same value here. A .env-only key still has no counterpart (there is
    // no .env at the edge), which the config mapping answers below.
    const bindings = liveHttp && liveHttp.env ? liveHttp.env : null;
    if (bindings && Object.prototype.hasOwnProperty.call(bindings, name)) {
      const value = bindings[name];
      return value === undefined || value === null ? def : value;
    }
    const cfgKey = ENV_CONFIG_KEYS[name];
    if (!cfgKey) {
      throw new Error(
        'env(' + key + ') is neither a Worker binding nor a compiled config key - use config() for an app ' +
          'value, or declare the binding in the Worker (wrangler.jsonc vars / .dev.vars)'
      );
    }
    const value = rt.config(cfgKey);
    return value === undefined || value === null ? def : value;
  };
  // ---- rt.__ : the translation helper (Illuminate\Translation) ----
  // The strings are dumped at build time (the app's lang/ files + the
  // framework's fallback). Laravel returns the key itself when a string is
  // missing.
  const translations = configCtx.translations && typeof configCtx.translations === 'object'
    ? configCtx.translations
    : {};
  const translateLine = (key, locale) => {
    const locales = [locale];
    // config('app.fallback_locale'): Laravel's stock value is 'en', and a
    // config dumped before the key existed must still fall back there (the
    // fallback is what answers a key the locale file does not carry).
    const fallback = configCtx['app.fallback_locale'] || 'en';
    if (fallback && locales.indexOf(fallback) === -1) locales.push(fallback);
    for (const loc of locales) {
      const groups = translations[loc];
      if (!groups) continue;
      const dot = String(key).indexOf('.');
      const group = dot === -1 ? '*' : String(key).slice(0, dot);
      const item = dot === -1 ? String(key) : String(key).slice(dot + 1);
      const groupStrings = group === '*' ? groups : groups[group];
      if (!groupStrings) continue;
      const line = rt.dataGet(groupStrings, item, null);
      if (line !== null && line !== undefined) return String(line);
    }
    return null;
  };
  // Illuminate\Translation\Translator::makeReplacements(): `:key`, `:KEY`,
  // `:Key` (the longest keys first).
  const makeReplacements = (line, replace) => {
    if (!replace || typeof replace !== 'object') return line;
    const keys = Object.keys(replace).sort((a, b) => b.length - a.length);
    let out = line;
    for (const key of keys) {
      const value = replace[key] === null || replace[key] === undefined ? '' : String(replace[key]);
      const upper = key.toUpperCase();
      const ucfirst = upper.charAt(0) + key.slice(1);
      out = out
        .split(':' + key).join(value)
        .split(':' + upper).join(value.toUpperCase())
        .split(':' + ucfirst).join(value.charAt(0).toUpperCase() + value.slice(1));
    }
    return out;
  };
  rt.__ = (key, replace) => {
    const locale = configCtx['app.locale'] || 'en';
    const line = translateLine(String(key), locale);
    // Laravel applies the replacements to the key too, when the line is
    // missing (`makeReplacements($line ?: $key, $replace)`).
    return makeReplacements(line === null ? String(key) : line, replace);
  };
  rt.cache = () => {
    if (liveCache) return liveCache;
    if (opts && opts.http) throw new Error('cache(): no cache store configured (cache.driver !== "database" or no D1 binding)');
    return noHttp('cache');
  };
  // Storage:: — the object store (the padanan for the app's local disk): R2
  // when the app binds it, else the D1 blob store. Without either this fails
  // loud: a silent in-memory store would lose the writes at the end of the
  // isolate.
  rt.storage = () => {
    if (liveStorage) return liveStorage;
    if (opts && opts.http) throw new Error('storage(): no object store — bind R2 (env.R2) or D1 (env.DB); Storage:: needs object storage at the edge');
    return noHttp('storage');
  };
  // `new SomeException('msg')` - the PHP built-in exceptions. The compiled
  // side throws an error with the same class name and message; the handler
  // answers the same status (500) as Laravel.
  rt.newError = (className, message, code) => {
    const e = new Error(message === undefined || message === null ? '' : String(message));
    e.name = String(className);
    e.phpClass = String(className);
    if (code !== undefined && code !== null) e.code = Number(code);
    return e;
  };
  // throw_if()/throw_unless(): they throw the given error when the condition
  // says so, and answer null otherwise (like Laravel).
  rt.throwIf = (condition, error) => {
    if (condition) throw error;
    return null;
  };
  rt.throwUnless = (condition, error) => {
    if (!condition) throw error;
    return null;
  };
  // Log:: — the padanan is the platform log (the Workers console); the sink
  // comes from the HTTP context.
  rt.log = (level, message, context) => {
    if (liveLog) return liveLog(level, message, context);
    return null;
  };
  // Mail:: — the mailer (log/noop/resend).
  rt.mail = () => {
    if (liveMail) return liveMail;
    if (opts && opts.http) throw new Error('mail(): no mailer configured');
    return noHttp('mail');
  };
  // Queue:: — the queue facade (it fails loud: nothing consumes the binding).
  rt.queue = () => {
    const adapter = queueAdapter();
    if (adapter) return adapter;
    if (opts && opts.http) throw new Error('queue(): no queue binding configured');
    return noHttp('queue');
  };
  // Laravel's old($key, $default) -> session()->getOldInput($key, $default).
  rt.old = (key, def = null) => (liveSession ? liveSession.getOldInput(key, def) : noHttp('old'));
  rt.csrf_token = () => rt.session().token();
  // Illuminate\Foundation\helpers.php csrf_field(): no escaping (the token is
  // Str::random(40), alphanumeric) — kept byte-exact.
  rt.csrf_field = () =>
    '<input type="hidden" name="_token" value="' + String(rt.session().token()) + '" autocomplete="off">';
  // Illuminate\Foundation\helpers.php method_field(): the method is concatenated
  // without escaping in Laravel, so `@method('PUT')` stays byte-exact.
  rt.method_field = (method) =>
    '<input type="hidden" name="_method" value="' + String(method) + '">';

  // Illuminate\Validation\ValidationException::withMessages([...]) — the compiled
  // kernel catches the same class instance (kernel/validation.mjs) and renders the
  // 302-back / 422 response, so `throw` works exactly like the PHP throw.
  rt.validationExceptionWithMessages = (messages, o) => validationExceptionWithMessages(messages, o);

  rt.auth = (name) => {
    if (liveAuth) {
      return {
        check: (n) => liveAuth.check(n ?? name),
        guest: (n) => liveAuth.guest(n ?? name),
        user: (n) => liveAuth.user(n ?? name),
        id: (n) => liveAuth.id(n ?? name),
        guard: (n) => liveAuth.guard(n ?? name),
        attempt: (c, r, n) => liveAuth.guard(n ?? name).attempt(c, r),
        once: (c, n) => liveAuth.guard(n ?? name).once(c),
        login: (u, r, n) => liveAuth.guard(n ?? name).login(u, r),
        logout: (n) => liveAuth.guard(n ?? name).logout(),
      };
    }
    const unsupported = (m) => () => {
      throw new Error(
        'auth()->' + m + '() needs the request context (compiled controller) — not available during static/build-time evaluation'
      );
    };
    return {
      check: () => !!authCtx.check,
      guest: () => !authCtx.check,
      user: unsupported('user'),
      id: unsupported('id'),
      attempt: unsupported('attempt'),
      once: unsupported('once'),
      login: unsupported('login'),
      logout: unsupported('logout'),
      guard: () => ({ check: () => !!authCtx.check, user: unsupported('guard()->user') }),
    };
  };

  // ---- rt.newClass / rt.event: the compiled classes (the event listeners) ----
  // The classes are compiled at build time (dist/src/classes.generated.mjs):
  // the constructor (the promoted properties) and the public methods. Laravel
  // dispatches an event synchronously, so the edge calls the listeners in the
  // registration order. Laravel's Dispatcher::dispatch(): every listener runs, only
  // an answer of false stops the chain, and the dispatch answers the array of the
  // responses.
  const classesMap = (opts && opts.classes && typeof opts.classes === 'object') ? opts.classes : {};
  const eventListenersMap =
    (opts && opts.eventListeners && typeof opts.eventListeners === 'object') ? opts.eventListeners : {};
  // The dependencies of a constructor: the framework service the edge adapts
  // (the mailer, the logger, the queue) or the app service the edge builds
  // (the compiled class).
  // The classes whose dependencies are being resolved right now: a service A
  // that needs B that needs A would recurse forever (a stack overflow with no
  // cause), so the cycle is named (Laravel: 'Circular dependency detected').
  const resolving = new Set();
  const resolveDeps = (deps, fqcn) => {
    const out = {};
    for (const d of deps || []) {
      if (d.kind === 'adapter') {
        const live = liveAdapter(d.adapter);
        if (!live) {
          throw new Error(
            'newClass: the service ' + d.type + ' is not available at the edge — the request context has no ' +
              d.adapter + ' (the worker hands it down)'
          );
        }
        out[d.param] = live;
        continue;
      }
      out[d.param] = rt.newClass(d.type, []);
    }
    return out;
  };
  // The resource classes a compiled collection can `collects` by convention
  // (`PostCollection` -> `PostResource`): CollectsResources::collects()
  // resolves the name through the compiled registry, so the runtime hands
  // the resource layer the same constructor `newClass` builds.
  const resourceResolverForRuntime = (name) => {
    const wanted = String(name).replace(/^\\+/, '');
    let key = classesMap[wanted] ? wanted : null;
    if (!key) {
      // A stem (`Post`) or a short name: the compiled registry keys are FQCNs,
      // so the FIRST class whose short name matches answers - ambiguous short
      // names were already refused when the build emitted the registry.
      const short = wanted.split('\\').pop();
      for (const fqcn of Object.keys(classesMap)) {
        if (fqcn.split('\\').pop() === short) {
          key = fqcn;
          break;
        }
      }
    }
    if (!key) return undefined;
    return (item) => rt.newClass(key, [item]);
  };
  // The module resolver stays for resources built outside a runtime; the
  // per-collection stamp carries this runtime's function to lazy items.
  setResourceResolver(resourceResolverForRuntime);

  rt.newClass = (fqcn, args) => {
    const entry = classesMap[String(fqcn)];
    if (!entry) {
      throw new Error('newClass: the class ' + fqcn + ' is not compiled — the build did not dump it');
    }
    if (resolving.has(String(fqcn))) {
      throw new Error(
        'newClass: circular dependency detected [' + [...resolving, String(fqcn)].join(' -> ') + ']'
      );
    }
    // The dependencies of the constructor: the framework service the edge
    // adapts (the mailer, the logger, the queue) or the app service the edge
    // builds (the compiled class).
    resolving.add(String(fqcn));
    let deps;
    try {
      deps = resolveDeps(entry.deps || [], fqcn);
    } finally {
      resolving.delete(String(fqcn));
    }
    // A mailable extends Laravel's Mailable: the compiled class gets the
    // kernel's base (the fluent surface + the payload).
    const built = entry.ctor(Array.isArray(args) ? args : [], deps, rt);
    // A resource must keep the request of the runtime that built it. A module
    // global would let a later buildRt() overwrite it between creation and
    // jsonSerialize() on an awaited controller path.
    const requestResolver = () => (liveRequest || noHttp('request'));
    const obj =
      entry.base === 'mailable'
        ? Object.assign(new Mailable(), built)
        : entry.base === 'formRequest'
          ? Object.assign(new FormRequest(rt.request()), built)
          : entry.base === 'resource'
            ? // `Illuminate\Http\Resources\Json\JsonResource::__construct($resource)`
              // is INHERITED by the app's resource (a resource declares only
              // toArray()), so the wrapped value is the first constructor
              // argument - the compiled class has no constructor of its own.
              Object.assign(new JsonResource(Array.isArray(args) ? args[0] : undefined, requestResolver), built)
            : entry.base === 'resourceCollection'
              ? // `Illuminate\Http\Resources\Json\ResourceCollection::__construct($resource)`
                // - the app's `PostCollection extends ResourceCollection {}` IS a
                // collection: the items are mapped through `$collects` (the
                // class-name convention when the app declares none), so wrapping
                // it in a plain JsonResource would answer the raw models where
                // Laravel answers the resources.
                Object.assign(new ResourceCollection(Array.isArray(args) ? args[0] : undefined, undefined, requestResolver, resourceResolverForRuntime), built)
              : built;
    // The runtime: a mailable renders its view through it (`__lwMail`).
    Object.defineProperty(obj, '__rt', { value: rt, enumerable: false, configurable: true });
    // The class of the instance (the dispatch needs it) — not enumerable, so a
    // JSON answer does not show it.
    Object.defineProperty(obj, '__lwClass', { value: String(fqcn), enumerable: false });
    for (const [name, fn] of Object.entries(entry.methods || {})) {
      // A RESOURCE's methods are called by the base (JsonResource::resolve ->
      // toArray($request)), so the runtime binds `rt` itself: the compiled
      // signature is `(rt, ...args)` and the caller only supplies the args.
      // A resource's `with($request)` is a METHOD in Laravel while the base
      // carries the `with` ARRAY (the extra top-level keys); JS cannot keep the
      // two apart under one name, so the compiled method lands on `withData` -
      // the name the payload already reads (`resource.withData()`).
      const isResourceBase = entry.base === 'resource' || entry.base === 'resourceCollection';
      const key = isResourceBase && name === 'with' ? 'withData' : name;
      obj[key] = isResourceBase ? (...a) => fn.call(obj, rt, ...a) : fn.bind(obj);
    }
    return obj;
  };
  rt.event = {
    dispatch: async (event) => {
      const fqcn = event && event.__lwClass;
      if (!fqcn) {
        throw new Error('event.dispatch: the event is not an instance of a compiled event class');
      }
      const listeners = eventListenersMap[fqcn] || [];
      // Laravel's Dispatcher::dispatch(): every listener runs, a listener that answers
      // false stops the chain (and its answer is discarded), and the return value is
      // the ARRAY of the responses (not the first answer). Only dispatchUntil() (the
      // halt flag) stops at the first non-null answer.
      const responses = [];
      for (const listenerFqcn of listeners) {
        const entry = classesMap[listenerFqcn];
        if (!entry) {
          throw new Error('event.dispatch: the listener ' + listenerFqcn + ' is not compiled');
        }
        const handle = entry.methods && entry.methods.handle;
        if (!handle) {
          throw new Error('event.dispatch: the listener ' + listenerFqcn + ' has no handle() method');
        }
        const listener = rt.newClass(listenerFqcn, []);
        const answer = await handle.call(listener, rt, event);
        if (answer === false) break;
        responses.push(answer === undefined ? null : answer);
      }
      return responses;
    },
  };

  // ---- rt.gate: the compiled policy check (Illuminate\Auth\Access\Gate) ----
  // The policies are compiled at build time (dist/src/policies.generated.mjs):
  // the abilities, the guest rules and the policy `before()` hook. The guest
  // rules are Laravel's own: a guest the policy does not allow is denied — the
  // method is not called at all (Gate::canBeCalledWithUser).
  const policiesMap = (opts && opts.policies && typeof opts.policies === 'object') ? opts.policies : {};
  rt.gate = async (ability, subject, modelFqcn, deny) => {
    const key = String(modelFqcn);
    const entry = policiesMap[key];
    if (!entry) {
      throw new Error('gate: no compiled policy for ' + key + ' — the build did not dump it');
    }
    const user = (await rt.auth().user()) ?? null;
    const m = (entry.methods || {})[String(ability)];
    let result;
    if (!m) {
      // Laravel skips the whole policy callback when the ability method is not
      // callable — the check is denied and the policy's before() does not run.
      result = false;
    } else {
      if (entry.before && (user !== null || entry.before.guest)) {
        // Laravel hands before() the raw arguments: the ability and the
        // subject (a class-level check passes the class name).
        const beforeArgs =
          subject === null || subject === undefined ? [ability, key] : [ability, subject];
        const r = await entry.before.fn(rt, user, ...beforeArgs);
        if (r !== null && r !== undefined) result = r;
      }
      if (result === undefined) {
        if (user === null && !m.guest) {
          result = false; // a guest the policy does not allow: denied
        } else {
          result = await m.fn(rt, user, ...(subject === null || subject === undefined ? [] : [subject]));
        }
      }
    }
    const allowed = rt.truthy(result);
    return deny ? !allowed : allowed;
  };

  // ---- the queue: `Job::dispatch()` writes a D1 row ----
  //
  // Laravel's `database` queue driver writes a row into `jobs` and a worker
  // consumes it later; `sync` runs the job inline. The edge has no long-lived
  // worker, so the row goes into `lw_jobs` and the CRON TRIGGER drains it
  // (`scheduled()` in src/worker.mjs) - the job runs AFTER the response, which
  // is the `database` behaviour. The build refuses the push when the worker has
  // no cron trigger (the job would never run).
  const QUEUE_TABLE = 'lw_jobs';
  const FAILED_TABLE = 'failed_jobs';
  const queueReady = new WeakMap();
  const failedReady = new WeakMap();
  async function ensureFailedJobsTable(db) {
    let ready = failedReady.get(db);
    if (!ready) {
      const attempt = (async () => {
        await db
          .prepare(
            'CREATE TABLE IF NOT EXISTS "' + FAILED_TABLE + '" (' +
              '"id" INTEGER PRIMARY KEY AUTOINCREMENT, "uuid" TEXT NOT NULL UNIQUE, ' +
              '"connection" TEXT NOT NULL, "queue" TEXT NOT NULL, "payload" TEXT NOT NULL, ' +
              '"exception" TEXT NOT NULL, "failed_at" TEXT NOT NULL)'
          )
          .run();
      })();
      ready = attempt;
      failedReady.set(db, attempt);
      // A rejected DDL must not poison the isolate forever: evict it so the
      // next drain retries (same rule as ensureBlobTable in kernel/storage.mjs).
      attempt.catch(() => {
        if (failedReady.get(db) === attempt) failedReady.delete(db);
      });
    }
    return ready;
  }
  async function ensureQueueTable(db) {
    let ready = queueReady.get(db);
    if (!ready) {
      const attempt = (async () => {
        try {
          await db.prepare('SELECT 1 FROM "' + QUEUE_TABLE + '" LIMIT 1').first();
        } catch {
          await db
            .prepare(
              'CREATE TABLE IF NOT EXISTS "' + QUEUE_TABLE + '" (' +
                '"id" INTEGER PRIMARY KEY AUTOINCREMENT, "job" TEXT NOT NULL, ' +
                '"payload" TEXT NOT NULL, "attempts" INTEGER NOT NULL DEFAULT 0, ' +
                '"available_at" INTEGER NOT NULL, "created_at" TEXT NOT NULL)'
            )
            .run();
        }
      })();
      ready = attempt;
      queueReady.set(db, attempt);
      // A rejected probe/DDL must not poison the isolate forever: evict it so
      // the next push/drain retries (same rule as ensureBlobTable in
      // kernel/storage.mjs).
      attempt.catch(() => {
        if (queueReady.get(db) === attempt) queueReady.delete(db);
      });
    }
    return ready;
  }
  rt.queuePush = async (fqcn, args) => {
    const db = opts && opts.db ? opts.db : null;
    if (!db) throw new Error('Job::dispatch(): no database binding (env.DB) — the queue row has nowhere to go');
    await ensureQueueTable(db);
    const now = clockDate();
    const res = await db
      .prepare(
        'INSERT INTO "' + QUEUE_TABLE + '" ("job", "payload", "attempts", "available_at", "created_at") ' +
          'VALUES (?, ?, 0, ?, ?)'
      )
      // #436/#416: the payload is the PHP reader's answer on the way back, so
      // it must be WRITTEN with the same fidelity: `JSON.stringify` reorders an
      // integer-like key that does not come first (`['a'=>1, 3=>'x']` becomes
      // `{"3":"x","a":1}`, where PHP writes `{"a":1,"3":"x"}`), and Laravel's
      // `DatabaseQueue` hands `json_decode($payload, true)` straight to the
      // job's constructor. A job whose `handle()` re-encodes a property it was
      // built with would answer with the keys in the wrong order.
      .bind(String(fqcn), phpJsonEncode(args || []), Math.floor(now.getTime() / 1000), phpDateString(now))
      .run();
    // Laravel's `dispatch()` answers the pending dispatch (an object), not a
    // boolean; the compiled call sites only ever chain `->onQueue()` etc.,
    // which the build refuses, so the id is the honest answer.
    return Number((res && res.meta && res.meta.last_row_id) || 0);
  };
  // The consumer: run up to `limit` due rows through the compiled job classes.
  // `handlers` maps a job FQCN to `{ build }` (the compiled class, built
  // through `rt.newClass()`); the compiled methods are `(rt, ...args)`, so the
  // runtime is handed to `handle()` - without it every `$this->db()->...`
  // inside the job threw and the row was dropped after 3 attempts.
  rt.queueDrain = async (db, handlers, limit = 10) => {
    if (!db || !handlers) return { ran: 0, failed: 0 };
    await ensureQueueTable(db);
    await ensureFailedJobsTable(db);
    const nowSeconds = () => Math.floor(clockDate().getTime() / 1000);
    const recordFailure = async (row, error) => {
      const uuid = (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
        ? globalThis.crypto.randomUUID()
        : 'lw-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      const message = error && error.message ? String(error.message) : String(error || 'Job failed');
      await db
        .prepare(
          'INSERT INTO "' + FAILED_TABLE + '" ("uuid", "connection", "queue", "payload", "exception", "failed_at") ' +
            'VALUES (?, ?, ?, ?, ?, ?)'
        )
        .bind(uuid, 'database', 'default', String(row.payload ?? '[]'), message, phpDateString(clockDate()))
        .run();
    };
    const rows = await db
      .prepare('SELECT "id", "job", "payload", "attempts", "available_at" FROM "' + QUEUE_TABLE + '" WHERE "available_at" <= ? ORDER BY "id" LIMIT ?')
      .bind(nowSeconds(), Number(limit) || 10)
      .all();
    // Laravel's payload maxTries/backoff are static per job class. A job
    // without $tries keeps the compiled rung's documented 3-attempt default;
    // $tries = 0 is Laravel's unlimited sentinel.
    const maxTriesFor = (handler) => {
      if (!handler || !Object.prototype.hasOwnProperty.call(handler, 'tries')) return 3;
      const n = Number(handler.tries);
      if (!Number.isFinite(n)) return 3;
      const tries = Math.trunc(n);
      return tries <= 0 ? Infinity : tries;
    };
    // Worker::calculateBackoff(): explode the comma list, pick the entry for
    // the current attempt (1-based) and repeat the last one past the end.
    // With no $backoff the rung keeps its 1s, 2s, ... default.
    const backoffFor = (handler, attempts) => {
      if (!handler || !Object.prototype.hasOwnProperty.call(handler, 'backoff') || handler.backoff == null) {
        return 2 ** Math.max(0, attempts - 1);
      }
      const raw = handler.backoff;
      const values = Array.isArray(raw) ? raw : String(raw).split(',');
      if (!values.length) return 0;
      const selected = values[attempts - 1] !== undefined ? values[attempts - 1] : values[values.length - 1];
      const n = Math.trunc(Number(selected));
      return Number.isFinite(n) ? n : 0;
    };
    let ran = 0;
    let failed = 0;
    for (const row of (rows && rows.results) || []) {
      const entry = Object.hasOwn(handlers, row.job) ? handlers[row.job] : null;
      const maxTries = maxTriesFor(entry);
      // The existing due-time column doubles as a lease. The previous value
      // makes the claim exclusive, and the new value fences out stale writes.
      // Laravel's DatabaseQueue increments attempts when it POPS a row (not
      // when a handler reports failure), so a handler that outlives the lease
      // still spends an attempt instead of being retried forever.
      const leaseUntil = nowSeconds() + 15 * 60;
      const claim = await db
        .prepare(
          'UPDATE "' + QUEUE_TABLE + '" SET "available_at" = ?, "attempts" = "attempts" + 1 ' +
            'WHERE "id" = ? AND "available_at" = ? AND "attempts" = ?'
        )
        .bind(leaseUntil, row.id, row.available_at, row.attempts)
        .run();
      if (!claim?.meta?.changes) continue;

      const attempts = Number(row.attempts || 0) + 1;
      if (attempts > maxTries) {
        // Laravel checks the cap after the pop and before firing, so a job
        // that exhausted its attempts through lease expiry/crashes is dropped
        // instead of running one extra time.
        await recordFailure(row, new Error('Max attempts exceeded'));
        await db
          .prepare('DELETE FROM "' + QUEUE_TABLE + '" WHERE "id" = ? AND "available_at" = ?')
          .bind(row.id, leaseUntil)
          .run();
        failed++;
        continue;
      }

      let succeeded = false;
      let lastError = null;
      if (entry) {
        try {
          // Match the PHP JSON writer, including the order of numeric keys.
          const args = phpJsonDecodeOrdered(String(row.payload || '[]'), { text: true });
          const instance = await entry.build(rt, args);
          await instance.handle(rt);
          succeeded = true;
        } catch (err) {
          lastError = err;
        }
      } else {
        lastError = new Error('Job class not found: ' + String(row.job));
      }
      if (succeeded) {
        await db
          .prepare('DELETE FROM "' + QUEUE_TABLE + '" WHERE "id" = ? AND "available_at" = ?')
          .bind(row.id, leaseUntil)
          .run();
      } else if (!entry || attempts >= maxTries) {
        // Terminal failure (or a job class that will never exist): dead-letter
        // it in Laravel's failed_jobs shape and remove it from lw_jobs.
        await recordFailure(row, lastError);
        await db
          .prepare('DELETE FROM "' + QUEUE_TABLE + '" WHERE "id" = ? AND "available_at" = ?')
          .bind(row.id, leaseUntil)
          .run();
      } else {
        // Retry with the job's $backoff, or the rung's 1s, 2s, ... default.
        const retryAt = nowSeconds() + backoffFor(entry, attempts);
        await db
          .prepare('UPDATE "' + QUEUE_TABLE + '" SET "available_at" = ? WHERE "id" = ? AND "available_at" = ?')
          .bind(retryAt, row.id, leaseUntil)
          .run();
      }
      if (succeeded) ran++;
      else failed++;
    }
    return { ran, failed };
  };

  // ---- rt.gateGlobal: a Gate::define('x', 'Class@method') ability ----
  // The dump records the definition (the class + method + the guest rule), and
  // the build compiled the class; the kernel's Gate runs it in Laravel's order
  // (before -> the ability -> after, Gate.php:428-453). A CLOSURE never
  // reaches here: the build refuses it.
  const gateDefinitions = (opts && opts.gateDefinitions && typeof opts.gateDefinitions === 'object')
    ? opts.gateDefinitions
    : {};
  rt.gateGlobal = async (ability, subject) => {
    const def = gateDefinitions[String(ability)];
    if (!def) {
      throw new Error('gate: no definition for the ability ' + String(ability) + ' — the build did not dump it');
    }
    const user = (await rt.auth().user()) ?? null;
    // canBeCalledWithUser(): a guest reaches the callback only when its first
    // parameter allows it.
    if (user === null && def.guestAllowed === false) return false;
    const [cls, method] = String(def.callback).split('@');
    // The compiled class registry (`opts.classes`): the same map `newClass`
    // reads. The instance is built through it (the ctor's deps included).
    if (!classesMap[String(cls)]) {
      throw new Error('gate: the class ' + cls + ' is not compiled — the build did not include it');
    }
    const instance = await rt.newClass(cls, []);
    const fn = instance[method || '__invoke'];
    if (typeof fn !== 'function') {
      throw new Error('gate: ' + cls + ' has no method ' + (method || '__invoke') + '()');
    }
    // The compiled methods take `rt` as their FIRST argument (the class
    // compiler emits `async function (rt, $user, ...)`), so the gate hands it
    // over before the user - otherwise `rt` is the user and every `rt.*` call
    // inside the ability throws.
    const result = await fn.call(
      instance,
      rt,
      user,
      ...(subject === null || subject === undefined ? [] : [subject])
    );
    return rt.truthy(result);
  };

  // ---- rt.url / rt.route ----
  const runtime = !!(opts && opts.runtime);
  const origin = (opts && typeof opts.origin === 'string' && opts.origin) ? String(opts.origin).replace(/\/+$/, '') : '';
  const routeMap = (opts && opts.routeMap && typeof opts.routeMap === 'object') ? opts.routeMap : null;
  const modelRouteKey = (v) => {
    if (v == null) return '';
    if (typeof v === 'object') {
      if (typeof v.get === 'function' && v.attributes) return v.get('id');
      if (v.id !== undefined) return v.id;
    }
    return v;
  };
  // UrlGenerator::to()/format() (Laravel 13.37, measured on PHP 8.3):
  //   to('/')      -> "http://localhost"   (NO trailing slash)
  //   to('')       -> "http://localhost"
  //   to('/masuk') -> "http://localhost/masuk"
  //   to('masuk/') -> "http://localhost/masuk"  (the trailing slash is trimmed)
  // A root route ('/') is stored as '', so the naive `origin + '/' + path`
  // answered "http://localhost/" and every `route('home')` link diverged.
  const joinRoot = (path) => {
    const trimmed = String(path ?? '').replace(/^\/+|\/+$/g, '');
    if (trimmed === '') return origin || '/';
    return (origin || '') + '/' + trimmed;
  };
  // Runtime route() generation: name → uri pattern (built at build time). Only used
  // when args are passed or when the captured build-time value does not apply.
  // ---- @vite asset URLs ----
  // Laravel's @vite directive renders its tags through `asset()`, which prefixes
  // the request's scheme + host AT REQUEST time (ASSET_URL unset → the captured
  // HTML carries a root-relative URL, the response an absolute one). The build
  // bakes the tags without a request host, so absolutize them here with the
  // request's origin - otherwise every real app's `@vite` emits `/build/...`
  // where PHP emits `http://host/build/...`.
  //
  // This is NOT a reversal of the build-time relativization
  // (`writeContextModule` in build.mjs / `relativizeContextJson`): that step
  // strips the DEV origin (`localhost`) the PHP compiler baked in, because a
  // worker serving `http://localhost/build/...` would make the VISITOR's machine
  // fetch the stylesheet. Here we re-add the REQUEST's own origin - the same
  // thing PHP's `asset()` answers on the real host - so no dev origin ever
  // leaks and the bytes match PHP. Already-absolute baked URLs and
  // protocol-relative (`//`) ones are left alone; with no request origin
  // (hostless render: email / error view) the baked form is kept as-is.
  const absolutizeViteUrls = (html) => {
    if (!origin || typeof html !== 'string') return html;
    if (html.indexOf('="/') === -1 && html.indexOf("='/") === -1) return html;
    return html.replace(/\s(href|src)=(["'])\/(?!\/)/g, (_m, attr, q) => ` ${attr}=${q}${origin}/`);
  };
  // UrlGenerator::route() — measured on Laravel 13.37 / PHP 8.3, one probe per
  // line (http://localhost:8000 is the request host):
  //   route('crud.show', ['post' => 1])                           -> /crud/1
  //   route('crud.show', [1])                                     -> /crud/1
  //   route('crud.show', ['post' => 1, 'z' => '1', 'utm' => '2'])  -> /crud/1?z=1&utm=2
  //   route('crud.show', ['post' => 1, 'q' => null])               -> /crud/1
  //   route('crud.show', ['post' => 1, 'b' => true, 'c' => false]) -> /crud/1?b=1&c=0
  //   route('crud.show', ['post' => 1, 'f' => ['a' => 'b']])       -> /crud/1?f%5Ba%5D=b
  //   route('crud.show', ['post' => 1, 'q' => ''])                 -> /crud/1?q=
  //   route('crud.show', ['post' => 1, 'q' => 'a b'])              -> /crud/1?q=a%20b
  //   route('crud.show', ['post' => 'a b/c'])                      -> /crud/a%20b/c
  //   route('crud.show', ['post' => 0])                            -> /crud/0
  //   route('crud.show', ['post' => 1], false)                     -> /crud/1  (relative)
  //   route('routing.optional') / ['id' => null]                   -> /routing/optional
  //   route('crud.show') / ['post' => null] / [null]  -> UrlGenerationException:
  //      Missing required parameter for [Route: crud.show] [URI: crud/{post}] [Missing parameter: post].
  // So: a map is matched BY NAME, a list positionally; a map key the URI does
  // not consume becomes a query parameter, in map order. The old code walked the
  // URI positionally whatever it was handed, so the transpiler's own emission
  // for the documented idiom — rt.route("crud.show", {"post": id}), see
  // COMPILED.md "The Redirect facade" — answered /crud/%5Bobject%20Object%5D on
  // the live app (docs/EVIDENCE.md finding 1).
  // NOT mirrored: a list with more values than the route has parameters
  // (route('crud.show', [1, 2]) answers /crud/1?2 on PHP; the extras drop here).
  // The compiler never emits it — PHP's own signature takes one array — and the
  // mechanism behind "?2" (not "1=2") was not pinned down, so it stays a
  // documented gap rather than a guess.
  // PHP's rawurlencode() (RFC 3986). encodeURIComponent() also leaves !'()*,
  // which PHP encodes, so fix those up once at the shared base.
  const phpEncode = (v) => encodeURIComponent(String(v))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  // Symfony restores %2F so a wildcard parameter can carry a path. Query
  // values must NOT go through this: http_build_query() keeps %2F encoded.
  const rawUrlEncode = (v) => phpEncode(v).replace(/%2F/gi, '/');
  const queryValue = (v) => (v === true ? '1' : v === false ? '0' : String(v));
  const queryFrom = (map, keys) => {
    const parts = [];
    const walk = (key, value) => {
      if (value !== null && value !== undefined && typeof value === 'object') {
        for (const k of Object.keys(value)) walk(key + '[' + k + ']', value[k]);
        return;
      }
      if (value === null || value === undefined) return; // http_build_query() drops null
      parts.push(phpEncode(key) + '=' + phpEncode(queryValue(value)));
    };
    for (const k of keys) walk(k, map[k]);
    return parts.join('&');
  };
  const missingParam = (name, uri, pname) => new Error(
    'Missing required parameter for [Route: ' + name + '] [URI: ' + uri + '] [Missing parameter: ' + pname + '].'
  );
  const isModel = (v) => typeof v.get === 'function' && !!v.attributes && typeof v.attributes === 'object';
  // PHP's keyed array and Laravel's model both arrive as one JS object, so the
  // value has to say which one it is: the transpiler emits a PHP array literal as
  // a plain object, and a model carries attributes + get() (the test
  // modelRouteKey() makes too - kernel/model.mjs's Model is an instance, and the
  // runtime's own model shim answers the same pair). So: a model is ONE value,
  // Laravel's route('posts.show', $post); any other object is the keyed array.
  // A plain object carrying a key the route does not name is therefore the array
  // case and throws, which is what PHP does with route('crud.show', ['id' => 7]).
  const genUrl = (name, args) => {
    if (!routeMap || !Object.prototype.hasOwnProperty.call(routeMap, name)) return null;
    const uri = String(routeMap[name]);
    const given = args.length ? args[0] : undefined;
    const map = given !== null && typeof given === 'object' && !Array.isArray(given) && !isModel(given)
      ? given : null;
    const list = map ? null : Array.isArray(given) ? given : args;
    const absolute = args.length > 1 ? args[1] !== false : true;
    const used = [];
    const segs = [];
    let i = 0;
    for (const seg of uri.split('/')) {
      const m = /^\{([A-Za-z_][A-Za-z0-9_]*)(\?)?\}$/.exec(seg);
      if (!m) { segs.push(seg); continue; }
      const pname = m[1];
      let raw;
      if (map) {
        if (!Object.prototype.hasOwnProperty.call(map, pname)) {
          if (m[2]) continue; // {x?} absent: the segment goes away
          throw missingParam(name, uri, pname);
        }
        raw = map[pname];
        used.push(pname);
      } else {
        raw = list[i++];
      }
      if (raw === null || raw === undefined) {
        if (m[2]) continue;
        throw missingParam(name, uri, pname);
      }
      segs.push(rawUrlEncode(modelRouteKey(raw)));
    }
    const leftover = map ? Object.keys(map).filter((k) => used.indexOf(k) === -1) : [];
    const query = leftover.length ? queryFrom(map, leftover) : '';
    const path = segs.join('/') + (query ? '?' + query : '');
    return absolute ? joinRoot(path) : '/' + path.replace(/^\/+/, '');
  };
  const lookupUrl = (key) => {
    if (!Object.prototype.hasOwnProperty.call(urlsCtx, key)) {
      throw new Error('url/route: uncaptured ' + JSON.stringify(key));
    }
    const v = urlsCtx[key];
    if (v && typeof v === 'object' && v.error) throw new Error('url/route: ' + v.error);
    return v;
  };
  rt.url = (p) => {
    const s = String(p);
    // UrlGenerator::to('/') -> "http://localhost" (no trailing slash), exactly
    // like route('home') - the compiled page must not emit a second slash.
    if (runtime && s.startsWith('/')) return joinRoot(s);
    return lookupUrl(s);
  };
  rt.route = (n, ...rest) => {
    const key = String(n);
    if (rest.length > 0) {
      const g = genUrl(key, rest);
      if (g != null) return g;
      throw new Error('route: uncaptured extra args');
    }
    if (runtime) {
      const g = genUrl(key, []);
      if (g != null) return g;
    }
    return lookupUrl(key);
  };

  // ---- builtins (flat on rt) ----
  rt.isset = (...args) => {
    // isset(var) — for our purposes, check args defined & not null
    if (args.length === 0) return false;
    for (const a of args) if (a === undefined || a === null) return false;
    return true;
  };
  rt.empty = (v) => {
    if (v === null || v === undefined) return true;
    if (typeof v === 'boolean') return v === false;
    if (typeof v === 'number') return v === 0;
    if (typeof v === 'string') return v === '' || v === '0';
    if (Array.isArray(v)) return v.length === 0 && rt.phpKeys(v).length === 0;
    return false;
  };
  rt.count = (v) => {
    requireArrayArg('count', 1, 'value', 'Countable|array', v);
    return Array.isArray(v) ? Math.max(v.length, rt.phpKeys(v).length) : (v && typeof v === 'object' ? rt.phpKeys(v).length : 0);
  };
  rt.in_array = (needle, haystack, strict) => {
    // A PHP array is a list OR an assoc array (a plain object on the compiled
    // side) - in_array walks the VALUES of both.
    // A string-key write into `[]` leaves a JS Array whose indices are empty:
    // walk rt.phpKeys() so in_array() sees those values like PHP does.
    const arr = haystack !== null && typeof haystack === 'object' ? arrValues(haystack) : [];
    if (strict) return arr.some((x) => phpIdentical(x, needle));
    return arr.some((x) => rt.looseEq(x, needle));
  };
  const isObj = (v) => v !== null && typeof v === 'object';
  // PHP's array functions type-check their argument: a stdClass raises
  // TypeError("<fn>(): Argument #<n> ($<name>) must be of type <type>, stdClass
  // given") (probed on PHP 8.3; the message is PHP's own). A tagged stdClass
  // raises; a PHP array (list or assoc), a Countable kernel instance and an
  // explicitly nullable argument pass. Every scalar fails (PHP 8 no longer
  // coerces scalars for these internal functions).
  const requireArrayArg = (name, pos, varName, type, v) => {
    if (v !== null && typeof v === 'object' && v.__lwObject === true) {
      throw new TypeError(
        name + '(): Argument #' + pos + ' ($' + varName + ') must be of type ' + type + ', stdClass given'
      );
    }
    if (v !== null && typeof v === 'object') return;
    if (type.startsWith('?') && v === null) return;
    const given = typeof v === 'function' ? 'Closure' : phpTypeName(v);
    throw new TypeError(
      name + '(): Argument #' + pos + ' ($' + varName + ') must be of type ' + type + ', ' + given + ' given'
    );
  };
  const arrValues = (v) => {
    if (!isObj(v)) return [];
    const keys = rt.phpKeys(v);
    // A PHP array written with string keys into `[]` is a JS Array with those
    // keys as own properties and length 0 (transpiler.mjs txAssignStatement).
    // slice() would drop them; read the real PHP keys in their PHP order.
    if (Array.isArray(v) && keys.length === v.length && keys.every((k, i) => String(k) === String(i))) {
      return v.slice();
    }
    return keys.map((k) => v[k]);
  };
  rt.implode = (glue, arr) => {
    requireArrayArg('implode', 2, 'array', '?array', arr);
    // Each value goes through PHP's string cast: null -> '', true -> '1', a
    // nested array -> 'Array', a stdClass -> Error (probed on PHP 8.3).
    return arrValues(arr).map((x) => (x === null || x === undefined ? '' : phpStrCast(x))).join(glue == null ? '' : String(glue));
  };
  // PHP explode(): the third argument caps the split. Positive N keeps N-1
  // separators (the tail stays whole), 0 is treated as 1, and a negative N
  // drops the last -N components. PHP 8 throws ValueError on an empty
  // separator; an unmatched separator always yields the whole string.
  rt.explode = (delim, str, limit) => {
    const d = String(delim);
    const s = String(str);
    if (d === '') {
      const err = new Error('explode(): Argument #1 ($separator) cannot be empty');
      err.name = 'ValueError';
      err.phpClass = 'ValueError';
      throw err;
    }
    if (limit === undefined || limit === null) return s.split(d);
    const n = Number(limit) | 0;
    if (n === 0) return [s];
    const parts = s.split(d);
    if (parts.length <= 1) return parts;
    if (n > 0) {
      if (parts.length <= n) return parts;
      const head = parts.slice(0, n - 1);
      head.push(parts.slice(n - 1).join(d));
      return head;
    }
    return parts.slice(0, Math.max(parts.length + n, 0));
  };
  rt.array_key_exists = (k, arr) => {
    requireArrayArg('array_key_exists', 2, 'array', 'array', arr);
    return isObj(arr) ? Object.prototype.hasOwnProperty.call(arr, k) : false;
  };
  // PHP preserves an array's insertion order; a JS object does not (an
  // integer-like key enumerates first). A literal that mixes both kinds is
  // built by `rt.assoc()`, which records the order in a non-enumerable marker
  // - every key iterator below reads it first.
  rt.phpKeys = (v) =>
    v && typeof v === 'object' && Array.isArray(v.__lwOrder) ? v.__lwOrder : Object.keys(v || {});
  rt.assoc = (pairs) => {
    const out = {};
    const order = [];
    for (const pair of pairs) {
      const key = String(pair[0]);
      if (!Object.prototype.hasOwnProperty.call(out, key)) order.push(key);
      out[key] = pair[1];
    }
    Object.defineProperty(out, '__lwOrder', { value: order, enumerable: false });
    return out;
  };
  // The remaining index-only readers are the kernel's json encoder and the
  // Collection constructor. Both already understand an ordered plain object
  // (the __lwOrder marker rt.assoc writes), so convert only when the value
  // actually contains a JS Array with non-index own keys. The first pass is
  // allocation-free and keeps ordinary json_encode()/collect() untouched.
  const hasStringKeyedArray = (v, seen) => {
    if (v === null || typeof v !== 'object' || seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) {
      const keys = rt.phpKeys(v);
      if (keys.length !== v.length || keys.some((k, i) => String(k) !== String(i))) return true;
      for (const x of v) if (hasStringKeyedArray(x, seen)) return true;
      return false;
    }
    if (Object.getPrototypeOf(v) !== Object.prototype) return false;
    for (const k of Object.keys(v)) if (hasStringKeyedArray(v[k], seen)) return true;
    return false;
  };
  const normalizePhpArrays = (v, seen) => {
    if (v === null || typeof v !== 'object' || seen.has(v)) return v;
    seen.add(v);
    if (Array.isArray(v)) {
      const keys = rt.phpKeys(v);
      if (keys.length !== v.length || keys.some((k, i) => String(k) !== String(i))) {
        return rt.assoc(keys.map((k) => [k, normalizePhpArrays(v[k], seen)]));
      }
      return v.map((x) => normalizePhpArrays(x, seen));
    }
    if (Object.getPrototypeOf(v) !== Object.prototype) return v;
    const out = {};
    for (const k of Object.keys(v)) out[k] = normalizePhpArrays(v[k], seen);
    const order = rt.phpKeys(v);
    if (order.length !== Object.keys(v).length || order.some((k, i) => k !== Object.keys(v)[i])) {
      Object.defineProperty(out, '__lwOrder', { value: order.slice(), enumerable: false });
    }
    return out;
  };
  const normalizeStringKeyedArrays = (v) =>
    hasStringKeyedArray(v, new WeakSet()) ? normalizePhpArrays(v, new WeakSet()) : v;
  rt.array_keys = (arr) => {
    requireArrayArg('array_keys', 1, 'array', 'array', arr);
    return isObj(arr) ? rt.phpKeys(arr).map((k) => phpArrayKey(k)) : [];
  };
  rt.array_values = (arr) => {
    requireArrayArg('array_values', 1, 'array', 'array', arr);
    return arrValues(arr);
  };
  rt.array_merge = (...arrs) => {
    // PHP renumbers integer keys and keeps (overwriting) string keys in the
    // position of their first occurrence. Build an ordered pair list: rt.assoc
    // carries that order in __lwOrder when the result is not a plain list,
    // so a string-key write into `[]` is neither dropped nor reordered.
    const pairs = [];
    const positions = new Map();
    let next = 0;
    for (const a of arrs) {
      if (!isObj(a)) continue;
      for (const k of rt.phpKeys(a)) {
        const key = phpArrayKey(k);
        if (typeof key === 'number') {
          pairs.push([next++, a[k]]);
        } else {
          const at = positions.get(key);
          if (at === undefined) {
            positions.set(key, pairs.length);
            pairs.push([key, a[k]]);
          } else {
            pairs[at][1] = a[k];
          }
        }
      }
    }
    if (pairs.every(([k], i) => String(k) === String(i))) return pairs.map(([, v]) => v);
    return rt.assoc(pairs);
  };
  // `$arr[] = $x` — the PHP append (the next free integer key). It used to
  // compile to `$arr[null] = $x` — a *silent* wrong answer.
  rt.arrayPush = (arr, value) => {
    if (!Array.isArray(arr)) {
      throw new Error(
        'arrayPush: the target is not a list (PHP $a[] = … on a string-keyed array)'
      );
    }
    arr.push(value);
    return arr;
  };
  // PHP's sprintf() (ext/standard/formatted_print.c): the full format is
  // `%[argnum$][flags][width][.precision]specifier` with the flags `-`, `+`,
  // ` `, `0` and `'<pad>`, a `*` width/precision, and the specifiers
  // `b c d e E f F g G o s u x X %`. The old code only understood `%s`/`%d`/`%u`
  // and ignored flags/width/precision/argnum, so `sprintf('%05d', 42)`
  // answered '42' where PHP answers '00042' - silently wrong output.
  const sprintfInt = (v) => phpIntCast(v);
  const sprintfFloat = (v) => {
    if (typeof v === 'number') return v;
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v === null || v === undefined) return 0;
    const m = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(String(v).trim());
    return m ? parseFloat(m[0]) : 0;
  };
  const unsigned64 = (n) => BigInt.asUintN(64, BigInt(n));
  const padTo = (body, width, opts, signPrefix) => {
    if (width <= body.length) return body;
    const fill = width - body.length;
    const padChar = opts.padChar;
    if (opts.left) return body + padChar.repeat(fill);
    if (prepadZeroable(opts)) {
      // `%05d` pads between the sign/prefix and the digits: '-00042' (the
      // sign is already part of `body`, so it is not written twice).
      return signPrefix + '0'.repeat(fill) + body.slice(signPrefix.length);
    }
    return padChar.repeat(fill) + body;
  };
  const prepadZeroable = (opts) => opts.zero && !opts.left && opts.padChar === ' ';
  // PHP 8.3's ' ' flag is a FILLER selector (pad with spaces, the default),
  // not a positive-sign flag: a probe shows sprintf('% d', 42) === '42' and
  // sprintf('% f', 3.5) === '3.500000'. Only '+' forces a sign.
  const sprintfSign = (neg, opts) => (neg ? '-' : opts.plus ? '+' : '');
  rt.sprintf = (fmt, ...args) => {
    const f = String(fmt);
    let out = '';
    let slot = 0;
    let needed = 0;
    const takeArg = (index) => {
      const at = index === null ? slot++ : index;
      needed = Math.max(needed, at + 1);
      if (at >= args.length) {
        const err = new Error(`${needed + 1} arguments are required, ${args.length + 1} given`);
        err.name = 'ArgumentCountError';
        err.phpClass = 'ArgumentCountError';
        throw err;
      }
      return args[at];
    };
    for (let i = 0; i < f.length; i++) {
      if (f[i] !== '%') {
        out += f[i];
        continue;
      }
      i += 1;
      if (f[i] === '%') {
        out += '%';
        continue;
      }
      let argIndex = null;
      const mArg = /^(\d+)\$/.exec(f.slice(i));
      if (mArg) {
        argIndex = Number(mArg[1]) - 1;
        i += mArg[0].length;
      }
      const opts = { left: false, plus: false, space: false, zero: false, padChar: ' ' };
      for (;;) {
        const c = f[i];
        if (c === '-') opts.left = true;
        else if (c === '+') opts.plus = true;
        else if (c === ' ') opts.space = true;
        else if (c === '0') opts.zero = true;
        else if (c === "'") {
          opts.padChar = f[i + 1] === undefined ? ' ' : f[i + 1];
          i += 1;
        } else break;
        i += 1;
      }
      let width = 0;
      if (f[i] === '*') {
        width = Math.abs(Number(sprintfInt(takeArg(argIndex))) | 0);
        if (argIndex !== null) argIndex += 0;
        i += 1;
      } else {
        const mW = /^\d+/.exec(f.slice(i));
        if (mW) {
          width = Number(mW[0]);
          i += mW[0].length;
        }
      }
      let prec = null;
      if (f[i] === '.') {
        i += 1;
        if (f[i] === '*') {
          prec = Math.abs(Number(sprintfInt(takeArg(argIndex))) | 0);
          i += 1;
        } else {
          const mP = /^\d*/.exec(f.slice(i));
          prec = mP[0] === '' ? 0 : Number(mP[0]);
          i += mP[0].length;
        }
      }
      const spec = f[i];
      const value = spec === undefined ? undefined : takeArg(argIndex);
      let body;
      let sign = '';
      switch (spec) {
        case 's': {
          // PHP's string cast: true -> '1', false/null -> '', an array ->
          // 'Array' (phpToStr matches; String(true) would answer 'true').
          body = value === null || value === undefined ? '' : phpStrCast(value);
          if (prec !== null) body = body.slice(0, prec);
          break;
        }
        case 'd':
        case 'u': {
          const n = sprintfInt(value);
          sign = sprintfSign((typeof n === 'bigint' ? n < 0n : n < 0) && spec === 'd', opts);
          const absN = typeof n === 'bigint' ? (n < 0n ? -n : n) : Math.abs(n);
          body = String(absN);
          if (spec === 'u') {
            body = unsigned64(n).toString();
            sign = '';
          }
          break;
        }
        case 'b': {
          const n = sprintfInt(value);
          body = unsigned64(n).toString(2);
          break;
        }
        case 'o': {
          body = unsigned64(sprintfInt(value)).toString(8);
          break;
        }
        case 'x':
        case 'X': {
          body = unsigned64(sprintfInt(value)).toString(16);
          if (spec === 'X') body = body.toUpperCase();
          break;
        }
        case 'c': {
          body = String.fromCodePoint(Number(sprintfInt(value)) & 0x10ffff);
          break;
        }
        case 'f':
        case 'F': {
          const n = sprintfFloat(value);
          sign = sprintfSign(n < 0 || Object.is(n, -0), opts);
          body = Math.abs(n).toFixed(prec === null ? 6 : prec);
          break;
        }
        case 'e':
        case 'E': {
          const n = sprintfFloat(value);
          sign = sprintfSign(n < 0, opts);
          body = Math.abs(n).toExponential(prec === null ? 6 : prec);
          // PHP writes `1.000000e+1`; JS writes `1.000000e+1` too - only the
          // exponent's width differs (`e+1` vs PHP's `e+1`), so nothing to fix.
          if (spec === 'E') body = body.toUpperCase();
          break;
        }
        case 'g':
        case 'G': {
          const n = sprintfFloat(value);
          sign = sprintfSign(n < 0, opts);
          const abs = Math.abs(n);
          const p = Math.max(prec === null ? 6 : prec, 1);
          if (abs === 0 || !Number.isFinite(abs)) {
            body = abs === 0 ? '0' : phpToStr(abs);
            break;
          }
          // PHP's %g (php_conv_fp with 'G'): scientific when the exponent is
          // below -4 or at/above the precision, otherwise fixed - then the
          // trailing zeros go, but the scientific form always keeps '.0'
          // ('%g' of 1000000 is '1.0e+6', not '1e+6').
          const exp = Math.floor(Math.log10(abs));
          if (exp < -4 || exp >= p) {
            let s = abs.toExponential(p - 1);
            if (!s.includes('.')) s = s.replace('e', '.0e');
            s = s.replace(/\.(\d*?)0+e/, (m, d) => (d ? '.' + d + 'e' : '.0e'));
            body = s;
          } else {
            let s = abs.toFixed(Math.max(p - 1 - exp, 0));
            if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
            body = s;
          }
          if (spec === 'G') body = body.toUpperCase();
          break;
        }
        default: {
          const err = new Error(`Unknown format specifier "${spec === undefined ? '' : spec}"`);
          err.name = 'ValueError';
          err.phpClass = 'ValueError';
          throw err;
        }
      }
      out += padTo(sign + body, width, opts, sign);
    }
    return out;
  };
  // PHP's global strtolower()/strtoupper() are BYTE functions: only ASCII
  // A-Z/a-z change case (`strtolower('ABÇ')` is 'abÇ'; `strtoupper('abç')`
  // is 'ABç'). They cast with PHP's (string) rules first (null/false -> '',
  // true -> '1'), like the other global string helpers. Laravel's Str::lower /
  // Str::upper (kernel/str.mjs) stay Unicode; only these globals are ASCII.
  const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
  const asciiUpper = (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32));
  rt.strtolower = (s) => asciiLower(phpStrCast(s));
  rt.strtoupper = (s) => asciiUpper(phpStrCast(s));
  // PHP's mb_* string helpers, in CODE POINTS (`Array.from`), not UTF-16 units —
  // `mb_substr('😀', 0, 1)` is one character, as PHP answers with UTF-8.
  const codePoints = (s) => Array.from(String(s ?? ''));
  rt.mb_strlen = (s, _enc) => codePoints(phpStrCast(s)).length;
  rt.mb_substr = (s, start, len, _enc) => {
    const cp = codePoints(phpStrCast(s));
    const n = cp.length;
    let begin = Number(start) | 0;
    if (begin < 0) begin = Math.max(0, n + begin);
    if (len === undefined || len === null) return cp.slice(begin).join('');
    const count = Number(len);
    return cp.slice(begin, count < 0 ? Math.max(begin, n + count) : begin + count).join('');
  };
  // mb_strtolower/mb_strtoupper cast with PHP's (string) rules too (the same
  // oracle: null/false->'', true->'1'), so they share phpStrCast rather than
  // `String(s ?? '')`, which answered 'false'/'true' for the bool inputs.
  rt.mb_strtoupper = (s, _enc) => phpStrCast(s).toUpperCase();
  rt.mb_strtolower = (s, _enc) => phpStrCast(s).toLowerCase();
  // rt.trim/ltrim/rtrim are defined with the string helpers below — PHP's trim
  // family takes a charlist (with '..' ranges) and its own default character
  // set, which JavaScript's String.prototype.trim() does not reproduce.

  // ---- byte-oriented string helpers (PHP length semantics) ----
  const byteLen = (s) => phpByteLength(phpStrCast(s));
  rt.strlen = (s) => byteLen(s);
  rt.substr = (s, start, len) => {
    const bytes = phpEncodeBytes(phpStrCast(s));
    const n = bytes.length;
    let st = Number(start) | 0;
    if (st < 0) st = Math.max(n + st, 0);
    if (st > n) st = n;
    let end = n;
    if (len !== undefined && len !== null) {
      const l = Number(len) | 0;
      end = l < 0 ? n + l : st + l;
    }
    if (end < st) end = st;
    if (end > n) end = n;
    return phpDecodeBytes(bytes.slice(st, end));
  };
  rt.str_repeat = (s, n) => phpStrCast(s).repeat(Math.max(0, Number(n) | 0));
  rt.str_contains = (h, n, ci) => {
    const hay = String(h == null ? '' : h);
    const needle = String(n);
    if (needle === '') return true;
    if (ci) return hay.toLowerCase().includes(needle.toLowerCase());
    return hay.includes(needle);
  };
  rt.str_starts_with = (h, n, ci) => {
    const hay = String(h == null ? '' : h);
    const needle = String(n);
    if (needle === '') return true;
    if (ci) return hay.toLowerCase().startsWith(needle.toLowerCase());
    return hay.startsWith(needle);
  };
  rt.str_ends_with = (h, n, ci) => {
    const hay = String(h == null ? '' : h);
    const needle = String(n);
    if (needle === '') return true;
    if (ci) return hay.toLowerCase().endsWith(needle.toLowerCase());
    return hay.endsWith(needle);
  };
  // Str::is() / the global str_is() helper: delegate to the kernel (the same
  // rule, and it honors Laravel 11's third `$ignoreCase` argument).
  rt.str_is = (pattern, value, ignoreCase) => strHelpers.is(pattern, value, !!ignoreCase);
  const asciiFirst = (s, upper) => {
    const x = phpStrCast(s);
    if (x === '') return '';
    const c = x.charCodeAt(0);
    let first = x[0];
    if (upper) {
      if (c >= 97 && c <= 122) first = String.fromCharCode(c - 32);
    } else if (c >= 65 && c <= 90) {
      first = String.fromCharCode(c + 32);
    }
    return first + x.slice(1);
  };
  rt.ucfirst = (s) => asciiFirst(s, true);
  rt.lcfirst = (s) => asciiFirst(s, false);
  rt.str_pad = (s, len, pad, type) => {
    const x = phpStrCast(s);
    const target = Math.max(0, Number(len) | 0);
    const cur = byteLen(x);
    if (cur >= target) return x;
    let p = pad === undefined || pad === null || pad === '' ? ' ' : String(pad);
    const need = target - cur;
    const fill = (count) => p.repeat(Math.ceil(count / p.length)).slice(0, count);
    const t = type === undefined ? 1 : Number(type);
    if (t === 0) return fill(need) + x; // STR_PAD_LEFT
    if (t === 2) {
      const left = Math.floor(need / 2);
      return fill(left) + x + fill(need - left); // STR_PAD_BOTH
    }
    return x + fill(need); // STR_PAD_RIGHT (default)
  };

  // ---- PHP truthiness / logic ----
  // The elvis operator (`$a ?: $b`): the test is evaluated once, and the
  // else branch runs only when the test is falsy (PHP's semantics).
  rt.elvis = (test, other) => {
    const v = test();
    return rt.truthy(v) ? v : other();
  };
  // PHP 8's increment/decrement: a number grows, a numeric string becomes a
  // number ("19"++ => 20, "19"-- => 18), an alnum string bumps its last byte
  // ("a" -> "b", "z" -> "aa") - and a decrement on a non-numeric string has
  // NO effect (PHP 8 deprecated it).
  rt.inc = (v) => {
    if (typeof v === 'number' || typeof v === 'bigint') return lwStepIntOperand(v, 1);
    if (typeof v === 'boolean') return v ? 2 : 1;
    if (v === null || v === undefined) return 1;
    if (typeof v === 'string') {
      if (isNumericStr(v)) return lwStepIntOperand(parseNumericOperand(v), 1);
      const chars = [...v];
      const last = chars[chars.length - 1];
      const isDigit = last >= '0' && last <= '9';
      const isLower = last >= 'a' && last <= 'z';
      const isUpper = last >= 'A' && last <= 'Z';
      if (!isDigit && !isLower && !isUpper) return v;
      if (isDigit) {
        if (last === '9') {
          let carry = true;
          const out = [...v];
          for (let i = out.length - 1; i >= 0 && carry; i--) {
            const c = out[i];
            if (c >= '0' && c <= '8') { out[i] = String(Number(c) + 1); carry = false; }
            else if (c === '9') { out[i] = '0'; }
            else { return v; }
          }
          return (carry ? '1' : '') + out.join('');
        }
        chars[chars.length - 1] = String(Number(last) + 1);
        return chars.join('');
      }
      if (isLower) {
        if (last === 'z') {
          let i = chars.length - 1;
          while (i >= 0 && chars[i] === 'z') { chars[i] = 'a'; i--; }
          if (i < 0) return 'a'.repeat(chars.length + 1);
          chars[i] = String.fromCharCode(chars[i].charCodeAt(0) + 1);
          return chars.join('');
        }
        chars[chars.length - 1] = String.fromCharCode(last.charCodeAt(0) + 1);
        return chars.join('');
      }
      if (last === 'Z') {
        let i = chars.length - 1;
        while (i >= 0 && chars[i] === 'Z') { chars[i] = 'A'; i--; }
        if (i < 0) return 'A'.repeat(chars.length + 1);
        chars[i] = String.fromCharCode(chars[i].charCodeAt(0) + 1);
        return chars.join('');
      }
      chars[chars.length - 1] = String.fromCharCode(last.charCodeAt(0) + 1);
      return chars.join('');
    }
    return v;
  };
  rt.dec = (v) => {
    if (typeof v === 'number' || typeof v === 'bigint') return lwStepIntOperand(v, -1);
    if (typeof v === 'boolean') return v ? 0 : -1;
    if (v === null || v === undefined) return -1;
    if (typeof v === 'string') {
      // A numeric string becomes a number ("19"-- => 18); a non-numeric one
      // has NO effect (PHP 8 deprecated the decrement on it).
      if (isNumericStr(v)) return lwStepIntOperand(parseNumericOperand(v), -1);
      return v;
    }
    return v;
  };
  rt.truthy = (v) => {
    if (v === null || v === undefined) return false;
    if (v instanceof Promise || Object.prototype.toString.call(v) === '[object Promise]') {
      throw new Error('rt.truthy(): unresolved promise — await the async call before testing it');
    }
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'bigint') return v !== 0n;
    if (typeof v === 'string') return v !== '' && v !== '0';
    if (Array.isArray(v)) return rt.phpKeys(v).length !== 0;
    if (typeof v === 'object') {
      // PHP: an OBJECT is always true (even an empty stdClass); an assoc ARRAY
      // is true only when it has elements.
      if (v.__lwObject === true || !isPlainObj(v)) return true;
      return Object.keys(v).length !== 0;
    }
    return true;
  };
  rt.not = (v) => !rt.truthy(v);
  rt.and = (fa, fb) => (rt.truthy(fa()) ? rt.truthy(fb()) : false);
  rt.or = (fa, fb) => (rt.truthy(fa()) ? true : rt.truthy(fb()));

  // ---- PHP comparison semantics ----
  const isNumericStr = (s) => /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(s);
  const tagOf = (v) => {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean') return 'bool';
    if (typeof v === 'number' || typeof v === 'bigint') return 'num';
    if (typeof v === 'string') return 'str';
    // A tagged stdClass is a PHP OBJECT, not a PHP array: PHP never compares an
    // array with an object as equal, and `===` on two objects is IDENTITY.
    return v.__lwObject === true ? 'obj' : 'arr';
  };
  const arrEmpty = (v) => (Array.isArray(v) ? v.length === 0 && rt.phpKeys(v).length === 0 : (v && typeof v === 'object' ? rt.phpKeys(v).length === 0 : true));

  // PHP's array keys: a canonical decimal integer string IS the int key
  // ('0' and 0 are one key; '01' and '+1' stay strings).
  const phpArrayKey = (k) => {
    const s = String(k);
    return /^(?:0|-?[1-9]\d*)$/.test(s) ? Number(s) : s;
  };
  /** A PHP array's `[key, value]` pairs, in PHP order (a list is one too). */
  const arrayEntries = (v) => {
    const out = [];
    if (!isObj(v)) return out;
    for (const k of rt.phpKeys(v)) out.push([phpArrayKey(k), v[k]]);
    return out;
  };
  /**
   * PHP's `==` on two arrays: the same KEY/VALUE pairs, the values compared
   * LOOSELY and the key ORDER irrelevant (order matters only for `===`). The
   * old code fell through to `a === b`, so `[1,2] == ['0'=>1,'1'=>2]` and
   * `['a'=>1,'b'=>2] == ['b'=>2,'a'=>1]` answered false where PHP answers true
   * (a probe: both true, while `[1,2] == [2,1]` is false - the same keys with
   * different values).
   */
  const looseArrayEq = (a, b) => {
    const ea = arrayEntries(a);
    const eb = arrayEntries(b);
    if (ea.length !== eb.length) return false;
    return ea.every(([ka, va]) => {
      const hit = eb.find(([kb]) => kb === ka);
      return hit !== undefined && rt.looseEq(va, hit[1]);
    });
  };
  /**
   * PHP's `===` on two arrays: the same pairs IN THE SAME ORDER, the values
   * identical (a probe: `[1,2] === [1,2]` true, the same pairs reordered
   * false), and `in_array([1,2], [[1,2]], true)` is true - the old `strict`
   * path only compared scalars (`x === needle`), so an array needle never
   * matched.
   */
  const phpIdentical = (a, b) => {
    if (a === b) return true;
    const ta = tagOf(a);
    if (ta !== tagOf(b) || ta !== 'arr') return false;
    const ea = arrayEntries(a);
    const eb = arrayEntries(b);
    if (ea.length !== eb.length) return false;
    for (let i = 0; i < ea.length; i++) {
      if (ea[i][0] !== eb[i][0]) return false;
      if (!phpIdentical(ea[i][1], eb[i][1])) return false;
    }
    return true;
  };

  // Two numeric strings, compared with the int64 precision PHP uses.
  const numericStringEq = (a, b) => {
    const norm = (s) => {
      const t = s.trim();
      const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(t);
      if (!m) return null;
      const sign = m[1] === '-' ? -1n : 1n;
      const int = m[2] || '0';
      const frac = m[3] || '';
      const exp = m[4] ? parseInt(m[4], 10) : 0;
      return { sign, int, frac, exp };
    };
    const x = norm(a);
    const y = norm(b);
    if (!x || !y) return false;
    // The same value in decimal: align the exponents, then compare the digits.
    const toDecimal = (n) => {
      const digits = n.int + (n.frac || '');
      const point = n.int.length + n.exp;
      if (point <= 0) return { sign: n.sign, int: '0', frac: '0'.repeat(-point) + digits };
      if (point >= digits.length) return { sign: n.sign, int: digits + '0'.repeat(point - digits.length), frac: '' };
      return { sign: n.sign, int: digits.slice(0, point), frac: digits.slice(point) };
    };
    const dx = toDecimal(x);
    const dy = toDecimal(y);
    const strip = (v) => {
      let int = v.int.replace(/^0+(?=\d)/, '');
      let frac = v.frac.replace(/0+$/, '');
      return { sign: v.sign, int: int || '0', frac };
    };
    const sx = strip(dx);
    const sy = strip(dy);
    if (sx.sign !== sy.sign) return false;
    return sx.int === sy.int && sx.frac === sy.frac;
  };
  rt.looseEq = (a, b) => {
    const ta = tagOf(a), tb = tagOf(b);
    if (ta === 'null' && tb === 'null') return true;
    if (ta === 'bool' || tb === 'bool') return rt.truthy(a) === rt.truthy(b);
    if (ta === 'null') {
      if (tb === 'num') return Number(b) === 0;
      if (tb === 'str') return b === '';
      if (tb === 'arr') return arrEmpty(b);
      return false;
    }
    if (tb === 'null') return rt.looseEq(b, a);
    // A date attribute READ is a Carbon value: PHP compares it with a string
    // through Carbon's __toString() (probed: `$m->d == '2024-01-02 03:04:05'`
    // is TRUE while `=== ` is FALSE), and two Carbons compare by their instant.
    const da = isCarbonLike(a);
    const db = isCarbonLike(b);
    if (da && db) return carbonTs(a) === carbonTs(b);
    if (da && tb === 'str') return a.toString() === String(b);
    if (db && ta === 'str') return b.toString() === String(a);
    if (ta === 'num' && tb === 'num') return lwNumericLooseEq(a, b);
    if (ta === 'str' && tb === 'str') {
      // Two numeric strings are compared as numbers - with the full int64
      // precision (JS's Number() rounds beyond 2^53, so '9007199254740993' ==
      // '9007199254740992' would answer true where PHP says false).
      if (isNumericStr(a) && isNumericStr(b)) return numericStringEq(a, b);
      return a === b;
    }
    if (ta === 'num' && tb === 'str') {
      if (isNumericStr(b)) return typeof a === 'bigint' ? numericStringEq(String(a), b) : a === Number(b);
      return String(a) === String(b);
    }
    if (ta === 'str' && tb === 'num') {
      if (isNumericStr(a)) return typeof b === 'bigint' ? numericStringEq(a, String(b)) : Number(a) === b;
      return String(a) === String(b);
    }
    if ((ta === 'arr' || ta === 'obj') && ta === tb) return looseArrayEq(a, b);
    return a === b;
  };
  rt.looseNe = (a, b) => !rt.looseEq(a, b);

  rt.strictEq = (a, b, la, lb) => {
    const na = a === undefined ? null : a;
    const nb = b === undefined ? null : b;
    const ta = tagOf(na), tb = tagOf(nb);
    if (ta !== tb) return false;
    if (ta === 'num' && (!!la !== !!lb)) return false;
    // PHP's `===`: two ARRAYS are identical when they hold the same pairs in the
    // same order with identical values (`[1,2] === [1,2]` is TRUE), while two
    // OBJECTS are identical only when they are the SAME instance. The JS `===`
    // compares array/object references, so `[1,2] === [1,2]` answered false.
    if (ta === 'arr') return phpIdentical(na, nb);
    return na === nb;
  };
  rt.strictNe = (a, b, la, lb) => !rt.strictEq(a, b, la, lb);

  const numVal = (v) => {
    if (typeof v === 'number') return v;
    if (typeof v === 'bigint') return v;
    if (typeof v === 'string' && isNumericStr(v)) return parseNumericOperand(v);
    return null;
  };
  const relPair = (a, b) => {
    // A Carbon value against a plain scalar compares through its __toString()
    // (`$m->d < '2024-01-03 00:00:00'` is TRUE in PHP - probed), so the pair
    // becomes the two texts rather than falling into the OBJECT rank rule.
    // Two Carbons keep numeric operands: their `valueOf()` is the wall clock,
    // so the instant comparison stays exact.
    const isDate = isCarbonLike;
    // Two Carbons (either representation) compare BY INSTANT, like PHP's
    // DateTimeInterface: `$m->d > now()->subSecond()` is decided by the
    // timestamps, not by the rendered text.
    if (isDate(a) && isDate(b)) return [carbonTs(a), carbonTs(b)];
    if (isDate(a) && !isDate(b) && !(b && typeof b === 'object')) return [phpToStr(a), phpToStr(b)];
    if (isDate(b) && !isDate(a) && !(a && typeof a === 'object')) return [phpToStr(a), phpToStr(b)];
    const na = numVal(a), nb = numVal(b);
    if (na !== null && nb !== null) return [na, nb];
    return [phpToStr(a), phpToStr(b)];
  };
  // PHP's comparison table (PHP 8): an ARRAY is greater than any scalar, and an
  // OBJECT is greater than both. The structured compare of two arrays (count,
  // then element-wise) and of two objects of the same class is NOT ported - an
  // equal-rank pair answers "equal" (documented).
  const relRank = (v) => (isPhpArray(v) ? 1 : isPhpObject(v) ? 2 : 0);
  const rankRel = (a, b) => {
    // A Carbon value against a plain scalar is compared through its
    // __toString() (PHP probes: `$m->d > '2024-01-01 00:00:00'` AND
    // `$m->d < '2024-01-03 00:00:00'` are both TRUE - the texts decide), and
    // two Carbon values compare by their instant, so the "object outranks a
    // scalar" rank rule is skipped for both pairs (relPair decides).
    const isDate = isCarbonLike;
    const isComposite = (v) => Array.isArray(v) || (!!v && typeof v === 'object');
    if (isDate(a) && isDate(b)) return null;
    if (isDate(a) && !isComposite(b)) return null;
    if (isDate(b) && !isComposite(a)) return null;
    const ra = relRank(a), rb = relRank(b);
    if (ra !== rb) return ra < rb ? -1 : 1;
    return ra === 0 ? null : 0;
  };
  rt.lt = (a, b) => { const r = rankRel(a, b); if (r !== null) return r < 0; const p = relPair(a, b); return p[0] < p[1]; };
  rt.gt = (a, b) => { const r = rankRel(a, b); if (r !== null) return r > 0; const p = relPair(a, b); return p[0] > p[1]; };
  rt.lte = (a, b) => { const r = rankRel(a, b); if (r !== null) return r <= 0; const p = relPair(a, b); return p[0] <= p[1]; };
  rt.gte = (a, b) => { const r = rankRel(a, b); if (r !== null) return r >= 0; const p = relPair(a, b); return p[0] >= p[1]; };

  // ---- PHP arithmetic ----
  rt.sub = (a, b) => {
    const p = arithOperands('-', a, b);
    return lwNumericBinary('-', p[0], p[1]);
  };
  rt.mul = (a, b) => {
    const p = arithOperands('*', a, b);
    return lwNumericBinary('*', p[0], p[1]);
  };
  rt.div = (a, b) => {
    const p = arithOperands('/', a, b);
    // PHP's DivisionByZeroError (the class name reaches the 500).
    if (p[1] === 0 || p[1] === 0n) throw rt.newError('DivisionByZeroError', 'Division by zero');
    return lwNumericBinary('/', p[0], p[1]);
  };
  rt.mod = (a, b) => {
    const p = arithOperands('%', a, b);
    const divisor = typeof p[1] === 'bigint' ? p[1] : Math.trunc(p[1]);
    if (divisor === 0 || divisor === 0n) throw rt.newError('DivisionByZeroError', 'Modulo by zero');
    return lwNumericBinary('%', p[0], p[1]);
  };
  rt.pow = (a, b) => {
    const p = arithOperands('**', a, b);
    return lwNumericBinary('**', p[0], p[1]);
  };

  // ---- null coalescing ----
  rt.coalesce = (a, b) => (a === null || a === undefined ? b : a);
  rt.coalesceAssign = (get, set, val) => { const cur = get(); if (cur === null || cur === undefined) set(val); return get(); };

  // ---- match (strict) ----
  rt.match = (v, ...arms) => {
    let dflt;
    for (const a of arms) {
      const conds = a[0], body = a[1];
      if (conds === null) { dflt = body; continue; }
      for (const c of conds) if (rt.strictEq(v, c, false, false)) return body();
    }
    if (dflt) return dflt();
    throw new Error('match: unhandled value');
  };

  // ---- foreach over PHP arrays/objects ----
  // A Collection (Illuminate\Collections\Collection): the items live in
  // `items` and the iteration yields them (Collection::getIterator()).
  const isCollection = (v) => v !== null && typeof v === 'object' && v[IS_COLLECTION] === true;
  // The spread (`[...$a]`): the VALUES of the array, in order (PHP drops the
  // keys - the spread builds a list).
  rt.spread = (src) => {
    if (Array.isArray(src)) return src.slice();
    if (typeof src === 'object' && src !== null) {
      if (Array.isArray(src.__items)) return src.__items.slice();
      // A Collection spreads its ITEMS (PHP: [...collect([1,2])] => [1,2] -
      // Illuminate\Collections\Collection::getIterator()).
      if (isCollection(src)) return src.items.slice();
      return Object.keys(src).map((k) => src[k]);
    }
    // PHP: "Only arrays and Traversables can be unpacked" - a scalar or null
    // is a fatal Error, not a silent one-element list.
    const err = new Error('Only arrays and Traversables can be unpacked');
    err.name = 'Error';
    err.phpClass = 'Error';
    throw err;
  };
  // A string offset (`$s[-1]`): PHP 7.1+ counts from the end (a negative
  // offset), the positive ones from the start.
  rt.strOffset = (s, offset) => {
    const str = String(s == null ? '' : s);
    const off = Number(offset) || 0;
    const at = off < 0 ? str.length + off : off;
    if (at < 0 || at >= str.length) return '';
    return str[at];
  };
  rt.entries = (src) => {
    // A paginator (and a Collection) iterate their items, not their fields.
    if (src && typeof src === 'object' && Array.isArray(src.__items)) {
      return src.__items.map((v, i) => [i, v]);
    }
    // A Collection (Illuminate\Collections\Collection::getIterator()): the
    // ITEMS, keyed by their position - not the fields of the wrapper.
    if (isCollection(src)) {
      return src.items.map((v, i) => [i, v]);
    }
    if (src && typeof src === 'object') {
      const keyOf = (k) => (/^\d+$/.test(k) ? Number(k) : k);
      return rt.phpKeys(src).map((k) => [keyOf(k), src[k]]);
    }
    return [];
  };

  // ---- type predicates ----
  const isNum = (v) =>
    typeof v === 'bigint' ||
    (typeof v === 'number' && !Number.isNaN(v)) ||
    (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)));
  rt.is_null = (v) => v === null || v === undefined;
  rt.is_bool = (v) => typeof v === 'boolean';
  rt.is_int = (v) => typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));
  rt.is_float = (v) => typeof v === 'number' && !Number.isInteger(v);
  rt.is_string = (v) => typeof v === 'string';
  rt.is_array = isPhpArray;
  rt.is_object = isPhpObject;
  rt.is_numeric = isNum;
  rt.is_callable = (v) => typeof v === 'function';
  // PHP: is_countable() is true for an array and for a Countable object; a
  // stdClass is not countable. (A kernel class instance is left true - the
  // runtime does not track Countable).
  rt.is_countable = (v) => Array.isArray(v) || (isObj(v) && v.__lwObject !== true);
  rt.is_boolean = rt.is_bool;
  rt.is_integer = rt.is_int;
  rt.is_long = rt.is_int;
  rt.is_double = rt.is_float;
  rt.is_real = rt.is_float;

  // ---- numbers ----
  rt.abs = (v) => {
    if (typeof v !== 'bigint') return Math.abs(Number(v));
    if (v === LW_INT64_MIN_BIG) return Math.abs(Number(v)); // PHP abs(PHP_INT_MIN) is float
    return v < 0n ? -v : v;
  };
  // PHP 8.3's weak scalar coercion for round()'s int $precision/$mode:
  // numeric strings (and bool/null) coerce, anything else is a TypeError with
  // PHP's message. Fractional floats truncate (PHP emits a deprecation).
  const phpRoundIntArg = (v, argNo, name) => {
    if (v === null || v === undefined) return 0;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        const err = new TypeError(
          `round(): Argument #${argNo} (${name}) must be of type int, ${phpTypeName(v)} given`
        );
        err.phpClass = 'TypeError';
        throw err;
      }
      return Math.trunc(v);
    }
    if (typeof v === 'string' && PHP_NUMERIC_STRING.test(v)) return Math.trunc(Number(v));
    const err = new TypeError(
      `round(): Argument #${argNo} (${name}) must be of type int, ${phpTypeName(v)} given`
    );
    err.phpClass = 'TypeError';
    throw err;
  };
  const phpRoundNumberArg = (v) => {
    if (typeof v === 'number') return v;
    if (typeof v === 'bigint') return Number(v);
    if (v === null || v === undefined) return 0;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'string' && PHP_NUMERIC_STRING.test(v)) return Number(v);
    const err = new TypeError(
      'round(): Argument #1 ($num) must be of type int|float, ' + phpTypeName(v) + ' given'
    );
    err.phpClass = 'TypeError';
    throw err;
  };
  rt.round = (v, places, mode) => {
    const p = places === undefined ? 0 : phpRoundIntArg(places, 2, '$precision');
    const m = mode === undefined ? PHP_ROUND_HALF_UP : phpRoundIntArg(mode, 3, '$mode');
    return phpRound(phpRoundNumberArg(v), p, m);
  };
  rt.floor = (v) => Math.floor(Number(v));
  rt.ceil = (v) => Math.ceil(Number(v));
  rt.intval = (v, base) => phpIntval(v, base);
  // PHP's unary plus: numeric conversion with PHP 8's TypeError for a
  // non-numeric string, array or object (compiled as `* int` by PHP - the
  // error text carries that operator).
  rt.neg = (v, isFloat = false) => {
    if (typeof v === 'bigint') return lwInt64ArithResult(-v);
    const n = rt.plus(v);
    if (typeof n === 'bigint') return lwInt64ArithResult(-n);
    const r = -n;
    if (Object.is(r, -0)) return isFloat ? -0 : 0;
    return r;
  };
  rt.plus = (v) => {
    if (typeof v === 'bigint' || typeof v === 'number') return v;
    if (v === null || v === undefined || v === false) return 0;
    if (v === true) return 1;
    if (typeof v === 'string') {
      const n = phpNum(v);
      if (typeof n === 'number' && Number.isNaN(n)) {
        throw new TypeError('Unsupported operand types: string * int');
      }
      return n;
    }
    throw new TypeError('Unsupported operand types: ' + phpTypeName(v) + ' * int');
  };
  rt.floatval = (v) => {
    if (typeof v === 'number') return v;
    const m = String(v == null ? '' : v).trim().match(/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/);
    return m ? parseFloat(m[0]) : 0;
  };
  const maxMin = (dir, a) => {
    const vals = a.length === 1 && Array.isArray(a[0]) ? a[0] : a;
    // PHP 8's max()/min() (ext/standard/array.c): the comparison is the
    // standard `<`/`>` - numeric when BOTH operands are numeric, else a string
    // compare - so `Number()` answered 'a' for `max(['a','b'])` (NaN compares
    // false, the first element stuck) where PHP answers 'b', and an EMPTY list
    // answered `undefined` where PHP throws ValueError (a fatal error, i.e. a
    // Laravel 500).
    if (vals.length === 0) {
      const err = new Error((dir > 0 ? 'max' : 'min') + '(): Argument #1 ($value) must contain at least one element');
      err.name = 'ValueError';
      err.phpClass = 'ValueError';
      throw err;
    }
    let best = vals[0];
    for (let i = 1; i < vals.length; i++) {
      const v = vals[i];
      if (dir > 0 ? rt.gt(v, best) : rt.lt(v, best)) best = v;
    }
    return best;
  };
  rt.max = (...a) => maxMin(1, a);
  rt.min = (...a) => maxMin(-1, a);

  // ---- strings (continued) ----
  // PHP's trim()/ltrim()/rtrim() share one charlist parser (php_charmask,
  // ext/standard/string.c): the default charlist is " \t\n\r\0\x0B" — NOT
  // JavaScript's WhiteSpace+LineTerminator set — and an explicit charlist may
  // hold '..' ranges (`trim($s, 'a..z')`). A malformed range stays literal
  // (PHP also raises a warning the compiled rung cannot print).
  const PHP_WS = ' \t\n\r\u0000\u000B';
  const charMask = (chars) => {
    const set = new Set();
    const s = String(chars);
    for (let i = 0; i < s.length; i += 1) {
      if (s[i + 1] === '.' && s[i + 2] === '.' && i + 3 < s.length) {
        const from = s.charCodeAt(i);
        const to = s.charCodeAt(i + 3);
        if (from <= to) {
          for (let c = from; c <= to; c += 1) set.add(String.fromCharCode(c));
          i += 3;
          continue;
        }
      }
      set.add(s[i]);
    }
    return set;
  };
  const trimWith = (s, chars, dir) => {
    const mask = charMask(chars);
    const a = String(s == null ? '' : s).split('');
    let i = 0;
    let j = a.length;
    if (dir !== 'r') while (i < j && mask.has(a[i])) i += 1;
    if (dir !== 'l') while (j > i && mask.has(a[j - 1])) j -= 1;
    return a.slice(i, j).join('');
  };
  rt.trim = (s, chars) => trimWith(s, chars == null ? PHP_WS : chars, 'lr');
  rt.ltrim = (s, chars) => trimWith(s, chars == null ? PHP_WS : chars, 'l');
  rt.rtrim = (s, chars) => trimWith(s, chars == null ? PHP_WS : chars, 'r');
  // PHP 8.2+ ucwords($string, $separators = " \t\r\n\f\v"): byte-oriented.
  // Only ASCII a-z becomes A-Z; the separator argument is a SET OF BYTES (so a
  // multi-byte UTF-8 separator matches its individual bytes, as PHP does), and
  // the same default six whitespace bytes apply when the argument is omitted.
  // An explicit null separator is not the default (PHP coerces it to '').
  const UCWORDS_SEPARATORS = ' \t\r\n\f\v';
  rt.ucwords = (s, separators) => {
    const x = phpStrCast(s);
    const sepText = separators === undefined ? UCWORDS_SEPARATORS : phpStrCast(separators);
    const bytes = phpEncodeBytes(x);
    const sep = new Set(phpEncodeBytes(sepText));
    let replace = true;
    for (let i = 0; i < bytes.length; i += 1) {
      let b = bytes[i];
      if (replace && b >= 97 && b <= 122) b -= 32;
      bytes[i] = b;
      // PHP tests separator membership on the byte AFTER uppercasing it.
      replace = sep.has(b);
    }
    return phpDecodeBytes(bytes);
  };
  rt.strrev = (s) => String(s == null ? '' : s).split('').reverse().join('');
  // PHP 8's strpos()/strrpos() offset rules (ext/standard/string.c): a NEGATIVE
  // offset counts from the end (strpos('abca','a',-2) is 3, strpos('abc','a',
  // -1) is false), an offset past the haystack is a ValueError - and the old
  // code clamped a negative offset to 0 (`Number(off)|0` + JS indexOf), so it
  // answered 0 where PHP answers false, or searched the whole string.
  const phpOffset = (name, off, len) => {
    const n = off == null ? 0 : Number(off) | 0;
    if (n > len || -n > len) {
      const err = new Error(name + '(): Argument #3 ($offset) must be contained in argument #1 ($haystack)');
      err.name = 'ValueError';
      err.phpClass = 'ValueError';
      throw err;
    }
    return n;
  };
  rt.strpos = (h, n, off) => {
    const s = String(h == null ? '' : h);
    const raw = phpOffset('strpos', off, s.length);
    const start = raw < 0 ? s.length + raw : raw;
    const i = s.indexOf(String(n), start);
    return i < 0 ? false : i;
  };
  rt.strrpos = (h, n, off) => {
    const s = String(h == null ? '' : h);
    const needle = String(n);
    const raw = phpOffset('strrpos', off, s.length);
    if (raw >= 0) {
      // A zero/positive offset skips the first `$offset` bytes: the last
      // occurrence must not start before it (strrpos('abc','c',3) is false).
      const i = s.lastIndexOf(needle);
      return i < raw ? false : i;
    }
    // A negative offset skips the last `-$offset` bytes, so the needle's START
    // must be at or before `len + $offset` (strrpos('abca','a',-1) is 3,
    // strrpos('abca','a',-2) is 0 - the search region is shorter, not offset).
    const i = s.slice(0, s.length + raw + 1).lastIndexOf(needle);
    return i < 0 ? false : i;
  };
  // PHP 8's substr_count($h, $needle, $offset = 0, $length = null): the needle
  // cannot be empty (ValueError), a NEGATIVE offset counts from the end and a
  // NEGATIVE length excludes that many characters from the end, both must be
  // "contained in the haystack" (ValueError when not) - and the old code
  // ignored `$length` entirely and let a negative offset clamp to 0, so
  // substr_count('aaa','a',1,1) answered 2 where PHP answers 1.
  rt.substr_count = (h, n, off, len) => {
    const s = String(h == null ? '' : h);
    const needle = String(n);
    if (needle === '') {
      const err = new Error('substr_count(): Argument #2 ($needle) cannot be empty');
      err.name = 'ValueError';
      err.phpClass = 'ValueError';
      throw err;
    }
    const rawOff = phpOffset('substr_count', off, s.length);
    const start = rawOff < 0 ? s.length + rawOff : rawOff;
    let region = s.slice(start);
    if (len !== undefined && len !== null) {
      const l = Number(len) | 0;
      // The length must be contained in the REMAINING region (PHP 8 checks
      // `$offset + $length`, so -3 is fine at offset 1 of a 4-char haystack
      // only while it stays inside it).
      if (l > region.length || -l > region.length) {
        const err = new Error('substr_count(): Argument #4 ($length) must be contained in argument #1 ($haystack)');
        err.name = 'ValueError';
        err.phpClass = 'ValueError';
        throw err;
      }
      region = l < 0 ? region.slice(0, region.length + l) : region.slice(0, l);
    }
    let count = 0;
    let i = 0;
    for (;;) {
      const at = region.indexOf(needle, i);
      if (at < 0) break;
      count++;
      i = at + needle.length;
    }
    return count;
  };
  rt.strip_tags = (s) => String(s == null ? '' : s).replace(/<[^>]*>/g, '');
  rt.htmlspecialchars = (s) => (s == null ? '' : rt.e(s));

  // ---- json ----
  // The json_encode()/json_decode() flag engine is shared with the kernel
  // (kernel/php-json.mjs): Laravel's Collection::toJson($options),
  // JsonResource::toJson($options) and the plain json_encode() are all
  // `json_encode($v, $options)` - ONE implementation writes those bytes.
  // rt.json_encode() delegates; the depth/flag semantics live there.
  rt.json_encode = (v, flags, depth) => phpJsonEncodeWithFlags(normalizeStringKeyedArrays(v), flags, depth);
  // PHP's json_decode(): invalid JSON answers NULL (only a warning) unless
  // JSON_THROW_ON_ERROR is passed, which raises JsonException("Syntax error")
  // (ext/json/parser). `JSON.parse` throws on every invalid input, so the old
  // one-liner turned a controller's `json_decode($request->input('x'))` into an
  // uncaught SyntaxError (a 500) where PHP answered null - and `''` was one of
  // those inputs. The depth budget is PHP's too: `json_decode('[1]', true, 1)`
  // is NULL / JsonException("Maximum stack depth exceeded") because a container
  // costs a level (`json_decode('[]', true, 1)` is already NULL, probed on PHP
  // 8.3), while a scalar needs none, and `$depth <= 0` is a ValueError.
  // `assoc` does not change the JS shape (a plain object is this runtime's PHP
  // array - see the documented object/array ambiguity) EXCEPT for the marker:
  // `$assoc = false` (the default) answers stdClass values, which json_encode()
  // must print as objects (`{}` where the array shape would print `[]`), so
  // every nested object is tagged; `$assoc = true` keeps them untagged arrays.
  const jsonDecodeLevels = (v) => {
    if (v === null || typeof v !== 'object') return 0;
    let deepest = 0;
    for (const k of Object.keys(v)) {
      const d = jsonDecodeLevels(v[k]);
      if (d > deepest) deepest = d;
    }
    return 1 + deepest;
  };
  rt.json_decode = (s, assoc, depth, flags) => {
    const budget = depth === undefined || depth === null ? 512 : Number(depth);
    if (!(budget > 0)) {
      const err = new Error('json_decode(): Argument #3 ($depth) must be greater than 0');
      err.name = 'ValueError';
      err.phpClass = 'ValueError';
      throw err;
    }
    const throwOnError = Number(flags || 0) & JSON_THROW_ON_ERROR;
    let out;
    try {
      // PHP's reader (kernel/php-json-ordered.mjs), not `JSON.parse`: the
      // document's key ORDER survives in the non-enumerable `__lwOrder` marker
      // and an integer outside the JS safe range is LW006 - never a silently
      // rounded number. The depth budget and its messages stay this function's
      // own (probed on PHP 8.3), so the reader gets no depth authority.
      out = phpJsonDecodeOrdered(String(s == null ? '' : s), {
        text: true,
        depth: Number.MAX_SAFE_INTEGER,
        throwOnError: true,
      });
    } catch (e) {
      if (e.name !== 'JsonException') throw e; // LW006 / ValueError: loud
      if (throwOnError) {
        const err = new Error('Syntax error');
        err.name = 'JsonException';
        err.phpClass = 'JsonException';
        throw err;
      }
      return null;
    }
    if (jsonDecodeLevels(out) + 1 > budget) {
      if (throwOnError) {
        const err = new Error('Maximum stack depth exceeded');
        err.name = 'JsonException';
        err.phpClass = 'JsonException';
        throw err;
      }
      return null;
    }
    // `$assoc = false` (the default) answers stdClass values; tag them so a
    // later json_encode() prints `{}`/`{"0":..}` rather than the array shape.
    return assoc ? out : tagPhpObjectDeep(out);
  };

  // ---- more array helpers ----
  // PHP's array_sum(): each value is cast the way a numeric context does -
  // bool -> 0/1, a numeric (or leading-numeric) string -> its number, and a
  // null/array/object contributes 0 (`array_sum([[1]])` is 0, probed).
  rt.array_sum = (arr) =>
    arrValues(arr).reduce((s, x) => lwNumericBinary('+', s, phpSumValue(x)), 0);
  function phpSumValue(x) {
    if (typeof x === 'number') return x;
    if (typeof x === 'bigint') return x;
    if (typeof x === 'boolean') return x ? 1 : 0;
    if (typeof x === 'string') {
      const n = phpNum(x);
      return typeof n === 'number' && Number.isNaN(n) ? 0 : n;
    }
    return 0;
  };
  rt.array_slice = (arr, offset, length) => {
    requireArrayArg('array_slice', 1, 'array', 'array', arr);
    const a = arrValues(arr);
    const off = Number(offset) | 0;
    const o = off < 0 ? Math.max(a.length + off, 0) : off;
    if (length === undefined || length === null) return a.slice(o);
    // A negative length is an END OFFSET measured from the end of the array,
    // not a negative count: array_slice([1,2,3], 0, -1) answers [1,2].
    const len = Number(length) | 0;
    if (len < 0) return a.slice(o, Math.max(0, a.length + len));
    return a.slice(o, o + len);
  };
  rt.array_reverse = (arr) => {
    requireArrayArg('array_reverse', 1, 'array', 'array', arr);
    // PHP reverses the KEY/VALUE pairs: string keys survive, integer keys are
    // reindexed (the default preserve_keys=false), and the non-enumerable
    // marker keeps a mixed-key result in PHP order.
    const pairs = [];
    for (const k of rt.phpKeys(arr)) pairs.push([phpArrayKey(k), arr[k]]);
    pairs.reverse();
    const reindexed = [];
    let next = 0;
    for (const [k, v] of pairs) {
      reindexed.push([typeof k === 'number' ? next++ : k, v]);
    }
    if (reindexed.every(([k], i) => k === i)) return reindexed.map(([, v]) => v);
    return rt.assoc(reindexed);
  };
  rt.array_unique = (arr) => {
    const out = [];
    for (const v of arrValues(arr)) if (!out.some((x) => phpToStr(x) === phpToStr(v))) out.push(v);
    return out;
  };
  rt.array_count_values = (arr) => {
    const o = {};
    for (const v of arrValues(arr)) {
      const k = phpToStr(v);
      o[k] = (o[k] || 0) + 1;
    }
    return o;
  };
  rt.array_flip = (arr) => {
    requireArrayArg('array_flip', 1, 'array', 'array', arr);
    const o = {};
    const order = [];
    if (isObj(arr)) for (const k of rt.phpKeys(arr)) {
      // Values become keys (PHP canonicalizes them like any array key: '01'
      // stays a string, '-1' becomes int -1); the old key becomes the value.
      const key = String(phpArrayKey(phpToStr(arr[k])));
      if (!Object.prototype.hasOwnProperty.call(o, key)) order.push(key);
      o[key] = phpArrayKey(k);
    }
    Object.defineProperty(o, '__lwOrder', { value: order, enumerable: false });
    return o;
  };
  // PHP's array_filter(): the surviving items KEEP their keys (a list with a
  // gap encodes as an object - not reindexed), the default predicate is
  // PHP truthiness ('' / '0' / 0 / null / [] are dropped - JS `!!` would keep
  // "0"), and ARRAY_FILTER_USE_KEY (mode 2) / ARRAY_FILTER_USE_BOTH (mode 1)
  // change the callback's arguments. The result is built as an order-marked
  // object so rt.phpKeys/the encoder keep PHP's insertion order and emit a
  // JSON array when the keys turn out to be 0..n-1.
  rt.array_filter = (arr, cb, mode) => {
    const keys = isObj(arr) ? rt.phpKeys(arr) : [];
    const out = {};
    const order = [];
    for (const k of keys) {
      const v = arr[k];
      const phpKey = phpArrayKey(k);
      let keep;
      if (typeof cb === 'function') {
        if (mode === 2) keep = rt.truthy(cb(phpKey));
        else if (mode === 1) keep = rt.truthy(cb(v, phpKey));
        else keep = rt.truthy(cb(v));
      } else {
        keep = rt.truthy(v);
      }
      if (keep) {
        order.push(String(k));
        out[k] = v;
      }
    }
    Object.defineProperty(out, '__lwOrder', { value: order, enumerable: false });
    return out;
  };
  // PHP's array_map(): with exactly ONE array the keys are preserved (a list
  // returns a list, an assoc array returns an assoc array of the same keys);
  // with TWO OR MORE arrays the keys are dropped (a list) and the shorter
  // arrays are padded with null. A `null` callback (the zip form) returns the
  // tuples. The old `arrValues(...).map()` dropped every key and reindexed.
  rt.array_map = (cb, ...arrs) => {
    if (arrs.length <= 1) {
      const a = arrs[0];
      if (Array.isArray(a)) return a.map((v) => (cb ? cb(v) : v));
      if (isObj(a)) {
        const out = {};
        const order = [];
        for (const k of rt.phpKeys(a)) {
          order.push(String(k));
          out[k] = cb ? cb(a[k]) : a[k];
        }
        Object.defineProperty(out, '__lwOrder', { value: order, enumerable: false });
        return out;
      }
      return [];
    }
    const lists = arrs.map(arrValues);
    const n = lists.reduce((m, l) => Math.max(m, l.length), 0);
    const out = [];
    for (let i = 0; i < n; i += 1) {
      const vals = lists.map((l) => (i < l.length ? l[i] : null));
      out.push(cb ? cb(...vals) : vals);
    }
    return out;
  };

  rt.str = phpStrCast;
  rt.strval = phpStrCast;
  rt.optional = (value, cb = null) => {
    if (typeof cb === 'function') return value == null ? null : cb(value);
    if (value == null) {
      const fn = () => null;
      fn.toString = () => '';
      fn.valueOf = () => null;
      return new Proxy(fn, {
        get(t, prop) {
          if (prop === 'toString' || prop === 'valueOf' || prop === Symbol.toPrimitive) return t[prop];
          return fn;
        },
      });
    }
    return value;
  };

  rt.number_format = (n, dec = 0, dp = '.', ts = ',') => {
    const decimals = Number.isFinite(Number(dec)) ? Math.trunc(Number(dec)) : 0;
    const dpStr = dp === undefined || dp === null ? '.' : String(dp);
    const tsStr = ts === undefined || ts === null ? ',' : String(ts);
    const isExactInt =
      typeof n === 'bigint' ||
      (typeof n === 'number' && Number.isSafeInteger(n) && !Object.is(n, -0));
    if (isExactInt) {
      let bi = typeof n === 'bigint' ? n : BigInt(n);
      const neg = bi < 0n;
      let abs = neg ? -bi : bi;
      let d = decimals;
      if (d < 0) {
        const factor = 10n ** BigInt(-d);
        const q = abs / factor;
        const rem = abs % factor;
        abs = (rem * 2n >= factor ? q + 1n : q) * factor;
        d = 0;
      }
      const digits = abs.toString();
      const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, tsStr);
      return (neg ? '-' : '') + grouped + (d > 0 ? dpStr + '0'.repeat(d) : '');
    }
    const x = Number(n);
    const s = Math.abs(x).toFixed(Math.max(0, decimals));
    const [ip, fp] = s.split('.');
    const grouped = ip.replace(/\B(?=(\d{3})+(?!\d))/g, tsStr);
    return (x < 0 ? '-' : '') + grouped + (fp ? dpStr + fp : '');
  };
  rt.nl2br = (s) => String(s == null ? '' : s).replace(/\r\n|\r|\n/g, '<br />\n');

  // ---- Collection wrapper (rt.collect) ----
  // ONE Collection for the whole edge: the kernel's (probed against Laravel,
  // kernel/collections.mjs). The runtime used to carry a private subset here,
  // so `collect()` inside a compiled route and inside a view were two
  // different classes with two different answers (the inline one had no
  // groupBy/keyBy/where, and its implode()/chunk() disagreed with Laravel).
  rt.collect = (arr) => new Collection(arr == null ? [] : normalizeStringKeyedArrays(arr));
  // `Collection::wrap($value)` is NOT `collect($value)`: wrap() applies
  // Arr::wrap (a non-array becomes ONE item), while collect() runs
  // getArrayableItems() (an Arrayable becomes its attributes).
  rt.collectionWrap = (value) => Collection.wrap(value);
  rt.Collection = Collection;
  // `mapInto(SomeModel::class)`/`pipeInto(SomeModel::class)`: `SomeModel::class`
  // compiles to the FQCN STRING (only a registered model can be named at the
  // edge), and a compiled class is built by the registry - its constructor
  // takes the dependency bundle, not the plain arguments.
  Collection.__lwNewClass = (fqcn, args) => rt.newClass(fqcn, args);

  // ---- rt.now() minimal Carbon stub ----
  //
  // Laravel sets PHP's default timezone from `config('app.timezone')` and every
  // Carbon date renders in it, so a date in a body is the APP's local time -
  // not UTC. The shared PHP date() formatter (kernel/date-format.mjs) backs
  // both this stub and the model's date values, so `format('c')`, `T`, `u`,
  // `translatedFormat()` and `toIso8601String()` agree everywhere.
  const APP_TZ = String(configCtx['app.timezone'] || 'UTC');
  const APP_LOCALE = String(configCtx['app.locale'] || 'en');
  setModelTimezone(APP_TZ);
  setModelLocale(APP_LOCALE);
  setModelClock(() => clockNow().ms);

  function dateArgToMs(value) {
    if (value && typeof value === 'object') {
      if (value._d instanceof Date) return value._d.getTime();
      if (typeof value.valueOf === 'function') {
        const v = value.valueOf();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      }
      if (typeof value.toJSON === 'function') {
        const parsed = Date.parse(value.toJSON());
        if (!Number.isNaN(parsed)) return parsed;
      }
    }
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number') return value * 1000;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return Number(value);
  }

  function makeCarbon(date, tz = APP_TZ, micro = null) {
    const d = new Date(date.getTime());
    let us = micro == null
      ? (((d.getTime() % 1000) + 1000) % 1000) * 1000
      : ((Number(micro) % 1000000) + 1000000) % 1000000;
    const currentMs = () => d.getTime();
    const api = {
      _d: d,
      _tz: tz,
      format(fmt) {
        return formatPhpDate(currentMs(), fmt, tz, us);
      },
      toDateString() {
        return formatPhpDate(currentMs(), 'Y-m-d', tz);
      },
      toDateTimeString() {
        return formatPhpDate(currentMs(), 'Y-m-d H:i:s', tz);
      },
      toString() {
        return api.toDateTimeString();
      },
      toJSON() {
        return isoUtcMicro(currentMs(), us);
      },
      jsonSerialize() {
        return api.toJSON();
      },
      toIso8601String() {
        return iso8601WithOffset(currentMs(), tz);
      },
      get timezoneName() {
        return tz;
      },
      getTimezone() {
        return tz;
      },
      get timestamp() {
        return Math.floor(currentMs() / 1000);
      },
      getTimestamp() {
        return Math.floor(currentMs() / 1000);
      },
      addDays(n) {
        const k = Number(n);
        const whole = Math.trunc(k);
        const cur = currentMs();
        const p = zonePartsIn(cur, tz);
        const sourceOffset = zoneOffsetSeconds(cur, tz);
        const subMs = (((cur % 1000) + 1000) % 1000);
        d.setTime(
          wallClockToUtcMs(p.Y, p.m, p.d + whole, p.H, p.i, p.s, tz, sourceOffset) +
            subMs +
            Math.round((k - whole) * 86400000)
        );
        return api;
      },
      subDays(n) {
        return api.addDays(-Number(n));
      },
      addHours(n) {
        d.setTime(currentMs() + Number(n) * 3600000);
        return api;
      },
      subHours(n) {
        return api.addHours(-Number(n));
      },
      startOfDay() {
        const p = zonePartsIn(currentMs(), tz);
        d.setTime(wallClockToUtcMs(p.Y, p.m, p.d, 0, 0, 0, tz));
        us = 0;
        return api;
      },
      endOfMonth() {
        const p = zonePartsIn(currentMs(), tz);
        const lastDay = new Date(Date.UTC(p.Y, p.m, 0)).getUTCDate();
        d.setTime(wallClockToUtcMs(p.Y, p.m, lastDay, 23, 59, 59, tz));
        us = 999999;
        return api;
      },
      diffForHumans(other = null, options = null) {
        let otherMs;
        let explicit = false;
        if (other === null || other === undefined) {
          otherMs = clockNow().ms;
        } else {
          explicit = true;
          otherMs = dateArgToMs(other);
        }
        const locale = (options && typeof options === 'object' && options.locale) || api._locale || APP_LOCALE;
        return diffForHumansPhp(currentMs(), otherMs, tz, locale, explicit);
      },
      copy() {
        const next = makeCarbon(new Date(currentMs()), tz, us);
        if (api._locale) next.locale(api._locale);
        return next;
      },
      clone() {
        return api.copy();
      },
      locale(next) {
        const l = String(next ?? '').toLowerCase().split(/[_-]/)[0];
        if (l) api._locale = l;
        return api;
      },
      translatedFormat(fmt) {
        return translatedFormatPhpDate(currentMs(), fmt, tz, api._locale || APP_LOCALE, us);
      },
      valueOf() {
        return currentMs();
      },
    };
    return api;
  }
  rt.now = () => {
    const c = clockNow();
    return makeCarbon(new Date(c.ms), APP_TZ, c.micro);
  };
  // `today()` is midnight in the APP's timezone (Carbon::today() uses the
  // default zone), so the UTC instant is the zone's midnight converted back.
  rt.today = () => {
    const c = clockNow();
    const p = zonePartsIn(c.ms, APP_TZ);
    return makeCarbon(new Date(wallClockToUtcMs(p.Y, p.m, p.d, 0, 0, 0, APP_TZ)), APP_TZ, 0);
  };

  // ---- controller runtime (view data, models, responses) ----
  // rt.var reads runtime view data (injected by controller renders). When no data is
  // present the value is `undefined` — byte-identical to pre-data-injection behavior.
  const dataCtx = (opts && opts.data && typeof opts.data === 'object') ? opts.data : {};

  // Blade's compiled @foreach bookkeeping calls $__env->addLoop() /
  // incrementLoopIndices() / getLastLoop() / popLoop(). Provide a per-rt loop
  // stack that mirrors Illuminate\View\Concerns\ManagesLoops so compiled views
  // with loops render at runtime.
  //
  // The same object carries the **sections** (Illuminate\View\Concerns\ManagesLayouts):
  // a layout is a compiled view that yields the sections of the view that
  // extends it. The env is SHARED with the nested renders (the layout is
  // rendered with the same env), so the sections it yields are the ones the
  // child view pushed.
  const loopsStack = [];
  const sections = {};
  const sectionStack = [];
  const ownEnv = {
    addLoop(dataSrc) {
      let length = null;
      if (Array.isArray(dataSrc)) length = dataSrc.length;
      else if (dataSrc instanceof Map) length = dataSrc.size;
      // A Collection is countable (Illuminate\View\Concerns\ManagesLoops:25 -
      // count($collection) is the number of the items).
      else if (isCollection(dataSrc)) length = dataSrc.items.length;
      else if (dataSrc && typeof dataSrc === 'object') {
        length = typeof dataSrc.length === 'number' ? dataSrc.length : Object.keys(dataSrc).length;
      }
      const parent = loopsStack.length ? { ...loopsStack[loopsStack.length - 1] } : null;
      loopsStack.push({
        iteration: 0,
        index: 0,
        remaining: length,
        count: length,
        first: true,
        last: length === null ? null : length === 1,
        odd: false,
        even: true,
        depth: loopsStack.length + 1,
        parent,
      });
    },
    incrementLoopIndices() {
      const loop = loopsStack[loopsStack.length - 1];
      if (!loop) return;
      const iteration = loop.iteration;
      loop.iteration = iteration + 1;
      loop.index = iteration;
      loop.first = iteration === 0;
      loop.odd = !loop.odd;
      loop.even = !loop.even;
      const hasCount = loop.count !== null && loop.count !== undefined;
      loop.remaining = hasCount ? loop.remaining - 1 : null;
      loop.last = hasCount ? iteration === loop.count - 1 : null;
    },
    popLoop() {
      loopsStack.pop();
    },
    getLastLoop() {
      return loopsStack.length ? loopsStack[loopsStack.length - 1] : null;
    },
    getLoopStack() {
      return loopsStack;
    },
    // ---- the sections (a layout yields them) ----
    // Illuminate\View\Concerns\ManagesLayouts: startSection($name, $content)
    // with a content sets the section; without one it captures the output
    // until stopSection().
    startSection(name, content) {
      const key = String(name);
      if (content !== null && content !== undefined) {
        // Illuminate\View\Concerns\ManagesLayouts:53 - the inline content is
        // escaped (e($content)). The captured block (@section ... @endsection)
        // is raw (stopSection() keeps the output as it is).
        sections[key] = rt.e(content);
        return;
      }
      sectionStack.push({ name: key, buffer: '' });
    },
    stopSection() {
      const s = sectionStack.pop();
      if (s) sections[s.name] = s.buffer;
    },
    yieldContent(name, fallback) {
      const key = String(name);
      if (Object.prototype.hasOwnProperty.call(sections, key)) return sections[key];
      // Illuminate\View\Concerns\ManagesLayouts:157 - the default is escaped
      // (e($default)).
      return fallback === null || fallback === undefined ? '' : rt.e(fallback);
    },
    hasSection(name) {
      return Object.prototype.hasOwnProperty.call(sections, String(name));
    },
    // The echo of a view that is capturing a section goes into the section.
    capturing() {
      return sectionStack.length > 0;
    },
    capture(text) {
      if (!sectionStack.length) return;
      sectionStack[sectionStack.length - 1].buffer += String(text);
    },
    // `make($view, $data)->render()` — the layout the view extends.
    make(name, data) {
      return {
        render: () => {
          const rendered = rt.view(String(name), data || {});
          if (rendered && typeof rendered.then === 'function') {
            return rendered.then((r) => (r && r.body != null ? String(r.body) : ''));
          }
          return rendered && rendered.body != null ? String(rendered.body) : '';
        },
      };
    },
  };

  // The env is shared with the nested renders (a layout is rendered with the
  // env of the view that extends it) — the sections travel with it.
  const bladeEnv = (opts && opts.env) || ownEnv;

  rt.var = (k) => {
    if (Object.prototype.hasOwnProperty.call(dataCtx, k)) return dataCtx[k];
    if (k === '__env') return bladeEnv;
    return undefined;
  };

  // rt.vars(): the variables a compiled view sees (PHP's get_defined_vars()):
  // the data it was given + the locals the view set itself.
  rt.vars = (locals) => {
    const out = Object.assign({}, dataCtx);
    if (locals && typeof locals === 'object') {
      for (const k of Object.keys(locals)) {
        if (locals[k] !== undefined) out[k] = locals[k];
      }
    }
    return out;
  };

  // rt.array_diff_key($a, $b) — the keys of $a that $b does not have.
  rt.array_diff_key = (a, b) => {
    const out = {};
    if (!a || typeof a !== 'object') return out;
    for (const k of Object.keys(a)) {
      if (b && Object.prototype.hasOwnProperty.call(b, k)) continue;
      out[k] = a[k];
    }
    return out;
  };

  // rt.prop: PHP `->` property access on models (attributes via get()), plain
  // objects and arrays. Missing values become null (PHP null-ish read).
  rt.prop = (obj, key) => {
    if (obj === null || obj === undefined) return null;
    if (obj instanceof Promise) {
      throw new Error('unresolved promise — await the query in a single chain before reading ->' + key);
    }
    if (typeof obj.get === 'function' && obj.attributes && typeof obj.attributes === 'object') {
      const v = obj.get(key);
      return v === undefined ? null : v;
    }
    if (typeof obj === 'object') return obj[key] === undefined ? null : obj[key];
    return null;
  };
  // A view's `$model->relation` property read (Blade carries no type info, so
  // the compiler emits this for every property read in a view). Eloquent's
  // getAttribute() answers attributes/casts/accessors first and lazy-loads a
  // declared relation when the key is not an attribute. A plain object keeps
  // rt.prop()'s semantics.
  rt.viewProp = async (obj, key) => {
    if (obj === null || obj === undefined) return null;
    if (obj instanceof Promise || Object.prototype.toString.call(obj) === '[object Promise]') {
      throw new Error('unresolved promise — await the query in a single chain before reading ->' + key);
    }
    if (typeof obj.get === 'function' && obj.attributes && typeof obj.attributes === 'object') {
      const ctor = obj.constructor;
      const relations = ctor && ctor.relations;
      if (relations && Object.prototype.hasOwnProperty.call(relations, key)) {
        const hasAttr = Object.prototype.hasOwnProperty.call(obj.attributes, key);
        const casts = ctor.casts && typeof ctor.casts === 'object' ? ctor.casts : null;
        const hasCast = !!casts && Object.prototype.hasOwnProperty.call(casts, key);
        const accessorName =
          'get' +
          String(key)
            .replace(/(^|_)([A-Za-z0-9])/g, (_, __, ch) => ch.toUpperCase()) +
          'Attribute';
        const hasAccessor = typeof obj[accessorName] === 'function';
        if (!hasAttr && !hasCast && !hasAccessor) {
          return rt.modelRelation(obj, key);
        }
      }
    }
    return rt.prop(obj, key);
  };
  // `$a?->b` — the nullsafe property read. A null/undefined receiver answers
  // null; the chain's LATER `->` links then propagate it (rt.prop(null, k)
  // answers null), which is PHP's whole-chain short-circuit.
  rt.nsprop = (obj, key) => (obj === null || obj === undefined ? null : rt.prop(obj, key));
  rt.nsviewProp = (obj, key) => (obj === null || obj === undefined ? null : rt.viewProp(obj, key));
  // `$a?->m(args)` — the nullsafe method call. A null/undefined receiver
  // answers null; a real method is invoked against its own receiver.
  rt.nsmethod = (obj, name, args) => {
    if (obj === null || obj === undefined) return null;
    const fn = obj[name];
    return typeof fn === 'function' ? fn.apply(obj, args) : null;
  };
  // `(object) $x` — PHP's cast to stdClass (probed on PHP 8.3). A list becomes
  // an object keyed by the stringified indices; an object (a model, a
  // stdClass, an assoc array) is answered AS-IS (PHP's identity for an
  // object); null becomes the empty object; a scalar wraps under `scalar`.
  rt.objectCast = (v) => {
    // The result is a PHP stdClass, not a PHP array: json_encode() must answer
    // `{}` (never `[]`) and `{"0":..,"1":..}` for a list. The marker travels
    // with the value (kernel/php-json.mjs).
    if (v === null || v === undefined) return tagPhpObject({});
    if (Array.isArray(v)) {
      const out = {};
      for (let i = 0; i < v.length; i += 1) out[String(i)] = v[i];
      return tagPhpObject(out);
    }
    if (typeof v === 'object') return tagPhpObject(v);
    return tagPhpObject({ scalar: v });
  };

  // rt.propSet: PHP `$model->attribute = $value` (Eloquent::setAttribute). The
  // Model#set() path applies the casts (and the `hashed` cast hashes at
  // set-time, like Eloquent); plain objects/arrays get a plain assignment.
  rt.propSet = (obj, key, value) => {
    if (obj === null || obj === undefined) {
      throw new Error('cannot set ->' + key + ' on null');
    }
    if (typeof obj.set === 'function' && obj.attributes && typeof obj.attributes === 'object') {
      obj.set(key, value);
      return value;
    }
    if (typeof obj === 'object') {
      obj[key] = value;
      return value;
    }
    throw new Error('cannot set ->' + key + ' on ' + typeof obj);
  };

  const statusErr = (status, message) => {
    const e = new Error(message == null ? '' : String(message));
    e.status = Number(status) || 500;
    return e;
  };
  rt.statusErr = statusErr;
  // Laravel's abort($code) with no message throws NotFoundHttpException('') /
  // HttpException($code, ''), and Handler::convertExceptionToArray() (non-debug)
  // answers `['message' => $e->getMessage()]` = '' — the JSON body is
  // `{"message": ""}` (EMPTY), probed on Laravel 13.37: abort(404/403/422/500)
  // each render `{\n    "message": ""\n}`. The old default 'HTTP ' + code put a
  // message where Laravel answers none, so the compiled JSON diverged. Default
  // to '' so errorResponse()'s `e.message ? ... : 'HTTP ' + status` falls through
  // to '' for the JSON body, exactly like Laravel; an explicit message still wins.
  rt.abort = (code, message) => { throw statusErr(code, message == null ? '' : String(message)); };
  // Laravel's abort_if()/abort_unless(): they answer null unless they abort.
  rt.abortIf = (condition, code, message) => {
    if (condition) rt.abort(code, message);
    return null;
  };
  rt.abortUnless = (condition, code, message) => {
    if (!condition) rt.abort(code, message);
    return null;
  };
  rt.errorResponse = (e) => {
    const status = (e && e.status) || 500;
    // `e.message` present but EMPTY (an `abort(404)` with no message) must stay
    // '' — Laravel renders that as `{"message": ""}` (probed on Laravel 13.37).
    // Only a truly ABSENT message (an exception that never set one) falls back to
    // 'HTTP ' + status. `e.message !== undefined && !== null` (NOT truthiness) is
    // what keeps the empty string from being replaced by the fallback.
    const message = e && e.message !== undefined && e.message !== null ? String(e.message) : 'HTTP ' + status;
    // Illuminate\Foundation\Exceptions\Handler::prepareJsonResponse(): an
    // expectsJson request gets the exception as JSON, and Laravel encodes it
    // with JSON_PRETTY_PRINT (4 spaces) - convertExceptionToArray() answers
    // `['message' => $e->getMessage()]` for an HTTP exception. The bytes are
    // PHP's (the slashes escaped), so the encoder is the kernel's.
    if (liveRequest && typeof liveRequest.expectsJson === 'function' && liveRequest.expectsJson()) {
      return {
        status,
        headers: { 'content-type': 'application/json' },
        body: '{\n    "message": ' + phpJsonEncode(message) + '\n}',
      };
    }
    return {
      status,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: message,
    };
  };
  // PHP's json_encode() honours JsonSerializable::jsonSerialize(): a Model
  // answers its toArray() (`{"id":1,"name":"a"}`) and an Eloquent Collection
  // answers an ARRAY of them. Without this the raw object reached the encoder
  // and threw "unsupported value (Function)" - a 500 where Laravel answers the
  // model's JSON.
  const jsonSerializable = (value) => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(jsonSerializable);
    // A kernel Collection: `toArray()` (its `toJSON()` is a JSON STRING, like
    // Laravel's toJson(), so it must not be used here).
    if (typeof value.toArray === 'function' && typeof value.all === 'function') {
      return value.toArray();
    }
    // A model: `toJSON()` is its toArray() (the kernel's own shape).
    if (typeof value.toJSON === 'function') return value.toJSON();
    // Any other JsonSerializable (`jsonSerialize()` - a paginator answers its
    // toArray(), which is the body `response()->json($paginator)` sends) or
    // Arrayable (`toArray()`).
    if (typeof value.jsonSerialize === 'function') return value.jsonSerialize();
    if (typeof value.toArray === 'function') return value.toArray();
    // A plain PHP array (an assoc array is a JS object here): PHP's
    // json_encode() recurses into it, so a Collection or a model nested in it
    // is serialised too. Without this `response()->json(['data' => $posts])` -
    // the most common JSON shape there is - threw "unsupported value".
    const out = {};
    // Own-property writes: a JSON key named "__proto__" is PHP DATA, and
    // `out[key] = ...` would run Object.prototype's setter instead, dropping
    // the key and mutating the rebuilt object's prototype.
    for (const key of Object.keys(value)) ownSet(out, key, jsonSerializable(value[key]));
    // Rebuilding a plain object must carry its non-enumerable PHP tags or the
    // encoder loses them: `__lwObject` (stdClass / InputBag / UploadedFile)
    // keeps an empty object `{}` instead of the empty PHP array `[]`, and the
    // PHP-array order marker keeps mixed integer/string key order (`__order`
    // is the request bags' equivalent in kernel/own-key.mjs). Both markers are
    // non-enumerable: a same-named enumerable data key is ordinary data.
    const hidden = (key) =>
      Object.prototype.hasOwnProperty.call(value, key) &&
      !Object.prototype.propertyIsEnumerable.call(value, key);
    if (value.__lwObject === true) tagPhpObject(out);
    const order =
      hidden('__lwOrder') && Array.isArray(value.__lwOrder)
        ? value.__lwOrder
        : hidden('__order') && Array.isArray(value.__order)
          ? value.__order
          : null;
    if (order) {
      Object.defineProperty(out, '__lwOrder', {
        value: order.slice(),
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return out;
  };
  rt.json = function (value, status) {
    // `json($data = [])`: no argument at all is an empty ARRAY ("[]"), while an
    // explicit null is Symfony's `$data ??= new \ArrayObject()` -> "{}"
    // (JsonResponse.php:47).
    const noArg = arguments.length === 0;
    return {
      status: Number(status) || 200,
      headers: { 'content-type': 'application/json' },
      // PHP's json_encode bytes: the slashes are escaped ("a\/b"), the
      // non-ASCII as \uXXXX (the surrogate pairs too). A plain JSON.stringify
      // would answer a different body (Laravel's bytes are the parity).
      body: noArg ? '[]' : value == null ? '{}' : phpJsonEncode(jsonSerializable(value)),
    };
  };
  // Laravel's Router::toResponse (Illuminate/Routing/Router.php:929-953): the
  // value a controller returns becomes the response - a string is the body
  // (text/html), an array or an object is JSON, null is an empty 200, and a
  // model that was just created answers 201.
  rt.toResponse = (value) => {
    // A response the controller already built (`view()`, `response()->json()`,
    // `redirect()`) passes through untouched - Laravel's prepareResponse does
    // the same with a Response instance.
    if (
      value && typeof value === 'object' && !Array.isArray(value) &&
      typeof value.status === 'number' && value.body !== undefined &&
      typeof value.toJSON !== 'function'
    ) {
      return value;
    }
    if (value === null || value === undefined) {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '' };
    }
    if (typeof value === 'string') {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: value };
    }
    // A resource returned from a controller: Laravel's Router::prepareResponse
    // wraps it in a ResourceResponse (the `data` key, the `with` and the
    // `additional` of the resource - ResourceResponse.php:31-52). The marker
    // (`__lwResource`) is what identifies it: the kernel's base replaces the
    // instance's prototype with a property proxy, so `instanceof` is false.
    if (value && value.__lwResource === true) return resourceResponse(value, rt.request());
    if (Array.isArray(value)) return rt.json(value);
    if (typeof value === 'object') {
      // A model that was just created: Laravel answers 201 (a JsonResponse).
      if (value.wasRecentlyCreated && typeof value.toJSON === 'function') {
        return rt.json(value.toJSON(), 201);
      }
      // Laravel's Model is Stringable (`__toString()` is `toJson()`), so a
      // model that is returned is its JSON with the text/html type.
      if (typeof value.toJSON === 'function') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: phpJsonEncode(value.toJSON()),
        };
      }
      return rt.json(value);
    }
    // A number or a boolean: Laravel's Response with the value as the body.
    return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: String(value) };
  };
  // The redirect, with Laravel's flash modifiers. The flash lives in the
  // session (it is read by the *next* request), exactly like Laravel's
  // RedirectResponse::with()/withInput()/withErrors().
  rt.redirect = (location, status) => {
    const res = {
      status: Number(status) || 302,
      headers: { location: String(location == null ? '' : location) },
      body: '',
    };
    res.with = (key, value) => {
      const session = liveSession;
      if (session) {
        if (key !== null && typeof key === 'object' && !Array.isArray(key)) {
          for (const [k, v] of Object.entries(key)) session.flash(k, v);
        } else {
          session.flash(key, value === undefined ? true : value);
        }
      }
      return res;
    };
    res.withInput = (input) => {
      const session = liveSession;
      if (session) {
        const source =
          input !== undefined && input !== null
            ? input
            : liveRequest && typeof liveRequest.all === 'function'
              ? liveRequest.all()
              : {};
        const clean = Object.assign({}, source);
        for (const key of DEFAULT_DONT_FLASH) delete clean[key];
        if (typeof session.flashInput === 'function') session.flashInput(clean);
        else session.flash('_old_input', clean);
      }
      return res;
    };
    // RedirectResponse::onlyInput(...$keys): flash ONLY the listed keys from
    // the request input (Arr::only), then keep the default dont-flash removal.
    // Prefer the Request's own only()/except(), which implements Laravel's dot
    // path lookup (profile.email); the flat fallback covers minimal harnesses.
    res.onlyInput = (...keys) => {
      const names = (keys.length === 1 && Array.isArray(keys[0]) ? keys[0] : keys).map((k) => String(k));
      let picked;
      if (liveRequest && typeof liveRequest.only === 'function') {
        picked = liveRequest.only(...names);
      } else {
        const source = liveRequest
          ? typeof liveRequest.input === 'function'
            ? liveRequest.input()
            : typeof liveRequest.all === 'function'
              ? liveRequest.all()
              : {}
          : {};
        picked = {};
        for (const key of names) {
          if (source && Object.prototype.hasOwnProperty.call(source, key)) picked[key] = source[key];
        }
      }
      return res.withInput(picked && typeof picked === 'object' ? picked : {});
    };
    // RedirectResponse::exceptInput(...$keys): flash every input key EXCEPT
    // the listed ones.
    res.exceptInput = (...keys) => {
      const names = (keys.length === 1 && Array.isArray(keys[0]) ? keys[0] : keys).map((k) => String(k));
      let clean;
      if (liveRequest && typeof liveRequest.except === 'function') {
        clean = liveRequest.except(...names);
      } else {
        const source = liveRequest
          ? typeof liveRequest.input === 'function'
            ? liveRequest.input()
            : typeof liveRequest.all === 'function'
              ? liveRequest.all()
              : {}
          : {};
        clean = Object.assign({}, source);
        for (const key of names) delete clean[key];
      }
      return res.withInput(clean && typeof clean === 'object' ? clean : {});
    };
    res.withErrors = (errors) => {
      const session = liveSession;
      if (session) {
        const bag =
          liveRequest && typeof liveRequest.input === 'function'
            ? liveRequest.input('_error_bag', 'default')
            : 'default';
        session.flash('errors', sessionErrorBag(bag, errors || {}));
      }
      return res;
    };
    // `RedirectResponse::withCookie()` (:112-125 + sendCookiesToJar()): queue
    // the cookie onto the jar; the kernel emits the jar at the response phase.
    res.withCookie = (cookie) => {
      const jar = liveHttp && liveHttp.cookieJar ? liveHttp.cookieJar : null;
      if (!jar) throw new Error('withCookie(): no cookie jar on the request');
      jar.queue(cookie);
      return res;
    };
    return res;
  };

  // Laravel's `cookie($name = null, $value = null, $minutes = 0, $path = null,
  // $domain = null, $secure = null, $httpOnly = true, $raw = false,
  // $sameSite = null)` global (Foundation/helpers.php:372-381): the app's
  // CookieFactory (the CookieJar) `make`s the value. The root form
  // `cookie('name','value',60)` is the ordinary shape (`withCookie(cookie(...))`).
  rt.cookie = (name, value, minutes, path, domain, secure, httpOnly, raw, sameSite) => {
    const jar = liveHttp && liveHttp.cookieJar ? liveHttp.cookieJar : null;
    if (!jar) {
      if (liveHttp) throw new Error('cookie(): no cookie jar — the request has no CookieJar');
      throw new Error('cookie(): no HTTP context');
    }
    // `cookie()` with a null name answers the CookieFactory
    // (Foundation/helpers.php:376-378) — there is no container at the edge.
    if (name === null || name === undefined) {
      throw new Error('cookie(): the factory form (no name) is not available at the edge — pass a name');
    }
    // CookieJar::make() (Illuminate\Cookie\CookieJar::make(): `$minutes == 0`
    // is a SESSION cookie whose value is kept as-is; the value never depends on
    // the minutes).
    const m = minutes === undefined || minutes === null ? 0 : minutes;
    return jar.make(
      name,
      value,
      m,
      path === undefined ? null : path,
      domain === undefined ? null : domain,
      secure === undefined ? null : secure,
      httpOnly === undefined ? true : httpOnly,
      raw === undefined ? false : raw,
      sameSite === undefined ? null : sameSite
    );
  };
  // `RedirectResponse::withCookie()` (Illuminate\Http\RedirectResponse::
  // sendCookiesToJar) queues a cookie onto the jar; the kernel's response
  // pipeline emits the jar, so queueing is the whole job. Attached to the
  // redirect shape below (rt.cookie builds the cookie).
  // rt.param: route parameter → PHP method argument coercion (Laravel matches by position;
  // controllers bind after checking the route segment name).
  // PHP 8's coercive typing for a SCALAR parameter (a route segment arrives as
  // a string): a numeric string converts, and anything else is a TypeError -
  // a 500 - not a silent 0. Probed against PHP 8.3:
  //   int('12') = 12, int('12.5') = 12 (a deprecation, not an error),
  //   int(' 7 ') = 7, int('abc')/int('12abc')/int('') = TypeError,
  //   int('9223372036854775808') = TypeError (out of int64), while
  //   int('-9223372036854775809') = PHP_INT_MIN (the double rounds up to -2^63),
  //   float('abc') = TypeError, string('abc') = 'abc'.
  const PHP_NUMERIC_STRING = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/;
  const PHP_INT64_MIN = -(2 ** 63);
  const PHP_INT64_MAX_EXCL = 2 ** 63;
  const phpTypeError = (name, type, value) =>
    new TypeError(
      'Argument #1 ($' + name + ') must be of type ' + type + ', string given: the route segment ' +
        JSON.stringify(value) + ' is not ' + (type === 'int' ? 'an integer' : 'a number') +
        ' (PHP 8 throws a TypeError here, so Laravel answers 500)'
    );
  // Laravel 13's dispatch resolves the controller's arguments from the route's
  // parameters AFTER dropping the null ones (Route::parametersWithoutNulls() in
  // ControllerDispatcher/CallableDispatcher), and
  // RouteDependencyResolverTrait::resolveMethodDependencies has NO `allowsNull()`
  // branch - a parameter with no value for it is spliced its default only when
  // one is available, otherwise the call is left with too few arguments (PHP 8
  // ArgumentCountError -> 500). A nullable type (`?int $n`) is therefore NOT
  // given a null here: it behaves exactly like a non-nullable one (auditor note
  // #51 - the old code invented an `allowsNull()` splice and read the type's
  // nullability from an AST field php-parser never emits, so it was both dead
  // and wrong).
  rt.param = (params, name, type, hasDefault, def) => {
    const v = params && typeof params === 'object' ? params[name] : undefined;
    // A missing segment (or an explicit null, which Laravel's
    // `parametersWithoutNulls()` strips before dispatch) takes the default when
    // the parameter has one, else the call has too few arguments: PHP 8 raises
    // an ArgumentCountError and Laravel answers 500. The compiled rung used to
    // answer null here - a 200 where Laravel answers 500 (found by the shadow
    // harness: `/v/{a}/{b?}` with `req(string $a, string $b)`, request `/v/A`).
    if (v === undefined || v === null) {
      if (hasDefault) return def;
      throw new TypeError(
        'Too few arguments: the route has no segment for $' + name + ' and the parameter has no default ' +
          '(PHP 8 throws an ArgumentCountError here, so Laravel answers 500)'
      );
    }
    if (type === 'int') {
      const inRange = (n) =>
        Number.isFinite(n) && n >= PHP_INT64_MIN && n < PHP_INT64_MAX_EXCL;
      if (typeof v === 'number') {
        if (!inRange(v)) throw phpTypeError(name, type, v);
        return phpIntCast(v);
      }
      const s = String(v);
      if (!PHP_NUMERIC_STRING.test(s)) throw phpTypeError(name, type, v);
      const trimmed = s.trim();
      if (/^[+-]?\d+$/.test(trimmed)) {
        const big = BigInt(trimmed);
        if (big >= LW_INT64_MIN_BIG && big <= LW_INT64_MAX_BIG) return phpIntCast(trimmed);
        // PHP converts an out-of-range integer string to double first: the
        // double still converts when it rounds up to PHP_INT_MIN, otherwise
        // the typed parameter throws TypeError.
        const d = Number(trimmed);
        if (inRange(d)) return phpIntCast(d);
        throw phpTypeError(name, type, v);
      }
      const d = Number(s);
      if (!inRange(d)) throw phpTypeError(name, type, v);
      return phpIntCast(d);
    }
    if (type === 'float') {
      if (typeof v === 'number') return v;
      const s = String(v);
      if (!PHP_NUMERIC_STRING.test(s)) throw phpTypeError(name, type, v);
      return Number(s);
    }
    if (type === 'bool') return rt.truthy(v);
    if (type === 'raw') return v;
    return String(v);
  };

  // rt.db: the D1 binding the compiled controller writes through
  // (Eloquent's model writes need the connection).
  rt.db = () => {
    const binding = (opts && opts.db) || null;
    if (!binding) throw new Error('rt.db: no database binding (env.DB) available');
    return binding;
  };

  // DB::table($name) -> the kernel query builder over the D1 binding. The
  // builder's fluent methods (where/orderBy/limit/...) are synchronous; the
  // terminals (get/first/count/pluck/value) are async (a D1 round trip), so the
  // compiled chain awaits the terminal.
  rt.dbTable = (name) => kernelTable(rt.db(), String(name));

  // rt.hash: the Hash facade (bcrypt). The rounds come from the app config
  // (hashing.bcrypt.rounds), baked in at build time.
  const hashRounds = Number((opts && opts.hashRounds) || 12);
  rt.hash = {
    make: (value) => hashMod.make(String(value), { rounds: hashRounds }),
    check: (value, hashed) => hashMod.check(String(value), hashed),
    needsRehash: (hashed) => hashMod.needsRehash(hashed, { rounds: hashRounds }),
    isHashed: (value) => hashMod.isHashed(value),
  };

  // ---- model facades (rt.model) ----
  const modelsMap = (opts && opts.models && typeof opts.models === 'object') ? opts.models : {};
  const viewsMap = (opts && opts.views && typeof opts.views === 'object') ? opts.views : {};
  const db = (opts && opts.db) || null;

  const wrapBuilder = (b, M) => {
    if (b && typeof b.firstOrFail !== 'function') {
      b.firstOrFail = async () => {
        const r = await b.first();
        if (r === null || r === undefined) throw statusErr(404, 'not found');
        return r;
      };
    }
    if (b && M && typeof b.findOrFail !== 'function') {
      b.findOrFail = async (id) => {
        const key = M.primaryKey || 'id';
        const label = M.name || 'Model';
        if (Array.isArray(id)) {
          const found = await b.whereIn(key, id).get();
          const rows = Array.isArray(found) ? found : found && found.items ? found.items : [];
          const wanted = new Set(id.map((i) => String(i)));
          if (rows.length !== wanted.size) {
            const have = new Set(
              rows.map((row) => {
                const v = row && typeof row.get === 'function' ? row.get(key) : row && row[key];
                return String(v);
              })
            );
            const missing = [...wanted].filter((i) => !have.has(i));
            throw statusErr(404, label + ' not found: ' + missing.join(', '));
          }
          return rows;
        }
        const row = await b.where(key, id).first();
        if (row === null || row === undefined) throw statusErr(404, label + ' not found: ' + id);
        return row;
      };
    }
    return b;
  };
  const facadeCache = new Map();
  const makeFacade = (M) => {
    if (facadeCache.has(M)) return facadeCache.get(M);
    if (!db) throw new Error('rt.model: no database binding (env.DB) available');
    // The model timestamps follow the request clock (a frozen clock in the
    // parity tests), so a write carries the same `created_at` as the PHP side.
    if (requestClock && typeof M.clock !== 'undefined') M.clock = requestClock;
    // The app's timezone: the model writes/renders its timestamps in it
    // (Laravel sets PHP's default from config('app.timezone') and
    // freshTimestampString()/serializeDate() follow it).
    if (typeof setModelTimezone === 'function') setModelTimezone(APP_TZ);
    const name = M.name || 'Model';
    const facade = {
      find: (id) => M.find(db, id),
      findOrFail: async (id, opts = {}) => {
        let row;
        if (opts && opts.parent !== undefined && opts.parent !== null && opts.relation) {
          const q = rt.relationQuery(opts.parent, opts.relation, {
            withTrashed: !!opts.withTrashed,
          });
          const field = opts.field || M.primaryKey || 'id';
          row = await q.where(field, id).first();
        } else if (opts && opts.field && opts.field !== (M.primaryKey || 'id')) {
          const q =
            opts.withTrashed && typeof M.withTrashed === 'function'
              ? M.withTrashed(db)
              : M.query(db);
          row = await q.where(opts.field, id).first();
        } else if (opts && opts.withTrashed && typeof M.withTrashed === 'function') {
          row = await M.withTrashed(db).where(M.primaryKey || 'id', id).first();
        } else {
          row = await M.find(db, id);
        }
        if (row === null || row === undefined) throw statusErr(404, name + ' not found');
        return row;
      },
      all: () => M.all(db),
      where: (...a) => wrapBuilder(M.query(db).where(...a), M),
      whereIn: (...a) => wrapBuilder(M.query(db).whereIn(...a), M),
      // Eloquent::create() — a new model, filled (fillable-guarded) and saved.
      create: async (attributes) => {
        const m = new M();
        if (attributes && typeof attributes === 'object') m.fill(attributes);
        await m.save(db);
        return m;
      },
      // Eloquent::paginate() — the LengthAwarePaginator (the page comes from
      // the request, the path from the request's URL).
      paginate: async (perPage, pageName, page) =>
        rt.paginate(M.query(db), perPage, pageName, page),
    };
    facadeCache.set(M, facade);
    return facade;
  };
  // A DECLARED relation read as a property (`$post->comments`): Eloquent's
  // Model::getRelationValue() answers the CACHED relation and otherwise queries
  // the database - the kernel's Model::related() does exactly that (it loads
  // through the model's own `static relations` and caches the result).
  rt.modelRelation = async (model, name) => {
    if (!model || typeof model.related !== 'function') {
      throw new Error('rt.modelRelation: ' + JSON.stringify(name) + ' needs a model instance');
    }
    if (!db) {
      throw new Error(
        'rt.modelRelation: the relation "' +
          String(name) +
          '" needs the database binding (env.DB) — the edge cannot load it'
      );
    }
    return model.related(db, name);
  };
  // A relation QUERY (`$user->posts()`, `$request->user()->posts()->create($data)`):
  // Eloquent's Relation extends the related model's query builder with the
  // foreign-key constraint. `get()` answers a Collection (Eloquent\Builder::get);
  // the hasMany form also carries create()/createMany()/save() so a compiled
  // controller can insert a child row through the relation.
  rt.relationQuery = (model, name, opts = {}) => {
    if (!model || typeof model.get !== 'function') {
      throw new Error('rt.relationQuery: ' + JSON.stringify(name) + ' needs a model instance');
    }
    if (!db) {
      throw new Error(
        'rt.relationQuery: the relation "' +
          String(name) +
          '" needs the database binding (env.DB)'
      );
    }
    const ctor = model.constructor;
    const rel = ctor && ctor.relations ? ctor.relations[name] : null;
    if (!rel || !rel.model) {
      throw new Error('rt.relationQuery: unknown relation "' + String(name) + '" on ' + (ctor && ctor.name));
    }
    const Related = rel.model;
    const baseQuery =
      opts && opts.withTrashed && typeof Related.withTrashed === 'function'
        ? Related.withTrashed(db)
        : Related.query(db);
    const builder = wrapBuilder(baseQuery, Related);
    // Eloquent's Builder::get() answers a Collection. Capture the base method
    // before replacing it so the wrapper cannot recurse into itself.
    const baseGet = builder.get.bind(builder);
    builder.get = async (...args) => new Collection(await baseGet(...args));
    const ownerKey = rel.localKey || ctor.primaryKey || 'id';
    const ownerValue =
      typeof model.get === 'function' ? model.get(ownerKey) : model.attributes ? model.attributes[ownerKey] : null;
    if (rel.type === 'belongsTo') {
      const targetKey = rel.ownerKey || Related.primaryKey || 'id';
      const foreignValue = model.get(rel.foreignKey);
      if (foreignValue === null || foreignValue === undefined) {
        builder.whereRaw('1 = 0');
      } else {
        builder.where(targetKey, foreignValue);
      }
      applyRelationQuery(builder, rel);
      return builder;
    }
    builder.where(rel.foreignKey, ownerValue);
    builder.whereNotNull(rel.foreignKey);
    applyRelationQuery(builder, rel);
    if (rel.type === 'hasMany') {
      builder.create = async (attributes) => {
        const instance = new Related();
        if (attributes && typeof attributes === 'object') instance.fill(attributes);
        instance.set(rel.foreignKey, ownerValue);
        await instance.save(db);
        return instance;
      };
      builder.createMany = async (items) => {
        const out = [];
        for (const attributes of Array.isArray(items) ? items : []) {
          out.push(await builder.create(attributes));
        }
        return new Collection(out);
      };
      builder.save = async (child) => {
        child.set(rel.foreignKey, ownerValue);
        await child.save(db);
        return child;
      };
    }
    return builder;
  };

  // The runtime the compiled model ACCESSORS run against (`getXAttribute` is a
  // compiled `function (rt, value)`; the kernel's Model::get() calls it).
  setModelRuntime(rt);

  rt.model = (name) => {
    const key = String(name);
    const M = modelsMap[key];
    if (!M) throw new Error('rt.model: unknown model ' + JSON.stringify(key));
    return makeFacade(M);
  };

  // Laravel's `$this->container->make(<model>)`: a route parameter whose OPTIONAL
  // segment is absent and that carries no default is not null - the container
  // builds a fresh, empty model (RouteDependencyResolverTrait::transformDependency
  // falls through to `make($className)` when the parameter has no default). Probed
  // against Laravel 13.37: `/p/{post?}` with `mb(?Post $post)` on `/p` answers
  // 200 `{"isNull":false,"id":null}`.
  rt.newModel = (name) => {
    const key = String(name);
    const M = modelsMap[key];
    if (!M) throw new Error('rt.newModel: unknown model ' + JSON.stringify(key));
    return new M();
  };

  // ---- rt.paginate: the LengthAwarePaginator (Illuminate\Pagination) ----
  // Laravel's PaginationState: the page comes from the request's input (a
  // valid integer >= 1, else 1), the path from the request's URL (without the
  // query string) and the query string from the request (withQueryString()).
  const phpFilterInt = (v) => {
    if (typeof v === 'number') return Number.isInteger(v) ? v : null;
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    if (!/^[+-]?\d+$/.test(s)) return null;
    return parseInt(s, 10);
  };
  rt.paginate = async (builder, perPage, pageName, page) => {
    const name = pageName ? String(pageName) : 'page';
    const size = Number(perPage) || 15;
    let current = page ? Number(page) : 1;
    if (!page && liveRequest && typeof liveRequest.input === 'function') {
      const fromRequest = phpFilterInt(liveRequest.input(name));
      if (fromRequest !== null && fromRequest >= 1) current = fromRequest;
    }
    const res = await builder.paginate(size, current);
    const path =
      liveRequest && typeof liveRequest.url === 'function' ? liveRequest.url() : '/';
    const query =
      liveRequest && typeof liveRequest.query === 'function' ? liveRequest.query() : {};
    const paginator = new LengthAwarePaginator(res.data, res.total, res.per_page, res.current_page, {
      path,
      pageName: name,
    });
    // withQueryString(): the request's query string (Laravel's resolver).
    paginator.__requestQuery = query && typeof query === 'object' ? { ...query } : {};
    // links(): the pagination view (the compiled `pagination::tailwind`).
    const paginationView = configCtx['pagination.view'] || 'pagination::tailwind';
    paginator.links = () => {
      const rendered = rt.view(paginationView, {
        paginator,
        elements: paginator.elements(),
      });
      // A custom pagination view that reads a model property compiles async;
      // keep its Promise flowing instead of stringifying the wrapper. Compiled
      // callers await links() (built-in pagination views stay synchronous).
      if (rendered && typeof rendered.then === 'function') {
        return rendered.then((r) => (r && r.body != null ? String(r.body) : ''));
      }
      return rendered && rendered.body != null ? String(rendered.body) : '';
    };
    return paginator;
  };

  // rt.view: render a compiled Blade view with runtime data.
  rt.view = (name, data, opts) => {
    const key = String(name);
    const entry = viewsMap[key];
    if (!entry || typeof entry.main !== 'function') {
      throw new Error('view not compiled: ' + JSON.stringify(key) + ' — write a port for this route');
    }
    const d = data == null ? {} : data;
    // ShareErrorsFromSession shares `$errors` into EVERY view; the compiled
    // @error block reads `$errors->getBag('default')`, so a view with @error
    // dies without it even when the session holds no errors at all.
    if (!Object.prototype.hasOwnProperty.call(d, 'errors')) {
      let stored = null;
      try {
        stored = liveSession ? liveSession.get('errors') : null;
      } catch {
        stored = null;
      }
      d.errors = viewErrorBag(stored);
    }
    for (const k of Object.keys(d)) {
      if (d[k] instanceof Promise) {
        throw new Error('view data ' + JSON.stringify(k) + ' is an unresolved promise — await the query in a single chain');
      }
    }
    const sub = buildRt(entry.context || {}, {
      strict: strict,
      runtime: runtime,
      data: d,
      db: db,
      models: modelsMap,
      views: viewsMap,
      origin: origin,
      routeMap: routeMap,
      // The app's config (the translations, the pagination view): the view
      // renders with the same config as the controller.
      config: configCtx,
      // The same env: a layout yields the sections of the view that extends it.
      env: bladeEnv,
      // The live HTTP context (request/session/guard/clock/adapters). A view
      // that calls session()/old()/@csrf - every form - resolves them through
      // the SAME live session the controller sees; without this the view's own
      // runtime answered `noHttp` and the render failed with a 500.
      http: liveHttp,
    });
    // A view that awaits auth()/model relations/nested renders is compiled as
    // an async function. Sync views keep the synchronous result (existing
    // callers rely on it); an async view returns a Promise of the response.
    const finish = () => ({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      // The response path trims (Laravel's HTTP response); the MAIL path does
      // not (Laravel's View::render() returns the raw output) - so the caller
      // asks for the raw body.
      body:
        opts && opts.raw
          ? String(sub.__output)
          : String(sub.__output).replace(/^[ \t\n\r\0\x0B]+/, ''),
    });
    const rendered = entry.main(sub);
    if (rendered && typeof rendered.then === 'function') return rendered.then(finish);
    return finish();
  };

  // ---- package primitives (M3) ----
  // Each is the kernel/package module itself, so the transpiler's facade guard
  // can emit `rt.<primitive>.<method>(...)` and the method exists. These are
  // async / dependency-injecting functions (they take env/fetch/ctx), so the
  // compiler marks their calls `await`-ed; the method allowlist per facade lives
  // in compiler/package-bindings.mjs.
  rt.token = pkgToken;
  rt.oauth = pkgOauth;
  rt.webhook = pkgWebhook;
  rt.broadcast = pkgBroadcast;
  rt.notify = pkgNotifyHttp;

  return rt;
}
export default buildRt;
