// kernel/tests/date-format.test.mjs — PHP date() tokens and timezone names.
//
// The compiled runtime's Carbon stub and model date values share one formatter
// (kernel/date-format.mjs). These expectations were produced by PHP 8.3 with
// `(new DateTime($instant))->setTimezone(new DateTimeZone($zone))->format($fmt)`
// — the same bytes Laravel's Carbon renders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPhpDate, translatedFormatPhpDate, isoUtcMicro, timezoneAbbr, diffForHumansPhp, wallClockToUtcMs } from '../date-format.mjs';
import { TZ_ZONE_TABLE } from '../tz-abbr.mjs';

const TOKENS = 'c|r|T|P|O|e|u|v|L|o|W|z|t|N|w|S|D|l|F|M|Y|y|U';

test('PHP date() tokens match PHP 8.3 across zones and DST boundaries', () => {
  const rows = [
    [
      '2026-12-29T07:31:25Z',
      'UTC',
      '2026-12-29T07:31:25+00:00|Tue, 29 Dec 2026 07:31:25 +0000|UTC|+00:00|+0000|UTC|000000|000|0|2026|53|362|31|2|2|th|Tue|Tuesday|December|Dec|2026|26|1798529485',
    ],
    [
      '2026-01-10T08:00:00Z',
      'Asia/Jakarta',
      '2026-01-10T15:00:00+07:00|Sat, 10 Jan 2026 15:00:00 +0700|WIB|+07:00|+0700|Asia/Jakarta|000000|000|0|2026|02|9|31|6|6|th|Sat|Saturday|January|Jan|2026|26|1768032000',
    ],
    [
      '2026-03-08T06:30:00Z',
      'America/New_York',
      '2026-03-08T01:30:00-05:00|Sun, 08 Mar 2026 01:30:00 -0500|EST|-05:00|-0500|America/New_York|000000|000|0|2026|10|66|31|7|0|th|Sun|Sunday|March|Mar|2026|26|1772951400',
    ],
    [
      '2026-03-09T06:30:00Z',
      'America/New_York',
      '2026-03-09T02:30:00-04:00|Mon, 09 Mar 2026 02:30:00 -0400|EDT|-04:00|-0400|America/New_York|000000|000|0|2026|11|67|31|1|1|th|Mon|Monday|March|Mar|2026|26|1773037800',
    ],
    [
      '2026-11-01T05:30:00Z',
      'America/New_York',
      '2026-11-01T01:30:00-04:00|Sun, 01 Nov 2026 01:30:00 -0400|EDT|-04:00|-0400|America/New_York|000000|000|0|2026|44|304|30|7|0|st|Sun|Sunday|November|Nov|2026|26|1793511000',
    ],
    [
      '2026-07-15T12:00:00Z',
      'Europe/Paris',
      '2026-07-15T14:00:00+02:00|Wed, 15 Jul 2026 14:00:00 +0200|CEST|+02:00|+0200|Europe/Paris|000000|000|0|2026|29|195|31|3|3|th|Wed|Wednesday|July|Jul|2026|26|1784116800',
    ],
    [
      '2026-01-15T12:00:00Z',
      'Asia/Kolkata',
      '2026-01-15T17:30:00+05:30|Thu, 15 Jan 2026 17:30:00 +0530|IST|+05:30|+0530|Asia/Kolkata|000000|000|0|2026|03|14|31|4|4|th|Thu|Thursday|January|Jan|2026|26|1768478400',
    ],
    [
      '2026-01-15T12:00:00Z',
      'Pacific/Chatham',
      '2026-01-16T01:45:00+13:45|Fri, 16 Jan 2026 01:45:00 +1345|+1345|+13:45|+1345|Pacific/Chatham|000000|000|0|2026|03|15|31|5|5|th|Fri|Friday|January|Jan|2026|26|1768478400',
    ],
  ];
  for (const [iso, tz, expected] of rows) {
    assert.equal(formatPhpDate(Date.parse(iso), TOKENS, tz), expected, `${iso} in ${tz}`);
  }
});

