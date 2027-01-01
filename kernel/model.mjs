// kernel/model.mjs — Model base
import { table as tableBuilder } from './db.mjs';
import { isHashedDigest, makeSync, verifyConfiguration } from './hash.mjs';
import { Collection, phpDebugType, phpNumeric } from './collections.mjs';
import { phpJsonEncode, tagPhpObjectDeep } from './php-json.mjs';
import { phpJsonDecodeOrdered } from './php-json-ordered.mjs';
import { entriesOf } from './php-loose-eq.mjs';
import { phpStringCast, snake } from './str.mjs';
import { phpIntCastExact } from './php-int.mjs';
import {
  formatPhpDate,
  translatedFormatPhpDate,
  isoUtcMicro,
  iso8601WithOffset,
  diffForHumansPhp,
  zonePartsIn,
  zoneOffsetSeconds,
  wallClockToUtcMs,
} from './date-format.mjs';

const JSON_CASTS = new Set(['json', 'array', 'object', 'collection']);
/**
 * The JSON-cast family of a `casts` entry, or null. `castAttribute()`
 * (HasAttributes.php:886-893) answers fromJson() for `array`/`json`/
 * `json:unicode` and `new Collection(fromJson())` for `collection`; `object` is
 * the stdClass flavour (`fromJson($value, true)`). `isJsonCastable()`
 * (:1788-1791) lists `json:unicode` separately, and `getJsonCastFlags()`
 * (:1415-1424) encodes it with JSON_UNESCAPED_UNICODE.
 */
const jsonCastSpec = (cast) => {
  if (cast === null || cast === undefined) return null;
  const spec = String(cast).toLowerCase();
  if (spec === 'json:unicode') return { unicode: true, collection: false, stdObject: false };
  if (!JSON_CASTS.has(spec)) return null;
  // The `object` cast answers stdClass (fromJson($value, true) ->
  // json_decode($value, false)), so the decoded value is tagged as a PHP
  // object: json_encode() prints `{}`/`{"0":..}`, never the array shape.
  return { unicode: false, collection: spec === 'collection', stdObject: spec === 'object' };
};
/** `castAttributeAsJson($key, $value)`: Json::encode() - PHP's bytes. */
function encodeJsonCast(value, spec) {
  if (value === null || value === undefined) return null;
  return phpJsonEncode(value, spec.unicode ? { unescapedUnicode: true } : undefined);
}
/**
 * `fromJson($value, $asObject = false)` (:1445-1452): a null or EMPTY string is
 * null, otherwise `Json::decode()` = plain `json_decode()` - which answers null
 * for malformed JSON (PHP only throws with JSON_THROW_ON_ERROR, and Laravel
 * does not pass it).
 */
function decodeJsonCast(value, spec) {
  if (typeof value !== 'string') return value;
  if (value === '') return null;
  // `json_decode($value, true)`: PHP's key ORDER and its integer rule (LW006).
  // An invalid document answers NULL (PHP's answer, no throw).
  const decoded = phpJsonDecodeOrdered(value, { text: true });
  if (decoded === null) return null;
  if (spec.collection) return new Collection(decoded);
  // The `object` cast is stdClass (json_decode($value, false)).
  return spec.stdObject ? tagPhpObjectDeep(decoded) : decoded;
}

// Eloquent `castAttributeAsHashedString()`: plaintext is hashed with Hash::make()
// at set-time; an already-hashed value is passed through only when it matches the
// configured hasher (bcrypt cost <= rounds), otherwise Laravel throws
// RuntimeException("Could not verify the hashed value's configuration.").
// `isHashedDigest` mirrors HashManager::isHashed() on PHP 8.3 exactly: only a
// full `$2y$` digest (or an argon2 digest) counts as already hashed.
function castAttributeAsHashedString(value, rounds) {
  if (value === null || value === undefined) return null;
  if (!isHashedDigest(value)) return makeSync(value, { rounds });
  if (!verifyConfiguration(value, { rounds })) {
    const err = new Error("Could not verify the hashed value's configuration.");
    err.name = 'RuntimeException';
    err.phpClass = 'RuntimeException';
    throw err;
  }
  return value;
}

// PHP's (bool): false for null, false, 0, 0.0, '' and '0' - every other
// value is true ('false' is TRUE in PHP, and so is a non-empty array).
function phpBoolCast(value) {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value !== '' && value !== '0';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

// PHP's (int) is the shared canon in kernel/php-int.mjs (leading prefix,
// exponent form, 64-bit saturation).

// PHP's (float): the leading number ('12abc' -> 12.0).
function phpFloatCast(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  // PHP's `(float)` KEEPS a non-finite value: `(float) '1e400'` is INF and
  // `(float) INF` is INF (probed on 8.3.30; `(int)` is what answers 0). The
  // old `Number.isFinite(n) ? n : 0` here silently answered 0 for an
  // overflowing column string (#821). The JSON rung refuses it exactly like
  // PHP: phpJsonEncode throws "Inf and NaN cannot be JSON encoded"
  // (kernel/php-json.mjs:164-165), the same message json_encode fails with.
  if (typeof value === 'number') return value;
  if (Array.isArray(value)) return value.length ? 1 : 0;
  const m = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(String(value));
  if (!m) return 0;
  return Number(m[0]);
}

// Laravel's decimal cast: BigDecimal::of((string) $value)->toScale($decimals,
// RoundingMode::HalfUp) - the rounding happens on the DECIMAL string, not on
// the binary double ('2.675' -> '2.68', where toFixed() says '2.67').
//
// The accepted grammar is Brick\Math\BigNumber's own parser, NOT the JS regex
// instinct: NO surrounding whitespace (`' 2.5 '` throws in PHP too - the old
// `^\s*` prefix accepted it and diverged in the other direction), an OPTIONAL
// exponent (`'1e3'` -> '1000.00', `'.5e1'` -> '5.00', `'1.e3'` -> '1000.00'),
// a sign that applies to the whole number (`'-1.5e2'` -> '-150.00'), and
// `'1e'`/`'e3'`/`'1_000'`/`'1,5'` all rejected. Probed against PHP 8.3.30 with
// the framework's own brick/math.
function phpDecimalCast(value, places) {
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(String(value));
  if (!m) {
    const err = new Error('Unable to cast value to a decimal.');
    err.phpClass = 'MathException';
    throw err;
  }
  const sign = m[1] === '-' ? '-' : '';
  const int = m[2] || '0';
  const frac = m[3] !== undefined ? m[3] : m[4] || '';
  const exp = Number(m[5] || 0);
  // The parser's coefficient (int + frac) is an integer; the point sits at its
  // END, so value = coefficient x 10^(exp - frac.length). Normalising the digit
  // string changes that exponent: stripping LEADING zeros does not (005 -> 5
  // keeps the scale), stripping TRAILING zeros does (1500 -> 15 is x100).
  let digits = int + frac;
  let shift = exp - frac.length;
  const lead = /^0*/.exec(digits)[0].length;
  digits = digits.slice(lead);
  const trail = digits === '' ? 0 : digits.length - digits.replace(/0+$/, '').length;
  digits = trail ? digits.slice(0, digits.length - trail) : digits;
  shift += trail;
  // Every digit was a zero: BigDecimal normalises -0 to 0, so `'-0.000'` prints
  // '0.00' (the sign never survives an all-zero coefficient).
  if (digits === '') return '0' + (places ? '.' + '0'.repeat(places) : '');
  const breakAt = digits.length + shift;
  const rounded =
    breakAt <= 0
      ? phpDecimalRound('0.' + '0'.repeat(-breakAt) + digits, places)
      : breakAt >= digits.length
        ? phpDecimalRound(digits + '0'.repeat(breakAt - digits.length), places)
        : phpDecimalRound(digits.slice(0, breakAt) + '.' + digits.slice(breakAt), places);
  // Same rule after rounding: '-0.001' to 2 places is '0.00', not '-0.00'.
  const zero = [...rounded].every((c) => c === '0' || c === '.');
  return (zero ? '' : sign) + rounded;
}

// Half-up rounding on the decimal string, then pad/trim to `places` (exactly
// what BigDecimal::toScale(places, HalfUp) + (string) answers).
function phpDecimalRound(decimal, places) {
  const dot = decimal.indexOf('.');
  const int = dot === -1 ? decimal : decimal.slice(0, dot);
  const frac = dot === -1 ? '' : decimal.slice(dot + 1);
  const kept = frac.slice(0, places).padEnd(places, '0');
  const nextDigit = frac.length > places ? frac[places] : '0';
  let scaled = BigInt(int + kept) + (Number(nextDigit) >= 5 ? 1n : 0n);
  const text = scaled.toString().padStart(places + 1, '0');
  const intPart = text.slice(0, text.length - places) || '0';
  return intPart + (places ? '.' + text.slice(text.length - places) : '');
}

// Carbon 3's `createFromTimestamp()` is NOT an integer cast (#826). Probed on
// Carbon 3 + PHP 8.3, `Date::createFromTimestamp` -> `createFromTimestampUTC`
// -> `getIntegerAndDecimalParts()` (Timestamp.php:170-192) splits the input on
// every run of non-digit/non-dot characters and ADDS the chunks as integers:
// '1e400' answers 401 (= 1 + 400), '1e10' answers 11, '1e14' answers 15, and
// '-1e10' answers -11. A float goes through `number_format($v, 6, '.', '')`
// first, so an INF/NAN leaves no digit at all and answers epoch 0. The seconds
// then go to `rawCreateFromFormat('U u', ...)`, which gives up once the value
// reaches 15 digits - '99999999999999' answers that many seconds while
// 100000000000000 throws InvalidFormatException("Unexpected data found.
// Trailing data").
const CARBON_TIMESTAMP_LIMIT = 1e14;
function carbonTimestampOverflow() {
  const err = new Error('Unexpected data found.\nTrailing data');
  err.name = 'InvalidFormatException';
  err.phpClass = 'Carbon\\Exceptions\\InvalidFormatException';
  return err;
}
function carbonTimestampSeconds(input) {
  let text;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return { seconds: 0, decimal: 0 };
    // Every float at or past the limit has its own 15 digits, so PHP's
    // number_format() never shrinks it back under it.
    if (Math.abs(input) >= CARBON_TIMESTAMP_LIMIT) throw carbonTimestampOverflow();
    text = input.toFixed(6);
  } else {
    text = String(input);
  }
  const negative = text.startsWith('-');
  let integer = 0;
  let decimal = 0;
  for (const chunk of text.split(/[^\d.]+/)) {
    if (!chunk) continue;
    // PHP's `explode('.', "$chunk.")` takes the part before the FIRST dot as
    // the integer and the part between the first and second as the fraction.
    const first = chunk.indexOf('.');
    const head = first === -1 ? chunk : chunk.slice(0, first);
    const rest = first === -1 ? '' : chunk.slice(first + 1);
    const second = rest.indexOf('.');
    const tail = second === -1 ? rest : rest.slice(0, second);
    integer += head === '' ? 0 : Number(head);
    decimal += tail === '' ? 0 : Number('0.' + tail);
  }
  const overflow = Math.floor(decimal);
  integer += overflow;
  decimal -= overflow;
  const seconds = (negative ? -1 : 1) * integer;
  if (Math.abs(seconds) >= CARBON_TIMESTAMP_LIMIT) throw carbonTimestampOverflow();
  return { seconds, decimal: decimal === 0 ? 0 : (negative ? -1 : 1) * decimal };
}
// Laravel's `asTimestamp()` (HasAttributes::asTimestamp() -> `asDateTime($value)
// ->getTimestamp()`, :1220): a NUMERIC value is a Unix timestamp
// (`Date::createFromTimestamp`), anything else is parsed with the model's date
// format in the APP timezone. The old port matched only a 2-digit ISO shape and
// otherwise fell back to JS `Date.parse`, which read the string in the
// RUNTIME's timezone: probed against PHP 8.3 + 13.37, '1700000000' answered
// 1700000000 in PHP and NULL here, '1700000000.5' 1700000000 / NULL, and
// '2024-1-2 3:4:5' 1704164645 / 1704139445 (a different instant - the runtime
// was Asia/Jakarta). Unparseable input raises InvalidFormatException here,
// exactly as `asDateTime()` does in PHP (`asTimestamp('garbage')` is a 500).
function phpTimestampCast(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || NUMERIC_TEXT.test(String(value))) {
    return carbonTimestampSeconds(value).seconds;
  }
  return makeDateValue(value).timestamp;
}

