// compiler/tests/queue.test.mjs — the queue producer + the cron consumer (M63).
//
// Laravel's `database` queue driver writes a row into `jobs` and a worker
// consumes it later (Illuminate/Queue/DatabaseQueue.php); the `sync` driver
// runs the job inline. A Worker has no long-lived queue process, so the edge
// writes `lw_jobs` and the CRON TRIGGER drains it — the job runs AFTER the
// response, which is the `database` behaviour, and the build refuses a push
// when the worker has no cron trigger (build.mjs).
//
// What this pins:
//   - `rt.queuePush(fqcn, args)` writes ONE row with the arguments as JSON;
//   - `rt.queueDrain(db, handlers)` builds the class with those arguments,
//     calls `handle()` with the constructor's properties reachable through
//     `this`, then DELETES the row (a row that stayed would run forever);
//   - a job that throws is retried up to three attempts by default, then
//     dropped (a job's $tries/$backoff overrides the policy; a row that never
//     succeeds must not block the queue);
//   - an unknown job class is dropped, not retried forever.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildRt } from '../runtime/rt-from-context.mjs';
import { phpJsonEncode } from '../../kernel/php-json.mjs';
import { DatabaseSync } from 'node:sqlite';
import { d1 } from '../../kernel/tests/_helpers.mjs';
import { phpJsonDecodeOrdered } from '../../kernel/php-json-ordered.mjs';

// A tiny D1 stub over an array of rows: the statements the queue issues.
function makeDb() {
  const rows = [];
  const failedRows = [];
  let nextId = 1;
  const db = {
    rows,
    failedRows,
    prepare(sql) {
      const stmt = {
        args: [],
        bind(...args) {
          stmt.args = args;
          return stmt;
        },
        async run() {
          if (/CREATE TABLE/i.test(sql)) return { meta: { changes: 0 } };
          if (/INSERT INTO "failed_jobs"/i.test(sql)) {
            const [uuid, connection, queue, payload, exception, failedAt] = stmt.args;
            failedRows.push({ uuid, connection, queue, payload, exception, failed_at: failedAt });
            return { meta: { changes: 1 } };
          }
          if (/INSERT INTO/i.test(sql)) {
            const [job, payload, availableAt, createdAt] = stmt.args;
            const id = nextId++;
            rows.push({ id, job, payload, attempts: 0, available_at: availableAt, created_at: createdAt });
            return { meta: { changes: 1, last_row_id: id } };
          }
          if (/DELETE FROM/i.test(sql)) {
            const [id, lease] = stmt.args;
            const at = rows.findIndex((r) => r.id === id && r.available_at === lease);
            if (at === -1) return { meta: { changes: 0 } };
            rows.splice(at, 1);
            return { meta: { changes: 1 } };
          }
          if (sql.includes('"attempts" = "attempts" + 1')) {
            const [lease, id, previous, attempts] = stmt.args;
            const row = rows.find((r) => r.id === id && r.available_at === previous && r.attempts === attempts);
            if (!row) return { meta: { changes: 0 } };
            row.available_at = lease;
            row.attempts += 1;
            return { meta: { changes: 1 } };
          }
          if (/UPDATE/i.test(sql)) {
            const [availableAt, id, lease] = stmt.args;
            const row = rows.find((r) => r.id === id && r.available_at === lease);
            if (!row) return { meta: { changes: 0 } };
            row.available_at = availableAt;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        },
        async first() {
          if (/SELECT 1 FROM/i.test(sql)) return { 1: 1 };
          return null;
        },
        async all() {
          if (!/SELECT/i.test(sql)) return { results: [] };
          const [availableAt, limit] = stmt.args;
          const due = rows.filter((r) => r.available_at <= availableAt).slice(0, limit);
          return { results: due.map((r) => ({ ...r })) };
        },
      };
      return stmt;
    },
  };
  return db;
}

// A D1 binding whose matching table-init statements fail a fixed number of
// times: the runtime caches the table-init promise per binding, so a rejected
// attempt must be evicted instead of poisoning every later push/drain.
function makeFlakyTableDb(pattern, failures) {
  const base = makeDb();
  let remaining = failures;
  return {
    ...base,
    prepare(sql) {
      const stmt = base.prepare(sql);
      if (remaining > 0 && pattern.test(sql)) {
        const fail = () => {
          remaining--;
          return Promise.reject(new Error('transient D1 error'));
        };
        return {
          bind(...args) {
            stmt.bind(...args);
            return this;
          },
          run: fail,
          first: fail,
          all: fail,
        };
      }
      return stmt;
    },
  };
}

test('a push writes one row and the drain runs the job, then deletes it', async () => {
  const db = makeDb();
  const rt = buildRt(null, { strict: false, runtime: true, db });
  const seen = [];
  const handlers = {
    'App\\Jobs\\SendWelcomeNote': {
      build: async (runtime, args) => {
        const instance = { note: args[0] };
        instance.handle = async function () {
          seen.push(this.note);
        };
        return instance;
      },
    },
  };
  const id = await rt.queuePush('App\\Jobs\\SendWelcomeNote', ['hello']);
  assert.equal(id, 1);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].job, 'App\\Jobs\\SendWelcomeNote');
  assert.equal(db.rows[0].payload, JSON.stringify(['hello']));

  const out = await rt.queueDrain(db, handlers);
  assert.deepEqual(out, { ran: 1, failed: 0 });
  assert.deepEqual(seen, ['hello'], 'handle() ran with the constructor argument');
  assert.equal(db.rows.length, 0, 'the row is deleted once it ran');
});

