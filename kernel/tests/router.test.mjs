// edge/kernel/tests/router.test.mjs
import assert from 'node:assert/strict';
import { normalizeTable, routeKey, match, allowedMethods, dispatch, validateTable } from '../router.mjs';
import { html } from '../response.mjs';

const routes = [
  { uri: 'up', name: null, methods: ['GET', 'HEAD'], domain: null },
  { uri: '/', name: null, methods: ['GET', 'HEAD'], domain: null },
  { uri: 'dbcheck', name: null, methods: ['GET', 'HEAD'], domain: null },
  { uri: 'storage/{path}', name: 'storage.local', methods: ['GET', 'HEAD'], domain: null },
  { uri: 'storage/{path}', name: 'storage.local.upload', methods: ['PUT'], domain: null },
];

const table = normalizeTable(routes);

// basic: 5 routes normalized with leading slashes
assert.equal(table.length, 5);
assert.equal(table[0].uri, '/up');
assert.equal(table[3].uri, '/storage/{path}');

// routeKey
assert.equal(routeKey(table[0]), 'GET /up');

// HEAD matched by GET route
let m = match(table, { method: 'HEAD', path: '/up' });
assert.ok(m, 'HEAD /up should match');
assert.equal(m.route.name, null);

// trailing slash normalization
m = match(table, { method: 'GET', path: '/up/' });
assert.ok(m, 'trailing slash should normalize');
assert.equal(m.route.uri, '/up');

// query string stripped
m = match(table, { method: 'GET', path: '/dbcheck?foo=bar' });
assert.ok(m);
assert.equal(m.route.uri, '/dbcheck');

// param capture + decodeURIComponent
m = match(table, { method: 'GET', path: '/storage/hello%20world.txt' });
assert.ok(m);
assert.equal(m.params.path, 'hello world.txt');

// method distinction: PUT vs GET on same uri
m = match(table, { method: 'PUT', path: '/storage/x' });
assert.ok(m);
assert.equal(m.route.name, 'storage.local.upload');
m = match(table, { method: 'GET', path: '/storage/x' });
assert.ok(m);
assert.equal(m.route.name, 'storage.local');

// unknown path -> null
assert.equal(match(table, { method: 'GET', path: '/nope' }), null);

// unknown method -> null (DELETE not registered)
assert.equal(match(table, { method: 'DELETE', path: '/up' }), null);

// Laravel's ValidatePathEncoding rejects a path whose rawurldecode()d bytes are
// malformed UTF-8; the route regex carries `u`, so no parameter is ever bound.
for (const bad of ['%FF', '%C3%28', '%80', 'a%FFb']) {
  assert.equal(match(table, { method: 'GET', path: `/storage/${bad}` }), null, bad);
  assert.deepEqual(allowedMethods(table, { method: 'GET', path: `/storage/${bad}` }), [], bad);
}
assert.equal(match(table, { method: 'GET', path: '/storage/hello%20world.txt' }).params.path, 'hello world.txt');
assert.match(match(table, { method: 'GET', path: '/storage/%C3%A9' }).params.path, /é/);
assert.match(match(table, { method: 'GET', path: '/storage/%25FF' }).params.path, /%FF/);

// specificity / param: storage/{path} captures one segment only
m = match(table, { method: 'GET', path: '/storage/a/b' });
// {path} is one segment, so /storage/a/b should NOT match (b extra)
assert.equal(m, null, 'multi-segment should not match single {path}');

// dispatch: missing handler -> null
const handlers = {};
assert.equal(await dispatch({ method: 'GET', path: '/up' }, table, handlers), null);

// dispatch: with handler returns response
handlers['GET /up'] = (ctx) => html('hi ' + (ctx.params.x || ''), 200);
const r = await dispatch({ method: 'GET', path: '/up' }, table, handlers);
assert.deepEqual(r, {
  status: 200,
  headers: { 'content-type': 'text/html; charset=utf-8' },
  setCookie: [],
  body: 'hi ',
});

// dispatch carries a handler's Set-Cookie array, never dropping it at the router seam.
const withCookies = await dispatch(
  { method: 'GET', path: '/set-cookie' },
  normalizeTable([{ uri: '/set-cookie', methods: ['GET', 'HEAD'], domain: null }]),
  {
    'GET /set-cookie': async () => ({
      status: 200,
      headers: {},
      setCookie: ['a=1; Path=/', 'b=2; Path=/'],
      body: '',
    }),
  }
);
assert.deepEqual(withCookies.setCookie, ['a=1; Path=/', 'b=2; Path=/']);

// dispatch: unknown path -> null
assert.equal(await dispatch({ method: 'GET', path: '/nope' }, table, handlers), null);

// duplicate method+uri -> later wins
const dupTable = normalizeTable([
  { uri: '/x', name: 'first', methods: ['GET'], domain: null },
  { uri: '/x', name: 'second', methods: ['GET'], domain: null },
]);
assert.equal(dupTable.length, 1);
assert.equal(dupTable[0].name, 'second');

// root path
m = match(table, { method: 'GET', path: '/' });
assert.ok(m);
assert.equal(m.route.uri, '/');

// response helper
assert.deepEqual(html('a'), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: 'a' });

// header names lowercased by dispatch
handlers['GET /dbcheck'] = () => ({ status: 200, headers: { 'X-Foo': 'bar' }, body: 'ok' });
const r2 = await dispatch({ method: 'GET', path: '/dbcheck' }, table, handlers);
assert.equal(r2.headers['x-foo'], 'bar');

// A `{name*}` segment is NOT a wildcard: Symfony's placeholder token only
// matches `{name}` and `{name?}`, so PHP's router compiles `{path*}` as LITERAL
// TEXT — and the edge has to answer the same. This used to be an extension
// here; the behaviour it stood in for is Laravel's own `->where($p, '.*')`,
// which the route table now carries (see the requirement tests below), so the
// extension is gone instead of being kept as a second, non-Laravel syntax.
const wtable = normalizeTable([{ uri: '/files/{path*}', name: 'files', methods: ['GET'], domain: null }]);
assert.equal(
  match(wtable, { method: 'GET', path: '/files/a/b/c.txt' }),
  null,
  'a {name*} segment is literal text, not a catch-all',
);
m = match(wtable, { method: 'GET', path: '/files/{path*}' });
assert.ok(m, 'the literal text is the only path this route answers');
assert.deepEqual(m.params, {});