// Laravel's Carbon::toJSON() (Carbon/Converter.php:442-455): `toISOString()`
// CONVERTS TO UTC first, then appends `Z`. The model stores the wall clock in
// the APP's timezone (`phpDateString`), so a Jakarta `2025-10-23 07:00:00`
// serialises as `2025-10-23T00:00:00.000000Z` - not `...T07:00:00Z`.
export function isoDateString(value, tz = modelTimezone.value) {
  if (value == null) return value;
  const s = String(value);
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(s);
  if (!m) return value;
  const micro = m[7] ? Number((m[7] + '000000').slice(0, 6)) : 0;
  const ms = wallClockToUtcMs(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], tz);
  return isoUtcMicro(ms, micro);
}

// The attributes Laravel treats as dates: the timestamps + the date casts
// (HasAttributes::getDates()).
// A CUSTOM format cast (`date:Y-m-d`, `datetime:d/m/Y H:i`, `immutable_date:Y`)
// is the same date type with a serialization format (HasAttributes
// ::isCustomDateTimeCast / isDateCastable), so it is a date attribute too - the
// old check compared the whole string and answered false, leaving the stored
// text unformatted (`d` stays '2025-10-23 07:00:00' where Laravel answers a
// Carbon reading '2025-10-23').
export function castDateSpec(cast) {
  if (cast == null) return null;
  const s = String(cast);
  const i = s.indexOf(':');
  const base = (i === -1 ? s : s.slice(0, i)).toLowerCase();
  if (base === 'date' || base === 'datetime' || base === 'immutable_date' || base === 'immutable_datetime') {
    return { base, format: i === -1 ? null : s.slice(i + 1) };
  }
  return null;
}
function isDateAttribute(ctor, key) {
  // `HasAttributes::getDates()` (13.37, :1675-1680) merges the timestamp
  // columns into the date set ONLY while `usesTimestamps()` is true: a
  // `public $timestamps = false` model answers the RAW column (no Carbon, no
  // ISO8601 in toArray()), where the kernel used to wrap it anyway.
  if (ctor.timestamps !== false && (key === 'created_at' || key === 'updated_at')) return true;
  // Laravel's SoftDeletes trait declares the cast
  // (`SoftDeletes::initializeSoftDeletes()` -> casts[deleted_at] = 'datetime'),
  // so a soft-deleting model's `deleted_at` reads as a Carbon too.
  if (ctor.softDeletes && key === ctor.deletedAtColumn) return true;
  const cast = ctor.casts && ctor.casts[key];
  return castDateSpec(cast) !== null;
}

// HasAttributes::fromDateTime() (:1639-1644): `empty($value) ? $value :
// $this->asDateTime($value)->format($this->getDateFormat())` - the canonical
// column text of a date value, which `setAttribute()` writes and
// `originalIsEquivalent()` compares (#845). `asDateTime()` raises
// InvalidFormatException on unparseable input, exactly as PHP does there.
function fromDateTimeText(value) {
  if (isEmptyDateInput(value)) return value;
  return makeDateValue(value)._raw;
}

// PHP's `empty()` for the values `HasAttributes::fromDateTime()` (:1866)
// short-circuits on ('' , '0', 0, false, null, []): those are stored verbatim
// instead of being parsed as a date.
function isEmptyDateInput(value) {
  return (
    value == null ||
    value === '' ||
    value === '0' ||
    value === 0 ||
    value === false ||
    (Array.isArray(value) && value.length === 0)
  );
}

// Laravel's snapshot of a date cast with a custom format
// (HasAttributes::serializeDate -> Carbon::format($format)): the stored value
// is `Y-m-d H:i:s` (the model's own date format), so the PHP `date()` letters
// the app wrote are applied to it. The common letters are supported; anything
// else is a build-visible port (the format is not guessed).
export function formatCustomDate(value, format, tz = modelTimezone.value) {
  if (value === null || value === undefined) return value;
  const s = String(value);
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?/.exec(s);
  if (!m) return value;
  const micro = m[7] ? Number((m[7] + '000000').slice(0, 6)) : 0;
  const ms = wallClockToUtcMs(
    +m[1], +m[2], +m[3], Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0), tz
  );
  return formatPhpDate(ms, format, tz, micro);
}
// Laravel's date attributes are Carbon instances: `$post->created_at` answers an
// `Illuminate\Support\Carbon`, NOT the raw TEXT the row stores - which is why
// `$post->created_at->format('d M Y')` is the most common date idiom in a
// controller or a Blade view. The kernel keeps the stored text in `attributes`
// (the DB write, the serialization and the dirty check read it there) and wraps
// a READ in this Carbon subset, so the compiled call reaches a real `format()`
// instead of a JS TypeError ("...format is not a function") - a 500 where
// Laravel answers the string.
// Probed on the oracle (PHP 8.3 + 13.37), `$m->d = '2024-01-02 03:04:05'` with
// `'d' => 'datetime'`: `get_debug_type($m->d)` = Carbon, `->format('d/m/Y')` =
// '02/01/2024' (the APP timezone), `(string) $m->d` = '2024-01-02 03:04:05',
// `json_encode($m->d)` = "2024-01-02T03:04:05.000000Z",
// `$m->d == '2024-01-02 03:04:05'` = TRUE, `$m->d === '...'` = FALSE.
const DATE_VALUE = '__lwDateValue';
export function isDateValue(v) {
  return !!v && typeof v === 'object' && v[DATE_VALUE] === true;
}
// PHP `is_numeric()` in the safe subset (no hex/binary/octal literals, which
// `Number()` would accept but PHP would not): sign, digits with an optional
// point, an optional exponent. Leading/trailing whitespace is allowed (PHP 8).
const NUMERIC_TEXT = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/;
/**
 * HasAttributes::asDateTime() (:1614-1622) answers a Carbon or RAISES
 * `Carbon\Exceptions\InvalidFormatException` - it never returns a string. The
 * kernel used to hand back the stored TEXT for a value that read as no date at
 * all: the app then hit a JS TypeError (`...format is not a function`) one
 * call later, where PHP raised InvalidFormatException with a clear message
 * (#273). Fail loud at the boundary instead, with the same class and message
 * shape (probed on PHP 8.3 + 13.37).
 */
function throwInvalidDate(raw) {
  const text = String(raw);
  const first = text.length ? text[0] : '';
  const reason = first && /[A-Za-z]/.test(first) ? 'The timezone could not be found in the database' : 'Unexpected character';
  const err = new Error(`Could not parse '${text}': Failed to parse time string (${text}) at position 0 (${first}): ${reason}`);
  err.name = 'InvalidFormatException';
  err.phpClass = 'Carbon\\Exceptions\\InvalidFormatException';
  throw err;
}
export function makeDateValue(raw, tz = modelTimezone.value, opts = {}) {
  if (raw == null) return null;
  const text = String(raw);
  // asDateTime() (:1582-1598): a DateTimeInterface is taken as an INSTANT, and
  // a NUMERIC value is a UNIX timestamp (`Date::createFromTimestamp`), not a
  // wall-clock string. Probed: asDateTime('1700000000') = 2023-11-15
  // 05:13:20+07:00 in Asia/Jakarta, asDateTime('1700000000.5') = ...20.5.
  let ms;
  let micro = opts && opts.micro != null ? Number(opts.micro) : null;
  if (raw instanceof Date) {
    ms = raw.getTime();
  } else if (typeof raw === 'number' || NUMERIC_TEXT.test(text)) {
    // `Date::createFromTimestamp` (Carbon 3), NOT a plain integer cast: the
    // chunk-sum rule above answers '1e400' -> 1970-01-01 00:06:41 and raises
    // InvalidFormatException for a 15-digit second count (#826).
    const t = carbonTimestampSeconds(raw);
    ms = Math.round((t.seconds + t.decimal) * 1000);
  } else {
    // HasAttributes::asDateTime() (:1614-1622) calls
    // `Date::createFromFormat($this->getDateFormat(), $value)` with the
    // connection's format (`Y-m-d H:i:s`, except the `Y-m-d` fast path at
    // :1605) and falls back to `Date::parse($value)` when that yields FALSE.
    // Probed on PHP 8.3 + 13.37, everything through the real method:
    //   '2024-01-02 03:04:05' -> 03:04:05      '2024-1-2 3:4:5'  -> 03:04:05
    //   '2024-01-02 03:04'    -> 03:04:00      '2024-02-30'     -> Mar 1
    //   '2024-01-00'          -> Dec 31 prev   '2024-13-45'     -> Feb 14 next
    //   '2024-01-02 25:00:00' -> Jan 3 01:00   '20240202'       -> a TIMESTAMP
    //   'garbage'             -> Carbon\Exceptions\InvalidFormatException
    // The ported shape is the ISO one with 1-2 digit components, an optional
    // seconds part and an optional fraction, with the SAME rollovers. What is
    // NOT ported - the relative parser's remaining input (a US date
    // `02/01/2024`, an offset/`Z` suffix, `next monday`, `+1 day`) - fails
    // loud here instead of silently reading a different wall clock: those
    // depend on the clock and the app's locale (#273).
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?)?$/.exec(text);
    if (!m) throwInvalidDate(raw);
    // Day, month, hour, minute and second ROLL over exactly as PHP's parser
    // does ('2024-01-00' = Dec 31, '2024-02-30' = Mar 1, '2024-13-45' =
    // Feb 14 of the next year, '2024-01-02 25:00:00' = Jan 3 01:00).
    ms = wallClockToUtcMs(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), tz);
    if (m[7]) micro = Number((m[7] + '000000').slice(0, 6));
  }
  if (micro == null) micro = (((ms % 1000) + 1000) % 1000) * 1000;
  micro = ((Number(micro) % 1000000) + 1000000) % 1000000;
  // Carbon::locale() is per instance: `->copy()->locale('id')` must not change
  // the language of the model's own value. The configured app locale is the
  // default when the app set one (config('app.locale')).
  let apiLocale = (opts && opts.locale) || '';
  const base = () => phpDateString(new Date(ms), tz);
  const api = {
    [DATE_VALUE]: true,
    // The stored text: the DB binding and any raw read use it.
    _raw: base(),
    // Carbon::format() in the APP timezone (the stored text IS that wall clock).
    format(fmt) {
      return formatPhpDate(ms, fmt, tz, micro);
    },
    toDateString() {
      return formatPhpDate(ms, 'Y-m-d', tz);
    },
    toDateTimeString() {
      return base();
    },
    toIso8601String() {
      return iso8601WithOffset(ms, tz);
    },
    // Carbon's __toString() is `format($dateFormat)` -> 'Y-m-d H:i:s'.
    toString() {
      return base();
    },
    // JS coercion (concat, `==` with a string, `>` against a date string) reads
    // the same text PHP's __toString() answers.
    valueOf() {
      return base();
    },
    // JsonSerializable: Carbon::jsonSerialize() -> toJSON() -> UTC ISO8601 with
    // microseconds (Carbon/Converter.php:442-455).
    toJSON() {
      return isoUtcMicro(ms, micro);
    },
    jsonSerialize() {
      return api.toJSON();
    },
    get timezoneName() {
      return tz;
    },
    getTimezone() {
      return tz;
    },
    get timestamp() {
      return Math.floor(ms / 1000);
    },
    getTimestamp() {
      return Math.floor(ms / 1000);
    },
    addDays(n) {
      const k = Number(n);
      const whole = Math.trunc(k);
      const p = zonePartsIn(ms, tz);
      const sourceOffset = zoneOffsetSeconds(ms, tz);
      const subMs = (((ms % 1000) + 1000) % 1000);
      ms = wallClockToUtcMs(p.Y, p.m, p.d + whole, p.H, p.i, p.s, tz, sourceOffset) +
        subMs + Math.round((k - whole) * 86400000);
      return api;
    },
    subDays(n) {
      return api.addDays(-Number(n));
    },
    addHours(n) {
      ms += Number(n) * 3600000;
      return api;
    },
    subHours(n) {
      return api.addHours(-Number(n));
    },
    startOfDay() {
      const p = zonePartsIn(ms, tz);
      ms = wallClockToUtcMs(p.Y, p.m, p.d, 0, 0, 0, tz);
      micro = 0;
      return api;
    },
    endOfMonth() {
      const p = zonePartsIn(ms, tz);
      const lastDay = new Date(Date.UTC(p.Y, p.m, 0)).getUTCDate();
      ms = wallClockToUtcMs(p.Y, p.m, lastDay, 23, 59, 59, tz);
      micro = 999999;
      return api;
    },
    diffForHumans(other = null, options = null) {
      let otherMs;
      let explicit = false;
      if (other === null || other === undefined) {
        otherMs = modelClock();
      } else {
        explicit = true;
        otherMs = dateArgToMs(other);
      }
      const locale = (options && typeof options === 'object' && options.locale) || apiLocale || modelLocale.value;
      return diffForHumansPhp(ms, otherMs, tz, locale, explicit);
    },
    copy() {
      return makeDateValue(new Date(ms), tz, { micro, locale: apiLocale });
    },
    clone() {
      return api.copy();
    },
    // Carbon::locale($locale) — sets the locale of the NEXT translatedFormat()
    // call and answers the instance (the fluent `->locale('id')` chain).
    locale(next) {
      const l = String(next ?? '').toLowerCase().split(/[_-]/)[0];
      if (l) apiLocale = l;
      return api;
    },
    // Carbon::translatedFormat() — `format()` with the LOCALIZED month/day
    // names (M/F/D/l), defaulting to the app locale.
    translatedFormat(fmt) {
      return translatedFormatPhpDate(ms, fmt, tz, apiLocale || modelLocale.value, micro);
    },
  };
  return api;
}

