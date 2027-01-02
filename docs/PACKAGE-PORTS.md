# The package-port fleet — routes, secrets, collisions

`registry.example.json` maps every route port whose path the fleet itself declares.
Copy the entries you use into your app's `registry.json` and copy those `<slug>.mjs` files into
your app's ports dir (`LW_PORTS_DIR`, default `ports/`) — the build copies them into
`dist/src/ports/` and refuses (`--strict`) a key that is not in `route:list` or a slug with no file.
Ports with no canonical path (helpers, middleware ports, path-supplied templates and an alternate
handler for a colliding path) are classified in *Fleet classification* below instead of being
given a made-up registry key.

**Keys are route paths, not verb+path**: one entry covers every verb on that path (the build emits
one port controller per path). A `{param}` key is the Laravel route pattern; a `:param` form is
NOT matched and fails the build.

## The seven named packages — one verdict each

The table below is the branding claim: it says what a port actually answers, and what is
deliberately **not** claimed. Every verdict is quoted from the generated research archive
`docs/archive/PACKAGES-RESEARCH.md` (line reference in the last column); no capability is
invented here. "Full port" means a shipped `ports/packages/<slug>.mjs` handler on a route in
`registry.json`; "half port" means only the HTTP seam is covered; "compile-only" means the
package ships no runtime — its scaffolding is ordinary compiled app code.

| Package (research version) | Verdict | What the edge really answers | What it does **not** answer | Source |
|---|---|---|---|---|
| `laravel/socialite` (v5.31.0) | full port | authorize redirect + callback, `state` in an HttpOnly cookie, code→token exchange, guard login | the vendor provider classes / `Socialite::` facade (LW002) | `PACKAGES-RESEARCH.md:86-91` |
| `laravel/reverb` (v1.12.0) | auth-half port only | `POST /broadcasting/auth` signed by WebCrypto with the app secret; guarded channels take identity from the session guard, never from `channel_data` | the long-running WebSocket daemon (`reverb:start`, ReactPHP socket) and broadcast listeners (LW002) | `PACKAGES-RESEARCH.md:165-169` |
| `spatie/laravel-permission` (v8.5.0) | guarded D1 port | `hasRole` / `hasPermissionTo` / `hasAnyRole` + guarded writes over `roles` / `permissions` / `model_has_*`, with guard identity required before any write | the vendor provider, `HasRoles` trait, Blade directive and per-user cache; anonymous writes | `PACKAGES-RESEARCH.md:111-119` |
| `maatwebsite/excel` (v4.0.6) | CSV-only port | CSV writer over D1 rows | XLSX (needs PHP `zip`/`xml`/`gd2` + PhpSpreadsheet), queued exports, styles/formulas/charts; XLSX answers an explicit 406, never a fake file | `PACKAGES-RESEARCH.md:281-286` |
| `filament/filament` (v5.11.2) | refuse | nothing from the vendor runtime; an app can still read/write D1 behind its own compiled Blade routes | panel resources, tables, forms, modals, Livewire/Alpine interaction (LW002/LW004) | `PACKAGES-RESEARCH.md:371-374` |
| `laravel/breeze` (v2.4.2) | compile / install-only | the Blade scaffold it installs — routes, controllers, views and auth flow — compiles like any app code | the installer itself (dev-only) and Inertia/Vue/React SPA presets; Inertia JSON is a phase-3 port, not a claim here | `PACKAGES-RESEARCH.md:105-110` |
| `barryvdh/laravel-debugbar` (v4.4.5) | refuse (dev-only) | nothing from the vendor collectors | query/log/request collectors bound through a provider + middleware; the documented substitution is D1 metrics plus `wrangler tail` | `PACKAGES-RESEARCH.md:390` |

The showcase app wires the four real seams and exercises them end to end; its `README.md` and
`docs/PORT-TESTING.md` carry the app-side route matrix. This file only owns the fleet contract.

### Livewire is excluded explicitly — not a port

`livewire/livewire` has no port and no runtime at the edge (this is a refusal contract, not an
unstated gap):

- **Installed apps still build.** Blade views compile with only the exact Livewire flag-off
  morph guards stripped (`compiler/src/livewire-markers.mjs`); an unknown guard payload is left
  in place so the build fails loud instead of shipping a different body. The views are not
  claimed as a Livewire render.
- **Component classes and APIs refuse.** A controller class that looks like a Livewire
  component (`render()`/`mount()` instead of the routed method) is refused with `LW004` and a
  port hint (`compiler/src/controller.mjs`); `Livewire\…`/`Volt\…` APIs fail loud with `LW002`.
  Vendor `/livewire/*` routes are outside the route scan — declaring one in `registry.json`
  requires a hand-written port.
- **No interaction is claimed.** There is no component lifecycle, server round-trip,
  `wire:model`/`wire:click` handling, or morphing; a compiled Blade view plus an ordinary
  compiled handler or JSON/Inertia port is the substitute. No configuration re-enables
  Livewire. Evidence: `MAP.md:229`, `docs/archive/PACKAGES-RESEARCH.md:363-369`,
  `compiler/tests/livewire-markers.test.mjs`, and `docs/CLAIM-COVERAGE.md` rows 27 and 56.

## Secrets the handlers read (set them as Worker secrets, never in the registry)

