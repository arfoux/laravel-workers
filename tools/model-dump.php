<?php

// Dump Eloquent model metadata for the edge build — build time only.
// Usage: php tools/model-dump.php [--recursive] "App\Models\Post" ["App\Models\User" ...]
// Output (stdout): JSON array of
//   {fqcn, model, table, primaryKey, fillable, casts, timestamps, softDeletes,
//    hidden, visible, appends, unsupportedCasts, error}
// `model` is false and `error` explains why when the class is not a usable model.
//
// --recursive follows the DECLARED relations (`$post->comments`) transitively, so
// the build can send one request for the whole model closure instead of one boot
// per relation depth.
//
// The app is booted through the same HTTP-kernel path as tools/prerender.php so the
// container/config (DB, casts, global scopes) is exactly what a real request sees.

if (!defined('LW_METADATA_LIB')) {
    require_once __DIR__ . '/_root.php';
}

/**
 * Whether a method body calls $this->hasMany()/hasOne()/belongsTo() directly.
 *
 * Tokenized, not regex-scanned: a commented-out call or a string literal must
 * not make an arbitrary method probe-worthy. Used only for methods with no
 * declared return type (the app wrote `public function posts()` without
 * `: HasMany`), so the build can still discover the relation metadata that
 * route binding / relation reads need.
 */
function lw_method_uses_relation_factory(ReflectionMethod $m): bool
{
    $file = $m->getFileName();
    $start = $m->getStartLine();
    $end = $m->getEndLine();
    if (!$file || !is_readable($file) || !$start || !$end || $end < $start) {
        return false;
    }
    $lines = file($file);
    if ($lines === false) {
        return false;
    }
    $source = "<?php\n" . implode('', array_slice($lines, $start - 1, $end - $start + 1));
    $tokens = [];
    foreach (token_get_all($source) as $token) {
        if (is_array($token)) {
            if ($token[0] === T_WHITESPACE || $token[0] === T_COMMENT || $token[0] === T_DOC_COMMENT) {
                continue;
            }
            $tokens[] = ['id' => $token[0], 'text' => (string) $token[1]];
        } else {
            $tokens[] = ['id' => null, 'text' => (string) $token];
        }
    }
    $count = count($tokens);
    for ($i = 0; $i < $count; $i++) {
        if ($tokens[$i]['id'] !== T_VARIABLE || $tokens[$i]['text'] !== '$this' || !isset($tokens[$i + 3])) {
            continue;
        }
        // Only a method whose direct expression is the relation factory is
        // probed: an arbitrary zero-arg method that happens to call hasMany()
        // somewhere in its body must not be executed by the build.
        $prev = $i - 1;
        while ($prev >= 0 && $tokens[$prev]['text'] === '(') {
            $prev--;
        }
        if ($prev < 0 || $tokens[$prev]['id'] !== T_RETURN) {
            continue;
        }
        $op = $tokens[$i + 1]['id'];
        $name = $tokens[$i + 2];
        if (($op === T_OBJECT_OPERATOR || $op === T_NULLSAFE_OBJECT_OPERATOR)
            && $name['id'] === T_STRING
            && in_array($name['text'], ['hasMany', 'hasOne', 'belongsTo', 'belongsToMany', 'hasOneThrough', 'hasManyThrough', 'morphTo', 'morphMany', 'morphOne', 'morphToMany', 'morphedByMany'], true)
            && $tokens[$i + 3]['text'] === '(') {
            return true;
        }
    }
    return false;
}

/**
 * Normalize a scalar bound by a relation query filter into JSON-safe metadata.
 * An object, Date, closure or an out-of-range int is not serialisable without
 * changing its value, so the relation is refused instead.
 */
function lw_relation_scalar($value): array
{
    if ($value === null || is_bool($value) || is_string($value)) {
        return [true, $value];
    }
    if (is_int($value)) {
        if ($value > 9007199254740991 || $value < -9007199254740991) {
            return [false, null];
        }
        return [true, $value];
    }
    if (is_float($value)) {
        return is_finite($value) ? [true, $value] : [false, null];
    }
    return [false, null];
}

/** A column the compiled query builder can quote verbatim (no JSON `->` path). */
function lw_relation_column_ok($column): bool
{
    return is_string($column) && $column !== '' && !str_contains($column, '->');
}

/**
 * Normalize Laravel's Query\Builder `wheres` list (sliced to the relation's own
 * constraints) into the metadata the kernel applies with the same builder
 * methods. Anything outside Basic/Null/NotNull/In/NotIn/Nested is refused.
 */
