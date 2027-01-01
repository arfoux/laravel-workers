# Plan: stop making `composer install` a prerequisite

> **Status:** the prerequisite is gone — `build.mjs` auto-provisions a composer-free
> vendor-lite tree when neither `LW_VENDOR_DIR` nor `vendor/autoload.php` exists
> (`tools/vendor-lite.mjs`; option E below). The user-facing story is in
> [`docs/DEPLOY.md`](DEPLOY.md) §"Zero-touch / CI"; this file keeps the plan, its
> measurements and the open evidence.

## 1. First, the claim needs correcting

"Every project must run `composer install` first" is **not true** — and on the
default path Composer is not needed at all.

The build boots the real app through PHP helpers that need an autoloader, but
since option E landed (`tools/vendor-lite.mjs`) it no longer needs Composer to
provide one: when neither `LW_VENDOR_DIR` nor `vendor/autoload.php` exists,
`build.mjs` provisions a composer-free vendor-lite tree itself (from
`composer.lock`, or by resolving `composer.json` against packagist when the app
has no lock).

| Situation | Is `composer install` needed? |
|---|---|
| A Laravel app you already run locally (`php artisan serve` works) | **No.** `vendor/` is already there. `npx laravel-workers build` needs nothing. |
| A fresh `git clone` | **No manual step** — `build.mjs` provisions vendor-lite automatically. `composer install --no-dev` is only the fallback when `composer.json` `autoload-files` point outside the vendor tree; vendor-lite detects that and says so. |
| CI | **No** — the same auto-provision, or point `LW_VENDOR_DIR` at a warm cache (`npx laravel-workers vendor:ensure` warms it). |

Observed in this session, before option E landed: I cloned `laravel/laravel`,
paid 379 s once, and then every one of the ~12 subsequent builds needed no
Composer at all. The prerequisite was **once per checkout**, not once per build —
and vendor-lite is what removes even that once.

The original complaint was narrower: *the first build in a fresh checkout or CI
job is slow, and the tool does not explain why or offer a cheaper route.*

## 2. The cost is really in the boots, not the install

Measured on the Laravel 13 skeleton (while six audit agents were also running,
so these are upper bounds):

| Thing | Measured |
|---|---|
| `composer install` (cold Composer cache) | **379 s** |
| One bare Laravel boot (`autoload` + `bootstrap/app.php` + `Kernel`) | **2815 / 3064 / 5101 ms** |
| PHP spawns in `build.mjs` | **16 by static count** (measured pre-Track E); `prerender` was 1 per route, `compile-view` 1 per view, `class-dump` 1 per class |

A 40-route / 15-view app pays roughly **60 boots ≈ 3–5 minutes** — every single
build, not just the first. That is the number worth attacking, and it makes the
vendor question mostly disappear: pay the install once, then have fast builds.

> **Update (Track E, landed):** `prerender.php` now renders every URI in one
> boot and `compile-view.php --batch` compiles a whole view wave per boot, so the
> 40-route/15-view figure above is now a handful of boots, not ~60. The
> measurements in this plan are unchanged — they justify the vendor decision as
> recorded.

> **Update (Track F, landed 2026-10-27):** the boot count is now **measured**,
> not static: **5 Laravel boots** on the 43-route fixture (schema, snapshots,
> route/error views, metadata, controller views) + 1 `php -r` interpreter
> probe; routes, config, schedule, events, class metadata, constants and
> controller extraction are pure Node. The build cache
> (`tools/build-cache.mjs`, content key over the build inputs) makes an
> unchanged-input rebuild run **0 boots** (≈1.3 s vs ≈35 s measured). The
> per-boot costs above remain the model for what a changed input still pays.

## 3. Options, cheapest first

### A. Explain it (no code risk, do first)

`vendor/ not found — run composer install` is true and actionable but omits the
two things that remove the sting:
- that this is **once per checkout**, and an app that already runs locally
  already has `vendor/`;
- the **fastest** command for a build-only checkout.

Proposed message:

```
vendor/ not found — the build boots your app, so it needs its dependencies.
  one-time per checkout:  composer install --no-dev
  (an app you already run locally already has vendor/ — nothing to do)
  see docs/DEPLOY.md ("Zero-touch / CI") for the vendor-lite cache recipe
```

Cost: minutes. Risk: none.