test('wallClockToUtcMs resolves DST gaps forward and folds to the earlier offset', () => {
  // Spring-forward gap: 2026-03-08 02:30 does not exist in New York; PHP
  // shifts it forward to 03:30 EDT (U=1772955000).
  const gap = wallClockToUtcMs(2026, 3, 8, 2, 30, 0, 'America/New_York');
  assert.equal(gap, 1772955000000);
  assert.equal(
    formatPhpDate(gap, 'Y-m-d H:i:s T P U', 'America/New_York'),
    '2026-03-08 03:30:00 EDT -04:00 1772955000',
  );
  // A source offset does not stop a gap from shifting forward (addDays).
  assert.equal(wallClockToUtcMs(2026, 3, 8, 2, 30, 0, 'America/New_York', -18000), 1772955000000);

  // Fall-back fold: 2026-11-01 01:30 is ambiguous; PHP's default parse picks
  // the earlier instant (EDT, U=1793511000).
  const fold = wallClockToUtcMs(2026, 11, 1, 1, 30, 0, 'America/New_York');
  assert.equal(fold, 1793511000000);
  assert.equal(
    formatPhpDate(fold, 'Y-m-d H:i:s T P U', 'America/New_York'),
    '2026-11-01 01:30:00 EDT -04:00 1793511000',
  );
  // Day arithmetic passes the source instant's offset: EST stays EST in the fold.
  const foldEst = wallClockToUtcMs(2026, 11, 1, 1, 30, 0, 'America/New_York', -18000);
  assert.equal(foldEst, 1793514600000);
  assert.equal(
    formatPhpDate(foldEst, 'Y-m-d H:i:s T P U', 'America/New_York'),
    '2026-11-01 01:30:00 EST -05:00 1793514600',
  );
  assert.equal(wallClockToUtcMs(2026, 11, 1, 1, 30, 0, 'America/New_York', -14400), 1793511000000);

  // UTC and non-DST zones keep plain wall-clock arithmetic.
  assert.equal(wallClockToUtcMs(2026, 1, 15, 12, 0, 0, 'UTC'), Date.UTC(2026, 0, 15, 12, 0, 0));
  assert.equal(wallClockToUtcMs(2026, 1, 15, 12, 0, 0, 'Asia/Jakarta'), Date.UTC(2026, 0, 15, 5, 0, 0));
});

test('token I reports daylight saving in standard-DST zones', () => {
  const rows = [
    ['2026-01-15T12:00:00Z', 'America/New_York', '0'],
    ['2026-07-15T12:00:00Z', 'America/New_York', '1'],
    ['2026-03-08T06:30:00Z', 'America/New_York', '0'],
    ['2026-03-09T06:30:00Z', 'America/New_York', '1'],
    ['2026-11-01T05:30:00Z', 'America/New_York', '1'],
    ['2026-01-15T12:00:00Z', 'Europe/Paris', '0'],
    ['2026-07-15T12:00:00Z', 'Europe/Paris', '1'],
    ['2026-01-15T12:00:00Z', 'Australia/Sydney', '1'],
    ['2026-07-15T12:00:00Z', 'Australia/Sydney', '0'],
    ['2026-06-15T12:00:00Z', 'Asia/Jakarta', '0'],
    ['2026-06-15T12:00:00Z', 'UTC', '0'],
  ];
  for (const [iso, tz, expected] of rows) {
    assert.equal(formatPhpDate(Date.parse(iso), 'I', tz), expected, `${iso} in ${tz}`);
  }
});

test('microseconds v/u come from the supplied fractional clock', () => {
  const ms = Date.parse('2026-12-29T07:31:25.123Z');
  assert.equal(formatPhpDate(ms, 'Y-m-d H:i:s.u', 'UTC', 123456), '2026-12-29 07:31:25.123456');
  assert.equal(formatPhpDate(ms, 'v', 'UTC', 123456), '123');
  assert.equal(isoUtcMicro(ms, 165502), '2026-12-29T07:31:25.165502Z');
});

test('translatedFormat uses Carbon locale names and PHP tokens elsewhere', () => {
  const ms = Date.parse('2026-12-29T07:31:25Z');
  assert.equal(
    translatedFormatPhpDate(ms, 'l, j F Y', 'Asia/Jakarta', 'id'),
    'Selasa, 29 Desember 2026',
  );
  assert.equal(
    translatedFormatPhpDate(ms, 'D M Y', 'UTC', 'id'),
    'Sel Des 2026',
  );
});

test('diffForHumans matches Carbon default wording and thresholds', () => {
  const now = Date.parse('2026-12-29T07:31:32Z');
  const at = (iso) => Date.parse(iso);
  const diff = (iso, opts = {}) => diffForHumansPhp(at(iso), now, 'UTC', opts.locale || 'en', !!opts.explicit);
  assert.equal(diff('2026-01-15T08:00:00Z'), '11 months ago');
  assert.equal(diff('2027-01-03T07:31:32Z'), '5 days from now');
  assert.equal(diff('2026-12-29T07:31:32Z'), '0 seconds ago');
  assert.equal(diff('2026-12-29T07:31:31Z'), '1 second ago');
  assert.equal(diff('2026-12-29T07:31:30Z'), '2 seconds ago');
  assert.equal(diff('2026-12-29T07:32:32Z'), '1 minute from now');
  assert.equal(diff('2026-12-29T08:31:32Z'), '1 hour from now');
  assert.equal(diff('2026-12-22T07:31:32Z'), '1 week ago');
  assert.equal(diff('2026-12-29T07:31:32Z', { explicit: true }), '0 seconds before');
  assert.equal(diff('2027-01-03T07:31:32Z', { explicit: true }), '5 days after');
  assert.equal(diff('2026-01-15T08:00:00Z', { locale: 'id' }), '11 bulan yang lalu');
  assert.equal(diff('2027-01-03T07:31:32Z', { locale: 'id' }), '5 hari dari sekarang');
});

