// kernel/tests/router-oracle.test.mjs - kernel/router.mjs vs Laravel's router.
//
// tools/router-oracle.php builds the same route declarations in a real
// Illuminate\Routing\Router and matches Illuminate\Http\Request objects
// through RouteCollection::match(), so host lowercasing, parameter binding,
// fallback ordering, 405 and automatic OPTIONS come from the framework itself.
// Every answer here - match result, params, fallback flag, Allow verbs - is
// compared one-for-one with kernel/router.mjs `match()` / `allowedMethods()`.
//
// Needs a real Laravel app (PHP 8.3 + vendor/): LW_LARAVEL_APP, or parity-app /
// e2e-app at the repo root. Without one it SKIPS with the reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTable, match, allowedMethods } from '../router.mjs';
import { oracleAppRoot, oracleSkip } from './oracle-app.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ORACLE = path.resolve(here, '..', '..', 'tools', 'router-oracle.php');
const PHP = process.env.PHP_BIN || 'php';
const APP = oracleAppRoot();
const skip = !APP
  ? oracleSkip('router-oracle.test.mjs')
  : spawnSync(PHP, ['-v'], { stdio: 'ignore' }).status !== 0
    ? `no PHP interpreter (${PHP})`
    : false;

/** URI-encode a path value the way a browser encodes a segment. */
const enc = (value) => encodeURIComponent(value);

const GET = ['GET', 'HEAD'];

// ---------------------------------------------------------------------------
// Cases: patterns, optional params, in-segment params, catch-alls, literal *
// ---------------------------------------------------------------------------
const PATTERN_CASE = {
  name: 'patterns',
  routes: [
    { uri: '/', name: 'root', methods: GET },
    { uri: '/known', name: 'known', methods: GET },
    { uri: '/posts/{post}', name: 'post', methods: GET, wheres: { post: '[0-9]+' } },
    { uri: '/posts/archive', name: 'archive', methods: GET },
    { uri: '/shadow/{slug}', name: 'shadow', methods: GET },
    { uri: '/shadow/fixed', name: 'fixed', methods: GET },
    { uri: '/users/{id?}', name: 'user', methods: GET },
    { uri: '/a/{b?}/c', name: 'mid-opt', methods: GET },
    { uri: '/img/{name}.png', name: 'image', methods: GET },
    { uri: '/api/v{version}/items', name: 'versioned', methods: GET, wheres: { version: '\\d+' } },
    { uri: '/files/{path}', name: 'files', methods: GET, wheres: { path: '.*' } },
    { uri: '/stars/{name*}', name: 'literal-star', methods: GET },
    { uri: '/enc/{v}', name: 'encoded', methods: GET, wheres: { v: '.*' } },
  ],
  requests: [
    { method: 'GET', path: '/' },
    { method: 'GET', path: '//' },
    { method: 'HEAD', path: '/' },
    { method: 'GET', path: '/known' },
    { method: 'GET', path: '/known/' },
    { method: 'GET', path: '/known///' },
    { method: 'GET', path: '/known?x=1' },
    { method: 'HEAD', path: '/known?x=1' },
    { method: 'GET', path: '/posts/42' },
    { method: 'GET', path: '/posts/42/' },
    { method: 'GET', path: '/posts/archive' },
    { method: 'GET', path: '/posts/abc' },
    { method: 'GET', path: '/shadow/fixed' },
    { method: 'GET', path: '/shadow/anything' },
    { method: 'GET', path: '/users' },
    { method: 'GET', path: '/users/' },
    { method: 'GET', path: '/users/5' },
    { method: 'GET', path: '/a/c' },
    { method: 'GET', path: '/a/1/c' },
    { method: 'GET', path: '/a/x/c' },
    { method: 'GET', path: '/img/logo.png' },
    { method: 'GET', path: '/img/a.b.png' },
    { method: 'GET', path: '/img/.png' },
    { method: 'GET', path: `/api/v${enc('1')}/items` },
    { method: 'GET', path: '/api/v12/items' },
    { method: 'GET', path: '/api/vx/items' },
    { method: 'GET', path: '/files/a/b/c.txt' },
    { method: 'GET', path: '/files/a%2Fb' },
    { method: 'GET', path: '/files/' },
    { method: 'GET', path: '/files' },
    { method: 'GET', path: '/stars/anything' },
    { method: 'GET', path: `/stars/${enc('{name*}')}` },
    { method: 'GET', path: `/stars/${enc('{name*}')}/` },
    { method: 'GET', path: '/stars/' },
    { method: 'GET', path: `/enc/${enc('a/b')}` },
    { method: 'GET', path: '/enc/a%2Fb' },
    { method: 'GET', path: '/enc/%7Bx%7D' },
    { method: 'GET', path: '/enc/a%20b' },
    { method: 'GET', path: '/enc/a%2Bb' },
    { method: 'GET', path: '/enc/%zz' },
  ],
};

