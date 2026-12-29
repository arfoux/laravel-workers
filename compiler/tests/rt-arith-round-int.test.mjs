#!/usr/bin/env node
// compiler/tests/rt-arith-round-int.test.mjs - PHP 8.3 round() modes and int
// casts / intval() in the compiled runtime. Expectations were probed with
// `php -r` on PHP 8.3.30 unless a comment says otherwise. Round modes are
// passed as numeric literals: the compiler does not resolve bare
// PHP_ROUND_HALF_* constants (they remain refused with LW002).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRt } from '../runtime/rt-from-context.mjs';

const rt = buildRt({}, { strict: false });

test('rt.round: half-up default and decimal precision match PHP 8.3', () => {
  assert.equal(rt.round(1.005, 2), 1.01);
  assert.equal(rt.round(2.675, 2), 2.68);
  assert.equal(rt.round(-1.005, 2), -1.01);
  assert.equal(rt.round(1234567.891, 2), 1234567.89);
  assert.equal(rt.round(2.5), 3);
  assert.equal(rt.round(-2.5), -3);
});

test('rt.round: all four modes and negative precision match PHP 8.3', () => {
  // [value, precision, mode, expected]
  const cases = [
    [2.5, 0, 1, 3],
    [3.5, 0, 1, 4],
    [-2.5, 0, 1, -3],
    [2.5, 0, 2, 2],
    [3.5, 0, 2, 3],
    [-2.5, 0, 2, -2],
    [2.5, 0, 3, 2],
    [3.5, 0, 3, 4],
    [-2.5, 0, 3, -2],
    [-3.5, 0, 3, -4],
    [2.5, 0, 4, 3],
    [3.5, 0, 4, 3],
    [-2.5, 0, 4, -3],
    [-3.5, 0, 4, -3],
    [1250, -2, 1, 1300],
    [1250, -2, 2, 1200],
    [1250, -2, 3, 1200],
    [1250, -2, 4, 1300],
    [1350, -2, 2, 1300],
    [1350, -2, 3, 1400],
    [-1250, -2, 3, -1200],
    [-1250, -2, 4, -1300],
  ];
  for (const [v, p, m, expected] of cases) {
    assert.equal(rt.round(v, p, m), expected, `round(${v}, ${p}, ${m})`);
  }
});

test('rt.round: large-value early return and argument validation', () => {
  assert.equal(rt.round(1e20, 2), 1e20);
  assert.equal(rt.round(1e16, -2), 1e16);
  // An exact int64 precision arrives as BigInt from the compiled runtime.
  assert.equal(rt.round(1250, -2n), 1300);
  // Weak scalar coercion: numeric strings and bools coerce like PHP's int arg.
  assert.equal(rt.round(2.5, 0, '2'), 2);
  assert.equal(rt.round(2.5, 0, true), 3);
  // PHP 8.3.30 silently falls back to half-up for unknown numeric modes
  // (probed: mode 0/5/-1 -> 3.0). The edge deliberately validates instead so
  // an invalid mode fails loud rather than silently choosing a rounding rule.
  for (const bad of [0, 5, 9, -1]) {
    assert.throws(
      () => rt.round(2.5, 0, bad),
      (e) => e.name === 'ValueError' && /valid rounding mode/.test(e.message),
      `mode ${bad} must throw ValueError`
    );
  }
  assert.throws(
    () => rt.round(2.5, 0, 'foo'),
    (e) => e.name === 'TypeError' && /Argument #3 \(\$mode\) must be of type int, string given/.test(e.message)
  );
  assert.throws(
    () => rt.round(2.5, 0, []),
    (e) => e.name === 'TypeError' && /Argument #3 \(\$mode\) must be of type int, array given/.test(e.message)
  );
  assert.throws(() => rt.round(2.5, 'foo'), (e) => e.name === 'TypeError');
  assert.equal(rt.round('12.5'), 13);
  assert.equal(rt.round(' 2.5 '), 3);
  assert.equal(rt.round(true), 1);
  assert.equal(rt.round(false), 0);
  assert.throws(
    () => rt.round('12abc'),
    (e) => e.name === 'TypeError' && /Argument #1 \(\$num\) must be of type int\|float, string given/.test(e.message)
  );
  assert.throws(
    () => rt.round([]),
    (e) => e.name === 'TypeError' && /Argument #1 \(\$num\) must be of type int\|float, array given/.test(e.message)
  );
});

