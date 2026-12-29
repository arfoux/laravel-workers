// kernel/php-int.mjs — PHP's `(int)` cast and `intval()`, shared by the kernel
// and the compiled runtime.
//
// PHP ints are signed 64-bit. The edge represents every int as a JS double, so
// a value outside the signed 64-bit range clamps to the doubles PHP_INT_MAX /
// PHP_INT_MIN (2^63 and -(2^63)). The string paths accumulate in BigInt, so a
// 19/20-digit input never loses the clamp decision to float rounding.
//
// Probed against PHP 8.3.30:
//   (int) '1e3' = 1000, (int) '1e400' = 0 (INF -> 0), (int) '1e20' = PHP_INT_MAX,
//   (int) '-9223372036854775809' = PHP_INT_MIN, (int) ' 12.9abc' = 12,
//   intval('0x1f', 0) = 31, intval('017', 0) = 15, intval('0b11', 0) = 3,
//   intval('0o17', 0) = 0, intval('0x1f', 16) = 31, intval('11', 37) = 0,
//   intval('11', 'abc') throws TypeError.

const INT64_MIN_BIG = -9223372036854775808n;
const INT64_MAX_BIG = 9223372036854775807n;
const INT64_LIMIT_BIG = 9223372036854775808n; // 2^63
const PHP_INT_MAX = 2 ** 63; // the JS double PHP_INT_MAX rounds to (and 2^63 itself)
const PHP_INT_MIN = -(2 ** 63);
// Exact mode keeps an out-of-safe-range int as a BigInt instead of the rounded
// JS double. The kernel canon stays Number-returning (cache TTLs, model casts
// and SQL binds assume Number arithmetic); the compiled runtime uses exact mode
// for `(int)` casts / intval(), where PHP prints all 19/20 digits verbatim.
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIG = -MAX_SAFE_BIG;

const PHP_WS = ' \\t\\n\\r\\v\\f';
const NUMERIC_PREFIX_RE = new RegExp('^[' + PHP_WS + ']*([+-]?(?:(?:\\d+(?:\\.\\d*)?)|(?:\\.\\d+))(?:[eE][+-]?\\d+)?)');
const NUMERIC_WHOLE_RE = new RegExp('^[' + PHP_WS + ']*[+-]?(?:(?:\\d+(?:\\.\\d*)?)|(?:\\.\\d+))(?:[eE][+-]?\\d+)?[' + PHP_WS + ']*$');

function phpTypeError(message) {
  const err = new TypeError(message);
  err.phpClass = 'TypeError';
  return err;
}

function fromInt64Big(big, exact) {
  if (exact && (big > MAX_SAFE_BIG || big < MIN_SAFE_BIG)) return big;
  return Number(big);
}

function clampInt64(sign, exact) {
  if (exact) return sign > 0 ? INT64_MAX_BIG : INT64_MIN_BIG;
  return sign > 0 ? PHP_INT_MAX : PHP_INT_MIN;
}

function truncateToPhpInt(n, exact) {
  if (!Number.isFinite(n)) return 0; // PHP 8: (int) NAN / (int) INF == 0
  const t = Math.trunc(n);
  if (t >= PHP_INT_MAX) return exact ? INT64_MAX_BIG : PHP_INT_MAX;
  if (t <= PHP_INT_MIN) return exact ? INT64_MIN_BIG : PHP_INT_MIN;
  if (t === 0) return 0;
  if (exact && (t > Number.MAX_SAFE_INTEGER || t < Number.MIN_SAFE_INTEGER)) return BigInt(t);
  return t;
}

function parseDecimalInteger(text, exact) {
  let sign = 1;
  let digits = text;
  if (digits[0] === '+') {
    digits = digits.slice(1);
  } else if (digits[0] === '-') {
    sign = -1;
    digits = digits.slice(1);
  }
  digits = digits.replace(/^0+/, '');
  if (digits === '') return 0;
  // Any 20+ digit magnitude exceeds 2^63. For 19 digits, compare against the
  // signed bounds as BigInt so the decision is exact in both modes.
  if (digits.length > 19) return clampInt64(sign, exact);
  const magnitude = BigInt(digits);
  const bound = sign > 0 ? INT64_MAX_BIG : INT64_LIMIT_BIG;
  if (magnitude > bound) return clampInt64(sign, exact);
  return fromInt64Big(sign > 0 ? magnitude : -magnitude, exact);
}

function parseNumericPrefix(text, exact) {
  if (/[.eE]/.test(text)) {
    const n = Number(text);
    if (!Number.isFinite(n)) return 0; // (int) INF / NAN = 0 in PHP 8
    return truncateToPhpInt(n, exact);
  }
  return parseDecimalInteger(text, exact);
}

function phpIntCastInternal(value, exact) {
  if (value === null || value === undefined || value === false) return 0;
  if (value === true) return 1;
  if (typeof value === 'bigint') {
    const bounded =
      value > INT64_MAX_BIG ? INT64_MAX_BIG : value < INT64_MIN_BIG ? INT64_MIN_BIG : value;
    return fromInt64Big(bounded, exact);
  }
  if (typeof value === 'number') return truncateToPhpInt(value, exact);
  if (typeof value === 'string') {
    const m = NUMERIC_PREFIX_RE.exec(value);
    return m ? parseNumericPrefix(m[1], exact) : 0;
  }
  if (Array.isArray(value)) return value.length > 0 ? 1 : 0;
  if (typeof value === 'object') {
    // A runtime stdClass is an object (always 1); a plain object / __lwOrder
    // carrier is a PHP array (empty -> 0, non-empty -> 1).
    if (value.__lwObject === true) return 1;
    if (Array.isArray(value.__lwOrder)) return value.__lwOrder.length > 0 ? 1 : 0;
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      return Object.keys(value).length > 0 ? 1 : 0;
    }
    return 1;
  }
  return 0;
}