// Requirements: `->where($param, $expression)` — the expression REPLACES the
// default `[^/]+` class for that variable (Symfony's RouteCompiler branch, plus
// its capturing-group rewrite). That is the mechanism behind Laravel's own
// catch-all: `Route::fallback()` is literally
// `addRoute('GET', '{fallbackPlaceholder}', $a)->where('fallbackPlaceholder', '.*')`.
const hitW = (uri, path, wheres) => {
  const t = normalizeTable([{ uri, name: null, methods: ['GET'], domain: null, wheres }]);
  const mm = match(t, { method: 'GET', path });
  return mm ? mm.params : null;
};
// probed on Laravel 13.37's own matcher: the requirement rejects '/digits/abc'
// (the request falls through to the fallback route), and accepts '/digits/12'
assert.deepEqual(hitW('/digits/{id}', '/digits/12', { id: '[0-9]+' }), { id: '12' });
assert.equal(hitW('/digits/{id}', '/digits/abc', { id: '[0-9]+' }), null);
// `.*` spans segments AND matches the empty remainder — where PHP then hands
// over NO parameter at all (Route::parametersWithoutNulls drops null and '',
// probed: the fallback matching '/' answers params=[])
assert.deepEqual(hitW('/{fallbackPlaceholder}', '/', { fallbackPlaceholder: '.*' }), {});
assert.deepEqual(hitW('/{fallbackPlaceholder}', '/a', { fallbackPlaceholder: '.*' }), { fallbackPlaceholder: 'a' });
assert.deepEqual(hitW('/{fallbackPlaceholder}', '/a/b/c', { fallbackPlaceholder: '.*' }), { fallbackPlaceholder: 'a/b/c' });
// the expression is used VERBATIM — `whereIn()` joins its values with '|' and
// escapes nothing, so the dot in 'two.v' stays a metacharacter and '/twoxv'
// matches (probed against Laravel, which answers the same route)
assert.deepEqual(hitW('/in/{a}', '/in/one', { a: 'one|two.v' }), { a: 'one' });
assert.deepEqual(hitW('/in/{a}', '/in/two.v', { a: 'one|two.v' }), { a: 'two.v' });
assert.deepEqual(hitW('/in/{a}', '/in/twoxv', { a: 'one|two.v' }), { a: 'twoxv' });
assert.equal(hitW('/in/{a}', '/in/two', { a: 'one|two.v' }), null, 'the unescaped dot still needs a character of its own');
// a requirement naming a variable the uri does not use is stored by PHP and
// ignored by its compiler; so is one for a variable that is optional
assert.deepEqual(hitW('/only/{a}', '/only/x', { b: '[0-9]+' }), { a: 'x' });
assert.deepEqual(hitW('/maybe/{a?}', '/maybe/9', { a: '[0-9]+' }), { a: '9' });
assert.equal(hitW('/maybe/{a?}', '/maybe/x', { a: '[0-9]+' }), null);
assert.deepEqual(hitW('/maybe/{a?}', '/maybe', { a: '[0-9]+' }), {});

// The compiled pattern grammar is Symfony's RouteCompiler::compilePattern()
// transcribed, not a "a segment is either '{name}' or literal text" rule. Every
// expectation below is what `preg_match($route->compile()->getRegex(), ...)`
// answers for the same uri against Laravel 13's UriValidator (rtrim(path, '/') ?:
// '/', then rawurldecode). A segment holding a variable among TEXT is the case
// the old whole-segment rule turned into a literal - the route then 404'd on
// every real request while PHP served it.
const hit = (uri, path) => {
  const t = normalizeTable([{ uri, name: null, methods: ['GET'], domain: null }]);
  const m = match(t, { method: 'GET', path });
  return m ? m.params : null;
};
// text before a variable inside one segment
assert.deepEqual(hit('/enc-suffix-{id}', '/enc-suffix-42'), { id: '42' });
assert.deepEqual(hit('/a{id}b', '/a42b'), { id: '42' });
assert.equal(hit('/enc-suffix-{id}', '/enc-suffix'), null);
// a variable's char class forbids the separator that FOLLOWS it, so the last
// variable is the only greedy one
assert.deepEqual(hit('/a/{id}-{slug}', '/a/x-y'), { id: 'x', slug: 'y' });
assert.deepEqual(hit('/a/{id}-{slug}', '/a/x-y-z'), { id: 'x', slug: 'y-z' });
assert.deepEqual(hit('/{a}-{b}', '/1-2'), { a: '1', b: '2' });
assert.deepEqual(hit('/{a}-{b}', '/a-b-9'), { a: 'a', b: 'b-9' });
assert.deepEqual(hit('/{id}-suffix', '/9-suffix'), { id: '9' });
// adjacent variables: the first forbids nothing (no separator follows it)
assert.deepEqual(hit('/x/{a}{b}', '/x/12'), { a: '1', b: '2' });
assert.equal(hit('/x/{a}{b}', '/x12'), null);
// multi-token optional runs nest, and a `{x?}` that is NOT in the trailing run
// is required ('/a/{id?}/b' answers '/a/<id>/b' only - Laravel rewrites the '?'
// away and hands the name over as a default)
assert.deepEqual(hit('/a/{id?}.{fmt?}', '/a/1.txt'), { id: '1', fmt: 'txt' });
assert.deepEqual(hit('/a/{id?}.{fmt?}', '/a/1'), { id: '1' });
assert.deepEqual(hit('/a/{id?}.{fmt?}', '/a'), {});
// ...but the empty form only exists right after a separator: a leading segment
// variable that is skipped before TEXT ('/a/.json' for '/a/{id?}.{fmt?}',
// '/b/.json' for '/b/{id?}.json') is a 404 in Laravel too - measured with
// Laravel's own matcher: $router->getRoutes()->match('/a/.json') throws
// NotFoundHttpException while match('/a/1.json') answers {"id":"1","fmt":"json"}
assert.equal(hit('/a/{id?}.{fmt?}', '/a/.json'), null);
assert.equal(hit('/b/{id?}.json', '/b/.json'), null);
assert.deepEqual(hit('/b/{id?}.json', '/b/1.json'), { id: '1' });
// text before an optional variable keeps it optional (Laravel: '/c/pre' answers
// {} and '/c/prex' answers {"id":"x"})
assert.deepEqual(hit('/c/pre{id?}', '/c/pre'), {});
assert.deepEqual(hit('/c/pre{id?}', '/c/prex'), { id: 'x' });
// at the root the first optional is preceded by the separator itself, so
// '/.json' DOES match - and Laravel hands over {"fmt":"json"} with no empty
// 'id' key (raw preg_match would keep id => ''; the matcher does not)
assert.deepEqual(hit('/{id?}.{fmt?}', '/.json'), { fmt: 'json' });
assert.deepEqual(hit('/a/{id?}', '/a'), {});
assert.deepEqual(hit('/p/{page?}', '/p'), {});
assert.deepEqual(hit('/a/{id?}/{b?}', '/a/1'), { id: '1' });
assert.deepEqual(hit('/a/{id?}/{b?}', '/a'), {});
assert.deepEqual(hit('/a/{id?}/b', '/a/1/b'), { id: '1' });
assert.equal(hit('/a/{id?}/b', '/a/b'), null);
// only `{name}` and `{name?}` are placeholders: a Symfony inline requirement is
// literal text for Laravel too (`preg_match_all('#\{(!)?([\w\x80-\xFF]+)\}#')`),
// and '{!id}' is Symfony's "important" variable - not optional, even as the last
// token of a run
assert.deepEqual(hit('/a/{id:[0-9]+}', '/a/{id:[0-9]+}'), {});
assert.equal(hit('/a/{id:[0-9]+}', '/a/42'), null);
assert.equal(hit('/a/{!id?}', '/a'), null);
// a variable name may not repeat: Symfony's RouteCompiler throws (the app cannot
// boot, so the edge fails loud instead of answering one of two possible routes)
assert.throws(
  () => hit('/a/{id}/{id}', '/a/1/2'),
  /cannot reference variable name "id" more than once/,
);
// the path preparation is UriValidator's `rtrim($path, '/') ?: '/'`: a path of
// slashes only is '/'
assert.deepEqual(hit('/', '//'), {});
assert.deepEqual(hit('/', '/'), {});

