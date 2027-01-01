// kernel/tests/worker-entry.test.mjs — the Worker entry's Cloudflare contract.
//
// The deployed entry is `dist/src/worker.mjs` (build.mjs copies `src/worker.mjs`
// verbatim). The Workers runtime calls its handlers as
//
//   fetch(request, env, ctx)        -> the REQUEST is the first argument
//   scheduled(controller, env, ctx) -> the CONTROLLER is the first argument
//
// (https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/:
// `controller.cron`, `controller.type`, `controller.scheduledTime`).
//
// The `scheduled` handler once declared `(env, ctx)`, so at a real Cron Trigger
// the CONTROLLER was bound to `env`: `env.DB` and `env.QUEUE` were undefined, the
// queue drain answered `{ran: 0, failed: 0}` without touching D1, and the
// schedule push fell to the dead in-memory queue. The shadow harness and the
// suite never called `scheduled()`, so nothing caught it. This test calls the
// built entry with the runtime's real argument order and asserts the handler
// reads the REAL environment.
//
// Needs a built app (the same fixture the oracle tests use):
//
//   LW_LARAVEL_APP=/path/to/app   (with `dist/src/worker.mjs`)
//
// Without one it SKIPS with a reason — it is not green by omission.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { envString } from '../../tools/env-file.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The default build carries no APP_KEY: the Worker reads it from `env.APP_KEY`
// (a Worker secret). A test that calls the built entry must supply the same
// binding a deployment would, or the handler (correctly) refuses the request.
// The value is the fixture's own build key, read from the app's `.env`; the
// format check in `runtimeConfig()` is part of the contract under test.
function appKeyFor(root) {
  return envString(root, 'APP_KEY', '', {});
}

function builtAppRoot() {
  const candidates = [];
  if (process.env.LW_LARAVEL_APP) candidates.push(process.env.LW_LARAVEL_APP);
  for (const dir of ['parity-app', 'e2e-app']) candidates.push(path.join(repoRoot, dir));
  for (const root of candidates) {
    if (root && existsSync(path.join(root, 'dist', 'src', 'worker.mjs'))) return root;
  }
  return null;
}

const appRoot = builtAppRoot();

test(
  'worker entry: `scheduled(controller, env, ctx)` uses the real env (Cron Triggers)',
  { skip: appRoot ? false : 'no built app (set LW_LARAVEL_APP to an app with dist/src/worker.mjs)' },
  async () => {
    const worker = (await import(pathToFileURL(path.join(appRoot, 'dist', 'src', 'worker.mjs')).href)).default;

    // The runtime's contract has three parameters: controller, env, ctx.
    assert.ok(
      worker.scheduled.length >= 3,
      'scheduled(controller, env, ctx) must declare the controller first, not `(env, ctx)`'
    );

    // An instrumented environment: every property the handler reads is recorded,
    // and a D1 stub answers every statement it is asked to run.
    const reads = [];
    const d1 = {
      prepare() {
        const done = { all: async () => ({ results: [] }), run: async () => ({}), first: async () => null };
        // The kernel reaches `db.prepare(sql).run()` without binding first
        // (`ensureQueueTable`), so the statement itself has to answer: the
        // returned object binds to ITSELF, not to a fresh one.
        return { ...done, bind: () => ({ ...done }) };
      },
      exec: async () => ({}),
      batch: async () => [],
    };
    const env = new Proxy(
      {
        DB: d1,
        QUEUE: { send: async () => ({}) },
        LW_CRON_SECRET: 'sekret',
        ASSETS: { fetch: async () => new Response('') },
        APP_KEY: appKeyFor(appRoot),
      },
      {
        get(target, prop) {
          reads.push(String(prop));
          return target[prop];
        },
      }
    );

    // Exactly what the runtime passes: the CONTROLLER first.
    const controller = { cron: '* * * * *', type: 'scheduled', scheduledTime: Date.now() };
    const ctx = { waitUntil() {} };

    const out = await worker.scheduled(controller, env, ctx);

    assert.ok(reads.includes('DB'), 'the handler must read env.DB (the D1 binding); reads were: ' + JSON.stringify(reads));
    assert.equal(out.ok, true);
    assert.ok(out.jobs && typeof out.jobs.ran === 'number', 'scheduled() must return the drain result');

    // The schedule push consults the queue binding ONLY when an event is due; a
    // fixture with no due event returns before `makeQueue`, so the QUEUE read is
    // asserted only when the app actually ships a schedule.
    const schedPath = path.join(appRoot, 'dist', 'src', 'schedule.generated.mjs');
    if (existsSync(schedPath)) {
      const { events } = await import(pathToFileURL(schedPath).href);
      if (Array.isArray(events) && events.length > 0) {
        assert.ok(
          reads.includes('QUEUE'),
          'a due schedule event must read env.QUEUE; reads were: ' + JSON.stringify(reads)
        );
      }
    }
  }
);

