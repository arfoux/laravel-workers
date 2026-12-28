// kernel/tests/php-math.test.mjs - shared PHP 8.3 round() implementation
// (kernel/php-math.mjs), used by Collection::percentage() and rt.round().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phpRound, PHP_ROUND_HALF_UP, PHP_ROUND_HALF_DOWN, PHP_ROUND_HALF_EVEN, PHP_ROUND_HALF_ODD } from '../php-math.mjs';

test('phpRound: half-up default, half modes and negative precision match PHP 8.3', () => {
  assert.equal(PHP_ROUND_HALF_UP, 1);
  assert.equal(PHP_ROUND_HALF_DOWN, 2);
  assert.equal(PHP_ROUND_HALF_EVEN, 3);
  assert.equal(PHP_ROUND_HALF_ODD, 4);
  assert.equal(phpRound(1.005, 2), 1.01);
  assert.equal(phpRound(2.675, 2), 2.68);
  assert.equal(phpRound(-1.005, 2), -1.01);
  const cases = [
    [2.5, 0, 1, 3],
    [2.5, 0, 2, 2],
    [2.5, 0, 3, 2],
    [2.5, 0, 4, 3],
    [3.5, 0, 2, 3],
    [3.5, 0, 3, 4],
    [3.5, 0, 4, 3],
    [-2.5, 0, 1, -3],
    [-2.5, 0, 2, -2],
    [-2.5, 0, 3, -2],
    [-2.5, 0, 4, -3],
    [-3.5, 0, 3, -4],
    [-3.5, 0, 4, -3],
    [1250, -2, 1, 1300],
    [1250, -2, 2, 1200],
    [1250, -2, 3, 1200],
    [1250, -2, 4, 1300],
  ];
  for (const [v, p, m, expected] of cases) {
    assert.equal(phpRound(v, p, m), expected, `phpRound(${v}, ${p}, ${m})`);
  }
});

test('phpRound: large-value early return, non-finite values and invalid mode', () => {
  assert.equal(phpRound(1e20, 2), 1e20);
  assert.equal(phpRound(1e16, -2), 1e16);
  assert.equal(phpRound(Infinity, 2), Infinity);
  assert.equal(phpRound(-Infinity, 2), -Infinity);
  assert.ok(Number.isNaN(phpRound(NaN, 2)));
  // PHP 8.3.30 itself treats unknown numeric modes as HALF_UP (probed); the
  // edge deliberately validates so an invalid rounding rule fails loud.
  for (const bad of [0, 5, -1]) {
    assert.throws(
      () => phpRound(2.5, 0, bad),
      (e) => e.name === 'ValueError' && /valid rounding mode/.test(e.message)
    );
  }
});