test('a failing job is retried and then dropped (it must not block the queue)', async () => {
  const db = makeDb();
  const rt = buildRt(null, { strict: false, runtime: true, db });
  let calls = 0;
  const handlers = {
    'App\\Jobs\\Broken': {
      build: async () => ({
        handle: async () => {
          calls++;
          throw new Error('boom');
        },
      }),
    },
  };
  await rt.queuePush('App\\Jobs\\Broken', []);
  // Three drains: the first two leave the row (attempts 1, 2), the third drops it.
  const first = await rt.queueDrain(db, handlers);
  assert.deepEqual(first, { ran: 0, failed: 1 });
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].attempts, 1);
  assert.ok(db.rows[0].available_at > 0, 'a retry is delayed by backoff');
  db.rows[0].available_at = 0;
  await rt.queueDrain(db, handlers);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].attempts, 2);
  assert.equal(db.failedRows.length, 0, 'not dead-lettered before the cap');
  db.rows[0].available_at = 0;
  const last = await rt.queueDrain(db, handlers);
  assert.deepEqual(last, { ran: 0, failed: 1 });
  assert.equal(db.rows.length, 0, 'the third failure drops the row');
  assert.equal(calls, 3);
  assert.equal(db.failedRows.length, 1, 'the terminal failure is written to failed_jobs');
  assert.equal(db.failedRows[0].payload, '[]');
  assert.match(db.failedRows[0].exception, /boom/);
  assert.equal(db.failedRows[0].connection, 'database');
  assert.equal(db.failedRows[0].queue, 'default');
});

test('a job $tries/$backoff override the default retry policy', async () => {
  const db = makeDb();
  let now = 1000;
  const rt = buildRt(null, { strict: false, runtime: true, db, http: { clock: () => now } });
  let calls = 0;
  const handlers = {
    'App\\Jobs\\Policy': {
      tries: 5,
      backoff: [10, 20, 30],
      build: async () => ({
        handle: async () => {
          calls++;
          throw new Error('still failing');
        },
      }),
    },
  };

  await rt.queuePush('App\\Jobs\\Policy', []);
  assert.equal(db.rows[0].available_at, 1000);
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 0, failed: 1 });
  assert.equal(db.rows[0].attempts, 1);
  assert.equal(db.rows[0].available_at, 1010, 'attempt 1 uses backoff 10');

  now = 1009;
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 0, failed: 0 }, 'not due before backoff');
  now = 1010;
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 0, failed: 1 });
  assert.equal(db.rows[0].attempts, 2);
  assert.equal(db.rows[0].available_at, 1030, 'attempt 2 uses backoff 20');

  now = 1030;
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 0, failed: 1 });
  assert.equal(db.rows[0].attempts, 3);
  assert.equal(db.rows[0].available_at, 1060, 'attempt 3 uses backoff 30');

  now = 1060;
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 0, failed: 1 });
  assert.equal(db.rows[0].attempts, 4);
  assert.equal(db.rows[0].available_at, 1090, 'past the list, the last backoff repeats');
  assert.equal(db.failedRows.length, 0, 'the default 3-attempt cap does not apply');

  now = 1090;
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 0, failed: 1 });
  assert.equal(calls, 5);
  assert.equal(db.rows.length, 0, 'the fifth failure dead-letters the job');
  assert.equal(db.failedRows.length, 1);
  assert.match(db.failedRows[0].exception, /still failing/);
});

