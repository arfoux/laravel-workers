# Developing laravel-workers

For anyone working *on* the toolchain (or reading it closely) — and for an AI agent that has to
reason about this repo without guessing. If you only want to *use* it, the
[README](../README.md) and [docs/DEPLOY.md](DEPLOY.md) are the whole story.

## From checkout

```bash
git clone https://github.com/arfoux/laravel-workers && cd laravel-workers
npm run setup        # root + compiler deps
npm test             # kernel + compiler + parity harnesses
npm run test:corpus  # the M1 transpiler corpus (byte-identical expectations)
npm run test:sqlite  # real in-memory SQLite integration
npm run gate:ci      # full CI mirror: suite + corpus + docs gate + bench + syntax + pack-gate
npm run gate:fast    # the same checks, minus the one measured-slow test file
                     # (`schedule-utc.test.mjs`); a local option, not what CI runs:
                     # PR and push CI both use gate:affected (coverage: gate:affected:coverage),
                     # while scheduled/manual runs use gate:ci — no gate is removed, only narrowed
```

A checkout is not an app: `npx laravel-workers verify` runs the container checks and reports
`SKIP` unless the parent directory holds a Laravel app with a `vendor/`.

## What's inside

```
compiler/                 transpile Blade→PHP→JS (build time)
  src/transpiler.mjs       PHP-subset → dependency-free ESM (LW001–LW004)
  src/controller.mjs       controller methods → JS handlers
  src/policy.mjs           Gate/policy compiler (M39a)
  runtime/rt-from-context.mjs, rt*.mjs   the VM: concat, sprintf, DateTime, …
  tests/                   corpus + parity + smoke + controller + policy + source-syntax

kernel/                   Workers-native runtime (request time, 0 PHP)
  http.mjs                 the compiled HTTP pipeline (M15)
  router.mjs  db.mjs  model.mjs  sqlite.mjs
  session.mjs csrf.mjs auth.mjs ratelimit.mjs hash.mjs encrypter.mjs
  validator.mjs validation.mjs php-serialize.mjs php-json.mjs php-int.mjs php-math.mjs
  cache.mjs storage.mjs mail.mjs queue.mjs scheduler.mjs paginator.mjs
  tests/                   the suite across kernel + compiler + tools (see npm test)

tools/                    build-time PHP + JS helpers (boot the real app)
  schema-compile.php       migrations → in-memory SQLite → D1 DDL (driver-agnostic); pragma warnings on STDERR, LW_SCHEMA_PRAGMA_FAIL is test-only
  compile-view.php         phase worker: view batches, recursive `make()` closure
  model-dump.php  constants-dump.php  formrequest-dump.php  policy-dump.php
  metadata-phase.php       ONE boot: recursive models + policies + FormRequests
  event-dump.php  class-dump.php  schedule-dump.php  (legacy PHP; build uses the .mjs variants)
  routes-dump.mjs  config-dump.mjs  constants-dump.mjs  (pure JS re-implementations)
  route-meta.php  route-meta.mjs   booted router -> resolved middleware + route-binding metadata
  timezone-ids.php         re-run with --write after a PHP/zoneinfo upgrade
  build-cache.mjs          SHA-256 content key for the unchanged-input fast path
  deploy.mjs  lw-state.mjs  status.mjs  doctor.mjs  run.mjs   the guided deploy CLI + per-app state
  jsonc.mjs  cloud-account.mjs   JSONC span edits + Cloudflare account selection
  _root.php  init.mjs  vendor-lite.mjs  php-provision.mjs  php-runtime.mjs
  tests/                   deploy/doctor/jsonc/cloud-account suites (excluded from the tarball)
  verify-s0.php  pack-smoke.mjs  docs-check.mjs  bench.mjs  constructs.json

shadow/                   M24 proof machine: real Laravel app (PHP 8.3) vs the
                          compiled worker, byte-wise diff of status/headers/body

build.mjs                 phase-scoped workers — ONE Laravel boot per phase that
                          has work (schema → prerender → route/error views →
                          metadata → controller views) + the unchanged-input
                          build cache → readiness gate → dist/
```

