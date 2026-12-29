<?php

// tools/route-meta.php — authoritative route metadata from the booted Laravel app.
// Build time only. Usage: php tools/route-meta.php
//
// The static route scanner (tools/routes-dump.mjs) reads route files, so it
// cannot see middleware added by a service provider, controller HasMiddleware /
// #[Middleware] attributes, route:list's authoritative groups/aliases, or the
// resolved binding metadata. This tool boots the app through the HTTP kernel
// (which syncs the router's middleware groups and aliases) and prints one JSON
// object:
//
//   { groups, routes: [{ methods, uri, domain, raw, resolved, excluded,
//                        excludedExpanded, bindingFields, scopeBindings,
//                        withTrashed }] }
//
// `raw` is Route::gatherMiddleware() (raw names + controller middleware);
// `resolved` is Router::gatherRouteMiddleware() (expanded classes + params,
// sorted by Laravel's priority). The build normalizes both into the tokens
// kernel/http.mjs executes and refuses any leaf it cannot run.

require_once __DIR__ . '/_root.php';

try {
    $app = lw_boot_app(lw_app_root());
    $kernel = $app->make(Illuminate\Contracts\Http\Kernel::class);
    $kernel->bootstrap();
    // Route::view()/the UrlGenerator resolve the request while routes are
    // inspected; without a bound request Laravel constructs UrlGenerator with
    // null and the whole metadata export fails.
    $app->instance('request', Illuminate\Http\Request::create('http://localhost'));
    $router = $app->make('router');
    $aliases = $router->getMiddleware();
    $groups = $router->getMiddlewareGroups();

    $asName = static function ($value): string {
        if (is_string($value)) {
            return $value;
        }
        if ($value instanceof Closure) {
            return '__closure__';
        }
        if (is_object($value)) {
            return get_class($value);
        }
        return (string) $value;
    };

    $expandExcluded = static function (array $excluded) use ($aliases, $groups, $asName): array {
        $out = [];
        foreach ($excluded as $name) {
            $resolved = Illuminate\Routing\MiddlewareNameResolver::resolve($name, $aliases, $groups);
            foreach ((array) $resolved as $leaf) {
                $out[] = $asName($leaf);
            }
        }
        return array_values(array_unique($out));
    };

    $seen = [];
    $routes = [];
    foreach ($router->getRoutes()->getRoutes() as $route) {
        $id = spl_object_id($route);
        if (isset($seen[$id])) {
            continue;
        }
        $seen[$id] = true;

        $raw = array_map($asName, array_values($route->gatherMiddleware()));
        $excluded = array_map($asName, array_values($route->excludedMiddleware()));
        $resolved = array_map($asName, array_values($router->gatherRouteMiddleware($route)));

        $routes[] = [
            'methods' => implode('|', $route->methods()),
            'uri' => $route->uri(),
            'domain' => $route->getDomain(),
            'raw' => $raw,
            'resolved' => $resolved,
            'excluded' => $excluded,
            'excludedExpanded' => $expandExcluded($excluded),
            'bindingFields' => (object) $route->bindingFields(),
            'scopeBindings' => (bool) $route->enforcesScopedBindings(),
            'preventsScopedBindings' => (bool) $route->preventsScopedBindings(),
            'withTrashed' => (bool) $route->allowsTrashedBindings(),
        ];
    }

    echo json_encode(
        ['groups' => $groups, 'routes' => $routes],
        JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE
    );
} catch (Throwable $e) {
    fwrite(STDERR, get_class($e) . ': ' . $e->getMessage() . "\n");
    exit(1);
}
