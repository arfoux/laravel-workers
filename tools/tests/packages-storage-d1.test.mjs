// tools/tests/packages-storage-d1.test.mjs — D1 blob store row limits and
// failed-init eviction (kernel/storage.mjs).
//
// D1 caps a row at 2 MB. Binary objects are base64-encoded (+33%) behind the
// `lw-b64:` marker, so the raw cap must account for the encoded row size and
// for the key. A failed probe/DDL must not poison the WeakMap cache: the next
// request retries instead of throwing forever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStorage, MAX_BLOB_BYTES, BLOB_DDL } from '../../kernel/storage.mjs';
import { FakeD1 } from './_fake-d1.mjs';

test('storage d1: MAX_BLOB_BYTES leaves room for base64 expansion inside one D1 row', async () => {
  assert.equal(MAX_BLOB_BYTES, 1400000);
  const db = new FakeD1({ schema: BLOB_DDL });
  const storage = createStorage({ d1: db });
  const bytes = new Uint8Array(MAX_BLOB_BYTES);
  assert.equal(await storage.put('max.bin', bytes), true);

  const row = await db.prepare('SELECT size, body FROM lw_blobs WHERE key = ?').bind('max.bin').first();
  assert.equal(row.size, MAX_BLOB_BYTES);
  assert.match(row.body, /^lw-b64:/);
  assert.ok(
    row.body.length + 'max.bin'.length < 1950000,
    `encoded body ${row.body.length} must fit the 2 MB D1 row limit`
  );

  const back = await storage.get('max.bin');
  assert.ok(back.body instanceof Uint8Array);
  assert.equal(back.body.length, MAX_BLOB_BYTES);
  assert.equal(back.body[0], 0);
  assert.equal(back.body[MAX_BLOB_BYTES - 1], 0);
});

test('storage d1: an over-limit object is refused before any D1 write', async () => {
  const db = new FakeD1({ schema: BLOB_DDL });
  const storage = createStorage({ d1: db });
  await assert.rejects(
    () => storage.put('big.bin', new Uint8Array(1500000)),
    /at most 1400000 bytes/
  );
  assert.equal(db.tables.get('lw_blobs').length, 0);
});

test('storage d1: the encoded row budget counts the key as well as the body', async () => {
  const db = new FakeD1({ schema: BLOB_DDL });
  const storage = createStorage({ d1: db });
  const key = 'k'.repeat(100000);
  await assert.rejects(
    () => storage.put(key, new Uint8Array(MAX_BLOB_BYTES)),
    /over the D1 2 MB row limit/
  );
  assert.equal(db.tables.get('lw_blobs').length, 0);
});

test('storage d1: a failed blob-table init is evicted and retried next request', async () => {
  const inner = new FakeD1(); // cold D1: no lw_blobs yet
  let createRuns = 0;
  let failCreate = true;
  const d1 = {
    prepare(sql) {
      const stmt = inner.prepare(sql);
      if (String(sql) === BLOB_DDL) {
        return {
          run: async () => {
            createRuns += 1;
            if (failCreate) {
              failCreate = false;
              throw new Error('transient blob-table DDL failure');
            }
            return stmt.run();
          },
        };
      }
      return stmt;
    },
  };
  const storage = createStorage({ d1 });

  await assert.rejects(() => storage.put('k', 'v'), /transient blob-table DDL failure/);
  assert.equal(createRuns, 1);
  assert.equal(inner.tables.has('lw_blobs'), false);

  // The rejected init promise was evicted; the next call probes/creates again.
  assert.equal(await storage.put('k', 'v'), true);
  assert.equal(createRuns, 2);
  assert.equal((await storage.get('k')).body, 'v');
});
