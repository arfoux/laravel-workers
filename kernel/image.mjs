// kernel/image.mjs
//
// The image edge: store/read image BYTES, read their header, and refuse every
// pixel-editing operation loudly.
//
// WHAT THE EDGE CAN DO (and why it is byte-identical to Laravel):
//   Laravel never edits an image either. `Storage::put()` hands the bytes to
//   the filesystem driver unchanged (Illuminate/Filesystem/FilesystemAdapter
//   ::put()), and "image" metadata is PHP's getimagesize(), a HEADER read:
//   Illuminate/Http/File::dimensions() returns getimagesize(), and the `image`
//   validation rule is getimagesize() !== false
//   (Illuminate/Validation/Concerns/ValidatesAttributes::validateImage()).
//   So this module is two byte copies (through kernel/storage.mjs) plus a
//   header parse for PNG/JPEG/GIF/WebP/BMP/AVIF - no decoding, no pixels.
//
// WHAT THE EDGE CANNOT DO:
//   resize / crop / convert / watermark need GD or Imagick. Neither exists in
//   a Worker, and the app's vendor tree has no intervention/image (Laravel
//   itself ships no image manipulation). The dangerous failure mode is not an
//   exception, it is SILENCE: store the original, return success, and ship a
//   4000px photo where the app expected a 200px thumbnail. So these calls
//   throw, and the message names the two things that actually work:
//     1. Cloudflare Images at request time - env.IMAGES.input(stream)
//        .transform({ width, height, fit }).output(), or a
//        /cdn-cgi/image/<options>/<url> URL for a public object.
//     2. Resize before the upload, on the client / in the app that produced
//        the file, and store that result with storeImage().
//
// WHAT IT DELIBERATELY DOES NOT DO:
//   - No EXIF orientation handling (getimagesize() does not apply it either).
//   - No pixel/CRC validation: a truncated PNG with a readable IHDR is
//     accepted, exactly as getimagesize() would accept it.
//   - No format conversion of any kind; bytes in are bytes out.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// The HEIF/HEIC `ftyp` brands (ISO/IEC 23008-12 and the Apple/MPEG variants).
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);

const MIME = Object.freeze({
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  avif: 'image/avif',
});

// Raster operations Laravel apps usually ask intervention/image for. Each one
// needs a pixel engine; each one is refused with the same escape hatch.
const RASTER_OPS = Object.freeze({
  resize: 'change the pixel dimensions',
  crop: 'cut a rectangle out of the pixels',
  convert: 're-encode the pixels in another format',
  watermark: 'draw pixels over the image',
});

const u16be = (b, o) => (b[o] << 8) | b[o + 1];
const u16le = (b, o) => b[o] | (b[o + 1] << 8);
const u24le = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const u32be = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const i32le = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);

function ascii(b, o, n) {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(b[o + i]);
  return s;
}