// domain enforcement + domain param capture
const dtable = normalizeTable([
  { uri: '/', name: 'root', methods: ['GET'], domain: null },
  { uri: '/admin', name: 'admin', methods: ['GET'], domain: 'admin.example.com' },
  { uri: '/tenant', name: 'tenant', methods: ['GET'], domain: '{sub}.example.com' },
  { uri: '/star', name: 'star', methods: ['GET'], domain: '*.example.com' },
  { uri: '/req', name: 'req', methods: ['GET'], domain: '{sub}.req.example.com', wheres: { sub: '[a-z]+' } },
  { uri: '/hostopt', name: 'hostopt', methods: ['GET'], domain: '{sub?}.opt.example.com' },
]);
m = match(dtable, { method: 'GET', path: '/admin', host: 'admin.example.com' });
assert.ok(m);
assert.equal(m.route.name, 'admin');
assert.equal(match(dtable, { method: 'GET', path: '/admin', host: 'www.example.com' }), null, 'wrong host must not match');
assert.equal(match(dtable, { method: 'GET', path: '/admin' }), null, 'missing host must not match domain route');
m = match(dtable, { method: 'GET', path: '/tenant', host: 'acme.example.com' });
assert.ok(m);
assert.equal(m.params.sub, 'acme');
m = match(dtable, { method: 'GET', path: '/admin', host: 'admin.example.com:8787' });
assert.ok(m, 'port must be stripped from host');
// A bare `*` label is escaped literally by Symfony's RouteCompiler
// (`^\*\.example\.com$`), so it is not a wildcard: only the literal host
// `*.example.com` matches, and `acme.example.com` does not.
m = match(dtable, { method: 'GET', path: '/star', host: '*.example.com' });
assert.ok(m);
assert.equal(m.route.name, 'star');
assert.equal(match(dtable, { method: 'GET', path: '/star', host: 'acme.example.com' }), null, 'a bare * is a literal host character, not a wildcard');
// A `->where()` on a HOST parameter replaces the default class exactly as it
// does on a path parameter (Symfony: `$route->getRequirement($varName)`), and
// the host regex keeps the `i` flag, so `[a-z]+` still matches `ACME`.
m = match(dtable, { method: 'GET', path: '/req', host: 'acme.req.example.com' });
assert.ok(m);
assert.equal(m.params.sub, 'acme');
m = match(dtable, { method: 'GET', path: '/req', host: 'ACME.req.example.com' });
assert.ok(m, 'a host requirement is case-insensitive, like the whole host regex');
// Laravel's Request::getHost() lowercases the host (strtolower) BEFORE the host
// regex runs, so the captured host parameter is lowercase (`acme`, not `ACME`).
assert.equal(m.params.sub, 'acme');
assert.equal(match(dtable, { method: 'GET', path: '/req', host: 'ACME9.req.example.com' }), null, 'a host requirement is enforced on the host parameter');
// A `{x?}` host token stays REQUIRED: Symfony skips the optional scan for a
// host (`if (!$isHost)`), so `{sub?}.opt.example.com` does not answer
// `opt.example.com` — only a real label does.
assert.equal(match(dtable, { method: 'GET', path: '/hostopt', host: 'opt.example.com' }), null, 'an optional host token is still required');
m = match(dtable, { method: 'GET', path: '/hostopt', host: 'acme.opt.example.com' });
assert.ok(m);
assert.equal(m.params.sub, 'acme');

// an optional parameter: the separator belongs to the optional group
// (Symfony's RouteCompiler), so '/users/{id?}' also answers '/users'.
const otable = normalizeTable([
  { uri: '/users/{id?}', name: 'users.show', methods: ['GET'], domain: null },
  { uri: '/files/{path}', name: 'files.show', methods: ['GET'], domain: null },
]);
m = match(otable, { method: 'GET', path: '/users' });
assert.ok(m, 'the optional segment may be absent');
assert.equal(m.route.name, 'users.show');
assert.equal(m.params.id, undefined, 'an absent optional parameter is not captured');
m = match(otable, { method: 'GET', path: '/users/5' });
assert.ok(m);
assert.equal(m.params.id, '5');
// the optional variable as the only token: the separator stays outside
// (Symfony's RouteCompiler) and the parameter may be absent
const onlytable = normalizeTable([{ uri: '/{id?}', name: 'root', methods: ['GET'], domain: null }]);
m = match(onlytable, { method: 'GET', path: '/' });
assert.ok(m, 'the root route matches');
assert.equal(m.params.id, undefined);
m = match(onlytable, { method: 'GET', path: '/7' });
assert.ok(m);
assert.equal(m.params.id, '7');
// an optional parameter that is not the last one is required (Symfony stops
// its first-optional scan at the text token after it)
const midtable = normalizeTable([{ uri: '/a/{b?}/c', name: 'mid', methods: ['GET'], domain: null }]);
assert.equal(match(midtable, { method: 'GET', path: '/a/c' }), null, 'the middle parameter is required');
assert.ok(match(midtable, { method: 'GET', path: '/a/x/c' }));
// Laravel decodes the path BEFORE the route matches it (UriValidator), so an
// encoded slash is a separator there: '/files/a%2Fb' is '/files/a/b' and does
// not match a one-segment route.
assert.equal(match(otable, { method: 'GET', path: '/files/a%2Fb' }), null, 'an encoded slash splits the path');
// Symfony's requirement is `[^/]++` (one or more): an encoded trailing slash
// ('/users/%2F' decodes to '/users//') leaves the group empty, and Symfony
// refuses it - Laravel answers 404.
assert.equal(match(otable, { method: 'GET', path: '/users/%2F' }), null, 'an empty optional parameter does not match');

