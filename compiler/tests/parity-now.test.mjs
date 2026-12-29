#!/usr/bin/env node
// compiler/tests/parity-now.test.mjs — harness byte-parity untuk rt.now()
// Freeze date UTC 2024-02-29 15:04:05 UTC, bandingkan rt.now() output dengan ekspektasi PHP hardcode.
//
// A `.test.mjs` name since 2026-11-11 (S2): auto-discovery in
// `tools/run-tests.mjs` matches `*.test.mjs` only, so as `parity-now.mjs` this
// harness ran nowhere in CI.

import { buildRt } from '../runtime/rt-from-context.mjs';
import { makeDateValue, setModelLocale } from '../../kernel/model.mjs';

// Freeze Date globally — rt.now() uses new Date() internally
const FIXED_MS = Date.UTC(2024, 1, 29, 15, 4, 5);
const OrigDate = globalThis.Date;
class FrozenDate extends OrigDate {
  constructor(...args) {
    if (args.length === 0) super(FIXED_MS);
    else super(...args);
  }
  static now() { return FIXED_MS; }
  static UTC(...a) { return OrigDate.UTC(...a); }
  static parse(s) { return OrigDate.parse(s); }
}
globalThis.Date = FrozenDate;

const rt = buildRt({}, { strict: false });
const now = rt.now();

// Hardcoded PHP expectations for 2024-02-29 15:04:05 UTC
const U = '1709219045';
const U_NUM = 1709219045;

// Carbon mutators mutate the receiver (PHP Carbon 3), so every mutating check
// starts from a fresh `now()` instead of reusing the instance formatted above.
const fresh = () => rt.now();
let total = 0, passed = 0, failed = 0;
function check(name, got, expected) {
  total++;
  const ok = Object.is(got, expected);
  if (ok) { passed++; console.log(`ok ${total} - ${name}`); }
  else { failed++; console.log(`not ok ${total} - ${name}`); console.log(`  ---`); console.log(`    expected: ${JSON.stringify(expected)}`); console.log(`    got:      ${JSON.stringify(got)}`); console.log(`  ...`); }
}

// Temporarily point the frozen Date at another instant for rt.now().
function withFrozenInstant(ms, fn) {
  const savedNow = FrozenDate.now;
  FrozenDate.now = () => ms;
  try { return fn(); } finally { FrozenDate.now = savedNow; }
}

// 1: Y-m-d H:i:s
check("format Y-m-d H:i:s", now.format('Y-m-d H:i:s'), '2024-02-29 15:04:05');
// 2: Y-m-d
check("format Y-m-d", now.format('Y-m-d'), '2024-02-29');
check("format M-MM repeats each M", now.format('M-MM'), 'Feb-FebFeb');
// 3: H:i:s
check("format H:i:s", now.format('H:i:s'), '15:04:05');
// 4: n/j/G/g/a/A/U combined — test as single string with separators
check("format n/j/G/g/a/A/U", now.format('n/j/G/g/a/A/U'), `2/29/15/3/pm/PM/${U}`);
// 5: U alone
check("format U", now.format('U'), U);
// 6: n
check("format n", now.format('n'), '2');
// 7: j
check("format j", now.format('j'), '29');
// 8: G
check("format G", now.format('G'), '15');
// 9: g (12h)
check("format g", now.format('g'), '3');
// 10: a
check("format a", now.format('a'), 'pm');
// 11: A
check("format A", now.format('A'), 'PM');
// 12: addDays(1)
check("addDays(1) -> 2024-03-01", fresh().addDays(1).format('Y-m-d'), '2024-03-01');
check("addDays(1) Y-m-d H:i:s", fresh().addDays(1).format('Y-m-d H:i:s'), '2024-03-01 15:04:05');
// 13: subDays(1)
check("subDays(1) -> 2024-02-28", fresh().subDays(1).format('Y-m-d'), '2024-02-28');
// 14: addHours(24) == addDays(1)
check("addHours(24) -> 2024-03-01", fresh().addHours(24).format('Y-m-d H:i:s'), '2024-03-01 15:04:05');
// 15: timestamp
check("timestamp", fresh().timestamp, U_NUM);
// 16: getTimestamp()
check("getTimestamp()", fresh().getTimestamp(), U_NUM);
// 17: toDateString()
check("toDateString()", fresh().toDateString(), '2024-02-29');
// 18: toDateTimeString()
check("toDateTimeString()", fresh().toDateTimeString(), '2024-02-29 15:04:05');
// 19: startOfDay()
check("startOfDay()", fresh().startOfDay().format('Y-m-d H:i:s'), '2024-02-29 00:00:00');
// 20: endOfMonth()
const feb = fresh().endOfMonth();
check("endOfMonth()", feb.format('Y-m-d H:i:s'), '2024-02-29 23:59:59');
check("endOfMonth() microseconds", feb.jsonSerialize(), '2024-02-29T23:59:59.999999Z');
// 21: toIso8601String()
check("toIso8601String()", fresh().toIso8601String(), '2024-02-29T15:04:05+00:00');
// 22: diffForHumans()
check("diffForHumans()", fresh().diffForHumans(fresh().addDays(1)), '1 day before');
// 23: app.locale defaults translatedFormat()
const idRt = buildRt({ config: { 'app.locale': 'id', 'app.timezone': 'UTC' } }, { strict: false });
check("translatedFormat app.locale=id", idRt.now().translatedFormat('l, j F Y'), 'Kamis, 29 Februari 2024');

