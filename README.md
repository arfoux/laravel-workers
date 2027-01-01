# laravel-workers

> ⛅️ **Deploy a Laravel app to Cloudflare Workers.**
> PHP runs at build time — never at request time.

[![ci](https://github.com/arfoux/laravel-workers/actions/workflows/ci.yml/badge.svg)](https://github.com/arfoux/laravel-workers/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/laravel-workers.svg)](https://www.npmjs.com/package/laravel-workers) [![npm downloads](https://img.shields.io/npm/dt/laravel-workers.svg)](https://www.npmjs.com/package/laravel-workers) [![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![verdict: runs on the edge](https://img.shields.io/badge/verdict-RUNS%20ON%20THE%20EDGE-1FA37C)](docs/CI.md)

![laravel-workers — compile Laravel to Cloudflare Workers](https://github.com/arfoux/laravel-workers/raw/main/docs/banner.png?raw=1)

**[Live demo](https://lw-showcase.nietzsc.de/)** · **[npm](https://www.npmjs.com/package/laravel-workers)** · current release `0.5.2` (`package.json`, tag `v0.5.2`)

> [!WARNING]
> **`laravel-workers@0.5.2` (current npm `latest`) has known high-severity bugs, fixed
> on `main` but not yet released.**
>
> - Blade `@auth` / `@guest` and `auth()->check()` in views treat an unresolved
>   Promise as true, so guests can see content gated only by view-level auth
>   directives. `auth()->user()` in a view returns 500.
> - Builds embed `APP_KEY` in `dist/src/config.generated.mjs` by default, and
>   `public/*.php` files are copied into `dist/` and served as raw source.
>
> Until the next release ships: build from `main` (runtime `APP_KEY` binding is the
> default there), keep authorization in controller middleware, never commit or share
> `dist/`, and rotate any `APP_KEY` that was exposed. `READINESS: RUNS ON THE EDGE`
> reports construct coverage, not a security audit.
>
> See [SECURITY.md](https://github.com/arfoux/laravel-workers/blob/main/SECURITY.md) for the security policy and reporting, and [docs/CLAIM-COVERAGE.md](docs/CLAIM-COVERAGE.md) row 58 for the 2026-12-29 audit record.

## Why this exists

The existing ways to run a dynamic Laravel app on Workers keep PHP in the request path: a
WASM build, a container, a warm host. PHP then boots on every request. We measured that
path on a deployed probe worker — **1008–2018 ms of CPU for one Laravel-wasm burst**, against a **10 ms**
Free CPU budget ([MAP.md](MAP.md) §1; the probe is recorded in `COMPILED.md` §0). Two
orders of magnitude over the budget, per request. *(A probe measurement, not a benchmark of
your app.)*

`laravel-workers` moves that boot to build time. The app is compiled once into a single ESM
bundle; the Worker runs it as plain JavaScript against D1. There is no PHP to boot, because
there is no PHP in the artifact.

A dated prior-art scan (2026-11-26) covered `workersphp`, `laraworker`, `laravel-edge`,
`nitrophp` and Cloudflare's own PHP demo. None is a build-time pure-JS Laravel → Workers
compiler with D1 and fail-loud construct coverage ([MAP.md](MAP.md) §0b). That is a scoped
result, not a proof of universal absence: if you know an equivalent, open an issue and the
table gets corrected.

## What this is

A **build-time compiler**, not a runtime. Your Laravel app stays the source of truth on
your machine: `laravel-workers build` reads its routes, Blade views, controllers, models
and config and emits an ESM bundle that a Cloudflare Worker runs as plain JavaScript
against D1 (plus R2 when the app binds it; KV cache is not wired on the compiled rung). Laravel stays Laravel — this is a
toolchain, not a framework fork.

```
Laravel app (your machine)                Cloudflare Worker (request time)
  npx laravel-workers build        →        dist/src/worker.mjs
    Blade → PHP → JS  (byte-parity)         0 PHP · 0 WASM · V8 isolate
    routes · models · config → JS           D1 · R2 when bound
       ↓ wrangler deploy
```

The safety property is the point: anything the compiler cannot translate **faithfully**
fails the build with a stable `LW0xx` code and an operator-facing explanation
([COMPILED.md](COMPILED.md) §9), instead of answering differently at request time.

## Quickstart

```bash
cd my-laravel-app                                      # a Laravel app with vendor/ installed
npx laravel-workers deploy --plan --mode 3 --d1-auto    # preview the whole deploy; writes nothing
npx laravel-workers build --strict                     # compile to dist/, no cloud calls
npx laravel-workers deploy --mode 3                     # build → D1 → deploy
```

A successful `build --strict` ends with a readiness verdict (this is the demo app's,
trimmed):

```
READINESS: RUNS ON THE EDGE
  every route is served by a compiled handler, a snapshot or a port;
  no route is ignored, and no binding is missing.
  schema: dist/schema.sql
```

That text is the tool's zero-finding verdict: the verdict is a build-time aggregate of
route/binding/config/schedule findings, not a runtime probe ([docs/READINESS.md](docs/READINESS.md)).

`--plan` is offline and zero-mutation: no build, no `dist/` write, no `wrangler.jsonc` or
`lw-state.json` edit, no D1 call, no prompt. It prints the worker name, the D1 action, the
schema decision, the files it would touch and the cloud calls it would make. Without
`--mode 3` it previews mode 1 (build only), which is why the line above passes it.

`build` and `deploy --plan` never talk to Cloudflare; `deploy` is the only verb that does.

### What you need

- a Laravel app with `vendor/` installed;
- **PHP ≥ 8.3 on the build machine only** — never at the edge;
- Node ≥ 22 (`engines` in `package.json`);
- a Cloudflare account for the deploy step.

Free plan first: the default storage path (the D1 blob store) needs no payment method; R2
is the only product that asks for a card, and the build never turns it on by itself. The
pinned end-to-end baseline is a Laravel 13 skeleton (`.github/workflows/ci.yml`,
`LARAVEL_SKELETON`); a Laravel 11 app has one documented `Str::is()` divergence on
newline-bearing patterns — see the contributing guide's setup section.

## What runs today

This is not a hello-world. Per construct: **[COMPILED.md](COMPILED.md)**. The app → edge
map: **[MAP.md](MAP.md)**.

| Area | Today |
|---|---|
| **Blade** | layouts, sections, includes, conditionals, loops, `@switch`, ternary/`??`, `e()`, `__()`, casts — the 55-case corpus matches expectations captured from PHP 8.3 (`npm run test:corpus`); live parity against a real app is `npm run test:shadow` |
| **Router** | `{param}`/`{param?}`, a param inside a segment, domains, `->where()`, `fallback`, redirects, auto `OPTIONS`, 405 with the app's error view, `ValidatePathEncoding` → 400 before routing. In Laravel 13 `{param*}` is literal text, not a catch-all |
| **Controllers** | `GET/POST/PUT/PATCH/DELETE`, class-method resolution, simple `Request` injection, FormRequest across PSR-4 subdirectories (full lifecycle hooks), `response()`/`json()`, `redirect()->intended()`, session rotation, class constants |
| **Eloquent + D1** | `find`/`where*`/`orderBy*` + `first`/`get`/`count`/`pluck`, `hasMany`/`hasOne`/`belongsTo` relations from the compiled model dump (including relation-method filters/ordering), writes (`create`/`fill`/`save`/`delete`; soft-delete `restore`/`forceDelete`; static `firstOrCreate`/`updateOrCreate`/`firstOrNew` fail the build), `fillable` + mutators + compiled casts (unsupported/enum/encrypted casts fail loud), `$visible`/`$hidden`, `refresh`/`increment`, route-model binding; query builder with joins, aggregates, `upsert`, D1-safe parameter binding |
| **Auth + session** | `SessionGuard` (attempt/login/logout/remember/recaller), `EloquentUserProvider`, `BcryptHasher` (`$2y$` parity), remember-me rotation, `auth`/`guest`/`auth.basic`, flash data + CSRF, `ThrottleRequests` over the D1 cache |
| **Validation** | the compiled rule surface incl. `unique`/`exists` over D1 (single database), pipe-safe regex, `nullable`/`sometimes`/`bail`, Laravel 13 messages; several server-dependent rules are refused rather than approximated |
| **Framework bits** | `Gate`/policies compiled at build time, `Event::dispatch` (listeners compiled, synchronous), `paginate()` → byte-identical Tailwind links, `Mail::to()->send()` for compiled Mailables/payloads (`raw`/`html`/`queue`/`later` fail loud; an unknown `mail.default` transport throws at request time), the schedule dumped to `dist/cron.json` (fail-closed without an acknowledged external consumer and `QUEUE` binding) |

Refusals are never silent, and each has an escape hatch — a `ports/*.mjs` handler written
against the app's real APIs. Recipes: **[docs/PACKAGE-PORTS.md](docs/PACKAGE-PORTS.md)**,
which also documents the reference ports shipped for Sanctum, Passport OAuth, Socialite,
Fortify, Cashier, Scout, Pulse, Pusher/Reverb, Inertia, the notification transports and
more.

### What it does not do

- **No generic queue worker.** `Queue::push()` fails the build. A compiled
  `Job::dispatch()` writes a `lw_jobs` row that the cron trigger drains at most
  `LW_QUEUE_BATCH` rows per tick (default 10 when unset/invalid; clamped 1–1000).
  Jobs get 3 attempts and 1s/2s backoff by default; a job's declared
  `$tries`/`$backoff` property or `#[Tries]`/`#[Backoff]` attribute overrides them; a
  `tries()`/`backoff()` method or constructor-assigned/promoted retry state fails the
  build. A terminal failure writes Laravel's `failed_jobs` row and removes the
  `lw_jobs` row. A Cloudflare Queues binding needs a consumer you write. The schedule
  side compiles to `dist/cron.json` plus a `scheduled` handler: the build is
  fail-closed for a non-empty schedule unless `registry.json` acknowledges
  `scheduleExternalConsumer` and the Worker binds a `QUEUE` producer; callbacks /
  `withoutOverlapping` do not run at the edge, and delivery through a bound producer is
  not toolchain-verified (the Cron trigger still drains `lw_jobs` with no producer).
  `POST /__lw/cron` is closed unless `LW_CRON_SECRET` is set. `deploy` mode 2/3
  validates `dist/cron.json` and merges the generated triggers into `wrangler.jsonc`,
  keeping manual ones.
- **Prerendered pages are prerendered against an empty table.** A snapshot that reads rows
  the build has never seen looks like the page with no data — run it against real data
  after the schema apply, or route it explicitly.
- **Storage depth is a plan decision.** The default disk is the D1 blob store (1.4 MB per
  object, no card). A named disk or a large object means R2. `Storage::url()`/`temporaryUrl()`
  exist as kernel helpers, but no `/storage` route verifies or serves signed URLs, and
  the compiled `Storage::` facade excludes `url`/`temporaryUrl` (build error LW002; only
  `put`/`get`/`exists`/`delete` compile).
- **Livewire is out of v1 — install-only, not a runtime.** Apps with Livewire installed
  still build: Blade views drop only the exact Livewire flag-off morph guards
  (`compiler/src/livewire-markers.mjs`; unknown guards fail loud), and no `/livewire/*`
  endpoint is created or claimed. Livewire component classes are refused at build time
  (`LW004`), `Livewire\…`/`Volt\…` APIs fail loud (`LW002`), and vendor `/livewire/*`
  routes sit outside the route scan — declaring one in `registry.json` needs a
  hand-written port. Stripping guards is **not** a Livewire runtime: there is no
  component lifecycle, morphing, or `wire:` round-trip at the edge.
- **Some ports have recorded runtime gaps** — the AI SDK's SSE stream and MCP over
  STDIO/SSE among them; [docs/PACKAGE-PORTS.md](docs/PACKAGE-PORTS.md) names each one.
- **CPU numbers are measured on a deployed Cloudflare Worker, not your app.** The measured
  **5 ms CPU p50 / 41 ms p95** are valid T4 platform evidence from the deployed `lw-cpu-probe`
  worker reading the platform's own `cpuTime` ([COMPILED.md](COMPILED.md) §0 “Free-plan budget”).
  They measure that probe workload, not your app or the demo. `npm run gate:cpu` reproduces it
  and needs a logged-in wrangler.

## Trust, in public

Every claim in this repository is graded in public: one row per claim, with the evidence
tier it reached and the command or file that proved it
([docs/CLAIM-COVERAGE.md](docs/CLAIM-COVERAGE.md)); the raw command output behind those
rows is in [docs/EVIDENCE.md](docs/EVIDENCE.md).

<!-- readme-counts:start -->
```
constructs   59 compile · 57 fail loud · 7 documented   (123 audited)
facades      47/47 classified (100%)
blade corpus 55 cases in manifest (parity: npm run test:corpus)
docs         108/108 pages with a verdict
```
<!-- readme-counts:end -->

These counts are self-checks: the facade percentage compares a hand-maintained table with
its own total, and the docs count checks that MAP coverage-index rows carry a verdict glyph.
Neither is a correctness proof for the underlying claim.

## Principles

- **Laravel stays Laravel** — a build-time toolchain, not a framework fork. The app on your
  machine remains the source of truth.
- **No silent wrong answer** — a construct the compiler cannot translate faithfully fails the
  build with a stable `LW0xx` code ([COMPILED.md](COMPILED.md) §9). Suppressing a warning or
  emitting a plausible fallback is a regression, not a fix.
- **Coverage is enforced** — `--strict` fails on an unaccounted route. A declared gap is
  named and ships; it is never hidden.
- **Free plan first** — paid is headroom, never a fallback.
- **Claims carry evidence** — the counts in this file are generated from the code by
  `tools/docs-counts.mjs` and gated; per-claim proof and its evidence tier live in
  [docs/CLAIM-COVERAGE.md](docs/CLAIM-COVERAGE.md).

## Learn more

| You want | Read |
|---|---|
| to know whether *your* app is ready — one verdict per page of the Laravel 13.x documentation | [docs/READINESS.md](docs/READINESS.md) |
| what compiles, what refuses, per construct | [COMPILED.md](COMPILED.md) |
| every CLI flag, the guided deploy, exit codes, refusal messages | [docs/DEPLOY.md](docs/DEPLOY.md) |
| the packages you already use — recipes and recorded gaps | [docs/PACKAGE-PORTS.md](docs/PACKAGE-PORTS.md) |
| env vars and secrets each port reads | [docs/ENV-SECRETS.md](docs/ENV-SECRETS.md) |
| the D1 tables the ports create | [docs/D1-SCHEMA.md](docs/D1-SCHEMA.md) |
| the app → edge map, D1 limits, the to-verify list | [MAP.md](MAP.md) |
| what the verdict badge means (the app-facing CI contract) | [docs/CI.md](docs/CI.md) |
| what changed, when | [CHANGELOG.md](CHANGELOG.md) |
| **working on the toolchain?** the suite, the gates, the build internals, the full doc map | [docs/DEVELOPING.md](docs/DEVELOPING.md), [docs/INTERNALS.md](docs/INTERNALS.md) |
| contribution flow, the git safety hooks, releases | [CONTRIBUTING.md](https://github.com/arfoux/laravel-workers/blob/main/CONTRIBUTING.md), [docs/PROCESS.md](docs/PROCESS.md) |
| reporting a vulnerability | [SECURITY.md](https://github.com/arfoux/laravel-workers/blob/main/SECURITY.md) |

## License

MIT — see [LICENSE](LICENSE). Trademarks belong to their owners.