// method override (POST + header -> PUT)
const mtable = normalizeTable([{ uri: '/things/1', name: 'update', methods: ['PUT'], domain: null }]);
m = match(mtable, { method: 'POST', path: '/things/1', headers: { 'x-http-method-override': 'PUT' } });
assert.ok(m, 'POST + override header should match PUT route');
assert.equal(m.route.name, 'update');
assert.equal(match(mtable, { method: 'DELETE', path: '/things/1', headers: { 'x-http-method-override': 'PUT' } }), null, 'override ignored for non-POST');
m = match(mtable, { method: 'GET', path: '/things/1', methodOverride: 'PUT' });
assert.ok(m, 'explicit methodOverride should work');

// dispatch exposes effective method after override
handlers['PUT /things/1'] = (ctx) => html(ctx.request.method);
const r3 = await dispatch({ method: 'POST', path: '/things/1', headers: { 'x-http-method-override': 'PUT' } }, mtable, handlers);
assert.ok(r3);
assert.equal(r3.body, 'PUT');

// ---- route-model binding ----
class FakeBindModel {
  static query(db) {
    const chain = {
      _col: null,
      _val: null,
      where(col, val) { this._col = col; this._val = val; return this; },
      async first() {
        if (this._val === 'missing') return null;
        return { __col: this._col, __val: this._val };
      },
    };
    return chain;
  }
}

const btable = normalizeTable([
  { uri: '/posts/{post}', name: 'posts.show', methods: ['GET'], domain: null, bindings: { post: 'Post' } },
]);
assert.equal(btable[0].bindings.post, 'Post');

const bhandlers = {};
let seenModel = null;
let seenParams = null;
bhandlers['GET /posts/{post}'] = (ctx) => {
  seenModel = ctx.models && ctx.models.post;
  seenParams = ctx.params;
  assert.equal(ctx.params.post, '42');
  return html('ok');
};
const bres = await dispatch({ method: 'GET', path: '/posts/42' }, btable, bhandlers, undefined, { models: { Post: FakeBindModel }, db: 'DB' });
assert.equal(bres.status, 200);
assert.ok(seenModel, 'handler should see resolved model');
assert.equal(seenModel.__col, 'id');
assert.equal(seenModel.__val, '42');
assert.equal(seenParams.post, '42');

// explicit column binding
const ctable = normalizeTable([
  { uri: '/posts/{post}', name: 'posts.show', methods: ['GET'], domain: null, bindings: { post: { model: 'Post', column: 'slug' } } },
]);
const chandlers = {};
let cseen = null;
chandlers['GET /posts/{post}'] = (ctx) => { cseen = ctx.models.post; return html('ok'); };
const cres = await dispatch({ method: 'GET', path: '/posts/hello-slug' }, ctable, chandlers, undefined, { models: { Post: FakeBindModel }, db: 'DB' });
assert.equal(cres.status, 200);
assert.equal(cseen.__col, 'slug');
assert.equal(cseen.__val, 'hello-slug');

// missing record -> 404
const mtable2 = normalizeTable([
  { uri: '/posts/{post}', name: 'posts.show', methods: ['GET'], domain: null, bindings: { post: 'Post' } },
]);
const mhandlers = {};
mhandlers['GET /posts/{post}'] = () => html('should not run');
await assert.rejects(
  () => dispatch({ method: 'GET', path: '/posts/missing' }, mtable2, mhandlers, undefined, { models: { Post: FakeBindModel }, db: 'DB' }),
  (e) => e && e.status === 404,
);

// unknown model name -> 500
const utable = normalizeTable([
  { uri: '/posts/{post}', name: 'posts.show', methods: ['GET'], domain: null, bindings: { post: 'Nope' } },
]);
const uhandlers = {};
uhandlers['GET /posts/{post}'] = () => html('should not run');
await assert.rejects(
  () => dispatch({ method: 'GET', path: '/posts/42' }, utable, uhandlers, undefined, { models: { Post: FakeBindModel }, db: 'DB' }),
  (e) => e && e.status === 500,
);

// no options.models -> params unchanged, no throw, backward compatible
const ntable = normalizeTable([
  { uri: '/posts/{post}', name: 'posts.show', methods: ['GET'], domain: null, bindings: { post: 'Post' } },
]);
const nhandlers = {};
let nseenModels = 'UNSET';
let nseenParams = null;
nhandlers['GET /posts/{post}'] = (ctx) => {
  nseenModels = ctx.models;
  nseenParams = ctx.params;
  return html('ok ' + ctx.params.post);
};
const nres = await dispatch({ method: 'GET', path: '/posts/42' }, ntable, nhandlers);
assert.ok(nres, 'dispatch should not return null');
assert.equal(nres.status, 200);
assert.equal(nres.body, 'ok 42');
assert.equal(nseenParams.post, '42');
assert.equal(nseenModels, undefined);

// route without bindings unaffected (even with models provided)
const rtable = normalizeTable([
  { uri: '/health', name: 'health', methods: ['GET'], domain: null },
]);
const rhandlers = {};
rhandlers['GET /health'] = (ctx) => html('healthy ' + (ctx.params.id || ''));
const rres = await dispatch({ method: 'GET', path: '/health' }, rtable, rhandlers, undefined, { models: { Post: FakeBindModel }, db: 'DB' });
assert.ok(rres);
assert.equal(rres.status, 200);
assert.equal(rres.body, 'healthy ');

// ---- route PRECEDENCE: the first declared pattern wins (PHP-verified) ----
// Laravel's RouteCollection::match() walks the method's routes in REGISTRATION
// order and answers the first one whose pattern fits. A probe on Laravel 13:
// with `products/{id}` declared before `products/new`, GET /products/new
// answers `products/{id}`; swapping the declaration swaps the answer. The build
// therefore emits the route table in DECLARATION order (never uri-sorted).
const ptable = normalizeTable([
  { uri: '/products/{id}', name: 'products.show', methods: ['GET'], domain: null },
  { uri: '/products/new', name: 'products.new', methods: ['GET'], domain: null },
]);
assert.equal(match(ptable, { method: 'GET', path: '/products/new' }).route.name, 'products.show');
const ptable2 = normalizeTable([
  { uri: '/products/new', name: 'products.new', methods: ['GET'], domain: null },
  { uri: '/products/{id}', name: 'products.show', methods: ['GET'], domain: null },
]);
assert.equal(match(ptable2, { method: 'GET', path: '/products/new' }).route.name, 'products.new');
// A uri-lexicographic table would answer `products/new` in the FIRST table:
// guard the ordering the build relies on.
assert.ok('/products/{id}' > '/products/new', 'lexicographic order differs from declaration order');
console.log('ROUTER TESTS: PASS');