test('timezone abbreviations match PHP for named, numeric, alias and canonical zones', () => {
  assert.equal(timezoneAbbr(Date.parse('2026-01-10T08:00:00Z'), 'Asia/Jakarta'), 'WIB');
  assert.equal(timezoneAbbr(Date.parse('2026-01-10T08:00:00Z'), 'Asia/Makassar'), 'WITA');
  assert.equal(timezoneAbbr(Date.parse('2026-01-10T08:00:00Z'), 'Asia/Jayapura'), 'WIT');
  assert.equal(timezoneAbbr(Date.parse('2026-01-10T08:00:00Z'), 'America/New_York'), 'EST');
  assert.equal(timezoneAbbr(Date.parse('2026-07-10T08:00:00Z'), 'America/New_York'), 'EDT');
  assert.equal(timezoneAbbr(Date.parse('2026-01-15T12:00:00Z'), 'Asia/Calcutta'), 'IST');
  assert.equal(timezoneAbbr(Date.parse('2026-01-15T12:00:00Z'), 'Etc/GMT+5'), '-05');
  assert.equal(timezoneAbbr(Date.parse('2026-01-15T12:00:00Z'), 'Pacific/Chatham'), '+1345');
  assert.equal(timezoneAbbr(Date.parse('2026-07-15T12:00:00Z'), 'Pacific/Chatham'), '+1245');
  assert.equal(timezoneAbbr(Date.parse('2026-01-15T12:00:00Z'), 'Factory'), '-00');
  assert.equal(timezoneAbbr(Date.parse('2026-01-15T12:00:00Z'), 'GMT+0'), 'GMT+0000');
});

test('negative-DST and Ramadan zones report PHP T/I/P/c/r around transitions', () => {
  const FORMAT = 'c|r|T|P|O|I|Z';
  const rows = [
    // Europe/Dublin: summer IST is standard time (I=0), winter GMT is DST (I=1).
    ['2026-01-15T12:00:00Z', 'Europe/Dublin', '2026-01-15T12:00:00+00:00|Thu, 15 Jan 2026 12:00:00 +0000|GMT|+00:00|+0000|1|0'],
    ['2026-07-15T12:00:00Z', 'Europe/Dublin', '2026-07-15T13:00:00+01:00|Wed, 15 Jul 2026 13:00:00 +0100|IST|+01:00|+0100|0|3600'],
    ['2026-01-15T12:00:00Z', 'Eire', '2026-01-15T12:00:00+00:00|Thu, 15 Jan 2026 12:00:00 +0000|GMT|+00:00|+0000|1|0'],
    // Africa/Casablanca and Africa/El_Aaiun switch to +00 (I=1) for Ramadan.
    ['2026-02-15T01:59:59Z', 'Africa/Casablanca', '2026-02-15T02:59:59+01:00|Sun, 15 Feb 2026 02:59:59 +0100|+01|+01:00|+0100|0|3600'],
    ['2026-02-15T02:00:00Z', 'Africa/Casablanca', '2026-02-15T02:00:00+00:00|Sun, 15 Feb 2026 02:00:00 +0000|+00|+00:00|+0000|1|0'],
    ['2026-03-22T01:59:59Z', 'Africa/Casablanca', '2026-03-22T01:59:59+00:00|Sun, 22 Mar 2026 01:59:59 +0000|+00|+00:00|+0000|1|0'],
    ['2026-03-22T02:00:00Z', 'Africa/Casablanca', '2026-03-22T03:00:00+01:00|Sun, 22 Mar 2026 03:00:00 +0100|+01|+01:00|+0100|0|3600'],
    ['2026-02-15T02:00:00Z', 'Africa/El_Aaiun', '2026-02-15T02:00:00+00:00|Sun, 15 Feb 2026 02:00:00 +0000|+00|+00:00|+0000|1|0'],
    ['2026-07-15T12:00:00Z', 'Africa/El_Aaiun', '2026-07-15T13:00:00+01:00|Wed, 15 Jul 2026 13:00:00 +0100|+01|+01:00|+0100|0|3600'],
    // 30-minute DST: Australia/Lord_Howe.
    ['2026-01-15T12:00:00Z', 'Australia/Lord_Howe', '2026-01-15T23:00:00+11:00|Thu, 15 Jan 2026 23:00:00 +1100|+11|+11:00|+1100|1|39600'],
    ['2026-07-15T12:00:00Z', 'Australia/Lord_Howe', '2026-07-15T22:30:00+10:30|Wed, 15 Jul 2026 22:30:00 +1030|+1030|+10:30|+1030|0|37800'],
  ];
  for (const [iso, tz, expected] of rows) {
    assert.equal(formatPhpDate(Date.parse(iso), FORMAT, tz), expected, `${iso} in ${tz}`);
  }
});