Status: **superseded by auto-provisioning** — the build now tries vendor-lite
first and prints a failure note pointing at `vendor:ensure` / `LW_VENDOR_DIR`
only when provisioning fails (including the `autoload-files` case that needs
`composer install --no-dev`).

### B. `composer install --no-dev`

The build needs the app to boot, not to run tests. `laravel/laravel` dev-requires
PHPUnit, Faker, Pint, Sail, Collision, Mockery, Pail — none of which the boot
touches.

Needs one measurement before it becomes the documented default: does the build
still succeed on `--no-dev`? Some apps register dev-only providers. If it works,
this is the single biggest constant-factor win available, and it costs nothing.

Status: **not measured; no longer on the default path.** vendor-lite installs
only the lock's production closure (nothing dev is ever installed), so `--no-dev`
matters only for the fallback where `composer.json` `autoload-files` point
outside the vendor tree (see `docs/DEPLOY.md`). No timing was recorded here.

### C. Reuse a `vendor/` you already have — `LW_VENDOR_DIR`

CI almost always has a cached vendor; monorepos have a sibling app with the same
lock file. Let the operator point at it:

```
LW_VENDOR_DIR=/path/to/cached/vendor npx laravel-workers build
```

Implementation: `tools/_root.php` already resolves the app root through
`LW_APP_ROOT`. Add the same pattern for the vendor path, and have `build.mjs`
pass it through. The Composer autoloader is relocatable (`__DIR__`-relative), so
a copied or hardlinked tree works.

Cost: small. Risk: low. Win: removes the install entirely for CI with a warm
cache.

Status: **landed.** `tools/_root.php` exposes `lw_vendor_autoload()` (resolved
app root) and `lw_vendor_autoload_for($appRoot)` (the oracle scripts, which
resolve their own root from argv/env and must not be redirected to
`LW_APP_ROOT`). All PHP helpers require through it, and `build.mjs` passes
`LW_VENDOR_DIR` to every child. With `LW_VENDOR_DIR` set, `lw_app_root()` accepts
an app that has `artisan` + `bootstrap/app.php` even when it has no `vendor/` —
that is the point.

One site could not be redirected: the app's own `artisan` file hardcodes
`require __DIR__.'/vendor/autoload.php'`. So the build no longer shells out to
`php artisan route:list`; `tools/routes-dump.php` boots the console kernel
itself through the resolved autoloader and asks Artisan for the same command,
emitting the same JSON.

### D. One long-lived PHP dispatcher (the real fix for "lama banget")

Replace the 16+ `execFileSync(PHP, …)` calls with **one** PHP process that boots
Laravel once and serves the existing helpers over a JSON-lines protocol on
stdin/stdout:

```
{"cmd":"route:list"}          -> the same JSON route:list emits
{"cmd":"config"}              -> the same config-dump JSON
{"cmd":"model","fqcns":[…]}   -> the same model-dump JSON
{"cmd":"prerender","route":…} -> the same prerender JSON
```

Every `tools/*.php` becomes a handler in one dispatcher file that reuses the same
bootstrap. The helpers keep their output byte-for-byte, so no oracle test
changes.

Expected effect: N boots → 1. For the 40-route app above, ~3–5 minutes of boot
cost collapses to ~3–5 seconds. This is the change that answers the actual
complaint.

Cost: medium — one new file plus rewiring 16 call sites; the risk is behavioural
drift between the one-shot helpers and the dispatcher, which the existing
oracle/shadow tests will catch. Sequence it after A–C so the low-risk wins land
first.

Secondary wins while in there:
- batch the three `model-dump.php` calls (lines 1004, 1015, 1137) into one;
- `compile-view.php` runs twice for `/` (lines 621 and 1278) — call once;
- the `.cache/laravel-workers/` dumps are written but never read back; make them
  a real cache keyed on source mtime + `composer.lock` so an unchanged app
  re-builds in seconds.

### E. A content-addressed `vendor/` cache

Keep the installed tree under
`<cache>/laravel-workers/vendor/<sha256(composer.lock + php version)>` and reuse
it across projects and builds.

Win: the second project with the same lock file costs nothing. Cost: medium —
invalidation, disk usage, and Composer's path-repositories (which do embed
absolute paths). Only worth building if A–D leave a real gap.