function startsWith(b, sig, o = 0) {
  if (b.length < o + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (b[o + i] !== sig[i]) return false;
  return true;
}

function pngSize(b) {
  // PHP's getimagesize() accepts a PNG signature with at least 25 bytes and
  // reads width(4) at 16, height(4) at 20 and bit depth(1) at 24 (the IHDR
  // type is not revalidated).
  if (b.length < 25) return null;
  return { width: u32be(b, 16), height: u32be(b, 20), bits: b[24] };
}

function gifSize(b) {
  if (b.length < 11) return null;
  const packed = b[10];
  const out = { width: u16le(b, 6), height: u16le(b, 8), channels: 3 };
  // PHP only reports `bits` when the global color table flag is set.
  if (packed & 0x80) out.bits = (packed & 0x07) + 1;
  return out;
}

// Walk the JPEG marker segments until the first SOFn frame header. This is the
// same header walk getimagesize() performs; entropy-coded data (after SOS) is
// never touched.
function jpegSize(b) {
  let o = 2; // past SOI (FF D8)
  while (o + 3 < b.length) {
    if (b[o] !== 0xff) return null;
    let marker = b[o + 1];
    while (marker === 0xff && o + 2 < b.length) {
      o++;
      marker = b[o + 1];
    }
    // Standalone markers carry no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    if (marker === 0xd9) return null; // EOI before any frame header
    if (marker === 0xda) return null; // SOS before any frame header
    const len = u16be(b, o + 2);
    if (len < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      // payload: precision(1) height(2) width(2) components(1) ...
      if (o + 9 >= b.length) return null;
      return {
        height: u16be(b, o + 5),
        width: u16be(b, o + 7),
        bits: b[o + 4],
        channels: b[o + 9],
      };
    }
    o += 2 + len;
  }
  return null;
}

function webpSize(b) {
  if (b.length < 30) return null;
  const kind = ascii(b, 12, 4);
  if (kind === 'VP8X') {
    // The chunk header is at 12 ("VP8X"), its size at 16, and the payload at
    // 20: flags/reserved(4), canvas-width-1(3, LE), canvas-height-1(3, LE).
    // So the width starts at 24 and the height at 27 (an RFC 9649 chunk).
    return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1, bits: 8 };
  }
  if (kind === 'VP8 ') {
    // payload: frame tag(3) start code 9D 01 2A(3) width(2, LE, 14 bits) height(2, LE, 14 bits)
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff, bits: 8 };
  }
  if (kind === 'VP8L') {
    // payload: signature 0x2F(1) then 14-bit width-1 / 14-bit height-1, LE bits.
    if (b[20] !== 0x2f) return null;
    const bits = u32le(b, 21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, bits: 8 };
  }
  return null;
}

function bmpSize(b) {
  // PHP requires at least 30 bytes (file header + 16 DIB bytes). The DIB
  // header size is at 14: 12 is BITMAPCOREHEADER, >=16 is BITMAPINFOHEADER
  // family (0, 1 and 11 are rejected by getimagesize()).
  if (b.length < 30) return null;
  const dib = u32le(b, 14);
  if (dib !== 12 && dib < 16) return null;
  if (dib === 12) {
    return { width: u16le(b, 18), height: u16le(b, 20) };
  }
  // BITMAPINFOHEADER: width(4, LE, unsigned) at 18, height(4, LE, signed) at
  // 22. A negative height means a top-down bitmap; the dimension is its
  // magnitude. PHP reports `bits` only when bpp is non-zero.
  const width = u32le(b, 18);
  const height = Math.abs(i32le(b, 22));
  const bpp = u16le(b, 28);
  const out = { width, height };
  if (bpp !== 0) out.bits = bpp;
  return out;
}

function ftypBrands(b) {
  if (b.length < 12 || ascii(b, 4, 4) !== 'ftyp') return null;
  const size = u32be(b, 0);
  const end = size >= 12 ? Math.min(b.length, size) : b.length;
  const major = ascii(b, 8, 4);
  const brands = [major];
  // Bytes 12..15 are the minor version; the compatible brands start at 16.
  for (let o = 16; o + 4 <= end; o += 4) brands.push(ascii(b, o, 4));
  return { major, brands };
}

function avifSize(b) {
  // ISOBMFF: the ispe box holds width(4, BE) height(4, BE) after size+type+flags.
  const at = indexOfAscii(b, 'ispe', 12);
  if (at < 0 || at + 16 > b.length) return null;
  return { width: u32be(b, at + 8), height: u32be(b, at + 12) };
}

function avifPixi(b) {
  // getimagesize() reports the pixi box's channel count and per-channel bit
  // depth when present, otherwise PHP's AVIF defaults (8 bits, 3 channels).
  // All channels must share the first bit depth (probe: 10/8/8 is rejected).
  const at = indexOfAscii(b, 'pixi', 12);
  if (at < 0) return { bits: 8, channels: 3 };
  if (at + 9 >= b.length) return null;
  const channels = b[at + 8];
  if (channels < 1 || at + 9 + channels > b.length) return null;
  const bits = b[at + 9];
  if (bits <= 0) return null;
  for (let i = 1; i < channels; i++) {
    if (b[at + 9 + i] !== bits) return null;
  }
  return { bits, channels };
}

const IMAGETYPE = Object.freeze({
  gif: 1,
  jpeg: 2,
  png: 3,
  bmp: 6,
  webp: 18,
  avif: 19,
});