// dispatch: the body may be the raw bytes, not only a string. A handler that
// answers an uploaded file's Uint8Array reaches `new Response(body)` in the
// worker, which takes both; a Buffer/ArrayBuffer is refused loudly.
const binTable = normalizeTable([{ uri: '/bin', name: 'bin', methods: ['GET'], domain: null }]);
const bytes = new Uint8Array([1, 2, 3]);
const binRes = await dispatch({ method: 'GET', path: '/bin' }, binTable, {
  'GET /bin': async () => ({ status: 200, headers: {}, body: bytes }),
});
assert.equal(binRes.status, 200);
assert.equal(binRes.body, bytes);
await assert.rejects(
  () =>
    dispatch({ method: 'GET', path: '/bin' }, binTable, {
      'GET /bin': async () => ({ status: 200, headers: {}, body: new ArrayBuffer(2) }),
    }),
  /invalid response shape/
);

// dispatch: middleware ports (registry.json → "middlewarePorts"). A port that
// returns null/undefined CONTINUES the chain (so it can set state on the shared
// ctx and let the route's own handler render); a response SHORT-CIRCUITS it.
const mwTable = normalizeTable([
  { uri: '/wrapped', name: 'wrapped', methods: ['GET'], domain: null, middlewarePorts: ['locale'] },
  { uri: '/blocked', name: 'blocked', methods: ['GET'], domain: null, middlewarePorts: ['guard'] },
  { uri: '/chained', name: 'chained', methods: ['GET'], domain: null, middlewarePorts: ['a', 'b'] },
]);

// 1. null continues, and the ctx state the port set reaches the handler.
let handled = 0;
const mwHandlers = {
  'GET /wrapped': async (ctx) => {
    handled += 1;
    return { status: 200, headers: {}, body: `locale=${ctx.locale}` };
  },
  'MW locale': async (ctx) => {
    ctx.locale = 'es';
    return null; // not mine — continue to the route handler
  },
  'GET /blocked': async () => {
    throw new Error('the handler must NOT run when a middleware port answers');
  },
  'MW guard': async () => ({ status: 302, headers: { location: '/login' }, body: '' }),
  'GET /chained': async (ctx) => ({ status: 200, headers: {}, body: ctx.order.join(',') }),
  'MW a': async (ctx) => {
    ctx.order = ['a'];
    return undefined;
  },
  'MW b': async (ctx) => {
    ctx.order.push('b');
    return null;
  },
};
const wrapped = await dispatch({ method: 'GET', path: '/wrapped' }, mwTable, mwHandlers);
assert.equal(wrapped.status, 200);
assert.equal(wrapped.body, 'locale=es', 'the middleware port must run before the handler and share ctx');
assert.equal(handled, 1, 'the handler runs exactly once');

// 2. a middleware port that answers short-circuits the route handler.
const blocked = await dispatch({ method: 'GET', path: '/blocked' }, mwTable, mwHandlers);
assert.equal(blocked.status, 302);
assert.equal(blocked.headers.location, '/login');

// 3. several middleware ports run in the declared order on one ctx.
const chained = await dispatch({ method: 'GET', path: '/chained' }, mwTable, mwHandlers);
assert.equal(chained.body, 'a,b');

// 4. a declared middleware port with no handler is a build bug, not a 404.
await assert.rejects(
  () => dispatch({ method: 'GET', path: '/wrapped' }, mwTable, { 'GET /wrapped': mwHandlers['GET /wrapped'] }),
  /unknown middleware port: locale/
);

// 4b. `ctx.locale` a middleware port resolved becomes THIS request's
// `app.locale`, on a copy (Laravel's App::setLocale is per request) — so the
// compiled handler's __() translates in the URL's locale.
const sharedConfig = { 'app.locale': 'en', 'app.name': 'x' };
const localeRes = await dispatch(
  { method: 'GET', path: '/wrapped' },
  mwTable,
  {
    'MW locale': async (ctx) => {
      ctx.locale = 'es';
      return null;
    },
    'GET /wrapped': async (ctx) =>
      ({ status: 200, headers: {}, body: `${ctx.config['app.locale']}/${ctx.config['app.name']}` }),
  },
  {},
  { ctxExtra: { config: sharedConfig } }
);
assert.equal(localeRes.body, 'es/x', 'the resolved locale must override app.locale for the handler');
assert.equal(sharedConfig['app.locale'], 'en', 'the shared config dump must NOT be mutated (one isolate, many requests)');

// 5. a middleware port answering a bogus shape is refused like any handler.
await assert.rejects(
  () =>
    dispatch({ method: 'GET', path: '/wrapped' }, mwTable, {
      'MW locale': async () => ({ body: 'no status' }),
      'GET /wrapped': mwHandlers['GET /wrapped'],
    }),
  /invalid response shape/
);
console.log('MIDDLEWARE PORT TESTS: PASS');

// 5b. post-response hook convention: a middleware port function may carry an
// `afterResponse(ctx, env, response)` function. runRoute awaits it after the
// handler returns (reverse declaration order — the middleware stack unwinding),
// before dispatch resolves; the hook sees the handler's response object and the
// same ctx. A port that short-circuits the route skips the handler and its post
// hooks.
const afterTable = normalizeTable([
  { uri: '/after', name: 'after', methods: ['GET'], domain: null, middlewarePorts: ['pre', 'post'] },
  { uri: '/after-blocked', name: 'after-blocked', methods: ['GET'], domain: null, middlewarePorts: ['blocker'] },
]);
const afterLog = [];
let afterSaw = null;
let beforeRelease = false;
const afterEnv = { tag: 'env' };
const afterOrder = [];
const afterHandlers = {
  'MW pre': Object.assign(
    async (ctx) => {
      ctx.pre = true;
      afterOrder.push('pre:before');
      return null;
    },
    {
      afterResponse: async (ctx, env, res) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        afterOrder.push('pre:after');
        beforeRelease = true;
        res.headers['X-From-Pre'] = '1';
        afterLog.push('pre');
        afterSaw = { pre: ctx.pre, body: res.body, env };
      },
    }
  ),
  'MW post': Object.assign(
    async () => {
      afterOrder.push('post:before');
      return null;
    },
    {
      afterResponse: async () => {
        afterOrder.push('post:after');
      },
    }
  ),
  'GET /after': async (ctx) => ({ status: 200, headers: {}, body: `ok:${ctx.pre}` }),
  'MW blocker': Object.assign(
    async () => ({ status: 302, headers: { location: '/login' }, body: '' }),
    {
      afterResponse: async () => {
        throw new Error('afterResponse must not run when the middleware short-circuits');
      },
    }
  ),
  'GET /after-blocked': async () => {
    throw new Error('the handler must not run when a middleware port answers');
  },
};
const afterRes = await dispatch({ method: 'GET', path: '/after' }, afterTable, afterHandlers, afterEnv);
assert.equal(afterRes.status, 200);
assert.equal(afterRes.body, 'ok:true');
assert.equal(afterRes.headers['x-from-pre'], '1', 'afterResponse mutations reach the dispatched response');
assert.deepEqual(afterOrder, ['pre:before', 'post:before', 'post:after', 'pre:after'], 'hooks unwind in reverse middleware order');
assert.equal(beforeRelease, true, 'dispatch must await afterResponse before resolving');
assert.equal(afterLog.length, 1);
assert.equal(afterSaw.pre, true);
assert.equal(afterSaw.body, 'ok:true');
assert.equal(afterSaw.env, afterEnv);
const afterBlocked = await dispatch({ method: 'GET', path: '/after-blocked' }, afterTable, afterHandlers, afterEnv);
assert.equal(afterBlocked.status, 302);
assert.equal(afterBlocked.headers.location, '/login');