// The Cron Trigger's drain is `src/worker.mjs drainQueue() -> rt.queueDrain()`.
// The entry test above used to assert `prepared > 0` only INSIDE an
// `if (hasJobs)` over the built fixture's classes, so an app without a
// compiled job made the claim vacuous. Drive that consumer directly with an
// unconditional compiled-job fixture instead: the SELECT, the handle() call
// and the DELETE are all asserted without depending on the built app.
test('queue drain: selects due lw_jobs, runs the job and deletes the row', async () => {
  const { buildRt } = await import(
    pathToFileURL(path.join(repoRoot, 'compiler', 'runtime', 'rt-from-context.mjs')).href
  );
  const statements = [];
  const row = { id: 41, job: 'App\\Jobs\\ProbeJob', payload: '["probe"]', attempts: 0, available_at: 0 };
  const d1 = {
    prepare(sql) {
      const stmt = {
        params: [],
        bind(...params) {
          this.params = params;
          return this;
        },
        async all() {
          statements.push({ sql, params: this.params });
          return /^SELECT "id", "job", "payload", "attempts", "available_at" FROM "lw_jobs"/.test(sql)
            ? { results: [row] }
            : { results: [] };
        },
        async run() {
          statements.push({ sql, params: this.params });
          return { meta: { changes: 1 } };
        },
        async first() {
          statements.push({ sql, params: this.params });
          return null; // lw_jobs already exists — no CREATE TABLE expected
        },
      };
      return stmt;
    },
  };
  const handled = [];
  const handlers = {
    [row.job]: {
      build: async (rt, args) => {
        handled.push(args);
        return {
          handle: async (runtime) => {
            assert.equal(runtime, rt, 'the compiled handle() must receive the runtime');
          },
        };
      },
    },
  };
  const rt = buildRt(null, { runtime: true, db: d1 });
  const out = await rt.queueDrain(d1, handlers, 3);

  assert.deepEqual(out, { ran: 1, failed: 0 }, 'a due row with a handler must run exactly once');
  assert.deepEqual(handled, [['probe']], 'the PHP payload must reach the compiled job as its arguments');
  const select = statements.find(
    (s) => s.sql === 'SELECT "id", "job", "payload", "attempts", "available_at" FROM "lw_jobs" WHERE "available_at" <= ? ORDER BY "id" LIMIT ?'
  );
  assert.ok(select, 'the drain must SELECT due jobs from lw_jobs; statements: ' + JSON.stringify(statements));
  assert.equal(Number.isInteger(select.params[0]), true, 'the due-time bind must be whole seconds');
  assert.deepEqual(select.params.slice(1), [3], 'the limit bind must be the drain limit');
  const deletes = statements.filter((s) => s.sql === 'DELETE FROM "lw_jobs" WHERE "id" = ? AND "available_at" = ?');
  const claim = statements.find((s) => s.sql.startsWith('UPDATE "lw_jobs" SET "available_at"'));
  assert.deepEqual(claim.params.slice(1), [row.id, row.available_at, row.attempts]);
  assert.deepEqual(deletes.map((s) => s.params), [[row.id, claim.params[0]]]);
});