function indexOfAscii(b, needle, from) {
  const first = needle.charCodeAt(0);
  for (let i = from; i + needle.length <= b.length; i++) {
    if (b[i] !== first) continue;
    let hit = true;
    for (let j = 1; j < needle.length; j++) {
      if (b[i + j] !== needle.charCodeAt(j)) {
        hit = false;
        break;
      }
    }
    if (hit) return i;
  }
  return -1;
}

function parseImage(bytes) {
  let format = null;
  let size = null;

  if (startsWith(bytes, PNG_SIGNATURE)) {
    format = 'png';
    size = pngSize(bytes);
  } else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    format = 'jpeg';
    size = jpegSize(bytes);
  } else if (bytes.length >= 6 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')) {
    format = 'gif';
    size = gifSize(bytes);
  } else if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    format = 'webp';
    size = webpSize(bytes);
  } else if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    format = 'bmp';
    size = bmpSize(bytes);
  } else if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp') {
    const ftyp = ftypBrands(bytes);
    if (ftyp) {
      // The ISOBMFF family: AVIF and HEIC/HEIF share the container; any
      // compatible `avif`/`avis` brand wins (PHP getimagesize() probes this
      // across the whole ftyp brand list, not only the major brand).
      const hasAvif = ftyp.brands.some((brand) => brand === 'avif' || brand === 'avis');
      if (hasAvif) {
        format = 'avif';
        size = avifSize(bytes);
        if (size) {
          const pixi = avifPixi(bytes);
          if (!pixi) return null;
          size = { ...size, ...pixi };
        }
      } else if (HEIC_BRANDS.has(ftyp.major)) {
        format =
          ftyp.major === 'heic' || ftyp.major === 'heix' || ftyp.major === 'heim' || ftyp.major === 'heis'
            ? 'heic'
            : 'heif';
        // The canvas lives in the same ispe box; a file whose box is not there
        // still IS an image for the `image` rule, so the size stays unknown.
        size = avifSize(bytes) || { width: null, height: null };
      }
    }
  }

  if (format === null || size === null) return null;
  // A container image whose `ispe` box is absent is still an image (the
  // `image` rule only asks whether it IS one); its dimensions are unknown.
  if (format === 'heic' || format === 'heif') {
    return { format, mime: MIME[format], width: size.width, height: size.height, type: null };
  }
  if (!(size.width > 0) || !(size.height > 0)) return null;
  return {
    format,
    mime: MIME[format],
    width: size.width,
    height: size.height,
    type: IMAGETYPE[format],
    bits: size.bits,
    channels: size.channels,
  };
}

/**
 * Read an image header. Returns { format, mime, width, height } or null when
 * the bytes are not an image getimagesize() would recognise.
 *
 * Pure: reads the buffer, never copies or decodes it.
 */
export function imageInfo(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('imageInfo: bytes must be a Uint8Array');
  }
  const info = parseImage(bytes);
  if (!info) return null;
  return { format: info.format, mime: info.mime, width: info.width, height: info.height };
}

/**
 * PHP's getimagesize() array for the same bytes, or false when it would reject
 * them (Illuminate\Http\File::dimensions()). Keys are PHP's insertion order:
 * 0 width, 1 height, 2 IMAGETYPE_*, 3 `width="..." height="..."`, optional
 * `bits`/`channels`, and `mime`. HEIC/HEIF are readable by Laravel's `image`
 * rule but PHP 8.3 getimagesize() returns false for them, so dimensions() does
 * the same.
 */
export function imageDimensions(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('imageDimensions: bytes must be a Uint8Array');
  }
  const info = parseImage(bytes);
  if (!info || info.type === null) return false;
  const out = {};
  const order = [];
  const put = (key, value) => {
    out[key] = value;
    order.push(String(key));
  };
  put(0, info.width);
  put(1, info.height);
  put(2, info.type);
  put(3, 'width="' + info.width + '" height="' + info.height + '"');
  if (info.bits !== undefined) put('bits', info.bits);
  if (info.channels !== undefined) put('channels', info.channels);
  put('mime', info.mime);
  Object.defineProperty(out, '__lwOrder', { value: order, enumerable: false });
  return out;
}