test('a job $tries = 0 is unlimited', async () => {
  const db = makeDb();
  let now = 1000;
  const rt = buildRt(null, { strict: false, runtime: true, db, http: { clock: () => now } });
  let calls = 0;
  const handlers = {
    'App\\Jobs\\Unlimited': {
      tries: 0,
      backoff: 0,
      build: async () => ({
        handle: async () => {
          calls++;
          if (calls <= 4) throw new Error('retry');
        },
      }),
    },
  };

  await rt.queuePush('App\\Jobs\\Unlimited', []);
  for (let attempt = 1; attempt <= 4; attempt++) {
    assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 0, failed: 1 });
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].attempts, attempt);
    assert.equal(db.rows[0].available_at, 1000, 'zero backoff makes the retry immediately due');
    assert.equal(db.failedRows.length, 0);
  }
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 1, failed: 0 });
  assert.equal(calls, 5);
  assert.equal(db.rows.length, 0);
  assert.equal(db.failedRows.length, 0);
});

test('a job $backoff comma-separated string is parsed per attempt', async () => {
  const db = makeDb();
  let now = 1000;
  const rt = buildRt(null, { strict: false, runtime: true, db, http: { clock: () => now } });
  const handlers = {
    'App\\Jobs\\StringBackoff': {
      tries: 3,
      backoff: '4,9',
      build: async () => ({ handle: async () => { throw new Error('boom'); } }),
    },
  };

  await rt.queuePush('App\\Jobs\\StringBackoff', []);
  await rt.queueDrain(db, handlers);
  assert.equal(db.rows[0].available_at, 1004);
  now = 1004;
  await rt.queueDrain(db, handlers);
  assert.equal(db.rows[0].available_at, 1013);
  now = 1013;
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 0, failed: 1 });
  assert.equal(db.rows.length, 0);
  assert.equal(db.failedRows.length, 1);
});

test('a job already over the attempt cap is dropped without running', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = d1(sqlite);
    const rt = buildRt(null, { runtime: true, db });
    await rt.queuePush('OverCap', []);
    sqlite.prepare('UPDATE lw_jobs SET attempts = 3, available_at = 0').run();
    let calls = 0;
    const out = await rt.queueDrain(db, {
      OverCap: { build: async () => ({ handle: async () => { calls++; } }) },
    });
    assert.equal(calls, 0, 'the over-cap job must not execute');
    assert.equal(out.failed, 1);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM lw_jobs').get().total, 0);
    const failed = sqlite.prepare('SELECT * FROM failed_jobs').all();
    assert.equal(failed.length, 1);
    assert.equal(failed[0].payload, '[]');
    assert.match(failed[0].exception, /Max attempts exceeded/);
  } finally {
    sqlite.close();
  }
});

test('a lease charges the attempt before the handler finishes', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = d1(sqlite);
    const rt = buildRt(null, { runtime: true, db });
    await rt.queuePush('Slow', []);
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const handlers = {
      Slow: {
        build: async () => ({
          async handle() {
            started.resolve();
            await finish.promise;
          },
        }),
      },
    };
    const drain = rt.queueDrain(db, handlers);
    await started.promise;
    // Laravel's DatabaseQueue increments attempts when it pops the row. A
    // handler that runs longer than the lease must already have spent this
    // attempt, or a lease expiry would retry it without ever reaching the cap.
    assert.equal(sqlite.prepare('SELECT attempts FROM lw_jobs').get().attempts, 1);
    finish.resolve();
    await drain;
  } finally {
    sqlite.close();
  }
});