// ---------------------------------------------------------------------------
// Requirements: Unicode UCP shorthands, boundaries, dotall, hex escapes,
// identity escapes, Unicode properties, anchors, capturing groups.
// ---------------------------------------------------------------------------
const REQUIREMENT_SPECS = [
  { expr: '\\w+', values: ['abc', 'é', '_', 'a_1', '١٢', '123', 'a-b', 'a b', '😀', '𐐀', ''] },
  { expr: '\\W+', values: ['---', ' ', 'é', '😀', 'a', '٣', '𐐀', ''] },
  { expr: '\\d+', values: ['123', '١٢', '12a', 'a', ''] },
  { expr: '\\D+', values: ['abc', 'é', 'a1', '١', ''] },
  {
    expr: '\\s+',
    values: [
      ' ',
      '\u00A0',
      '\u1680',
      '\u2000',
      '\u200A',
      '\u2028',
      '\u2029',
      '\u202F',
      '\u205F',
      '\u3000',
      '\u0085',
      '\u180E',
      '\t',
      '\n',
      '\u000B',
      '\u000C',
      '\r',
      '\uFEFF',
      'A',
      '',
    ],
  },
  { expr: '\\S+', values: ['abc', '\uFEFF', '\u00A0', 'A', '😀', ''] },
  { expr: '\\bfoo\\b', values: ['foo', 'foobar', 'afoo', 'a foo', 'foo bar', 'éfoo', 'foo-bar', 'foo_', 'fooé', 'foo😀'] },
  { expr: '\\b\\w+', values: ['abc', 'é', '-abc', '😀', '_x'] },
  { expr: 'a\\Bb', values: ['ab', 'a-b', 'a b', 'aé'] },
  { expr: '\\w+\\b', values: ['abc', 'a-b', 'é'] },
  { expr: '.*\\bfoo\\b.*', values: ['x foo y', 'xfoo', 'fooé', 'foo😀', 'é foo', '𐐀foo', 'foo'] },
  { expr: '.*a\\Bb.*', values: ['xabz', 'xa-bz', 'ab', 'a b', 'aé'] },
  { expr: '.', values: ['a', 'é', '😀', '\n', 'ab', ''] },
  { expr: '.{2}', values: ['ab', '😀a', 'é😀', 'abc', 'a', ''] },
  { expr: '\\x{00E9}+', values: ['é', 'ée', 'e', ''] },
  { expr: '\\x{1F600}', values: ['😀', 'a', ''] },
  { expr: 'a\\-b', values: ['a-b', 'ab', ''] },
  { expr: 'a\\:b', values: ['a:b', 'ab', ''] },
  { expr: 'a\\#b', values: ['a#b', 'ab', ''] },
  { expr: 'a\\@b', values: ['a@b', 'ab', ''] },
  { expr: '\\p{L}+', values: ['abc', 'é', '中', '١', 'a1', ''] },
  { expr: '\\pL+', values: ['abc', 'é', 'a1', ''] },
  { expr: '\\p{^L}+', values: ['123', 'a1', 'é', '', '😀'] },
  { expr: '^[a-z]+$', values: ['abc', 'ABC', 'a1', ''] },
  { expr: '\\A[a-z]+\\z', values: ['abc', 'a1', ''] },
  { expr: 'a', values: ['a', 'b', ''] },
  { expr: 'z', values: ['z', 'a', ''] },
  { expr: '(ab|cd)+', values: ['ab', 'abcd', 'abx', ''] },
  { expr: '(?<inner>a|b)+', values: ['ab', 'b', 'c', ''] },
  { expr: '[\\w-]+', values: ['a-b', 'é_', 'a b', '١-٢', ''] },
  { expr: '[a\\:b]+', values: ['a:b', 'a-b', 'ab'] },
  { expr: '[\\s]+', values: [' ', '\u00A0', '\uFEFF', 'a', ''] },
  { expr: '[\\d]+', values: ['123', '١٢', 'a', ''] },
  { expr: '[^\\w]+', values: ['---', 'é', ' ', ''] },
  { expr: '\\w', values: ['a', '_', '٣', 'é', 'a', '-', ''] },
];