function assertKey(key, fn) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError(fn + ': key must be a non-empty storage path string');
  }
  const segments = key.split('/');
  if (segments.includes('..')) {
    throw new Error(
      fn + ': the key "' + key + '" contains ".." and would escape the storage root ' +
        '(Flysystem rejects traversal instead of resolving it)'
    );
  }
}

function assertBytes(bytes, fn) {
  if (bytes instanceof Uint8Array) return bytes;
  throw new TypeError(
    fn + ': bytes must be a Uint8Array (a PHP string is a byte array; a JS string is not - ' +
      'read the file with storage.getBytes() or fs.readFile(), not as text)'
  );
}

/**
 * Store image bytes at `key`. The bytes are handed to the storage layer
 * unchanged, exactly like Illuminate\Filesystem\FilesystemAdapter::put().
 *
 * Returns the stored metadata: { key, format, mime, width, height, size }.
 * format/mime/width/height are null when the bytes are not a recognised
 * image - put() does not inspect content, and Laravel's `image` rule is where
 * getimagesize() gates the upload.
 */
export async function storeImage(storage, key, bytes) {
  if (!storage || typeof storage.put !== 'function') {
    throw new TypeError('storeImage: storage must be the handle from kernel/storage.mjs (put)');
  }
  assertKey(key, 'storeImage');
  const data = assertBytes(bytes, 'storeImage');
  const info = imageInfo(data);
  await storage.put(key, data);
  return {
    key,
    format: info === null ? null : info.format,
    mime: info === null ? null : info.mime,
    width: info === null ? null : info.width,
    height: info === null ? null : info.height,
    size: data.length,
  };
}

/**
 * Read image bytes at `key` plus their header metadata.
 *
 * Bytes come back untouched (the storage layer already owns the buffer), which
 * is the point: PHP hands the app a byte array, so re-encoding here would be a
 * silent corruption. A key that is not an image fails loud - the same bytes
 * would fail getimagesize(), i.e. Laravel's `image` rule.
 *
 * Returns { key, bytes, format, mime, width, height }.
 */
export async function readImage(storage, key) {
  if (!storage || typeof storage.getBytes !== 'function') {
    throw new TypeError('readImage: storage must be the handle from kernel/storage.mjs (getBytes)');
  }
  assertKey(key, 'readImage');
  const bytes = await storage.getBytes(key);
  if (bytes === null || bytes === undefined) {
    throw new Error('readImage: storage returned no bytes for "' + key + '"');
  }
  const data = assertBytes(bytes, 'readImage');
  const info = imageInfo(data);
  if (info === null) {
    throw new Error(
      'readImage: the file "' + key + '" is not an image - getimagesize() cannot read its header, ' +
        'so Laravel\'s `image` validation rule rejects it too; use storage.getBytes() for non-image files'
    );
  }
  return { key, bytes: data, format: info.format, mime: info.mime, width: info.width, height: info.height };
}

function refuseRasterOp(op) {
  throw new Error(
    'image ' + op + ': the edge cannot ' + RASTER_OPS[op] + ' - PHP\'s GD and Imagick extensions do ' +
      'not exist in a Cloudflare Worker, and the app\'s vendor tree has no intervention/image ' +
      '(Laravel ships no image manipulation of its own). Storing the original and reporting success ' +
      'would hand the app the wrong bytes. Do one of: (1) store the original with ' +
      'storeImage(storage, key, bytes) and produce the variant at request time with Cloudflare ' +
      'Images - env.IMAGES.input(stream).transform({ width, height, fit }).output(), or a ' +
      '/cdn-cgi/image/<options>/<url> URL for a public object; (2) ' + op + ' before the upload, on ' +
      'the client or in the service that produced the file, and store that result.'
  );
}

/** Refused: needs a pixel engine (see the module header). */
export function resizeImage() {
  refuseRasterOp('resize');
}

/** Refused: needs a pixel engine (see the module header). */
export function cropImage() {
  refuseRasterOp('crop');
}

/** Refused: needs a pixel engine (see the module header). */
export function convertImage() {
  refuseRasterOp('convert');
}

/** Refused: needs a pixel engine (see the module header). */
export function watermarkImage() {
  refuseRasterOp('watermark');
}