function lw_relation_wheres_metadata($wheres): ?array
{
    if (!is_array($wheres)) {
        return null;
    }
    $out = [];
    foreach ($wheres as $w) {
        if (!is_array($w) || !isset($w['type']) || !is_string($w['type'])) {
            return null;
        }
        $boolean = strtolower((string) ($w['boolean'] ?? 'and'));
        if ($boolean !== 'and' && $boolean !== 'or') {
            return null;
        }
        $type = $w['type'];
        if ($type === 'Basic') {
            $column = $w['column'] ?? null;
            if (!lw_relation_column_ok($column) || !array_key_exists('value', $w)) {
                return null;
            }
            $op = strtoupper(trim((string) ($w['operator'] ?? '=')));
            $allowed = ['=', '!=', '<>', '<', '>', '<=', '>=', '<=>', 'LIKE', 'NOT LIKE', 'IS', 'IS NOT'];
            if (!in_array($op, $allowed, true)) {
                return null;
            }
            [$ok, $value] = lw_relation_scalar($w['value']);
            if (!$ok) {
                return null;
            }
            $out[] = [
                'type' => 'Basic',
                'column' => $column,
                'operator' => $op,
                'value' => $value,
                'boolean' => $boolean,
            ];
            continue;
        }
        if ($type === 'Null' || $type === 'NotNull') {
            $column = $w['column'] ?? null;
            if (!lw_relation_column_ok($column)) {
                return null;
            }
            $out[] = ['type' => $type, 'column' => $column, 'boolean' => $boolean];
            continue;
        }
        if ($type === 'In' || $type === 'NotIn') {
            $column = $w['column'] ?? null;
            if (!lw_relation_column_ok($column) || !array_key_exists('values', $w) || !is_array($w['values'])) {
                return null;
            }
            $values = [];
            foreach ($w['values'] as $value) {
                [$ok, $scalar] = lw_relation_scalar($value);
                if (!$ok) {
                    return null;
                }
                $values[] = $scalar;
            }
            $out[] = [
                'type' => $type,
                'column' => $column,
                'values' => $values,
                'boolean' => $boolean,
            ];
            continue;
        }
        if ($type === 'Nested') {
            $query = $w['query'] ?? null;
            if (!is_object($query) || !property_exists($query, 'wheres')) {
                return null;
            }
            $inner = lw_relation_wheres_metadata($query->wheres);
            if ($inner === null) {
                return null;
            }
            $out[] = ['type' => 'Nested', 'wheres' => $inner, 'boolean' => $boolean];
            continue;
        }
        return null;
    }
    return $out;
}

/** Normalize Laravel's Query\Builder `orders` list. */
function lw_relation_orders_metadata($orders): ?array
{
    if ($orders === null || $orders === []) {
        return [];
    }
    if (!is_array($orders)) {
        return null;
    }
    $out = [];
    foreach ($orders as $order) {
        if (!is_array($order) || !isset($order['column'], $order['direction'])) {
            return null;
        }
        if (!lw_relation_column_ok($order['column'])) {
            return null;
        }
        $direction = strtolower((string) $order['direction']);
        if ($direction !== 'asc' && $direction !== 'desc') {
            return null;
        }
        $out[] = ['column' => $order['column'], 'direction' => $direction];
    }
    return $out;
}

/**
 * The relation method's own query constraints (after the base foreign-key
 * constraints Laravel's Relation constructor adds). A relation whose query the
 * compiled rung cannot run exactly answers null so its method stays in
 * notCompiled and any route reading it fails the build.
 */