function applyCast(value, cast) {
  if (value == null) return value;
  const spec = String(cast).toLowerCase();
  const jcast = jsonCastSpec(cast);
  if (jcast) return decodeJsonCast(value, jcast);
  if (spec.startsWith('decimal:')) {
    const places = Number(spec.slice('decimal:'.length)) || 0;
    return phpDecimalCast(value, places);
  }
  if (spec === 'int' || spec === 'integer') return phpIntCastExact(value);
  if (spec === 'timestamp') return phpTimestampCast(value);
  if (spec === 'float' || spec === 'double' || spec === 'real') return phpFloatCast(value);
  if (spec === 'bool' || spec === 'boolean') return phpBoolCast(value);
  if (spec === 'string') return phpStringCast(value);
  // A date cast WITH a format serializes in that format (Laravel hands the
  // column to Carbon and the model's serializeDate() writes the custom
  // format); a bare date/datetime keeps the stored text as-is.
  const dspec = castDateSpec(cast);
  // Laravel's `asDate()` (HasAttributes::castAttribute `date`/`immutable_date`
  // -> asDate -> `$date->startOfDay()`) drops the TIME part on READ, while the
  // RAW attribute keeps what `fromDateTime()` wrote. Probed on the oracle
  // (PHP 8.3 + 13.37): `$m->d = '2024-01-02 03:04:05'` with `'d' => 'date'`
  // answers `(string) $m->d` = '2024-01-02 00:00:00' and
  // `json_encode($m->toArray())` = "2024-01-02T00:00:00.000000Z" (the kernel
  // answered '2024-01-02 03:04:05' / "2024-01-02T03:04:05.000000Z" - a
  // different body).
  //
  // A custom format is NOT truncated: `getCastType()` maps `date:H:i:s` to
  // `custom_datetime`, so `castAttribute` reaches the `asDateTime()->format()`
  // branch and never `asDate()`. Oracle: `'date:H:i:s'` with the same value
  // answers "03:04:05", not "00:00:00".
  // A CUSTOM format cast (`date:Y-m-d`, `datetime:d/m/Y H:i`) reads as a
  // Carbon too - the format is applied by `serializeDate()` on the JSON body,
  // NOT on the read. Probed on the oracle: `casts=['cf'=>'datetime:d/m/Y']`,
  // `$m->cf = '2024-01-02 03:04:05'` answers `get_debug_type($m->cf)` = Carbon,
  // `(string) $m->cf` = '2024-01-02 03:04:05' (the model's date format) and
  // `toArray()['cf']` = '02/01/2024'. The stored text is therefore handed back
  // unchanged here and formatted in `toJSON()` (`getCastType()` maps the
  // `date:`/`datetime:` prefix to `custom_datetime`, whose `castAttribute()`
  // branch is a plain `asDateTime()` - HasAttributes.php:897-898).
  if (dspec && dspec.format) return value;
  if (dspec && (dspec.base === 'date' || dspec.base === 'immutable_date')) {
    const m = /^(\d{4}-\d{2}-\d{2})(?:[ T]|$)/.exec(String(value));
    return m ? `${m[1]} 00:00:00` : value;
  }
  // date/datetime/immutable_* and unknown casts pass through (strings in D1).
  return value;
}

// PHP's `is_numeric()`: a number, or a string that reads as one. Laravel's
// `originalIsEquivalent()` ends on this test (the values compare by their
// numeric reading, not by their PHP type).
function phpIsNumeric(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(value.trim());
}

// Eloquent's `originalIsEquivalent()` branch for the json-ish casts
// (HasAttributes.php:2406-2408) is
// `$this->fromJson($attribute) === $this->fromJson($original)`. Note that
// `fromJson()` is called WITHOUT `$asObject`, so it answers an ASSOC ARRAY for
// every json-ish cast - including `object` and `collection` (probed on PHP
// 8.3: raw `{"a":1}` + `$m->o = ['a'=>1]` on an `object` cast is NOT dirty,
// because both sides decode to `['a'=>1]` and compare equal). There is no
// stdClass/Collection identity compare anywhere in this branch. What PHP's
// `===` on those arrays means:
//
//   - same key set, in the same ORDER (`['a'=>1,'b'=>2] === ['b'=>2,'a'=>1]`
//     is false - probed as dirty) - the ordered reader records the document
//     order in `__lwOrder`, and `entriesOf()` walks it.
//   - keys compared under PHP's key coercion: a canonical decimal string IS
//     the int, and an empty `{}` and an empty `[]` are both the empty array
//     (probed: raw `{}` + a set `[]` is NOT dirty). The old `JSON.stringify`
//     compare saw two different containers and reported dirty.
//   - values pairwise `===`: no coercion across types (`'1' !== 1`).
//
// The decode goes through the same `fromJson()` as the read path, so `''` and
// `'null'` both read as null (they are equivalent; a raw `''` against a SET
// null is DIRTY because `is_null($attribute)` answers false first - probed).
//
// Residual: `1` and `1.0` are the same JS number, so a literal float in an
// EXTERNALLY written JSON column (`{"a":1.0}`) against a set int still reads
// clean where PHP reads dirty (LW-audit #669). Only an UPDATE/`updated_at`
// bump differs - PHP's own `json_encode(1.0)` is `1`, so the stored bytes are
// the same either way, and the value can only have been written by hand.
// A number the reader decided was a lossy integer never reaches here: that is
// a build-time failure (LW006) on the read path.
function phpStrictValueEqual(a, b, depth = 0) {
  if (a === b) return true;
  // `===` never coerces across types: '1' !== 1, null !== false. A whole
  // container against a scalar is a false too (`entriesOf` answers null).
  if (typeof a !== typeof b) return false;
  if (depth > 512) return false;
  if (a === null || typeof a !== 'object') return false;
  // `entriesOf()` normalizes both an array and a PHP-array-shaped object to
  // `{key, value}` entries with the coerced key and the insertion order.
  const ea = entriesOf(a);
  const eb = entriesOf(b);
  if (!ea || !eb || ea.length !== eb.length) return false;
  for (let i = 0; i < ea.length; i++) {
    // PHP compares the keys in position, so a reordered array is a false.
    if (String(ea[i].key) !== String(eb[i].key)) return false;
    if (!phpStrictValueEqual(ea[i].value, eb[i].value, depth + 1)) return false;
  }
  return true;
}

function jsonEquivalent(cast, a, b) {
  const spec = jsonCastSpec(cast) || { unicode: false, collection: false, stdObject: false };
  const da = decodeJsonCast(a, spec);
  const db = decodeJsonCast(b, spec);
  return phpStrictValueEqual(da, db);
}

// The app's timezone (config('app.timezone')): Laravel sets PHP's default from
// it, so every model timestamp is written and rendered in it. The runtime
// stamps this next to the clock (`Model.timezone = ctx['app.timezone']`); the
// default is Laravel's own default.
const modelTimezone = { value: 'UTC' };
const modelLocale = { value: 'en' };
let modelClock = () => Date.now();
// The runtime a compiled ACCESSOR body needs (`getFullNameAttribute($value)` is
// compiled to `function (rt, v_value) {...}`: it reads `rt.prop(this, 'title')`).
// The models are built by the kernel, which has no runtime of its own, so the
// runtime registers itself once (the same shape as setModelTimezone).
let modelRuntime = null;
export function setModelRuntime(rt) {
  modelRuntime = rt || null;
}

export function setModelTimezone(tz) {
  modelTimezone.value = tz ? String(tz) : 'UTC';
}

export function setModelLocale(locale) {
  modelLocale.value = locale ? String(locale) : 'en';
}

export function setModelClock(fn) {
  modelClock = typeof fn === 'function' ? fn : () => Date.now();
}

function dateArgToMs(value) {
  if (isDateValue(value)) return Date.parse(value.toJSON());
  if (value instanceof Date) return value.getTime();
  if (value && value._d instanceof Date) return value._d.getTime();
  if (typeof value === 'number') return value * 1000;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Number(value);
}

// Laravel's `freshTimestampString()` (Model.php:1729-1732 ->
// HasAttributes::freshTimestampString()): `format('Y-m-d H:i:s')` in the APP's
// timezone - not UTC (an Asia/Jakarta app writes 07:00 for 00:00Z).
export function phpDateString(d, tz = modelTimezone.value) {
  return formatPhpDate(d instanceof Date ? d.getTime() : Number(d), 'Y-m-d H:i:s', tz);
}

// PHP 8's `+` for the model's in-memory bump (`$this->{$column} + $amount`,
// `Model::incrementOrDecrement()` :1141-1143). The coercion is the kernel's own
// canon (`phpNumeric`, the same one `Collection::sum()` uses), and the TypeError
// names the operands LEFT TO RIGHT the way PHP does - a text column reads
// `Unsupported operand types: string + int` (probed on 8.3; the collections
// helper's own message is `int + <type>` because `sum()` starts from int 0). A
// numeric PREFIX walks phpNumeric's other branch instead (`'5a' + 1` is 6 with
// the warning Laravel promotes to ErrorException), so only a TypeError is
// re-labelled here.
function phpSumOperands(left, right) {
  try {
    return phpNumeric(left) + phpNumeric(right);
  } catch (err) {
    if (!err || err.name !== 'TypeError') throw err;
    const bad = new Error(
      'Unsupported operand types: ' + phpDebugType(left) + ' + ' + phpDebugType(right)
    );
    bad.name = 'TypeError';
    bad.phpClass = 'TypeError';
    throw bad;
  }
}