// 24: A5-8 wiring — buildRt propagates app.locale into the kernel model locale.
check(
  "model makeDateValue translatedFormat app.locale=id",
  makeDateValue('2026-10-20 00:00:00', 'UTC').translatedFormat('j M Y'),
  '20 Okt 2026'
);
setModelLocale('en');

// America/New_York DST fold/gap arithmetic matches PHP 8.3.
const nyRt = buildRt({ config: { 'app.timezone': 'America/New_York' } }, { strict: false });

// 2026-11-02 01:30:00 EST (U=1793601000) subDays(1) -> 2026-11-01 01:30:00 EST (U=1793514600)
const foldSub = withFrozenInstant(1793601000 * 1000, () => nyRt.now().subDays(1));
check("NY subDays(1) across fold keeps EST", foldSub.format('Y-m-d H:i:s T'), '2026-11-01 01:30:00 EST');
check("NY subDays(1) across fold U", foldSub.format('U'), '1793514600');

// 2026-10-31 01:30:00 EDT (U=1793424600) addDays(1) -> 2026-11-01 01:30:00 EDT (U=1793511000)
const foldAdd = withFrozenInstant(1793424600 * 1000, () => nyRt.now().addDays(1));
check("NY addDays(1) across fold keeps EDT", foldAdd.format('Y-m-d H:i:s T'), '2026-11-01 01:30:00 EDT');
check("NY addDays(1) across fold U", foldAdd.format('U'), '1793511000');

// 2026-03-07 02:30:00 EST (U=1772868600) addDays(1) -> 2026-03-08 03:30:00 EDT (U=1772955000)
const gapAdd = withFrozenInstant(1772868600 * 1000, () => nyRt.now().addDays(1));
check("NY addDays(1) across spring gap shifts forward", gapAdd.format('Y-m-d H:i:s T'), '2026-03-08 03:30:00 EDT');
check("NY addDays(1) across spring gap U", gapAdd.format('U'), '1772955000');

// 2026-03-09 02:30:00 EDT (U=1773037800) subDays(1) -> 2026-03-08 03:30:00 EDT (U=1772955000)
const gapSub = withFrozenInstant(1773037800 * 1000, () => nyRt.now().subDays(1));
check("NY subDays(1) across spring gap shifts forward", gapSub.format('Y-m-d H:i:s T'), '2026-03-08 03:30:00 EDT');
check("NY subDays(1) across spring gap U", gapSub.format('U'), '1772955000');

console.log(`1..${total}`);
console.log(`# passed ${passed}/${total}`);
if (failed) { console.log(`# FAIL ${failed} failed`); process.exit(1); }
else { console.log(`# PASS`); }

globalThis.Date = OrigDate;