/** PHP's `(int)` cast for every value shape the runtime / kernel can carry. */
export function phpIntCast(value) {
  return phpIntCastInternal(value, false);
}

/** Exact `(int)` cast: out-of-safe-range int64 answers a BigInt (rt layer). */
export function phpIntCastExact(value) {
  return phpIntCastInternal(value, true);
}

function coerceBase(base) {
  if (base === undefined) return 10;
  if (base === null) return 0; // PHP: null -> 0 (deprecated), so base 0 detects prefixes
  if (typeof base === 'boolean') return base ? 1 : 0;
  if (typeof base === 'bigint') {
    if (base > 36n) return 37;
    if (base < -36n) return -1;
    return Number(base);
  }
  if (typeof base === 'number') {
    if (!Number.isFinite(base)) {
      throw phpTypeError('intval(): Argument #2 ($base) must be of type ?int, float given');
    }
    return Math.trunc(base);
  }
  if (typeof base === 'string') {
    if (!NUMERIC_WHOLE_RE.test(base)) {
      throw phpTypeError('intval(): Argument #2 ($base) must be of type ?int, string given');
    }
    const n = Number(base);
    if (!Number.isFinite(n)) {
      throw phpTypeError('intval(): Argument #2 ($base) must be of type ?int, string given');
    }
    return Math.trunc(n);
  }
  const kind = Array.isArray(base) ? 'array' : typeof base === 'object' ? 'object' : typeof base;
  throw phpTypeError('intval(): Argument #2 ($base) must be of type ?int, ' + kind + ' given');
}

function digitValue(codeUnit) {
  if (codeUnit >= 48 && codeUnit <= 57) return codeUnit - 48;
  if (codeUnit >= 97 && codeUnit <= 122) return codeUnit - 97 + 10;
  if (codeUnit >= 65 && codeUnit <= 90) return codeUnit - 65 + 10;
  return -1;
}

function isCWhitespace(codeUnit) {
  return codeUnit === 32 || (codeUnit >= 9 && codeUnit <= 13);
}

/** C `strtol` (base 0 = detect, 2..36) with PHP's 64-bit saturation. */
function strtolInt(text, base, exact) {
  let i = 0;
  while (i < text.length && isCWhitespace(text.charCodeAt(i))) i += 1;
  let sign = 1;
  if (text[i] === '+') {
    i += 1;
  } else if (text[i] === '-') {
    sign = -1;
    i += 1;
  }
  let radix = base;
  if (radix === 0) {
    if (text[i] === '0' && (text[i + 1] === 'x' || text[i + 1] === 'X')) {
      radix = 16;
      i += 2;
    } else if (text[i] === '0') {
      radix = 8;
    } else {
      radix = 10;
    }
  } else if (radix === 16 && text[i] === '0' && (text[i + 1] === 'x' || text[i + 1] === 'X')) {
    i += 2;
  }
  const radixBig = BigInt(radix);
  let acc = 0n;
  let any = false;
  for (; i < text.length; i += 1) {
    const d = digitValue(text.charCodeAt(i));
    if (d < 0 || d >= radix) break;
    any = true;
    acc = acc * radixBig + BigInt(d);
    if (acc > INT64_LIMIT_BIG) {
      acc = INT64_LIMIT_BIG + 1n;
      break;
    }
  }
  if (!any) return 0;
  if (sign < 0) {
    if (acc >= INT64_LIMIT_BIG) return exact ? INT64_MIN_BIG : PHP_INT_MIN;
    return acc === 0n ? 0 : fromInt64Big(-acc, exact);
  }
  if (acc >= INT64_LIMIT_BIG) return exact ? INT64_MAX_BIG : PHP_INT_MAX;
  return fromInt64Big(acc, exact);
}

function phpIntvalInternal(value, base, exact) {
  const b = coerceBase(base);
  const cast = exact ? phpIntCastExact : phpIntCast;
  if (typeof value !== 'string') return cast(value);
  if (b === 10) return cast(value);
  if (b !== 0 && (b < 2 || b > 36)) return 0;
  // PHP special-cases the 0b prefix for base 0 and base 2 (probed: intval('-0b11', 0) = -3).
  if (b === 0 || b === 2) {
    let i = 0;
    while (i < value.length && isCWhitespace(value.charCodeAt(i))) i += 1;
    let sign = 1;
    if (value[i] === '+') i += 1;
    else if (value[i] === '-') {
      sign = -1;
      i += 1;
    }
    if (value[i] === '0' && (value[i + 1] === 'b' || value[i + 1] === 'B')) {
      const rest = value.slice(i + 2);
      // The sign was consumed above; a second sign is not a strtol input.
      if (rest[0] === '+' || rest[0] === '-') return 0;
      const parsed = strtolInt(rest, 2, exact);
      return sign < 0 ? (parsed === 0 ? 0 : -parsed) : parsed;
    }
  }
  return strtolInt(value, b, exact);
}

/** PHP 8's `intval($value, $base = 10)`. Non-strings ignore the base (after
 * PHP's argument coercion of the base itself). */
export function phpIntval(value, base = 10) {
  return phpIntvalInternal(value, base, false);
}

/** Exact intval(): out-of-safe-range int64 answers a BigInt (rt layer). */
export function phpIntvalExact(value, base = 10) {
  return phpIntvalInternal(value, base, true);
}

export default { phpIntCast, phpIntCastExact, phpIntval, phpIntvalExact };