function lw_relation_query_metadata($relation, string $kind): ?array
{
    if (!method_exists($relation, 'getQuery')) {
        return ['wheres' => [], 'orders' => []];
    }
    try {
        $eloquent = $relation->getQuery();
        if (!is_object($eloquent) || !method_exists($eloquent, 'getQuery')) {
            return null;
        }
        if (method_exists($eloquent, 'removedScopes') && !empty($eloquent->removedScopes())) {
            return null;
        }
        if (method_exists($eloquent, 'getEagerLoads') && !empty($eloquent->getEagerLoads())) {
            return null;
        }
        $qb = $eloquent->getQuery();
        if (!is_object($qb)) {
            return null;
        }
        if (property_exists($qb, 'columns') && $qb->columns !== null) {
            $columns = $qb->columns;
            if (!is_array($columns) || count($columns) !== 1 || $columns[0] !== '*') {
                return null;
            }
        }
        foreach (['joins', 'groups', 'havings', 'unions', 'unionOrders'] as $prop) {
            if (property_exists($qb, $prop) && !empty($qb->$prop)) {
                return null;
            }
        }
        $defaults = [
            'distinct' => false,
            'limit' => null,
            'offset' => null,
            'unionLimit' => null,
            'unionOffset' => null,
            'lock' => null,
            'aggregate' => null,
        ];
        foreach ($defaults as $prop => $default) {
            if (property_exists($qb, $prop) && $qb->$prop !== $default) {
                return null;
            }
        }
        if (property_exists($qb, 'from') && $qb->from !== null) {
            $related = method_exists($relation, 'getRelated') ? $relation->getRelated() : null;
            if ($related !== null && method_exists($related, 'getTable') && $qb->from !== $related->getTable()) {
                return null;
            }
        }
        $wheres = property_exists($qb, 'wheres') && is_array($qb->wheres) ? $qb->wheres : [];
        $baseCount = $kind === 'belongsTo' ? 1 : 2;
        if (count($wheres) < $baseCount) {
            return null;
        }
        $customWheres = array_slice($wheres, $baseCount);
        $metaWheres = lw_relation_wheres_metadata($customWheres);
        if ($metaWheres === null) {
            return null;
        }
        $orders = property_exists($qb, 'orders') ? $qb->orders : null;
        $metaOrders = lw_relation_orders_metadata($orders);
        if ($metaOrders === null) {
            return null;
        }
        return ['wheres' => $metaWheres, 'orders' => $metaOrders];
    } catch (Throwable $e) {
        return null;
    }
}

/**
 * The cast strings the compiled model runtime executes (applyCast/set in
 * kernel/model.mjs). Enum casts, encrypted casts and custom cast classes are
 * not executed there; the build refuses a route whose model declares one
 * instead of silently handing back the raw column text.
 */
function lw_model_cast_supported(string $cast): bool
{
    $spec = strtolower(trim($cast));
    if (in_array($spec, [
        'json', 'array', 'object', 'collection', 'json:unicode',
        'int', 'integer', 'timestamp', 'float', 'double', 'real',
        'bool', 'boolean', 'string', 'hashed',
    ], true)) {
        return true;
    }
    if (preg_match('/^decimal:\d+$/', $spec) === 1) {
        return true;
    }
    $base = strtolower(explode(':', $spec, 2)[0]);
    return in_array($base, ['date', 'datetime', 'immutable_date', 'immutable_datetime'], true);
}

