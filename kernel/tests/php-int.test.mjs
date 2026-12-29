// kernel/tests/php-int.test.mjs - the shared PHP 8.3 (int) cast / intval()
// canon (kernel/php-int.mjs). Expected values probed against PHP 8.3.30.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phpIntCast, phpIntCastExact, phpIntval, phpIntvalExact } from '../php-int.mjs';
import { phpIntCast as ratelimitIntCast } from '../ratelimit.mjs';

test('phpIntCast: scalars, numeric strings and non-finite values', () => {
  assert.equal(phpIntCast(null), 0);
  assert.equal(phpIntCast(undefined), 0);
  assert.equal(phpIntCast(false), 0);
  assert.equal(phpIntCast(true), 1);
  assert.equal(phpIntCast(12.9), 12);
  assert.equal(phpIntCast(-12.9), -12);
  assert.equal(phpIntCast(0), 0);
  assert.equal(phpIntCast(-0), 0);
  assert.equal(phpIntCast(NaN), 0);
  assert.equal(phpIntCast(Infinity), 0);
  assert.equal(phpIntCast(-Infinity), 0);
  assert.equal(phpIntCast('1e3'), 1000);
  assert.equal(phpIntCast('  -12.9abc'), -12);
  assert.equal(phpIntCast('1e400'), 0);
  assert.equal(phpIntCast('abc'), 0);
  assert.equal(phpIntCast('12abc'), 12);
  assert.equal(phpIntCast('0x1A'), 0);
  assert.equal(phpIntCast('0b11'), 0);
  assert.equal(phpIntCast('017'), 17);
  assert.equal(phpIntCast('  +7 '), 7);
});

test('phpIntCast: signed 64-bit saturation and array/object casts', () => {
  assert.equal(phpIntCast('9223372036854775807'), 2 ** 63);
  assert.equal(phpIntCast('9223372036854775808'), 2 ** 63);
  assert.equal(phpIntCast('9999999999999999999999999999'), 2 ** 63);
  assert.equal(phpIntCast('-9223372036854775808'), -(2 ** 63));
  assert.equal(phpIntCast('-9223372036854775809'), -(2 ** 63));
  assert.equal(phpIntCast('1e20'), 2 ** 63);
  assert.equal(phpIntCast(-(2 ** 70)), -(2 ** 63));
  assert.equal(phpIntCast([]), 0);
  assert.equal(phpIntCast([1]), 1);
  assert.equal(phpIntCast({}), 0);
  assert.equal(phpIntCast({ a: 1 }), 1);
  assert.equal(phpIntCast({ __lwObject: true }), 1);
  assert.equal(phpIntCast({ __lwOrder: [] }), 0);
  assert.equal(phpIntCast({ __lwOrder: ['a'] }), 1);
});

test('phpIntval: base detection, arbitrary bases, prefixes and invalid digits', () => {
  assert.equal(phpIntval('0x1f', 16), 31);
  assert.equal(phpIntval('0x1f', 0), 31);
  assert.equal(phpIntval('-0x1f', 0), -31);
  assert.equal(phpIntval('+0X1F', 0), 31);
  assert.equal(phpIntval('0b11', 0), 3);
  assert.equal(phpIntval('-0b11', 0), -3);
  assert.equal(phpIntval('0o17', 0), 0);
  assert.equal(phpIntval('017', 0), 15);
  assert.equal(phpIntval('-017', 0), -15);
  assert.equal(phpIntval('08', 0), 0);
  assert.equal(phpIntval('  -0x1f ', 0), -31);
  assert.equal(phpIntval('11', 0), 11);
  assert.equal(phpIntval('101', 2), 5);
  assert.equal(phpIntval('zz', 36), 1295);
  assert.equal(phpIntval('1e3', 16), 483);
  assert.equal(phpIntval('12abc', 10), 12);
  assert.equal(phpIntval('11', 1), 0);
  assert.equal(phpIntval('11', 37), 0);
  assert.equal(phpIntval('11', -1), 0);
  assert.equal(phpIntval('0x1fzz', 16), 31);
});

test('phpIntval: value/base coercion, saturation and invalid base types', () => {
  assert.equal(phpIntval(20, 8), 20);
  assert.equal(phpIntval(12.7, 16), 12);
  assert.equal(phpIntval(true, 16), 1);
  assert.equal(phpIntval(null, 16), 0);
  assert.equal(phpIntval('11', '16'), 17);
  assert.equal(phpIntval('11', 16.9), 17);
  assert.equal(phpIntval('0x1f', null), 31);
  assert.equal(phpIntval('11', false), 11);
  assert.equal(phpIntval('11', true), 0);
  assert.equal(phpIntval('913e3'), 913000);
  assert.equal(phpIntval('9223372036854775808'), 2 ** 63);
  assert.equal(phpIntval('9223372036854775809', 10), 2 ** 63);
  assert.equal(phpIntval('-9223372036854775809', 10), -(2 ** 63));
  assert.equal(phpIntval('ffffffffffffffff', 16), 2 ** 63);
  assert.equal(phpIntval('-8000000000000000', 16), -(2 ** 63));
  assert.equal(phpIntval('zzzzzzzzzzzzzzzzzzzzzz', 36), 2 ** 63);
  assert.throws(
    () => phpIntval('11', 'abc'),
    (e) =>
      e.name === 'TypeError' &&
      /intval\(\): Argument #2 \(\$base\) must be of type \?int, string given/.test(e.message)
  );
  assert.throws(() => phpIntval('11', Infinity), { name: 'TypeError' });
  assert.throws(() => phpIntval('11', NaN), { name: 'TypeError' });
  assert.throws(() => phpIntval('11', []), { name: 'TypeError' });
  assert.throws(() => phpIntval(20, 'abc'), { name: 'TypeError' });
});

test('phpIntCastExact: preserves exact int64 values outside JS safe integers', () => {
  assert.equal(phpIntCastExact('42'), 42);
  assert.equal(phpIntCastExact('9007199254740991'), 9007199254740991);
  assert.equal(typeof phpIntCastExact('9007199254740992'), 'bigint');
  assert.equal(phpIntCastExact('9007199254740993'), 9007199254740993n);
  assert.equal(phpIntCastExact('9223372036854775807'), 9223372036854775807n);
  assert.equal(phpIntCastExact('9223372036854775808'), 9223372036854775807n);
  assert.equal(phpIntCastExact('-9223372036854775808'), -9223372036854775808n);
  assert.equal(phpIntCastExact('-9223372036854775809'), -9223372036854775808n);
  assert.equal(phpIntCastExact('1e20'), 9223372036854775807n);
  assert.equal(phpIntCastExact(12.9), 12);
});

test('phpIntvalExact: arbitrary bases keep exact int64 values', () => {
  assert.equal(phpIntvalExact('0x1f', 0), 31);
  assert.equal(phpIntvalExact('11', 16), 17);
  assert.equal(phpIntvalExact('11', 37), 0);
  assert.equal(phpIntvalExact('9007199254740993'), 9007199254740993n);
  assert.equal(phpIntvalExact('ffffffffffffffff', 16), 9223372036854775807n);
  assert.equal(phpIntvalExact('-8000000000000000', 16), -9223372036854775808n);
});

test('ratelimit re-exports the shared phpIntCast', () => {
  assert.equal(ratelimitIntCast, phpIntCast);
});
