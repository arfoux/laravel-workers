// kernel/storage.mjs — Storage (R2, D1 or memory), with temporary (HMAC-signed) URLs
//
// The edge has no local filesystem, so Laravel's local disk needs a store:
//   - R2   (`env.R2`)  — the real object store; the worker uses it when bound.
//   - D1   (`env.DB`)  — the blob store: one row per object in `lw_blobs`.
//                        No extra Cloudflare product, no card: the free plan
//                        covers it (100k row writes/day, 5M row reads/day).
//   - memory          — tests only; the worker never falls back to it (the
//                        runtime fails loud instead of losing writes).
import { timingSafeEqual } from './encrypter.mjs';
import { hmacSha256Hex as hmacHex } from './hmac.mjs';
import { base64ToBytes, bytesToBase64 } from './digest.mjs';
import { phpEncodeBytes, phpDecodeBytes, hasPhpByteMarkers, phpByteLength } from './str.mjs';

// The D1 blob store: one row per object.
export const BLOB_TABLE = 'lw_blobs';
export const BLOB_DDL =
  'CREATE TABLE IF NOT EXISTS "' + BLOB_TABLE + '" (' +
  '"key" TEXT PRIMARY KEY, "body" TEXT NOT NULL, "size" INTEGER NOT NULL DEFAULT 0, ' +
  '"created_at" TEXT NOT NULL)';
// D1 caps a row at 2 MB (2,000,000 bytes) across all columns. A binary object
// is base64-encoded (+33%) with a 7-byte marker, so a raw 1.5 MB binary became
// a >2 MB row and D1 rejected the write. 1.4 MB raw leaves headroom for the
// base64 expansion, the key, and the row metadata.
export const MAX_BLOB_BYTES = 1400000;
const D1_ROW_BUDGET_BYTES = 1950000;
// A binary object in the D1 blob store: the row is TEXT, so the bytes are
// base64-encoded with this marker (the R2 path stores the bytes as they are).
// The codec itself is digest.mjs's (the one base64 <-> bytes rule, #697).
const B64_MARKER = 'lw-b64:';

// The table check is cached per D1 binding (one probe per isolate, not per
// request): the probe succeeds when the table exists, otherwise it is created.
const blobTableReady = new WeakMap();

async function ensureBlobTable(d1) {
  let ready = blobTableReady.get(d1);
  if (!ready) {
    const attempt = (async () => {
      try {
        await d1.prepare('SELECT 1 FROM "' + BLOB_TABLE + '" LIMIT 1').first();
      } catch {
        await d1.prepare(BLOB_DDL).run();
      }
    })();
    ready = attempt;
    blobTableReady.set(d1, attempt);
    // A rejected probe/DDL must not poison the isolate forever: evict it so
    // the next request retries (same rule as ensurePortSchema).
    attempt.catch(() => {
      if (blobTableReady.get(d1) === attempt) blobTableReady.delete(d1);
    });
  }
  return ready;
}

