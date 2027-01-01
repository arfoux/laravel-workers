# Readiness Guide — Can Your Laravel App Run on Cloudflare Workers?

This guide maps every Laravel 13.x documentation page to a clear verdict:

| Verdict | Meaning |
|---|---|
| **RUNS ON THE EDGE** | The build recorded no blocking or declared finding: the feature/route is carried by a compiled handler, a snapshot or a port with no gap named. This is a build-finding verdict, not a runtime probe. |
| **RUNS WITH DECLARED GAPS** | Works with documented gaps or adaptations (config changes, trade-offs, an ignored route, a missing/mismatched binding/store, or an acknowledged external consumer). |
| **NEEDS PADANAN (PORT)** | The compiled toolchain does not carry it; an edge-native padanan (HTTP service, D1 table, queue, external scheduler) may exist but needs a hand-written port. It does not mean impossible on Cloudflare. |
| **NOT APPLICABLE AT EDGE** | Local-only tooling, dev utilities, or meta pages — not part of the deployed app. |

A page verdict is a scoping classification, not a parity proof; see [CLAIM-COVERAGE.md](CLAIM-COVERAGE.md) for evidence tiers.

## Full Coverage Table (108 pages)

| Docs Page | Verdict | What It Means for Your App |
|---|---|---|
| agent-kit | NOT APPLICABLE AT EDGE | dev tooling: agent scaffolding/installer (the runtime half is `ai-sdk` + `mcp`) |
| ai | NOT APPLICABLE AT EDGE | dev tooling (Boost/AI guidelines) |
| ai-getting-started | NOT APPLICABLE AT EDGE | meta overview: points at `ai-sdk` / `mcp` / `agent-kit`, no surface of its own |
| ai-sdk | RUNS WITH DECLARED GAPS | HTTP + streaming via fetch fits |
| artisan | NOT APPLICABLE AT EDGE | local-only; edge CLI equivalents |
| authentication | RUNS WITH DECLARED GAPS | kernel SessionGuard oracle-verified (M14); wired M15–M20 (auth.test 4/4, login-flow E2E) |
| authorization | RUNS WITH DECLARED GAPS | the Gate facade compiles: `Gate::allows()`/`denies()` answer from the compiled policy (the guest rules included); `authorize()`/`any()`/`define()`/`before()` fail loud |
| billing | RUNS WITH DECLARED GAPS | Cashier via fetch; webhooks = HMAC routes (padanan) |
| blade | RUNS WITH DECLARED GAPS | views compile (echo/if/loops/expr); the **layouts** compile too (M40: the sections travel to the layout — `@extends`/`@section`/`@yield`); the Blade components (`<x-...>`) stay a port |
| boost | NOT APPLICABLE AT EDGE | dev tooling only |
| broadcasting | NEEDS PADANAN (PORT) | SSE/polling padanan; WS via DO/external |
| cache | RUNS WITH DECLARED GAPS | the `Cache` facade + the `cache()` helper compile to the D1 `database` store; the tags need a taggable store (LW002 — the D1 store has none, Laravel throws there too); a non-`database` driver fails the build (it would read and write a different store) |
| cashier-paddle | RUNS WITH DECLARED GAPS | same as billing (padanan) |
| collections | RUNS WITH DECLARED GAPS | kernel shim subset; fail loud per method |
| concurrency | RUNS WITH DECLARED GAPS | Promise.all; 6-conn limit → batch |
| configuration | RUNS ON THE EDGE | frozen at build + secrets |
| console-tests | NOT APPLICABLE AT EDGE | local; edge = parity harness |
| container | RUNS WITH DECLARED GAPS | compile-time DI subset |
| context | RUNS WITH DECLARED GAPS | request-scoped shim |
| contracts | RUNS ON THE EDGE | type-erased; two-sided custom drivers |
| contributions | NOT APPLICABLE AT EDGE | meta |
| controllers | RUNS WITH DECLARED GAPS | M10/M17/M22/M23/M28: GET/POST/PUT/PATCH/DELETE actions compiled (one handler per verb); ->validate() + flash (M19); redirect()->intended() + session regen/invalidate (M20); FormRequests (PSR-4 subdirectories discovered recursively; hooks and `authorize()` Gate checks compile), Cache/Hash/Storage facades, class constants and Eloquent writes compile (M23/M28); the **route-model binding** compiles (M40: `show(Post $post)` fetches the model from the segment) and honors `{post:slug}`, `scopeBindings()`, `withoutScopedBindings()` and `withTrashed()` from the booted router metadata; declared relation queries compile; pagination compiles (M40); fail-loud LW002 (unsupported construct) / LW003; REQUEST_CALL synced to kernel (#2: date removed, str added) |
| converse | NEEDS PADANAN (PORT) | no module: a bot runtime needs a queue consumer + long-lived connections; padanan = webhook routes + the telegram/slack/discord notification ports |
| csrf | RUNS ON THE EDGE | session token; @csrf/@method |
| database | RUNS WITH DECLARED GAPS | D1 builder: where/or/join/group/having |
| database-testing | RUNS WITH DECLARED GAPS | sqlite↔D1 parity harness |
| deployment | RUNS ON THE EDGE | manual `wrangler deploy` is the established path; guided `npx laravel-workers deploy` (preview with `--plan`, then build + D1 + schema + assets) passed a live mode 2/3 smoke on a stock Laravel 13 app with Wrangler 4.151.1 (HTTP 200); an account guard compares the account id `wrangler whoami` resolves (config pin → env → sole account) with the one recorded in `lw-state.json` and refuses a mismatch or an ambiguous multi-account login before any D1/deploy call (fake-binary tests + a read-only live `whoami`) |
| documentation | NOT APPLICABLE AT EDGE | meta (TOC page) |
| dusk | NOT APPLICABLE AT EDGE | local browser tests |
| eloquent | RUNS WITH DECLARED GAPS | schema-driven ORM subset; `fill()` honors the dumped `$fillable`/`$guarded` lists (a totally guarded model throws `MassAssignmentException`); other global scopes, model event listeners/observers and custom `$dispatchesEvents` fail loud LW003; classic accessors/mutators compile |
| eloquent-collections | RUNS WITH DECLARED GAPS | collections shim |
| eloquent-factories | NOT APPLICABLE AT EDGE | local dev tooling (factories run in dev/tests; no runtime factory API) |
| eloquent-mutators | RUNS WITH DECLARED GAPS | compiled accessors/casts and classic `getFooAttribute`/`setFooAttribute` mutators (including `$this->attributes` writes); build-time `fillable`/`guarded` dump; `Attribute`-returning methods and uncompilable mutators fail loud LW003; `hashed` cast |
| eloquent-relationships | RUNS WITH DECLARED GAPS | lazy + eager subset |
| eloquent-resources | RUNS WITH DECLARED GAPS | compiled toJSON subset |
| eloquent-serialization | RUNS WITH DECLARED GAPS | toArray/toJson subset |
| encryption | RUNS WITH DECLARED GAPS | AES-CBC+HMAC WebCrypto; serialize subset |
| envoy | NOT APPLICABLE AT EDGE | local (SSH deploys) |
| errors | RUNS WITH DECLARED GAPS | build-time compiled error views when present; otherwise minimal HTML/JSON error envelopes (CSRF 419 JSON for `expectsJson`/`api/*`, origin mismatch 403, throttle 429 with rate-limit/`Retry-After` headers); `new <PHP exception>` + `throw_if`/`throw_unless` compile (M34) |
| events | RUNS WITH DECLARED GAPS | `Event::dispatch(new X(...))` compiles (M39c: the build compiles the event classes + their listeners — `dist/src/classes.generated.mjs` — and the dispatch calls them synchronously, like Laravel); a dispatch of an event *name* fails loud (no class, no listener); a **queued** listener fails loud (the edge has no queue consumer) → port; a listener that injects a **service** compiles (M44: the edge builds the app services the build compiled and adapts the framework services — `kernel/service-adapters.mjs`: the mailer, the logger — the worker hands the live one down); a service the build does not compile fails loud (the edge has no container and no file for it) |
| facades | RUNS WITH DECLARED GAPS | kernel shims; the `Cache`/`Hash`/`Storage` facades compile (M23/M28/M30); the `Gate` facade compiles (M39a: the policy is compiled at build time); Mail compiles (`Mail::to()->send()`; raw/html/queue/later fail loud); Queue facade fails loud (`Job::dispatch()` compiles); notification/password remain unmapped → port |
| filesystem | RUNS WITH DECLARED GAPS | wired (M28/M30): `Storage::` → R2 when bound, else the D1 blob store (`lw_blobs`); the **default disk** compiles (`Storage::disk('<default disk name>')` is that same store — M39b), a named disk needs a bucket of its own (LW002: R2 asks for a credit card); `file_exists`/`public_path` stay build-only (no local FS); the **upload** compiles (M40 part 5): the multipart body is parsed at the edge, the file object + `store()`/`storeAs()` answer Laravel's values (the `file` rule and the size rules in kilobytes work), the content type of a file (finfo) fails loud; URL/signed-URL helpers exist in the kernel (`temporaryUrl`/`verifyTemporaryUrl`) but no `/storage` route serves them and the compiled `Storage::` facade excludes `url`/`temporaryUrl` (builder LW002). **Tiers**: free plan first (D1 blob store, 1.4 MB per object, no card) → R2 when the app needs it (a named disk / a large object; R2 asks for a payment method) → **paid plan only when the free path genuinely is not enough** (an operator decision; no construct is blocked *because* the free plan is small — the build stops only when the edge cannot answer the way PHP does) |
| folio | NEEDS PADANAN (PORT) | not ported (0 code); Laravel Folio page routing needs a port |
| fortify | RUNS WITH DECLARED GAPS | compile routes/actions, or manual auth (padanan) |
| frontend | RUNS ON THE EDGE | Vite unchanged; proven |
| hashing | RUNS WITH DECLARED GAPS | PBKDF2 both-sides; bcrypt runs on free (bcryptjs, verdict safe); argon (N/A at edge); PHP 8.3 `password_get_info` parity + `hashed` cast |
| head | NEEDS PADANAN (PORT) | not implemented: no head metadata package or view-time render; needs a port |
| helpers | RUNS WITH DECLARED GAPS | kernel shim subset incl. html-entities, php-json, php-serialize, `kernel/php-int.mjs`, `kernel/php-math.mjs`; ASCII-only global case helpers and PHP 8.2 `ucwords()` separators; `abort_if`/`abort_unless`/`now`/`today` compile (M33) |
| homestead | NOT APPLICABLE AT EDGE | local VM |
| horizon | NEEDS PADANAN (PORT) | Redis dashboard; needs padanan (CF dashboard/observability) |
| http-client | RUNS ON THE EDGE | fetch (already HTTP) |
| http-tests | NOT APPLICABLE AT EDGE | local; parity harness covers |
| images | NEEDS PADANAN (PORT) | no GD/Imagick → CF Images or build-time |
| installation | RUNS ON THE EDGE | toolchain (§7) |
| license | NOT APPLICABLE AT EDGE | meta |
| lifecycle | RUNS ON THE EDGE | §3 execution model |
| localization | RUNS WITH DECLARED GAPS | frozen JSON; pluralization subset; **the compiled rung renders dates in `config('app.timezone')`**, not UTC (M70: shared PHP date formatter `kernel/date-format.mjs` + `kernel/tz-abbr.mjs`, regenerated by `tools/tz-abbr.php` from PHP 8.3 tzdata — 598 identifiers, 1970-2050, `Intl` fallback outside that range/unknown zones, tokens incl. `I`/`T`/`c`/`u`/`v`/`P`/`O`, `app.locale` default, microseconds in JSON, DST wall-clock calendar arithmetic, Carbon `startOfDay`/`endOfMonth`/`diffForHumans`/`toIso8601String`; `isoFormat` and `CarbonImmutable` remain unimplemented); the old UTC divergence and the "plan: M57" qualification are retired (source of truth: `MAP.md:512`, `CHANGELOG.md` "Tests and documentation quality") |
| logging | RUNS WITH DECLARED GAPS | the `Log::` facade compiles (M33) → the platform log (the Workers console); no Log module (a local file sink) |
| mail | RUNS WITH DECLARED GAPS | **wired** (M28): the worker builds the mailer from the app config (`mail.default` -> log/noop/resend) and hands it to the handler; the fluent `Mail::to()->send()` **compiles** (M57: the mailable is a class, the build compiles it and the kernel's `Mailable` base carries Laravel's fluent surface; `cc`/`bcc`/`replyTo`/`text()` compile in M59-M60; `raw`/`html`/`queue`/`later` and dynamic view arguments fail loud); an unknown `mail.default` transport is not build-gated and throws at request time; padanan = HTTP provider (SMTP impossible, hard) |
| mcp | RUNS WITH DECLARED GAPS | HTTP/SSE servers compile; stdio (N/A at edge) (padanan) |
| middleware | RUNS WITH DECLARED GAPS | compiled pipeline wired (throttle + guest/auth stages); resolved middleware comes from the booted router (`tools/route-meta.php`: provider groups/aliases, controller `HasMiddleware`/`#[Middleware]`); unknown or partially-expanded middleware fails the build, as do uncompiled aliases (verified/signed/password.confirm/can*/named throttle/auth.session/precognitive); snapshots skip routes carrying middleware |
| migrations | RUNS ON THE EDGE | ops-time; remote via wrangler/SQL |
| mix | NOT APPLICABLE AT EDGE | legacy; Vite is the path |
| mocking | NOT APPLICABLE AT EDGE | local; harness mocks fetch |
| mongodb | NOT APPLICABLE AT EDGE | D1 = SQLite only; explicit out-of-scope |
| notifications | RUNS WITH DECLARED GAPS | no module; needs mail+queue+sse padanan (mail/db channels; broadcast → SSE) |
| octane | NOT APPLICABLE AT EDGE | server runner irrelevant at edge |
| packages | NOT APPLICABLE AT EDGE | meta (this repo becomes one) |
| pagination | RUNS ON THE EDGE | kernel paginator |
| passport | RUNS WITH DECLARED GAPS | OAuth endpoints compile; JWT WebCrypto (padanan) |
| passwords | RUNS WITH DECLARED GAPS | tokens + mail; signed URLs (signed URLs ok; log/noop/resend mail wired, password-reset end-to-end not oracle-tested) |
| pennant | NEEDS PADANAN (PORT) | not implemented; a feature-flag store (D1) needs a port |
| pint | NOT APPLICABLE AT EDGE | local style tool |
| precognition | NEEDS PADANAN (PORT) | not implemented: `isPrecognitive()` is always false; no Precognition headers; needs a port |
| processes | NEEDS PADANAN (PORT) | no process spawning → off-edge padanan |
| prompts | NOT APPLICABLE AT EDGE | CLI-only |
| providers | RUNS WITH DECLARED GAPS | compile-time registration subset |
| pulse | RUNS WITH DECLARED GAPS | D1-backed; or CF analytics padanan |
| queries | RUNS WITH DECLARED GAPS | builder: where/or/join/group/having/distinct |
| queues | RUNS WITH DECLARED GAPS | **wired** (M28/M63): a port can push through the queue adapter; the `Queue::push(SomeJob::class)` facade fails loud, and a Cloudflare Queues binding needs a consumer you write. A compiled job class supports `Job::dispatch()`: it writes the D1 `lw_jobs` row and the cron trigger drains at most `LW_QUEUE_BATCH` rows per tick (default 10 when unset/invalid; clamped 1-1000) with default 3 attempts and 1s/2s backoff; a job's declared `$tries`/`$backoff` property or `#[Tries]`/`#[Backoff]` attribute overrides them; a `tries()`/`backoff()` method or constructor-assigned/promoted retry state fails the build. A terminal failure writes Laravel's `failed_jobs` row and removes the `lw_jobs` row. The build refuses a push without a cron trigger or an HTTP cron secret, and refuses a job class that did not compile → port; CF Queues (consumer you deploy) / D1 queue padanan |
| rate-limiting | RUNS WITH DECLARED GAPS | D1 counters (KV driver pending); throttle build-gated |
| readme | NOT APPLICABLE AT EDGE | meta |
| redis | NEEDS PADANAN (PORT) | KV/D1 drivers; Upstash REST optional. `kernel/redis.mjs` is a library-level D1 implementation, not reachable from compiled `Cache::store('redis')` routes (build forces `cache.driver=database`). |
| releases | NOT APPLICABLE AT EDGE | meta; pin 13.x policy |
| requests | RUNS WITH DECLARED GAPS | kernel request subset |
| responses | RUNS WITH DECLARED GAPS | kernel responses + SSE |
| reverb | NEEDS PADANAN (PORT) | WS server → DO/external/SSE padanan |
| routing | RUNS ON THE EDGE | compiled router |
| sail | NOT APPLICABLE AT EDGE | local Docker |
| sanctum | RUNS WITH DECLARED GAPS | tokens; SPA via sessions (padanan) |
| scheduling | RUNS WITH DECLARED GAPS | **wired, fail-closed** (M29): the build dumps the app schedule into `dist/src/schedule.generated.mjs` + `dist/cron.json` (the Cloudflare trigger list); the worker's `scheduled` handler only queues due event metadata through a bound `QUEUE` producer (callbacks/`withoutOverlapping` never run at the edge). A non-empty schedule blocks unless `registry.json` acknowledges `scheduleExternalConsumer` and wrangler binds a `QUEUE` producer; once both exist the verdict stays DECLARED. Cron triggers can still drain `lw_jobs` without a queue. Deploy mode 2/3 validates `dist/cron.json` and `wrangler.jsonc` triggers, then merges the generated triggers into `wrangler.jsonc` (manual triggers kept) before deploying. |
| scout | RUNS WITH DECLARED GAPS | engines via HTTP ports (`scout-algolia`, `scout-meilisearch`); no D1 FTS fallback implemented (padanan) |
| search | NEEDS PADANAN (PORT) | not implemented: no FTS5/vector engine; CF Vectorize/HTTP search needs a port |
| seeding | NOT APPLICABLE AT EDGE | local dev tooling (seeders run in dev/build; no runtime seeder API) |
| session | RUNS WITH DECLARED GAPS | D1 store; write budget soft; driver kv/encrypt pending |
| socialite | RUNS WITH DECLARED GAPS | fetch-based OAuth (padanan) |
| starter-kits | RUNS WITH DECLARED GAPS | kit = app code; covered with auth + blade (padanan) |
| strings | RUNS WITH DECLARED GAPS | Str shim subset; fail loud |
| structure | RUNS ON THE EDGE | §7 source of truth |
| telescope | NOT APPLICABLE AT EDGE | local debugger |
| testing | NOT APPLICABLE AT EDGE | local PHPUnit/Pest and edge parity harness (not deployed) |
| upgrade | NOT APPLICABLE AT EDGE | meta; upgrade = recompile + parity |
| urls | RUNS ON THE EDGE | url/route/asset; signed URLs |
| valet | NOT APPLICABLE AT EDGE | local env |
| validation | RUNS WITH DECLARED GAPS | 60+ rules; `$request->validate()` → redirect-back / 422 JSON (M19); unique/exists via D1; `$attributes` display names + wildcard custom messages (T10); a **FormRequest** (PSR-4 subdirectories discovered recursively) compiles its `rules()`/`messages()`/`attributes()` and all lifecycle hooks in Laravel's order — `prepareForValidation()`, `authorize()` (including `Gate` policy checks), `validationData()`, `withValidator()`, `after()`, `passedValidation()` (the compiled class extends the kernel's `kernel/form-request.mjs`, the request surface the hooks use); the messages are **Laravel 13's own** (`kernel/validation-messages.mjs` + the generated `kernel/validation-messages.data.mjs` — the app's published `lang/` file wins, the build dumps it); the rule parameters are parsed like Laravel (CSV - `in:"a","b"` works, nothing is trimmed) (M61a); `Rule::*` objects are normalized at build time (M62a), while closures, custom `Rule`/`ValidationRule`/`InvokableRule` objects, rule expressions/variables and rules whose string form drops Laravel-evaluated callbacks fail loud LW002/LW003; the kernel validator refuses non-string rule values instead of stringifying or dropping them |
| verification | RUNS WITH DECLARED GAPS | signed URLs + mail (signed URLs ok; mail log/noop/resend wired, not end-to-end verification-email tested) |
| views | RUNS WITH DECLARED GAPS | compiled view handlers (echo/if/concat subset) |
| vite | RUNS ON THE EDGE | manifest shims; proven today |

