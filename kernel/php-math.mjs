// kernel/php-math.mjs — PHP's round() with all four rounding modes.
//
// The port follows ext/standard/math.c of PHP 8.3 (`_php_math_round`,
// `php_round_helper`, `php_intlog10abs`, `php_intpow10`) step by step, extended
// to PHP_ROUND_HALF_UP (1), HALF_DOWN (2), HALF_EVEN (3) and HALF_ODD (4).
// Shared by Collection::percentage() (kernel/collections.mjs) and the compiled
// runtime's rt.round (compiler/runtime/rt-from-context.mjs).
//
// PHP 8.3.30 itself treats an unknown numeric mode as HALF_UP (probed: mode
// 0, 5 and -1 all returned the half-up answer). The edge deliberately fails
// loud with a ValueError instead of silently choosing a rounding rule; PHP
// 8.4's RoundingMode parameter also validates invalid modes this way.
//
// Callers pass the numeric mode literals (1..4): the compiler's constant
// handling does not resolve bare PHP_ROUND_HALF_* identifiers (they remain
// LW002 refusals in compiled code).

export const PHP_ROUND_HALF_UP = 1;
export const PHP_ROUND_HALF_DOWN = 2;
export const PHP_ROUND_HALF_EVEN = 3;
export const PHP_ROUND_HALF_ODD = 4;

const LOG10_VALUES = [
  1e-8, 1e-7, 1e-6, 1e-5, 1e-4, 1e-3, 1e-2, 1e-1, 1e0, 1e1, 1e2,
  1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13,
  1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
];
const POW10_VALUES = [
  1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
  1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
];

function intLog10Abs(value) {
  const abs = Math.abs(value);
  if (abs < 1e-8 || abs > 1e22) return Math.floor(Math.log10(abs));
  let result = 15;
  if (abs < LOG10_VALUES[result]) result -= 8;
  else result += 8;
  if (abs < LOG10_VALUES[result]) result -= 4;
  else result += 4;
  if (abs < LOG10_VALUES[result]) result -= 2;
  else result += 2;
  if (abs < LOG10_VALUES[result]) result -= 1;
  else result += 1;
  if (abs < LOG10_VALUES[result]) result -= 1;
  result -= 8;
  return result;
}

function intPow10(power) {
  if (power < 0 || power > 22) return Math.pow(10, power);
  return POW10_VALUES[power];
}

/** PHP 8.3 `php_round_helper`: round a scaled value to an integer in `mode`. */
function roundHelper(value, mode) {
  let tmp;
  if (value >= 0.0) {
    tmp = Math.floor(value + 0.5);
    if (
      (mode === PHP_ROUND_HALF_DOWN && value === -0.5 + tmp) ||
      (mode === PHP_ROUND_HALF_EVEN && value === 0.5 + 2 * Math.floor(tmp / 2.0)) ||
      (mode === PHP_ROUND_HALF_ODD && value === 0.5 + 2 * Math.floor(tmp / 2.0) - 1.0)
    ) {
      tmp -= 1.0;
    }
  } else {
    tmp = Math.ceil(value - 0.5);
    if (
      (mode === PHP_ROUND_HALF_DOWN && value === 0.5 + tmp) ||
      (mode === PHP_ROUND_HALF_EVEN && value === -0.5 + 2 * Math.ceil(tmp / 2.0)) ||
      (mode === PHP_ROUND_HALF_ODD && value === -0.5 + 2 * Math.ceil(tmp / 2.0) + 1.0)
    ) {
      tmp += 1.0;
    }
  }
  return tmp;
}

function validateMode(mode) {
  if (
    mode !== PHP_ROUND_HALF_UP &&
    mode !== PHP_ROUND_HALF_DOWN &&
    mode !== PHP_ROUND_HALF_EVEN &&
    mode !== PHP_ROUND_HALF_ODD
  ) {
    const err = new Error('round(): Argument #3 ($mode) must be a valid rounding mode (RoundingMode::*)');
    err.name = 'ValueError';
    err.phpClass = 'ValueError';
    throw err;
  }
}

/** PHP's `round($value, $places = 0, $mode = PHP_ROUND_HALF_UP)`. */
export function phpRound(value, places = 0, mode = PHP_ROUND_HALF_UP) {
  validateMode(mode);
  if (!Number.isFinite(value) || value === 0.0) return value;

  const low = -2147483647; // INT_MIN + 1
  const p = places < low ? low : places;
  const precisionPlaces = 14 - intLog10Abs(value);
  const f1 = intPow10(Math.abs(p));
  let tmp;

  if (precisionPlaces > p && precisionPlaces - 15 < p) {
    let usePrecision = precisionPlaces < low ? low : precisionPlaces;
    let f2 = intPow10(Math.abs(usePrecision));
    tmp = usePrecision >= 0 ? value * f2 : value / f2;
    tmp = roundHelper(tmp, mode);
    usePrecision = p - precisionPlaces;
    usePrecision = usePrecision < low ? low : usePrecision;
    f2 = intPow10(Math.abs(usePrecision));
    tmp = tmp / f2;
  } else {
    tmp = p >= 0 ? value * f1 : value / f1;
    if (Math.abs(tmp) >= 1e15) return value;
  }

  tmp = roundHelper(tmp, mode);

  if (Math.abs(p) < 23) {
    if (p > 0) tmp = tmp / f1;
    else tmp = tmp * f1;
  } else {
    // PHP converts the value to a string and back through strtod() when the
    // exponent is large enough that plain division loses precision.
    const parsed = Number(tmp.toFixed(6) + 'e' + -p);
    tmp = !Number.isFinite(parsed) || Number.isNaN(parsed) ? value : parsed;
  }
  return tmp;
}

export default { phpRound, PHP_ROUND_HALF_UP, PHP_ROUND_HALF_DOWN, PHP_ROUND_HALF_EVEN, PHP_ROUND_HALF_ODD };
