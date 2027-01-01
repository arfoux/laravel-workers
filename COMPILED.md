# The compiled rung — full map and boundary (full mentok)

> Scope: **the compiled rung only** — everything that can run as compile-time-generated
> JavaScript on the fast path (Node proxy 1–6 ms handler cost; deployed `lw-cpu-probe`
> platform `cpuTime` p50 5 ms / p95 41 ms). **Sessions, auth, and CSRF are
> in scope here** (they compile onto cookie + D1 stores; nothing about them needs an adapter).
> Out of scope by decision: KV cache, Durable Objects, Cloudflare Email Service binding, and
> the container/PHP-fidelity rung — later. Companions: `README.md` (what ships today),
> `MAP.md` (Laravel docs coverage).

## 0. Rules of the rung

- **Core stores** allowed here: **D1** (sqlite), **encrypted cookies** (AES-256-CBC+HMAC parity,
  M5), WebCrypto hashing. **R2** is wired when the app binds it (else the D1 blob store);
  **Mail** is wired for log/noop/resend; **Queues** has a producer adapter plus the D1
  `lw_jobs` drain. KV cache, DO and email-service adapters stay out of scope — later
  (flagged, never silent).
- **Oracle rule**: every compiled construct needs a parity proof vs real PHP 8.3 (corpus,
  shadow, or named oracle/unit tests). A `tools/constructs.json` compile/refuse/documented
  classification alone is not parity proof. The 2026-12-29 six-area audit found 31 silent
  wrong-answer and 12 edge-500 bugs in published 0.5.2; fixes are on the current tree
  (unreleased — see `README.md` warning and `docs/CLAIM-COVERAGE.md` row 58).
- **Fail loud**: outside the compiled subset = build error with a "write a port" hint.
  Silent divergence is the only real failure. (Published 0.5.2 had audit-found exceptions;
  the current tree fixes them.)
- **No unauthenticated faces**: the build's own HTTP surfaces are closed by default. The cron
  face (`POST /__lw/cron`, which mirrors the `scheduled()` trigger — schedule *and* queue drain)
  answers **404** unless `LW_CRON_SECRET` is set, and then only to a caller presenting the same
  value in `X-LW-Cron` (compared in constant time). Unset secret = the path is
  indistinguishable from a non-existent route. Both the `scheduled` trigger and
  `POST /__lw/cron` drain at most `LW_QUEUE_BATCH` due `lw_jobs` rows per tick
  (default 10 when unset/invalid; clamped 1..1000; see §8b).
- **PHP pin**: oracle = PHP 8.3.30. 8.4/8.5 behavior differences are declared, not guessed.
- **Per-request model**: fresh execution per request (same shape as php-fpm). An isolate may be
  reused, but compiled code must not *depend* on it.

### Free-plan budget (constraint — free plan first)

Everything in this document must run on **Workers Free**: 100k requests/day, **10 ms CPU per
invocation** as documented (overshoot = error 1102), 128 MB memory, 50 subrequests/request. Paid
($5/mo) is an *option*, never an assumption.

**Empirically measured** (2026-10-18, probe worker `lw-cpu-bench` deployed on a real Free account;
`cpuTime`/`outcome` read via `wrangler tail`): enforcement is *softer than the docs*. Each isolate
keeps a CPU **rollover bank** (Workers lead engineer, community thread: under-limit requests pay
in, over-limit requests draw down, error only when the bank is empty — and the bank boots padded).
Observed: wall time unlimited (3 s sleep = 2 ms CPU, ok); single requests up to ≈2 s CPU pass; a
single >2 s request is killed at exactly **cpu=2020 ms** (1102 `exceededCpu`); 40 back-to-back
bcrypt requests (≈4 s cumulative CPU over one connection) all passed. Design stance: normal pages
stay ≤10 ms (measured 1–6 ms), the bank is treated as *burst* headroom for rare heavy paths
(login/bcrypt), and a >10 ms CPU path is never put on a per-page hot path.

**Reproduced and automated** (2026-11-02, `npm run gate:cpu` → `tools/cpu-gate.mjs`, probe
`lw-cpu-probe`; same `wrangler tail` read path, and the tail events report
`executionModel: "stateless"`). The gate deploys a probe worker that runs the real kernel hot
paths, drives the load, reads the platform's numbers and *asserts* them:
- **`page-like`** — the 5 kernel hot paths (router / validator / `Str` / `Collection` / PHP json)
  at 50 iterations each per request, 200 requests over 4 concurrent connections: all `ok`,
  **cpu p50 5 ms / p95 41 ms / max 62 ms**, wall p95 44 ms. The p50 fits the 10 ms budget; the
  p95 tail is 4× over it, which is the same shape the real-app measurements show (9–11 ms p50,
  41–71 ms p95) — the budget is a *per-request* number, and a heavy tail is a design smell.
- **`enforcement-control`** — one request burning 2.5–3 s of CPU: 10/10, 46/46 and 23/23 in three
  runs came back **`exceededCpu`**, killed at ~2.02–2.31 s CPU (the 2020 ms kill point above,
  reproduced three times). The gate *requires* this: if a control burn is not caught, the gate
  cannot see the budget at all and exits 1 (`--no-enforcement-check` turns it off for Paid).
- **`sustained`** — 1.2 s of burn per request, back to back: **25/25 `exceededCpu`**. So the bank
  absorbs *modest* overruns (the bcrypt-class burst above), **not** multi-second-per-request load;
  never read the burst tolerance as a per-page allowance.

| Resource | Free limit | Compiled-rung response |
|---|---|---|
| CPU per request | 10 ms (docs) — measured: single request ok to ≈2 s, kill at cpu=2020 ms, wall unlimited | Node proxy 1–6 ms handler; deployed `lw-cpu-probe` platform `cpuTime` p50 5 ms / p95 41 ms / max 62 ms (valid T4 evidence, probe workload not app); `npm run gate:cpu` reads the platform's own `cpuTime`/`outcome` back and asserts a page-like load (p50 ≤ 10 ms / p95 ≤ 50 ms) *and* that a burn is caught |
| password hashing | bcrypt cost 10 ≈ 100 ms CPU (native PHP) | **measured in workerd**: bcryptjs cost6=22 / cost8=43 / cost10=93–104 / cost12=679 ms CPU → all pass on Free; `$2y$`⇄`$2b$` parity **verified both ways** vs PHP 8.3; WASM bcrypt blocked (`WebAssembly.compile` disallowed). Policy: keep bcrypt (bcryptjs) on the login-only path; native PBKDF2 (≤100k iters, measured 22 ms) = strict-10 ms fallback pair |
| D1 queries / invocation | 50 | eager-load flattening is the defense; `report` flags routes trending over budget |
| D1 rows written | 100k/day (hard-enforced since 2026-09-01) | cookie session driver = **zero** session writes; throttle only sensitive routes (Fortify-style), never blanket |
| D1 rows read | 5M/day (hard-enforced) | indexed lookups only; no full scans on hot paths |
| D1 storage | 5 GB/account, 500 MB/db | fine for small/medium apps |
| Object storage | R2 free: 10 GB-month, 1M Class A, 10M Class B, free egress — but R2 asks for a payment method | the `Storage::` facade uses **R2 when the app binds it**, else the **D1 blob store** (one row per object in `lw_blobs`; 500 MB/db, 2 MB/row → 1.4 MB per object with headroom). A blob write = 1 D1 row write, a blob read = 1 row read (100k writes/day, 5M reads/day). The build names the store it picked and fails loud when the app binds neither R2 nor D1 |
| Durable Objects (SQLite) | free: 100k req + 100k row writes/day | locks / atomic counters can stay free-tier |
| Queues, Containers | Queues: limited free tier (10k ops/day); Containers: **Paid only** | the compiled D1 job queue needs no queue binding; a port or schedule producer may use the free-tier Queues; the PHP/container rung stays Paid-later |
| Requests | 100k/day (error 1027) | static assets don't count |

## 1. Enablers (land first — everything else rides on these)

### 1.1 Build-time manifests (boot the real app at build)
- `config` → frozen dump → `config.generated.mjs`
- **Container graph** → dumped-container (Symfony pattern): `getBindings()` + reflection of
  constructors → static instantiation plans + FQCN registry; `make($string)` → registry lookup
- Providers → `services.php` / `packages.php` (already produced by Composer)
- Events → listener map (sync listeners compiled via 1.2)
- Middleware groups + priority → ordered pipeline dump
- Translations → per-locale dumps; plurals via `Intl.PluralRules` (parity-checked)
- Schedule → cron manifest; the expression is converted to the event's UTC instants (the cron-trigger note in §8b covers the why and the three strategies). Delivery is adapter-later; the manifest is emitted now
- Morph map / casts inventory / pivot tables → extends `tools/model-dump.php`

### 1.2 Class compiler (controllers → general classes)
- Compile **any reachable class** from compiled roots (routes, listeners, jobs, middleware):
  services, actions, form requests, rules, mailables, notifications
- Support: `$this`, constructors (resolved via 1.1), typed/readonly props, static calls inside
  the compiled universe, traits/inheritance/interfaces, union/nullable types, defaults,
  spread/variadics, closures, generators
