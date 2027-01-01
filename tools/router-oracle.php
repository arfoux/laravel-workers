<?php
// tools/router-oracle.php - differential oracle for kernel/router.mjs.
//
// Usage: php tools/router-oracle.php <laravel-app-root> < cases.json
//
// Reads { "cases": [ { "routes": [...], "requests": [...] } ] } on stdin and
// prints Laravel's own Router answer for every request (JSON on stdout). The
// routes are registered through the real Illuminate\Routing\Router (domain
// registrar, `where()`, `fallback()`), and requests go through
// Illuminate\Http\Request + RouteCollection::match(), so the host lowercasing,
// parameter binding, fallback ordering, 405 and automatic OPTIONS are all
// framework behaviour rather than a re-implementation.
//
// Route def:   { uri, name, methods, domain, wheres, fallback }
// Request def: { method, path, host }
// Answer:      { status: 200|404|405|autoOptions, name, params, fallback,
//               allow: [...], rawAllow: "..." }
$root = $argv[1] ?? getenv('LW_LARAVEL_APP');
if (! is_string($root) || $root === '' || ! is_file($root.'/vendor/autoload.php')) {
    fwrite(STDERR, "router-oracle.php: need a Laravel app root with vendor/autoload.php (argv[1] or LW_LARAVEL_APP)\n");
    exit(2);
}

require $root.'/vendor/autoload.php';

use Illuminate\Container\Container;
use Illuminate\Events\Dispatcher;
use Illuminate\Http\Request;
use Illuminate\Routing\Router;
use Symfony\Component\HttpKernel\Exception\MethodNotAllowedHttpException;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;

$input = json_decode((string) stream_get_contents(STDIN), true);
if (! is_array($input) || ! isset($input['cases']) || ! is_array($input['cases'])) {
    fwrite(STDERR, "router-oracle.php: stdin must be JSON {\"cases\": [...]}\n");
    exit(2);
}

$answers = [];
foreach ($input['cases'] as $case) {
    $router = new Router(new Dispatcher(new Container()));
    foreach (($case['routes'] ?? []) as $def) {
        $methods = array_map('strtoupper', (array) ($def['methods'] ?? ['GET', 'HEAD']));
        $name = isset($def['name']) ? $def['name'] : null;
        $wheres = is_array($def['wheres'] ?? null) ? $def['wheres'] : [];
        $domain = isset($def['domain']) && $def['domain'] !== null && $def['domain'] !== ''
            ? (string) $def['domain']
            : null;
        $action = function () use ($name) {
            return $name;
        };

        if (! empty($def['fallback'])) {
            $route = $router->fallback($action);
        } else {
            $uri = ltrim((string) ($def['uri'] ?? ''), '/');
            if ($domain !== null) {
                // RouteRegistrar::get() sets action.domain BEFORE the route is
                // added to the collection, which is what getDomain()/keys use.
                if ($methods === ['GET', 'HEAD'] || $methods === ['GET']) {
                    $route = $router->domain($domain)->get($uri, $action);
                } else {
                    $route = $router->match($methods, $uri, ['domain' => $domain, 'uses' => $action]);
                }
            } elseif ($methods === ['GET', 'HEAD'] || $methods === ['GET']) {
                $route = $router->get($uri, $action);
            } elseif ($methods === ['HEAD']) {
                $route = $router->head($uri, $action);
            } else {
                $route = $router->match($methods, $uri, $action);
            }
        }
        if ($name !== null && $name !== '') {
            $route->name((string) $name);
        }
        foreach ($wheres as $key => $regex) {
            $route->where((string) $key, (string) $regex);
        }
    }

    $requests = [];
    foreach (($case['requests'] ?? []) as $req) {
        $method = strtoupper((string) ($req['method'] ?? 'GET'));
        $host = (string) ($req['host'] ?? 'localhost');
        $path = (string) ($req['path'] ?? '/');
        if ($path === '' || $path[0] !== '/') {
            $path = '/'.$path;
        }
        $request = Request::create('http://'.$host.$path, $method);
        try {
            $route = $router->getRoutes()->match($request);
            $isAutoOptions = $method === 'OPTIONS'
                && $route->methods() === ['OPTIONS']
                && $route->getName() === null
                && ! $route->isFallback;
            if ($isAutoOptions) {
                $uses = $route->getAction('uses');
                $response = $uses();
                $allow = $response->headers->get('Allow');
                $requests[] = [
                    'status' => 'autoOptions',
                    'name' => null,
                    'params' => new stdClass(),
                    'fallback' => false,
                    'allow' => $allow === '' ? [] : explode(',', (string) $allow),
                ];
            } else {
                $requests[] = [
                    'status' => 200,
                    'name' => $route->getName(),
                    'params' => (object) $route->parameters(),
                    'fallback' => (bool) $route->isFallback,
                    'allow' => [],
                ];
            }
        } catch (MethodNotAllowedHttpException $e) {
            $header = (string) ($e->getHeaders()['Allow'] ?? '');
            $requests[] = [
                'status' => 405,
                'name' => null,
                'params' => new stdClass(),
                'fallback' => false,
                'allow' => $header === '' ? [] : array_map('trim', explode(',', $header)),
            ];
        } catch (NotFoundHttpException $e) {
            $requests[] = [
                'status' => 404,
                'name' => null,
                'params' => new stdClass(),
                'fallback' => false,
                'allow' => [],
            ];
        }
    }
    $answers[] = $requests;
}

echo json_encode($answers, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), "\n";