// 6. Unicode-property requirements. PHP compiles every path with PCRE's `u`
//    modifier, so `\p{L}` is a letter class there. JS reads `\p` as the LITERAL
//    character `p` WITHOUT the `u` flag: `\p{L}+` becomes `p{L}` as text, so the
//    route matched nothing. Measured end-to-end through the shadow harness
//    (PHP 8.3 vs the compiled worker, app fb5, 5 steps): `->where('name',
//    '\p{L}+')` answered the FALLBACK for '/letters/abc' and '/letters/é' where
//    PHP answered the route. The kernel now compiles such a pattern with `u`;
//    every expectation below is PHP's own answer for the same uri + path.
assert.deepEqual(hitW('/letters/{name}', '/letters/abc', { name: '\\p{L}+' }), { name: 'abc' });
assert.deepEqual(hitW('/letters/{name}', '/letters/é', { name: '\\p{L}+' }), { name: 'é' });
assert.deepEqual(hitW('/letters/{name}', '/letters/Ж', { name: '\\p{L}+' }), { name: 'Ж' });
assert.equal(hitW('/letters/{name}', '/letters/123', { name: '\\p{L}+' }), null);
assert.deepEqual(hitW('/alnum/{v}', '/alnum/é9', { v: '[\\p{L}\\p{N}]+' }), { v: 'é9' });
assert.equal(hitW('/alnum/{v}', '/alnum/a-b', { v: '[\\p{L}\\p{N}]+' }), null);
assert.deepEqual(hitW('/notletters/{v}', '/notletters/12-3', { v: '\\P{L}+' }), { v: '12-3' });
assert.equal(hitW('/notletters/{v}', '/notletters/ab', { v: '\\P{L}+' }), null);
assert.deepEqual(hitW('/upper/{v}', '/upper/AB', { v: '\\p{Lu}+' }), { v: 'AB' });
assert.equal(hitW('/upper/{v}', '/upper/ab', { v: '\\p{Lu}+' }), null);
//    a leading `\A` / trailing `\z` is what `sanitizeRequirement()` strips
//    (Symfony's own rule), so it is a requirement, not a refusal
assert.deepEqual(hitW('/w/{v}', '/w/abc', { v: '\\Aabc\\z' }), { v: 'abc' });
assert.equal(hitW('/w/{v}', '/w/xbc', { v: '\\Aabc\\z' }), null);

// 7. PCRE constructs the JS engine ACCEPTS but reads as something else are
//    refused by `validateTable()` (so the BUILD stops, naming the route): the
//    pattern would otherwise compile and match a different path — the silent
//    wrong answer. Every entry's PCRE meaning was measured through PHP's own
//    `preg_match` on the 8.3 oracle; an unknown unicode property needs no list
//    (both engines reject the pattern, so the app would not boot either).
const refuses = (uri, wheres, re, why) =>
  assert.throws(
    () => validateTable([{ uri, name: null, methods: ['GET'], domain: null, wheres }]),
    re,
    why
  );
refuses('/w/{v}', { v: '\\h+' }, /route "\/w\/\{v\}"[\s\S]*\\h \/ \\H/, 'a PCRE whitespace class read as a literal h');
refuses('/w/{v}', { v: '[[:alpha:]]+' }, /route "\/w\/\{v\}"[\s\S]*POSIX class/, 'a POSIX class read as its letters');
refuses('/w/{v}', { v: '\\Qa.b\\E' }, /route "\/w\/\{v\}"[\s\S]*\\Q\.\.\.\\E/, 'a quoted run read as the literal Q');
refuses('/w/{v}', { v: '\\p{Nope}+' }, /route "\/w\/\{v\}"/, 'an unknown unicode property does not compile at all');
//    the requirement is named, and a clean table passes untouched
assert.throws(
  () => validateTable([{ uri: '/w/{v}', name: null, methods: ['GET'], domain: null, wheres: { v: '\\R' } }]),
  /the requirement for "v" uses/,
  'the refusal must name the requirement it is about'
);
//    a requirement for a variable the URI does NOT carry never reaches the
//    pattern (PHP stores it and its compiler ignores it), so it is not a
//    refusal — a build PHP boots happily must not stop here
validateTable([{ uri: '/only/{a}', name: null, methods: ['GET'], domain: null, wheres: { b: '\\h+' } }]);
validateTable([{ uri: '/no-vars', name: null, methods: ['GET'], domain: null, wheres: { v: '[[:alpha:]]' } }]);
assert.throws(
  () => validateTable([{ uri: '/w/{a}/{b}', name: null, methods: ['GET'], domain: null, wheres: { b: '\\h+', z: '\\R' } }]),
  /the requirement for "b" uses/,
  'a used requirement is refused even beside an unused one'
);
validateTable([
  { uri: '/letters/{name}', name: null, methods: ['GET'], domain: null, wheres: { name: '\\p{L}+' } },
  { uri: '/digits/{id}', name: null, methods: ['GET'], domain: null, wheres: { id: '[0-9]+' } },
]);
console.log('UNICODE REQUIREMENT TESTS: PASS');