function lw_dump_model_entry(string $fqcn): array
{
    $entry = [
        'fqcn' => $fqcn,
        'model' => false,
        'table' => null,
        'primaryKey' => null,
        'fillable' => [],
        'guarded' => [],
        'casts' => [],
        'timestamps' => true,
        'softDeletes' => false,
        'hidden' => [],
        'visible' => [],
        'appends' => [],
        'unsupportedCasts' => [],
        'error' => null,
        // The methods the app declares on the model (the relations, the
        // custom methods) + the accessor attribute names. The compiled rung
        // has none of them: reading one must stop the build, not answer null.
        'notCompiled' => [],
        'unsupportedRelations' => [],
        'globalScopes' => [],
        'events' => [],
        'dispatchesEvents' => [],
        'attributeMethods' => [],
    ];

    try {
        if (!class_exists($fqcn)) {
            $entry['error'] = 'class not found';
            return $entry;
        }
        $rc = new ReflectionClass($fqcn);
        if (!$rc->isSubclassOf(Illuminate\Database\Eloquent\Model::class)) {
            $entry['error'] = 'not an Eloquent model';
            return $entry;
        }
        if ($rc->isAbstract()) {
            $entry['error'] = 'abstract class';
            return $entry;
        }

        /** @var Illuminate\Database\Eloquent\Model $instance */
        $instance = new $fqcn();

        // Normalise casts: Laravel 10/11 may hold cast objects (enums etc.).
        $casts = [];
        foreach ($instance->getCasts() as $column => $cast) {
            $casts[$column] = is_object($cast) ? get_class($cast) : (string) $cast;
        }

        $entry['model'] = true;
        $entry['table'] = $instance->getTable();
        $entry['primaryKey'] = $instance->getKeyName();
        // The route-model binding key (Laravel's implicit binding): the model's
        // getRouteKeyName() ('id' by default, 'slug' when the app overrides it).
        $entry['routeKey'] = $instance->getRouteKeyName();
        // getFillable() merges the `#[Fillable]` class attribute (Laravel 13.x)
        // with the classic `$fillable` property.
        $entry['fillable'] = array_values($instance->getFillable());
        // The `$guarded` list (GuardsAttributes::getGuarded()): Laravel's
        // DEFAULT is ['*'] - a model that declares neither $fillable nor
        // $guarded refuses every mass assignment (MassAssignmentException).
        // The edge needs the list to answer the same, not to allow everything.
        $entry['guarded'] = array_values($instance->getGuarded());
        $entry['casts'] = $casts;
        foreach ($casts as $column => $cast) {
            if (!lw_model_cast_supported((string) $cast)) {
                $entry['unsupportedCasts'][] = ['column' => (string) $column, 'cast' => (string) $cast];
            }
        }
        $entry['timestamps'] = (bool) $instance->usesTimestamps();
        $entry['softDeletes'] = in_array(
            Illuminate\Database\Eloquent\SoftDeletes::class,
            class_uses_recursive($fqcn),
            true
        );
        $entry['hidden'] = array_values($instance->getHidden());
        $entry['visible'] = array_values($instance->getVisible());
        $entry['appends'] = array_values($instance->getAppends());

        // Global scopes other than SoftDeletes: the compiled query builder
        // does not run Eloquent global scopes, so a model that registers one
        // would answer different rows (or let a route-bound draft through).
        foreach ($instance->getGlobalScopes() as $scopeKey => $scope) {
            $scopeClass = is_object($scope) ? get_class($scope) : gettype($scope);
            if ($scopeClass === Illuminate\Database\Eloquent\SoftDeletingScope::class) {
                continue;
            }
            $entry['globalScopes'][] = ['name' => (string) $scopeKey, 'class' => $scopeClass];
        }

        // Model event listeners / custom event classes: the compiled model has
        // no event dispatch, so a creating/saving/... listener would silently
        // not run. Detect both `static::creating(...)`/observers registered at
        // boot and `$dispatchesEvents`.
        $dispatcher = Illuminate\Database\Eloquent\Model::getEventDispatcher();
        if ($dispatcher && method_exists($dispatcher, 'getRawListeners')) {
            $rawListeners = $dispatcher->getRawListeners();
            foreach ($instance->getObservableEvents() as $event) {
                $listenerKey = 'eloquent.' . $event . ': ' . $fqcn;
                $listeners = $rawListeners[$listenerKey] ?? [];
                if (!$listeners) {
                    continue;
                }
                $kinds = [];
                foreach ($listeners as $listener) {
                    if ($listener instanceof Closure) {
                        $rf = new ReflectionFunction($listener);
                        $kinds[] = 'closure ' . $rf->getFileName() . ':' . $rf->getStartLine();
                    } elseif (is_string($listener)) {
                        $kinds[] = $listener;
                    } elseif (is_array($listener) && count($listener) === 2) {
                        $kinds[] = (is_object($listener[0]) ? get_class($listener[0]) : (string) $listener[0]) . '@' . (string) $listener[1];
                    } else {
                        $kinds[] = get_debug_type($listener);
                    }
                }
                $entry['events'][] = ['event' => $event, 'listeners' => array_values(array_unique($kinds))];
            }
        }
        $dispatches = $instance->dispatchesEvents();
        if (is_array($dispatches)) {
            foreach ($dispatches as $event => $eventClass) {
                $entry['dispatchesEvents'][] = [
                    'event' => (string) $event,
                    'class' => is_object($eventClass) ? get_class($eventClass) : (string) $eventClass,
                ];
            }
        }

        // Modern Eloquent accessors/mutators return an
        // `Illuminate\Database\Eloquent\Casts\Attribute` from a method with no
        // `getFooAttribute`/`setFooAttribute` shape (`protected function
        // title(): Attribute`). The compiled model cannot execute that body or
        // the Attribute get/set closures, so record the methods and let the
        // build refuse a route whose model uses one instead of silently ignoring
        // the accessor/mutator.
        $attributeMethods = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC | ReflectionMethod::IS_PROTECTED) as $m) {
            if ($m->getDeclaringClass()->getName() !== $fqcn || $m->isStatic()) {
                continue;
            }
            $returnType = $m->getReturnType();
            if (!$returnType instanceof ReflectionNamedType || $returnType->isBuiltin()) {
                continue;
            }
            if (ltrim($returnType->getName(), '\\') !== Illuminate\Database\Eloquent\Casts\Attribute::class) {
                continue;
            }
            $attributeMethods[$m->getName()] = true;
            $entry['attributeMethods'][] = [
                'name' => $m->getName(),
                'attribute' => Illuminate\Support\Str::snake($m->getName()),
            ];
        }

        // The methods the model declares itself (the relations + the custom
        // methods) and the accessor attribute names (getFooAttribute -> foo,
        // plus the snake_case key apps normally read). The compiled model has
        // none of them, so the build must know them.
        $notCompiled = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC) as $m) {
            if ($m->getDeclaringClass()->getName() !== $fqcn) {
                continue; // inherited from Eloquent: the compiled rung has it
            }
            $mname = $m->getName();
            if (preg_match('/^get(.+)Attribute$/', $mname, $mm)) {
                $accessorName = lcfirst($mm[1]);
                $notCompiled[] = $accessorName; // an accessor: not compiled
                $notCompiled[] = Illuminate\Support\Str::snake($accessorName);
                continue;
            }
            if (isset($attributeMethods[$mname])) {
                $notCompiled[] = $mname;
                $notCompiled[] = Illuminate\Support\Str::snake($mname);
                continue;
            }
            $notCompiled[] = $mname;
        }
        $entry['notCompiled'] = array_values(array_unique($notCompiled));

        // The ACCESSORS (`public function getFullNameAttribute($value)`): the app's
        // own method, so the compiled rung has to carry it - Eloquent calls it
        // whenever the attribute is read (HasAttributes::getAttributeValue ->
        // transformModelValue). The build compiles the body and attaches it to the
        // generated model class; the dump names it and its file. Eloquent allows
        // protected classic accessors too (`HasAttributes` calls them from inside
        // the model), so both visibilities are scanned.
        $accessors = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC | ReflectionMethod::IS_PROTECTED) as $m) {
            if ($m->getDeclaringClass()->getName() !== $fqcn || $m->isStatic()) {
                continue;
            }
            if (!preg_match('/^get(.+)Attribute$/', $m->getName(), $mm)) {
                continue;
            }
            if ($m->getNumberOfParameters() > 1) {
                // Eloquent calls the accessor with the stored value; a method
                // that needs a second argument is not one. A ZERO-argument
                // accessor IS one (hasGetMutator() only checks the method name,
                // and PHP accepts the extra argument), so `<= 1` is the shape.
                continue;
            }
            $accessors[] = [
                'name' => lcfirst($mm[1]),
                'method' => $m->getName(),
                'file' => $rc->getFileName(),
            ];
        }
        $entry['accessors'] = $accessors;

        // The MUTATORS (`public function setTitleAttribute($value)`): Eloquent's
        // setAttribute() calls the method, which writes `$this->attributes[...]`.
        // The build compiles the body onto the generated model class. Eloquent
        // also accepts protected setters, so both visibilities are scanned.
        $mutators = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC | ReflectionMethod::IS_PROTECTED) as $m) {
            if ($m->getDeclaringClass()->getName() !== $fqcn || $m->isStatic()) {
                continue;
            }
            if (!preg_match('/^set(.+)Attribute$/', $m->getName(), $mm)) {
                continue;
            }
            $mutators[] = [
                'name' => lcfirst($mm[1]),
                'method' => $m->getName(),
                'file' => $m->getFileName(),
                'params' => $m->getNumberOfParameters(),
                'required' => $m->getNumberOfRequiredParameters(),
            ];
        }
        $entry['mutators'] = $mutators;

        // The RELATIONS the model declares (`public function comments(): HasMany`).
        // Eloquent loads one lazily when it is read as a property
        // (Model::getRelationValue()), so the edge must know the relation's shape
        // at BUILD time: the compiled read becomes a query. A relation is
        // recognised by its declared RETURN TYPE (a Relation subclass) and its
        // keys come from the relation object's own getters - calling the method on
        // a fresh instance touches no database.
        $relations = [];
        $unsupportedRelations = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC) as $m) {
            if ($m->isStatic() || $m->getDeclaringClass()->getName() !== $fqcn) {
                continue;
            }
            $returnType = $m->getReturnType();
            if ($returnType !== null) {
                if (!$returnType instanceof ReflectionNamedType || $returnType->isBuiltin()) {
                    continue;
                }
                $typeName = $returnType->getName();
                if (!class_exists($typeName) || !is_subclass_of($typeName, 'Illuminate\Database\Eloquent\Relations\Relation')) {
                    continue;
                }
            } else {
                // Untyped relation (`public function posts() { return
                // $this->hasMany(Post::class); }`): route-model binding and the
                // compiled relation read need this metadata too. Probe only a
                // zero-required-argument method whose own source calls a
                // supported relation factory on `$this`.
                if ($m->getNumberOfRequiredParameters() > 0 || !lw_method_uses_relation_factory($m)) {
                    continue;
                }
            }
            try {
                $relation = $m->invoke($instance);
            } catch (Throwable $e) {
                // The relation needs state the build does not have: leave it out
                // (the read keeps failing loud).
                continue;
            }
            // Only the shapes the kernel's loader answers: hasMany, hasOne and
            // belongsTo. A morph / through relation is LEFT OUT on purpose -
            // reading it stays a build error instead of answering the wrong
            // shape. MorphTo extends BelongsTo but answers a polymorphic target,
            // not a belongsTo owning key, so it must not be classified as
            // belongsTo.
            $kind = null;
            if ($relation instanceof Illuminate\Database\Eloquent\Relations\HasMany) {
                $kind = 'hasMany';
            } elseif ($relation instanceof Illuminate\Database\Eloquent\Relations\HasOne) {
                $kind = 'hasOne';
            } elseif (
                $relation instanceof Illuminate\Database\Eloquent\Relations\BelongsTo
                && !($relation instanceof Illuminate\Database\Eloquent\Relations\MorphTo)
            ) {
                $kind = 'belongsTo';
            }
            if ($kind === null) {
                $unsupportedRelations[] = $m->getName();
                continue;
            }
            $queryMeta = lw_relation_query_metadata($relation, $kind);
            if ($queryMeta === null) {
                // Its own where/order/state is outside the compiled subset:
                // leave the relation out so the method stays in notCompiled
                // and reading it fails the build instead of dropping filters.
                $unsupportedRelations[] = $m->getName();
                continue;
            }
            $rel = [
                'name' => $m->getName(),
                'type' => $kind,
                'related' => get_class($relation->getRelated()),
                'foreignKey' => $relation->getForeignKeyName(),
            ];
            if ($kind === 'belongsTo') {
                $rel['ownerKey'] = $relation->getOwnerKeyName();
            } else {
                $rel['localKey'] = $relation->getLocalKeyName();
            }
            if (!empty($queryMeta['wheres'])) {
                $rel['wheres'] = $queryMeta['wheres'];
            }
            if (!empty($queryMeta['orders'])) {
                $rel['orders'] = $queryMeta['orders'];
            }
            $relations[] = $rel;
        }
        $entry['relations'] = $relations;
        $entry['unsupportedRelations'] = array_values(array_unique($unsupportedRelations));
    } catch (Throwable $e) {
        $entry['error'] = get_class($e) . ': ' . $e->getMessage();
    }

    return $entry;
}