test('token I follows isdst even when the offset is unchanged', () => {
  const rows = [
    ['2024-01-15T12:00:00Z', 'America/Asuncion', '1'],
    ['2025-01-15T12:00:00Z', 'America/Asuncion', '0'],
    ['2025-01-15T12:00:00Z', 'America/Coyhaique', '1'],
    ['2025-04-15T12:00:00Z', 'America/Coyhaique', '0'],
  ];
  for (const [iso, tz, expected] of rows) {
    assert.equal(formatPhpDate(Date.parse(iso), 'P T I', tz), `-03:00 -03 ${expected}`);
    assert.equal(timezoneAbbr(Date.parse(iso), tz), '-03');
  }
});

test('legacy fixed zone names stay fixed and match PHP abbreviations', () => {
  const rows = [
    ['CET', '2026-07-15T12:00:00Z', 'CET +01:00 0 3600'],
    ['EET', '2026-07-15T12:00:00Z', 'EET +02:00 0 7200'],
    ['MET', '2026-07-15T12:00:00Z', 'MET +01:00 0 3600'],
    ['WET', '2026-07-15T12:00:00Z', 'WET +00:00 0 0'],
  ];
  for (const [tz, iso, expected] of rows) {
    assert.equal(formatPhpDate(Date.parse(iso), 'T P I Z', tz), expected, tz);
  }
});

test('PHP tzdata transitions win over runtime Intl divergence zones', () => {
  // PHP 8.3 tzdata 2025.2 vs the runtime ICU: Canada's 2026 fall-back and
  // Chisinau's 2026 spring-forward occur at PHP's instants, not ICU's.
  const rows = [
    ['2026-11-01T07:59:59Z', 'America/Vancouver', 'PDT|1|-25200|-07:00'],
    ['2026-11-01T08:59:59Z', 'America/Vancouver', 'PDT|1|-25200|-07:00'],
    ['2026-11-01T09:00:00Z', 'America/Vancouver', 'PST|0|-28800|-08:00'],
    ['2026-11-01T07:59:59Z', 'America/Edmonton', 'MDT|1|-21600|-06:00'],
    ['2026-11-01T08:00:00Z', 'America/Edmonton', 'MST|0|-25200|-07:00'],
    ['2026-03-28T23:59:59Z', 'Europe/Chisinau', 'EET|0|7200|+02:00'],
    ['2026-03-29T00:00:00Z', 'Europe/Chisinau', 'EEST|1|10800|+03:00'],
  ];
  for (const [iso, tz, expected] of rows) {
    assert.equal(formatPhpDate(Date.parse(iso), 'T|I|Z|P', tz), expected, `${iso} in ${tz}`);
  }
});

test('Factory and GMT+0 canonical tokens match PHP', () => {
  const ms = Date.parse('2026-01-15T12:00:00Z');
  assert.equal(formatPhpDate(ms, 'e|T|I|P|c', 'Factory'), 'Factory|-00|0|+00:00|2026-01-15T12:00:00+00:00');
  assert.equal(formatPhpDate(ms, 'e|T|I|P', 'GMT+0'), '+00:00|GMT+0000|0|+00:00');
  assert.equal(formatPhpDate(ms, 'e|T|I|P', 'GMT-0'), '+00:00|GMT+0000|0|+00:00');
});

test('every PHP timezone identifier formats consistently at Jan/Jul instants', () => {
  const zones = Object.keys(TZ_ZONE_TABLE);
  assert.ok(zones.includes('Factory') && zones.includes('Europe/Dublin') && zones.includes('Africa/Casablanca'));
  for (const tz of zones) {
    for (const iso of ['2026-01-15T12:00:00Z', '2026-07-15T12:00:00Z']) {
      const out = formatPhpDate(Date.parse(iso), 'c|r|T|P|O|I|e', tz);
      const [c, r, T, P, O, I] = out.split('|');
      assert.ok(T.length > 0, `${tz} ${iso} T`);
      assert.ok(I === '0' || I === '1', `${tz} ${iso} I`);
      assert.match(P, /^[+-]\d{2}:\d{2}$/, `${tz} ${iso} P`);
      assert.equal(O, P.replace(':', ''), `${tz} ${iso} O`);
      assert.ok(c.endsWith(P), `${tz} ${iso} c/P`);
      assert.ok(r.endsWith(' ' + O), `${tz} ${iso} r/O`);
    }
  }
});