## How to Use This Guide

1. **Check your app's features against the table above.** If every feature you use falls under RUNS ON THE EDGE or RUNS WITH DECLARED GAPS, your app is likely ready.
2. **For NEEDS PADANAN items**, you'll need to write port handlers (JavaScript functions) that call external APIs or handle non-compiled constructs.
3. **For NOT APPLICABLE items**, ignore them — they're dev tools or documentation pages that don't affect deployment.
4. **Run `npx laravel-workers build --strict`** to get a verdict for your own app. The build names every route that needs a decision, and every construct in `app/` the edge cannot carry.

## Build Output Verdicts

After running the build, you'll see one of three verdicts:

- **RUNS ON THE EDGE**: no blocking or declared finding in the build's findings list. This is an aggregate of the build's own checks (route handling, bindings, config, queue/schedule), not a runtime probe or proof of full Laravel/PHP parity. The literal printed text ("every route is served...") is the zero-finding message from `tools/readiness.mjs`, not a separately verified route-by-route claim.
- **RUNS WITH DECLARED GAPS**: the build produced a worker, but at least one declared finding ships — an ignored route (404 at the edge), a missing or mismatched binding/store, or a non-triggerable/externally-consumed schedule. Read the named findings and fixes; some routes may not work until those are addressed.
- **DOES NOT RUN**: at least one blocking finding stopped the build (or the build failed), so no new worker was written. The output names each cause and its fix.

*The table is derived from `MAP.md` §C, which `tools/docs-check.mjs` holds at exactly 108 rows: a page cannot be dropped without a replacement. This file is the reader-facing view of that table.*