function makeStorage({ r2, d1, secret: cfgSecret, mem } = {}) {
  const isR2 = r2 && typeof r2.put === 'function';
  const isD1 = !isR2 && d1 && typeof d1.prepare === 'function';
  // A binary body (an uploaded file): the bytes as they are.
  const toBytes = (body) => {
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return null;
  };
  const base = isR2 ? {
    kind: 'r2',
    prefix: '/r2/',
    // Laravel's FilesystemAdapter::put() returns a bool, not the path.
    async put(key, body) {
      const out = typeof body === 'string' && hasPhpByteMarkers(body) ? phpEncodeBytes(body) : body;
      await r2.put(key, out);
      return true;
    },
    async get(key) { const obj = await r2.get(key); if (!obj) return null; return obj; },
    async delete(key) {
      // Laravel's delete() answers false when the file was missing; R2's delete
      // is silent, so the existence is checked first (when the binding can).
      if (typeof r2.head === 'function') {
        const head = await r2.head(key);
        if (!head) return false;
      }
      await r2.delete(key);
      return true;
    },
    url(key) { return '/r2/' + key; },
  } : isD1 ? {
    kind: 'd1',
    prefix: '/storage/',
    async put(key, body) {
      await ensureBlobTable(d1);
      let bytes = toBytes(body);
      const bodyStr = body === null || body === undefined ? '' : String(body);
      if (!bytes && hasPhpByteMarkers(bodyStr)) bytes = phpEncodeBytes(bodyStr);
      // A binary object: the row is TEXT, so the bytes are base64-encoded (the
      // marker tells the reader to decode them).
      const text = bytes
        ? B64_MARKER + bytesToBase64(bytes)
        : bodyStr;
      const size = bytes ? bytes.length : phpByteLength(text);
      if (size > MAX_BLOB_BYTES) {
        throw new Error(
          'storage put: the object is ' + size + ' bytes - the D1 blob store holds at most ' +
            MAX_BLOB_BYTES + ' bytes per object (bind an R2 bucket for bigger files)'
        );
      }
      const rowBytes = phpByteLength(String(key)) + phpByteLength(text);
      if (rowBytes > D1_ROW_BUDGET_BYTES) {
        throw new Error(
          'storage put: the encoded row is ' + rowBytes + ' bytes - over the D1 2 MB row limit; ' +
            'use a shorter key or bind an R2 bucket'
        );
      }
      await d1
        .prepare('INSERT OR REPLACE INTO "' + BLOB_TABLE + '" ("key","body","size","created_at") VALUES (?,?,?,?)')
        .bind(key, text, size, new Date().toISOString())
        .run();
      return true;
    },
    async get(key) {
      await ensureBlobTable(d1);
      const row = await d1.prepare('SELECT "body" FROM "' + BLOB_TABLE + '" WHERE "key" = ?').bind(key).first();
      if (row === null || row === undefined) return null;
      const text = String(row.body);
      if (text.startsWith(B64_MARKER)) {
        return { body: base64ToBytes(text.slice(B64_MARKER.length)) };
      }
      return { body: text };
    },
    async delete(key) {
      await ensureBlobTable(d1);
      const info = await d1.prepare('DELETE FROM "' + BLOB_TABLE + '" WHERE "key" = ?').bind(key).run();
      const changes = Number(info && info.meta && info.meta.changes);
      // Laravel answers false when the file was missing.
      return Number.isFinite(changes) ? changes > 0 : true;
    },
    url(key) { return '/storage/' + key; },
  } : {
    kind: 'memory',
    prefix: '/r2/',
    _mem: mem,
    async put(key, body) { mem.set(key, body); return true; },
    async get(key) { const v = mem.get(key); return v !== undefined ? { body: v } : null; },
    async delete(key) { return mem.delete(key); },
    url(key) { return '/r2/' + key; },
  };

  // Laravel's Storage::get() returns the file *contents* (a string), not the
  // object handle — the compiled facade needs the text. A missing file is not
  // null: Laravel's FilesystemAdapter::get() throws UnableToReadFile (the
  // default `throwsExceptions`), so the compiled side fails loud too.
  // A binary object (the D1 blob store keeps the bytes base64-encoded) is
  // decoded back to its bytes and read as UTF-8 text.
  //
  // A PHP string is a BYTE ARRAY, so `Storage::get()` on a binary file hands
  // the app the exact bytes (FilesystemAdapter::get(), :200-215: the stream's
  // contents, no decoding). A JS string cannot hold invalid UTF-8 raw, so
  // `getText()` decodes through kernel/php-text's byte-string representation
  // (valid UTF-8 unchanged; invalid bytes as U+DC80..U+DCFF markers) just
  // like a PHP byte string, keeping strlen()/substr()/json_encode() exact.
  // The BYTES of a stored object, whatever driver answered:
  //   - R2    -> R2ObjectBody: `arrayBuffer()` (its `body` is a ReadableStream,
  //              and its `text()` decodes UTF-8 with U+FFFD replacement - the
  //              exact corruption A58 removed, so it is never called);
  //   - D1    -> `{ body: string | Uint8Array }` (the blob row);
  //   - memory-> `{ body: <the value> }`.
  // A ReadableStream is drained through `Response` (the Workers runtime has
  // both); `String(stream)` would answer "[object ReadableStream]".
  async function readBytes(obj) {
    if (typeof obj.arrayBuffer === 'function') {
      return new Uint8Array(await obj.arrayBuffer());
    }
    const body = obj.body;
    if (typeof body === 'string') return phpEncodeBytes(body);
    if (body instanceof Uint8Array) return body;
    if (body && typeof body.getReader === 'function') {
      return new Uint8Array(await new Response(body).arrayBuffer());
    }
    if (body !== undefined && body !== null) return phpEncodeBytes(String(body));
    return null;
  }
  async function getText(key) {
    const obj = await base.get(key);
    if (obj === null || obj === undefined) {
      throw new Error('storage get: the file "' + key + '" does not exist');
    }
    // A text body is already a string: no decode, no loss.
    if (typeof obj.body === 'string') return obj.body;
    const bytes = await readBytes(obj);
    if (bytes === null) return null;
    // Decode UTF-8 validly; invalid bytes become U+DC80..DCFF byte markers so
    // PHP strlen/substr and json_encode see the exact stored bytes.
    return phpDecodeBytes(bytes);
  }

  // The bytes of an object (a binary file); the compiled facade uses it for
  // the uploaded files.
  async function getBytes(key) {
    const obj = await base.get(key);
    if (obj === null || obj === undefined) {
      throw new Error('storage get: the file "' + key + '" does not exist');
    }
    return readBytes(obj);
  }

  // Laravel's Storage::exists() — a boolean, not a handle.
  async function exists(key) {
    const obj = await base.get(key);
    return obj !== null && obj !== undefined;
  }

  async function temporaryUrl(key, ttlMs, opts = {}) {
    const secret = (opts && opts.secret) !== undefined ? opts.secret : cfgSecret;
    if (!secret) throw new Error('storage temporaryUrl requires a secret');
    const ms = ttlMs !== undefined ? ttlMs : 0;
    const expires = Date.now() + ms;
    const sig = await hmacHex(secret, key + ':' + expires);
    return base.prefix + key + '?expires=' + expires + '&sig=' + sig;
  }

  async function verifyTemporaryUrl(url, secretArg) {
    const secret = secretArg !== undefined ? secretArg : cfgSecret;
    if (!secret) throw new Error('storage verifyTemporaryUrl requires a secret');
    let u;
    try { u = new URL(url, 'http://local'); } catch { return false; }
    const path = u.pathname;
    const prefix = base.prefix;
    if (!path.startsWith(prefix)) return false;
    const key = decodeURIComponent(path.slice(prefix.length));
    const expires = Number(u.searchParams.get('expires'));
    const sig = u.searchParams.get('sig');
    if (!expires || !sig) return false;
    if (Date.now() > expires) return false;
    const expected = await hmacHex(secret, key + ':' + expires);
    // Constant-time, like every other secret comparison in the kernel
    // (auth/csrf/encrypter all go through timingSafeEqual).
    return timingSafeEqual(expected, sig);
  }

  return Object.assign({}, base, { temporaryUrl, verifyTemporaryUrl, getText, getBytes, exists });
}

export function createStorage({ r2, d1, secret } = {}) {
  const mem = new Map();
  return makeStorage({ r2, d1, secret, mem });
}
export default { createStorage };
