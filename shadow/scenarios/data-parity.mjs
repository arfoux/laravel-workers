// shadow/scenarios/data-parity.mjs — seeded data-rendering parity proof.
//
// Both sides receive the same rows through the PHP oracle's fixtures: the
// oracle inserts them into the app's real migrations, then the harness copies
// that seed sqlite file for the compiled worker/D1 shim. The steps are
// read-only so the rows never drift between the two replays.
//
// The data pages cover the pieces a real DB-backed page renders: ordered
// lists, pagination (first/middle/last/out-of-range page, metadata and
// previous/next URLs; the `pagination::tailwind` links view is deliberately
// outside this proof), escaped output, datetime formatting, boolean casting,
// null-vs-empty fields, and an empty list result (the detail branches are
// sampled across the seeded rows).
//
// The fixture-app routes/views are scaffolded by shadow/fixture-app.mjs.
// Run with:
//   node shadow/run.mjs --app <prepared-app> --scenarios shadow/scenarios/data-parity.mjs --build
// where `<prepared-app>` is a Laravel app prepared as in CI:
//   node shadow/fixture-app.mjs <app>
//   cd <app> && touch database/database.sqlite && cp .env.example .env &&
//     php artisan key:generate && php artisan migrate --force

export default {
  name: 'data-parity',
  user: { id: 1, name: 'Test User', email: 'u@example.com', password: 'secret' },
  fixtures: [
    {
      // id 1: null excerpt, non-empty published_at, escaped HTML/quotes in body.
      sql:
        "INSERT INTO posts (id, title, body, excerpt, published, published_at, created_at, updated_at) " +
        "VALUES (1, 'Alpha & \"One\"', " +
        "'<p>First <script>alert(1)</script> & \"quotes\"</p>', " +
        "NULL, 1, '2025-01-03 10:20:30', '2025-01-03 10:20:30', '2025-01-03 10:20:30')",
    },
    {
      // id 2: empty-string excerpt (distinct from NULL), null published_at,
      // and the SAME created_at as id 1: the secondary orderBy('id') decides
      // the tie on both sides.
      sql:
        "INSERT INTO posts (id, title, body, excerpt, published, published_at, created_at, updated_at) " +
        "VALUES (2, 'Beta — café', 'Second body with ''single'' quotes', '', 1, NULL, " +
        "'2025-01-03 10:20:30', '2025-01-03 10:20:30')",
    },
    {
      // id 3: non-null excerpt and published_at, escaped title/body/excerpt.
      sql:
        "INSERT INTO posts (id, title, body, excerpt, published, published_at, created_at, updated_at) " +
        "VALUES (3, 'Gamma <tag>', 'Contains <b>HTML</b> & ''padded''', " +
        "'Excerpt & <b>bold</b>', 1, '2025-02-14 00:00:00', '2025-01-02 09:00:00', '2025-01-02 09:00:00')",
    },
    {
      // id 4: the last published row on page 3.
      sql:
        "INSERT INTO posts (id, title, body, excerpt, published, published_at, created_at, updated_at) " +
        "VALUES (4, 'Delta', 'Older body', 'Non-null excerpt', 1, '2024-12-31 23:59:59', " +
        "'2025-01-01 00:00:00', '2025-01-01 00:00:00')",
    },
    {
      // id 5: a draft with the newest created_at: the published list must
      // exclude it, while its detail page must show the false boolean.
      sql:
        "INSERT INTO posts (id, title, body, excerpt, published, published_at, created_at, updated_at) " +
        "VALUES (5, 'Epsilon draft', 'Draft body', 'Draft excerpt', 0, NULL, " +
        "'2025-01-04 00:00:00', '2025-01-04 00:00:00')",
    },
    {
      // id 6: the newest published row; empty-string excerpt; same timestamp
      // as its published_at for the deterministic datetime format.
      sql:
        "INSERT INTO posts (id, title, body, excerpt, published, published_at, created_at, updated_at) " +
        "VALUES (6, 'Zeta', 'Newest body', '', 1, '2025-01-04 00:00:00', " +
        "'2025-01-04 00:00:00', '2025-01-04 00:00:00')",
    },
  ],
  steps: [
    // Published rows order id 6, 1, 2, 3, 4 (created_at desc, id asc on ties);
    // per-page is 2, so pages are [6,1], [2,3], [4], then an empty page 4.
    {
      label: 'GET /data-parity/posts (page 1, list)',
      method: 'GET',
      uri: '/data-parity/posts',
      jar: true,
      expectStatus: 200,
      expectBody: '<span class="title">Zeta</span>',
    },
    {
      label: 'GET /data-parity/posts?page=2 (list, tie order)',
      method: 'GET',
      uri: '/data-parity/posts?page=2',
      jar: true,
      expectStatus: 200,
      expectBody: '<span class="title">Beta — café</span>',
    },
    {
      label: 'GET /data-parity/posts?page=3 (list, last partial page)',
      method: 'GET',
      uri: '/data-parity/posts?page=3',
      jar: true,
      expectStatus: 200,
      expectBody: '<span class="title">Delta</span>',
    },
    {
      label: 'GET /data-parity/posts?page=4 (list, out-of-range page)',
      method: 'GET',
      uri: '/data-parity/posts?page=4',
      jar: true,
      expectStatus: 200,
      expectBody: 'page=4 last=3 total=5 per=2 first=0 lastItem=0',
    },
    {
      label: 'GET /data-parity/posts/1 (detail, null excerpt + escaping + date)',
      method: 'GET',
      uri: '/data-parity/posts/1',
      jar: true,
      expectStatus: 200,
      expectBody: '&lt;script&gt;alert(1)&lt;/script&gt;',
    },
    {
      label: 'GET /data-parity/posts/2 (detail, empty-string excerpt + null published_at)',
      method: 'GET',
      uri: '/data-parity/posts/2',
      jar: true,
      expectStatus: 200,
      expectBody: '<span class="excerpt-empty">EMPTY</span>',
    },
    {
      label: 'GET /data-parity/posts/3 (detail, non-null values)',
      method: 'GET',
      uri: '/data-parity/posts/3',
      jar: true,
      expectStatus: 200,
      expectBody: '<span class="excerpt-value">Excerpt &amp; &lt;b&gt;bold&lt;/b&gt;</span>',
    },
    {
      label: 'GET /data-parity/posts/5 (detail, draft boolean)',
      method: 'GET',
      uri: '/data-parity/posts/5',
      jar: true,
      expectStatus: 200,
      expectBody: '<dd class="published">draft</dd>',
    },
    {
      label: 'GET /data-parity/empty (empty result list)',
      method: 'GET',
      uri: '/data-parity/empty',
      jar: true,
      expectStatus: 200,
      expectBody: 'No published posts matched.',
    },
  ],
};
