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
import { phpStringCast } from '../../kernel/str.mjs';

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

test('rt-int64: string casts and number_format keep exact integer digits', () => {
  assert.equal(phpStringCast(9007199254740991), '9007199254740991');
  assert.equal(phpStringCast(9007199254740992n), '9007199254740992');
  assert.equal(phpStringCast(9223372036854775807n), '9223372036854775807');
  assert.equal(phpStringCast(-9223372036854775808n), '-9223372036854775808');
  assert.equal(rt.str(9007199254740991), '9007199254740991');
  assert.equal(rt.str(9007199254740992n), '9007199254740992');

  assert.equal(rt.number_format(9007199254740993n), '9,007,199,254,740,993');
  assert.equal(rt.number_format(9007199254740993n, 2), '9,007,199,254,740,993.00');
  assert.equal(rt.number_format(9007199254740993n, 2, ',', '.'), '9.007.199.254.740.993,00');
  assert.equal(rt.number_format(-9007199254740993n), '-9,007,199,254,740,993');
  assert.equal(rt.number_format(9223372036854775807n), '9,223,372,036,854,775,807');
  assert.equal(rt.number_format(-9223372036854775808n, 0, ',', '.'), '-9.223.372.036.854.775.808');
  assert.equal(rt.number_format(1234n, 2, ',', '_'), '1_234,00');
  assert.equal(rt.number_format(15n, -1), '20');
  assert.equal(rt.number_format(14n, -1), '10');
  assert.equal(rt.number_format(-15n, -1), '-20');
});

test('rt-int64: unary minus on integer zero serializes as 0, not -0', () => {
  const run = (php) => {
    const { code, errors } = transpile(php, { view: true });
    assert.deepEqual(errors, []);
    const viewRt = buildRt({}, { strict: false, data: {} });
    new Function('rt', 'return ' + code.replace(/^export default /, '') + ';')()(viewRt);
    return viewRt.__output;
  };
  assert.equal(run('<?php $v = 0; echo json_encode(["negate" => -$v]);'), '{"negate":0}');
  assert.equal(run('<?php $v = intval("9007199254740993"); echo (string) (-$v);'), '-9007199254740993');
  assert.equal(run('<?php $v = 1.5; echo json_encode(["negate" => -$v]);'), '{"negate":-1.5}');
  assert.equal(typeof rt.neg(-9223372036854775808n), 'number');
  assert.equal(rt.neg(-9223372036854775808n), 2 ** 63);
});

test('rt-int64: PHP byte-string escapes survive strlen/substr/mb_* and reject JSON', () => {
  const php = `<?php
$hex = "\\xC3\\xA9";
$bad = "\\xFF";
$s = substr("😀a", 0, 3);
echo strlen($hex), "|", mb_strlen($hex), "|", mb_strtoupper($hex), "|",
  strlen($bad), "|", strlen(substr($bad, 0, 1)), "|", mb_strlen(substr($bad, 0, 1)), "|",
  mb_strlen(mb_strtoupper($bad)), "|", strlen($s), "|", json_encode($s) === false ? "false" : "bad";
`;
  const { code, errors } = transpile(php, { view: true });
  assert.deepEqual(errors, []);
  const viewRt = buildRt({}, { strict: false, data: {} });
  new Function('rt', 'return ' + code.replace(/^export default /, '') + ';')()(viewRt);
  assert.equal(viewRt.__output, '2|1|É|1|1|1|1|3|false');

  const bad = String.fromCharCode(0xdcff);
  assert.equal(rt.json_encode(bad), false);
  assert.throws(
    () => rt.json({ bad }),
    (e) => e.message === 'Malformed UTF-8 characters, possibly incorrectly encoded'
  );
});