## Architecture (30 s)

```
Laravel app (dev truth)
  └─ tools/*.php          S0   dump routes / compiled Blade / schema / config (PHP boots here ONLY)
  └─ tools/*.mjs          S1   transpile Blade→JS, routes→router, schema→schema.json + controllers
  └─ bundler              S2   kernel + generated → worker ESM
  └─ golden tests         S3   Laravel render vs compiled render byte-identical
  └─ --strict gate        S4   uncovered route → fail
  └─ prerender            S5   clean GET → static snapshot (0-invocation tier)
                               + the edge 404 page (the framework's own 404 render →
                               public/404.html, served by `assets.not_found_handling`)
  └─ wrangler deploy      S6   deploy → Workers + D1
```

PHP boots **only at S0** (build time). The edge (S1–S6) is pure JS.

## The checks behind the claims

- `npm run check:docs` — the gate: the coverage index, the construct audit ([COMPILED.md](../COMPILED.md)), the README counts, and the two generated port catalogs (`docs/D1-SCHEMA.md`, `docs/ENV-SECRETS.md`). **Hand-typed numbers are bugs** — every count in the README is generated from the code by `tools/docs-counts.mjs`, and a number the repo can compute outside the generated block fails the gate.
- `npm run bench` — the local micro-bench (a Node proxy for CPU: a fast regression detector).
- `npm run gate:cpu` — the platform's own numbers: deploys a probe worker running the real kernel hot paths, reads `cpuTime`/`outcome` back through `wrangler tail`, asserts a page-like load fits the Free budget **and** that a burn is caught, then deletes the worker. Outside `gate:ci` (it needs a logged-in wrangler).
- `kernel/tests/budget.test.mjs` — wall-clock p95 ≤ 5 ms per hot operation, ≤ 30 ms for the encrypter (no D1/KV in the loop).
- `tools/constructs.json` — every `Illuminate\Support\Facades\*` (Laravel 13) with a verdict.
- `tools/pack-gate.mjs` — what the published tarball actually carries: every runtime and CLI entry it needs, plus a check that no local link in any shipped Markdown file points at a file the tarball omits.

## Where the truth lives

| Question | File |
|---|---|
| what compiles, what refuses, per construct | [COMPILED.md](../COMPILED.md) |
| the app → edge map, D1 limits, the to-verify list | [MAP.md](../MAP.md) |
| every CLI flag, the guided deploy, the tiers, exit codes, the build pipeline | [DEPLOY.md](DEPLOY.md) |
| the file map + the 30-second architecture | this page — [What's inside](#whats-inside), [Architecture (30 s)](#architecture-30-s) |
| guard / route / middleware ports, the 55 route-port slugs (90 registry paths) in the example registry | [PACKAGE-PORTS.md](PACKAGE-PORTS.md) |
| vendor-lite provisioning and the measured boot costs | [PLAN-VENDOR.md](PLAN-VENDOR.md) |
| what the verdict badge means (the app-facing CI contract) | [CI.md](CI.md) |
| how this repo works: branch → PR → green → tag, and the parity rules | [PROCESS.md](PROCESS.md) |
| the readiness verdict, evidence first | [READINESS.md](READINESS.md) |
| the mark's geometry, palette and voice | [BRAND.md](BRAND.md) |
| what changed, when | [CHANGELOG.md](../CHANGELOG.md) |

## Who reads what

- **Evaluating it?** [README](../README.md) → [COMPILED.md](../COMPILED.md).
- **Adopting it?** [README](../README.md) → [DEPLOY.md](DEPLOY.md) → [PACKAGE-PORTS.md](PACKAGE-PORTS.md) when a route needs a port.
- **Working on it?** this page (file map, architecture, checks) + [PROCESS.md](PROCESS.md) (the operating contract: branch → PR → report → tag, the hard/soft rule table, the parity rules).
- **An AI agent?** [PROCESS.md §0](PROCESS.md), [MAP.md](../MAP.md), [COMPILED.md](../COMPILED.md) — and never hand-type a number this repo can compute.

## License

MIT — see [LICENSE](../LICENSE). Trademarks belong to their owners.