- `enum`: **recognized as a class-like declaration** (discovery, `Foo::class`, and its own
  `const`s fold — audit #701), but an enum **case** is not a scalar in PHP
  (`ReflectionClass::getConstants()` hands back an instance, `tools/constants-dump.php` drops
  it), so a bare `State::ACTIVE` read fails loud (`LW002`) instead of inlining a string;
  `State::ACTIVE->value` / `->name` / `::cases()` belong to a port
- Output: one module per class + `classes.generated.mjs` registry (`new $x` / `make($x)`)
- Multi-verb URIs: a URI compiles its primary GET/POST handler *and* any extra verb
  (separate module, e.g. `login--post.mjs`) — a `GET /login` view snapshot plus a
  `POST /login` controller coexist; PUT/PATCH/DELETE compile the same way. OPTIONS is
  not compiled (the platform answers the CORS preflight) → the build fails loud
- Compiled controller subset: scalar params + `Request`/FormRequest injection, model
  chains (`find`/`findOrFail`/`all`/`where`/`whereIn`/`create`), Eloquent writes
  (`fill`/`save`/`delete`/`forceDelete`/`restore`, `$model->attr = ...`), views,
  `session()`/`old()`/`csrf_token()`/`csrf_field()`/`method_field()`/`request()`/`auth()`/`Auth::*`,
  `response()`/`response()->json()`, `Cache::*`/`Hash::*` facades, class constants
  (`RouteServiceProvider::HOME`), `ValidationException::withMessages()`.
  `$this` is the instance: the helpers the route method **reaches** (`$this->helper()`,
  directly or through another helper) are compiled into the handler's instance object
  (`__self`), so `$this->resolveProfile($request)` works and a helper's own parameters,
  model type-hints and views are handled like the route method's. A `$this` call to a
  method the class does not declare still fails loud (LW002), and a controller with a
  **constructor** fails loud when it has a reachable helper — the edge has no container,
  so the instance would be half-built rather than merely different.
- Compiled **view** surface: `@error`/`$errors` (the session's ViewErrorBag is shared
  into every view, exactly like `ShareErrorsFromSession` — the compiled `@error` block
  reads `$errors->getBag('default')`), `@method`/`method_field()`, `unset($a, $b)` (a
  plain variable becomes `undefined`; `isset()`/`??` follow; an element unset is
  refused), `session('k')` (the KEY — the bare form is the store), and Carbon's
  `->copy()->locale('id')->translatedFormat('j M Y')` on a model date. The bag answers
  the vendor's own surface: `$errors->first('email')`, `has`/`hasAny`/`missing`,
  `any()`/`count()`/`isEmpty()` and `$errors->default` walk `ViewErrorBag::__call()`/
  `__get()` — that is, **the `default` bag** — and a named bag is only visible through
  `$errors->getBag('login')`; `(string) $errors` is the default bag's JSON and
  `json_encode($errors)` is `{}` (the bags are protected in PHP). The same limit PHP
  has: a second bag never shows up in the bare calls.
- FormRequest: the app's own **hooks** — `prepareForValidation()`, `authorize()`,
  `validationData()`, `withValidator()`, `after()`, `passedValidation()` — **are compiled**:
  the build discovers FormRequests recursively under `app/Http/Requests` (PSR-4
  subdirectories included, `tools/event-dump.mjs`) and compiles the class like any other
  app class; the runtime's lifecycle calls those methods in Laravel's order, so a hook's
  outcome is Laravel's (`authorize()` that denies answers 403 — a `Gate::allows(...)`
  policy check compiles with its policy metadata — a `withValidator()`/`after()` failure
  answers 422, `passedValidation()` runs after the rules pass). `authorize()` that only
  returns `true` is the parent's own answer and needs no declaration (`return false;` or a
  condition stays a hook). The `validator()` hook stays refused (the edge has
  one validator factory, so the app's would never run — LW003, `tools/formrequest-dump.php`),
  and `rules()`, `messages()` and `attributes()` are checked with a source allowlist before
  evaluation: request/user state, build-clock/env/config reads, model/helper calls, non-`Rule`
  static calls and arbitrary object construction (`$this`, `$request`, `auth()`, `Auth::`,
  `app(...)`, `config()`, `date()`, `now()`/`today()`, `session()`/`Session::`, `User::where()`,
  `new Foo()`) are refused (LW003). Literals, arrays, operators and Laravel `Rule::*`/`Rules\*`
  factories with literal arguments still compile; after evaluation only an
  `Illuminate\Validation\Rules\*` object may be stringified (a custom stringable
  reaching normalize is refused, so its `__toString()` never runs at build time);
  without the guard `unique()->ignore($this->user()->id)` would bake a `NULL` at build time. Static methods plus a
  controller-side check compile; a custom validator needs a port. A route that a **port**
  owns is not transpiled at all (the port answers every verb), so it never reports a
  controller skip.
- App config: `config('group.key')` compiles only when the group is declared in
  `registry.json` `"config"`; the build refuses a LITERAL compiled `config()` key
  the runtime dump cannot answer (the dump is a flat map of dotted paths and
  `rt.config()` answers only an exact own key). A **computed** key
  (`config('app.' . $x)`) cannot be checked at build time: the edge answers the
  dump's value, or the caller's default when there is one, or throws
  `config: missing key … with no default` — never a silent `null`.
- Everything else fails loud (never a wrong compile)
- FormRequest: static `rules()`/`messages()`/`attributes()` are dumped at build time for
  every FormRequest (including PSR-4 subdirectories, discovered recursively) and
  compiled into the handler — the request is validated *before* the method body and
  `validated()` returns the ruled attributes; a failure answers like Laravel's
  `failedValidation()` (302 + flash for a web form, 422 for JSON). The app's hooks compile
  (see above); only the `validator()` factory stays a build error (the edge has one
  factory, so the app's would never run)
- Out-of-subset class body → per-class build error (never a wrong compile)

### 1.3 Shadow harness (the proof machine)
- Boot the **real app** (PHP 8.3 + sqlite) and the **compiled worker**; diff
  status/headers/body byte-wise over a request matrix (routes × fixtures)
- Runs in CI. New features must shrink the uncovered list, not just add green unit tests
- This makes "compiled 1:1" measurable instead of vibes
- First oracle-backed E2E: `kernel/tests/login-flow.test.mjs` drives the **Breeze login
  flow** (guest redirect → CSRF bootstrap → failed validation → `attempt` → session
  regenerate → `intended` → logout → 422 JSON) through the compiled kernel and diffs it
  against `tools/php-login-flow-oracle.php` (real PHP 8.3 + the fixture app): status,
  header set, `Set-Cookie` names/attrs, session rows and payload, JSON bodies, Symfony
  redirect HTML bytes — all 1:1.
- **The general harness** (`shadow/run.mjs` + `tools/php-shadow-oracle.php`): a scenario
  file lists the request steps; the oracle replays them through the real app (the app's
  own migrations, a dedicated sqlite file, a cookie jar, the CSRF token read back out of
  the session row) and the harness replays the same steps through the compiled worker
  from a *copy of the same database*. It diffs status, the header set and the body
  bytes, and reports four verdicts: **byte-identical**, **shape-verified** (a step may
  declare `shape: "<regex>"` for a body that is random by construction — a bcrypt
  digest; both sides must match the shape), **documented divergence** (a step may
  declare `expect: 'diverges'` with the reason — e.g. Laravel's default error page is
  a framework asset) and **unexplained** (a failure). `npm run test:shadow -- --app <app-root>`.
  Measured on the construct-coverage app: **20/22 byte-identical, 1 shape-verified, 1
  documented divergence, 0 unexplained** (22 steps over all 11 app routes, incl. the
  JSON error path and the object store — the compiled side writes to the D1 blob
  store, the real app to the local disk, and both read the object back); on the
  Breeze-shaped fresh app: **16/16 byte-identical, 0
  unexplained** — the login flow, the guarded dashboard, the post list/detail, the
  nested API resources, the welcome/login snapshots and the FormRequest lifecycle
  (the four `/hooked-request-demo` steps: the hooks run, `withValidator()` and
  `after()` each refuse the flag with their own 422, and `authorize()` denies with
  the 403 — `shadow/scenarios/fresh-app.mjs`).
- The oracle is hardened against a step that explodes (M34): nothing but its JSON
  may reach stdout (`display_errors=0` + an output buffer), it runs with
  `app.debug=false` (whoops prints the debug error page and exits, which would
  destroy the result), and a step whose error page fails still gets a response
  instead of losing the run. The harness mirrors the worker exactly: an
  uncaught error is rendered the way Laravel renders it (the exception branch of
  `kernel/http.mjs` - the app's `errors/500` page, or the status-only stub when
  the build compiled no view; a JSON request gets `{"message":"Server Error"}`),
  and only a render that *itself* fails escapes the worker, where the platform
  answers the plain-text 500.
- A step may use the cookie jar (`jar: true`) or not (a separate visitor). A
  *snapshot* is a static asset, so its fair comparison is a guest request. The scenario file is picked up by the app's directory name
  (`shadow/scenarios/<app>.mjs`) or passed with `--scenarios`.
- A step may declare `expectBody` (a string the body must contain). It guards the
  *vacuous* match: if both sides are broken the same way (a route that does not
  exist answers 404 on both), the bodies agree and the step would pass without
  proving anything.
- The harness found six real divergences, all fixed: the compiled `response()` had no
  `content-type` (Symfony's `text/html; charset=utf-8`); the compiled responses had no
  default `Cache-Control: no-cache, private`; the compiled model timestamps used the
  wall clock instead of the request clock (so a frozen-clock write carried a different
  `created_at` than the PHP side); the compiled `auth.basic` challenge was
  `Basic realm="Basic"` instead of Symfony's `Basic`; the compiled error body was
  plain text instead of Laravel's HTML error page; and the compiled side answered a
  request without credentials as if it were authenticated.
- The harness also caught three bugs in *itself* (a session leaking between steps, a
  cookie jar sent on every step, and a jar replaced by a step that did not use it) —
  the kind of bug that would have produced false confidence — and one more in the
  compiled side: route middleware ignored Laravel's `$middlewarePriority` (where
  `Authenticate`/`AuthenticatesRequests` sorts before `ThrottleRequests`), so a
  guest redirect consumed throttle slots and the third request answered 429 instead
  of 302. Fixed: `tools/route-meta.php` exports the booted router's resolved
  middleware order and `kernel/http.mjs` runs auth/guest before throttle
  (`tools/tests/route-meta.test.mjs`, `kernel/tests/http-audit.test.mjs`).
- **CI:** the oracle parity needs a real Laravel app, so the `test` job (no app) *skips*
  those tests — the report says "skipped" with the reason. PHP is present in `test`;
  it is the app that is absent. The `parity` job creates a fresh Laravel app, points
  `LW_LARAVEL_APP` at it and runs the oracle parity for real (auth, cache, csrf,
  session, rate limiter); the two route-level parity tests (the 11-step web
  pipeline and the Breeze login flow) need the fixture app's routes and run
  against it locally.

### 1.4 Runtime completeness (corpus-driven, continuous)
- Arrays (ordered maps) — done; references → cells; int64 → BigInt discipline + overflow fail-loud
- Loose-compare tables, string coercion, float→string formatting (corpus grows)
- `preg_*`: PCRE→JS translation layer; exotic constructs fail loud per pattern
- `mb_*`/`Intl`, `json_*`, HTML helpers, `url`/`parse_str`/`http_build_query` (the parse_str bag lives in `kernel/php-bag.mjs` and is shared with the multipart parser), `ctype`, `filter_var`
- `ob_*` output buffering, header/status semantics
- Generators / fibers-lite: JS iterators / async mapping with declared edges

### 1.5 Tooling

- The **packaging gate** (`tools/pack-smoke.mjs`, `npm run test:pack`): it packs the
  repo, installs the tarball into an empty project and runs the *installed*
  toolchain against a real Laravel app (the CLI build, the compiler import, the
  shadow harness). The published file set is proven, not assumed - a file missing
  from `package.json#files`, an undeclared dependency, or a dependency Node cannot
  resolve from the installed package fails the gate. The CI e2e job installs the
  tarball (not the workspace) for the same reason.
- `npm run audit:constructs` (`tools/construct-audit.mjs`): probes every construct in `tools/constructs.json`, prints the compile / fail-loud / build-level split and the facade coverage, and writes the table into this document between its markers (`--check` fails when the table is stale)
- `npx laravel-workers deploy`: build → (D1) → (deploy) with `--plan` (zero-mutation preview; `--check` adds read-only D1 lookups), D1 create/reuse, schema guard (including `d1 execute` via a throwaway config bound to the resolved UUID), state, and exit codes `2` usage/config/state · `1` build/Cloudflare · `0` success. `wrangler.jsonc` edits go through `tools/jsonc.mjs` (comments/trailing commas preserved, re-parsed after edit), `lw-state.json` is read/written by `tools/lw-state.mjs`, and a Cloudflare account guard (`tools/cloud-account.mjs`) resolves the account Wrangler will use (config pin → env → the sole `whoami` account, never guessed among several) and fails closed on a mismatch before any D1/deploy action unless `--allow-account-change` is passed.
- `npx laravel-workers status` / `doctor [--cloud]`: read the recorded deploy state strictly; `doctor` preflights PHP/vendor/APP_KEY/wrangler/auth without deploying, compares the current Cloudflare account with the recorded one (offline `status` shows the recorded account only), and labels a state without a deploy timestamp as recorded rather than deployed.
- The npm tarball excludes `tools/tests/` and `tools/pack-smoke.mjs`. The `LW_BUILD_BIN`/`LW_WRANGLER_BIN` seams are active only when both fake fixtures exist in the package tree, so they are inert in an installed tarball.
- `npx laravel-workers build --scaffold`: emit stub ports for every route that needs one (each answers 501 until implemented)
- `npm run test:shadow` (or `npx laravel-workers shadow --app <root>`): run the 1.3 harness locally (real PHP app vs compiled worker)

## 2. HTTP surface

| Area | Full target | Notes |
|---|---|---|
| Request | input/query/post/json/headers/cookies/files (multipart subset)/ip/fullUrl/is/route/validate | dot paths (`kernel/php-bag.mjs` is the PHP *variable-registration bag* both bags are built with: plain keys, `a[b][c]` nesting, `a[]` append, duplicate-scalar last-wins, list promotion — and every key written as an OWN property, because a key the client sent (`__proto__`, `constructor`, `prototype`) is ordinary DATA in PHP and mutating an inherited slot would reach Object.prototype for the whole isolate (`kernel/own-key.mjs`). The multipart parser registers a part's name through the same code (`rfc1867.c` -> `php_register_variable_ex()`), so `a[b]` in a form field and in an uploaded file's name both nest like PHP — verified against the PHP 8.3 SAPI and `parse_str`); request cookies are parsed off `Cookie:` and decrypted before StartSession; the `InteractsWithData` accessors (`boolean`/`integer`/`float`/`string`/`filled`/`isNotFilled`/`missing`/`hasAny`/`only`/`except`) are implemented — `string()` models `Stringable` as a plain string (method chains are not transpiled yet); `old()`/`user()`/`session()` hang off session/auth |
| Response | json/make/view/download(stream)/file; redirect→route/away/back/intended; `with/withErrors/withInput`; cookie queue; headers | `back()` needs session; `intended()` compiled (M20) |
| Middleware | groups (`web`/`api`), route params (`throttle:60,1`, `can:`), sorting, terminable | compiled pipeline. Resolved middleware comes from the booted app (`tools/route-meta.php`): provider group/alias definitions, `Middleware` bootstrap `append`/`prepend`/`remove`/`replace`, and controller `HasMiddleware`/`#[Middleware]` are honoured; any resolved class outside the compiled set fails the build (a partially-expanded web/api group names the refusal). A middleware the rung cannot compile (a URL-locale resolver, a response cache) is answered by a **middleware port** (`registry.json` → `middlewarePorts` → `ports/<slug>.mjs`): it runs BEFORE the route's handler on the same `ctx` — `null` continues, a response short-circuits — and a `ctx.locale` it resolves becomes that request's `app.locale` (Laravel's per-request `App::setLocale`), so a compiled controller behind it translates `__()` in the URL's locale. A route with no request-time handler behind a middleware port is refused at build time: a snapshot is served by the asset bundle before the Worker, so the port would never run |
| Route-model binding | implicit/explicit/scoped/nullable | `{param:field}`, `scopeBindings()`, `withoutScopedBindings()` and `withTrashed()` come from the booted router (`tools/route-meta.php`); scoped binding checks the parent model declares the matching relation (`Str::plural(Str::camel(param))`) and queries through it, refusing a missing or wrong-typed relation at build time (LW003) |
| Routes (the scan) | `Route::get/post/put/patch/delete/options/any/match/query`, `view`/`redirect`/`permanentRedirect`/`fallback`, `resource`, `resource`'s `->where([...])`, groups (`prefix`/`name`/`middleware`, and the `where` attribute in both shapes), `->where($param, $expression)` / `whereNumber`/`whereAlpha`/`whereAlphaNumeric`/`whereUuid`/`whereUlid`/`whereIn` in every chain position (after the verb, as `Route::where([...])->get(...)`), `require` chains, `bootstrap/app.php` `withRouting()` (`web`/`api`/`apiPrefix`), a provider's `Route::group(base_path(...))` | the scan keeps DECLARATION order (Laravel's first-match precedence) and maps the non-verb helpers to what `route:list --json` prints (`view` → GET|HEAD + `Illuminate\Routing\ViewController`, `redirect`/`permanentRedirect` → `Router::$verbs` + `Illuminate\Routing\RedirectController`, `fallback` → GET|HEAD on `{fallbackPlaceholder}`, `any` → `Router::$verbs`, `match([...])` → uppercased + HEAD when GET is present, `query` → QUERY); a helper the scan cannot read is reported through its `notes`, never dropped. Binding-field suffixes in the URI (`{post:slug}`) are stripped to Laravel's canonical URI, and `build.mjs` matches every scanned route against the booted router's metadata (`tools/route-meta.php`) by verb+URI+domain; a missing match fails the build. **Not served by the edge** (PHP answers 200, the edge 404): the FRAMEWORK routes a route file cannot declare — the health route (`health: '/up'`; `ApplicationBuilder::withRouting()`, reported with a note naming the URI) and `storage/{path}` (`FilesystemServiceProvider::serveFiles()`); vendor/package routes (sanctum, livewire, …) are outside every source scan and the note says to declare the ones the edge must serve in `registry.json` (static/ports/ignore). A requirement travels with its route: the scan prints it as `wheres`, `build.mjs` copies the map onto the route table entry, and `kernel/router.mjs` compiles it in Symfony's place (`getRequirement()` replaces the default class). `Route::fallback()` is `{fallbackPlaceholder}` + `where('fallbackPlaceholder', '.*')`, so carrying requirements is what makes the fallback reach every unmatched path; a path PHP rejects is no longer served. Requirements are the scan's alone to carry (`route:list --json` prints none), and an expression the JS engine cannot compile — or an empty one, which Symfony refuses, so the app cannot boot at all — stops the build (§6 item 21) |
| CSRF | token in session, `X-CSRF-TOKEN`/`X-XSRF-TOKEN`, except list, SameSite | full VerifyCsrfToken semantics |
| Signed URLs | `signedRoute`, `temporarySignedRoute`, `hasValidSignature` | HMAC kernel done |
| Cookies | EncryptCookies parity, queued cookies, cookie jar | M5 parity done |
| Global middleware | `ValidatePathEncoding` first (`rawurldecode()` of the path that is not valid UTF-8 is a **400** `Malformed URL.` before the router and before the session — no `Set-Cookie` — with the app's `errors/400` view when it ships one, else the edge's minimal page, like the 405), then `TrimStrings` + `ConvertEmptyStringsToNull` replayed on the same bags Request reads (query always; JSON body when the body is JSON, else the body), PHP's `Str::trim` character set and `Str::is` key matching; the final stack is read from `bootstrap/app.php` (`use()` replaces; `prepend`/`append`/`remove`/`replace` applied in vendor order), `->trimStrings()`/`->convertEmptyStringsToNull()` arrive as they do in `Middleware` 13.37 | a `skipWhen()` Closure or a non-literal entry refuses the build ("add a port"); anything else the app puts on its own stack (`TrustHosts`, `HandleCors`, its own class) is written to `middleware.prevented` and answers 500 naming the class; the path check is skipped when the app REMOVED `ValidatePathEncoding` from its stack (`middleware.validate_path_encoding: false`, written by config-dump) |
| **Sessions** | cookie driver (stateless encrypted payload) + D1 driver; flash rotation (`_flash.new/old`), `old()` input, error bag (`$errors`), `regenerate`/`invalidate`/`migrate`, lifetime/expiry | **byte-parity goal for the cookie payload** (encrypter + serialize subset in place); `regenerate`/`invalidate`/`regenerateToken` callable from compiled controllers (M20); **documented gap**: view-only GET routes are auto-snapshotted to a static asset the Worker serves *before* the kernel, so they run no session middleware (e.g. a plain `GET /login`) |
| Rate limiting | `throttle` middleware full; `RateLimiter::for()` compiled | D1 `database` store (M18); `increment` uses conditional writes with retries and fails loud if contention exhausts the budget (never a guessed counter). Fixed-window D1 middleware grants admission and charges unconditional counters together; if admission cannot be decided within its retry budget it fails closed with the normal 429, not a 500. Limits with an `after()` callback charge after the response |
| **Auth** | session guard full API (attempt/login/logout/once/validate/user/id/check/guest), remember-me recaller cookie + rotation, Eloquent + database providers, auth events, `auth`/`guest`/`can`/`password.confirm` middleware, `Auth::viaRemember`; a **driver the app registers itself** (`Auth::extend('seal', fn)` — a closure the rung cannot run) is answered by the app's own JS: `registry.json` → `guards` → `ports/<slug>.mjs` (`PortedGuard`, kernel/auth.mjs) | compiles on top of Sessions above; the provider's generated model gets the `Authenticatable` trait applied at kernel boot (`resolveAuthConfig`). A guard port answers `user(ctx)` (required) + optional `validate`/`login`/`logout`/`userById` and receives `{request, guard, driver, config, app:{config, db, models, env, session, cookieJar}}`; `user()` is memoized (at most one port call per guard per request, so a one-time token is not consumed twice) and `setRequest()` (guard reuse) drops the resolved user. A method the port does not export fails loud, never "no user". An UNPORTED non-session driver refuses the **build**, naming its own driver and the port to add — it would otherwise answer a guarded route for an unauthenticated request |
| Auth flows (Fortify-shaped) | login/register/logout/forgot/reset/verify as **compiled controllers**: validate → attempt → regenerate → intended; reset tokens in D1; mail delivery flagged *adapter* (flow compiles now) | throttling via Rate limiter; validate → attempt → regenerate → intended all compile (M19/M20) |
| Sanctum | personal access tokens (D1), abilities + middleware; SPA cookie mode last | |
| Localization | `__()`, `trans_choice`, `@lang`, locale switch mid-request | rides on 1.1 dumps |

## 3. Validation

- ✅ `Request::validate` / `validateWithBag` (M19): compiled to an awaited kernel-validator
  call (`rt.request().validate(...)`, D1 passed for `unique`/`exists`). Failure → 302 back
  (Referer → flashed previous URL → `/`) with flashed `errors` + `_old_input` (minus
  `Handler::$dontFlash`), or 422 JSON for `expectsJson`; json session serialization only
  (the `ViewErrorBag` `serialize()` path fails loud — the render failure rejects the
  promise, it is never downgraded to a 500 body).
- ✅ `ValidationException::withMessages([...])` (M21): a compiled controller throwing it
  becomes `rt.validationExceptionWithMessages(...)` and rides the same 302/422 path; the
  kernel's `ValidationException` is the same module instance, so `instanceof` holds.
- ✅ `$attributes` display names (T10): `getDisplayableAttribute` parity — exact concrete key,
  primary wildcard key, wildcard patterns (one dot-free segment per `*`, safe for punctuation
  like `-`/`:`), PHP-truthiness fallthrough (`''`/`'0'`/`null`), raw name for implicit
  wildcard fields, and the `Str::snake` + `_`→space fallback. Custom messages support
  `field.rule`, `rule`, `field`, and wildcard keys, replace `:attribute`/`:ATTRIBUTE`/
  `:Attribute`, and resolve size-rule array messages by attribute type
  (`numeric`/`array`/`string`) with wildcard arrays indexed by rule name; an empty custom
  message is kept (Laravel's `is_null` check). Attribute/message translations are unwired.
- `Validator::make` + custom messages are accepted by the runtime entrypoint; the
  display-name/`attributes` path is now wired (see above).
- ✅ FormRequest lifecycle (authorize, rules, messages, attributes, `prepareForValidation`,
  `validationData`, `withValidator`, `after`, `passedValidation`) — **compiled**, not a port:
  `compiler/runtime/rt-from-context.mjs:619-714` drives Laravel's order and the compiled class
  extends `kernel/form-request.mjs` (see `COMPILED.md:127-141`). FormRequests under PSR-4
  subdirectories are discovered recursively (`tools/event-dump.mjs`), and `authorize()`
  compiling `Gate::allows(...)` carries the policy metadata.
- ✅ Rule-string matrix (batch #12/#179-#185): the string form is split with a plain `explode('|')`
  exactly like `ValidationRuleParser::explodeExplicitRule()` (a pipe inside a regex really splits and the rule
  then fails loud as `BadMethodCallException`), an ARRAY element is kept whole, and every rule name the vendor
  has is implemented (`base64`, `ulid`, `contains`, `doesnt_contain`, `in_array_keys`, `max_digits`,
  `min_digits`, `prohibits`, `extensions`, `uuid:v` with versions/nil/max, ...) — 89 differential cases, 0 diff.
  The build refuses (`LW002`) a rule the edge cannot honour (`active_url`/`mx_record` DNS, `encoding`,
  `current_password`, `Validator::extend()` names), naming the rule and the field, at both
  `$request->validate(...)` and the dumped FormRequest rules. `mimes`/`mimetypes` compile for the image
  formats the edge can sniff from the file HEADER (jpg, jpeg, png, gif, webp, avif, heic, heif) and stay loud
  for any other parameter (pdf, svg, docx, bmp), because finfo's answer for those is not a header the edge reads.
- ✅ Rule-value semantics (batches #33/#34): the per-rule predicates were re-derived from the vendor
  and differentially fuzzed against PHP 8.3 + vendor 13.37 — `integer` is `filter_var(FILTER_VALIDATE_INT)`
  (a boolean casts, a leading zero fails, the 64-bit range holds) with `integer:strict` → `is_int`;
  `date` is `strtotime()` AND `checkdate(date_parse())` (an impossible calendar day fails even though a JS
  `Date` rolls it over, `d-m-Y` and hour 24 pass even though a JS `Date` refuses them); `email` is egulias'
  RFCValidation (UTF-8 and dotless domains, a quoted local part, a bracketed literal); `regex:`/`not_regex:`
  translate PCRE's `$`/`\Z`/`\z`, the `D`/`A`/`S`/`X`/`J`/`n` modifiers, a leading class `]` and the
  `notregex` alias, and a pattern PCRE cannot compile answers FAIL for `regex` / PASS for `not_regex`
  (`preg_match() === false` → `false < 1`). Coverage: 1107 regex cases and 241 rule-value cases, 1 remaining
  divergence (PCRE's byte semantics without `/u`, §6) and 1 pathological date string (`'02026-02-28'`).
- ✅ Rule objects compiled via 1.2; nested + wildcards (kernel + `$attributes` display names above).
- ✅ Failure messages, interpolated (batch #670–#675, 2026-11-03): the rendered LINE, probed against
  PHP 8.3 + 13.37 with the framework's own `lang/en/validation.php` loaded into an ArrayLoader
  (22 cases, 13 differed before). `getAttributeType()` reads `$numericRules` AFTER
  `shouldBeNumeric()` appended the current rule, so `{a:1,b:2}` with `gt:b` is
  `validation.gt.numeric` — "greater than 2", not "greater than 2 characters" (a numeric-looking
  STRING value counts too: `{a:'1',b:2}` `gte:b` is the numeric line); `present` on an absent field
  reports `validation.present` ("must be present"), not the `required` sentence;
  `present_unless`/`missing_unless` go through `replaceMissingUnless()`'s `:value` — the displayable
  value of the second parameter, null → `empty`, bool → `true`/`false` — while `required_unless`
  keeps `:values`; and `gt`/`gte`/`lt`/`lte` put `getSize($attribute, $comparedToValue)` in `:value`
  (`replaceGt()`), so a non-numeric `a` against the field `b=2` reads "greater than 1 characters"
  (mb_strlen of `'2'`), not "greater than 2 characters".
- A date comparison PARAMETER is a Carbon parse: `before`/`after`/`before_or_equal`/
  `after_or_equal`/`date_equals` read it through `getDateTimestamp()` → `Carbon::parse()`. The kernel
  reads the same grammar: `now`/`today`/`tomorrow`/`yesterday`, `HH:MM[:SS]`, `@<timestamp>`, the
  compact digit runs, the absolute shapes **and** the relative/named shapes — a weekday (`monday`,
  `next friday`, `last monday`), a month name (`june`, `5 june`, `june 5`), `noon`/`midnight`, `3pm`,
  `+3 days` / `-3 months` / `2 weeks ago` / `next week` / `last month`, `first day of january`,
  `last day of this month`, and the single-letter military zones. `phpRelativeTimestamp` applies PHP's
  own field setters left to right to `now` (UTC), which is what makes `noon tomorrow` TOMORROW 00:00
  ("tomorrow" resets the clock) while `tomorrow noon` is tomorrow 12:00. Probed on PHP 8.3 with a
  frozen `now` (`Carbon::setTestNow`): the 27 `before:<token>` cases that used to diverge (all PASS in
  PHP, all FAIL in the kernel — a **false rejection of valid input**) now match, and a wider sweep of
  81 tokens × 5 rules (405 verdict cells) is **0 divergent**. A word PHP refuses (`tonight`,
  `new year`, `in 2 days`, `tues`, `thurs`) stays unreadable and compares against 0, exactly as
  before. Declared residual: a relative word resolves in the **app timezone**, which the edge fixes at
  UTC (§11); an absolute parameter is the same instant PHP answers either way
  *(escape: write the parameter as a literal date, or as a field name — both are faithful)*.
- Failure flow parity: redirect back + errors bag + old input ✅ (M19); API path: 422 JSON
  shape parity ✅ (M19)

## 4. Data

- Query builder: unions, subqueries, `whereExists`/`whereColumn`, `when`/`unless`, `chunkById`,
  `cursor`/`lazy`/`lazyById`, JSON path operators (D1 json1), `insertOrIgnore`, `upsert` variants,
  `updateOrInsert`, `increment`/`decrement`, raw expressions; non-sqlite SQL fails loud
- Eloquent: fillable/guarded semantics, all casts (incl. custom cast classes via 1.2), classic
  accessors/mutators (`getFooAttribute`/`setFooAttribute` + `$this->attributes`),
  `$appends/$hidden/$visible`, serialization with ISO-8601 date parity, collection semantics,
  `sole`/`upsert`/`firstOrNew`/`firstOr(create)`/`updateOrCreate`, refresh/touch
  - `fillable`/`guarded` are dumped at build time (`tools/model-dump.php`): `fill()` follows
    Laravel — a totally guarded model (`$guarded = ['*']`, the default when neither list is
    declared) throws `MassAssignmentException`, another unfillable key is dropped, and
    `forceFill()` bypasses the guard.
  - Global scopes other than `SoftDeletingScope`, model event listeners/observers,
    `$dispatchesEvents`, modern `Attribute`-returning accessor/mutator methods and classic
    mutators that cannot compile fail the route build (LW003); the compiled model does not
    silently skip them.
  - `hashed` cast (T9): applied at set-time like `HasAttributes::setAttribute`, using
    PHP 8.3 `password_get_info` semantics — a full `$2y$NN$` digest with cost ≤ configured
    rounds passes through; `$2a$`/`$2b$`/truncated `$2y$` are treated as plaintext and
    re-hashed; argon2 or cost > rounds throws
    `RuntimeException("Could not verify the hashed value's configuration.")`; null stays
    null; mutators take priority. `makeSync` emits `$2y$` with rounds baked from
    `hashing.bcrypt.rounds` (default 12). Cost 12 costs ~679 ms CPU on Workers — it matches
    Laravel but exceeds the nominal Free 10 ms budget; keep it on login/reset paths only.
- Relations (full matrix): hasMany/hasOne/belongsTo + **belongsToMany** (attach/detach/sync/
  toggle/updateExistingPivot/custom pivot/`withPivot`), hasManyThrough, morphTo/morphMany/
  morphToMany (morph map), withDefault, inverse; eager (`with('a.b')`, constrained closures,
  `withCount/Sum/Avg/Min/Max/Exists`), `whereHas` family, `load`/`loadMissing`, lazy loading
- Pagination: length-aware/simple/cursor; **compile Laravel's own pagination Blade views**
  from vendor → `links()` markup parity
- Migrations: run at build vs sqlite → schema snapshot + generated D1 migration SQL;
  zero runtime migrations
- Seeders/factories: build-time (real Faker PHP) → SQL dump; runtime `factory()` fails loud
- Transactions: `DB::transaction` → D1 batch atomicity; interactive begin/commit fails loud
  (declared); savepoints unsupported
- Raw SQL: sqlite dialect; `DB::statement` allowed; other dialects fail loud
- Number/string helpers: `kernel/php-int.mjs` owns PHP's `(int)`/`intval()` (64-bit
  saturation, prefix and explicit-base rules) and `kernel/php-math.mjs` owns `round()` (all
  four modes, precision-14 pre-round); global `strtolower`/`strtoupper`/`ucfirst`/`lcfirst`
  are ASCII-only and `ucwords()` honours PHP 8.2 separators. Config folding refuses int
  results outside JavaScript's JSON safe range instead of writing rounded digits.

## 5. Services on the compiled rung

- Events: synchronous `Event::dispatch(new X(...))` compiles with compiled listeners
  (M39c); event-name dispatch, queued/broadcast listeners, model events/observers and
  `$dispatchesEvents` fail loud (LW003 / port).
- Hash / Encrypter: done (M5); **bcrypt = bcryptjs** (pure JS; WASM blocked by the runtime's
  WASM-compile restriction) — measured cost6=22 / cost8=43 / cost10=93–104 / cost12=679 ms CPU;
  cost tuned per route; `$2y$`/`$2b$` parity verified both ways vs PHP 8.3; native PBKDF2 fallback
  pair (WebCrypto caps iterations at 100k; 600k rejected); argon2 → fail loud / port
- Cache: the `database` store compiles to D1 (`DatabaseCacheStore`, M18 — oracle-verified incl.
  the raw `cache` rows) and backs `throttle`; any other driver fails the build for a compiled
  route using it. Controllers get a narrow facade, `rt.cache()` →
  `get`/`put`/`add`/`forever`/`forget`/`remember`/`pull`/`increment`/`decrement`/`touch`/`flush`/`many`
  over the same D1 store; other `Cache::*` call sites still fail loud; KV cache is not wired.
- Queue: `Queue::push()` fails loud (LW002); `Job::dispatch()` on a compiled job writes
  D1 `lw_jobs` and the cron trigger drains it (`LW_QUEUE_BATCH` cap default 10, clamped
  1..1000; retry/backoff metadata; terminal failure → `failed_jobs` row + delete).
  Mail: `Mail::to()->send()` compiles (M57-M60: Mailable classes, `subject`/`view`/`with`/
  `from`/`to`/`cc`/`bcc`/`replyTo`/`text`); `raw`/`html`/`queue`/`later` and dynamic view
  arguments fail loud; log/noop/resend transports wired; an unknown `mail.default` transport
  is not build-gated and throws at request time. Broadcast / Notifications delivery is not
  compiled (ports; §9). Scheduler: fail-closed metadata + cron trigger (M29).
- Filesystem: `Storage::` (`put`/`get`/`exists`/`delete`) compiles to the object store — the
  facade keeps Laravel's return values (`put` → `true`, `delete` → a bool that is `false`
  when the object was missing, `get` → the contents and a **throw** for a missing file, like
  `FilesystemAdapter::get`) — **R2**
  when the app binds it, else the **D1 blob store** (one row per object in `lw_blobs`, created
  lazily, 1.4 MB per object). The build prints the store it picked and fails loud when the app
  binds neither R2 nor D1 (no silent in-memory writes); `Storage::disk('<default disk name>')`
  compiles to that same store and a named disk fails loud LW002 (needs its own bucket).
  Mailable and job classes are compiled (M57-M63). URL/signed-URL helpers exist in the
  kernel (`temporaryUrl`/`verifyTemporaryUrl`) but no `/storage` route serves them, and
  the compiled `Storage::` facade excludes `url`/`temporaryUrl` (builder LW002).
- The helper verbs (M33): `abort_if()`/`abort_unless()` compile to the runtime helpers
  (they answer null unless they abort), `now()`/`today()` follow the **request clock**
  (the oracle freezes Carbon; the wall clock would diverge) and the `Log::` facade
  compiles to the platform log (the Workers console - the padanan for the app log file)
- The `new` expression (M34): only the **PHP built-in exceptions** compile (`new
  RuntimeException('boom')` -> an error with the same class name and message; the
  handler answers the same 500 as Laravel). An app class (`new App\Exceptions\Mine`)
  is not compiled - it fails loud with LW002, it never becomes a silent stub. The
  same goes for `throw_if()`/`throw_unless()` (they throw the given error)
- HTTP client (`Http::*`): **not compiled** — the facade is refused at build time
  (LW002 "the Http facade is not compiled at the edge"); there is no `fetch` mapping
  behind it. An app that calls `Http::get()`/`post()` stops the build until a port is
  written for that route (the edge can `fetch`, but no Http-client surface is wired)

## 6. The full mentok — compiled-rung boundary (permanent)

1. `eval` / runtime `include` of new code — unknown at build cannot compile *(escape: container)*
2. Native ext / syscalls / proc / raw sockets / threads / pcntl — no OS in sandbox *(escape: container)*
3. PCRE exotic constructs (recursion, `\K`, possessive quantifiers, `\p{..}` without `/u`...) —
   translate-or-fail per pattern *(escape: rewrite regex / port)*. The common PCRE modifiers do
   translate for `regex:`/`not_regex:`: `$`/`\Z` also match before a final newline, `D` disables
   that, `A` anchors the match, and the behavior-neutral `S`/`X`/`J`/`n` flags are dropped. PCRE
   without `/u` matches BYTES while JS matches UTF-16 units, so a non-`u` pattern that inspects a
   non-ASCII subject (e.g. `/^[^a]$/` against `é`) can answer differently *(escape: add `/u`)*.
   The same byte-vs-UTF-16 boundary applies to `urldecode()`: PHP's `urldecode` is byte-wise (a
   `%FF` is the raw byte 0xFF, the result need not be valid UTF-8), while the edge's
   `urldecodePlus` decodes a `%XX` run as UTF-8, so a non-UTF-8 byte in a query key/value becomes
   U+FFFD (`a%FFb` is `61 ff 62` in PHP, `a\uFFFDb` here). ASCII/UTF-8 input is byte-identical; a
   request that carries a raw non-UTF-8 byte percent-encoded is a declared gap *(escape: port)*.
   The request's **path** is not in that gap: `ValidatePathEncoding` semantics are applied first
   (byte-wise `rawurldecode()` + a UTF-8 check, a **400** before the router — see the Global
   middleware row of §2), so only an app that removed that middleware keeps the byte-vs-UTF-16
   approximation on its own path.
4. String-eval'd names outside the compiled universe (`make($runtimeString)` for an unknown
   class) — registry covers the compiled universe; outside → fail loud *(escape: add class / port)*
5. Precise `__destruct` / `register_shutdown_function` ordering, true streaming `flush()` —
   approximated by design, declared *(escape: container)*
6. Fibers full suspend/resume — mapped to async/await partially, declared
7. PHP 8.4/8.5-specific behavior — pinned to 8.3 oracle
8. float→string / int64 residue beyond declared tolerance — corpus grows, residue declared;
   the **int/float distinction itself** is one too: JS has a SINGLE number type, so a PHP float
   that happens to be integral (`1.0`, a REAL-column read) answers `is_int()`/`is_float()` like
   an integer (`rt.is_int(1.0)` is true where PHP answers false), and no marker is carried
   across the compiled rung
9. `extract()` / variable-variables at arbitrary depth — compiled where analyzable, else fail loud
10. Runtime `WebAssembly.compile()` — codegen disallowed by the embedder (static `.wasm` imports
    only); WASM-native crypto libs (hash-wasm etc.) are out — pure-JS equivalents stand in
    (bcryptjs measured above)
11. **The app's timezone** — `config('app.timezone')` reaches the edge: `tools/config-dump.php` dumps it, and the shared PHP date formatter (`kernel/date-format.mjs`; PHP 8.3 timezone transitions/abbreviations from `kernel/tz-abbr.mjs`, regenerated by `tools/tz-abbr.php`: 598 identifiers, 1970-2050, `Intl` fallback outside that range or for unknown/custom zone strings) renders every date in it (`format`, `translatedFormat`, `toDateTimeString`, `toDateString`, `today()`, `timezoneName`, `toIso8601String`; tokens incl. `I`/`T`/`c`/`u`/`v`/`P`/`O`; month/day names and casing default to `config('app.locale')`), while the model writes/serialises its timestamps in it (`phpDateString` writes the local wall clock, `isoDateString`/`isoUtcMicro` convert back to UTC before the `Z` - Carbon/Converter.php:442-455 - and `json_encode()`/`toJSON()` keep the microsecond fraction). Closed in M70. Calendar arithmetic is wall-clock in the zone (`addDays`/`subDays` preserve local time across DST), and a date **attribute** read too: `date`/`datetime`/`immutable_*`/`custom_datetime` casts and `created_at`/`updated_at`/`deleted_at` answer a Carbon subset (`format` with the app-timezone `date()` letters, `toDateString`, `toDateTimeString`, `toIso8601String`, `startOfDay`, `endOfMonth`, `diffForHumans`, `timestamp`, `addDays`/`subHours`/`copy`, `(string)` = the model's date format, `json_encode()` = the ISO8601 `Z` form), so `$post->created_at->format('d M Y')` compiles; `isoFormat` and the `CarbonImmutable` API are NOT implemented (a loud JS error at the edge - write a port), and the stored attribute/JSON body/binding keep the TEXT. A stored date value the reader cannot parse (a row whose column does not hold `Y-m-d[ H:i:s]`, e.g. `'02/01/2024'` under a `datetime:d/m/Y` cast) stays the raw TEXT, where PHP's `asDateTime()` raises `InvalidFormatException` (a 500): the app's own bad row is served, not invented as a Carbon - a declared silent-not-loud gap (audit #273), left to the maintainer because Carbon's parse grammar is broader than this reader (a value Carbon *can* parse but this reader cannot would be mis-thrown as a 500).

12. **The collection sort against non-BMP text** — PHP's `asort()`/`sortBy()` compare
    two non-numeric strings BYTE-wise (UTF-8), and UTF-8 order is CODE POINT order,
    while JS `<` walks UTF-16 units. The two disagree only when a supplementary-plane
    character (a surrogate pair, U+10000+) meets a BMP character in U+E000-U+FFFF:
    probed on 8.3, `'😀' > '＀'` (strcmp 1) while JS answers `'😀' < '＀'`. ASCII and
    all-BMP sorts are byte-identical; only such a pair is a declared gap
    *(escape: sort on a code-point/collation key of your own)*.
13. **The collection sort under a comparator that is not a total order** — when
    the items mix types (bool / string / float, say), PHP's comparison is not
    transitive, and the PERMUTATION is then an artifact of the sorting algorithm:
    `asort`/`sort` use an insertion sort for `n < 16` (zend_sort) and a hybrid
    merge sort above it, while JS `Array#sort` is TimSort, so two byte-identical
    comparators can land the same input in different orders. The comparison
    itself matches (see 12); only the tie-breaking of a NON-transitive comparator
    differs, and only for mixed-type input. A well-typed collection (all strings,
    or all numbers) sorts identically *(escape: sort on a single-typed key)*.
14. **The macro / `__call` surface** — Laravel's `Collection` and `Model` answer
    an undefined method through `__call` (a registered macro runs, otherwise
    `BadMethodCallException`), and `Str`/`Stringable` likewise. The edge has no
    runtime `__call`: an app that registers `Collection::macro('explode', ...)`
    at boot cannot carry it across the rung, and a call to an unknown method
    answers JS's own `TypeError: ... is not a function` where PHP answers
    `BadMethodCallException`. Compiled macros (ones the build can see) work; a
    runtime call to a method that does not exist is the declared gap
    *(escape: compile the call / port a handler)*. `eachSpread`/`mapSpread` on a
    non-array item correctly raises PHP's own `Error` (`false`/`null` are
    coerced to a one-element array first) — that part is faithful.
15. **A timestamp WRITE that cannot be read back** — `save()`/`restore()` runs
    its `UPDATE` and the kernel throws `model update affected 0 rows` when the
    statement matched nothing. Laravel answers `true` there (vendor
    `Model::performUpdate()` :1542-1550 fires `updated` and returns `true`
    without looking at the affected count), so a row that the app deleted — or
    one the UPDATE's `where` no longer matches — is a *silent* no-op in PHP and
    a loud `Error` here. Deliberate: a write that reached no row is a lost
    update, and the build's own `update` rung cannot distinguish it from a
    success *(escape: catch the error, or re-`find()` and branch)*.
16. **An empty date string is NOT "now"** — `Carbon::parse('')` (and `'   '`)
    answers the CURRENT wall clock, and so does `new DateTime('')`. The edge
    fails loud with `InvalidFormatException` instead, because that answer
    depends on the clock and the app's locale — the same reason the relative
    parser (`next monday`, `+1 day`, `02/01/2024`) fails loud (#273). A form
    that posts `date=''` is a 500 here and a timestamped-with-now row in PHP
    *(escape: default the field before it reaches the model)*.
17. **A field named like the error bag's own methods** — Laravel's
    `MessageBag`/`Validator` expose `first()`, `get()`, `has()`, ...; an input
    key with one of those names (a form field literally called `get`) collides
    with the kernel's validator object, so the compiled rung fails loud instead
    of answering the wrong value (`kernel/validator.mjs` — the guard, pinned by
    `kernel/tests/validator-hooks.test.mjs`). PHP answers normally
    *(escape: rename the field, or port the handler)*.
18. **The response object a resource hook receives** — a compiled
    `withResponse(Request $request, JsonResponse $response)` gets the response
    the runtime built: the `JsonResponse` SUBSET in item 6 above
    (`header()`/`withHeaders()`/`setStatusCode()`/`getStatusCode()`/
    `setContent()`/`getContent()`/`getData()`/`setData()`), which mutate the
    fields the worker reads. The rest of the object (`getOriginalContent()`,
    `$response->original`, the cookie bag, the Symfony header bag's full API)
    is not carried, and a call to one fails loud at request time - a build error
    for the methods the transpiler can see it does not implement
    *(escape: set the fields the subset exposes, or port the handler)*.

19. **`{param*}` is literal text, not a catch-all** — Laravel 13 has no wildcard: a route
    declared `Route::get('/files/{path*}', ...)` is *literal text* to the
    framework. Measured on the PHP 8.3 / framework 13.37 oracle:
    `Illuminate\Routing\Route::compileRoute()` on `/files/{path*}` gives
    `{^/files/\{path\*\}$}sDu` and `Matching\UriValidator::matches()` answers
    *no* for `/files/a/b/c` — the request is a 404. The kernel used to answer such
    requests as a catch-all; fix `4e95942` (2026-11-12) removed that extension, so
    the kernel now compiles `{name*}` as literal text too (`kernel/router.mjs:266-268`),
    pinned by `kernel/tests/router.test.mjs:105-119`: `match('/files/a/b/c.txt')`
    → `null`, and only `/files/{path*}` matches (with no params). The Laravel shape
    for a real catch-all is a requirement, `->where('path', '.*')` on an optional
    parameter — what `Route::fallback()` itself uses *(escape: declare that shape)*.
20. **A path with no route at all** — the Worker runs first
    (`assets.run_worker_first: true`): it returns 404 for the reserved
    `/_routes.json` and rejects encoded/decoded `..` traversal before touching
    `ASSETS`; every other unmatched path falls through to the static bundle. That
    answer is the app's own 404 page: the build writes
    `dist/public/404.html` (`tools/prerender.php --error 404` renders it through
    the framework's exception path, not through a route, so no route of the app
    can capture the request) and the scaffolded `wrangler.jsonc` carries
    `"assets": { …, "not_found_handling": "404-page" }`. Measured live before and
    after — `GET /nonexistent-route-for-404`, `docs/EVIDENCE.md` finding 2:
    `404`, **0 B** → `404`, **218 B byte-identical to `dist/public/404.html`**
    (and to the page the app's own `/errors/404` route answers). Two deliberate
    limits: the page is rendered with a synthetic `GET /` request, so a 404 view
    that prints the request path bakes that path; and the ASSETS layer has no
    `Accept` to branch on, so a client that asked for JSON still receives the HTML
    page (PHP answers JSON for `Accept: application/json`). An app that ships its
    own `public/404.html` keeps its file, and an app whose config predates the
    knob gets a DECLARED finding naming the exact line to add. A route whose
    handler the build refused (a declared refusal) is not in the include list
    either *(escape: declare the URI in `registry.json`)*. A PRERENDERED page is
    written under both spellings it is reachable as
    (`tools/snapshot-paths.mjs`): `/about` is answered from `about.html` and
    `/about/` from `about/index.html`, so neither is a 307 — PHP trims the slash
    and answers 200 for both.
21. **A requirement that cannot become a regex** — `->where($param, $expression)`
    stores the expression as given and Symfony compiles it into the path regex
    verbatim (`RouteCompiler::compilePattern()`, after `sanitizeRequirement()`
    drops an anchoring `^`/`$`/`\A`/`\z`), so the kernel does the same. Three
    cases stop the build (`build.mjs` compiles every entry's regex at build time
    and names the route): an expression the JS engine **cannot compile** (a PCRE
    construct with no JS equivalent), an expression the JS engine **compiles to a
    different meaning** (`\h` is horizontal whitespace in PCRE and the literal
    `h` in JS; also `\H`, `\v`/`\V`, `\R`, `\X`, `\Q…\E`, `\K`, `\Z`/`\G`, a
    `\A`/`\z` in the middle of the expression, a POSIX class `[[:alpha:]]`),
    and an expression that is **empty after sanitizing** (`->where('id', '')`,
    `->whereIn('id', [])`), which Symfony itself REFUSES — the app cannot boot at
    all, so it has no PHP answer to match. The alternative is the router
    compiling it on first use *inside the Worker*: a throw (or a pattern matching
    a different path) on every request that reaches the route. A requirement
    carrying a **unicode property** (`\p{L}+`, `[\p{L}\p{N}]+`, `\P{L}+`) is
    translated rather than refused: PHP compiles every path with PCRE's `u`
    modifier, so the kernel compiles that pattern with JS's `u` flag (measured:
    without it `->where('name', '\p{L}+')` became the literal text `p{L}` and
    answered the fallback for `/letters/abc` where PHP answered the route).
    Measured against a live Laravel 13.37 app: the scan's `wheres` equals
    `$route->wheres` on 50/50 (uri, verb) pairs over 26 URIs, every shape
    included (probed by `tools/tests/routes-dump.test.mjs` and the shadow
    battery); the unicode battery (`\p{L}+`, `[\p{L}\p{N}]+`, `\P{L}+`,
    `\p{Lu}+`, `[0-9]+` over ASCII/`é`/`Ж` and every rejection) is **11/11
    byte-identical** against PHP 8.3 *(escape: rewrite the expression into the
    common forms the kernel translates, or drop the requirement)*.

Everything else in Laravel's web surface: **compilable** — this document is the checklist.

## 7. Order of attack (dependency-driven)

1. **Shadow harness (1.3)** — proof machine first
2. **Manifests (1.1) + class compiler (1.2)** — unlocks `$this` / services / container
3. **Sessions + CSRF + auth core (2)** — despite the pain; tamed via cookie + D1 stores
   *(kernel layers shipped and PHP 8.3 oracle-verified — M11 `session.mjs`, M12 `ratelimit.mjs`,
   M13 `csrf.mjs`, M14 `auth.mjs`; **wiring shipped — M15 `kernel/http.mjs`**
   (`EncryptCookies → AddQueuedCookiesToResponse → StartSession → ShareErrorsFromSession →
   PreventRequestForgery → Throttle → route`, plus `auth` / `guest` / `throttle:n,m` route
   middleware), proven by an 11-step oracle scenario (`tools/php-http-pipeline-oracle.php`)
   that compares status, headers, Set-Cookie attributes, bodies and the raw session payload
   bytes per step. `throttle:n,m` now runs on the D1-backed `database` cache store (M18
   `DatabaseCacheStore`, mirrors `Illuminate\Cache\DatabaseStore` 13.37 and is oracle-verified
   incl. the raw `cache` rows); named `throttle:name` needs its `AppServiceProvider` definition
   and fails the build loud, as does `cache.driver !== 'database'`. Error views: every
   `resources/views/errors/{code}.blade.php` is compiled at build time and rendered through
   `renderErrorView` for `abort()`/HTTP errors **and for an unhandled exception** (Laravel's
   `Handler::render()` prepares every non-HTTP Throwable into a 500) when present, and an
   `expectsJson` request gets `prepareJsonResponse()`'s body (`{"message":"Server Error"}`
   outside debug); otherwise the kernel renders its minimal error responses — a
   JSON envelope for `expectsJson`/`api/*` (CSRF 419 `{"message":"CSRF token mismatch."}`,
   origin-only mismatch 403 `{"message":"Origin mismatch."}` with `/errors/403` support,
   throttle 429 with rate-limit/`Retry-After` headers) and a minimal HTML page
   (`<h1>status</h1>` + message) for other clients. Multi-verb routes
   still need a port — `--strict` fails the build
   when a route advertises an extra non-POST verb that was not compiled.
   `Auth::*` / `auth()` / `session()` / `old()` / `csrf_token()` / `csrf_field()` / `method_field()` / `request()`
   and `Request $request` injection in compiled controllers shipped in M16; single-method `POST`
   actions joined the compiled set in M17 (handler registered under `METHOD uri`); and
   `redirect()->intended()` + session `regenerate()`/`invalidate()`/`regenerateToken()` in M20)*
4. **Validation flow (3)** — rides on sessions *(shipped M19: `$request->validate()` /
   `validateWithBag()` compile to an awaited kernel-validator call; failure renders the
   Handler::invalid redirect-back with flashed `errors` + `_old_input` (minus `dontFlash`)
   or the 422 JSON shape. json session serialization only. FormRequests — including PSR-4
   subdirectories — and their hooks/`authorize()` Gate checks compile (M62); no port)*
5. **Eloquent relations + pagination (4)** — kernel is already most of the way
6. **Runtime completeness (1.4)** — continuous, corpus-driven, never "done"
7. **Auth flows + Fortify-shaped controllers (2)** — just compiled controllers once 3/4/5 exist

## 8b. The sweep plan — every Laravel 13 page to a verdict (M47+)

The sweep is **measured, not guessed**: Appendix C (MAP.md) holds one verdict for each of the
  **108 pages** of the Laravel 13.x docs — 14 ✅ (it fits), 53 🟡 (it fits with a documented
  trade; some planned as 🟡 ph2 / ph3), 29 ⛔ (N/A at the edge) and 12 🔴 (a padanan is
  required). A page without a verdict is a gap, and the docs gate fails on a gap
(`tools/docs-check.mjs`).

The milestones below close the sweep. Each one is a commit of its own (code + test + docs) and
each one answers **what** (the parity) → **why** (the Laravel semantics, probed against the
real framework) → **the evidence** (the numbers) → **what stays fail-loud** (the constructs that must
stay refused, with the reason).

| # | Milestone | The pages | What lands | The proof | What stays fail loud | Effort | Risk |
|---|---|---|---|---|---|---|---|
| M47 | the audit + the honesty fixes | — (cross-cutting) | the dispatch is Laravel's, a circular service dependency is named, the arithmetic is PHP 8's, the construct audit checks the *reason* (not only the verdict), every test file actually runs | the unit tests + the construct audit (55 constructs) | — | done | — |
| ~~M48~~ → **M57–M60, done** | the mail construct (the payload is proven byte-for-byte) | mail, notifications | the mailable class compiles (its Blade view + the data), the kernel renders the payload, the mail leaves the edge | the shadow: the Laravel `MessageSent` payload vs the kernel outbox, byte for byte | `Mail::raw()`, `Mail::html()`, `Mail::queue()`, `Mail::later()` (fail loud); an unknown `mail.default` transport throws at request time | large | high |
| M61 | the A36 audit's findings (the six surfaces the audit swept) | — (cross-cutting) | the validator's parameters (**M61a** done), the router's route resolution, the model's `save()`, the transpiler's promise leaks, the Blade runtime (`@json`/`@yield`/`@section`/`@foreach`) and the FormRequest dump's hook refusals | the unit tests + the probes against PHP 8.3 / Symfony (the route regexes, the CSV parameters) | the constructs that stay refused: the rule objects (until M62), the conditional/DB rules, the model's `fill()` without a `$fillable` (Laravel throws) | medium | medium |
| M62 | the validation: the rule objects + the FormRequest hooks | validation, requests | the `Rule::` objects are normalized at build time (Laravel's own `getRules()`), the FormRequest's WHOLE lifecycle runs in Laravel's order (`prepareForValidation` → `authorize` → the validator over `validationData()` → `withValidator` → `after` → the rules → `passedValidation`; `compiler/runtime/rt-from-context.mjs:rt.formRequest`), and `authorize()` returning false is Laravel's 403 ("This action is unauthorized.") instead of a skipped route — the hooks' bodies are compiled class methods, so `$validator->after(...)`, `$this->input(...)` and `$this->user()` work | the shadow: the 422 body byte for byte (the rule message included), the `withValidator`/`after` messages, the narrowed `validationData()` (an unlisted field never reaches `validated()`) and the 403 | the app's OWN `validator()` factory (the edge has one factory — the dump refuses it with that reason) and a rule that carries a closure (`Rule::unique()->where(fn ...)`, `Rule::forEach`) — a closure cannot run at the edge | large | high |
| M63 | the queue | queues, scheduling | the job class compiles, the producer writes the row, the D1 + cron consumer path, the build checks `triggers.crons` (a queue with no cron = the job never runs) | the shadow: the pushed payload (Laravel `Queue::fake()` vs the D1 row) | the async *execution* (a documented divergence: the job runs later, not during the request) | large | high |
| M64 | the Eloquent relations + the accessors | eloquent-relationships, eloquent-mutators | the relations compile (the eager loading is the defense against the N+1), the accessors + the mutators | the shadow: the JSON body byte for byte | the lazy relations (a collection that grows in memory) | large | high |
| M65 | the Gate's global registrations | authorization (ph2) | `Gate::define()`, `before()`, `after()`, `any()`, `none()`, `authorize()` (the 403 shape) | the shadow: the allowed/denied answers + the 403 | the policy classes the app writes by hand (the compiled policy wins) | medium | medium |
| M66 | the API resources | eloquent-resources | `JsonResource` + `ResourceCollection` compile (the wrapping, `whenLoaded`, the pagination meta) | the shadow: the JSON body byte for byte | the `with()`/`additional` meta | medium | medium |
| M67 | the collections | collections | the Laravel Collections API (the higher-order messages, the `conditionable`/`tappable` traits) | the unit tests against the real `Collection` | the lazy collections (PHP memory does not exist at the edge) | medium | medium |
| ~~M68~~ -> **done** | the integrations (ph3) | passport, sanctum, socialite, cashier-paddle, billing, mcp, ai-sdk, pulse | each page carries a verdict, the edge's share, the refusal and the port in `tools/integrations.json` (rendered below) - all eight are a PORT: the vendor package is never compiled (a service provider is vendor code), and the HTTP/D1 half the edge does have is the port's job | the docs gate: `tools/docs-check.mjs` fails when a page loses its verdict/refusal/port or the set drifts | the vendor packages themselves (a service provider is not compiled, by design) | medium | done |
| ~~M69~~ -> **done** | the hard pages (🔴) | broadcasting, images, processes, redis, reverb | each page has its verdict: `image`/`dimensions` compile (a header read) and the raster ops refuse loudly (`kernel/image.mjs`); the Redis store is a D1 table with Redis's own ttl/del/exists shapes and the server-only commands refused (`kernel/redis.mjs`); the framework's error pages (401/402/403/404/419/429/500/503) compile and render byte-identically | the shadow: 54/56 byte-identical, 1 shape-verified, 1 documented divergence (the D1 1.4 MB object cap), 0 unexplained | broadcasting/processes/reverb (each needs a runtime the edge does not have: a websocket subscriber, a child process, a fan-out server) | high | done |
| ~~M70~~ -> **done** | the app timezone | localization, helpers, eloquent | the app's `app.timezone` reaches the edge: `tools/config-dump.php` dumps it, and the shared PHP date formatter (`kernel/date-format.mjs` + `kernel/tz-abbr.mjs`, regenerated by `tools/tz-abbr.php`) renders every date (`format`/`translatedFormat`/`toDateTimeString`/`toDateString`/`today()`/`timezoneName`/`toIso8601String`, tokens incl. `I`/`T`/`c`/`u`/`v`/`P`/`O`, `app.locale` default, microseconds in JSON) in that zone from PHP 8.3's tzdata table (598 identifiers, 1970-2050; `Intl` fallback outside that range/unknown zones), with the UTC fast path and wall-clock DST calendar arithmetic (`addDays`/`subDays`, `startOfDay`, `endOfMonth`, `diffForHumans`) | the unit test: a frozen instant at `Asia/Jakarta` renders `2025-10-23 07:00:00` (PHP's own answer), `today()` is the zone's midnight, and a UTC app still renders UTC | the Carbon methods the stub does not implement (`isoFormat`, the `CarbonImmutable` API) | medium | medium |
| M71 | PHP's loose `==` in ONE place | collections, validation | `kernel/php-loose-eq.mjs` is the single definition of PHP 8's `==` as the edge meets it (`in_array()` without strict, `array_unique(SORT_REGULAR)`, `where($k, '=', $v)`): the scalar rung (`'1e2' == '100'`, `'10a' == 1` false), the null/bool rungs (`null == '0'` is FALSE), and the recursive ARRAY/OBJECT rules (`[1] == [true]`); `collections.mjs` builds its Collection-aware pair out of `makeLooseEq()` and the validator imports the plain pair for `in`/`contains`/`distinct` | the unit tests plus the 8.3 oracle, pair by pair | the validator's private scalar copy and collections' private array branch are gone; one canon, no drift | low | low |

**M61a (done, 2026-10-21)** - the kernel parses a rule's parameters with Laravel's own `str_getcsv`
(`ValidationRuleParser::parseParameters`): a **quoted** parameter (the shape `Rule::in(['admin','user'])` normalizes to -
`in:"admin","user"`) was compared with its quotes still on, so every valid value was rejected, and the dependent rules
trimmed the parameters where Laravel never trims. M62's rule objects depend on this.

**The rule of the sweep**: a page's trade (🟡) is only closed when the construct behind it
**compiles and is proven** — never by writing a nicer sentence. A construct that cannot be
answered like PHP at the edge **stays fail loud**, with the reason the operator needs (what
Laravel does, what the edge does instead, and what the working path is: a port handler, a
product, or a documented divergence).

#### The cron trigger is UTC; the app's schedule is wall-clock

Cloudflare evaluates a cron trigger in **UTC**. A Laravel event, meanwhile, is a wall-clock
expression in the app's timezone — Laravel copies `config('app.timezone')` onto every event
(framework 13.37), so `->dailyAt('09:00')` in an `Asia/Jakarta` app means 09:00 **Jakarta**,
not 09:00 UTC. The build used to copy the expression verbatim, so the trigger fired 7 hours
late, the runtime's timezone-aware filter (`kernel/scheduler.mjs` `dueEvents`) saw 16:00
local and dropped the occurrence, and the job **never ran** — with a green build and a
populated `dist/cron.json` as the only evidence.

`tools/schedule-utc.mjs` maps each expression onto the UTC instants the event actually fires
at. Three strategies, chosen per event:

| strategy | when | trigger | why it is safe |
| --- | --- | --- | --- |
| **identity** | the timezone is UTC (or unset) | the expression, verbatim | nothing to shift |
| **shifted** | the zone has a **constant** offset all year (most zones people deploy with) | the minute/hour fields moved by the offset, the day/month fields as `*` | every local occurrence maps onto exactly one UTC instant, and the runtime filter re-applies the fields the shift cannot carry (a UTC instant can land on the previous calendar day) |
| **per-minute** | the zone **observes DST**, is unknown to `Intl`, or the shifted product is too wide to spell | `* * * * *` | a fixed conversion is wrong for part of the year, and a missed occurrence is silent — the runtime filter picks the exact minute instead. Costs 1440 fires/day, so the build writes a `DECLARED` note naming the event |

The proof is `kernel/tests/schedule-utc.test.mjs`: it sweeps 14 days minute-by-minute over
constant-offset zones and asserts the UTC trigger fires **iff** the original expression is
due in the event's own timezone (`cronMatches`, the same code the worker runs), plus the
superset property for day-constrained expressions.

`src/worker.mjs` hands the dump's events to `dueEvents` with `config('app.timezone')` as the
default, because an event the dump left without a timezone still means that zone (Laravel
already copied it onto the event); the default was UTC, which by itself put every such event
hours off in a non-UTC app. Setting `->timezone('UTC')` on an event remains the cheapest way
to get a one-fire-per-occurrence trigger.

The handler contract is the runtime's, not ours: the Workers runtime calls
`scheduled(controller, env, ctx)` — the **controller** is the first argument
(`controller.cron`, `controller.scheduledTime`), exactly as `fetch(request, env, ctx)` puts
the request first. The due test therefore runs against `controller.scheduledTime` (the
instant the trigger was scheduled for), not the arrival time, and the queue drain reads
`env.DB`. Declaring it as `(env, ctx)` binds the *controller* to `env`: every `env.DB` /
`env.QUEUE` read is `undefined`, the drain answers `{ran: 0}` without touching D1, and every
scheduled job is a **silent** no-op. `kernel/tests/worker-entry.test.mjs` drives the built
entry with the runtime's real argument order and fails if the real env is not read.

The build is fail-closed for a non-empty schedule (`tools/snapshot-schedule.mjs`): the
Worker cannot run Laravel event callbacks or artisan commands, nor enforce
`withoutOverlapping`, so `schedulePolicyFindings` blocks the build unless
`registry.json` sets `scheduleExternalConsumer` (true or a non-empty reason) **and**
`wrangler.jsonc` binds a `QUEUE` producer. With both, the verdict stays a `DECLARED` gap
(naming a missing matching `queues.consumers` entry) instead of silently claiming the
events run. Removing the schedule keeps cron triggers available to drain `lw_jobs`. Deploy
(mode 2/3) validates `dist/cron.json` and merges its triggers into `wrangler.jsonc` while
keeping manual triggers.
When the schedule ships, the due event is *delivered* through the app's `QUEUE` producer
binding — the worker pushes `{name, expression, command, timezone}` onto the
`laravel-schedule` queue, and the app runtime that consumes it lives outside this Worker
(the edge triggers, it does not run artisan). With no producer binding the kernel falls
back to an **in-memory** queue that is discarded when the invocation ends, so the event is
dropped; the worker names it (`console.warn` for `wrangler tail`, and the `/__lw/cron`
answer carries `dropped: [...]` instead of claiming `queued`), and the build refuses that
configuration for a declared schedule. The cron trigger's own job drain (`env.DB` →
`lw_jobs`) needs no queue binding, so an app whose triggers only drain jobs is unaffected.

Both trigger entry points (`scheduled()` and `POST /__lw/cron`) drain at most
`LW_QUEUE_BATCH` due `lw_jobs` rows per tick (string integer env; unset/invalid = 10;
clamped 1..1000; excess due rows wait for later ticks); a terminal job failure writes
Laravel's `failed_jobs` row and removes the `lw_jobs` row.

The trigger's HTTP face (`POST /__lw/cron`) is **closed by default**: without
`LW_CRON_SECRET` in the Worker's environment the path answers `404` — the same answer a
non-existent route gives, so nothing reveals it. To fire the schedule by hand (a `wrangler dev`
session, a smoke test, an external scheduler), set the secret as a Worker secret and send it
back in the header:

```sh
npx wrangler secret put LW_CRON_SECRET     # the secret lives in Cloudflare, not the repo
curl -X POST https://<worker>/__lw/cron -H "X-LW-Cron: $LW_CRON_SECRET"
# → {"ok":true,"due":[...],"queued":[...],"jobs":{"ran":0,"failed":0}}
```

The comparison is constant-time, and the face mirrors the trigger exactly: the schedule fires
*and* the D1 job queue drains (a hand-fired cron that skipped the drain would leave `lw_jobs`
rows waiting for the next real trigger).

##### `->lastDayOfMonth()` is baked at build time

`Schedule::lastDayOfMonth()` splices `Carbon::now()->endOfMonth()->day` into the expression **every
boot** (`ManagesFrequencies.php:579-584`), so Laravel's answer changes with the month. The dump
runs at build time and writes a day NUMBER into the trigger, which the worker then keeps forever:
a build in a 31-day month ships `0 0 31 * *`, an event that never fires in February, April, June,
September or November, and a build in February ships `28`, which fires on the 28th of a 31-day
month instead of the last day. `tools/schedule-dump.mjs` says this on stderr when it happens (the
dump's stdout is the PHP oracle's byte-compared JSON, so it cannot carry a warning), and the fix is
on the app side: schedule an explicit day, or guard inside the job. The parity gate cannot see it —
the PHP oracle runs at build time too, so both sides bake the same number.

### The integrations (M68) — one verdict per page

Generated from `tools/integrations.json`; `tools/docs-check.mjs` fails when a page loses its verdict, its refusal or its port.

| page | verdict | what the edge can do | what is refused | the port |
|---|---|---|---|---|
| `passport` | **refuse** | the OAuth2 endpoints are ordinary routes: a D1 table for the clients/tokens plus the existing session + cookie layers answers authorize/token/refresh. | the Passport package itself is not compiled: its service provider binds the League OAuth2 server and a Passport facade, and the build does not compile vendor service providers - a compiled route that resolves Passport\Passport is refused (LW002) with that reason. | a port handler for the OAuth routes over a D1 `oauth_clients`/`oauth_tokens` pair; the JWT (RS256) is signed with WebCrypto and the key comes from the worker secret. |
| `sanctum` | **port** | token auth is a table lookup: the session/guard layers already exist, and `personal_access_tokens` is a D1 table with a hashed token column. | the Sanctum package is not compiled (its service provider registers the guard + the middleware); a compiled route that calls `Sanctum::` or resolves the package is refused (LW002). | a port handler that reads `Authorization: Bearer` and looks the hashed token up in D1; the SPA half already works through the compiled session guard. |
| `socialite` | **port** | the OAuth dance is two fetches (the authorize redirect and the token exchange) plus the session - all of which the edge has. | the Socialite package is not compiled (its provider classes are vendor code with a manager binding); resolving `Socialite::` is refused (LW002). | a port handler per provider: build the authorize URL, verify `state` in the session, exchange the code with `fetch`, then log in through the compiled guard. |
| `cashier-paddle` | **port** | the webhook is a route that verifies a signature and writes D1 rows; the billing portal link is a fetch. | the Cashier Paddle package is not compiled (its service provider binds the API client and the billable trait); resolving it is refused (LW002). | a port handler for the webhook (HMAC verification with WebCrypto) over D1 subscription tables, plus a fetch-based checkout link. |
| `billing` | **port** | Stripe's API is HTTPS: checkout sessions and webhooks are fetches, and the subscription state is a D1 table. | the Laravel Cashier (Stripe) package is not compiled: its service provider and the Billable trait are vendor code the build does not compile - the call is refused (LW002). | a port handler for the webhook + checkout, keyed by the worker secret; the app's own subscription model reads the D1 table. |
| `mcp` | **port** | an MCP server over HTTP/SSE is a route: the compiled rung answers HTTP and can stream a response body. | the package's stdio transport is impossible at the edge (a Worker has no child process), and the package's server class is vendor code the build does not compile - refused (LW002). | a port handler that speaks the MCP JSON-RPC over the compiled HTTP route; the tools themselves are ordinary compiled classes. |
| `ai-sdk` | **port** | the provider calls are HTTPS fetches, and a streaming answer is a `ReadableStream` response - both native to a Worker. | the AI SDK package is not compiled (its service provider binds the client and the facade); resolving it is refused (LW002). | a port handler that calls the provider with `fetch` and streams the body; the prompt/messages are compiled app code. |
| `pulse` | **port** | Pulse is a dashboard over recorded samples: a D1 table plus the compiled routes answers it. | the Pulse package is not compiled (its service provider registers the recorder and the middleware); resolving `Pulse::` is refused (LW002). | a port handler that records a sample per request into D1 and a compiled dashboard route that reads it; Cloudflare Analytics is the alternative the dashboard can query. |

## 9. The construct audit and the plan (generated)

Every construct an app can meet is listed in `tools/constructs.json` and probed against
the **real compiler** by `tools/construct-audit.mjs` (`npm run audit:constructs`). The
table below is generated: `check:docs` fails when it drifts from the code, so it cannot
rot. The invariant: a construct is either **compiled and proven** by the shadow harness,
or it **fails the build** - there is no third state (no silent degradation).

The codes: LW001–LW004 are the **intended** refusals (the operator acts on them). LW006 is
a **runtime** refusal, not a build one: every PHP-facing `json_decode()` (`rt.json_decode`,
`Collection::fromJson`, a `json`/`array`/`collection` cast, a JSON request body, the
session payload's own round-trip) goes through the PHP reader
(`kernel/php-json-ordered.mjs`), so the document's key order survives and an integer PHP
holds exactly but a JS number would ROUND stops loudly instead of answering a wrong id
(store such an id as a string, or port the route). A literal a double carries exactly
(`10000000000000000`, `2^60`) is untouched - PHP's bytes and ours agree there. LW999
is not a refusal but an **internal compiler error**: a construct that should have compiled
or refused cleanly threw without a `lw` payload. It is reported as a bug (its own code and
message), never dressed up as a user-facing LW002 - so an internal regression cannot hide
behind a build rule.

<!-- construct-audit:start -->

| Construct | The build | Note | Batch |
|---|---|---|---|
| `now()` | ✅ compiles | Carbon; the compiled side follows the **request clock** (M33) - the wall clock diverged. | M33 |
| `today()` | ✅ compiles | Carbon at midnight (UTC); the request clock again. | M33 |
| `abort_if()` | ✅ compiles | Answers null unless it aborts; the status + the message are Laravel's. | M33 |
| `abort_unless()` | ✅ compiles | The mirror of abort_if. | M33 |
| `Log::info()` | ✅ compiles | The platform log (the Workers console) is the padanan for the app log file. | M33 |
| `new RuntimeException()` | ✅ compiles | The **built-in** exceptions only; the class name + the message are kept, so the 500 matches. | M34 |
| `throw_if()` | ✅ compiles | Throws the given error when the condition says so. | M34 |
| `redirect()->with()` | ✅ compiles | Flashes into the session for the next request; the proof is the session payload + the Location. | M36 |
| `redirect()->withInput()` | ✅ compiles | Flashes `_old_input` (everything except the `dontFlash` fields). | M36 |
| `redirect()->onlyInput()` | ✅ compiles | Flashes only the named request input keys into `_old_input` (the dontFlash keys are still removed). | M36 |
| `redirect()->exceptInput()` | ✅ compiles | Flashes every request input key except the named ones into `_old_input`. | M36 |
| `redirect()->withErrors()` | ✅ compiles | Flashes the error bag in the `ViewErrorBag` shape (the M19 validation flow writes the same shape). | M36 |
| `redirect()->away()` | ✅ compiles | An absolute external URL (the compiled redirect keeps it absolute). | M37 |
| `back()` | ✅ compiles | The Referer, or the session's `url.previous`, or `/`. | M37 |
| `Str::slug()` | ✅ compiles | The PHP-exact subset (slug/limit/upper/lower/studly/camel/snake/kebab/title/contains/startsWith/endsWith/after/before/length/replace*/squish/ucfirst/ucwords/ascii/is/finish/start/random/isUrl/isUuid) - every value is verified against the real Laravel. The transliteration is portable-ascii's own table (`kernel/ascii-map.data.mjs`, generated by `tools/ascii-map.php`; `tools/ascii-map-check.mjs` keeps it honest), so `Str::ascii`/`Str::slug` are byte-identical to PHP 8.3 over the whole BMP. | M38 |
| `env()` | ✅ compiles | The build-time config dump is the padanan (the edge has no .env); only the app.* keys are mapped. | M37 |
| `data_get()` | ✅ compiles | Dot/array access on an array or an object (the `*` wildcard is not ported). | M37 |
| `tap()` | ✅ compiles | Passes the value through a closure (the closure support exists). | M37 |
| `report()` | ✅ compiles | Reports an exception to the platform log (it does not answer it). | M37 |
| `cache()` (the helper) | ✅ compiles | The helper form of the `Cache` facade (the facade compiles). | M37 |
| `cookie()` (the helper) | ✅ compiles | CookieJar::make() through the request's jar; `withCookie()` queues it and the response pipeline emits `set-cookie`. The factory form (`cookie()` with no name) still fails loud. | audit #722 |
| `session([...])` (the array form) | ✅ compiles | The array form writes many keys: `session()->put([...])`. | M37 |
| `Event::dispatch()` (an event object) | ✅ compiles | The listener is a class, so the build compiles it (the event classes + the listeners, dist/src/classes.generated.mjs). The dispatch is synchronous, like Laravel's. | M39c |
| `Event::dispatch()` (an event name) | ⛔ fails loud (`LW002`) | An event *name* has no class: the edge cannot know which listener answers, so the dispatch would be a silent no-op - dispatch the event object instead. | M39c |
| `Gate::allows()` | ✅ compiles | The policy is compiled at build time: the abilities, the guest rules, the before() hook. | M39 |
| `Gate::allows()` (the class-level check) | ✅ compiles | Laravel shifts the class name away before the ability is called. | M39 |
| `Gate::authorize()` | ⛔ fails loud (`LW002`) | It throws an AuthorizationException (a 403). The edge renders the app's own `resources/views/errors/403.blade.php` when it exists (the same as every other status error), so the working path is `Gate::allows()` + `abort(403)`. | M39 |
| `Gate::any()` | ⛔ fails loud (`LW002`) | Only `allows()` and `denies()` compile. | M39 |
| `Gate::define()` | ⛔ fails loud (`LW002`) | A closure is not compiled - the global Gate registrations stay a port. | M39 |
| `Gate::before()` | ⛔ fails loud (`LW002`) | The global Gate callbacks are not compiled (the policies are). | M39 |
| `Mail::to()->send()` | ✅ compiles | A mailable is a class: the build compiles it (the dump takes the app's Mail classes, the class compiler emits the class and the kernel's Mailable base carries Laravel's fluent surface) and the mailer sends the payload Laravel sends - the recipients, the subject and the rendered view (the mailable's data goes into the view). The byte-for-byte proof is the shadow: the PHP oracle captures Laravel's `MessageSent` event (the from/to/cc/bcc/replyTo/subject/html/text) and the harness compares those fields with the kernel mailer's outbox - all 8 fields are identical, the log line is not compared. The four methods the edge refuses on purpose (raw, html, queue, later) fail loud at BUILD time and at request time from ONE source (`ADAPTER_REFUSED`, kernel/service-adapters.mjs): raw/html build the message themselves (the edge sends a compiled mailable or a payload) and queue/later need a queue consumer the Worker does not have. | M60 |
| `Mail::send()` / `Mail::sendNow()` (a view name or dynamic first argument) | ⛔ fails loud (`LW002`) | Laravel's Mailer::send()/sendNow() have two shapes: a Mailable INSTANCE (it is sent as it is) and a VIEW NAME (Laravel renders the view with the data and sends THAT - the route answers 200 and the mail goes out). The edge has only the first shape: the compiled mailer carries a payload (a compiled Mailable, or an object with to/subject/html), so a view name throws at request time ("mail(): the message is not a payload") and the route answers 500 - the build refuses the view shape and any dynamic first argument it cannot prove is a statically constructed Mailable, instead of shipping a route that 500s where Laravel sends the mail. A compiled mailable still compiles (`Mail::send(new OrderMail())`, `Mail::sendNow(new OrderMail())` and `Mail::to($user)->send(new OrderMail())`). | M60 |
| `Queue::push()` | ⛔ fails loud (`LW002`) | The FACADE is what stays refused here: `Queue::push()` takes a class-name string the edge cannot resolve to a compiled class, so nothing would consume the row - `Job::dispatch()` on a compiled job class is the supported form (M63). Without a consumer the job would never run at the edge: the worker has no queue handler, so nothing consumes the queue binding, and the binding carries a JSON body, not a PHP job. The paths that work: a Cloudflare Queues binding with a consumer you write (a limited version is on the Workers free plan; the paid plan charges per operation), or a D1 table the cron trigger reads (a compiled job class writes the row through `Job::dispatch()` - M63 - or a port handler does). In Laravel the job is queued (or run inline by the sync driver) and the route answers 200. | M39 |
| `Job::dispatch()` on a compiled job class | ✅ compiles | A job class the build compiles (app/Jobs): `dispatch()` writes a row into the D1 `lw_jobs` table and the CRON TRIGGER drains it, so the job runs after the response (Laravel's `database` driver). The drain honors a job's declared `$tries`/`$backoff` property or `#[Tries]`/`#[Backoff]` attribute (attributes win within the class; defaults 3 attempts and 1s/2s backoff; `$tries = 0` is unlimited). A `tries()`/`backoff()` method or constructor-assigned/promoted retry state fails the build: the policy is fixed at build time. The build refuses the push when the worker has no cron trigger - the job would never run - and it also refuses a push whose job class did NOT compile: the drain builds its handler map from the compiled classes, so a job the class compiler refused has no `handle()` for the drain and the row would be dropped unseen. Laravel's own job traits (`Dispatchable`, `Queueable`, `InteractsWithQueue`, `SerializesModels`) are allowed - their members are answered at the call site or are PHP-serializer-only - but a body that CALLS one of their members (`$this->release(3)`) is refused. The `Queue` FACADE (`Queue::push`) stays refused: it takes a class-name string the edge cannot resolve to a compiled class. | M63 |
| `Storage::disk()` (the default disk) | ✅ compiles | The default disk is the compiled object store (the D1 blob store, or R2 when bound). | M39 |
| `Storage::disk()` (a named disk) | ⛔ fails loud (`LW002`) | A named disk needs a bucket of its own (R2 asks for a credit card); the compiled rung has one store. | M39 |
| `Cache::tags()` | ⛔ fails loud (`LW002`) | The compiled cache store is the D1 `database` store, which has no tags: in Laravel this route 500s with BadMethodCallException("This cache store does not support tagging."); the build refuses the route before it ships (stricter than Laravel, not a parity), and a taggable store (redis/memcached) is not compiled. | M39 |
| Blade `@extends` (a layout) | ✅ compiles | The sections travel to the layout (the shadow harness proves the bytes). | M40 |
| `Model::paginate()` | ✅ compiles | The LengthAwarePaginator (the items, the total, the pages, the URLs) + the pagination links (the framework's `pagination::tailwind` view is compiled at build time). | M40 |
| The translation helper (`__()`) | ✅ compiles | The strings are dumped at build time (the app's lang/ files + the framework's fallback); the place-holders are replaced like Laravel does. | M40 |
| A PHP cast (`(string) $x`) | ✅ compiles | The scalar casts with PHP's own semantics: (string), (int), (bool), (float). | M40 |
| The `(object)` cast (`(object) $x`) | ✅ compiles | PHP's cast to stdClass (`rt.objectCast`, oracle-probed): a list becomes an object keyed by the stringified indices, an object is answered as-is, null is the empty object, a scalar wraps under `scalar`. The result carries the stdClass marker, so `json_encode()` answers `{}`/`{"0":..}` and never the array shape (`[]`) - `json_decode()` with `$assoc = false` and the `object` model cast mark the same way | M40 |
| Null-safe access (`$a?->b`) | ✅ compiles | PHP's `?->`: a null/undefined receiver answers null, and that null propagates through any later `->` links in the same chain (`rt.nsprop`, `rt.nsmethod` for the method form). | M40 |
| Route-model binding (a typed param) | ✅ compiles | The model comes from the route segment (Laravel's implicit binding); a missing model is a 404. | M40 |
| Eloquent relations (`$post->comments()`) | ⛔ fails loud (`LW003`) | The build needs the model's dumped relation metadata: an undeclared relation call still stops (LW003), while a declared relation query compiles for the relation builder (`create`/`createMany`/`save`, `get`/`first`/`count`/`where`/`paginate`). Eager loading with `with()` remains a gap. | M41 |
| Eloquent relation query (`$request->user()->posts()->create()`) | ✅ compiles | A declared hasMany relation query compiles to rt.relationQuery(...).create(): the foreign key is set from the owner and the related model is saved; get/where/count/paginate/createMany/save use the same builder. | M64 |
| File upload (`$request->file()`) | ✅ compiles | The multipart body is parsed at the edge: the file object carries the metadata (the name, the type the browser declared, the size) and the store (the app's default disk). Byte-proven by the shadow harness. | M40 |
| The upload is stored (`$file->storeAs()`) | ✅ compiles | The object store (the D1 blob store on the free plan, R2 with a bucket of its own): the path is the disk-relative one Laravel returns (trim($path.'/'.$name, '/')). | M40 |
| The upload is stored under a random name (`$file->store()`) | ✅ compiles | The name is a random hash (Str::random(40)) + the extension; the extension comes from the type the browser declared (Laravel sniffs the content with finfo). | M40 |
| The content type of the upload (`$file->getMimeType()`) | ⛔ fails loud (`LW003`) | The content type is read from the file's bytes (finfo): the edge cannot sniff the content like PHP does, so the build stops (LW003). | M40 |
| A `mimes`/`mimetypes` rule on an upload | ✅ compiles | PHP compares what finfo sniffs; the edge reads the image HEADER instead (kernel/image.mjs) and answers with the same `guessExtension()` map Symfony uses - so `mimes:jpg,png,webp` (and `mimetypes:image/jpeg,...`) answer Laravel's verdict, including the `jpg`/`jpeg` merge: `guessExtension()` answers `jpg` for `image/jpeg` and the vendor adds BOTH names, so `mimes:jpeg` ACCEPTS a real JPEG (`ValidatesAttributes::validateMimes()` :1764-1766). A parameter naming any other content (pdf, svg, docx, bmp) still fails loud (`LW002`): that verdict would be a guess. | M40 |
| A `mimes` rule naming a format the edge cannot sniff | ⛔ fails loud (`LW002`) | `mimes` compiles only for the formats the header read can name (jpg, jpeg, png, gif, webp, avif, heic, heif): a parameter naming any other content (pdf, svg, docx, bmp) stops the build (`LW002`) and NAMES the parameter, because the verdict PHP reaches comes from finfo. | M40 |
| An `image`/`dimensions` rule on an upload | ✅ compiles | `image` and `dimensions` are getimagesize(), a HEADER read (ValidatesAttributes::validateImage/validateDimensions): the edge reads the same header (kernel/image.mjs) and applies the same named checks, so the verdict is Laravel's. A `mimes`/`mimetypes` parameter naming a format that read cannot sniff stays refused, like any other finfo rule. | M69 |
| The files bag as a method (`$request->files()`) | ⛔ fails loud (`LW002`) | In Laravel `$request->files` is a property (Symfony's FileBag), not a method: the build stops (LW002) and points at `$request->file()` / `$request->allFiles()`. | M40 |
| An `OPTIONS` route | — documented (build level) | The compiled side answers Laravel's automatic OPTIONS response (200 + the Allow header - byte-proven); a CORS config makes the build skip the route. | M40 |
| A relation read as a property (`$post->comments`) | ⛔ fails loud (`LW003`) | A relation (or an accessor) read as a property in a controller is not compiled: the build stops (LW003). A Blade view has no type info, so its property read goes through rt.viewProp() and awaits a declared relation. | M42 |
| A Blade view relation read (`{{ $post->user->name }}`) | ✅ compiles | The compiled view awaits rt.viewProp(), which resolves attributes/accessors first and lazy-loads a declared relation through rt.modelRelation() with the view's D1 binding. | M64 |
| Blade `@auth` / `@guest` and `auth()->check()` in a view | ✅ compiles | The view transpiler awaits auth()->check()/guest()/user() (including the guard() form Blade emits for @auth/@guest), so a guest never sees an unresolved Promise treated as truthy. | M64 |
| A rule object (`Rule::file()->max()`) | ⛔ fails loud (`LW002`) | A rule object in a CONTROLLER's validate() call is a class: the compiler cannot evaluate it at build time (the rules live in the controller's source), so the rule would be silently ignored and the validation would differ. The build stops and names what it would take. (In a FormRequest the dump normalizes the object to its string form - the row below.) | M43 |
| A rule object in a FormRequest | — documented (build level) | The FormRequest dump reads the rules Laravel itself builds and NORMALIZES a rule object to its string form (Laravel hands the validator the object and the validator reads that string): `Rule::in(['a','b'])` becomes `in:"a","b"` - which the kernel parses exactly like Laravel (M61a). A CONDITIONAL rule object is refused (the row below). | M43/M62 |
| A conditional rule object in a FormRequest | — documented (build level) | A conditional rule object (`Rule::requiredIf(true)`, `Rule::when(...)`) is refused: its string form is the CONDITION evaluated at build time (`RequiredIf::__toString()` returns 'required' or ''), so the edge would bake the build-time branch into the rule - a request Laravel accepts could be rejected (or the other way round). The dump stops with that reason (LW003). | M62 |
| `prepareForValidation()` (overridden) | — documented (build level) | The hook is COMPILED: the build compiles the FormRequest class (the dump registers it), the compiled handler runs the hook BEFORE the validation (Laravel's order - ValidatesWhenResolvedTrait::validateResolved), and the input the hook prepares is what the rules see. The compiled class extends the kernel's `kernel/form-request.mjs` - the request surface the hook uses (merge(), input(), all()). | M62d |
| A FormRequest that overrides `after()` / `validationData()` / `passedValidation()` | — documented (build level) | All three hooks run in the compiled lifecycle, in Laravel's order: `validationData()` is the data source, `after()` registers its RETURN VALUE as a validator callback, and `passedValidation()` runs after the rules pass. Proven by the shadow (`POST /hooked-request-demo` 422/422 for the `after()` refusal and 200/200 carrying the `passedValidation` marker). The hook parameter needs its TYPE HINT (`Validator $validator`, and the same on the callbacks the hook registers through `$validator->after(...)`): an untyped parameter is LW002 (the class compiler cannot infer the validator), and the route that injects the class is then STOPPED with that reason instead of shipping a handler that answers 500 (audit #891). `after()` returns a single callable in the proven shape. | M62f |
| A FormRequest that overrides `withValidator()` | — documented (build level) | Laravel calls the hook with the validator right after it is built (`Foundation/Http/FormRequest.php:110`), so the app's custom messages and its `after()` callbacks run. The compiled class carries the hook and the lifecycle calls it with the kernel's validator, in Laravel's order. Proven by the shadow (`POST /hooked-request-demo` 422/422 byte-identical when `withValidator()` refuses the flag) and by the compiled handler's `hooks: [...]` list. The hook parameter needs its TYPE HINT (`Validator $validator`, and the same on the callbacks the hook registers through `$validator->after(...)`): an untyped parameter is LW002 (the class compiler cannot infer the validator), and the route that injects the class is then STOPPED with that reason instead of shipping a handler that answers 500 (audit #891). `after()` returns a single callable in the proven shape. | M62f |
| A listener that injects a service | ⛔ fails loud (`LW002`) | A service the build does not compile: the edge has no container and no file for it, so the constructor dependency is a build error (the build names the class). A service the build DOES compile is injected (the edge builds it) and a framework service is adapted (the worker hands the live one down). | M43 |
| A queued listener (`ShouldQueue`) | ⛔ fails loud (`LW002`) | Laravel pushes a queued listener to the queue (it runs later); the edge's queue path runs a JOB class (`app/Jobs`) through the cron drain, and a queued listener is not compiled as one, so running it inline would be a different behaviour. The build stops and the route that dispatches the event names the reason. | M43 |
| A listener that injects an app service the build compiles | ✅ compiles | The edge builds the service itself: the build compiles it (the class + the services it injects) and the runtime hands it to the listener. The dependency is recorded in the compiled class, so the edge never guesses. | M44 |
| A listener that injects a framework service (the mailer) | ✅ compiles | The edge has no container: the worker hands the live service down (the mailer) and the compiled listener gets it. Its async methods are awaited in the compiled body (a promise must never leak into the response), and send()/sendNow() require a statically constructed Mailable (the same rule as Mail::send()) - a view name or dynamic argument would answer 500 at request time. | M44 |
| A listener that pushes to the queue | ⛔ fails loud (`LW002`) | The refusal holds in a compiled class too: `Queue::push()` names the job as a class-name string, which the edge cannot resolve to a compiled class, so nothing would consume the row (the compiled path is `Job::dispatch()`, M63). | M45 |
| A listener that uses a tagged cache | ⛔ fails loud (`LW002`) | The D1 `database` store has no tags: in Laravel this route 500s with BadMethodCallException("This cache store does not support tagging."); the build refuses the route before it ships (stricter than Laravel, not a parity). | M45 |
| A broadcast listener (`ShouldBroadcast`) | ⛔ fails loud (`LW002`) | Laravel broadcasts the event to the channels after the response (the broadcast itself is queued). The edge has no broadcast driver, so the notification would never be sent - a silent no-op, so the build stops and the route that dispatches the event names the reason. | M49 |
| A listener dispatched after the commit (`ShouldDispatchAfterCommit`) | ⛔ fails loud (`LW002`) | Laravel defers the listener until the database transaction is committed. The edge has no transaction, so the timing would differ - the build stops and the route that dispatches the event names the reason. | M49 |
| `Event::dispatchUntil()` (the halt variant) | ⛔ fails loud (`LW002`) | Laravel's dispatchUntil() stops the chain at the first non-null answer and returns it. The compiled dispatch runs EVERY listener and answers the array of the responses, so the compiled rung cannot answer Laravel's value here - it fails loud with the halt semantics named. | M49 |
| The `App` facade | ⛔ fails loud (`LW002`) | The App facade is not compiled at the edge (Laravel 13 lists 142 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Artisan` facade | ⛔ fails loud (`LW002`) | The Artisan facade is not compiled at the edge (Laravel 13 lists 18 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Auth` facade | ✅ compiles | The Auth facade has a compiled surface (Laravel 13 lists 58 methods; the probe uses a method that compiles). | M49 |
| The `Blade` facade | ⛔ fails loud (`LW002`) | The Blade facade is not compiled at the edge (Laravel 13 lists 43 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Broadcast` facade | ⛔ fails loud (`LW002`) | The Broadcast facade is not compiled at the edge (Laravel 13 lists 30 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Bus` facade | ⛔ fails loud (`LW002`) | The Bus facade is not compiled at the edge (Laravel 13 lists 48 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Cache` facade | ✅ compiles | The Cache facade has a compiled surface (Laravel 13 lists 65 methods; the probe uses a method that compiles). | M49 |
| The `Cloud` facade | ⛔ fails loud (`LW002`) | The Cloud facade is not compiled at the edge (Laravel 13 lists 8 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Concurrency` facade | ⛔ fails loud (`LW002`) | The Concurrency facade is not compiled at the edge (Laravel 13 lists 14 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Config` facade | ✅ compiles | The Config facade compiles to rt.config(key, default) - a GET only (there is no set; Config::set fails loud). A missing key answers null, like Laravel. | M49 |
| The `Context` facade | ⛔ fails loud (`LW002`) | The Context facade is not compiled at the edge (Laravel 13 lists 43 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Cookie` facade | ✅ compiles | The Cookie facade compiles to rt.cookie(name, value, minutes, ...). Only make(); other methods fail loud LW002. | M49 |
| The `Crypt` facade | ⛔ fails loud (`LW002`) | The Crypt facade is not compiled at the edge (Laravel 13 lists 11 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `DB` facade | ✅ compiles | The DB facade compiles: DB::table($name) -> the kernel query builder (rt.dbTable), with a fluent chain (where/orderBy/limit/...) and async terminals (get/first/count/pluck/value) that are awaited. Methods off the builder allowlist fail loud LW002. DB::connection() (a raw connection handle) is not compiled - only the table() query-builder entry is. | M49 |
| The `Date` facade | ⛔ fails loud (`LW002`) | The Date facade is not compiled at the edge (Laravel 13 lists 95 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Event` facade | ⛔ fails loud (`LW002`) | The `Event::dispatch()` form IS compiled (the event class and its listeners), but it needs an INSTANCE of a compiled event class - the build refuses it with that reason. The other 32 methods of the facade (Laravel 13 lists 33) are not compiled. | M49 |
| The `Exceptions` facade | ⛔ fails loud (`LW002`) | The Exceptions facade is not compiled at the edge (Laravel 13 lists 34 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Facade` facade | ⛔ fails loud (`LW002`) | The Facade facade is not compiled at the edge (Laravel 13 lists 0 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `File` facade | ⛔ fails loud (`LW002`) | The File facade is not compiled at the edge (Laravel 13 lists 53 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Gate` facade | ⛔ fails loud (`LW002`) | The `Gate::allows()`/`Gate::denies()` forms ARE compiled (the compiled policy decides), but this construct builds an exception object - the build refuses it with that reason. The other 25 methods of the facade (Laravel 13 lists 26) are not compiled. | M49 |
| The `Hash` facade | ✅ compiles | The Hash facade has a compiled surface (Laravel 13 lists 15 methods; the probe uses a method that compiles). | M49 |
| The `Http` facade | ⛔ fails loud (`LW002`) | The Http facade is not compiled at the edge (Laravel 13 lists 99 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Image` facade | ⛔ fails loud (`LW002`) | The Image facade is not compiled at the edge (Laravel 13 lists 15 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Lang` facade | ⛔ fails loud (`LW002`) | The Lang facade is not compiled at the edge (Laravel 13 lists 30 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Log` facade | ✅ compiles | The Log facade has a compiled surface (Laravel 13 lists 31 methods; the probe uses a method that compiles). | M49 |
| The `Mail` facade | ✅ compiles | The Mail facade is compiled: the kernel's mailer implements Laravel's PendingMail (to/cc/bcc/replyTo + send()/sendNow()) and static send()/sendNow(), so the fluent and static forms compile with a statically constructed Mailable. The shadow proves the payload against the real app (the `MessageSent` fields vs the kernel outbox - all 8 fields identical). The four methods the edge refuses on purpose (raw, html, queue, later) fail loud from ONE source (`ADAPTER_REFUSED`, kernel/service-adapters.mjs) - for the facade and for a constructor-injected mailer alike - because raw/html build the message themselves and queue/later need a queue consumer the Worker does not have; a mail that silently lost its body, or never left, would be the wrong answer. | M60 |
| The `MaintenanceMode` facade | ⛔ fails loud (`LW002`) | The MaintenanceMode facade is not compiled at the edge (Laravel 13 lists 7 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Notification` facade | ⛔ fails loud (`LW002`) | The Notification facade is not compiled at the edge (Laravel 13 lists 34 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `ParallelTesting` facade | ⛔ fails loud (`LW002`) | The ParallelTesting facade is not compiled at the edge (Laravel 13 lists 16 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Password` facade | ⛔ fails loud (`LW002`) | The Password facade is not compiled at the edge (Laravel 13 lists 11 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Pipeline` facade | ⛔ fails loud (`LW002`) | The Pipeline facade is not compiled at the edge (Laravel 13 lists 15 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Process` facade | ⛔ fails loud (`LW002`) | The Process facade is not compiled at the edge (Laravel 13 lists 39 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Queue` facade | ⛔ fails loud (`LW002`) | The Queue facade is not compiled at the edge (Laravel 13 lists 85 methods): the build refuses every method with its own reason - the queue would never run at the edge (the worker exports no consumer for a Cloudflare Queues binding, and the binding carries a JSON body, not a PHP job; the compiled path is the D1 `lw_jobs` table the cron trigger drains, M63). A port handler (or a Cloudflare Queues binding) answers it. | M49 |
| The `RateLimiter` facade | ⛔ fails loud (`LW002`) | The RateLimiter facade is not compiled at the edge (Laravel 13 lists 18 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Redirect` facade | ✅ compiles | The Redirect facade compiles: to/away -> rt.redirect(location[, status]); back -> rt.back(); route -> rt.redirect(rt.route(...)); intended -> the session url.intended pull. | M49 |
| The `Redis` facade | ⛔ fails loud (`LW002`) | The Redis facade is not compiled at the edge (Laravel 13 lists 302 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Request` facade | ⛔ fails loud (`LW002`) | The Request facade is not compiled at the edge (Laravel 13 lists 192 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Response` facade | ⛔ fails loud (`LW002`) | The Response facade is not compiled at the edge (Laravel 13 lists 21 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Route` facade | ⛔ fails loud (`LW002`) | The Route facade is not compiled at the edge (Laravel 13 lists 101 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Schedule` facade | ⛔ fails loud (`LW002`) | The Schedule facade is not compiled at the edge (Laravel 13 lists 84 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Schema` facade | ⛔ fails loud (`LW002`) | The Schema facade is not compiled at the edge (Laravel 13 lists 52 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `Session` facade | ✅ compiles | The Session facade has a compiled surface (rt.session(), the same Store the session() helper reads; allowlist: get/put/has/forget/pull/flash/flush/keep/reflash/increment/decrement/push/exists/missing). The probe uses a method that compiles; methods off the allowlist fail loud LW002. | M49 |
| The `Storage` facade | ✅ compiles | The Storage facade has a compiled surface (Laravel 13 lists 84 methods; the probe uses a method that compiles). | M49 |
| The `URL` facade | ✅ compiles | The URL facade compiles: to()/asset() -> rt.url(path); route() -> rt.route(name, ...args). Other methods fail loud LW002. | M49 |
| The `Validator` facade | ⛔ fails loud (`LW002`) | The Validator facade is not compiled at the edge (Laravel 13 lists 15 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| The `View` facade | ✅ compiles | The View facade compiles to rt.view(name, data). Only make(); other methods fail loud LW002. | M49 |
| The `Vite` facade | ⛔ fails loud (`LW002`) | The Vite facade is not compiled at the edge (Laravel 13 lists 32 methods): the build refuses it with that reason - a port handler answers it. | M49 |
| an API resource (`return new PostResource($post)`) | ✅ compiles | The controller answers a JsonResource; the Router's prepareResponse() wraps it in a ResourceResponse - `{"data": {...}, ...with($request)}` (JsonResource::toArray + the `$wrap` key, ResourceResponse.php:31-52). The app declares only toArray()/with(); the rest is the kernel base. Byte-proven by the shadow (`GET /resource-demo` identical) and by compiler/tests/resource-class.test.mjs; the audit probes it as a controller fragment with the class registry the build passes. A body that needs an await fails loud (the response path is synchronous). | M66 |
| A FormRequest that overrides `validator()` | — documented (build level) | Laravel asks the app's own factory for the validator (`FormRequest::getValidatorInstance()`), so an override decides the rules, the messages and the factory itself. The edge has ONE validator factory, so the dump refuses the class (LW003, `tools/formrequest-dump.php`) and the build stops instead of validating with different rules than Laravel. | M62f |
| A `try/catch/finally` statement | ⛔ fails loud (`LW002`) | The transpiler has no `try` handler, so the whole route (and any class method that carries one) fails the build with LW002 (MAP.md 6b lists `try/catch/finally` as UNSUPPORTED - matches). The tracked gap is the missing APP-SOURCE SWEEP rule: a try/catch that no compiled route touches is silent until it is reached. Rewrite without try/catch, or port the route. | GAP |

**123 constructs: 59 compile, 57 fail loud, 7 documented at the build level.** Every probed construct is either compiled *and* proven by the shadow harness, or it fails the build; the 7 documented rows are build-level decisions the compiler cannot judge, and each one names its own proof (the 'proof' field: a shadow step, a test file or the dump that decides it). The Laravel 13 facades: **47 of 47 classified (13 compile, 34 fail loud) — the facade coverage is 100%** (every facade of the vendored Illuminate/Support/Facades must have a row).

<!-- construct-audit:end -->

### The plan (batches, in order)

- **M36 - the flash (done).** `redirect()->with()`, `->withInput()`, `->withErrors()`. The
  padanan is the session: the flash lives there for the next request. The proof is the
  session payload + the `Location` header, byte-wise against the real app. Effort:
  small (the kernel already writes the error bag for the validation flow). Risk: low.
- **M37 - the helper surface (done).** `redirect()->away()`, `back()`, `Str::*`, `env()`,
  `data_get()`, `tap()`, `report()`, the `cache()` helper, `session([...])`. Each one
  needs its PHP-parity rule (the `Str` family is the big one: slug/limit/upper/lower/
  head/studly/...). Effort: medium. Risk: medium - the parity rules are exactly where
  the divergences hide.
- **M39 - the class-bearing calls (the Gate, the default disk and the listeners
  are done).**
  `Gate::allows()`/`denies()` compile (M39a: the policy is compiled at build time),
  `Storage::disk('<the default disk>')` compiles to the compiled object store
  (M39b) and the **event listeners** compile (M39c: the build compiles the class
  and the edge dispatches it). What is left needs the **class compiler** for the
  mailables and the jobs: `Mail::to()->send()` (the mailable compiles since M57) — plus the constructs that need a
  product, a store or a consumer the edge does not have: a **named disk** (its
  own bucket — R2 asks for a credit card), `Cache::tags()` (a taggable store) and
  `Queue::push(SomeJob::class)` (the job would never run at the edge: the
  worker has no queue handler, and the job class is not compiled either).
  They stay ports and the build
  keeps failing loud, deliberately, each with its own reason (LW002).
  Effort: large (a class compiler is a milestone of its own). Risk: high.
- **M40 - the build-level constructs (the layouts, the route-model binding, the
  method handling, the paginator and the translations are done).** The **Blade
  layouts** compile now (`@extends`/`@section`/`@yield`: the sections travel to
  the layout, the build compiles the view closure, and the shadow harness proves
  the bytes), the **route-model binding** compiles (`show(Post $post)` fetches
  the model from the segment; a missing model is a 404), the **method handling**
  is Laravel's (an `OPTIONS` request gets the automatic OPTIONS response — 200,
  an empty body, the `Allow` header; a method that does not match answers 405
  with the `Allow` header and the app's `errors/405` view when it ships one,
  else the framework's error page — the status is the exception's own), the
  **paginator** compiles
  (`Post::paginate(10)` → the LengthAwarePaginator) **with its pagination
  links** (the framework's `pagination::tailwind` view is compiled at build
  time — the same markup as Laravel) and the **translation helper** (`__()`)
  compiles (the strings are dumped at build time). What is left: the **file
  uploads** (the edge has no multipart parser yet — the build tells the
  operator to enable R2 or to remove the upload). Effort: large; the uploads
  need the multipart parsing at the edge.

## 8. Definition of done (per item)
- **M40 - the build-level constructs, part 1 (done).** Four of the five are
  closed, all proven by the shadow harness (the same bytes as the real
  Laravel):
  - **The Blade layouts** (`@extends` / `@section` / `@yield`): a layout used
    to compile to `$__env->…` — a view-level construct the compiler could not
    answer. Now the env carries the **sections** (the same
    `Illuminate\View\Concerns\ManagesLayouts` order: `startSection()` captures
    the output, `stopSection()` keeps it, `yieldContent()` hands it to the
    layout), the env is **shared** with the nested render (the layout is
    rendered with the env of the view that extends it) and the build compiles
    the **view closure** (the compiled PHP names the views it uses, so the
    layout is compiled and imported too). The `get_defined_vars()` /
    `array_diff_key()` pair (the data the layout receives) compiles to the
    runtime equivalents, and a view's output is `ltrim`ed like
    `PhpEngine::evaluatePath()` does.
  - **The route-model binding** (`show(Post $post)`): the parameter used to be
    an unsupported type (LW002 — the route needs a port). Now the model comes
    from the route segment (`findOrFail` — a missing model is a 404, like
    Laravel's `ModelNotFoundException`), the binding is checked the way
    Laravel binds it (**by name**: a route parameter that does not match the
    method's parameter fails the build, LW004) and a model that binds on
    another key (`getRouteKeyName()`) fails loud (LW003) instead of binding the
    wrong column.
  - **The method handling** (the `OPTIONS` route and the method that is not
    allowed): the compiled side used to answer the platform's 404 for both.
    Now it is Laravel's `AbstractRouteCollection`:
    - an **`OPTIONS`** request gets the **automatic OPTIONS response** — 200,
      an empty body and the `Allow` header with the verbs the URI accepts
      (`implode(',', …)`, in Laravel's verb order). The shadow harness proves
      the bytes.
    - any **other** method that does not match raises
      `MethodNotAllowedHttpException`, and its status is the exception's OWN —
      **405** — whether or not the app ships an `errors/405` view:
      `Handler::renderHttpException` renders the view when it exists and
      `convertExceptionToResponse` otherwise, and that one uses
      `$e->getStatusCode()`. Only the BODY follows the view (the app's
      `errors/405`, else the framework's error page — a framework asset the
      build compiles when the app ships one, else the edge's minimal page).
      The answer carries `Allow` (Symfony's `implode(', ', $allow)`); a JSON
      request gets Laravel's `prepareJsonResponse` body —
      `{"message": "The <METHOD> method is not supported for route <path>.
      Supported methods: <verbs>."}` (`AbstractRouteCollection::
      requestMethodNotAllowed`). Probed with the PHP oracle (Laravel 13.37,
      PHP 8.3, debug off, no `errors/405` view): 405, `Allow: POST`,
      `cache-control: no-cache, private`, and that JSON body.
    - the **CORS** config (`config/cors.php`) is *not* compiled: the build
      **skips** the routes under a CORS path (the `Access-Control-*` headers
      would be missing, and a browser's CORS would break) and says what to do.
  - **The paginator** (`Post::paginate(10)`): the query builder had no
    pagination and the construct failed loud (LW003). Now the compiled side
    answers Laravel's `LengthAwarePaginator` (`kernel/paginator.mjs`, a
    line-by-line port of `Illuminate\Pagination\LengthAwarePaginator` +
    `UrlWindow`): the items, the total, the pages, the first/last item, the
    previous/next URLs, the URL window (`elements()`) and the query string.
    Laravel's own rules are kept: the page comes from the request (`?page=N`,
    a valid integer >= 1), the path from the request's URL, the per page 15 by
    default. The shadow harness proves it: the same total, the same pages, the
    same items and the same URLs as the real Laravel (the first page and the
    second one).
    A **bug the shadow found**: `$arr[] = $x` (the PHP array append) compiled
    to `$arr[null] = $x` — a *silent* wrong answer (the array stayed empty).
    Now it compiles to `rt.arrayPush()` and an array read without an offset
    fails loud.
  - **The pagination links** (`$paginator->links()`): the links are the
    framework's `pagination::tailwind` view — a Blade file, so the build
    compiles it like any other view (the view name has a `::`, which is not a
    legal Windows file name → the compiled modules use a sanitized name, the
    views map keeps the real one). A view carries no type information, so the
    build tells the compiler what the view receives (the *data kinds*: the
    `paginator` and the `elements`) and the transpiler allows the paginator's
    methods there (a method outside the port's surface still fails loud).
    The **translations** (`__()`) are dumped at build time (the app's `lang/`
    files + the framework's fallback, the app's win) and the place-holders are
    replaced like Laravel does (also on the key, when the line is missing).
    The shadow proves it: the pagination markup is **byte-identical** to the
    real Laravel's.
  - **The PHP casts** (`(string) $x`, `(int) $x`, `(bool) $x`, `(float) $x`):
    they failed the build (LW002 — "unsupported expression kind cast"). Now
    they compile with PHP's own semantics (`rt.str` / `rt.intval` /
    `rt.truthy` / `rt.floatval`); the other casts (`(array)`, `(object)`) still
    fail loud.
  What is left in this batch: the **file uploads** (the edge has no multipart
  parser yet — the build tells the operator to enable R2 or to remove the
  upload).

- **M39b - the class-bearing calls, bounded (done).** The Gate (M39a) and the
  **default disk** now compile; the rest fail loud with their own reason, and
  the build *validates* the two places where the compiled side would read or
  write the **wrong store**:
  - `Storage::disk('<the app\'s default disk>')` compiles to the compiled
    object store (the D1 blob store, or R2 when the app binds it) — the same
    store as the flat `Storage::put()/get()/exists()/delete()`, with the same
    return values. The fluent form (`->put()`, `->get()`, `->exists()`,
    `->delete()`) compiles too; a method outside that surface fails loud (a
    promise must never leak into a response).
  - A **named** disk (`Storage::disk('public')`) fails loud (LW002): it would
    need a bucket of its own — R2 asks for a **credit card** (the free path is
    the D1 blob store: 1.4 MB per object, no card). A disk name that is not a
    literal fails loud too (the build cannot resolve it).
  - `Cache::tags()` fails loud: the compiled cache store is the D1 `database`
    store, which has no tags. In Laravel this route 500s with
    `BadMethodCallException("This cache store does not support tagging.")`; the
    build refuses the route before it ships — stricter than Laravel, not a
    parity. A taggable store (redis/memcached) is not compiled.
  - The build now **fails the build** when a compiled route uses the cache and
    the app's cache store is not `database`: the compiled store would read and
    write a different store — a silent divergence.
  - `Event::dispatch(new X(...))` **compiles** (M39c: the build compiles the
    listener class and the edge dispatches it, synchronously, like Laravel). The
    event **name** form (`Event::dispatch('post.created')`) fails loud: without
    a class the edge cannot know which listener answers.
  - `Mail::to()->send()` **compiles** (M57): a mailable is a class, so the build
    compiles it (the dump takes the app's `Mail` classes, the class compiler
    emits the class and the kernel's `Mailable` base carries Laravel's fluent
    surface — `subject()`, `view()`, `with()`, `from()`, `to()`, `cc()`, `bcc()`,
    `replyTo()`, `text()`) and the
    mailer sends the payload Laravel sends: the recipients, the subject and
    the rendered view (the mailable's data goes into the view). The four
    methods the edge refuses on purpose (`raw`, `html`, `queue`, `later`) fail
    loud at BUILD time and at request time from ONE source
    (`ADAPTER_REFUSED`, `kernel/service-adapters.mjs`): `raw`/`html` build the
    message themselves (the edge sends a compiled mailable or a payload) and
    `queue`/`later` need a queue consumer the Worker does not have — a mail
    that silently lost its body, or never left, would be a wrong answer.
  - `Queue::push(SomeJob::class)` fails loud for a different reason: the
    FACADE takes a class-name string the edge cannot resolve to a compiled
    class, so nothing would consume the row — while `Job::dispatch()` on a
    compiled job class **compiles** (M63: the row goes into the D1 `lw_jobs`
    table and the cron trigger drains it). The paths that work: a Cloudflare
    Queues binding with a consumer you write, or the D1 table the cron trigger
    reads (a compiled job class writes the row through `Job::dispatch()`, or a
    port handler does). The runtime throws the same for the facade.
  - The **file upload** (`$request->file()`) compiles (M40 part 5): the multipart
    body is parsed at the edge, the file object carries Laravel's metadata, and
    `store()`/`storeAs()` write to the default disk store (R2 when bound, else the
    D1 blob store). `$file->getMimeType()` (finfo content sniff) fails loud LW003,
    and the `mimes` rule fails loud for formats the header read cannot sniff.
  Effort: medium. Risk: low — the compiled store is the one the build already
  proves; the rest is a message (and a validation) that keeps a divergence from
  reaching the edge.

- **M39a - the Gate (done).** `Gate::allows()` / `Gate::denies()` compiled into
  `unknown class/static Illuminate\Support\Facades\Gate::allows` - the policy
  is a class, so the check never compiled and the route needed a port. Now the
  **policy is compiled at build time**: `tools/policy-dump.php` boots the real
  app, asks the Gate which policy answers for a model (the guessed, the
  registered or the subclass one) and dumps the abilities, their parameters and
  Laravel's own guest rules (`parameterAllowsGuests()`); `compiler/src/policy.mjs`
  compiles the ability methods and the `before()` hook into async functions
  (`dist/src/policies.generated.mjs`) and the runtime answers the check with
  Laravel's order: the policy `before()` first (a non-null answer wins), then
  the ability, and a guest the policy does not allow is **denied without the
  method being called**. A missing ability is Laravel's `false`, not an error.
  The global Gate registrations are not compiled and fail loud with their own
  reason: `Gate::before()`/`Gate::after()` (LW002), a `Gate::define()` ability
  (LW002), a policy with a `__call()` (LW002 - the build cannot know what it
  would answer), a policy that did not compile (LW003), a `Gate::authorize()`
  (LW002 - it throws a 403) and `Gate::any()`/`Gate::none()` (LW002). The proof
  is the shadow harness: the same policy answers the same bytes as the real
  Laravel, for a signed-in user and for a guest. Effort: medium. Risk: medium -
  the guest rules and the `before()` order are where the divergences hide, so
  both are mirrored from the framework, not guessed.

- **M41 - the method-call gate (done).** A method call on a model, on a query
  builder or on an unknown variable compiled and answered a 500 at the edge
  (a relation, an upload). The build stops instead: LW003 for a model or a
  query, LW002 for an unknown variable and for a view. The allowed model
  methods are the ones the compiled model really has (kernel/model.mjs), so
  `fill()`, `get()` and `toJSON()` keep working. A relation call whose metadata
  the model dump declares compiles through `rt.relationQuery(...)` for the
  relation-builder subset (`create`/`createMany`/`save`, `get`/`first`/`count`/
  `where`/`paginate`); an undeclared relation call still stops LW003. Effort:
  small. Risk: low - the gate is a list, not a guess.

- **M42 - the relation as a property (done).** A relation (or an accessor) read
  as a property (`$post->comments`) compiled and answered `null` - a wrong
  answer, silently (worse than a 500: the route answers 200 with an empty
  relation). The model dump now lists the methods the app declares on the
  model (the relations, the accessors) and the compiler rejects a property
  read on a model variable in a controller (LW003). A Blade view carries no
  type information, so its property read compiles to `rt.viewProp()`: the view
  runtime resolves attributes/accessors first and awaits a declared relation
  through the view's D1 binding; an undeclared or uncompiled relation still
  fails loud instead of rendering an empty relation. Effort: small.
  Risk: low - the list comes from the app itself (the reflection), not a
  guess.

- corpus and/or shadow test vs PHP 8.3 exists and is green
- fits the Free-plan budget (CPU / D1 queries / D1 writes) or is explicitly flagged Paid-tier in `report` and docs
- fail-loud hint exists for the construct's out-of-subset neighbors
- `report` reflects it; `MAP.md` row updated; e2e fixture (fresh-app / sim) exercises it

### Client IP on the edge (M69, #404)

`$request->ip()` answers the **`cf-connecting-ip`** header first and falls back to
`x-forwarded-for` (first entry), then to `127.0.0.1` — the Cloudflare edge always
sets `cf-connecting-ip`, so on a Worker the client IP is the real visitor even
behind Cloudflare.

Laravel on a normal host reads `X-Forwarded-For` only for a proxy you listed in
`TrustProxies`. A deployment that fronts the Worker with its own proxy
(nginx/Traefik) and compares `ip()` against the PHP app will see a DIFFERENT
value: PHP answers the header the proxy appended, the edge answers
`cf-connecting-ip`. Both are the trusted-proxy answer for their host; they are
not interchangeable. Port the route, or normalise the proxy's header, if the app
compares IPs across the two rungs.

### Vendor resolution for the build tools (M69, #375)

Every PHP helper under `tools/` resolves the framework through
`lw_vendor_autoload_for($appRoot)` (in `tools/_root.php`), which honours — in
order — `LW_VENDOR_DIR`, `COMPOSER_VENDOR_DIR`, and finally `<app>/vendor`. Set
one of them when the app's vendor directory lives somewhere else (a monorepo
hoist, a shared cache): without it the helper exits 3 (`the framework's
validation.php is missing`) or the build reports a vendor it cannot read.
`tools/validation-messages.php` and the rest of the `*-dump` helpers all take the
same path; an app whose `App\` namespace maps to a non-default directory is a
different axis (see the composer-free note in MAP.md). The JS tools that reach
into vendor resolve the same two layouts — `<LW_VENDOR_DIR>/…` and
`<LW_VENDOR_DIR>/vendor/…` — so a vendor-less app keeps the framework's
translation files (`tools/config-dump.mjs`) and its PSR-4 map
(`classFile()` in `tools/static.mjs`); `tools/tests/vendor-dir.test.mjs` pins
both against an app with no `vendor/` of its own.
