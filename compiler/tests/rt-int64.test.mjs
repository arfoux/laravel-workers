#!/usr/bin/env node
// compiler/tests/rt-int64.test.mjs - exact int64 values in the compiled runtime.
//
// (int) / intval() used to return a JS Number; values beyond 2^53 rounded, so
// `(string) (int) "9007199254740993"` printed the wrong digits. Exact values
// outside Number.MAX_SAFE_INTEGER now travel as BigInt while in-range values
// stay plain numbers (the runtime's ordinary arithmetic/comparison canon).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRt } from '../runtime/rt-from-context.mjs';
import { transpile } from '../src/transpiler.mjs';

const rt = buildRt({}, { strict: false, data: {} });

test('rt-int64: (int)/(string) keeps int64 digits beyond Number.MAX_SAFE_INTEGER', () => {
  const big = rt.intval('9007199254740993');
  assert.equal(typeof big, 'bigint');
  assert.equal(big, 9007199254740993n);
  assert.equal(rt.str(big), '9007199254740993');

  const { code, errors } = transpile('<?php echo (string) (int) "9007199254740993";', { view: true });
  assert.deepEqual(errors, []);
  const viewRt = buildRt({}, { strict: false, data: {} });
  const main = new Function('rt', 'return ' + code.replace(/^export default /, '') + ';')();
  main(viewRt);
  assert.equal(viewRt.__output, '9007199254740993');
});

test('rt-int64: arithmetic, comparison, echo, sprintf and json_encode stay exact', () => {
  const base = rt.intval('9007199254740992');
  const big = rt.intval('9007199254740993');
  assert.equal(rt.add(base, 1), 9007199254740993n);
  assert.equal(rt.sub(big, 1), 9007199254740992n);
  assert.equal(rt.mul(big, 2), 18014398509481986n);
  assert.equal(rt.inc(base), big);
  assert.equal(rt.lt(base, big), true);
  assert.equal(rt.gt(big, base), true);
  assert.equal(rt.looseEq(big, '9007199254740993'), true);
  assert.equal(rt.looseEq(big, '9007199254740992'), false);
  assert.equal(rt.strictEq(big, rt.intval('9007199254740993')), true);
  assert.equal(rt.sprintf('%d', big), '9007199254740993');
  assert.equal(rt.json_encode({ id: big }), '{"id":9007199254740993}');
  const outRt = buildRt({}, { strict: false, data: {} });
  outRt.echo(big);
  assert.equal(outRt.__output, '9007199254740993');
});

test('rt-int64: ++/-- cross the safe-integer boundary without rounding', () => {
  assert.equal(rt.inc(Number.MAX_SAFE_INTEGER), 9007199254740992n);
  assert.equal(rt.dec(9007199254740992n), 9007199254740991);
  assert.equal(rt.inc('9007199254740993'), 9007199254740994n);
  assert.equal(rt.dec('9007199254740993'), 9007199254740992n);
  // Int64 overflow becomes float in PHP.
  assert.equal(rt.inc(9223372036854775807n), 9223372036854775808);
  assert.equal(typeof rt.inc(9223372036854775807n), 'number');
  assert.equal(rt.dec(-9223372036854775808n), -(2 ** 63));
  assert.equal(typeof rt.dec(-9223372036854775808n), 'number');
});
