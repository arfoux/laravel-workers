# laravel-workers

> Compile a Laravel app to a small JS bundle that runs on Cloudflare Workers.
> No PHP at request time. No WASM. No container.

[![ci](https://github.com/arfoux/laravel-workers/actions/workflows/ci.yml/badge.svg)](https://github.com/arfoux/laravel-workers/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/laravel-workers.svg)](https://www.npmjs.com/package/laravel-workers) [![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![verdict: runs on the edge](https://img.shields.io/badge/verdict-RUNS%20ON%20THE%20EDGE-1FA37C)](docs/CI.md)

![laravel-workers — compile Laravel to Cloudflare Workers](https://github.com/arfoux/laravel-workers/raw/main/docs/banner.png?raw=1)

## What this is

A **build-time compiler**, not a runtime. Your Laravel app stays the source of truth on
your machine: `laravel-workers build` reads its routes, Blade views, controllers, models
and config and emits an ESM bundle that a Cloudflare Worker runs as plain JavaScript
against D1 (plus KV/R2 when the app binds them). Laravel stays Laravel — this is a
toolchain, not a framework fork.

The safety property is the point: anything the compiler cannot translate **faithfully**
fails the build with a stable `LW0xx` code and an operator-facing explanation
([COMPILED.md](COMPILED.md) §9), instead of answering differently at request time.

```
Laravel app (your machine)                Cloudflare Worker (request time)
  npx laravel-workers build        →        dist/src/worker.mjs
    Blade → PHP → JS  (byte-parity)         0 PHP · 0 WASM · V8 isolate
    routes · models · config → JS           D1 · KV · R2 when bound
       ↓ wrangler deploy
```

Current release line: `0.5.2` (`package.json`, tag `v0.5.2`).

## Quickstart

```bash
cd my-laravel-app                                      # a Laravel app with vendor/ installed
npx laravel-workers deploy --plan --mode 3 --d1-auto    # preview the whole deploy; writes nothing
npx laravel-workers build                              # compile to dist/, no cloud calls
npx laravel-workers deploy --mode 3                     # build → D1 → deploy
```
docs         105/105 pages with a verdict

A successful `build --strict` ends with a readiness verdict (this is the demo app's,
trimmed):

```
READINESS: RUNS ON THE EDGE
  every route is served by a compiled handler, a snapshot or a port;
  no route is ignored, and no binding is missing.
  schema: dist/schema.sql
```

`--plan` is offline and zero-mutation: no build, no `dist/` write, no `wrangler.jsonc` or
`lw-state.json` edit, no D1 call, no prompt. It prints the worker name, the D1 action, the
schema decision, the files it would touch and the cloud calls it would make. Without
`--mode 3` it previews mode 1 (build only), which is why the line above passes it.

`build` and `deploy --plan` never talk to Cloudflare; `deploy` is the only verb that does.

**Needs:** a Laravel app with `vendor/`, **PHP ≥ 8.3 on the build machine only**, Node ≥ 22
(`engines` in `package.json`), and a Cloudflare account for the deploy step. Free plan
first: the default storage path (the D1 blob store) needs no payment method; R2 is the only
product that asks for a card, and the build never turns it on by itself. The pinned
end-to-end baseline is a Laravel 13 skeleton (`.github/workflows/ci.yml`,
`LARAVEL_SKELETON`); a Laravel 11 app has one documented `Str::is()` divergence on
newline-bearing patterns — see the contributing guide's setup section.

## What runs today

The short version. Per construct: **[COMPILED.md](COMPILED.md)**. The app → edge map:
**[MAP.md](MAP.md)**.

| Area | Today |
|---|---|
| **Blade** | layouts, sections, includes, conditionals, loops, `@switch`, ternary/`??`, `e()`, `__()`, casts — the 55-case corpus matches expectations captured from PHP 8.3 (`npm run test:corpus`); live parity against a real app is `npm run test:shadow` |
| **Router** | `{param}`/`{param?}`, a param inside a segment, domains, `->where()`, `fallback`, redirects, auto `OPTIONS`, 405 with the app's error view, `ValidatePathEncoding` → 400 before routing. In Laravel 13 `{param*}` is literal text, not a catch-all |
| **Controllers** | `GET/POST/PUT/PATCH/DELETE`, class-method resolution, simple `Request`/FormRequest injection, `response()`/`json()`, `redirect()->intended()`, session rotation, class constants |
| **Eloquent + D1** | `find`/`where*`/`orderBy*` + `first`/`get`/`count`/`pluck`, `hasMany`/`belongsTo` from the compiled model dump (`hasOne` works in the kernel but is not dumped yet), `create`/`updateOrCreate`/`firstOrCreate`, `fillable` + mutators + casts, `refresh`/`increment`, soft deletes, route-model binding; query builder with joins, aggregates, `upsert`, D1-safe parameter binding |
| **Auth + session** | `SessionGuard` (attempt/login/logout/remember/recaller), `EloquentUserProvider`, `BcryptHasher` (`$2y$` parity), remember-me rotation, `auth`/`guest`/`auth.basic`, flash data + CSRF, `ThrottleRequests` over the D1 cache |
| **Validation** | the compiled rule surface incl. `unique`/`exists` over D1 (single database), pipe-safe regex, `nullable`/`sometimes`/`bail`, Laravel 13 messages; several server-dependent rules are refused rather than approximated |
| **Framework bits** | `Gate`/policies compiled at build time, `Event::dispatch` (listeners compiled, synchronous), `paginate()` → byte-identical Tailwind links, `Mail::to()->send()`, the schedule dumped to `dist/cron.json` |

Refusals are never silent, and each has an escape hatch — a `ports/*.mjs` handler written
against the app's real APIs. Recipes: **[docs/PACKAGE-PORTS.md](docs/PACKAGE-PORTS.md)**,
which also documents the reference ports shipped for Sanctum, Passport OAuth, Socialite,
Fortify, Cashier, Scout, Pulse, Pusher/Reverb, Inertia, the notification transports and
more.

### What it does not do

- **No queue worker.** `Queue::push()` fails the build; the schedule side
  (`dist/cron.json` + the `scheduled` handler) is compiled and does run. A queue consumer
  is yours to write.
- **Prerendered pages are prerendered against an empty table.** A snapshot that reads rows
  the build has never seen looks like the page with no data — run it against real data
  after the schema apply, or route it explicitly.
- **Storage depth is a plan decision.** The default disk is the D1 blob store (1.5 MB per
  object, no card). A named disk or a large object means R2.
- **Livewire is out of v1.** Installed-Livewire apps still build (guarded morph payloads
  are stripped), but no Livewire endpoint is claimed.
- **Some ports have recorded runtime gaps** — the AI SDK's SSE stream and MCP over
  STDIO/SSE among them; [docs/PACKAGE-PORTS.md](docs/PACKAGE-PORTS.md) names each one.
- **CPU numbers are probe numbers, not your app.** The measured
  **5 ms CPU p50 / 41 ms p95** come from the dedicated `lw-cpu-probe` worker reading the
  platform's own `cpuTime` ([COMPILED.md](COMPILED.md) §0 “Free-plan budget”), not from a benchmark
  of your app or of the demo. `npm run gate:cpu` reproduces it and needs a logged-in
  wrangler.

<!-- readme-counts:start -->
```
constructs   54 compile · 57 fail loud · 7 documented   (118 audited)
facades      47/47 classified (100%)
blade corpus 55 cases in manifest (parity: npm run test:corpus)
docs         108/108 pages with a verdict
```
<!-- readme-counts:end -->

These counts are self-checks: the facade percentage compares a hand-maintained table with
its own total, and the docs count checks that MAP coverage-index rows carry a verdict glyph.
Neither is a correctness proof for the underlying claim. What is proven, and how, is
tracked per claim in **[docs/CLAIM-COVERAGE.md](docs/CLAIM-COVERAGE.md)**; the raw command
output behind it is in **[docs/EVIDENCE.md](docs/EVIDENCE.md)**.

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

## Where to read next

| Question | File |
|---|---|
| every CLI flag, the guided deploy, the tiers, exit codes, refusal messages | [docs/DEPLOY.md](docs/DEPLOY.md) |
| what compiles, what refuses, per construct | [COMPILED.md](COMPILED.md) |
| the app → edge map, D1 limits, the to-verify list | [MAP.md](MAP.md) |
| is *my* app ready? one verdict per Laravel docs page | [docs/READINESS.md](docs/READINESS.md) |
| guard / route / middleware ports, the 56 route-port slugs in the example registry | [docs/PACKAGE-PORTS.md](docs/PACKAGE-PORTS.md) |
| env vars and secrets each port reads | [docs/ENV-SECRETS.md](docs/ENV-SECRETS.md) |
| the D1 tables the ports create | [docs/D1-SCHEMA.md](docs/D1-SCHEMA.md) |
| what the verdict badge means (the app-facing CI contract) | [docs/CI.md](docs/CI.md) |
| what changed, when | [CHANGELOG.md](CHANGELOG.md) |
| **working on the toolchain? start here** — the suite, the gates, the build internals, the full doc map | [docs/DEVELOPING.md](docs/DEVELOPING.md) |
| contribution flow, the git safety hooks, releases | [CONTRIBUTING.md](https://github.com/arfoux/laravel-workers/blob/main/CONTRIBUTING.md) |
| the operating contract: branch → PR → green → tag | [docs/PROCESS.md](docs/PROCESS.md) |
| reporting a vulnerability | [SECURITY.md](https://github.com/arfoux/laravel-workers/blob/main/SECURITY.md) |
| file map and the 30-second architecture | [docs/INTERNALS.md](docs/INTERNALS.md) |

## License

MIT — see [LICENSE](LICENSE). Trademarks belong to their owners.