test('rt.intval and int coercion use the shared PHP 8.3 canon', () => {
  assert.equal(rt.intval('0x1f', 16), 31);
  assert.equal(rt.intval('0x1f', 0), 31);
  assert.equal(rt.intval('-0x1f', 0), -31);
  assert.equal(rt.intval('017', 0), 15);
  assert.equal(rt.intval('-017', 0), -15);
  assert.equal(rt.intval('0b11', 0), 3);
  assert.equal(rt.intval('0o17', 0), 0);
  assert.equal(rt.intval('  -0x1f ', 0), -31);
  assert.equal(rt.intval('11', '16'), 17);
  assert.equal(rt.intval('1e3', 16), 483);
  assert.equal(rt.intval('12abc', 10), 12);
  assert.equal(rt.intval('11', 37), 0);
  assert.equal(rt.intval('11', 1), 0);
  // Non-strings ignore the base; default base is 10; explicit null coerces to 0.
  assert.equal(rt.intval(20, 8), 20);
  assert.equal(rt.intval(12.7), 12);
  assert.equal(rt.intval('0x1f'), 0);
  assert.equal(rt.intval('0x1f', null), 31);
  assert.equal(rt.intval(null, 16), 0);
  // Numeric strings with exponent parse as numbers, then cast; INF -> 0.
  assert.equal(rt.intval('1e3'), 1000);
  assert.equal(rt.intval('1e400'), 0);
  // Exact int64 values beyond Number.MAX_SAFE_INTEGER travel as BigInt so
  // (string) keeps every digit; overflow saturates to PHP_INT_MIN/MAX.
  assert.equal(rt.intval('9007199254740991'), 9007199254740991);
  assert.equal(rt.intval('9007199254740992'), 9007199254740992n);
  assert.equal(rt.intval('9223372036854775808'), 9223372036854775807n);
  assert.equal(rt.intval('-9223372036854775809'), -9223372036854775808n);
  assert.equal(rt.intval('1e20'), 9223372036854775807n);
  assert.equal(rt.intval('ffffffffffffffff', 16), 9223372036854775807n);
  // Invalid base types throw PHP's TypeError.
  assert.throws(
    () => rt.intval('11', 'abc'),
    (e) => e.name === 'TypeError' && /Argument #2 \(\$base\) must be of type \?int, string given/.test(e.message)
  );
  assert.throws(() => rt.intval('11', Infinity), (e) => e.name === 'TypeError');
  assert.throws(() => rt.intval('11', []), (e) => e.name === 'TypeError');
  // sprintf()'s %d uses the same int-cast canon (numeric string exponent).
  assert.equal(rt.sprintf('%d', '1e3'), '1000');
});

test('rt.param int coercion uses the shared cast', () => {
  const p = (v) => rt.param({ n: v }, 'n', 'int', false, null);
  assert.equal(p('12'), 12);
  assert.equal(p('12.5'), 12);
  assert.equal(p(' 7 '), 7);
  assert.equal(p('9007199254740993'), 9007199254740993n);
  assert.equal(p('9223372036854775807'), 9223372036854775807n);
  assert.equal(p('-9223372036854775808'), -9223372036854775808n);
  // PHP coerces an out-of-range integer string through double: a value that
  // rounds to PHP_INT_MIN still converts, while positive overflow and values
  // past the rounding window throw TypeError (probed on PHP 8.3.30).
  assert.equal(p('-9223372036854775809'), -9223372036854775808n);
  assert.equal(p('-9223372036854776832'), -9223372036854775808n);
  for (const bad of ['9223372036854775808', '-9223372036854776833', '1e400']) {
    assert.throws(() => p(bad), (e) => e.name === 'TypeError', JSON.stringify(bad));
  }
  assert.throws(() => p(9223372036854775808), (e) => e.name === 'TypeError');
  assert.throws(() => p('abc'), { name: 'TypeError' });
});