test('an unknown job class is dropped, not retried forever', async () => {
  const db = makeDb();
  const rt = buildRt(null, { strict: false, runtime: true, db });
  await rt.queuePush('App\\Jobs\\Gone', []);
  const out = await rt.queueDrain(db, {});
  assert.deepEqual(out, { ran: 0, failed: 1 });
  assert.equal(db.rows.length, 0);
  assert.equal(db.failedRows.length, 1);
  assert.match(db.failedRows[0].exception, /Job class not found/);
});

test('a push without a database binding fails loud', async () => {
  const rt = buildRt(null, { strict: false, runtime: true, db: null });
  await assert.rejects(() => rt.queuePush('App\\Jobs\\X', []), /no database binding/);
});

test('the drain runs a COMPILED job: rt.newClass resolves the ctor deps and handle() gets the runtime', async () => {
  // The compiled contract (compiler/src/classes.mjs): `classes[fqcn] =
  // { ctor(args, deps), deps, methods }` and every method is `(rt, ...args)`.
  // The worker's consumer builds through `rt.newClass()` and calls
  // `handle(rt)` — hand-rolling the ctor with an empty dep map and calling
  // `handle()` without the runtime made every job whose handle() touched
  // `$this` or an injected service throw, and the row was dropped after three
  // attempts (the work silently never happened).
  const db = makeDb();
  const logged = [];
  const seen = [];
  const classes = {
    'App\\Jobs\\SendWelcomeNote': {
      ctor: (args, deps) => ({ note: args[0], logger: deps.logger }),
      deps: [{ param: 'logger', kind: 'adapter', adapter: 'log', type: 'Psr\\Log\\LoggerInterface' }],
      methods: {
        handle: async function (rt, ...rest) {
          seen.push({ rt, note: this.note, logger: this.logger, rest });
          this.logger.info('job ran: ' + this.note);
        },
      },
    },
  };
  const rt = buildRt(null, {
    strict: false,
    runtime: true,
    db,
    classes,
    http: { log: (level, message) => logged.push([level, message]) },
  });
  const handlers = {
    'App\\Jobs\\SendWelcomeNote': {
      build: async (runtime, args) => runtime.newClass('App\\Jobs\\SendWelcomeNote', args),
    },
  };
  await rt.queuePush('App\\Jobs\\SendWelcomeNote', ['hello']);
  const out = await rt.queueDrain(db, handlers);
  assert.deepEqual(out, { ran: 1, failed: 0 });
  assert.equal(seen.length, 1, 'handle() ran');
  assert.equal(seen[0].rt, rt, 'the compiled method received the runtime');
  assert.equal(seen[0].note, 'hello', 'the constructor argument arrived');
  assert.equal(typeof seen[0].logger.info, 'function', 'the injected adapter was resolved');
  assert.deepEqual(logged, [['info', 'job ran: hello']], 'the injected log adapter is live');
  assert.equal(db.rows.length, 0, 'the row is deleted once it ran');
});

test('the payload keeps PHP key order for an argument array (a job re-encoding it must match PHP)', async () => {
  const db = makeDb();
  const rt = buildRt(null, { strict: false, runtime: true, db });
  // What a compiled `$this->dispatch(['a' => 1, 3 => 'x'])` hands the producer:
  // a PHP array whose string key comes BEFORE an integer-like one - the one
  // shape `JSON.stringify` reorders (`{"3":"x","a":1}` where PHP writes
  // `{"a":1,"3":"x"}`). Laravel's `DatabaseQueue` gives the job
  // `json_decode($payload, true)`, so the constructor must see PHP's order.
  const phpArray = phpJsonDecodeOrdered('{"a":1,"3":"x"}', { text: true });
  let received = null;
  const handlers = {
    'App\\Jobs\\Reorder': {
      build: async (runtime, args) => {
        const instance = { arg: args[0] };
        instance.handle = async function () {
          received = this.arg;
        };
        return instance;
      },
    },
  };

  await rt.queuePush('App\\Jobs\\Reorder', [phpArray]);
  assert.equal(db.rows[0].payload, '[{"a":1,"3":"x"}]', 'the stored payload is the PHP answer');
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 1, failed: 0 });
  assert.equal(phpJsonEncode(received), '{"a":1,"3":"x"}', 'the job got the argument in PHP order');
});