Status: **landed** as `tools/vendor-lite.mjs` / `npx laravel-workers vendor:ensure`.
Keyed on `sha256(composer.lock + PHP version + platform)`, provisioned by fetching
each dist zip straight from its URL and extracting it (no composer) into
`<cache>/vendor-lite/<16 hex>`, and a hit costs ~0.18 s against ~39 s of fetch+extract.

The known trade: Composer's path-repositories embed absolute paths, so a tree
installed for one checkout is not guaranteed to be portable to a different path.
The cache therefore stores the lock hash, not the app path, and a project that
uses path repositories gets a hit that may be wrong — the build's own boot is
what catches it (it fails loudly rather than silently). Tracked in §5.

#### `vendor-lite --lock`: the pinning file, and what it is not

A lock-less app (the stock `laravel/laravel` skeleton ships none) resolves its
production requires from packagist on every cold cache. `--lock` writes a
`composer.lock` for that resolved set so the *next* build reads a lock instead.
It is a **pinning file for vendor-lite**, not a Composer-authored lock.
`packages` carries the production closure vendor-lite installs; `packages-dev`
carries the dev closure resolved for the lock only (`includeDev`), minus every
name already in `packages` — that is what keeps `composer validate` green on a
skeleton. Before that, `packages-dev: []` made it exit 2 with `Required (in
require-dev) package "..." is not present in the lock file.` (audit #805, Composer 2.9.0;
re-measured on Composer 2.9.4 / PHP 8.3.30). Nothing dev is ever installed: `readLockPackages()` reads
`packages` only, so a lock that lists Pint or PHPUnit in `packages-dev` still
installs none of them. `content-hash` is Composer's own recipe over the same
`composer.json`, so the lock is not called stale. An app that wants a
Composer-authored lock, with Composer's own solver and its own pinning rules,
should still run `composer update`.

### F. Rejected: ship a bundled framework

Bundling `laravel/framework` inside laravel-workers would break the one
guarantee the project is built on. The whole design is *compile against the
app's real framework version* (COMPILED.md §"PHP pin": oracle = PHP 8.3.30,
byte-parity tests). A bundled framework of a different version would silently
change behaviour — and the app's own packages (Sanctum, Inertia, …) are needed to
boot regardless. **Reject.**

### G. Rejected as a default: a `--no-boot` mode

Parse `routes/*.php` with `php-parser` and skip Laravel entirely. It would work
with zero vendor — but route groups, middleware aliases and provider-registered
routes are runtime facts, so a partial parse would diverge *silently*. This repo's
stated invariant is "silent divergence is the only real failure"
(COMPILED.md §0). **Reject as a default.** If ever built, it must be an explicit
`--approximate` mode that prints `READINESS: UNVERIFIED` and refuses to claim
parity.

## 4. Recommended order

| Step | Change | Cost | Answers |
|---|---|---|---|
| 1 | **A** — the message | minutes | "why does it want Composer at all?" — **superseded** (auto-provision + failure note) |
| 2 | **B** — `--no-dev`, if it holds | one measurement | "the install is slow" — **not measured; not on the default path** |
| 3 | **C** — `LW_VENDOR_DIR` | small | "CI should not re-install" — **landed** |
| 4 | **D** — one PHP dispatcher | medium | **"the build is slow"** — the actual complaint |
| 5 | **E** — vendor cache | medium | only if 1–4 leave a gap — **landed** (`vendor:ensure`) |

Steps 1-3 remove the *prerequisite*; step 4 removes the *slowness*. `laravel-workers`
now auto-provisions that `vendor/` itself via the composer-free `vendor-lite`
installer, so **no manual step is required at all**: a fresh clone or CI job just builds.
The byte-parity guarantee comes from booting the real app either way.

## 5. Open evidence

- `composer install --no-dev` timing — never measured; only the fallback for
  `composer.json` `autoload-files` outside the vendor tree, and vendor-lite never
  installs dev packages anyway.
- Real-project confirmation that a warm-CI `vendor/` reuse works — needs the
  multi-project sweep results.
- `vendor-lite` and Composer path-repositories: a cache hit is keyed on the lock
  file alone, so two checkouts at different absolute paths can collide. The
  failure is loud (the boot fails), but it is not prevented. Needs a real app
  that uses `repositories: [{type: path}]` to settle whether the hash should
  also include the checkout path.