// 8. Regressions pinned by the Laravel differential oracle
//    (kernel/tests/router-oracle.test.mjs). Every expectation here was
//    measured against Laravel 13.39's own Router/RouteParameterBinder through
//    tools/router-oracle.php; these deterministic assertions keep the
//    behaviour covered even in jobs that have no PHP/Laravel app.
{
  // Laravel's RouteCollection partitions fallback routes out and tries them
  // AFTER every ordinary route, even when Route::fallback() was registered
  // first. A fallback is recognized from its build-table shape (no boolean
  // flag exists in routes.generated.mjs) as well as an explicit flag.
  const fbTable = normalizeTable([
    {
      uri: '/{fallbackPlaceholder}',
      name: 'fallback',
      methods: ['GET', 'HEAD'],
      domain: null,
      wheres: { fallbackPlaceholder: '.*' },
    },
    { uri: '/known', name: 'known', methods: ['GET', 'HEAD'], domain: null },
  ]);
  let fm = match(fbTable, { method: 'GET', path: '/known' });
  assert.ok(fm, 'known route matches');
  assert.equal(fm.route.name, 'known', 'fallback declared first must not shadow a real route');
  fm = match(fbTable, { method: 'GET', path: '/missing/deep' });
  assert.ok(fm, 'fallback matches the unmatched path');
  assert.equal(fm.route.name, 'fallback');
  assert.deepEqual(fm.params, { fallbackPlaceholder: 'missing/deep' });
  fm = match(fbTable, { method: 'GET', path: '/' });
  assert.equal(fm.route.name, 'fallback');
  assert.deepEqual(fm.params, {}, 'the empty fallback capture is dropped like Laravel parametersWithoutNulls');
  assert.equal(match(fbTable, { method: 'POST', path: '/known' }), null);
  assert.deepEqual(allowedMethods(fbTable, { method: 'POST', path: '/known' }), ['GET', 'HEAD']);

  const fbExplicit = normalizeTable([
    { uri: '/{x}', name: 'explicit-fb', methods: ['GET', 'HEAD'], domain: null, fallback: true },
  ]);
  assert.equal(match(fbExplicit, { method: 'GET', path: '/zzz' }).route.name, 'explicit-fb');

  const fbMethods = normalizeTable([
    {
      uri: '/{fallbackPlaceholder}',
      name: 'fallback',
      methods: ['GET', 'HEAD'],
      domain: null,
      wheres: { fallbackPlaceholder: '.*' },
    },
    { uri: '/only-post', name: 'only-post', methods: ['POST'], domain: null },
  ]);
  assert.equal(match(fbMethods, { method: 'GET', path: '/only-post' }).route.name, 'fallback');
  assert.equal(match(fbMethods, { method: 'POST', path: '/only-post' }).route.name, 'only-post');
  assert.deepEqual(allowedMethods(fbMethods, { method: 'OPTIONS', path: '/only-post' }), [
    'GET',
    'HEAD',
    'POST',
  ]);
}
{
  // A domain route and a domain-less route with the SAME uri coexist in
  // Laravel (RouteCollection has separate domainRoutes / routes buckets); the
  // domain route wins when its host matches. Route::getDomain() strips the
  // scheme, duplicate domain+uri replaces in place, and Request::getHost()
  // lowercases the host + strips the port before parameter binding.
  const dtable2 = normalizeTable([
    { uri: '/shared', name: 'plain', methods: ['GET', 'HEAD'], domain: null },
    {
      uri: '/shared',
      name: 'tenant',
      methods: ['GET', 'HEAD'],
      domain: 'https://{sub}.example.com',
      wheres: { sub: '[a-z]+' },
    },
  ]);
  assert.equal(dtable2.length, 2, 'a domain route must not replace the domain-less route');
  assert.equal(dtable2[1].domain, '{sub}.example.com', 'scheme stripped like Route::getDomain()');
  let dm = match(dtable2, { method: 'GET', path: '/shared', host: 'ACME.Example.COM:8443' });
  assert.ok(dm, 'domain route matches its host');
  assert.equal(dm.route.name, 'tenant', 'domain route is tried before the domain-less route');
  assert.deepEqual(dm.params, { sub: 'acme' }, 'host is lowercased before binding like Request::getHost()');
  dm = match(dtable2, { method: 'GET', path: '/shared', host: 'acme9.example.com' });
  assert.ok(dm);
  assert.equal(dm.route.name, 'plain', 'a non-matching host falls through to the domain-less route');

  const dupDomain = normalizeTable([
    { uri: '/x', name: 'plain', methods: ['GET', 'HEAD'], domain: null },
    { uri: '/x', name: 'dom1', methods: ['GET', 'HEAD'], domain: '{sub}.x.test' },
    { uri: '/x', name: 'dom2', methods: ['GET', 'HEAD'], domain: '{sub}.x.test' },
  ]);
  assert.deepEqual(
    dupDomain.map((r) => r.name),
    ['plain', 'dom2'],
    'same domain+uri replaces the domain route, leaving the plain route untouched'
  );
}
{
  // routeKey carries the domain pattern (scheme stripped, placeholder kept)
  // beside the uri, so same-URI routes on different hosts get distinct
  // handler keys. Hostless routes keep the bare `METHOD /uri` key.
  assert.equal(routeKey({ uri: '/shared', methods: ['GET'], domain: null }), 'GET /shared');
  assert.equal(
    routeKey({ uri: '/shared', methods: ['GET'], domain: 'https://admin.example.com' }),
    'GET admin.example.com/shared'
  );
  assert.equal(
    routeKey({ uri: '/shared', methods: ['GET'], domain: 'http://admin.example.com' }),
    'GET admin.example.com/shared'
  );
  assert.equal(
    routeKey({ uri: '/shared', methods: ['GET'], domain: '{tenant}.example.com' }),
    'GET {tenant}.example.com/shared'
  );
  assert.equal(
    routeKey({ uri: '/shared', methods: ['GET'], domain: 'https://{tenant}.example.com' }),
    'GET {tenant}.example.com/shared'
  );

  const sharedTable = normalizeTable([
    { uri: '/shared', name: 'hostless', methods: ['GET'], domain: null },
    { uri: '/shared', name: 'admin', methods: ['GET'], domain: 'https://admin.example.com' },
    { uri: '/shared', name: 'tenant', methods: ['GET'], domain: 'https://{tenant}.example.com' },
  ]);
  assert.deepEqual(
    sharedTable.map(routeKey),
    ['GET /shared', 'GET admin.example.com/shared', 'GET {tenant}.example.com/shared'],
    'same-URI hostless and domain routes coexist with distinct handler keys'
  );

  const sharedHandlers = {};
  for (const route of sharedTable) sharedHandlers[routeKey(route)] = () => html(route.name);
  const hitShared = async (req) => {
    const res = await dispatch(req, sharedTable, sharedHandlers);
    return res && res.body;
  };
  assert.equal(
    await hitShared({ method: 'GET', path: '/shared' }),
    'hostless',
    'missing host selects the hostless route'
  );
  assert.equal(
    await hitShared({ method: 'GET', path: '/shared', host: 'www.other.test' }),
    'hostless',
    'a host matching no domain route falls through to the hostless route'
  );
  assert.equal(
    await hitShared({ method: 'GET', path: '/shared', host: 'admin.example.com' }),
    'admin',
    'admin host selects the admin handler'
  );
  assert.equal(
    await hitShared({ method: 'GET', path: '/shared', host: 'ADMIN.Example.COM:8443' }),
    'admin',
    'host lookup is case-insensitive and strips the port'
  );
  assert.equal(
    await hitShared({ method: 'GET', path: '/shared', host: 'acme.example.com' }),
    'tenant',
    'a matching tenant host selects the tenant handler'
  );
  assert.equal(
    await hitShared({ method: 'GET', path: '/shared', host: 'acme.example.com:8443' }),
    'tenant',
    'a tenant host with a port still selects the tenant handler'
  );
}
console.log('DOMAIN HANDLER KEY TESTS: PASS');
{
  // PCRE's `u` semantics in requirements: JS raw \w/\d/\s/\b are ASCII-only,
  // while Laravel compiles every route with Symfony's ['utf8' => true] option.
  assert.deepEqual(hitW('/letters/{v}', '/letters/é', { v: '\\w+' }), { v: 'é' });
  assert.equal(hitW('/letters/{v}', '/letters/a-b', { v: '\\w+' }), null);
  assert.deepEqual(hitW('/letters/{v}', '/letters/𐐀', { v: '\\w+' }), { v: '𐐀' });
  assert.deepEqual(hitW('/notword/{v}', '/notword/---', { v: '\\W+' }), { v: '---' });
  assert.equal(hitW('/notword/{v}', '/notword/é', { v: '\\W+' }), null);
  assert.deepEqual(hitW('/digits/{v}', '/digits/١٢', { v: '\\d+' }), { v: '١٢' });
  assert.equal(hitW('/digits/{v}', '/digits/12a', { v: '\\d+' }), null);
  assert.deepEqual(hitW('/space/{v}', '/space/\u00A0', { v: '\\s+' }), { v: '\u00A0' });
  assert.deepEqual(hitW('/space/{v}', '/space/\u180E', { v: '\\s+' }), { v: '\u180E' });
  assert.deepEqual(hitW('/space/{v}', '/space/\uFEFF', { v: '\\s+' }), null);
  assert.deepEqual(hitW('/notspace/{v}', '/notspace/\uFEFF', { v: '\\S+' }), { v: '\uFEFF' });
  assert.deepEqual(hitW('/dot/{v}', '/dot/😀', { v: '.' }), { v: '😀' });
  assert.deepEqual(hitW('/dot/{v}', '/dot/\n', { v: '.' }), { v: '\n' });
  assert.deepEqual(hitW('/dot2/{v}', '/dot2/😀a', { v: '.{2}' }), { v: '😀a' });
  assert.deepEqual(hitW('/hex/{v}', '/hex/é', { v: '\\x{00E9}' }), { v: 'é' });
  assert.deepEqual(hitW('/esc/{v}', '/esc/a-b', { v: 'a\\-b' }), { v: 'a-b' });
  assert.deepEqual(hitW('/esc/{v}', '/esc/a:b', { v: 'a\\:b' }), { v: 'a:b' });
  assert.deepEqual(hitW('/esc/{v}', '/esc/a#b', { v: 'a\\#b' }), { v: 'a#b' });
  assert.deepEqual(hitW('/cls/{v}', '/cls/a:b', { v: '[a\\:b]+' }), { v: 'a:b' });
  assert.deepEqual(hitW('/prop/{v}', '/prop/é', { v: '\\pL+' }), { v: 'é' });
  assert.deepEqual(hitW('/negprop/{v}', '/negprop/12', { v: '\\p{^L}+' }), { v: '12' });
  assert.deepEqual(hitW('/anch/{v}', '/anch/abc', { v: '^[a-z]+$' }), { v: 'abc' });
  assert.equal(hitW('/anch/{v}', '/anch/ABC', { v: '^[a-z]+$' }), null);
  assert.deepEqual(hitW('/grp/{v}', '/grp/abcd', { v: '(ab|cd)+' }), { v: 'abcd' });
  // a named capture group inside a requirement is not a route parameter in
  // Laravel (RouteParameterBinder::matchToKeys keeps path/domain names only)
  assert.deepEqual(hitW('/named/{v}', '/named/ab', { v: '(?<inner>a|b)+' }), { v: 'ab' });
  const namedHostTable = normalizeTable([
    {
      uri: '/nh',
      name: 'nh',
      methods: ['GET'],
      domain: '{sub}.named.example.com',
      wheres: { sub: '(?<inner>[a-z]+)' },
    },
  ]);
  const nhm = match(namedHostTable, { method: 'GET', path: '/nh', host: 'acme.named.example.com' });
  assert.ok(nhm);
  assert.deepEqual(nhm.params, { sub: 'acme' });
  assert.deepEqual(hitW('/bound/{v}', '/bound/é', { v: 'é\\b' }), { v: 'é' });
  assert.equal(hitW('/bound/{v}', '/bound/éa', { v: 'é\\b' }), null);
  assert.deepEqual(hitW('/bound2/{v}', '/bound2/y foo z', { v: '.*\\bfoo\\b.*' }), { v: 'y foo z' });
  assert.equal(hitW('/bound2/{v}', '/bound2/fooé', { v: '.*\\bfoo\\b.*' }), null);
  assert.equal(hitW('/bound2/{v}', '/bound2/𐐀foo', { v: '.*\\bfoo\\b.*' }), null);
  assert.deepEqual(hitW('/nonbound/{v}', '/nonbound/ab', { v: 'a\\Bb' }), { v: 'ab' });
  assert.equal(hitW('/nonbound/{v}', '/nonbound/a-b', { v: 'a\\Bb' }), null);

  // A bare single-character requirement is not an empty one (the length-1
  // guard on the `\z` anchor check), while anchor-only requirements are empty
  // just as Symfony's Route::sanitizeRequirement() says.
  assert.deepEqual(hitW('/single/{v}', '/single/z', { v: 'z' }), { v: 'z' });
  assert.throws(() => hitW('/x/{v}', '/x/a', { v: '$' }), /cannot be empty/);
  assert.throws(() => hitW('/x/{v}', '/x/a', { v: '\\z' }), /cannot be empty/);
  assert.throws(() => hitW('/x/{v}', '/x/a', { v: '\\A' }), /cannot be empty/);
  // Symfony sanitizes EVERY requirement at ->where() time, even an unused one.
  assert.throws(() => hitW('/no-vars', '/no-vars', { v: '' }), /cannot be empty/);
  // PCRE accepts `[\W]`; no exact JS u-mode class exists for it, so refuse it
  // loudly instead of letting `\W` be read as the literal `W`.
  assert.throws(() => hitW('/x/{v}', '/x/---', { v: '[\\W]+' }), /\\W inside a character class/);
}
console.log('ROUTER PARITY REGRESSION TESTS: PASS');