test('concurrent SQLite drains acquire only one lease for a queued job', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = d1(sqlite);
    const first = buildRt(null, { runtime: true, db });
    const second = buildRt(null, { runtime: true, db });
    await first.queuePush('Job', []);
    let calls = 0;
    const handlers = { Job: { build: async () => ({ handle: () => { calls++; } }) } };
    const results = await Promise.all([first.queueDrain(db, handlers), second.queueDrain(db, handlers)]);
    assert.equal(calls, 1);
    assert.equal(results.reduce((total, result) => total + result.ran, 0), 1);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM lw_jobs').get().total, 0);
  } finally {
    sqlite.close();
  }
});

test('a stale job completion cannot remove a newer lease', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = d1(sqlite);
    let now = 100;
    const opts = { runtime: true, db, http: { clock: () => now } };
    const first = buildRt(null, opts);
    const second = buildRt(null, opts);
    await first.queuePush('Job', []);
    const firstStarted = Promise.withResolvers();
    const firstFinish = Promise.withResolvers();
    const secondStarted = Promise.withResolvers();
    const secondFinish = Promise.withResolvers();
    const handler = (started, finish) => ({ Job: { build: async () => ({
      async handle() {
        started.resolve();
        await finish.promise;
      },
    }) } });
    const oldDrain = first.queueDrain(db, handler(firstStarted, firstFinish));
    await firstStarted.promise;
    now += 901;
    const newDrain = second.queueDrain(db, handler(secondStarted, secondFinish));
    await secondStarted.promise;
    firstFinish.resolve();
    await oldDrain;
    const leased = sqlite.prepare('SELECT available_at FROM lw_jobs').get();
    secondFinish.resolve();
    await newDrain;
    assert.ok(leased.available_at > now);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM lw_jobs').get().total, 0);
  } finally {
    sqlite.close();
  }
});

test('the first lw_jobs probe rejecting creates the table and caches the success', async () => {
  const base = makeDb();
  let probes = 0;
  let creates = 0;
  const db = {
    ...base,
    prepare(sql) {
      if (/SELECT 1 FROM "lw_jobs"/.test(sql)) {
        probes++;
        if (probes === 1) {
          return { first: () => Promise.reject(new Error('no such table: lw_jobs')) };
        }
      }
      if (/CREATE TABLE IF NOT EXISTS "lw_jobs"/.test(sql)) creates++;
      return base.prepare(sql);
    },
  };
  const rt = buildRt(null, { strict: false, runtime: true, db });
  await rt.queuePush('App\\Jobs\\First', []);
  await rt.queuePush('App\\Jobs\\First', []);
  assert.equal(probes, 1, 'the successful init promise is cached for the binding');
  assert.equal(creates, 1, 'the DDL runs once');
  assert.equal(db.rows.length, 2);
});

test('a transient lw_jobs table-init failure is retried by the next push', async () => {
  // The first table-init attempt rejects (probe and DDL both hit a transient
  // D1 error). A rejected cached promise must be evicted, or every later push
  // in this isolate stays broken even though D1 has recovered.
  const db = makeFlakyTableDb(/"lw_jobs"/, 2);
  const rt = buildRt(null, { strict: false, runtime: true, db });
  await assert.rejects(() => rt.queuePush('App\\Jobs\\Flaky', []), /transient D1 error/);
  assert.equal(db.rows.length, 0, 'the failed push wrote no row');
  const id = await rt.queuePush('App\\Jobs\\Flaky', []);
  assert.equal(id, 1);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].job, 'App\\Jobs\\Flaky');
});

test('a transient failed_jobs table-init failure is retried by the next drain', async () => {
  const db = makeFlakyTableDb(/CREATE TABLE IF NOT EXISTS "failed_jobs"/, 1);
  const rt = buildRt(null, { strict: false, runtime: true, db });
  const handlers = {
    'App\\Jobs\\Flaky': {
      build: async () => ({ handle: async () => {} }),
    },
  };
  await rt.queuePush('App\\Jobs\\Flaky', []);
  await assert.rejects(() => rt.queueDrain(db, handlers), /transient D1 error/);
  assert.equal(db.rows.length, 1, 'the failed drain did not touch the queued row');
  assert.deepEqual(await rt.queueDrain(db, handlers), { ran: 1, failed: 0 });
  assert.equal(db.rows.length, 0);
});