// `usesTimestamps()` for the model the builder is working on - the CLASS for a
// plain `Post::query()`, or the RECEIVING INSTANCE when the model called its own
// `increment()` (Laravel's `newQueryWithoutScopes()` -> `setModel($this)`), so
// `$post->timestamps = false` suppresses the bump exactly as it does in PHP
// (probed on 8.3: the row keeps `2020-01-01` where `Post::query()` moves it).
function modelUsesTimestamps(model) {
  const ctor = typeof model === 'function' ? model : model.constructor;
  return (model.timestamps === false ? false : ctor.timestamps) !== false;
}

// Eloquent's `Builder::addUpdatedAtColumn()` (:1448-1479): the UPDATE's value set
// gains the timestamp column - keyed QUALIFIED with the table name, exactly like
// the vendor (`Arr::get($values, "posts.updated_at", $values['updated_at'])` then
// `unset($values['updated_at'])`); the grammar strips the qualifier at render
// time (db.mjs). The value is the string `save()` writes (`Model::now()` -> the
// app timezone), so every write path reads the same clock in the same format.
function addUpdatedAtColumn(ctor, useTimestamps, extra) {
  const column = 'updated_at';
  const qualified = ctor.table + '.' + column;
  if (!useTimestamps) return extra;
  if (
    Object.prototype.hasOwnProperty.call(extra, qualified) ||
    Object.prototype.hasOwnProperty.call(extra, column)
  ) {
    return extra;
  }
  return { [qualified]: ctor.now(), ...extra };
}