| Slug(s) | Secret / binding |
|---|---|
| `sanctum`, `sanctum-spa-cookie` | `APP_KEY` (token cookie); D1 `personal_access_tokens` (via `ensureSchema`) |
| `passport-oauth` | `PASSPORT_PRIVATE_KEY` (RS256, WebCrypto) |
| `cashier-stripe` | `STRIPE_WEBHOOK_SECRET` (a `checkout.session.completed` with an unexpanded `subscription` string defers projection to `customer.subscription.*`) |
| `cashier-paddle` | `PADDLE_WEBHOOK_SECRET` |
| `lemonsqueezy` | `LEMON_SQUEEZY_WEBHOOK_SECRET` |
| `scout-meilisearch` | `MEILISEARCH_HOST`, `MEILISEARCH_KEY` |
| `scout-algolia` | `ALGOLIA_APP_ID`, `ALGOLIA_KEY` (fallback `ALGOLIA_API_KEY`) |
| `pusher`, `reverb` | `PUSHER_APP_ID` / `PUSHER_APP_KEY` / `PUSHER_APP_SECRET` (Reverb uses its own app key/secret) |
| `mailgun-mail` | `MAILGUN_DOMAIN`, `MAILGUN_SECRET` |
| `postmark-mail` | `POSTMARK_TOKEN` |
| `slack-notification` | `SLACK_WEBHOOK_URL` or the bot token |
| `twilio-sms` | `TWILIO_SID`, `TWILIO_TOKEN`, `TWILIO_FROM` |
| `fortify-two-factor` | `APP_KEY` (TOTP secret encryption); D1 `two_factor_*` (via `ensureSchema`) |
| `laravel-socialite-*` | per-provider client id/secret (`GITHUB_CLIENT_ID`, ...) for github/google/facebook; the extra shapes add a location var: `AZURE_TENANT`, `KEYCLOAK_BASE`+`KEYCLOAK_REALM`, `COGNITO_DOMAIN`+`COGNITO_REGION`, `OKTA_ORG` |
| `ai-sdk` | per-provider LLM key, chosen per model: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`; D1 `agent_conversations`, `agent_conversation_messages` (via `ensureSchema`, best-effort) |
| `mcp` | no secret — `MCP_TOOLS` / `MCP_PROMPTS` bindings (the tool/prompt registries), optional `MCP_SERVER_NAME` / `MCP_SERVER_VERSION` / `MCP_PROTOCOL_VERSION` |
| `pulse` | no secret; D1 `pulse_entries`, `pulse_aggregates` (via `ensureSchema`) |
| `bugsnag` | `BUGSNAG_API_KEY` |
| `webhook-client` | `WEBHOOK_CLIENT_SECRET` (optional `WEBHOOK_CLIENT_SIGNATURE_HEADER`); D1 `webhook_calls` (via `ensureSchema`) |
| `webhook-server` | `WEBHOOK_SERVER_SECRET`; D1 `webhook_server_calls` (via `ensureSchema`); helper with no default route |
| `site-search` | `MEILISEARCH_HOST` (+ optional `MEILISEARCH_KEY`/`MEILISEARCH_API_KEY`), optional `SITE_SEARCH_INDEX`/`SCOUT_INDEX` |
| `telegram-notification` | `TELEGRAM_BOT_TOKEN` |
| `discord-notification` | `DISCORD_WEBHOOK_URL` (Incoming Webhook) or `DISCORD_BOT_TOKEN` (+ `DISCORD_CHANNEL`) |
| `expo-notification` | `EXPO_ACCESS_TOKEN` (optional — Bearer auth raises the rate limit) |
| `fcm-notification` | `FCM_SERVICE_ACCOUNT_JSON` (raw or base64), `FCM_PROJECT_ID` (optional — falls back to the service account's `project_id`) |
| `webpush-notification` | `WEBPUSH_VAPID_PRIVATE_KEY`, `WEBPUSH_VAPID_SUBJECT` (optional `WEBPUSH_TTL` / `WEBPUSH_URGENCY`); D1 `webpush_subscriptions` (via `ensureSchema`) |
| `onesignal-notification` | `ONESIGNAL_APP_ID`, `ONESIGNAL_REST_API_KEY` (optional `ONESIGNAL_LANGUAGE`) |
| `jwt-auth` | `JWT_SECRET` (HS256), optional `JWT_TTL`; D1 `users` (via `ensureSchema`) |
| `firebase-php-jwt` | `FIREBASE_PROJECT_ID`, optional `FIREBASE_JWKS_URL` |
| `auth0` | `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_REDIRECT_URI` (optional `AUTH0_AUDIENCE`) |
| `glide` | `CF_IMAGE_RESIZING_ZONE`, optional `GLIDE_ORIGIN` |
| `localization` (middleware) | no secret — plain Wrangler vars `LOCALES`, `DEFAULT_LOCALE`, `HIDE_DEFAULT_LOCALE_IN_URL` |
| `analytics` | `GA4_PROPERTY_ID`, `GA4_SERVICE_ACCOUNT_JSON` (JWT minted from the service account) |
| `apple-signin` | `APPLE_TEAM_ID`, `APPLE_CLIENT_ID`, `APPLE_P8_PRIVATE_KEY`; optional `APPLE_KEY_ID`, `APPLE_REDIRECT_URI` |
| `dompdf` | `PDF_API_KEY`; optional `PDF_PROVIDER` (`docraptor` or `cf-browser-rendering`), `CF_ACCOUNT_ID` (required for `cf-browser-rendering`) |
| `echo` | `BROADCAST_KEY`/`BROADCAST_SECRET`, or provider keys `REVERB_KEY`/`REVERB_SECRET`, `PUSHER_KEY`/`PUSHER_SECRET`; D1 `channel_memberships`, `personal_access_tokens` |
| `flare` | `FLARE_KEY`, `FLARE_PROJECT_KEY` |
| `horizon-metrics` | no secret — D1 `job_metrics` (via `ensureSchema`) |
| `midtrans-webhook` | `MIDTRANS_SERVER_KEY`; D1 `transactions` (via `ensureSchema`) |
| `mollie-webhook` | `MOLLIE_API_KEY` (required); optional `MOLLIE_WEBHOOK_SECRET` — a legacy unsigned webhook is still accepted; D1 `mollie_payments` (via `ensureSchema`) |
| `multitenancy` | no secret — D1 `tenants` (via `ensureSchema`) |
| `welcome-notification` | `MAILGUN_DOMAIN` + `MAILGUN_SECRET`, or `POSTMARK_TOKEN`; optional `MAIL_PROVIDER` |
| `xendit-webhook` | `XENDIT_CALLBACK_TOKEN`; D1 `invoices` (via `ensureSchema`) |
| `csp-middleware` (helper) | no secret — Wrangler var `CSP_POLICY` or `ctx.body.policy` |
| `honeypot-middleware` (helper) | no secret — optional Wrangler var `HONEYPOT_MIN_DELTA_MS` |
| `response-cache` (middleware) | no secret — uses the request's `ctx.db` (D1); optional non-secret `RESPONSE_CACHE_TTL` seconds (default 300) |
| `inertia` (page handler) | no secret — optional Wrangler vars `APP_VERSION` / `INERTIA_VERSION` |

DB-backed ports create their tables lazily through their exported `ensureSchema` on the request
path; `dist/schema.sql` is generated from the app's Laravel migrations and does **not** fold the
port tables in. The complete DDL for every port-owned table is catalogued in
`docs/D1-SCHEMA.md`; apply it manually (`wrangler d1 execute`) if you want those tables
pre-provisioned before the first request. Every port calls `ensureSchema` itself, so a cold D1
works without a pre-apply (the two ports that previously did not — `echo` and
`webpush-notification` — now ensure their schema through the shared cached helper).

## Route seams — the paths the newer ports answer

Each new port is one registry slug (one file); a slug may answer several paths when it dispatches
on the resolved verb + path. Every row below except `localization` (a middleware port) and
`webhook-server` (a helper with no default route) is in `registry.example.json`; the path-less
helpers/templates are covered in *Fleet classification*.

| Slug | Route(s) | Notes / substitution |
|---|---|---|
| `ai-sdk` | `POST /ai/chat` | Non-streaming `generate()` only — the SSE handler is not ported. The runtime now accepts `ReadableStream` bodies (`kernel/router.mjs:551-565`, `tools/tests/packages-streaming-runtime.test.mjs`), so the remaining gap is port implementation, not a transport contract. Tools dispatch via `env.ai_tool_runners`. |
| `mcp` | `POST /mcp` | JSON-RPC 2.0 (`initialize` / `tools/list` / `tools/call` / `prompts/list`). STDIO needs a child process (unavailable in a Worker); the SSE handler is not ported even though `ReadableStream` bodies are supported. |
| `pulse` | `GET /pulse`, `POST /pulse/record` | Dashboard is a JSON aggregation over `pulse_entries` (`?range=<minutes>`), not the HTML UI. |
| `bugsnag` | `POST /bugsnag/notify` | 1:1 transport swap of the notify API POST. |
| `webhook-client` | `POST /webhooks/{name}` | Receiving side: HMAC-SHA256 verify (constant-time) before the D1 write; unverified calls are never stored. |
| `webhook-server` | — (helper, no default route) | Sending side helper: `kernel/hmac.mjs`'s `hmacSha256Base64` (imported as `signPayload` by the port) computes `base64(HMAC-SHA256(secret, rawBody))` and the handler stamps `webhook-timestamp`; **the example registry maps no `/webhook-server/send` route** (an exposed handler is an authenticated signing oracle plus arbitrary-https egress). If an app maps its own path, an authenticated caller is required (see *seam routes*), caller-supplied `headers` are lowercased and can never override or duplicate the three canonical headers, and the outbound fetch uses `redirect: 'manual'` so a 3xx is surfaced/logged rather than followed past the https-only check. |
| `site-search` | `GET /site-search` | Proxies Meilisearch `POST /indexes/{uid}/search`; indexing is out-of-band (Searchable/Scout sync is vendor code, LW002). |
| `telegram-notification` | `POST /notify/telegram` | Token rides in the URL path (`/bot{TOKEN}/sendMessage`). |
| `discord-notification` | `POST /notify/discord` | Webhook wins over the Bot API when both are configured; on the webhook path `to`/`channel` is a thread target (`?thread_id=`, Discord's query parameter — a JSON body field is dropped by Discord). |
| `expo-notification` | `POST /notify/expo` | `EXPO_ACCESS_TOKEN` is optional (sends unauthenticated without it). |
| `fcm-notification` | `POST /notify/fcm` | FCM v1 HTTP API only; the deprecated legacy server-key path is not ported. The project id is `FCM_PROJECT_ID`, or the service account's own `project_id` when the env var is absent (kreait's `Factory::getProjectId()`). |
| `webpush-notification` | `POST /notify/webpush` | RFC 8291 encrypt + RFC 8292 VAPID. The subscription row is the **app's own** (the browser's `PushManager.getSubscription()` result stored through D1): this port only reads it by `id`, or takes it inline in the body. |
| `onesignal-notification` | `POST /notify/onesignal` | REST API key as HTTP Basic (username, no password). |
| `jwt-auth` | `POST /auth/jwt/login`, `GET /auth/jwt/user` | HS256 (the stateless `tymon/jwt-auth` default), not Passport's RS256; bcryptjs verifies Laravel's `$2y$`. |
| `firebase-php-jwt` | `POST /auth/firebase/verify` | Verifies a Firebase ID token against Google's JWKS (RS256), `kid`-matched. |
| `auth0` | `POST /auth/auth0/callback` | Stops at the `authorization_code` token exchange; when the caller sends `state`, it is verified against the `oauth_state` cookie before any fetch, otherwise CSRF validation belongs to the caller. Compose with `firebase-php-jwt` for offline `id_token` verify. |
| `glide` | `GET /img/{path}` | Transform delegated to Cloudflare Image Resizing (`/cdn-cgi/image`) — no GD/Imagick. `w` is required (422 without it). |
| `analytics` | `GET /analytics` | spatie/laravel-analytics run-report over the GA4 Data API; a Google service account mints the Bearer token. Query-driven (`metrics`, `dimensions`, `dateRange`), not the Laravel dashboard UI. |
| `apple-signin` | `POST /auth/apple/callback` | Socialite Apple `form_post` callback: the one-time `code` is exchanged at Apple's token endpoint; the identity comes from that exchange. The posted `state` is checked against the `oauth_state` cookie before any fetch (401 on mismatch). |
| `dompdf` | `POST /pdf/generate` | Substitution, not 1:1 — an external renderer returns the PDF bytes base64; there is no PHP Dompdf engine at the edge. |
| `flare` | `POST /flare/report` | Flare report transport; a caller-supplied `stacktrace` replaces PHP's local capture. |
| `horizon-metrics` | `GET /horizon/metrics`, `POST /horizon/record` | D1 `job_metrics` per-queue aggregation and a JSON dashboard in place of Horizon's Redis UI. |
| `midtrans-webhook` | `POST /midtrans/webhook` | Provider-called: the `signature_key` body field is checked against `MIDTRANS_SERVER_KEY`; a `transaction_status` inconsistent with the signed `status_code` is rejected `400`; D1 `transactions` is keyed by `order_id` so a provider retry is idempotent. Stale/out-of-order callbacks ACK `200` while the monotonic upsert only advances the paid lifecycle and leaves terminal failures untouched. |
| `multitenancy` | `POST /tenants`, `GET|POST /tenants/{tenantKey}` | D1 `tenants` create/resolve. A **seam route** — the caller must be authenticated (`guardUserId`); tenant↔user membership stays app-side. |
| `welcome-notification` | `POST /welcome-notify` | Thin router over `mailgun-mail` / `postmark-mail`; no SMTP at the edge. |
| `xendit-webhook` | `POST /xendit/webhook` | Provider-called: `x-callback-token` is verified in constant time before the D1 `invoices` write; stale/out-of-order callbacks ACK `200` and leave the stored row untouched (monotonic `PENDING` → `PAID` → `SETTLED`, or `PENDING` → `EXPIRED`). |
| `localization` | — (middleware; under `middlewarePorts`) | **Middleware port**, not a route port: declare it under `middlewarePorts`. Returns `null` (continues to the route handler) for a prefixed or unprefixed path, setting `ctx.locale` on the way; the only response it produces is the `HIDE_DEFAULT_LOCALE_IN_URL` 302. |

## Seam routes — a route whose Laravel counterpart is app-side code

Some mapped routes have **no counterpart route in Laravel**. Their Laravel side is a facade or a
driver that app code calls inside a request the app itself already authenticated
(`Mail::send()`, `Notification::send()`, `$user->assignRole()`, `broadcast()`,
`WebhookCall::dispatch()`, `Prism::chat()`, `Gate`/`can:`): the package is a library, and
Laravel never exposes it as a public path.

At the edge the HTTP route is only a seam for a caller outside the app — app code reaches the
same capability through `compiler/package-bindings.mjs` (facade → `rt.<primitive>`) and the port's
exported functions, never by fetching its own URL. So a seam route must not be anonymous: without
a caller, `POST /broadcast` triggers events on any channel with the app's Pusher secret,
the `webhook-server` handler is a signing oracle plus arbitrary-https egress if an app maps it
(the example registry deliberately maps no default route), and
`/model/{modelType}/{modelKey}/roles/{action}` grants any role to any model key.

Rule: **a seam route requires an authenticated caller.** The identity is the platform guard's
(`ctx.user()` in `kernel/http.mjs`, or a `ctx.user_id` a `middlewarePorts` guard wrote —
`guardUserId()` in `kernel/packages/port-ctx.mjs`); it is never a body/query/params value.
No identity → `401` before any DB write, any signature, any outbound `fetch` — answered through
`unauthorized()` in `kernel/packages/port-ctx.mjs`, so the status, the shared JSON envelope and
Laravel's own `Unauthenticated.` body (`kernel/auth.mjs`) are written once rather than per port.
The port's exported functions stay ungated: an app's own job or Worker call is in-process, not an
HTTP request.

Currently gated this way: `permission` (all routes), `pusher` `/broadcast`, `webhook-server`
(when an app maps its handler), `pusher`/`reverb` on `/broadcasting/auth` (guarded channels only),
`maatwebsite-excel` `/export`, `multitenancy` (both routes: create + resolve), and every HTTP
route of `discord-notification`, `expo-notification`, `fcm-notification`, `mailgun-mail`,
`onesignal-notification`, `postmark-mail`, `slack-notification`, `telegram-notification`,
`twilio-sms`, `webpush-notification`, `ai-sdk` (`/ai/chat`), `mcp` (`/mcp`), `pulse`
(`/pulse` and `/pulse/record`), `bugsnag` (`/bugsnag/notify`), `glide` (`/img/{path}`),
`analytics` (`/analytics`), `dompdf` (`/pdf/generate`), `flare` (`/flare/report`),
`horizon-metrics` (`/horizon/metrics` and `/horizon/record`) and `welcome-notification`
(`/welcome-notify`). `scout-algolia` (`/1/indexes/{name}/query`) is a check rather than a
gate: it requires the caller's `X-Algolia-Application-Id`/`X-Algolia-API-Key` headers to
*match* `ALGOLIA_APP_ID`/`ALGOLIA_KEY` (constant-time) and answers `403` when either is
absent — an omitted header must never proxy through the worker's own key.

Provider-called webhooks (`webhook-client`, `midtrans-webhook`, `xendit-webhook`, `cashier-stripe`) are the
deliberate exception: their caller is the provider, so HMAC/signature verification is the
authentication; an app-side user guard would reject every real delivery. Persistence is
defensive against provider retries: Midtrans and Xendit ACK stale/out-of-order callbacks `200`
but only apply monotonic status transitions (Midtrans also rejects a `transaction_status`
inconsistent with the signed `status_code`); Stripe's `checkout.session.completed` with an
unexpanded `subscription` string id defers subscription projection to the
`customer.subscription.*` events that carry the object. A port's exported in-process helpers stay
ungated — for example `send(body, env)` in `mailgun-mail` and `postmark-mail`, which
`welcome-notification` calls directly.

The kernel-side helpers these ports lean on (`kernel/packages/`): `ai.mjs` (provider adapters +
tool loop), `google-oauth.mjs` (Google service-account RS256 JWT → OAuth2 access token; the
`fcm-oauth.mjs` binding is the same mint with the FCM scope and env var), `webpush-crypto.mjs` (ECDH/HKDF/
AES-128-GCM + VAPID), `notify-http.mjs` (shared `fetch`/auth/response mapping), `port-ctx.mjs`
(the `normalizePortCtx` every handler starts with), `port-schema.mjs` (the cached per-binding
`ensureSchema` bootstrap DB-backed ports run on the request path), `port-errors.mjs` (the shared
missing-configuration `500`: `missingConfig()` / `ConfigurationError`), and the page-composition helpers `menu.mjs`,
`navigation.mjs`, `html.mjs`, `options.mjs`, `csp.mjs`, `response-cache.mjs`, `honeypot.mjs`,
`seo.mjs`, `gtm.mjs`, `streaming-runtime.mjs` used by the compiled app rather than registered as
routes. Those files are copied by the build — they are not registry slugs.

## Collisions — pick one per route, never ship two keys for the same path

Route-pair collisions: none among the newer ports — `webhook-client` owns `/webhooks/{name}` and
the `webhook_calls` D1 table, while `webhook-server` is a helper with no default route in the
example registry and owns the separate `webhook_server_calls` table (an app that maps its own
`webhook-server` path does not collide with `/webhooks/{name}`).

| Path | Ports that answer it | Note |
|---|---|---|
| `/broadcasting/auth` | `pusher`, `reverb`, `echo` | Only one broadcast backend is installed in a real app. The example maps it to `reverb` and `/broadcast` to `pusher`; a Pusher-only app should move `/broadcasting/auth` to `pusher`. All three sign a `private-`/`presence-` channel only for a request that carries an identity (`ctx.user()` / a `middlewarePorts`-written `ctx.user_id` for pusher+reverb, a Sanctum token for `echo`) and answer `401` otherwise — Laravel requires a user for a guarded channel; the presence `user_id` comes from that identity, never from `channel_data`. The **bodies are shared** (`kernel/packages/broadcast.mjs`): `401`/`403` use Laravel's error key `{"message": …}` (Laravel renders `AccessDeniedHttpException` — and its `AuthorizationException` — that way, with an empty text the ports replace by a helpful one), while the `422` for a missing `socket_id`/`channel_name` is the ports' own guard: Laravel has no such case, an empty `channel_name` takes the `403` path too. |
The example keeps `/broadcasting/auth` on `reverb`; `echo` is the **alternative** handler for that
same path, not a second registry key (JSON would silently keep the last duplicate).

Route-key uniqueness is enforced by JSON: a duplicate key silently keeps the last one, so a bad
registry fails at request time, not build time — keep the pairs in this table apart.

## Fleet classification — the 16 slugs missing from the original example

The inventory that found 63 `ports/packages/*.mjs` files against 47 registry slugs turned up 16
unregistered slugs. They are not one homogeneous set: nine own a fixed path and are now
registered; seven are documented here instead of being given a path the source never declares.

### Route ports now in the example registry (9 slugs, 11 paths)

`analytics` (`GET /analytics`) · `apple-signin` (`POST /auth/apple/callback`) · `dompdf`
(`POST /pdf/generate`) · `flare` (`POST /flare/report`) · `horizon-metrics` (`GET /horizon/metrics`,
`POST /horizon/record`) · `midtrans-webhook` (`POST /midtrans/webhook`) · `multitenancy`
(`POST /tenants`, `GET|POST /tenants/{tenantKey}`) · `welcome-notification` (`POST /welcome-notify`) ·
`xendit-webhook` (`POST /xendit/webhook`).

Every path above is the one written in the port's own header/tests; each slug also has a row in
*Route seams* and in `tools/port-manifest.mjs`. `multitenancy` is additionally a seam route and
keeps the `guardUserId` requirement documented there.

### Route ports with no canonical path (3 slugs)

- `echo` answers `POST /broadcasting/auth`, the path the example assigns to `reverb`. JSON cannot
  carry two keys for one path, so it is the **alternative** handler in *Collisions*, not a second
  registry entry.
- `mollie-webhook` is a provider-called webhook receiver: the port, its tests and the docs never
  declare a path. The app picks the path when it maps the slug; `/mollie/webhook` here would be a
  guess, so none is written.
- `inertia` maps as `{ "<path>": "inertia" }` — the page path is the app's route, not a fleet
  constant. Its named `redirect()` export serves controller ports that need a 303.

### Middleware ports (2 slugs)

- `localization` — URL-locale resolver under `middlewarePorts`; sets `ctx.locale` and normally
  returns `null` (see *Middleware ports*).
- `response-cache` — GET hit / store-after-origin / mutating-request purge under `middlewarePorts`.
  A hit short-circuits with the stored response; on a miss the origin handler runs and the router
  calls the port's `afterResponse(ctx, env, response)` hook, which stores anonymous public GET 2xx
  string-body responses only (never `set-cookie` or `cache-control: private`/`no-store`, host in
  the key). Mutating verbs purge the path across query variants/hosts and return `null`; credentialed
  requests (`authorization`, `proxy-authorization`, `cookie`, `ctx.user_id`/`ctx.user`) bypass both
  read and write. TTL: optional non-secret `RESPONSE_CACHE_TTL` seconds, default 300 (invalid or
  non-positive falls back to 300).

Neither owns a route: both require a request-time handler of their own.

### Helper ports, not routes and not `middlewarePorts` (3 slugs)

- `csp-middleware` — returns the CSP header value and per-request nonce for a compiled view
  handler to stamp; it does not render HTML.
- `honeypot-middleware` — validates a POST form body and returns a JSON verdict (`200 {ok:true}`
  on pass, `403` on failure). It is **not** a `middlewarePorts` drop-in: that response would
  short-circuit the route instead of continuing to its handler. The build-wired equivalent is the
  separate `kernel/packages/honeypot.mjs` primitive.
- `webhook-server` — **no default route**: the example registry does not map
  `/webhook-server/send` (the original audit flagged the exposed handler as an authenticated
  signing oracle plus arbitrary-https egress). Its handler remains available if an app chooses to map a custom path itself, and the
  underlying `hmacSha256Base64` helper in `kernel/hmac.mjs` stays available to app code; a mapped
  handler still requires an authenticated caller, reserves the canonical headers
  case-insensitively, and uses `redirect: 'manual'`.

All three are listed as non-route entries in `tools/port-manifest.mjs` (keyed by slug, `methods: []`);
`inertia` and the two middleware ports (`localization`, `response-cache`) are there too. The
kernel's `csp`/`honeypot`/`response-cache` primitives are distinct files from these port slugs.

## Middleware ports — the run-around seam

A registry slug normally **owns** a route: the router dispatches to it and its response is the
answer. A **middleware port** runs *before* the route's own handler instead, on the same `ctx`:

```json
{ "middlewarePorts": { "/localization": ["localization"] } }
```

The list is ordered (several ports chain). Returning `null`/`undefined` **continues** to the next
port, then the route handler; any state written onto `ctx` (e.g. `ctx.locale`) is visible there.
Returning `{ status, headers, body }` **short-circuits** — the handler never runs. The route must
still have a request-time handler of its own (a compiled controller or a `ports` entry); the build
refuses a `middlewarePorts` route without one, because a snapshot/unhandled route is answered by
the asset bundle and the port would never run.

The fleet's middleware ports are `localization` (mcamara/laravel-localization's
`LaravelLocalizationRedirectFilter`) and `response-cache` (full-page GET cache). Both are
non-route entries keyed by slug in `tools/port-manifest.mjs` with `methods: []` — never route
ports in `registry.example.json`.

After the route handler returns its response, the router runs each middleware port's optional
`afterResponse(ctx, env, response)` hook in reverse middleware order. `response-cache` uses this
hook to store the rendered response on a GET miss: only anonymous public GET 2xx responses with a
string body are stored; responses with `set-cookie`, `cache-control: private`/`no-store`, or a
stream/binary body are not. The cache key includes the request host, credentialed requests
(`authorization`, `proxy-authorization`, `cookie`, `ctx.user_id`/`ctx.user`) bypass read and write,
and mutating verbs purge the path across query variants/hosts before passing through. TTL is the
optional non-secret `RESPONSE_CACHE_TTL` env var in seconds (default 300; invalid/non-positive falls
back to 300).

## The shape a handler answers

See *A route port, in practice* below. In short: `ctx.request` from the router is the
compiled kernel `Request` whose accessors are METHODS; every fleet handler starts with
`ctx = normalizePortCtx(ctx)`, and `tools/tests/packages-wiring.test.mjs` proves the fleet answers on
that ctx (not a hand-built one).

### Missing server configuration — 500, `code: "configuration_error"`

A port whose required Worker secret/var is absent cannot serve that request, and the
configuration is static (retrying cannot make it appear). It answers **HTTP 500** — not
`501` (an unimplemented stub), `502` (a bad upstream), or `503` (which invites a retry) —
through `missingConfig()` in `kernel/packages/port-errors.mjs`, with
`content-type: application/json`, `cache-control: no-store`, and the body
`{"error":"<NAME> not configured","code":"configuration_error","missing":["<NAME>"]}`.
`error` names the absent env var(s), `code` is the stable classifier, and `missing` lists
every required env var absent for that request (never a value). `dompdf` and `glide`
also keep their `{ "ok": false }` envelope field. A config guard that throws instead of
returning a response throws `ConfigurationError` from the same module and maps it in the
handler catch via `missingConfig(err.missing, { message: err.message })`.

| Port | Missing-config site / provider rule | Env var(s) reported in `missing` |
|---|---|---|
| `apple-signin` | token-exchange config guard (all absent names listed together) | `APPLE_TEAM_ID`, `APPLE_CLIENT_ID`, `APPLE_P8_PRIVATE_KEY` |
| `cashier-paddle` | webhook signature verification | `PADDLE_WEBHOOK_SECRET` |
| `cashier-stripe` | webhook signature verification | `STRIPE_WEBHOOK_SECRET` |
| `dompdf` | before provider request | `PDF_API_KEY`; plus `CF_ACCOUNT_ID` when `PDF_PROVIDER=cf-browser-rendering` |
| `echo` | broadcast-auth signing config (throw site mapped in the handler catch) | `BROADCAST_KEY` and/or `BROADCAST_SECRET` (the `REVERB_*` / `PUSHER_*` aliases are accepted; only the absent canonical side is listed) |
| `firebase-php-jwt` | before JWKS lookup | `FIREBASE_PROJECT_ID` |
| `glide` | before image-resize fetch | `CF_IMAGE_RESIZING_ZONE` |
| `lemonsqueezy` | webhook signature verification | `LEMON_SQUEEZY_WEBHOOK_SECRET` |
| `midtrans-webhook` | before signature check | `MIDTRANS_SERVER_KEY` |
| `mollie-webhook` | before payment reconcile fetch | `MOLLIE_API_KEY` (`MOLLIE_WEBHOOK_SECRET` stays optional: unsigned legacy webhooks work; a present signature without it is 401) |
| `webhook-client` | before signature verification | `WEBHOOK_CLIENT_SECRET` |
| `webhook-server` | before signing an outbound call (standalone handler; no default route in the example) | `WEBHOOK_SERVER_SECRET` |
| `webpush-notification` | before VAPID signing/send | `WEBPUSH_VAPID_PRIVATE_KEY`, `WEBPUSH_VAPID_SUBJECT` (every absent name, in that order) |
| `xendit-webhook` | before callback-token check | `XENDIT_CALLBACK_TOKEN` |

## Writing your own port (guard, route, middleware) and worked examples

Moved out of [`README.md`](../README.md). A **guard port** answers `auth()->user()` for a guard
driver the app registers itself; a **route port** answers a route whose body the transpiler cannot
compile; a **middleware port** runs around a compiled handler. All three are declared in
`registry.json` and copied into `dist/src/ports/` verbatim.

### A guard port, in practice (the recipe)

The refusal is **config-level**, decided before any route is compiled, so `ignore`
on the guarded routes does not help — `ignore` answers "who serves this route",
and the question here is "what does `auth()->user()` mean". Two paths end green:

1. **Declare the port.** `registry.json` at the app root
   (`{"guards": {"seal": "seal-guard"}}`) plus `ports/seal-guard.mjs`. The build
   resolves the slug, refuses an unknown slug or a port without `user()`, emits
   `dist/src/guard-ports.generated.mjs` with a static `import` per declaration
   (never a dynamic module load — the Workers runtime forbids it) and copies the
   port file verbatim into `dist/src/ports/`. A bare import inside the port is
   resolved by Wrangler when it bundles `dist/src/worker.mjs`, so declare that
   dependency in the app's `package.json`.
2. **Stop declaring the guard** — move the flow off `auth.guards` (a signed
   cookie read in your own middleware). The refusal disappears with the
   declaration; the PHP `Auth::extend()` registration can stay for local dev and
   the test oracle, which is the path the fixture proves.

The port module is exactly this shape:

```js
// ports/seal-guard.mjs
export default {
  async user(ctx) {
    const id = await readToken(ctx.request, ctx.app.env.SEAL_KEY);
    return id === null ? null : ctx.app.models.User.find(ctx.app.db, id);
  },
};
```

`user(ctx)` is required; `validate` / `login` / `logout` / `userById` are
optional. `ctx` is
`{ request, guard, driver, config, app: { config, db, models, env, session, cookieJar } }`
(`kernel/auth.mjs`, `PortedGuard.portCtx`) — the app's bindings live under
`ctx.app.*`, never at the top level, and the request object is the compiled
request (its cookies through the same accessor the kernel's own session guard
uses). Only the driver is yours: `auth:seal` still resolves through the compiled
`Authenticate`, and `auth()->user()`, the `guest` middleware, 401/redirect and
`Auth::viaRemember` remain compiled. `PortedGuard` calls the port **at most once
per guard per request** and drops the memo on `setRequest()`; a port that throws
keeps throwing (a failure must never degrade into "no user"), a port that answers
`null` is a guest. `kernel/tests/http.test.mjs` drives that whole pipeline
against a real port.

`npx laravel-workers build --scaffold` writes a stub port (answering `501`) for
every route that needs one — a guard port still has to be written by hand.

**Do not hand-roll the token format the port verifies.** Implement the provider's
`SPEC` and gate it with its official test vectors in both directions (PHP-minted
token unseals in JS, and the reverse), or use the provider's SDK. For sealed
`stseal.v1` cookies there is a worked example — keyring from the Worker bindings,
fail-closed `unsealOrNull`, rotation — in the `stateless-seal` recipe:
[`docs/recipes/laravel-workers.md`](https://github.com/arfoux/stateless-seal/blob/main/docs/recipes/laravel-workers.md).

### A route port, in practice (the recipe)

A **route port** is the other half of the guard port: a route whose body the
transpiler cannot compile (or that you simply prefer to write in JS) is answered
by a module instead of a compiled handler. Declare it in `registry.json`:

```json
{ "ports": { "/reports/{id}": "reports", "/reports": "reports" } }
```

The value is a **slug**, resolved to `<LW_PORTS_DIR>/<slug>.mjs` (the build copies
it verbatim into `dist/src/ports/`); `LW_PORTS_DIR` defaults to the app's `ports/`.
One module may answer several routes — the router hands it the same `ctx` for each,
so dispatch on `ctx.request.path()` (see below). `--strict` fails if a declared
route is not in `route:list`, or if a slug's file is missing.
Entries are keyed by path, so `ports`, `views`, and `middlewarePorts` must resolve to the same verb→action map and middleware on every domain variant of that URI (the build fails and names each `domain uri -> action` when they differ or use `Closure`/`ViewController`/`RedirectController`), while `ignore` stays allowed and reports every removed variant in the build log and declared gaps.

**The request object is the compiled kernel `Request`, and its accessors are
METHODS.** A port that reads `ctx.request.url`, `ctx.request.method` or `ctx.body`
as *properties* gets `undefined` and silently falls back to its own default — the
classic trap. Either read the methods:

```js
export default async function handler(ctx, env) {
  const id    = ctx.params.id;               // {param} captures only
  const m     = ctx.request.method();        // 'GET' | 'POST' | ...
  const body  = await ctx.request.json();    // parsed JSON (or null)
  const q     = ctx.request.query('q');      // one query-string value
  return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, m }) };
}
```

or call `normalizePortCtx(ctx)` (from `kernel/packages/port-ctx.mjs`) at the top,
which maps `ctx.request.method/url/pathInfo/header/query/json` onto `ctx.method`,
`ctx.path`, `ctx.query`, `ctx.header`, `ctx.body` so a port written against the
simpler shape works unchanged:

```js
import { normalizePortCtx } from '../../kernel/packages/port-ctx.mjs';
export default async function handler(ctx, env) {
  ctx = normalizePortCtx(ctx);
  return { status: 200, headers: {}, body: JSON.stringify({ path: ctx.path }) };
}
```

Handlers return `{ status, headers, body }` (async). `env` is the Worker's
bindings (`env.DB`, `env.APP_KEY`, ...). A port that answers a Wrangler-bundled
import must not rely on the path-segment form; `--scaffold` writes a `501` stub
for every route that needs a port.

The package ships **reference ports** for the popular packages under
`ports/packages/*.mjs`. Copy the ones you need into your app's ports dir and map
their routes; each DB-backed port exports `ensureSchema` and applies it lazily on the
request path (see the note above: `dist/schema.sql` covers the app's Laravel migrations,
not port tables). [`registry.example.json`](../registry.example.json) maps
every fixed-path route port — **55 route-port slugs → 90 registry paths** — and
[`docs/PACKAGE-PORTS.md`](PACKAGE-PORTS.md) lists the secrets each handler
reads and the route collisions (`/broadcasting/auth`, answered by both `pusher`
and `reverb`). `tools/tests/packages-wiring.test.mjs` builds a real app with a
subset wired and drives those routes on the router's own `ctx` — the guard against
a port that only passes its unit test.

#### A middleware port (runs around a handler)

A **middleware port** is a route port that runs BEFORE the route's own handler
instead of replacing it — the seam for a cross-cutting concern the transpiler
cannot compile (a URL-locale redirect, a response cache). Declare it under
`middlewarePorts`:

```json
{ "middlewarePorts": { "/localization": ["localization"] } }
```

The value is a **list of slugs** (ordering is explicit), resolved the same way
`ports` slugs are. Each runs in order on the SAME `ctx` the handler receives, so
state a port sets (`ctx.locale = 'es'`) is visible to the compiled controller
behind it. A port that returns `null`/`undefined` **continues** the chain; a
response (`{ status, headers, body }`) **short-circuits** it — the `localization`
port's `302` fires before the route handler ever runs, and a `response-cache` hit
answers the same way. On a miss the origin handler renders and the router calls each
middleware port's optional `afterResponse(ctx, env, response)` hook (reverse order)
so `response-cache` can store the rendered GET response.

The route still needs a request-time handler of its own (a compiled controller or
a `ports` entry). `--strict` refuses a `middlewarePorts` route with none: a port
declared for a snapshot or unhandled route would never run (the asset bundle
answers first), which is the silent no-op the seam exists to erase.

#### The fleet, by category

| Category | Ports (`ports/packages/*.mjs`) |
|---|---|
| **Auth & identity** | `sanctum`, `sanctum-spa-cookie`, `passport-oauth`, `fortify-confirmation`, `fortify-two-factor`, `laravel-socialite-redirect`, `laravel-socialite-callback`, `jwt-auth` (`/auth/jwt/login`, `/auth/jwt/user`), `firebase-php-jwt` (`/auth/firebase/verify`), `auth0` (`/auth/auth0/callback`) |
| **spatie** | `spatie-sitemap`, `spatie-settings`, `spatie-data`, `spatie-query-builder`, `spatie-translatable`, `spatie-enum`, `spatie-model-states`, `sluggable`, `tags`, `permission`, `activitylog` |
| **Search** | `scout-meilisearch`, `scout-algolia`, `site-search` (`GET /site-search`) |
| **Billing webhooks** | `cashier-stripe`, `cashier-paddle`, `lemonsqueezy` |
| **Realtime** | `pusher`, `reverb` |
| **Notifications** | `mailgun-mail`, `postmark-mail`, `slack-notification`, `twilio-sms`, `telegram-notification`, `discord-notification`, `expo-notification`, `fcm-notification`, `webpush-notification`, `onesignal-notification` |
| **AI & agents** | `ai-sdk` (`POST /ai/chat` — the `laravel/ai` Prism chat/tool-loop path), `mcp` (`POST /mcp` — Model Context Protocol server) |
| **Observability & ops** | `pulse` (`GET /pulse` dashboard + `POST /pulse/record`), `bugsnag` (`POST /bugsnag/notify`), `webhook-client` (`POST /webhooks/{name}`) |
| **Media & export** | `glide` (`GET /img/{path}`), `maatwebsite-excel` |
| **Kernel-level (wired by the build, not the registry)** | `csp` (CSP headers), `honeypot` (bot trap), `response-cache`, `menu`, `navigation`, `html`, `options`, `seo`, `gtm`, `fcm-oauth`, `webpush-crypto`, `streaming-runtime` |

Beyond the route ports above, `kernel/packages/*.mjs` carries the shared building
blocks the fleet composes (`port-ctx`, `notify-http`, `ai`, `oauth`, `socialite`,
`broadcast`, `token`, `totp`, `signedurl`, `webhook`, `validate`, …).

#### Three ports in practice

**Telegram notification** — `POST /notify/telegram`, a direct transport swap of
`laravel-notification-channels/telegram`'s Guzzle call to the Bot API. Secret:
`TELEGRAM_BOT_TOKEN`.

```js
// registry.json
{ "ports": { "/notify/telegram": "telegram-notification" } }

// the client POSTs the generic notification shape; `to` is the target chat_id
const res = await fetch(`${worker}/notify/telegram`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ to: 123456789, text: 'Deploy finished', parse_mode: 'Markdown' }),
});
// → Telegram's own {"ok":true,...} envelope, mapped 1:1 to {status,headers,body}
```

**AI chat** — `POST /ai/chat`, the non-streaming `generate()`/`chat()` path of
`laravel/ai` (the Prism SDK) including the tool-call loop. The provider key is
chosen per model (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` /
`GROQ_API_KEY`); the conversation is persisted best-effort to D1. Streaming (SSE)
is **not** ported — that is the recorded runtime gap.

```js
// registry.json
{ "ports": { "/ai/chat": "ai-sdk" } }

const res = await fetch(`${worker}/ai/chat`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'Summarise this changelog…' }],
    tools: [{ name: 'search_docs', description: '…', parameters: { /* JSON schema */ } }],
  }),
});
// → the completion; tool_calls are dispatched to the compiled tool classes and
//   fed back until the model finalises
```

**Pulse** — `GET /pulse` renders the dashboard summary, `POST /pulse/record`
records one entry, both over the D1 `pulse_entries`/`pulse_aggregates` tables the
port's `ensureSchema` creates.

```js
// registry.json
{ "ports": { "/pulse": "pulse", "/pulse/record": "pulse" } }

// record (a recorder, or your own middleware):
await fetch(`${worker}/pulse/record`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'request', path: '/posts', status: 200, duration_ms: 12 }),
});                                        // → 201 { entry: { id, ... } }

// dashboard:
const dash = await (await fetch(`${worker}/pulse?range=60`)).json();
// → { requests_count, errors_count, avg_duration, top_routes, per_minute }
```

---