// The drain limit is configurable through the Worker env binding
// `LW_QUEUE_BATCH`: the parser keeps the conservative default of 10 for
// unset/invalid values and clamps integer strings to 1..1000, applied once per
// drain/cron tick. `src/worker.mjs` imports build-time generated modules that
// only exist in `dist/`, so a loader stub answers just those specifiers when
// the importing parent is this repo's `src/worker.mjs` (the built-app tests
// keep loading their real generated files).
test('worker entry: `LW_QUEUE_BATCH` parses with default 10 and clamps 1..1000', async () => {
  const stubSource = [
    'export const routeTable = [];',
    'export const handlers = {};',
    'export const builtAt = null;',
    'export function guardPorts() { return null; }',
    'export const events = [];',
    'export const models = {};',
    'export const classes = {};',
    "export function renderErrorView() { return ''; }",
    'export function buildRt() { return {}; }',
    'export default {};',
  ].join('\n');
  const stubUrl = 'data:text/javascript,' + encodeURIComponent(stubSource);
  const srcWorkerUrl = pathToFileURL(path.join(repoRoot, 'src', 'worker.mjs')).href;
  const loaderUrl =
    'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL === ${JSON.stringify(srcWorkerUrl)} &&
      (specifier.endsWith('.generated.mjs') ||
       specifier.endsWith('/error-renderer.mjs') ||
       specifier.endsWith('/rt-from-context.mjs'))) {
    return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`);
  register(loaderUrl);
  const workerModule = await import(srcWorkerUrl);
  const { queueBatchLimit } = workerModule;

  // Workerd module format only permits function/ExportedHandler named exports;
  // a constant exported here prevents the worker from starting at all.
  for (const [name, value] of Object.entries(workerModule)) {
    if (name === 'default') continue;
    assert.equal(typeof value, 'function', `named export ${name} must be callable for the Workers runtime`);
  }
  assert.equal(queueBatchLimit(undefined), 10, 'unset LW_QUEUE_BATCH must keep the conservative 10-job cap');

  // Unset / invalid -> conservative default.
  for (const raw of [undefined, null, '', '   ', 'abc', '10abc', '1.5', '1e3', NaN]) {
    assert.equal(queueBatchLimit(raw), 10, `invalid LW_QUEUE_BATCH (${String(raw)}) must fall back to 10`);
  }
  assert.equal(queueBatchLimit(25), 10, 'the binding is a string; non-string input falls back to 10');

  // Valid integer strings pass through; out-of-range values clamp.
  assert.equal(queueBatchLimit('1'), 1);
  assert.equal(queueBatchLimit('25'), 25);
  assert.equal(queueBatchLimit(' 25 '), 25);
  assert.equal(queueBatchLimit('+25'), 25);
  assert.equal(queueBatchLimit('1000'), 1000);
  assert.equal(queueBatchLimit('0'), 1);
  assert.equal(queueBatchLimit('-5'), 1);
  assert.equal(queueBatchLimit('1001'), 1000);
  assert.equal(queueBatchLimit('999999999999'), 1000);
});

test(
  'worker entry: `POST /__lw/cron` is the trigger\'s equal — it drains the queue',
  { skip: appRoot ? false : 'no built app (set LW_LARAVEL_APP to an app with dist/src/worker.mjs)' },
  async () => {
    const worker = (await import(pathToFileURL(path.join(appRoot, 'dist', 'src', 'worker.mjs')).href)).default;

    // The fixture's compiled job class: the drain resolves the row's FQCN
    // through this map, so an app with one is the interesting case.
    const classesPath = path.join(appRoot, 'dist', 'src', 'classes.generated.mjs');
    let jobFqcn = null;
    if (existsSync(classesPath)) {
      const { classes } = await import(pathToFileURL(classesPath).href);
      jobFqcn =
        Object.keys(classes || {}).find(
          (k) => classes[k] && classes[k].methods && typeof classes[k].methods.handle === 'function'
        ) || null;
    }
    const seeded = jobFqcn ? [{ id: 7, job: jobFqcn, payload: '["on-cron-face"]', attempts: 0, available_at: 0 }] : [];
    const statements = [];

    // A D1 stub whose `lw_jobs` SELECT answers the seeded row, so the drain has
    // something real to consume.
    const d1 = {
      prepare: (sql) => {
        const isQueueSelect = /^SELECT "id", "job", "payload", "attempts", "available_at" FROM "lw_jobs"/.test(sql);
        const done = {
          all: async () => (isQueueSelect ? { results: seeded } : { results: [] }),
          run: async () => {
            statements.push(sql);
            return { meta: { changes: 1 } };
          },
          first: async () => null,
        };
        return { ...done, bind: () => ({ ...done }) };
      },
      exec: async () => ({}),
      batch: async () => [],
    };
    const env = {
      DB: d1,
      QUEUE: { send: async () => ({}) },
      LW_CRON_SECRET: 'sekret',
      APP_KEY: appKeyFor(appRoot),
    };
    const ctx = { waitUntil() {} };

    // Without the secret the face is indistinguishable from a missing route.
    const closed = await worker.fetch(
      new Request('https://edge.test/__lw/cron', { method: 'POST' }),
      env,
      ctx
    );
    assert.equal(closed.status, 404, 'the cron face must stay closed without LW_CRON_SECRET');

    // With the secret the face fires the schedule AND drains the queue - a hand
    // fired cron that left the `lw_jobs` rows behind would be the same silent
    // gap the trigger's own drain exists to close (`scheduled`).
    const out = await worker.fetch(
      new Request('https://edge.test/__lw/cron', {
        method: 'POST',
        headers: { 'x-lw-cron': 'sekret' },
      }),
      env,
      ctx
    );
    assert.equal(out.status, 200);
    const body = await out.json();
    assert.equal(body.ok, true);
    assert.ok(
      body.jobs && typeof body.jobs.ran === 'number' && typeof body.jobs.failed === 'number',
      'POST /__lw/cron must return the drain result (the trigger returns the same shape)'
    );

    // The seeded row is CONSUMED (ran or failed - never left behind): the old
    // face never reached the drain at all, so the row sat in `lw_jobs` until a
    // real Cron Trigger fired.
    if (seeded.length) {
      assert.equal(body.jobs.ran + body.jobs.failed, 1, 'the cron face must consume the queued row');
      assert.ok(
        statements.some((s) => /^DELETE FROM "lw_jobs" WHERE "id" = \? AND "available_at" = \?$/.test(s)),
        'a consumed row must leave `lw_jobs`'
      );
    }
  }
);

// The schedule push and the app's `QUEUE` producer binding. A due event is
// delivered by `env.QUEUE.push()` - the app runtime that consumes it lives
// outside this Worker - and the kernel's fallback without a binding is an
// IN-MEMORY queue that is discarded when the invocation ends. The payload then
// vanishes, and the old answer (`queued: ["posts:prune"]`) claimed delivery
// that never happened: the silent no-op the build's queue gate exists to
// prevent. The due event is injected through the built artifact's own
// `schedule.generated.mjs` (the file the worker imports), which is restored
// afterwards, and the handler runs in a CHILD process: the parent already
// imported the worker, so its module graph (and that file) is cached here.
test(
  'worker entry: a due event with no QUEUE binding is reported as dropped, not queued',
  { skip: appRoot ? false : 'no built app (set LW_LARAVEL_APP to an app with dist/src/worker.mjs)' },
  () => {
    const schedPath = path.join(appRoot, 'dist', 'src', 'schedule.generated.mjs');
    const original = existsSync(schedPath) ? readFileSync(schedPath, 'utf8') : null;
    const workerUrl = pathToFileURL(path.join(appRoot, 'dist', 'src', 'worker.mjs')).href;
    const probe = `
      const worker = (await import(${JSON.stringify(workerUrl)})).default;
      const d1 = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), run: async () => ({}), first: async () => null }), all: async () => ({ results: [] }), run: async () => ({}), first: async () => null }), exec: async () => ({}), batch: async () => [] };
      const controller = { cron: '* * * * *', type: 'scheduled', scheduledTime: Date.UTC(2026, 10, 2, 3, 0, 0) };
      const warns = [];
      const real = console.warn;
      console.warn = (...a) => { warns.push(a.join(' ')); };
      const noBind = await worker.scheduled(controller, { DB: d1, APP_KEY: ${JSON.stringify(appKeyFor(appRoot))} }, { waitUntil() {} });
      const sent = [];
      const bind = await worker.scheduled(controller, { DB: d1, APP_KEY: ${JSON.stringify(appKeyFor(appRoot))}, QUEUE: { send: async (b) => { sent.push(b); } } }, { waitUntil() {} });
      console.warn = real;
      console.log(JSON.stringify({ noBind, bind, sent: sent.map((b) => b && b.payload && b.payload.name), warned: warns.length }));
    `;
    try {
      writeFileSync(
        schedPath,
        '// generated by build.mjs — do not edit\n' +
          'export const events = [{"name":"probe:due","expression":"* * * * *","command":"probe:due","timezone":"UTC","cron_triggerable":true}];\n' +
          'export default { events };\n'
      );
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' });
      const r = JSON.parse(out.trim().split('\n').pop());
      assert.deepEqual(r.noBind.due, ['probe:due'], 'the injected event must be due at the pinned instant');
      assert.deepEqual(r.noBind.queued, [], 'nothing is delivered without the QUEUE binding');
      assert.deepEqual(r.noBind.dropped, ['probe:due'], 'the dropped event must be named on the answer');
      assert.equal(r.warned, 1, 'the drop must reach the log (wrangler tail)');
      assert.deepEqual(r.bind.queued, ['probe:due'], 'with the binding the event is delivered');
      assert.deepEqual(r.bind.dropped, []);
      assert.deepEqual(r.sent, ['probe:due'], 'the QUEUE producer receives the event payload');
    } finally {
      if (original !== null) writeFileSync(schedPath, original);
    }
  }
);