const REQUIREMENT_CASE = { name: 'requirements', routes: [], requests: [] };
for (let i = 0; i < REQUIREMENT_SPECS.length; i++) {
  const spec = REQUIREMENT_SPECS[i];
  const uri = `/r${i}/{v}`;
  REQUIREMENT_CASE.routes.push({
    uri,
    name: `r${i}`,
    methods: GET,
    wheres: { v: spec.expr },
  });
  for (const raw of spec.values) {
    REQUIREMENT_CASE.requests.push({
      method: 'GET',
      path: `/r${i}/${raw === '' ? '' : enc(raw)}`,
      expect: `r${i} expr ${JSON.stringify(spec.expr)} value ${JSON.stringify(raw)}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Hosts / domains: host lowercasing, port stripping, domain routes first,
// domain requirement replacement + case-insensitivity, optional host token.
// ---------------------------------------------------------------------------
const HOST_CASE = {
  name: 'hosts',
  routes: [
    { uri: '/same', name: 'plain', methods: GET },
    {
      uri: '/same',
      name: 'domain',
      methods: GET,
      domain: '{sub}.example.com',
      wheres: { sub: '[a-z]+' },
    },
    { uri: '/only-domain', name: 'only-domain', methods: GET, domain: 'only.example.com' },
    {
      uri: '/catch-host',
      name: 'catch-host',
      methods: GET,
      domain: '{sub}.catch.example.com',
      wheres: { sub: '.*' },
    },
    { uri: '/default-host', name: 'default-host', methods: GET, domain: '{sub}.default.example.com' },
    { uri: '/opt-host', name: 'opt-host', methods: GET, domain: '{sub?}.opt.example.com' },
    {
      uri: '/num-host',
      name: 'num-host',
      methods: GET,
      domain: '{num}.num.example.com',
      wheres: { num: '[0-9]+' },
    },
    {
      uri: '/scheme-host',
      name: 'scheme-host',
      methods: GET,
      domain: 'http://scheme.example.com',
    },
    {
      uri: '/named-host',
      name: 'named-host',
      methods: GET,
      domain: '{sub}.named.example.com',
      wheres: { sub: '(?<inner>[a-z]+)' },
    },
    {
      uri: '/both/{id}',
      name: 'both',
      methods: GET,
      domain: '{id}.both.example.com',
    },
    {
      uri: '/optboth/{id?}',
      name: 'optboth',
      methods: GET,
      domain: '{id}.optboth.example.com',
    },
    {
      uri: '/post-domain',
      name: 'post-domain',
      methods: ['POST'],
      domain: '{sub}.post.example.com',
    },
  ],
  requests: [
    { method: 'GET', path: '/same', host: 'localhost' },
    { method: 'GET', path: '/same', host: 'other.test' },
    { method: 'GET', path: '/same', host: 'acme.example.com' },
    { method: 'GET', path: '/same', host: 'ACME.example.com' },
    { method: 'GET', path: '/same', host: 'ACME.Example.COM:8443' },
    { method: 'GET', path: '/same', host: 'acme9.example.com' },
    { method: 'GET', path: '/only-domain', host: 'only.example.com' },
    { method: 'GET', path: '/only-domain', host: 'ONLY.EXAMPLE.COM:8080' },
    { method: 'GET', path: '/only-domain', host: 'other.example.com' },
    { method: 'GET', path: '/catch-host', host: 'a.b.catch.example.com' },
    { method: 'GET', path: '/catch-host', host: 'catch.example.com' },
    { method: 'GET', path: '/default-host', host: 'default.example.com' },
    { method: 'GET', path: '/default-host', host: 'a.b.default.example.com' },
    { method: 'GET', path: '/default-host', host: 'foo.default.example.com' },
    { method: 'GET', path: '/opt-host', host: 'opt.example.com' },
    { method: 'GET', path: '/opt-host', host: 'acme.opt.example.com' },
    { method: 'GET', path: '/num-host', host: '123.num.example.com' },
    { method: 'GET', path: '/num-host', host: 'abc.num.example.com' },
    { method: 'GET', path: '/scheme-host', host: 'scheme.example.com' },
    { method: 'GET', path: '/scheme-host', host: 'other.example.com' },
    { method: 'GET', path: '/named-host', host: 'acme.named.example.com' },
    { method: 'GET', path: '/named-host', host: 'other.example.com' },
    { method: 'GET', path: '/both/path', host: 'acme.both.example.com' },
    { method: 'GET', path: '/both/path', host: 'ACME.both.example.com' },
    { method: 'GET', path: '/optboth', host: 'acme.optboth.example.com' },
    { method: 'GET', path: '/optboth/x', host: 'acme.optboth.example.com' },
    { method: 'POST', path: '/post-domain', host: 'acme.post.example.com' },
    { method: 'GET', path: '/post-domain', host: 'acme.post.example.com' },
    { method: 'POST', path: '/post-domain', host: 'other.test' },
  ],
};

// ---------------------------------------------------------------------------
// Fallback ordering, methods, 405 and automatic OPTIONS.
// ---------------------------------------------------------------------------
const FALLBACK_CASE = {
  name: 'fallback-methods',
  routes: [
    {
      fallback: true,
      uri: '/{fallbackPlaceholder}',
      name: 'fallback',
      methods: GET,
      wheres: { fallbackPlaceholder: '.*' },
    },
    { uri: '/known', name: 'known', methods: GET },
    { uri: '/multi', name: 'multi', methods: ['GET', 'HEAD', 'POST'] },
    { uri: '/only-post', name: 'only-post', methods: ['POST'] },
    { uri: '/only-put', name: 'only-put', methods: ['PUT'] },
    { uri: '/explicit-options', name: 'explicit-options', methods: ['OPTIONS'] },
  ],
  requests: [
    { method: 'GET', path: '/known' },
    { method: 'GET', path: '/missing' },
    { method: 'GET', path: '/missing/deep/path' },
    { method: 'GET', path: '/' },
    { method: 'HEAD', path: '/known' },
    { method: 'HEAD', path: '/missing' },
    { method: 'POST', path: '/known' },
    { method: 'POST', path: '/missing' },
    { method: 'DELETE', path: '/known' },
    { method: 'POST', path: '/multi' },
    { method: 'GET', path: '/multi' },
    { method: 'DELETE', path: '/multi' },
    { method: 'GET', path: '/only-post' },
    { method: 'POST', path: '/only-post' },
    { method: 'OPTIONS', path: '/known' },
    { method: 'OPTIONS', path: '/missing' },
    { method: 'OPTIONS', path: '/only-post' },
    { method: 'OPTIONS', path: '/only-put' },
    { method: 'OPTIONS', path: '/multi' },
    { method: 'OPTIONS', path: '/explicit-options' },
    { method: 'GET', path: '/explicit-options' },
  ],
};

// ---------------------------------------------------------------------------
// Duplicate registration: Laravel keys by domain+uri per method so a later
// declaration replaces the earlier one IN ITS ORIGINAL POSITION.
// ---------------------------------------------------------------------------
const DUPLICATE_CASE = {
  name: 'duplicate-registration',
  routes: [
    { uri: '/dup/{p}', name: 'dup-first', methods: GET, wheres: { p: '.*' } },
    { uri: '/dup/fixed', name: 'dup-fixed', methods: GET },
    { uri: '/dup/{p}', name: 'dup-last', methods: GET, wheres: { p: '[a-z]+' } },
  ],
  requests: [
    { method: 'GET', path: '/dup/fixed' },
    { method: 'GET', path: '/dup/123' },
    { method: 'GET', path: '/dup/abc' },
    { method: 'GET', path: '/dup/a/b' },
  ],
};

const CASES = [PATTERN_CASE, REQUIREMENT_CASE, HOST_CASE, FALLBACK_CASE, DUPLICATE_CASE];

function jsTable(routes) {
  return normalizeTable(
    routes.map((def) => {
      const entry = {
        uri: def.fallback ? '/{fallbackPlaceholder}' : def.uri,
        name: def.name ?? null,
        methods: def.methods,
        domain: def.domain ?? null,
      };
      if (def.wheres) entry.wheres = def.wheres;
      if (def.fallback) entry.fallback = true;
      return entry;
    })
  );
}

function jsAnswer(table, req) {
  const request = { method: req.method, path: req.path };
  if (req.host) request.host = req.host;
  const m = match(table, request);
  if (m) {
    return {
      status: 200,
      name: m.route.name ?? null,
      params: m.params,
      fallback: m.route.fallback === true,
      allow: [],
    };
  }
  const allow = allowedMethods(table, request);
  if (allow.length === 0) {
    return { status: 404, name: null, params: {}, fallback: false, allow: [] };
  }
  if (String(req.method).toUpperCase() === 'OPTIONS') {
    return { status: 'autoOptions', name: null, params: {}, fallback: false, allow };
  }
  return { status: 405, name: null, params: {}, fallback: false, allow };
}

test('router matches Laravel on patterns, requirements, hosts, fallback, OPTIONS and 405', { skip }, () => {
  const payload = {
    cases: CASES.map((c) => ({
      name: c.name,
      routes: c.routes,
      requests: c.requests.map((r) => ({
        method: r.method,
        path: r.path,
        host: r.host ?? 'localhost',
      })),
    })),
  };
  const out = execFileSync(PHP, [ORACLE, APP], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const answers = JSON.parse(out);
  assert.equal(answers.length, CASES.length);

  let checked = 0;
  const statusCount = { 200: 0, 404: 0, 405: 0, autoOptions: 0 };
  let fallbackHits = 0;
  let paramHits = 0;
  for (let ci = 0; ci < CASES.length; ci++) {
    const kase = CASES[ci];
    const table = jsTable(kase.routes);
    assert.equal(answers[ci].length, kase.requests.length);
    for (let ri = 0; ri < kase.requests.length; ri++) {
      const req = kase.requests[ri];
      const php = answers[ci][ri];
      const js = jsAnswer(table, { method: req.method, path: req.path, host: req.host ?? 'localhost' });
      const label =
        req.expect ??
        `${kase.name}: ${req.method} ${req.host ?? 'localhost'}${req.path}`;
      assert.deepEqual(js, php, label);
      statusCount[String(php.status)]++;
      if (php.fallback) fallbackHits++;
      if (typeof php.params === 'object' && php.params !== null && Object.keys(php.params).length > 0) {
        paramHits++;
      }
      checked++;
    }
  }
  // Not a vacuous "both sides agree on 404": the corpus hits every outcome.
  assert.ok(checked > 250, `expected a broad corpus, checked ${checked}`);
  assert.ok(statusCount[200] > 100, `matched responses: ${statusCount[200]}`);
  assert.ok(statusCount[404] > 50, `404 responses: ${statusCount[404]}`);
  assert.ok(statusCount[405] >= 4, `405 responses: ${statusCount[405]}`);
  assert.ok(statusCount.autoOptions >= 4, `auto OPTIONS responses: ${statusCount.autoOptions}`);
  assert.ok(fallbackHits >= 6, `fallback matches: ${fallbackHits}`);
  assert.ok(paramHits > 80, `responses with captured params: ${paramHits}`);
});