// Accessors/mutators follow Laravel's naming: getFooBarAttribute / setFooBarAttribute.
function studly(key) {
  return String(key)
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

export class Model {
  // The marker the JSON encoder looks for: a Model is JsonSerializable
  // (Laravel's json_encode($model) answers the model's toArray()). The marker
  // travels on the class, so a subclass inherits it.
  static __lwModel = true;
  static table = null;
  static primaryKey = 'id';
  static fillable = [];
  // Laravel's own default (GuardsAttributes::$guarded = ['*']): a model that
  // declares NEITHER $fillable nor $guarded refuses every mass assignment.
  static guarded = ['*'];
  static casts = {};
  // bcrypt rounds used by the `hashed` cast (build bakes config
  // hashing.bcrypt.rounds; Laravel's BcryptHasher default is 12).
  static hashRounds = 12;
  static hidden = [];
  static visible = [];
  static appends = [];
  static timestamps = true;
  static softDeletes = false;
  static deletedAtColumn = 'deleted_at';
  // The clock the model timestamps use. The kernel injects the request clock
  // (a frozen clock in the parity tests) so a write carries the same
  // `created_at`/`updated_at` as the PHP side.
  // Laravel's `$wasRecentlyCreated` (Model.php:143): the model was created by
  // this instance, so a controller that returns it answers 201.
  wasRecentlyCreated = false;
  static clock = null;
  // A static METHOD, not an arrow field: an arrow would capture the base
  // class, so the clock the kernel injects on the compiled model class (a
  // subclass) was ignored and the timestamps carried the wall clock.
  static now() {
    return phpDateString(this.clock ? new Date(this.clock() * 1000) : new Date());
  }
  // Declared relations, used by `with()` / `related()` (Laravel's `$with`):
  //   static relations = { comments: { type: 'hasMany', model: Comment } };
  static relations = {};
  // The methods the app declares on the model (the relations, the accessors).
  // The compiled rung has none of them: reading one fails loud (the view
  // path has no type info, so only the runtime can catch it there).
  static notCompiled = [];

  constructor(attributes = {}) {
    this.attributes = { ...attributes };
    this._relations = {};
    // The attributes touched through set()/fill()/forceFill(). The insert
    // path persists them (an attribute that is not fillable, e.g. the
    // remember_token the auth guard writes). The dirty CHECK is `getDirty()`
    // below - the comparison with the original.
    this._dirty = new Set();
    this.exists = this.attributes[this.constructor.primaryKey] != null;
    // Eloquent's `$original`: the attribute snapshot the dirty check compares
    // against. A model that carries its key is a row that is already in the
    // database (the compiled rung's `exists` flag), so its attributes ARE the
    // original ones - Eloquent hydrates a row with `newFromBuilder()`
    // (`Model.php:811`) -> `setRawAttributes($attributes, true)`
    // (`HasAttributes.php:2103`), which syncs the original. A model without a
    // key is new: Eloquent's constructor calls `syncOriginal()` BEFORE
    // `fill()` (`Model.php:331`), so every attribute it carries is dirty.
    this._original = this.exists ? { ...this.attributes } : {};
  }

  // Eloquent's `getDirty()` (HasAttributes.php:2341): the attributes that
  // differ from the model's original. This is what "dirty" means in Eloquent:
  // an attribute that was set to the value it already had is NOT dirty.
  getDirty() {
    const dirty = {};
    for (const key of Object.keys(this.attributes)) {
      if (!this.originalIsEquivalent(key)) dirty[key] = this.attributes[key];
    }
    return dirty;
  }

  // Eloquent's `isDirty()` (HasAttributes.php:2262): has the model (or the
  // given attribute) changed since the last sync?
  // `isDirty($attributes = null)` reads `func_get_args()`
  // (HasAttributes.php:2262-2267), so BOTH `isDirty(['title','body'])` and
  // `isDirty('title','body')` are legal and either one true answers true.
  // The single-argument form answered false for the second spelling.
  isDirty(...args) {
    const dirty = this.getDirty();
    const list = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
    if (!list.length) return Object.keys(dirty).length > 0;
    for (const name of list) {
      if (Object.prototype.hasOwnProperty.call(dirty, name)) return true;
    }
    return false;
  }

  // Eloquent's `originalIsEquivalent()` (HasAttributes.php:2390): is the
  // current value of the attribute the same as the original one?
  originalIsEquivalent(key) {
    if (!Object.prototype.hasOwnProperty.call(this._original, key)) return false;
    const attribute = this.attributes[key];
    const original = this._original[key];
    if (attribute === original) return true;
    if (attribute == null) return false;
    const cast = this.constructor.casts[key];
    // Laravel compares a DATE attribute through `fromDateTime()` FIRST
    // (HasAttributes.php:2403-2405 - `isDateAttribute($key) ||
    // isDateCastableWithCustomFormat($key)`), so both sides become the model's
    // date-format text and two spellings of the same instant are equivalent.
    // The kernel fell through to the primitive cast (which hands the column
    // text back unchanged), so a canonical set over a non-canonical original
    // ('2024-01-02 03:04' straight from the column) read DIRTY - a spurious
    // UPDATE plus the `updated_at` bump (#845). Probed on PHP 8.3 + 13.37:
    // orig '2024-01-02 03:04' + set '2024-01-02 03:04:00' answers
    // isDirty()=false, and a garbage original raises the same
    // InvalidFormatException `fromDateTime()` does.
    const dateSpec = castDateSpec(cast);
    if (isDateAttribute(this.constructor, key) || (dateSpec && dateSpec.format)) {
      return fromDateTimeText(attribute) === fromDateTimeText(original);
    }
    if (cast != null) {
      const spec = String(cast).toLowerCase();
      // The json-ish casts compare the decoded values.
      if (jsonCastSpec(cast)) return jsonEquivalent(cast, attribute, original);
      // The float casts compare with an epsilon.
      if (spec === 'float' || spec === 'double' || spec === 'real') {
        return Math.abs(applyCast(attribute, cast) - applyCast(original, cast)) < Number.EPSILON * 4;
      }
      // The primitive casts compare the cast values ('5' and 5 are the same
      // 'int'). The `hashed` cast hashes at set-time and stores the digest
      // raw (`HasAttributes.php:1133`), so the digests compare as they are: a
      // re-hash of the same password is a different value and stays dirty.
      if (spec !== 'hashed') return applyCast(attribute, cast) === applyCast(original, cast);
    }
    // Laravel's last resort: two numeric values that read the same.
    return phpIsNumeric(attribute) && phpIsNumeric(original) && String(attribute) === String(original);
  }

  // Eloquent's `syncOriginal()` (HasAttributes.php:2206): the current
  // attributes become the new original (the baseline of the dirty check).
  syncOriginal() {
    this._original = { ...this.attributes };
    return this;
  }

  // Eloquent's `syncOriginalAttributes()` (HasAttributes.php:2230): the given
  // attributes become part of the original.
  syncOriginalAttributes(attributes) {
    for (const key of [].concat(attributes)) {
      if (Object.prototype.hasOwnProperty.call(this.attributes, key)) this._original[key] = this.attributes[key];
    }
    return this;
  }

  get(key) {
    const ctor = this.constructor;
    if (ctor.notCompiled && ctor.notCompiled.includes(key)) {
      throw new Error(
        'the model attribute "' + key + '" is not compiled (a relation or an accessor) - ' +
          'write a port handler for this route'
      );
    }
    // Eloquent's getAttribute() (HasAttributes.php:415-445) resolves in this
    // order: an attribute or a cast (through getAttributeValue), a method of
    // the same name, then a RELATION (getRelationValue). An accessor is part
    // of the attribute path (transformModelValue runs it first, :527-560).
    const accessor = 'get' + studly(key) + 'Attribute';
    const hasAccessor = typeof this[accessor] === 'function';
    const hasAttribute = Object.prototype.hasOwnProperty.call(this.attributes, key);
    const hasCast = ctor.casts && Object.prototype.hasOwnProperty.call(ctor.casts, key);
    if (hasAttribute || hasCast || hasAccessor) {
      // Laravel's `getAttributeFromArray()` answers NULL for a key that is not
      // in the attribute array (`$this->getAttributes()[$key] ?? null`), so a
      // cast-declared key with no attribute (`$fresh->id`) and an accessor both
      // receive null - not undefined. A fresh model built by `rt.newModel()`
      // (the route parameter whose optional segment is absent) reads exactly
      // like Laravel's `container->make(<model>)`.
      const raw = hasAttribute ? this.attributes[key] : null;
      // Laravel's `transformModelValue()` (HasAttributes.php:585-600): an
      // ACCESSOR wins and receives the RAW attribute value - the cast does NOT
      // run for it, and the accessor's result is not cast afterwards. Probed:
      // `casts=['n'=>'int']` + `getNAttribute($v)` answers
      // `get_debug_type($v)` = 'string' (the stored text '5', not the int).
      if (hasAccessor) return this[accessor](modelRuntime, raw);
      const cast = ctor.casts ? ctor.casts[key] : null;
      let value = raw;
      if (cast != null) value = applyCast(value, cast);
      // A date attribute READS as a Carbon (`$post->created_at->format('d M Y')`
      // is the app's most common date idiom; Laravel answers the formatted
      // string, the kernel used to answer a JS TypeError - a 500 at the edge).
      if (isDateAttribute(ctor, key)) return makeDateValue(value);
      return value;
    }
    // A declared relation: Eloquent's getRelationValue() answers the CACHED
    // relation and otherwise hits the database (:425-435). The kernel has no
    // ambient `db`, so an unloaded relation cannot load itself - it stops
    // loudly and names the two supported paths instead of answering null.
    if (ctor.relations && Object.prototype.hasOwnProperty.call(ctor.relations, key)) {
      if (!this.relationLoaded(key)) {
        throw new Error(
          'the relation "' + key + '" is not loaded - use related(db, "' + key + '") or with("' + key + '")'
        );
      }
      return this.getRelation(key);
    }
    // Anything else: Laravel's getAttribute() answers NULL
    // (HasAttributes.php:415-445 - getRelationValue() returns null when the
    // key is not a relation). The dump-declared uncompiled keys were already
    // rejected above, so a silent null here is the app's own null, not a
    // hidden construct.
    return null;
  }

  /**
   * `Model::getKeyName()` (Model.php:1877-1880): the primary key's column name.
   */
  getKeyName() {
    return this.constructor.primaryKey;
  }

  /**
   * `Model::getKey()` (Model.php:1866-1869): `getAttribute($this->getKeyName())`.
   * The kernel answers the same value through its own `get()`.
   */
  getKey() {
    return this.get(this.getKeyName());
  }

  set(key, value) {
    const mutator = 'set' + studly(key) + 'Attribute';
    let next = value;
    if (typeof this[mutator] === 'function') {
      // Laravel's classic `setFooAttribute($value)` mutator writes
      // `$this->attributes['foo']` itself; its return value is not stored
      // (`HasAttributes::setAttribute()` returns it, callers ignore it).
      // Compiled mutators are emitted as `function (rt, value)` (the same
      // convention as compiled accessors), so the runtime goes first.
      const before = { ...this.attributes };
      this[mutator](modelRuntime, value);
      for (const k of Object.keys(this.attributes)) {
        if (!Object.prototype.hasOwnProperty.call(before, k) || !Object.is(before[k], this.attributes[k])) {
          this._dirty.add(k);
        }
      }
      return this;
    }
    {
      // A READ answers a Carbon value; writing it back stores its TEXT, which
      // is what `fromDateTime()` writes (the model's own date format).
      if (isDateValue(value)) value = value._raw;
      // Eloquent's `setAttribute()` (:1080-1090) runs `fromDateTime()` on every
      // DATE attribute before the cast branches: `$post->created_at =
      // '2024-1-2 3:4:5'` stores the model's own date format ('2024-01-02
      // 03:04:05') in the column, where the port wrote the app's text to D1
      // verbatim (probed on PHP 8.3 + 13.37: the attribute reads back as
      // '2024-01-02 03:04:05'). `empty($value)` skips the conversion
      // (fromDateTime() returns '' as it stands), and a value the strict
      // parser rejects keeps the raw text so the READ path raises the same
      // InvalidFormatException PHP does.
      else if (isDateAttribute(this.constructor, key) && !isEmptyDateInput(value)) {
        try {
          value = makeDateValue(value)._raw;
        } catch {
          // Kept verbatim: the write still succeeds, the read fails loud.
        }
      }
      next = value;
      const cast = this.constructor.casts[key];
      if (cast != null) {
        const spec = String(cast).toLowerCase();
        if (spec === 'hashed') {
          next = castAttributeAsHashedString(value, this.constructor.hashRounds);
        } else {
          const jcast = jsonCastSpec(cast);
          if (jcast) next = encodeJsonCast(value, jcast);
        }
      }
    }
    this.attributes[key] = next;
    this._dirty.add(key);
    return this;
  }

  /**
   * `Model::isFillable($key)` (GuardsAttributes::isFillable(), :96-135): a
   * `$fillable` list wins; otherwise `$guarded = ['*']` refuses everything and
   * an empty `$guarded` allows everything.
   */
  static isFillableKey(key) {
    // GuardsAttributes::isFillable() (:213-224), verbatim:
    //   1. the `$fillable` list wins (a listed key is fillable);
    //   2. a guarded key is not;
    //   3. otherwise (no `$fillable` declared) a key is fillable only when it
    //      carries no dot and does not start with `_` - Laravel's defence
    //      against a nested/relation path and a framework-reserved column.
    const fillable = this.fillable || [];
    if (fillable.includes(key)) return true;
    if (Model.isGuardedKey(this, key)) return false;
    return (
      fillable.length === 0 && !String(key).includes('.') && !String(key).startsWith('_')
    );
  }

  /**
   * `GuardsAttributes::isGuarded($key)` (:230-235): a case-insensitive match
   * against `$guarded`, or `$guarded = ['*']` guarding everything.
   */
  static isGuardedKey(ctor, key) {
    const guarded = ctor.guarded;
    if (guarded === undefined || guarded === null) return false;
    if (guarded.length === 1 && guarded[0] === '*') return true;
    return guarded.some((g) => String(g).toLowerCase() === String(key).toLowerCase());
  }

  /** `GuardsAttributes::totallyGuarded()` (:243-246). */
  static totallyGuarded(ctor) {
    return (ctor.fillable || []).length === 0 && Model.isGuardedKey(ctor, '*');
  }

  /**
   * `Model::fill($attributes)` (Model.php:327-345 -> fillableFromArray +
   * setAttribute): a key that is not fillable THROWS MassAssignmentException
   * when the model guards everything (`$guarded = ['*']`, the default for a
   * model that declares neither list) - Laravel's own message. Otherwise the
   * unfillable key is silently DROPPED (`fillableFromArray` filters it).
   */
  fill(attributes = {}) {
    const ctor = this.constructor;
    // Model::fill() (Model.php:327-350): the fillable keys are set; when the
    // model is TOTALLY guarded (`$guarded = ['*']`, the default for a model
    // that declares neither list) any other key throws MassAssignmentException
    // - Laravel's own message. With a `$fillable`/`$guarded` list the rest are
    // silently dropped (fillableFromArray()).
    const totallyGuarded = Model.totallyGuarded(ctor);
    for (const key of Object.keys(attributes || {})) {
      if (ctor.isFillableKey(key)) {
        this.set(key, attributes[key]);
      } else if (totallyGuarded) {
        throw new Error(
          'Add [' + key + '] to fillable property to allow mass assignment on [' +
            (ctor.name || 'the model') + '].'
        );
      }
    }
    return this;
  }

  // Eloquent's forceFill: mass-assign ignoring the fillable guard.
  forceFill(attributes = {}) {
    for (const key of Object.keys(attributes || {})) this.set(key, attributes[key]);
    return this;
  }

  /**
   * `Model::toArray()` (Model.php:2225-2240): the attributes plus the LOADED
   * relations. The edge answers the same shape `toJSON()` encodes (the dates
   * already serialised), because a JS caller has no Carbon to format.
   */
  toArray() {
    return this.toJSON();
  }

  /**
   * `Model::toJson()` (Model.php:2094): the attributes as a JSON STRING
   * (`json_encode($this->toArray(), $options)`). PHP method names are
   * case-insensitive, so `$post->toJSON()` is this same call - the transpiler
   * resolves the allowlist that way and emits `toJson`.
   *
   * `toJSON()` stays the JS protocol hook (JSON.stringify / phpJsonEncode read
   * it) and answers the OBJECT, which is JsonSerializable's job in PHP: Laravel
   * itself has no `toJSON()` method.
   */
  toJson(options = 0) {
    if (options !== 0) {
      throw new Error(
        'toJson() with json_encode flags is not compiled (the edge answers the default encoding only) - ' +
          'write a port handler for this route'
      );
    }
    return phpJsonEncode(this.toArray());
  }

  toJSON() {
    const ctor = this.constructor;
    const hidden = ctor.hidden || [];
    const visible = ctor.visible || [];
    const out = {};
    for (const key of Object.keys(this.attributes)) {
      if (hidden.includes(key)) continue;
      if (visible.length && !visible.includes(key)) continue;
      const value = this.get(key);
      // Laravel serialises the date attributes through Carbon::toJSON(), or
      // through the cast's OWN format when it has one (`date:Y-m-d` ->
      // serializeDate(Carbon::format(...)) - the app reads '2025-10-23').
      // The READ answers a Carbon value now: serialize that value directly so
      // its microseconds survive (a stored '2024-01-03 00:00:00.123456' is
      // 2024-01-03T00:00:00.123456Z, like Carbon::jsonSerialize()), while the
      // stored TEXT is still used for a non-date/raw value and the cast's own
      // format gets the same fractional wall clock (`(string)` drops it).
      const dspec = castDateSpec(ctor.casts && ctor.casts[key]);
      if (dspec && dspec.format) {
        out[key] = formatCustomDate(
          isDateValue(value) ? value.format('Y-m-d H:i:s.u') : value,
          dspec.format
        );
      } else if (isDateAttribute(ctor, key)) {
        out[key] = isDateValue(value) ? value.toJSON() : isoDateString(value);
      } else {
        out[key] = value;
      }
    }
    for (const key of ctor.appends || []) {
      // Laravel's attributesToArray() runs the appended attributes through
      // mutateAttributeForArray() too - the date serialisation included, and
      // getArrayableAppends() applies the same $visible/$hidden filter.
      if (hidden.includes(key)) continue;
      if (visible.length && !visible.includes(key)) continue;
      const value = this.get(key);
      out[key] = isDateAttribute(ctor, key)
        ? isDateValue(value)
          ? value.toJSON()
          : isoDateString(value)
        : value;
    }
    for (const key of Object.keys(this._relations || {})) {
      if (hidden.includes(key)) continue;
      if (visible.length && !visible.includes(key)) continue;
      const rel = this._relations[key];
      // A relation is serialised as an ARRAY of the related models' arrays.
      // `Collection#toJSON()` answers a JSON STRING (Laravel's toJson()), so it
      // must not be used here - the body would embed "[{...}]" as a string.
      const one = (r) =>
        r instanceof Model ? r.toJSON() : r && typeof r.toArray === 'function' ? r.toArray() : r;
      if (rel instanceof Collection) out[key] = rel.all().map(one);
      else if (Array.isArray(rel)) out[key] = rel.map(one);
      else out[key] = one(rel);
    }
    return out;
  }

  // ---- soft deletes ----
  trashed() {
    const ctor = this.constructor;
    return this.attributes[ctor.deletedAtColumn] != null;
  }

  static _newQuery(db) {
    const builder = tableBuilder(db, this.table);
    builder.model = this;
    // Eloquent's Builder wraps the base builder's increment/decrement
    // (`Builder::increment()` :1392-1405, `decrement()` :1407-1412): the value
    // set goes through `addUpdatedAtColumn()`, so a MODEL query
    // (`Post::query()->where(...)->increment(...)`) bumps `updated_at` where the
    // raw `DB::table()` builder does not (#843). `timestampOwner` is the model
    // the gate asks - the class here, replaced by the receiving instance when
    // `Model::increment()` runs (Laravel's `setModel($this)`).
    builder.timestampOwner = this;
    const baseIncrement = builder.increment.bind(builder);
    const baseDecrement = builder.decrement.bind(builder);
    const withTimestamps = (extra) =>
      addUpdatedAtColumn(this, modelUsesTimestamps(builder.timestampOwner), extra);
    builder.increment = (column, amount = 1, extra = {}) => baseIncrement(column, amount, withTimestamps(extra));
    builder.decrement = (column, amount = 1, extra = {}) => baseDecrement(column, amount, withTimestamps(extra));
    // Eager-loading + local-scope support on the returned builder.
    builder.eagerLoads = [];
    builder.countLoads = [];
    builder.aggregateLoads = [];
    const baseGet = builder.get.bind(builder);
    const baseFirst = builder.first.bind(builder);
    builder.with = (...names) => {
      for (const n of names.flat()) builder.eagerLoads.push(n);
      return builder;
    };
    builder.withCount = (...names) => {
      for (const n of names.flat()) builder.countLoads.push(n);
      return builder;
    };
    builder.withSum = (name, column) => addAggregate(builder, this, name, 'sum', column);
    builder.withAvg = (name, column) => addAggregate(builder, this, name, 'avg', column);
    builder.withMin = (name, column) => addAggregate(builder, this, name, 'min', column);
    builder.withMax = (name, column) => addAggregate(builder, this, name, 'max', column);
    builder.whereHas = (name, cb) => addHas(builder, db, this, name, cb, false);
    builder.whereHasCount = (name, operator, count, cb) => addHasCount(builder, db, this, name, operator, count, cb, false);
    builder.whereDoesntHave = (name, cb) => addHas(builder, db, this, name, cb, true);
    builder.doesntHave = (name, cb) => addHas(builder, db, this, name, cb, true);
    // Laravel `has($rel, $operator = '>=', $count = 1, $callback = null)`.
    builder.has = (name, ...rest) => {
      const spec = parseHasArgs(rest);
      if (spec) return addHasCount(builder, db, this, name, spec.operator, spec.count, spec.cb, false);
      return addHas(builder, db, this, name, typeof rest[0] === 'function' ? rest[0] : undefined, false);
    };
    builder.scope = (name, ...args) => {
      const fn = this.prototype['scope' + studly(name)];
      if (typeof fn !== 'function') throw new Error('unknown scope "' + name + '" on ' + this.name);
      fn.call(null, builder, ...args);
      return builder;
    };
    builder.get = async (...args) => {
      const rows = await baseGet(...args);
      await eagerLoad(db, this, rows, builder.eagerLoads);
      await loadCounts(db, this, rows, builder.countLoads);
      await loadAggregates(db, this, rows, builder.aggregateLoads);
      return rows;
    };
    builder.first = async (...args) => {
      const row = await baseFirst(...args);
      if (row) {
        await eagerLoad(db, this, [row], builder.eagerLoads);
        await loadCounts(db, this, [row], builder.countLoads);
        await loadAggregates(db, this, [row], builder.aggregateLoads);
      }
      return row;
    };
    return builder;
  }

  static query(db) {
    const builder = this._newQuery(db);
    if (this.softDeletes) builder.whereNull(this.deletedAtColumn);
    return builder;
  }

  static withTrashed(db) {
    return this._newQuery(db);
  }

  static onlyTrashed(db) {
    return this._newQuery(db).whereNotNull(this.deletedAtColumn);
  }

  static all(db) {
    return this.query(db).get();
  }

  static find(db, id) {
    // Laravel's find() (Eloquent/Builder.php:607-616): an array of ids
    // returns a COLLECTION of the found models (findMany) - the edge bound the
    // array as ONE value (a broken query that matched nothing).
    if (Array.isArray(id)) {
      return this.query(db).whereIn(this.primaryKey, id).get();
    }
    return this.query(db).where(this.primaryKey, id).first();
  }

  static async findOrFail(db, id) {
    if (Array.isArray(id)) {
      const found = await this.find(db, id);
      // Laravel's findOrFail() (Model.php:655-660) compares the COUNTS:
      // `count($result) === count(array_unique($ids))` - the ids compare by
      // VALUE, not identity, so a string route parameter ('1') matches an
      // INTEGER primary key. The old `ids.includes(i)` compared a number
      // against a string and reported every id as missing (probed against
      // PHP 8.3 + 13.37 on a real SQLite row: `Post::findOrFail(['1','2'])`
      // answers both models, the port threw "not found: 1, 2").
      const wanted = new Set(id.map((i) => String(i)));
      if ((found || []).length !== wanted.size) {
        const have = new Set((found || []).map((m) => String(m.get(this.primaryKey))));
        const missing = [...wanted].filter((i) => !have.has(i));
        throw new Error(this.name + ' not found: ' + missing.join(', '));
      }
      return found;
    }
    const found = await this.find(db, id);
    if (!found) throw new Error(this.name + ' not found: ' + id);
    return found;
  }

  static async firstOrFail(db) {
    const found = await this.query(db).first();
    if (!found) throw new Error(this.name + ' not found');
    return found;
  }

  static async create(db, attributes = {}) {
    const instance = new this();
    instance.fill(attributes);
    await instance.save(db);
    return instance;
  }

  _storeValue(key) {
    const value = this.attributes[key];
    const spec = jsonCastSpec(this.constructor.casts[key]);
    if (value != null && spec) {
      return typeof value === 'string' ? value : encodeJsonCast(value, spec);
    }
    return value;
  }

  // Eloquent's `save()` (`Model.php:1407`): the row is only written when the
  // model is dirty (`Model.php:1425`) and the answer is a bool - `false` only
  // when a `saving` event cancels the write. The compiled rung has no model
  // events, so the only way the write fails is the write itself.
  async save(db) {
    const ctor = this.constructor;
    const now = this.constructor.now();
    // Instance-level `timestamps = false` (Eloquent `$user->timestamps = false`)
    // suppresses updated_at/created_at writes for this save only.
    const useTimestamps = this.timestamps === false ? false : ctor.timestamps;

    if (!this.exists) {
      // ---- performInsert (`Model.php:1607`) ----
      const data = {};
      // Eloquent persists the model's dirty attribute set. The compiled rung
      // keeps its fillable-when-declared baseline for unmodified models and
      // additionally persists every attribute touched through set()/forceFill()
      // (e.g. remember_token written by the auth guard, which is not fillable).
      const columns = ctor.fillable.length ? [...ctor.fillable] : Object.keys(this.attributes);
      for (const key of this._dirty) {
        if (!columns.includes(key)) columns.push(key);
      }
      for (const key of columns) {
        if (Object.prototype.hasOwnProperty.call(this.attributes, key)) data[key] = this._storeValue(key);
      }
      if (useTimestamps) {
        data.created_at = data.created_at ?? now;
        data.updated_at = now;
        this.attributes.created_at = data.created_at;
        this.attributes.updated_at = data.updated_at;
      }
      const { lastInsertRowid } = await ctor.withTrashed(db).insert(data);
      if (lastInsertRowid != null) this.attributes[ctor.primaryKey] = lastInsertRowid;
      this.exists = true;
      // Laravel sets the flag in the insert paths (performInsert /
      // insertAndSetId, Model.php:1649/1700), so `new Post; $post->save();` is
      // a 201 too.
      this.wasRecentlyCreated = true;
      this._dirty.clear();
      // Eloquent's `finishSave()` syncs the original after a successful write
      // (`Model.php:1512`), so the model is clean again.
      this.syncOriginal();
      return true;
    }

    // ---- performUpdate (`Model.php:1521`) ----
    // An unchanged model is not written at all: Eloquent asks `isDirty()`
    // before it touches the row (`Model.php:1425`), and `updateTimestamps()`
    // lives INSIDE `performUpdate()` (`Model.php:1534`) - so `updated_at` is
    // not bumped either.
    if (!this.isDirty()) return true;

    // `updateTimestamps()` (`Concerns/HasTimestamps.php:87`) bumps `updated_at`
    // first (unless the attribute was set by hand), so the timestamp is part
    // of the dirty set the UPDATE writes.
    if (useTimestamps && !this.isDirty('updated_at')) this.attributes.updated_at = now;

    // Eloquent writes the dirty attributes only (`getDirtyForUpdate()`,
    // `HasAttributes.php:2359`).
    const data = {};
    for (const key of Object.keys(this.getDirty())) {
      data[key] = this._storeValue(key);
    }

    const pk = ctor.primaryKey;
    const id = this.attributes[pk];
    // Laravel's performUpdate() (Model.php:1544) runs the UPDATE but does NOT
    // check the affected-row count: it fires the `updated` event, syncs the
    // changes, and returns true regardless. A row deleted by a concurrent
    // request answers 0 affected rows in PHP too — silently, not as an error.
    await ctor.withTrashed(db).where(pk, id).update(data);
    this._dirty.clear();
    this.syncOriginal();
    return true;
  }

  async delete(db) {
    // Model::delete() (:1798) answers NULL for a model that was never
    // persisted, and `true` (:1814-1818) for a successful delete - never the
    // driver's result object.
    if (!this.exists) return null;
    const ctor = this.constructor;
    const pk = ctor.primaryKey;
    if (ctor.softDeletes) {
      const now = this.constructor.now();
      // Laravel's runSoftDelete() (SoftDeletes.php:141-152) writes the
      // deleted_at column AND updated_at (when the model has timestamps).
      const data = { [ctor.deletedAtColumn]: now };
      if (ctor.timestamps && this.timestamps !== false) {
        data.updated_at = now;
        this.attributes.updated_at = now;
      }
      await ctor.withTrashed(db).where(pk, this.attributes[pk]).update(data);
      this.attributes[ctor.deletedAtColumn] = now;
      // Eloquent's `runSoftDelete()` syncs ONLY the columns it wrote
      // (SoftDeletes.php:155 - `syncOriginalAttributes(array_keys($columns))`),
      // so any other pending change stays dirty: `$p->title = 'x';
      // $p->delete(); $p->save();` persists the title in PHP. Syncing the WHOLE
      // attribute set silently dropped that write (probed on PHP 8.3 + 13.37
      // with a real SQLite row: the column ends 'x' in PHP, and stayed
      // unchanged here).
      this.syncOriginalAttributes(Object.keys(data));
      return true;
    }
    await ctor.withTrashed(db).where(pk, this.attributes[pk]).delete();
    this.exists = false;
    return true;
  }

  async forceDelete(db) {
    // SoftDeletes::forceDelete() (:190-205) funnels through `delete()`, so a
    // model that was never persisted answers NULL and a successful hard delete
    // `true`.
    if (!this.exists) return null;
    const ctor = this.constructor;
    await ctor.withTrashed(db).where(ctor.primaryKey, this.attributes[ctor.primaryKey]).delete();
    this.exists = false;
    return true;
  }

  async restore(db) {
    const ctor = this.constructor;
    // Without the SoftDeletes trait PHP has no `restore()` at all; the port
    // keeps a falsy no-op instead of a "call to undefined method" fatal.
    if (!ctor.softDeletes) return { changes: 0 };
    // SoftDeletes::restore() (:165-188) clears the column, sets `exists = true`
    // and writes through `save()`: ONE update carrying the cleared `deleted_at`
    // AND every other pending change, answering the save result (`true`). The
    // port hand-rolled the update with only `deleted_at`/`updated_at` and then
    // synced the whole attribute set, so a pending `$p->title` was never
    // persisted and its dirty flag was cleared (a silent lost write).
    this.set(ctor.deletedAtColumn, null);
    this.exists = true;
    return this.save(db);
  }

  // ---- declared relations: eager (`with`) + lazy (`related`) ----
  setRelation(name, value) {
    this._relations = this._relations || {};
    this._relations[name] = value;
    return this;
  }

  getRelation(name) {
    return this._relations ? this._relations[name] : undefined;
  }

  relationLoaded(name) {
    return !!(this._relations && Object.prototype.hasOwnProperty.call(this._relations, name));
  }

  async related(db, name) {
    const rel = (this.constructor.relations || {})[name];
    if (!rel) throw new Error('unknown relation "' + name + '" on ' + this.constructor.name);
    // Eloquent's getRelationValue() (HasAttributes.php:425-435): a relation
    // that is ALREADY loaded answers from the cache - no query.
    if (this.relationLoaded(name)) return this.getRelation(name);
    const Related = rel.model;
    const type = rel.type || 'hasMany';
    if (type === 'belongsTo') {
      const ownerKey = rel.ownerKey || Related.primaryKey;
      const fk = rel.foreignKey || defaultForeignKey(Related);
      const builder = Related.query(db).where(ownerKey, this.get(fk));
      applyRelationQuery(builder, rel);
      const row = await builder.first();
      this.setRelation(name, row);
      return row;
    }
    const lk = rel.localKey || this.constructor.primaryKey;
    const fk = rel.foreignKey || defaultForeignKey(this.constructor);
    const builder = Related.query(db).where(fk, this.get(lk)).whereNotNull(fk);
    applyRelationQuery(builder, rel);
    const rows = await builder.get();
    const value = type === 'hasOne' ? rows[0] || null : new Collection(rows);
    this.setRelation(name, value);
    return value;
  }

  async load(db, ...names) {
    await eagerLoad(db, this.constructor, [this], names.flat());
    return this;
  }

  async loadCount(db, ...names) {
    await loadCounts(db, this.constructor, [this], names.flat());
    return this;
  }

  // `loadAggregate(db, ['comments', 'sum', 'votes'])` or `loadAggregate(db, {name, fn, column})`.
  async loadAggregate(db, ...specs) {
    const args =
      specs.length === 1 && Array.isArray(specs[0]) && typeof specs[0][0] === 'string' ? [specs[0]] : specs;
    const list = args.map((s) => {
      const [name, fn, column] = Array.isArray(s) ? s : [s.name, s.fn, s.column];
      return { name, fn, column: String(column), alias: aggregateAlias(name, fn, column) };
    });
    for (const spec of list) {
      if (!AGG_FN[spec.fn]) throw new Error('unknown aggregate: ' + spec.fn);
    }
    await loadAggregates(db, this.constructor, [this], list);
    return this;
  }

  // ---- relations (explicit `db`, like the rest of the kernel) ----
  hasMany(db, Related, foreignKey, localKey) {
    const lk = localKey || this.constructor.primaryKey;
    return Related.query(db).where(foreignKey, this.attributes[lk]).get();
  }

  hasOne(db, Related, foreignKey, localKey) {
    const lk = localKey || this.constructor.primaryKey;
    return Related.query(db).where(foreignKey, this.attributes[lk]).first();
  }

  belongsTo(db, Related, foreignKey, ownerKey) {
    const ok = ownerKey || Related.primaryKey;
    const fk = foreignKey || defaultForeignKey(Related);
    return Related.query(db).where(ok, this.attributes[fk]).first();
  }

  async refresh(db) {
    // Model::refresh() (Model.php:2151-2158) answers an unsaved model as-is,
    // before computing any query (a new model has no row to re-read).
    if (!this.exists) return this;
    const ctor = this.constructor;
    const pk = ctor.primaryKey;
    const fresh = await ctor.withTrashed(db).where(pk, this.attributes[pk]).first();
    if (!fresh) {
      // refreshUsingQuery() (Model.php:2182-2189) reads through firstOrFail():
      // a row deleted under the instance throws ModelNotFoundException, which
      // Laravel renders as 404 — never stale attributes on a 200.
      const err = new Error(`No query results for model [${ctor.name}].`);
      err.name = 'ModelNotFoundException';
      err.phpClass = 'Illuminate\\Database\\Eloquent\\ModelNotFoundException';
      err.status = 404;
      throw err;
    }
    this.attributes = { ...fresh.attributes };
    this.exists = true;
    // refreshUsingQuery() reloads the relations that were already loaded
    // (`$this->load(array_keys($this->relations))`) before syncing original.
    const loaded = Object.keys(this._relations || {});
    if (loaded.length) await this.load(db, loaded);
    // Eloquent's `refresh()` re-reads the row and syncs the original
    // (`Model.php:2196`), so the model is clean again.
    this.syncOriginal();
    return this;
  }

  async increment(db, column, amount = 1, extra = {}) {
    const ctor = this.constructor;
    // Laravel's incrementOrDecrement() (Model.php:1134-1163): the in-memory
    // attribute is bumped with PHP's own `+` (a non-numeric text column is a
    // TypeError, NOT a silent 0 + N) and ONE atomic statement writes it
    // (`set counter = counter + N`) - the row's other columns are not
    // rewritten. The ELOQUENT builder adds `updated_at` to the statement's
    // value set (`Builder::increment()` :1392-1405 -> `addUpdatedAtColumn()`),
    // so the row's timestamp IS bumped; the kernel used to skip it, leaving the
    // DB on the old timestamp while PHP moved it (#843). The answer is the
    // affected-row count, not the new value.
    this.attributes[column] = phpSumOperands(this.attributes[column], amount);
    let res;
    if (!this.exists) {
      // Laravel: a model that does not exist increments the whole table
      // (`newQueryWithoutRelationships()->increment(...)`). That query carries
      // a FRESH model, so the timestamp gate is the CLASS default - the builder
      // adds the timestamp itself.
      res = await ctor.query(db).increment(column, amount, extra);
    } else {
      // `$this->forceFill($extra)` followed by
      // `array_merge($extra, array_intersect_key($this->getAttributes(), $extra))`:
      // the extra columns are written with the model's OWN values.
      const values = { ...extra };
      const keys = Object.keys(extra);
      if (keys.length) {
        this.forceFill(values);
        for (const key of keys) values[key] = this.attributes[key];
      }
      const pk = ctor.primaryKey;
      const q = ctor.withTrashed(db).where(pk, this.attributes[pk]);
      // Eloquent's `setModel($this)` on `newQueryWithoutScopes()`: the builder's
      // timestamp gate asks the RECEIVING model, so an instance override
      // (`$post->timestamps = false`) suppresses the bump.
      q.timestampOwner = this;
      res = await q.increment(column, amount, values);
    }
    // Eloquent syncs the original of the incremented column (and the model's
    // `$refreshes`) - the extra attributes stay dirty, and `updated_at` is not
    // an in-memory attribute here: PHP's in-memory timestamp stays old while
    // the row carries the new one.
    this.syncOriginalAttributes([column]);
    return res && typeof res.changes === 'number' ? res.changes : 0;
  }

  static async firstOrCreate(db, where = {}, extra = {}) {
    const found = await applyWhere(this.query(db), where).first();
    if (found) return found;
    try {
      return await this.create(db, { ...where, ...extra });
    } catch (e) {
      // Laravel's `firstOrCreate()` reaches `createOrFirst()`
      // (Builder.php:1392-1405): a unique-constraint violation means the OTHER
      // request won the race, so it queries once more and answers that row -
      // rethrowing only when the where does not match it after all (probed on
      // PHP 8.3 + 13.37: `createOrFirst(['slug'=>'s1','title'=>'second'])`
      // against a row s1/first rethrows, `createOrFirst(['slug'=>'s1'])` answers
      // the existing row). The kernel inserted straight through, so a lost race
      // was a 500 (#846).
      if (!isUniqueConstraintViolation(e)) throw e;
      const raced = await applyWhere(this.query(db), where).first();
      if (raced) return raced;
      throw e;
    }
  }

  static async updateOrCreate(db, where = {}, values = {}) {
    const found = await applyWhere(this.query(db), where).first();
    if (found) {
      found.fill(values);
      await found.save(db);
      return found;
    }
    try {
      return await this.create(db, { ...where, ...values });
    } catch (e) {
      // Builder::updateOrCreate() (Builder.php:787-794) goes through
      // firstOrCreate()/createOrFirst(): a lost unique race fills and saves the
      // row the other request created instead of failing the request.
      if (!isUniqueConstraintViolation(e)) throw e;
      const raced = await applyWhere(this.query(db), where).first();
      if (!raced) throw e;
      raced.fill(values);
      await raced.save(db);
      return raced;
    }
  }
}

// The unique-constraint violation `createOrFirst()` retries on
// (Illuminate\Database\UniqueConstraintViolationException): SQLSTATE 23000 from
// the driver. Both sqlite paths the kernel runs on raise SQLite's own wording -
// `node:sqlite` answers "UNIQUE constraint failed: t.col" and D1 wraps the same
// (its error carries the SQLITE_CONSTRAINT_UNIQUE code) - so the message is the
// portable half, with the SQLSTATE as the fallback for a driver that only sets
// `code`.
function isUniqueConstraintViolation(err) {
  if (!err) return false;
  const text = String(err.message || err.error || err);
  if (/unique constraint failed/i.test(text)) return true;
  return String(err.code || '') === '23000';
}

function defaultForeignKey(Related) {
  const short = Related.name.replace(/Model$/, '');
  return short.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase() + '_id';
}

function applyWhere(builder, where) {
  for (const key of Object.keys(where || {})) builder.where(key, where[key]);
  return builder;
}

// Apply the where constraints the model dump compiled from a relation method
// (`$user->posts()` with `->where('published', 1)` / a local scope). The
// metadata uses the same shapes as Laravel's Query\Builder `wheres`, mapped
// onto the kernel builder's methods.
function applyRelationWheres(builder, rel) {
  const applyList = (target, list) => {
    for (const w of list || []) {
      if (!w || typeof w !== 'object') throw new Error('malformed relation where metadata');
      const or = w.boolean === 'or';
      if (w.type === 'Basic') {
        target[or ? 'orWhere' : 'where'](w.column, w.operator, w.value);
      } else if (w.type === 'Null') {
        target[or ? 'orWhereNull' : 'whereNull'](w.column);
      } else if (w.type === 'NotNull') {
        target[or ? 'orWhereNotNull' : 'whereNotNull'](w.column);
      } else if (w.type === 'In') {
        target[or ? 'orWhereIn' : 'whereIn'](w.column, w.values);
      } else if (w.type === 'NotIn') {
        target[or ? 'orWhereNotIn' : 'whereNotIn'](w.column, w.values);
      } else if (w.type === 'Nested') {
        target[or ? 'orWhere' : 'where']((sub) => {
          applyList(sub, w.wheres);
          return sub;
        });
      } else {
        throw new Error('unsupported relation where type: ' + w.type);
      }
    }
  };
  applyList(builder, rel.wheres);
  return builder;
}

// Apply both the where constraints and orderBy() clauses a relation method
// added (before the relation's own foreign-key constraint is extended with
// whereIn()/where() by the caller).
export function applyRelationQuery(builder, rel) {
  applyRelationWheres(builder, rel);
  for (const order of rel.orders || []) {
    if (!order || typeof order.column !== 'string') throw new Error('malformed relation order metadata');
    builder.orderBy(order.column, order.direction);
  }
  return builder;
}
// Eager-load declared relations for a batch of already-fetched rows.
async function eagerLoad(db, ModelClass, rows, names) {
  if (!rows || !rows.length || !names || !names.length) return;
  const declared = ModelClass.relations || {};
  await Promise.all(names.map((name) => {
    const rel = declared[name];
    if (!rel) throw new Error('unknown relation "' + name + '" on ' + ModelClass.name);
    return loadRelation(db, ModelClass, rows, name, rel);
  }));
}

async function loadRelation(db, ModelClass, rows, name, rel) {
  const Related = rel.model;
  const type = rel.type || 'hasMany';
  const idsOf = (get) => [...new Set(rows.map(get).filter((v) => v != null))];

  if (type === 'belongsTo') {
    const ownerKey = rel.ownerKey || Related.primaryKey;
    const fk = rel.foreignKey || defaultForeignKey(Related);
    const ids = idsOf((r) => r.get(fk));
    if (!ids.length) {
      for (const r of rows) r.setRelation(name, null);
      return;
    }
    const owners = await applyRelationQuery(Related.query(db), rel).whereIn(ownerKey, ids).get();
    const byKey = new Map(owners.map((o) => [String(o.get(ownerKey)), o]));
    for (const r of rows) r.setRelation(name, byKey.get(String(r.get(fk))) || null);
    return;
  }

  const lk = rel.localKey || ModelClass.primaryKey;
  const fk = rel.foreignKey || defaultForeignKey(ModelClass);
  const ids = idsOf((r) => r.get(lk));
  if (!ids.length) {
    for (const r of rows) r.setRelation(name, type === 'hasOne' ? null : new Collection([]));
    return;
  }
  const children = await applyRelationQuery(Related.query(db), rel).whereIn(fk, ids).get();
  const grouped = new Map();
  for (const c of children) {
    const key = String(c.get(fk));
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(c);
  }
  for (const r of rows) {
    const list = grouped.get(String(r.get(lk))) || [];
    // Eloquent's HasMany::getResults() answers a COLLECTION
    // (HasMany.php:433-440), not a plain array: `$post->comments->count()`,
    // `->pluck()`, `->isEmpty()` are the app's normal calls.
    r.setRelation(name, type === 'hasOne' ? list[0] || null : new Collection(list));
  }
}

// Laravel's `withAggregate()` aliases: Str::snake("{name} {function} {column}"),
// so a camelCase relation (`publishedPosts`) lands as `published_posts_count`.
function aggregateAlias(name, fn, column) {
  return snake(String(name) + '_' + String(fn) + '_' + String(column).toLowerCase());
}

// `comments_count` style counters (Laravel's `withCount()`).
async function loadCounts(db, ModelClass, rows, names) {
  if (!rows || !rows.length || !names || !names.length) return;
  for (const name of names) {
    const rel = (ModelClass.relations || {})[name];
    if (!rel) throw new Error('unknown relation "' + name + '" on ' + ModelClass.name);
    await loadRelation(db, ModelClass, rows, name, rel);
    for (const r of rows) {
      const value = r.getRelation(name);
      // A hasMany answers a Collection now (Eloquent's HasMany::getResults()),
      // a belongsTo a model or null: count the Collection, never treat it as
      // one row.
      const count =
        value == null
          ? 0
          : Array.isArray(value)
            ? value.length
            : typeof value.count === 'function'
              ? value.count()
              : 1;
      if (r._relations) delete r._relations[name];
      const attr = snake(String(name)) + '_count';
      r.attributes[attr] = count;
      // withCount()/loadCount() only add the count column; Laravel does not
      // mark `<relation>_count` as a loaded relation, so relationLoaded() stays
      // false and the relation itself is not serialised.
      // Eloquent reads the count as a column of the row, so it is part of the
      // original (`Collection.php:141` syncs the aggregate attributes) - the
      // model stays clean.
      r.syncOriginalAttributes([attr]);
    }
  }
}

const qident = (n) => '"' + String(n).replace(/"/g, '""') + '"';

// Extract the WHERE body of a generated SELECT so it can be inlined into a
// correlated EXISTS subquery.
function whereClauseOf(sql) {
  const i = sql.indexOf(' WHERE ');
  if (i === -1) return '';
  let rest = sql.slice(i + 7);
  for (const kw of [' GROUP BY ', ' ORDER BY ', ' LIMIT ', ' OFFSET ']) {
    const j = rest.indexOf(kw);
    if (j !== -1) rest = rest.slice(0, j);
  }
  return rest;
}

// `whereHas` / `whereDoesntHave` / `has` / `doesntHave` -> correlated EXISTS.
function addHas(builder, db, ModelClass, name, cb, negated) {
  const rel = (ModelClass.relations || {})[name];
  if (!rel) throw new Error('unknown relation "' + name + '" on ' + ModelClass.name);
  const Related = rel.model;
  const exists = (from, clause, params) =>
    builder.whereRaw(
      (negated ? 'NOT ' : '') + 'EXISTS (SELECT 1 FROM ' + qident(from) + ' WHERE ' + clause + ')',
      params
    );

  let link;
  if (rel.type === 'belongsTo') {
    const ownerKey = rel.ownerKey || Related.primaryKey;
    const fk = rel.foreignKey || defaultForeignKey(Related);
    link = qident(Related.table) + '.' + qident(ownerKey) + ' = ' + qident(ModelClass.table) + '.' + qident(fk);
  } else {
    const lk = rel.localKey || ModelClass.primaryKey;
    const fk = rel.foreignKey || defaultForeignKey(ModelClass);
    link = qident(Related.table) + '.' + qident(fk) + ' = ' + qident(ModelClass.table) + '.' + qident(lk);
  }
  const hasRelationWheres = Array.isArray(rel.wheres) && rel.wheres.length > 0;
  if (!hasRelationWheres && typeof cb !== 'function') {
    return exists(Related.table, link, []);
  }
  const child = Related.query(db);
  if (typeof cb === 'function') cb(child);
  applyRelationWheres(child, rel);
  const sub = child.toSql();
  const extra = whereClauseOf(sub.sql);
  return exists(Related.table, link + (extra ? ' AND ' + extra : ''), sub.params);
}

// Shared relation metadata for correlated subqueries (`has()` counts, aggregates).
function relationSpec(ModelClass, name) {
  const rel = (ModelClass.relations || {})[name];
  if (!rel) throw new Error('unknown relation "' + name + '" on ' + ModelClass.name);
  const Related = rel.model;
  if (rel.type === 'belongsTo') {
    const ownerKey = rel.ownerKey || Related.primaryKey;
    const fk = rel.foreignKey || defaultForeignKey(Related);
    return {
      rel,
      Related,
      parentRef: fk,
      relatedRef: ownerKey,
      single: true,
      link: qident(Related.table) + '.' + qident(ownerKey) + ' = ' + qident(ModelClass.table) + '.' + qident(fk),
    };
  }
  if (rel.type !== 'hasMany' && rel.type !== 'hasOne') {
    throw new Error('unsupported relation type "' + rel.type + '" for ' + name);
  }
  const lk = rel.localKey || ModelClass.primaryKey;
  const fk = rel.foreignKey || defaultForeignKey(ModelClass);
  return {
    rel,
    Related,
    parentRef: lk,
    relatedRef: fk,
    single: rel.type === 'hasOne',
    link: qident(Related.table) + '.' + qident(fk) + ' = ' + qident(ModelClass.table) + '.' + qident(lk),
  };
}

// Constraints from a relation's compiled filters plus a relation callback, inlined
// into the correlated subquery.
function childConstraints(db, Related, rel, cb) {
  const hasRelationWheres = Array.isArray(rel && rel.wheres) && rel.wheres.length > 0;
  if (!hasRelationWheres && typeof cb !== 'function') return { extra: '', params: [] };
  const child = Related.query(db);
  if (typeof cb === 'function') cb(child);
  applyRelationWheres(child, rel);
  const sub = child.toSql();
  return { extra: whereClauseOf(sub.sql), params: sub.params };
}

const HAS_OPS = new Set(['=', '!=', '<>', '>', '>=', '<', '<=']);

// Laravel `has($rel, $operator, $count, $callback)` argument forms.
function parseHasArgs(rest) {
  const args = rest.flat();
  if (!args.length || typeof args[0] === 'function') return null;
  const hasOperator = args.length >= 2;
  const operator = hasOperator ? String(args[0]) : '>=';
  const count = hasOperator ? args[1] : args[0];
  if (!HAS_OPS.has(operator)) throw new Error('unsupported has() operator: ' + operator);
  const cb = args.find((a) => typeof a === 'function');
  return { operator, count: Number(count), cb };
}

// `has($rel, '>=', 2)` -> `(SELECT COUNT(*) FROM related WHERE fk = pk) >= 2`.
function addHasCount(builder, db, ModelClass, name, operator, count, cb, negated) {
  if (!HAS_OPS.has(String(operator))) throw new Error('unsupported has() operator: ' + operator);
  const spec = relationSpec(ModelClass, name);
  const { extra, params } = childConstraints(db, spec.Related, spec.rel, cb);
  const sql =
    (negated ? 'NOT ' : '') +
    '(SELECT COUNT(*) FROM ' + qident(spec.Related.table) + ' WHERE ' + spec.link + (extra ? ' AND ' + extra : '') + ') ' +
    String(operator) +
    ' ?';
  return builder.whereRaw(sql, [...params, Number(count)]);
}

const AGG_FN = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX' };

// `withSum('comments', 'votes')` -> `comments_sum_votes` attribute (Laravel naming).
function addAggregate(builder, ModelClass, name, fn, column) {
  if (!AGG_FN[fn]) throw new Error('unknown aggregate: ' + fn);
  if (column == null) throw new Error('with' + fn[0].toUpperCase() + fn.slice(1) + '() needs a column');
  relationSpec(ModelClass, name);
  builder.aggregateLoads.push({
    name,
    fn,
    column: String(column),
    alias: aggregateAlias(name, fn, column),
  });
  return builder;
}

// SQLite's text -> number coercion (sqlite3AtoF): the longest numeric PREFIX
// (`'5abc'` -> 5), and 0 when there is none (`'abc'` -> 0, `''` -> 0). This is
// what the DB does inside SUM()/AVG(), and `withSum`/`withAvg` compile to a real
// SQL aggregate sub-select (`sprintf('%s(%s)', $function, $aggregateColumn)`,
// QueriesRelationships::withAggregate :899) - NOT to Collection::sum(), which is
// why a text column answers a number where the old `phpAggregateNumber` threw a
// PHP TypeError (a 500 Laravel never raises). Probed on PHP 8.3 + SQLite:
// SUM over ('abc','def','5',NULL) = 5.0, AVG = 1.6666666666666667, and over
// ('1','abc','5.5','9',NULL) SUM = 15.5 / AVG = 3.875.
function sqliteNumeric(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'string') return 0;
  const m = /^[ \t\n\r\f\v]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(v);
  return m ? Number(m[1]) : 0;
}
// SQLite orders values by STORAGE CLASS: numbers sort before text (BLOB/NULL
// aside), then by value - numeric order among numbers, binary order among
// strings. MIN/MAX answer the ORIGINAL value (probed: MIN over
// ('abc','def','5') is the STRING '5', MAX is 'def'; over ('1','abc','5.5','9')
// MIN is '1' and MAX is 'abc' - all TEXT, so the ordering is the byte order).
function sqliteCompare(a, b) {
  const rank = (v) => (typeof v === 'number' ? 0 : 1);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 0) return a < b ? -1 : a > b ? 1 : 0;
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
// Compute aggregate attributes with one query per relation (no N+1 per row).
async function loadAggregates(db, ModelClass, rows, specs) {
  if (!rows || !rows.length || !specs || !specs.length) return;
  for (const spec of specs) {
    const { rel, Related, parentRef, relatedRef } = relationSpec(ModelClass, spec.name);
    const keys = [...new Set(rows.map((r) => r.get(parentRef)).filter((v) => v != null).map(String))];
    const buckets = new Map();
    if (keys.length) {
      const related = await applyRelationQuery(Related.query(db), rel).whereIn(relatedRef, keys).get();
      for (const row of related) {
        const key = String(row.get(relatedRef));
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(row.get(spec.column));
      }
    }
    for (const r of rows) {
      const list = buckets.get(String(r.get(parentRef))) || [];
      let value = null;
      if (list.length) {
        // SUM/AVG coerce with the SQLite numeric prefix, SKIP NULLs, and answer
        // NULL when every value is NULL (probed: SUM/AVG over an all-NULL set is
        // NULL, not 0). MIN/MAX answer the ORIGINAL value with the SQLite
        // storage-class order (numbers before text).
        if (spec.fn === 'sum' || spec.fn === 'avg') {
          let total = 0;
          let count = 0;
          for (const v of list) {
            if (v === null || v === undefined) continue;
            total += sqliteNumeric(v);
            count += 1;
          }
          value = count === 0 ? null : spec.fn === 'sum' ? total : total / count;
        } else {
          const values = list.filter((v) => v !== null && v !== undefined);
          if (values.length) {
            value = values[0];
            for (let i = 1; i < values.length; i++) {
              const v = values[i];
              if (spec.fn === 'min' ? sqliteCompare(v, value) < 0 : sqliteCompare(v, value) > 0) value = v;
            }
          }
        }
      }
      r.attributes[spec.alias] = value;
      // Eloquent reads the aggregate as a column of the row, so it is part of
      // the original (`Collection.php:141` syncs the aggregate attributes) -
      // the model stays clean.
      r.syncOriginalAttributes([spec.alias]);
    }
  }
}

export default { Model, applyCast, castDateSpec, formatCustomDate };
