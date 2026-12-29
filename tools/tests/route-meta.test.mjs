// tools/tests/route-meta.test.mjs — the PHP route metadata normalizer.
//
// route-meta.php hands the build the booted router's resolved middleware
// classes (including controller HasMiddleware / #[Middleware] attributes,
// provider-appended groups, aliases and priority order). normalizeRouteMiddleware
// turns that list back into the tokens kernel/http.mjs understands, and leaves
// anything it cannot represent visible so the build fails loud instead of
// dropping a middleware.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRouteMiddleware, WEB_STOCK, explicitBindingConflicts, routeParamNames } from '../route-meta.mjs';

test('route-meta: explicit Route::bind conflicts name the route and parameter', () => {
  assert.deepEqual(routeParamNames('posts/{post:slug}/comments/{comment?}'), ['post', 'comment']);
  const routes = [
    { uri: 'access/bind-explicit/{bound}' },
    { uri: 'posts/{post}' },
    { uri: 'ignored/{bound}' },
  ];
  const conflicts = explicitBindingConflicts(routes, ['bound', 'post_slug'], (r) => r.uri.startsWith('ignored/'));
  assert.deepEqual(conflicts, [
    { route: 'access/bind-explicit/{bound}', param: 'bound', binder: 'bound' },
  ]);
  assert.deepEqual(explicitBindingConflicts(routes, []), []);
  assert.deepEqual(explicitBindingConflicts(routes, ['unused']), []);
});

const WEB = [
  'Illuminate\\Cookie\\Middleware\\EncryptCookies',
  'Illuminate\\Cookie\\Middleware\\AddQueuedCookiesToResponse',
  'Illuminate\\Session\\Middleware\\StartSession',
  'Illuminate\\View\\Middleware\\ShareErrorsFromSession',
  'Illuminate\\Foundation\\Http\\Middleware\\PreventRequestForgery',
  'Illuminate\\Routing\\Middleware\\SubstituteBindings',
];

test('route-meta: a full web group becomes one web token and keeps route middleware in resolved order', () => {
  const tokens = normalizeRouteMiddleware({
    raw: ['web', 'auth', 'guest', 'throttle:5,1'],
    resolved: [
      ...WEB,
      'Illuminate\\Auth\\Middleware\\Authenticate',
      'Illuminate\\Routing\\Middleware\\ThrottleRequests:5,1',
      'Illuminate\\Auth\\Middleware\\RedirectIfAuthenticated',
    ],
  });
  assert.deepEqual(tokens, ['web', 'auth', 'throttle:5,1', 'guest']);
});

test('route-meta: middleware classes and parameters map to the kernel tokens', () => {
  const tokens = normalizeRouteMiddleware({
    raw: ['api'],
    resolved: [
      'Illuminate\\Routing\\Middleware\\SubstituteBindings',
      'Illuminate\\Auth\\Middleware\\Authenticate:admin',
      'Illuminate\\Auth\\Middleware\\AuthenticateWithBasicAuth:web,username',
      'Illuminate\\Routing\\Middleware\\ThrottleRequests:60,1',
    ],
  });
  assert.deepEqual(tokens, ['api', 'auth:admin', 'auth.basic:web,username', 'throttle:60,1']);
});

test('route-meta: a custom group that resolves the stock web stack becomes the web token', () => {
  const tokens = normalizeRouteMiddleware({
    raw: ['admin'],
    resolved: [...WEB, 'Illuminate\\Auth\\Middleware\\Authenticate'],
  });
  assert.deepEqual(tokens, ['web', 'auth']);
});

test('route-meta: api only is a single api token at SubstituteBindings', () => {
  assert.deepEqual(
    normalizeRouteMiddleware({
      raw: ['api'],
      resolved: ['Illuminate\\Routing\\Middleware\\SubstituteBindings'],
    }),
    ['api']
  );
});

test('route-meta: web+api sharing SubstituteBindings keeps both group markers', () => {
  assert.deepEqual(
    normalizeRouteMiddleware({ raw: ['web', 'api'], resolved: WEB }),
    ['web', 'api']
  );
});

test('route-meta: a partial web group stays visible as a sentinel instead of silently shrinking', () => {
  const withoutStartSession = WEB.filter(
    (c) => c !== 'Illuminate\\Session\\Middleware\\StartSession'
  );
  const tokens = normalizeRouteMiddleware({
    raw: ['web', 'auth'],
    resolved: [...withoutStartSession, 'Illuminate\\Auth\\Middleware\\Authenticate'],
  });
  assert.equal(tokens.includes('web'), false, 'a partial group must not claim the full kernel web token');
  assert.ok(tokens.includes('web-group-partial'), 'the partial group sentinel must be present');
  assert.ok(
    tokens.some((t) => t === 'unknown:Illuminate\\Routing\\Middleware\\SubstituteBindings'),
    'the stock leaves stay visible so the build names them'
  );
  assert.ok(tokens.includes('auth'));
});

test('route-meta: an empty web group emits no web token; route middleware still maps', () => {
  const tokens = normalizeRouteMiddleware({ raw: ['web', 'auth'], resolved: ['Illuminate\\Auth\\Middleware\\Authenticate'] });
  assert.deepEqual(tokens, ['auth']);
});

test('route-meta: a partial api group keeps the api-group sentinel', () => {
  const tokens = normalizeRouteMiddleware({ raw: ['api'], resolved: [] });
  assert.deepEqual(tokens, ['api-group-partial']);
});

test('route-meta: unknown classes, unknown short names and closures are left visible', () => {
  const tokens = normalizeRouteMiddleware({
    raw: ['web'],
    resolved: [
      ...WEB,
      'App\\Http\\Middleware\\AuditLog',
      'short-alias',
      '__closure__',
    ],
  });
  assert.deepEqual(tokens, [
    'web',
    'App\\Http\\Middleware\\AuditLog',
    'unknown:short-alias',
    '__closure__',
  ]);
});

test('route-meta: WEB_STOCK is the six-class order the kernel expands', () => {
  assert.equal(WEB_STOCK.length, 6);
  assert.equal(WEB_STOCK[0], 'Illuminate\\Cookie\\Middleware\\EncryptCookies');
  assert.equal(WEB_STOCK[4], '__csrf__');
  assert.equal(WEB_STOCK[5], 'Illuminate\\Routing\\Middleware\\SubstituteBindings');
});