function lw_dump_models(array $fqcns, bool $recursive = false): array
{
    $out = [];
    $seen = [];
    $queue = array_values($fqcns);
    while ($queue) {
        $fqcn = array_shift($queue);
        if (!is_string($fqcn) || $fqcn === '' || isset($seen[$fqcn])) {
            continue;
        }
        $seen[$fqcn] = true;
        $entry = lw_dump_model_entry($fqcn);
        $out[] = $entry;
        if ($recursive && !empty($entry['relations'])) {
            foreach ($entry['relations'] as $rel) {
                $related = $rel['related'] ?? null;
                if (is_string($related) && $related !== '' && !isset($seen[$related])) {
                    $queue[] = $related;
                }
            }
        }
        // A cycle-safe guard for a pathological relation graph; ordinary apps
        // have a handful of models.
        if (count($out) >= 512) break;
    }
    return $out;
}

if (!defined('LW_METADATA_LIB')) {
    $root = lw_app_root();

    $app = lw_boot_app();

    $kernel = $app->make(Illuminate\Contracts\Http\Kernel::class);
    $request = Illuminate\Http\Request::create('/', 'GET');
    $response = $kernel->handle($request);
    $kernel->terminate($request, $response);

    $args = array_slice($argv, 1);
    $recursive = false;
    if (($args[0] ?? '') === '--recursive') {
        $recursive = true;
        array_shift($args);
    }

    echo json_encode(lw_dump_models($args, $recursive));
}
